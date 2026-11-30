// AL app and source helpers (pure Node, no "vscode" import).
import * as fs from 'fs';
import * as path from 'path';
import { parseFieldDecls, parseTableDecls } from './fields';
import type { RawField, ScannedField, TableDecl } from './fields';
import { GitError, git, gitBuffer } from './git';

export const OBJECT_TYPES = [
  'table', 'tableextension', 'page', 'pageextension', 'codeunit', 'report', 'reportextension',
  'query', 'xmlport', 'enum', 'enumextension', 'permissionset', 'permissionsetextension',
];

export interface IdRange { from: number; to: number }
export interface AppInfo { id: string; name: string; ranges: IdRange[] }
export interface ObjEntry { type: string; id: number }
/** An object declared somewhere in the repo. `app` = folder of its app.json relative to the repo root ('.' for the root). */
export interface UsedEntry extends ObjEntry { app: string }

/** Walk up from a file or folder (which may not exist yet) until an app.json is found. */
export function findAppJsonUp(start: string): string | undefined {
  let dir = fs.existsSync(start) && fs.statSync(start).isDirectory() ? start : path.dirname(start);
  for (;;) {
    const candidate = path.join(dir, 'app.json');
    if (fs.existsSync(candidate)) { return candidate; }
    const parent = path.dirname(dir);
    if (parent === dir) { return undefined; }
    dir = parent;
  }
}

export function loadApp(appJsonPath: string): AppInfo {
  const j = JSON.parse(fs.readFileSync(appJsonPath, 'utf8').replace(/^﻿/, '')) as {
    id?: string; name?: string; idRange?: IdRange; idRanges?: IdRange[];
  };
  const ranges = j.idRanges ?? (j.idRange ? [j.idRange] : []);
  if (!j.id) { throw new Error(`app.json has no "id": ${appJsonPath}`); }
  if (ranges.length === 0) { throw new Error(`app.json has no idRange/idRanges: ${appJsonPath}`); }
  return { id: j.id, name: j.name ?? 'unnamed', ranges };
}

const DECL = `^[ \\t]*(${OBJECT_TYPES.join('|')})[ \\t]+(\\d+)[ \\t]+`;

/** Objects declared in one AL source text. */
export function parseObjects(text: string): ObjEntry[] {
  // a UTF-8 BOM (U+FEFF) precedes the first declaration of many .al files: without this it would not be found
  if (text.charCodeAt(0) === 0xfeff) { text = text.slice(1); }
  const re = new RegExp(DECL, 'gim');
  const out: ObjEntry[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) { out.push({ type: m[1].toLowerCase(), id: parseInt(m[2], 10) }); }
  return out;
}

const DECL_PREFIX = new RegExp(`^\\s*(${OBJECT_TYPES.join('|')})\\s+(\\d*)$`, 'i');

/** If the text before the cursor is "<object type> <digits?>", return the type and the digits typed so far. */
export function matchDeclarationPrefix(linePrefix: string): { type: string; typed: string } | undefined {
  const m = DECL_PREFIX.exec(linePrefix);
  return m ? { type: m[1].toLowerCase(), typed: m[2] } : undefined;
}

// ---------- repository scanning ----------

const SKIP_DIRS = new Set(['node_modules', '.alpackages', '.snapshots', '.git', '.vscode', 'out', '.altestrunner', '.buildcache']);

const appLabel = (relDir: string) => relDir.split(path.sep).join('/').replace(/^\/+|\/+$/g, '') || '.';

export async function gitRoot(dir: string): Promise<string> {
  try { return path.resolve((await git(dir, ['rev-parse', '--show-toplevel'])).trim()); }
  catch { throw new Error(`${dir} is not inside a Git repository. The ID registry lives on a branch of the project repository.`); }
}

export async function originUrl(root: string): Promise<string> {
  try { return (await git(root, ['remote', 'get-url', 'origin'])).trim(); }
  catch { throw new Error(`The repository ${root} has no "origin" remote. The ID registry needs a shared remote.`); }
}

/** App label of a file inside `root`, or undefined if the file belongs to no app (or to an app outside root). */
export function appOfFile(root: string, file: string): string | undefined {
  const aj = findAppJsonUp(file);
  if (!aj) { return undefined; }
  const rel = path.relative(root, path.dirname(aj));
  return rel.startsWith('..') || path.isAbsolute(rel) ? undefined : appLabel(rel);
}

/** Everything one AL source text declares that the ID registry cares about: objects, table fields, tables. */
export interface FileScan { objects: UsedEntry[]; fields: ScannedField[]; tables: TableDecl[] }

