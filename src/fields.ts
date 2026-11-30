// AL table-field declarations (pure Node, no "vscode" import).
// Regexes are built inside functions: appinfo.ts will import this module, so nothing here may run at load time.
import { OBJECT_TYPES } from './appinfo';
import type { IdRange } from './appinfo';
import type { TableIndex } from './symbols';

/** A table, by object ID or by (normalised) name: a tableextension only knows the name of the table it extends. */
export type TableRef = { id: number } | { name: string };
export interface RawField { ref: TableRef; id: number }
/** `temporary`: `TableType = Temporary` (such a table takes no license ID). Absent when false. */
export interface TableDecl { id: number; name: string; temporary?: true }

/** A field declaration with the app (folder label) it was found in. */
export interface ScannedField extends RawField { app: string }
/** A resolved field: identified by (app, table number, field id). */
export interface FieldUsed { app: string; table: number; id: number }

export interface Header { start: number; type: string; id: number; name: string; extendsName?: string }

/** Lower-case table name: the last quoted segment if quoted, else the last segment of a dotted identifier
 *  (Microsoft.Sales.Document."Sales Header" -> sales header, Microsoft.Sales.Customer -> customer); otherwise as is.
 *  Idempotent: 'cust. ledger entry' stays unchanged. */
export function normTableName(s: string): string {
  const t = s.trim();
  if (t.includes('"')) {
    const quoted = t.match(new RegExp('"([^"]*)"', 'g'));
    return (quoted ? quoted[quoted.length - 1].slice(1, -1) : t.replace(/"/g, '')).trim().toLowerCase();
  }
  if (new RegExp('^[A-Za-z_]\\w*(?:\\.[A-Za-z_]\\w*)+$').test(t)) { return t.slice(t.lastIndexOf('.') + 1).toLowerCase(); }
  return t.toLowerCase();
}

/** The text with comments replaced by spaces (newlines and offsets kept). Quoted strings and identifiers are left alone. */
export function blankComments(text: string): string {
  // a leading UTF-8 BOM (U+FEFF) would hide the first declaration from `^[ \t]*`; a space keeps every offset
  if (text.charCodeAt(0) === 0xfeff) { text = ' ' + text.slice(1); }
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"' || c === "'") { // quoted identifier / string: copy up to the closing quote, never past the line end
      let j = i + 1;
      while (j < text.length && text[j] !== c && text[j] !== '\n') { j++; }
      out += text.slice(i, j + 1);
      i = j;
    } else if (c === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') { out += ' '; i++; }
      if (i < text.length) { out += '\n'; }
    } else if (c === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      const stop = end < 0 ? text.length : end + 2;
      out += text.slice(i, stop).replace(/[^\r\n]/g, ' ');
      i = stop - 1;
    } else {
      out += c;
    }
  }
  return out;
}

export function headersOf(clean: string): Header[] {
  const re = new RegExp(
    `^[ \\t]*(${OBJECT_TYPES.join('|')})[ \\t]+(\\d+)[ \\t]+("[^"\\n]*"|[A-Za-z_]\\w*)` +
    `(?:\\s+extends\\s+((?:[A-Za-z_]\\w*\\.)*(?:"[^"\\n]*"|[A-Za-z_]\\w*)))?`, 'gim');
  const out: Header[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(clean)) !== null) {
    out.push({
      start: m.index, type: m[1].toLowerCase(), id: parseInt(m[2], 10),
      name: normTableName(m[3]), extendsName: m[4] === undefined ? undefined : normTableName(m[4]),
    });
  }
  return out;
}

/** The table a header stands for: tables by ID, table extensions by the name of the extended table. */
function refOf(h: Header | undefined): TableRef | undefined {
  if (!h) { return undefined; }
  if (h.type === 'table') { return { id: h.id }; }
  if (h.type === 'tableextension' && h.extendsName) { return { name: h.extendsName }; }
  return undefined;
}

/** Last header starting at or before `offset`. */
export function headerAt(headers: Header[], offset: number): Header | undefined {
  let found: Header | undefined;
  for (const h of headers) {
    if (h.start > offset) { break; }
    found = h;
  }
  return found;
}

