// Generic editing of "## <section>" Markdown files whose rows look like "| <number> | cell | cell | ... |" (pure Node).
// Shared by the object registry and the field registry. Edits are line-preserving: notes, odd rows and the file's line ends survive.

/** Key of a "## heading", or undefined when the heading is not a section of ours (its rows are ignored). */
export type SectionOf = (heading: string) => string | undefined;

export interface RawRow { section: string; id: number; cells: string[] }
export interface NewRow { section: string; id: number; text: string }
/** eol: line end to write (default: CRLF if the file has one, else LF). ordered: a missing section goes before the first later one instead of at the end. */
export interface EditOptions { eol?: string; ordered?: boolean }

export const HEADER = ['| ID | App | Reserved by | Date (UTC) |', '|---:|---|---|---|'];
export const HEADING = /^##\s+(.+?)\s*$/;
export const ROW = /^\|\s*(\d+)\s*\|(.*)$/;

/** Lines without their end-of-line, also for "\r\r\n" (left behind by Windows clones with core.autocrlf). */
export const splitLines = (md: string) => md.split('\n').map(l => l.replace(/\r+$/, ''));
export const eolOf = (md: string) => md.includes('\r\n') ? '\r\n' : '\n';

/** Text safe inside a table cell. */
export const cell = (s: string) => s.replace(/[|\r\n]+/g, '/').trim() || '-';

/** Section key of a line: undefined if it is not a heading, '' if it is a heading that is not ours. */
const sectionKey = (line: string, sectionOf: SectionOf): string | undefined => {
  const h = HEADING.exec(line);
  return h ? (sectionOf(h[1]) ?? '') : undefined;
};

const rowOf = (section: string, r: RegExpExecArray): RawRow =>
  ({ section, id: parseInt(r[1], 10), cells: r[2].split('|').map(s => s.trim()) });

/** Rows under our "## <section>" headings. Any row starting with "| <number> |" counts; other lines are ignored. */
export function parseSectioned(md: string, sectionOf: SectionOf): RawRow[] {
  const rows: RawRow[] = [];
  let section = '';
  for (const line of splitLines(md)) {
    const s = sectionKey(line, sectionOf);
    if (s !== undefined) { section = s; continue; }
    const r = ROW.exec(line);
    if (r && section) { rows.push(rowOf(section, r)); }
  }
  return rows;
}

/** Insert rows in ID order inside their section (created at the end if missing); `empty` is the base of an empty file. Every other line is kept as-is. */
export function insertSectioned(md: string, empty: string, rows: NewRow[], sectionOf: SectionOf, order: (a: string, b: string) => number, opts: EditOptions = {}): string {
  const eol = opts.eol ?? eolOf(md);
  const lines = splitLines(md.trim() ? md : empty);
  for (const row of [...rows].sort((a, b) => order(a.section, b.section) || a.id - b.id)) {
    const start = lines.findIndex(l => sectionKey(l, sectionOf) === row.section);
    if (start < 0) {
      const block = [`## ${row.section}`, '', ...HEADER, row.text, ''];
      const next = opts.ordered ? lines.findIndex(l => { const k = sectionKey(l, sectionOf); return !!k && order(k, row.section) > 0; }) : -1;
      if (next >= 0) { lines.splice(next, 0, ...(next > 0 && lines[next - 1].trim() !== '' ? [''] : []), ...block); continue; }
      while (lines.length && lines[lines.length - 1].trim() === '') { lines.pop(); }
      lines.push('', ...block);
      continue;
    }
    let end = lines.findIndex((l, i) => i > start && HEADING.test(l));
    if (end < 0) { end = lines.length; }
    let at = -1, lastTableLine = -1;
    for (let i = start + 1; i < end; i++) {
      const r = ROW.exec(lines[i]);
      if (r && at < 0 && parseInt(r[1], 10) > row.id) { at = i; }
      if (lines[i].startsWith('|')) { lastTableLine = i; }
    }
    if (at < 0 && lastTableLine < 0) { lines.splice(start + 1, 0, '', ...HEADER); at = start + 1 + 1 + HEADER.length; }
    lines.splice(at < 0 ? lastTableLine + 1 : at, 0, row.text);
  }
  return lines.join(eol);
}

/** Delete the rows (under our headings) for which `drop` is true. Every other line is kept as-is. */
export function deleteSectioned(md: string, sectionOf: SectionOf, drop: (row: RawRow) => boolean, eol = eolOf(md)): string {
  const out: string[] = [];
  let section = '';
  for (const line of splitLines(md)) {
    const s = sectionKey(line, sectionOf);
    if (s !== undefined) { section = s; }
    else {
      const r = ROW.exec(line);
      if (r && section && drop(rowOf(section, r))) { continue; }
    }
    out.push(line);
  }
  return out.join(eol);
}