/** Parse a text once for objects, fields and tables, labelling objects and fields with `app`. */
function scanText(text: string, app: string): FileScan {
  return {
    objects: parseObjects(text).map(o => ({ ...o, app })),
    fields: parseFieldDecls(text).map(f => ({ ...f, app })),
    tables: parseTableDecls(text),
  };
}

/** Objects, fields and tables declared in one .al file (empty if unreadable or outside any app). */
export async function scanFileFull(root: string, file: string): Promise<FileScan> {
  const app = appOfFile(root, file);
  if (app === undefined || path.relative(root, file).split(path.sep).some(seg => SKIP_DIRS.has(seg))) { return { objects: [], fields: [], tables: [] }; }
  try { return scanText(await fs.promises.readFile(file, 'utf8'), app); } catch { return { objects: [], fields: [], tables: [] }; }
}

/** Objects declared in one .al file, labelled with its app (empty if unreadable or outside any app). */
export async function scanFile(root: string, file: string): Promise<UsedEntry[]> {
  return (await scanFileFull(root, file)).objects;
}

/** Every .al file of the repo working tree that belongs to an app, with the label of its app (symbol and build folders are skipped). */
async function listAppFiles(root: string): Promise<{ file: string; app: string }[]> {
  const out: { file: string; app: string }[] = [];
  const visit = async (dir: string, app: string | undefined): Promise<void> => {
    let entries: fs.Dirent[];
    try { entries = await fs.promises.readdir(dir, { withFileTypes: true }); } catch { return; }
    if (entries.some(e => e.isFile() && e.name.toLowerCase() === 'app.json')) { app = appLabel(path.relative(root, dir)); }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (!SKIP_DIRS.has(e.name)) { await visit(full, app); }
      } else if (app !== undefined && e.name.toLowerCase().endsWith('.al')) {
        out.push({ file: full, app });
      }
    }
  };
  await visit(root, undefined);
  return out;
}

/** file -> scan, for every .al file of the repo working tree that belongs to an app. Async: never blocks the caller's thread. */
export async function scanWorkingTreeFull(root: string): Promise<Map<string, FileScan>> {
  const out = new Map<string, FileScan>();
  for (const { file, app } of await listAppFiles(root)) {
    try { out.set(file, scanText(await fs.promises.readFile(file, 'utf8'), app)); } catch { /* unreadable */ }
  }
  return out;
}

const typeIdKey = (e: ObjEntry) => `${e.type} ${e.id}`;

/**
 * Which of the wanted (type, ID) pairs are declared in the .al files of the working tree that belong to an app, as "<type> <id>" keys.
 * Much cheaper than scanWorkingTree for a few IDs: a file is only parsed when one of the numbers appears in it at all.
 */
export async function declaredInWorkingTree(root: string, wanted: ObjEntry[]): Promise<Set<string>> {
  const found = new Set<string>();
  const want = new Set(wanted.map(typeIdKey));
  if (want.size === 0) { return found; }
  // a superset of what parseObjects finds ("codeunit 050100" is object 50100 too, so no look-behind): a mention is checked by parseObjects
  // (an ID that is not a plain integer, e.g. beyond 2^53, cannot be searched as text: then every file is parsed)
  const plain = wanted.every(e => Number.isSafeInteger(e.id) && e.id >= 0);
  const mention = plain ? new RegExp(`(?:${[...new Set(wanted.map(e => e.id))].join('|')})(?!\\d)`) : /[\s\S]/;
  const files = await listAppFiles(root);
  for (let i = 0; i < files.length; i += 64) {
    await Promise.all(files.slice(i, i + 64).map(async ({ file }) => {
      let text: string;
      try { text = await fs.promises.readFile(file, 'utf8'); } catch { return; /* unreadable */ }
      if (!mention.test(text)) { return; }
      for (const o of parseObjects(text)) { if (want.has(typeIdKey(o))) { found.add(typeIdKey(o)); } }
    }));
  }
  return found;
}

/** Above this many IDs one `git grep` per ID group costs more than reading every file once (measured: 800 IDs took 19 s against 9 s). */
const GREP_MAX_IDS = 40;
const GREP_REFS_PER_CALL = 200; // keeps the command line short on repositories with very many branches

/**
 * Which of the wanted (type, ID) pairs are declared in the .al files of any of the given commits, as "<type> <id>" keys.
 * A few IDs (the usual case: one deleted file) are looked up with `git grep`, no checkout and no parsing of the whole tree;
 * a long list falls back to scanRefs. Same notion of "declared" as parseObjects; symbol and build folders are skipped, and any
 * file counts, in an app or not (like scanRefs with an orphan label).
 */
