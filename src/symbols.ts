// Table name -> number from symbol packages (.alpackages/*.app). Pure Node, no "vscode" import.
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import * as zlib from 'zlib';
import { normTableName } from './fields';
import type { TableDecl } from './fields';

export interface TableIndex {
  /** The table number, 'ambiguous' if the name maps to different numbers, undefined if unknown. */
  resolve(name: string): number | 'ambiguous' | undefined;
}

export function buildTableIndex(...sources: TableDecl[][]): TableIndex {
  const byName = new Map<string, number | 'ambiguous'>();
  for (const src of sources) {
    for (const t of src) {
      const key = normTableName(t.name);
      const known = byName.get(key);
      if (known === undefined) { byName.set(key, t.id); }
      else if (known !== t.id) { byName.set(key, 'ambiguous'); }
    }
  }
  return { resolve: name => byName.get(normTableName(name)) };
}

const SIG_LOCAL = 0x04034b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_END = 0x06054b50;
const SYMBOLS_ENTRY = 'SymbolReference.json';

function readAt(fd: number, pos: number, len: number): Buffer {
  const buf = Buffer.alloc(len);
  const n = fs.readSync(fd, buf, 0, len, pos);
  return n === len ? buf : buf.subarray(0, n);
}

/** The inflated `SymbolReference.json` of an app file: a header (40 bytes in practice) followed by a ZIP. */
function readSymbolJson(appFile: string): string {
  const fd = fs.openSync(appFile, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    // end-of-central-directory record: scan back from the end (it may be followed by a comment)
    const tailLen = Math.min(size, 22 + 0xffff);
    const tail = readAt(fd, size - tailLen, tailLen);
    let end = -1;
    for (let i = tail.length - 22; i >= 0; i--) {
      if (tail.readUInt32LE(i) === SIG_END) { end = i; break; }
    }
    if (end < 0) { throw new Error('not an app file: no ZIP end record'); }
    const entries = tail.readUInt16LE(end + 10);
    const cdSize = tail.readUInt32LE(end + 12);
    const eocdPos = size - tailLen + end;
    // the central directory sits right before the end record; offsets inside it are relative to the file start or
    // (in the real packages) to the ZIP start, i.e. the first local header after the header
    const head = readAt(fd, 0, Math.min(size, 4096));
    const zipStart = head.indexOf(Buffer.from([0x50, 0x4b, 0x03, 0x04]));
    const bases = zipStart > 0 ? [0, zipStart] : [0];
    const cd = readAt(fd, eocdPos - cdSize, cdSize);
    let p = 0;
    for (let k = 0; k < entries && p + 46 <= cd.length; k++) {
      if (cd.readUInt32LE(p) !== SIG_CENTRAL) { break; }
      const method = cd.readUInt16LE(p + 10);
      const compSize = cd.readUInt32LE(p + 20);
      const nameLen = cd.readUInt16LE(p + 28);
      const extraLen = cd.readUInt16LE(p + 30);
      const commentLen = cd.readUInt16LE(p + 32);
      const localOff = cd.readUInt32LE(p + 42);
      const name = cd.toString('utf8', p + 46, p + 46 + nameLen);
      p += 46 + nameLen + extraLen + commentLen;
      if (name !== SYMBOLS_ENTRY) { continue; }
      for (const base of bases) {
        const lh = readAt(fd, base + localOff, 30);
        if (lh.length < 30 || lh.readUInt32LE(0) !== SIG_LOCAL) { continue; }
        const dataPos = base + localOff + 30 + lh.readUInt16LE(26) + lh.readUInt16LE(28);
        const data = readAt(fd, dataPos, compSize);
        const raw = method === 0 ? data : method === 8 ? zlib.inflateRawSync(data) : undefined;
        if (!raw) { throw new Error(`unsupported compression method ${method}`); }
        const text = raw.toString('utf8');
        return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
      }
      throw new Error('local header not found');
    }
    throw new Error(`${SYMBOLS_ENTRY} not found`);
  } finally { fs.closeSync(fd); }
}

interface SymbolNode { Tables?: { Id?: number; Name?: string }[]; Namespaces?: SymbolNode[] }

function collectTables(node: SymbolNode, out: TableDecl[], depth: number): void {
  for (const t of node.Tables ?? []) {
    if (typeof t.Id === 'number' && typeof t.Name === 'string') { out.push({ id: t.Id, name: normTableName(t.Name) }); }
  }
  if (depth < 32) { for (const ns of node.Namespaces ?? []) { collectTables(ns, out, depth + 1); } }
}

/** The tables declared by an app file; throws if the file is not an app. */
export function readAppTables(appFile: string): TableDecl[] {
  const out: TableDecl[] = [];
  collectTables(JSON.parse(readSymbolJson(appFile)) as SymbolNode, out, 0);
  return out;
}

// bump when the cached content changes (v2: names normalised by the dotted-name rule)
const CACHE_VERSION = 'v2';

function cachedTables(appFile: string, cacheDir: string): TableDecl[] {
  const st = fs.statSync(appFile);
  const key = crypto.createHash('sha1').update(path.resolve(appFile).toLowerCase()).digest('hex');
  const cacheFile = path.join(cacheDir, `${key}-${Math.floor(st.mtimeMs)}-${st.size}.${CACHE_VERSION}.json`);
  try {
    const cached: unknown = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
    if (Array.isArray(cached)) { return cached as TableDecl[]; }
  } catch { /* no usable cache: recompute */ }
  const tables = readAppTables(appFile);
  try {
    fs.mkdirSync(cacheDir, { recursive: true });
    fs.writeFileSync(cacheFile, JSON.stringify(tables));
  } catch { /* the cache is optional */ }
  return tables;
}

/** The tables of every `.alpackages/*.app` of an app folder; a corrupt package is skipped. */
export function dependencyTables(appFolder: string, cacheDir: string): TableDecl[] {
  let files: string[];
  try { files = fs.readdirSync(path.join(appFolder, '.alpackages')).filter(f => f.toLowerCase().endsWith('.app')); }
  catch { return []; }
  const out: TableDecl[] = [];
  for (const f of files.sort()) {
    try { out.push(...cachedTables(path.join(appFolder, '.alpackages', f), cacheDir)); } catch { /* corrupt package */ }
  }
  return out;
}