/** Every `field(<id>; ...)` of a table or tableextension, with the table it belongs to. Fields of other objects are skipped. */
export function parseFieldDecls(text: string): RawField[] {
  const clean = blankComments(text);
  const headers = headersOf(clean);
  const re = /(?<![\w.])field\s*\(\s*(\d+)\s*;/gi;
  const out: RawField[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(clean)) !== null) {
    const ref = refOf(headerAt(headers, m.index));
    if (ref) { out.push({ ref, id: parseInt(m[1], 10) }); }
  }
  return out;
}

/** The `table` objects of a text (table extensions are not included); `temporary` is set when the table has `TableType = Temporary;`. */
export function parseTableDecls(text: string): TableDecl[] {
  const clean = blankComments(text);
  const headers = headersOf(clean);
  const re = /(?<![\w.])TableType\s*=\s*Temporary\b/i;
  return headers.flatMap((h, i) => h.type !== 'table' ? [] : [{
    id: h.id, name: h.name,
    ...(re.test(clean.slice(h.start, headers[i + 1]?.start ?? clean.length)) ? { temporary: true as const } : {}), // only up to the next object of the file
  }]);
}

/** The table or tableextension object enclosing `offset`, if the last object header before it is one. */
export function tableAtOffset(text: string, offset: number): TableRef | undefined {
  return refOf(headerAt(headersOf(blankComments(text)), offset));
}

/** Every table and tableextension of a text with a label for a picker, in file order (an extension without `extends` is skipped). */
export function tablesIn(text: string): { label: string; ref: TableRef }[] {
  return headersOf(blankComments(text)).flatMap(h => {
    const ref = refOf(h);
    if (!ref) { return []; }
    return [{ label: h.type === 'table' ? `table ${h.id} ${h.name}` : `tableextension ${h.id} ${h.name} extends ${h.extendsName}`, ref }];
  });
}

/** The table ref when the text declares exactly one table/tableextension object (and no other kind is needed to decide). */
export function onlyTableOf(text: string): TableRef | undefined {
  const tables = headersOf(blankComments(text)).filter(h => h.type === 'table' || h.type === 'tableextension');
  return tables.length === 1 ? refOf(tables[0]) : undefined;
}

/**
 * The next `count` field IDs: for each pick, the highest used ID inside a range plus `step` (the range start if none is used),
 * first range that has room. Gaps are not refilled. Throws when a pick finds no room (nothing partial is returned).
 */
export function pickNextField(ranges: IdRange[], used: ReadonlySet<number>, step: number, count: number): number[] {
  const taken = new Set(used);
  const picks: number[] = [];
  for (let n = 0; n < count; n++) {
    let pick: number | undefined;
    for (const r of ranges) {
      let max: number | undefined;
      for (const id of taken) { if (id >= r.from && id <= r.to && (max === undefined || id > max)) { max = id; } }
      const candidate = max === undefined ? r.from : max + step;
      if (candidate <= r.to) { pick = candidate; break; }
    }
    if (pick === undefined) {
      throw new Error(`No free field ID left in range(s) ${ranges.map(r => `${r.from}-${r.to}`).join(', ') || '(none)'}.`);
    }
    taken.add(pick);
    picks.push(pick);
  }
  return picks;
}

/**
 * Resolve the table of each scanned field to a number: by ID as is, by name through `index`. Entries are deduped by
 * (app, table, id), so two apps extending the same table with the same field ID stay separate. `unresolved` lists the distinct
 * table names that were unknown or ambiguous (the latter suffixed " (ambiguous)").
 */
export function resolveFields(scanned: ScannedField[], index: TableIndex): { fields: FieldUsed[]; unresolved: string[] } {
  const seen = new Set<string>();
  const fields: FieldUsed[] = [];
  const unresolved = new Set<string>();
  for (const f of scanned) {
    let table: number | 'ambiguous' | undefined;
    if ('id' in f.ref) { table = f.ref.id; }
    else {
      table = index.resolve(f.ref.name);
      if (table === undefined) { unresolved.add(f.ref.name); continue; }
      if (table === 'ambiguous') { unresolved.add(`${f.ref.name} (ambiguous)`); continue; }
    }
    const k = JSON.stringify([f.app, table, f.id]);
    if (!seen.has(k)) { seen.add(k); fields.push({ app: f.app, table, id: f.id }); }
  }
  return { fields, unresolved: [...unresolved] };
}