export async function declaredOnRefs(root: string, refs: string[], wanted: ObjEntry[]): Promise<Set<string>> {
  const found = new Set<string>();
  const todo = [...new Map(wanted.map(e => [typeIdKey(e), e])).values()];
  if (refs.length === 0 || todo.length === 0) { return found; }
  const want = new Set(todo.map(typeIdKey));
  // anything that is not a plain (object type, integer ID) is not put on a command line: the full scan answers instead
  const plain = todo.every(e => OBJECT_TYPES.includes(e.type) && Number.isSafeInteger(e.id) && e.id >= 0);
  if (todo.length > GREP_MAX_IDS || !plain) {
    for (const o of await scanRefs(root, refs, '?')) { if (want.has(typeIdKey(o))) { found.add(typeIdKey(o)); } }
    return found;
  }
  const byType = new Map<string, number[]>();
  for (const e of todo) { byType.set(e.type, [...(byType.get(e.type) ?? []), e.id]); }
  // A superset of what parseObjects accepts: no anchor (a BOM before the keyword is no obstacle), any space, any character after the ID.
  // Every hit line is then checked with parseObjects itself, so the answer is never wider than the full scan's.
  const pattern = `(${[...byType].map(([type, ids]) => `${type}[[:space:]]+0*(${ids.join('|')})`).join('|')})([^0-9]|$)`;
  // -a: a file git takes for binary (a stray NUL byte) is still read, as the full scan does; icase: "Foo.AL" is an AL file too;
  // -z: paths come out verbatim (never quoted), "<commit>:<path>\0<line>", whatever characters the path holds
  const args = ['grep', '-z', '-a', '-i', '-E', '-e', pattern];
  for (let j = 0; j < refs.length; j += GREP_REFS_PER_CALL) {
    let out: string;
    try { out = await git(root, [...args, ...refs.slice(j, j + GREP_REFS_PER_CALL), '--', ':(icase)*.al']); }
    catch (e) { if (e instanceof GitError && e.stderr === '') { continue; } throw e; } // exit 1 and no message: no match
    for (const line of out.split('\n')) {
      const m = /^[0-9a-f]+:([^\0]*)\0([\s\S]*)$/.exec(line); // [\s\S]: a CRLF blob leaves a \r at the end of the line, which "." does not match
      if (!m || m[1].split('/').some(seg => SKIP_DIRS.has(seg))) { continue; }
      for (const o of parseObjects(m[2])) { if (want.has(typeIdKey(o))) { found.add(typeIdKey(o)); } }
    }
  }
  return found;
}

/** file -> objects, for every .al file of the repo working tree that belongs to an app. Async: never blocks the caller's thread. */
export async function scanWorkingTreeFiles(root: string): Promise<Map<string, UsedEntry[]>> {
  const out = new Map<string, UsedEntry[]>();
  for (const [file, scan] of await scanWorkingTreeFull(root)) { out.set(file, scan.objects); }
  return out;
}

/** Every object declared in the .al files of the repo working tree, labelled with its app. Files outside any app are ignored. */
export async function scanWorkingTree(root: string): Promise<UsedEntry[]> {
  return [...(await scanWorkingTreeFiles(root)).values()].flat();
}

/** Remote branches (e.g. "origin/main") after `git fetch --all --prune`. The registry branch itself is left out. */
export async function listRemoteBranches(root: string, registryBranch = 'users/al-object-ids/al-object-ids'): Promise<string[]> {
  await git(root, ['fetch', '--all', '--prune', '--quiet']);
  const out = await git(root, ['for-each-ref', '--format=%(refname:short)', 'refs/remotes']);
  return out.split(/\r?\n/).map(s => s.trim())
    .filter(s => s.includes('/') && !s.endsWith('/HEAD') && !s.endsWith(`/${registryBranch}`))
    .sort();
}

/**
 * Every commit that may hold code missing from the working tree: local and remote-tracking branches, stash entries and
 * the untracked files of `git stash -u`. `fetch` refreshes the remote-tracking branches first (network).
 * `exceptCurrentBranch` leaves out the checked-out branch and its remote copy (by ref name, never by commit: a sibling branch
 * at the same commit still counts): an object deleted from the working tree is then no longer "declared" just because the
 * branch it is deleted on still has it until the deletion is committed and pushed. Symbolic refs (origin/HEAD) are always skipped:
 * they only repeat another branch's commit, and would bring the excluded one back.
 */
