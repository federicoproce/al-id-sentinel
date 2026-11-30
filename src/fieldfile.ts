// The field registry file (AL-Field-IDs.md): one "## <table number>" section per table, rows "| ID | App | Reserved by | Date (UTC) |".
// Same hand-editable rules as the object file; the key of a row is (app, table, id). Pure Node, no "vscode" import.
import type { SyncedTables } from './fieldconfig';
import type { FieldUsed } from './fields';
import { cell, deleteSectioned, eolOf, insertSectioned, parseSectioned, SectionOf, splitLines } from './mdrows';

export const FIELD_FILE = 'AL-Field-IDs.md';

export interface FieldRow { table: number; id: number; app: string; by: string; date: string }

export const EMPTY_FIELDS = [
  '# AL Field IDs',
  '',
  '> Managed by the AL ID Sentinel extension. Key = app + table number + field ID, one section per table.',
  '> To free an ID, delete its row (keep the "| ID | ..." format). Other text is left alone.',
  '',
].join('\n');

// Doubled-CR line ends (left by Windows clones with core.autocrlf) are kept as they are; otherwise CRLF if present, else LF.
const eolFor = (md: string) => md.includes('\r\r\n') ? '\r\r\n' : eolOf(md);

// A section is "## <table number>" (leading zeros ignored); any other heading is not ours.
const sectionOf: SectionOf = heading => /^\d+$/.test(heading) ? String(parseInt(heading, 10)) : undefined;

/** Rows under "## <table number>" headings. Any row starting with "| <number> |" counts; other lines are ignored. */
export function parseFieldRows(md: string): FieldRow[] {
  return parseSectioned(md, sectionOf).map(r => {
    const [app = '', by = '', date = ''] = r.cells;
    return { table: parseInt(r.section, 10), id: r.id, app, by, date };
  });
}

/** Insert rows in ID order inside their table's section (sections are created in numeric order). Every other line is kept as-is. */
export function addFieldRows(md: string, rows: FieldRow[]): string {
  return insertSectioned(md, EMPTY_FIELDS, rows.map(r => ({ section: String(r.table), id: r.id, text: `| ${r.id} | ${r.app} | ${r.by} | ${r.date} |` })),
    sectionOf, (a, b) => parseInt(a, 10) - parseInt(b, 10), { eol: eolFor(md), ordered: true });
}

/** Delete the rows of the given (app, table, ID) triples. Every other line is kept as-is. */
export function removeFieldRows(md: string, entries: FieldUsed[]): string {
  const drop = new Set(entries.map(e => `${e.table} ${e.id} ${cell(e.app)}`));
  return deleteSectioned(md, sectionOf, r => drop.has(`${r.section} ${r.id} ${r.cells[0] ?? ''}`), eolFor(md));
}

// ---------- the synced-tables header: "<!-- synced-tables: 36, 37 -->" or "<!-- synced-tables: all -->" ----------

const SYNCED = /^<!--\s*synced-tables:\s*(.*?)\s*-->\s*$/;

/** The tables the file was synced for, or undefined when the header is missing or unreadable. */
export function getSynced(md: string): SyncedTables | undefined {
  for (const line of splitLines(md)) {
    const m = SYNCED.exec(line);
    if (!m) { continue; }
    if (m[1].toLowerCase() === 'all') { return 'all'; }
    const tables = m[1].split(',').map(s => s.trim()).filter(Boolean);
    return tables.every(t => /^\d+$/.test(t)) ? tables.map(t => parseInt(t, 10)) : undefined;
  }
  return undefined;
}

/** Write the header line (replacing an existing one, else right after the title block). Every other line is kept as-is. */
export function setSynced(md: string, synced: SyncedTables): string {
  const eol = eolFor(md);
  const lines = splitLines(md.trim() ? md : EMPTY_FIELDS);
  const header = `<!-- synced-tables: ${synced === 'all' ? 'all' : [...new Set(synced)].sort((a, b) => a - b).join(', ')} -->`;
  const at = lines.findIndex(l => SYNCED.test(l));
  if (at >= 0) { lines[at] = header; return lines.join(eol); }
  // Title block = the "# title" line plus the "> note" lines that follow it (blank lines in between allowed).
  let end = 0;
  if (/^#\s/.test(lines[0] ?? '')) {
    let j = 1;
    while (j < lines.length && lines[j].trim() === '') { j++; }
    if ((lines[j] ?? '').startsWith('>')) {
      while (j < lines.length && lines[j].startsWith('>')) { j++; }
      end = j;
    } else { end = 1; }
  }
  const add = end === 0 ? [header, ''] : ['', header];
  if (end > 0 && end < lines.length && lines[end].trim() !== '') { add.push(''); }
  lines.splice(end, 0, ...add);
  return lines.join(eol);
}
