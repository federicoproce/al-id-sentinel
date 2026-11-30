// IDs typed by hand that fall outside the app's idRange(s) (pure Node, no "vscode" import).
import { OBJECT_TYPES } from './appinfo';
import type { IdRange } from './appinfo';
import { blankComments, headerAt, headersOf } from './fields';

export interface OutOfRangeId {
  kind: 'object' | 'field';
  /** "table 50300" or "field 70010 of tableextension 50100" */
  label: string;
  id: number;
  /** offset and length of the digits of the ID in the text */
  offset: number;
  length: number;
}

export const inRanges = (id: number, ranges: IdRange[]): boolean => ranges.some(r => id >= r.from && id <= r.to);

export const formatRanges = (ranges: IdRange[]): string => ranges.map(r => `${r.from}-${r.to}`).join(', ');

/**
 * Object IDs, and (when `fields` is set) field IDs of table extensions, that are not inside any of `ranges`.
 * Comments are ignored. Fields of a plain `table` are not checked: the compiler lets a custom table use any field ID
 * (1, 2, 3...), only the fields an extension adds to a table must stay inside the app's range.
 */
export function findOutOfRange(text: string, ranges: IdRange[], fields: boolean): OutOfRangeId[] {
  if (ranges.length === 0) { return []; }
  const clean = blankComments(text);
  const out: OutOfRangeId[] = [];

  const decl = new RegExp(`^([ \\t]*)(${OBJECT_TYPES.join('|')})([ \\t]+)(\\d+)(?=[ \\t])`, 'gim');
  let m: RegExpExecArray | null;
  while ((m = decl.exec(clean)) !== null) {
    const id = parseInt(m[4], 10);
    if (!inRanges(id, ranges)) {
      out.push({ kind: 'object', label: `${m[2].toLowerCase()} ${id}`, id, offset: m.index + m[1].length + m[2].length + m[3].length, length: m[4].length });
    }
  }

  if (fields) {
    const headers = headersOf(clean);
    const re = /(?<![\w.])field(\s*\(\s*)(\d+)(?=\s*;)/gi;
    while ((m = re.exec(clean)) !== null) {
      const h = headerAt(headers, m.index);
      const id = parseInt(m[2], 10);
      if (h?.type !== 'tableextension' || inRanges(id, ranges)) { continue; }
      out.push({ kind: 'field', label: `field ${id} of tableextension ${h.id}`, id, offset: m.index + 'field'.length + m[1].length, length: m[2].length });
    }
  }
  return out.sort((a, b) => a.offset - b.offset);
}