export async function allCommits(root: string, fetch = false, exceptCurrentBranch = false): Promise<string[]> {
  if (fetch) { await git(root, ['fetch', '--all', '--prune', '--quiet']); }
  const lines = (s: string) => s.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  const skip = new Set<string>();
  const skipPattern: RegExp[] = [];
  if (exceptCurrentBranch) {
    let head = '';
    try { head = (await git(root, ['symbolic-ref', '-q', 'HEAD'])).trim(); } catch { /* detached HEAD: no branch to leave out */ }
    if (head.startsWith('refs/heads/')) {
      skip.add(head);
      const name = head.slice('refs/heads/'.length).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      skipPattern.push(new RegExp(`^refs/remotes/[^/]+/${name}$`));
      try { skip.add((await git(root, ['rev-parse', '--symbolic-full-name', '@{u}'])).trim()); } catch { /* no upstream */ }
    }
  }
  const shas = new Set<string>();
  for (const line of lines(await git(root, ['for-each-ref', '--format=%(objectname) %(refname) %(symref)', 'refs/heads', 'refs/remotes']))) {
    const [sha, ref, symref] = line.split(' ');
    if (symref || skip.has(ref) || skipPattern.some(re => re.test(ref))) { continue; }
    shas.add(sha);
  }
  let stashes: string[] = [];
  try { stashes = lines(await git(root, ['log', '-g', '--format=%H', 'refs/stash'])); } catch { /* no stash */ }
  for (const s of stashes) {
    shas.add(s);
    try { shas.add((await git(root, ['rev-parse', '--verify', '--quiet', `${s}^3`])).trim()); } catch { /* no untracked files */ }
  }
  return [...shas];
}

/**
 * Objects, fields and tables declared on the given refs, read with ls-tree / cat-file (no checkout). Same labelling as scanWorkingTree; each blob is parsed once.
 * Files outside any app are skipped, or labelled `orphanApp` when given (a stash's untracked files come without their app.json).
 */
export async function scanRefsFull(
  root: string, refs: string[], orphanApp?: string,
): Promise<{ objects: UsedEntry[]; fields: ScannedField[]; tables: TableDecl[] }> {
  const appsOfBlob = new Map<string, Set<string>>(); // blob sha -> app labels (identical files on many branches are read once)
  for (const ref of refs) {
    const files = (await git(root, ['ls-tree', '-r', '-z', ref])).split('\0')
      .map(rec => /^\d+ blob ([0-9a-f]+)\t(.+)$/.exec(rec)).filter((m): m is RegExpExecArray => !!m)
      .map(m => ({ sha: m[1], file: m[2] }));
    const appDirs = files.filter(f => /(^|\/)app\.json$/i.test(f.file)).map(f => f.file.slice(0, -'app.json'.length))
      .sort((a, b) => b.length - a.length); // deepest first
    for (const { sha, file } of files) {
      if (!file.toLowerCase().endsWith('.al') || file.split('/').some(seg => SKIP_DIRS.has(seg))) { continue; }
      const dir = appDirs.find(d => file.startsWith(d));
      if (dir === undefined && orphanApp === undefined) { continue; }
      const set = appsOfBlob.get(sha) ?? new Set<string>();
      set.add(dir === undefined ? orphanApp! : appLabel(dir));
      appsOfBlob.set(sha, set);
    }
  }
  const objects: UsedEntry[] = [];
  const fields: ScannedField[] = [];
  const tables: TableDecl[] = [];
  if (appsOfBlob.size === 0) { return { objects, fields, tables }; }

  // a blob never changes: what was parsed from it is kept for the next scan (branches share almost every file)
  const missing = [...appsOfBlob.keys()].filter(sha => !blobScans.has(sha));
  const buf = missing.length ? await gitBuffer(root, ['cat-file', '--batch'], missing.join('\n') + '\n') : Buffer.alloc(0);
  if (blobScans.size > MAX_BLOB_SCANS) { blobScans.clear(); }
  let pos = 0;
  while (pos < buf.length) {
    const nl = buf.indexOf(0x0a, pos);
    if (nl < 0) { break; }
    const [sha, kind, size] = buf.toString('utf8', pos, nl).split(' ');
    pos = nl + 1;
    if (kind !== 'blob') { continue; } // "<sha> missing"
    const len = parseInt(size, 10);
    const text = buf.toString('utf8', pos, pos + len);
    blobScans.set(sha, { objs: parseObjects(text), flds: parseFieldDecls(text), tables: parseTableDecls(text) });
    pos += len + 1;
  }
  const seen = new Set<string>();
  for (const [sha, apps] of appsOfBlob) {
    const scan = blobScans.get(sha);
    if (!scan) { continue; }
    for (const app of apps) {
      for (const o of scan.objs) {
        const k = `o ${o.type} ${o.id} ${app}`;
        if (!seen.has(k)) { seen.add(k); objects.push({ ...o, app }); }
      }
      for (const f of scan.flds) {
        const k = `f ${JSON.stringify(f.ref)} ${f.id} ${app}`;
        if (!seen.has(k)) { seen.add(k); fields.push({ ...f, app }); }
      }
    }
    for (const t of scan.tables) {
      const k = `t ${t.id} ${t.name}`;
      if (!seen.has(k)) { seen.add(k); tables.push(t); }
    }
  }
  return { objects, fields, tables };
}

interface BlobScan { objs: ObjEntry[]; flds: RawField[]; tables: TableDecl[] }
const MAX_BLOB_SCANS = 40_000;
/** blob sha -> what it declares (the content behind a sha is immutable, so this never goes stale). */
const blobScans = new Map<string, BlobScan>();

/** Objects declared on the given refs. Thin wrapper over scanRefsFull. */
export async function scanRefs(root: string, refs: string[], orphanApp?: string): Promise<UsedEntry[]> {
  return (await scanRefsFull(root, refs, orphanApp)).objects;
}

// ---------- which apps a branch's .code-workspace file includes ----------

/** JSON with comments and trailing commas (the .code-workspace format) to a value. Throws on invalid text. */
export function parseJsonc(text: string): unknown {
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"') { // string: copy up to the closing quote
      let j = i + 1;
      while (j < text.length && text[j] !== '"') { j += text[j] === '\\' ? 2 : 1; }
      out += text.slice(i, j + 1);
      i = j;
    } else if (c === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') { i++; }
      out += '\n';
    } else if (c === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      i = end < 0 ? text.length : end + 1;
    } else if (c === '}' || c === ']') {
      out = out.replace(/,\s*$/, '') + c; // trailing comma
    } else {
      out += c;
    }
  }
  return JSON.parse(out.replace(/^﻿/, ''));
}

/**
 * The apps (folders relative to the repo root) that a workspace file includes, among the apps of a branch.
 * If some folder entries ARE apps, only those apps count (an entry that was removed or commented out leaves its app out even though
 * the repo root is also a folder of the workspace); if none is, every app under a listed folder counts.
 */
export function appsInWorkspaceFile(appDirs: string[], wsFilePath: string, wsText: string): Set<string> {
  const ws = parseJsonc(wsText) as { folders?: { path?: unknown }[] };
  const lc = (s: string) => s.toLowerCase();
  const base = path.posix.dirname(wsFilePath);
  const folders = (ws.folders ?? []).map(f => typeof f.path === 'string' ? f.path.replace(/\\/g, '/') : '')
    .filter(p => p && !/^([a-z]:)?\//i.test(p))
    .map(p => path.posix.normalize(path.posix.join(base, p)).replace(/\/+$/, '') || '.')
    .filter(p => p !== '..' && !p.startsWith('../'))
    .map(lc);
  const explicit = appDirs.filter(d => folders.includes(lc(d)));
  if (explicit.length) { return new Set(explicit); }
  return new Set(appDirs.filter(d => folders.some(f => f === '.' || lc(d) === f || lc(d).startsWith(f + '/'))));
}

/**
 * The apps included by the .code-workspace file stored on `ref`, or undefined when the branch has none we can use.
 * With several workspace files the one at `preferred` (path relative to the repo root) is taken.
 */
export async function workspaceAppsOnRef(root: string, ref: string, preferred?: string): Promise<Set<string> | undefined> {
  const names = (await git(root, ['ls-tree', '-r', '--name-only', '-z', ref])).split('\0').filter(Boolean)
    .filter(n => !n.split('/').some(seg => SKIP_DIRS.has(seg)));
  const appDirs = names.filter(n => /(^|\/)app\.json$/i.test(n)).map(n => n.slice(0, -'app.json'.length).replace(/\/$/, '') || '.');
  const files = names.filter(n => n.toLowerCase().endsWith('.code-workspace'));
  const file = files.find(f => preferred && f.toLowerCase() === preferred.toLowerCase()) ?? (files.length === 1 ? files[0] : undefined);
  if (!file) { return undefined; }
  try { return appsInWorkspaceFile(appDirs, file, (await git(root, ['show', `${ref}:${file}`]))); }
  catch { return undefined; }
}
