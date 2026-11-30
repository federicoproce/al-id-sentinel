// The customer license: the ranges of object IDs the customer bought (pure Node, no "vscode" import).
// The license .txt is parsed once and stored as AL-License.md on the registry branch (see registry.ts).
import * as path from 'path';
import { cell, parseSectioned } from './mdrows';

/** The object types a license assigns ranges to, as the registry names them. Extension objects are not licensed here. */
export type LicenseType = 'table' | 'report' | 'codeunit' | 'page' | 'xmlport' | 'query';

/** Display order. */
export const LICENSE_TYPES: readonly LicenseType[] = ['table', 'codeunit', 'page', 'report', 'query', 'xmlport'];

export const LICENSE_LABEL: Record<LicenseType, string> = {
  table: 'Table', codeunit: 'Codeunit', page: 'Page', report: 'Report', query: 'Query', xmlport: 'XMLPort',
};

/** Word used by the license file -> registry type (the 1:1 map; adding an extension type later is one line here). */
const TXT_TYPE: Record<string, LicenseType> = {
  tabledata: 'table', report: 'report', codeunit: 'codeunit', page: 'page', xmlport: 'xmlport', query: 'query',
};

/** `included`: the range comes from "Module Objects and Permissions" (objects a module such as Essentials includes), not from "Object Assignment". */
export interface LicenseRange { type: LicenseType; from: number; to: number; quantity: number; included?: boolean }
export interface License { customer: string; ranges: LicenseRange[]; loadedBy?: string; date?: string; source?: string }

const typeIndex = (t: LicenseType) => LICENSE_TYPES.indexOf(t);
const byTypeThenFrom = (a: LicenseRange, b: LicenseRange) => typeIndex(a.type) - typeIndex(b.type) || a.from - b.from || a.to - b.to;

// ---------- the .txt ----------

/** UTF-16 (LE/BE) by BOM, UTF-8 if valid (BOM dropped), otherwise Windows-1252 (the real export). */
export function decodeLicenseBytes(buf: Buffer): string {
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) { return buf.subarray(2).toString('utf16le'); }
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    const swapped = Buffer.from(buf.subarray(2));
    swapped.swap16();
    return swapped.toString('utf16le');
  }
  try { return new TextDecoder('utf-8', { fatal: true }).decode(buf).replace(/^﻿/, ''); }
  catch { /* not UTF-8 */ }
  try { return new TextDecoder('windows-1252').decode(buf); }
  catch { return buf.toString('latin1'); }
}

const RANGE_LINE = /^\s*(TableData|Report|Codeunit|Page|XMLPort|Query)\s+(\d+)\s+(\d+)\s+(\d+)\s+\S+/i;
const NAME_LINE = /^\s*Name\s*:\s*(.+?)\s*$/i;
/** A section title is the line right above a `****` ruler. */
const TITLE_RULER = /^\s*\*{5,}\s*$/;
const MODULE_TITLE = /^\s*Module Objects and Permissions\s*$/i;
/** "<module name>  <From>  <To>  <Object Type>  <Permission>" of the "Module Objects and Permissions" section. */
const MODULE_LINE = /^\s*\S.*?\s+(\d+)\s+(\d+)\s+(TableDescription|Codeunit|Page|Report|Query|XMLPort)\s+([-A-Za-z]{5})\s*$/i;
/**
 * Module object type -> registry type. A table is its `TableDescription` (the object), never its `TableData` (the data):
 * a module gives Insert on the data of Microsoft tables too, but Insert on the object only for the tables it includes.
 */
const MODULE_TYPE: Record<string, LicenseType> = {
  tabledescription: 'table', report: 'report', codeunit: 'codeunit', page: 'page', xmlport: 'xmlport', query: 'query',
};
/** The customer object area: module rows are clipped to it (outside it they are Microsoft's or a partner's objects). */
export const CUSTOM_AREA = { from: 50000, to: 99999 } as const;

type Span = { from: number; to: number };

/** Ranges merged when they overlap or touch, ordered by From. */
function mergeRanges(list: Span[]): Span[] {
  const out: Span[] = [];
  for (const r of [...list].sort((a, b) => a.from - b.from)) {
    const last = out[out.length - 1];
    if (last && r.from <= last.to + 1) { last.to = Math.max(last.to, r.to); } else { out.push({ from: r.from, to: r.to }); }
  }
  return out;
}

/** `range` minus every range of `cut` (merged, ordered by From). */
function subtract(range: Span, cut: Span[]): Span[] {
  const out: Span[] = [];
  let from = range.from;
  for (const c of cut) {
    if (c.to < from || c.from > range.to) { continue; }
    if (c.from > from) { out.push({ from, to: c.from - 1 }); }
    from = Math.max(from, c.to + 1);
  }
  if (from <= range.to) { out.push({ from, to: range.to }); }
  return out;
}

/**
 * The ranges the modules include: rows of "Module Objects and Permissions" whose object permission has Insert (uppercase `I`;
 * lowercase is indirect), already clipped to the customer area, merged per type, minus what "Object Assignment" already gives.
 */
function includedRanges(rows: (Span & { type: LicenseType })[], assigned: LicenseRange[]): LicenseRange[] {
  const out: LicenseRange[] = [];
  for (const type of LICENSE_TYPES) {
    const cut = mergeRanges(assigned.filter(r => r.type === type));
    for (const m of mergeRanges(rows.filter(r => r.type === type))) {
      for (const r of subtract(m, cut)) { out.push({ type, from: r.from, to: r.to, quantity: r.to - r.from + 1, included: true }); }
    }
  }
  return out;
}

export interface ParsedLicense {
  license: License;
  /** Range lines skipped because From > To. */
  ignored: number;
  /** Whether the file has the "Module Objects and Permissions" section (a minimal file has only "Object Assignment"). */
  moduleSection: boolean;
}

/**
 * Ranges of a license .txt: the "Object Assignment" ranges (the minimal file is just that section) plus, in a full export, the
 * customer-area objects the modules include ("Module Objects and Permissions", e.g. the 10 tables of Essentials). Everything else
 * is skipped. The customer is the `Name :` line when there is one, otherwise the file name without extension. Throws when no range is found.
 */
export function parseLicenseTxt(text: string, fileName: string): ParsedLicense {
  const ranges: LicenseRange[] = [];
  const moduleRows: (Span & { type: LicenseType })[] = [];
  let ignored = 0;
  let customer: string | undefined;
  let inModules = false;
  let moduleSection = false;
  let previous = '';
  for (const raw of text.replace(/ /g, ' ').split(/\r\n|\r|\n/)) {
    if (TITLE_RULER.test(raw)) { // a new section starts: the module rows are read only inside theirs
      inModules = MODULE_TITLE.test(previous);
      moduleSection ||= inModules;
      continue;
    }
    if (raw.trim()) { previous = raw; }
    if (inModules) {
      const mod = MODULE_LINE.exec(raw);
      if (!mod || mod[4][1] !== 'I') { continue; }
      const from = Math.max(parseInt(mod[1], 10), CUSTOM_AREA.from);
      const to = Math.min(parseInt(mod[2], 10), CUSTOM_AREA.to);
      if (from <= to) { moduleRows.push({ type: MODULE_TYPE[mod[3].toLowerCase()], from, to }); }
      continue;
    }
    const m = RANGE_LINE.exec(raw);
    if (m) {
      const from = parseInt(m[3], 10);
      const to = parseInt(m[4], 10);
      if (from > to) { ignored++; continue; }
      ranges.push({ type: TXT_TYPE[m[1].toLowerCase()], from, to, quantity: parseInt(m[2], 10) });
      continue;
    }
    customer ??= NAME_LINE.exec(raw)?.[1];
  }
  ranges.push(...includedRanges(moduleRows, ranges));
  if (ranges.length === 0) { throw new Error('No license range found in the file.'); }
  return { license: { customer: customer ?? path.parse(fileName).name, ranges }, ignored, moduleSection };
}

// ---------- counting ----------

export interface Thresholds { criticalFree: number; warningPercent: number }
export const DEFAULT_THRESHOLDS: Thresholds = { criticalFree: 10, warningPercent: 20 };

export type Severity = 'ok' | 'warning' | 'critical';
export interface UsageRange { from: number; to: number; total: number; used: number; free: number; full: boolean; included?: boolean }
export interface UsageType { type: LicenseType; total: number; used: number; free: number; severity: Severity; ranges: UsageRange[] }
export interface Usage { customer: string; types: UsageType[]; outside: { type: LicenseType; id: number }[] }

const isLicensed = (type: string): type is LicenseType => LICENSE_TYPES.includes(type as LicenseType);

/** Red at `criticalFree` free IDs or fewer, yellow at `warningPercent` of the total or less. Judged on a whole type, never on a range. */
function severityOf(free: number, total: number, th: Thresholds): Severity {
  if (free <= th.criticalFree) { return 'critical'; }
  return free * 100 <= total * th.warningPercent ? 'warning' : 'ok';
}

/**
 * How much of the license is used, from the registered IDs (anything of an unlicensed type is ignored). Each distinct ID is
 * counted once, in the first range (ascending From) that contains it; licensed IDs in no range of their type are `outside`.
 * `temporaryTables`: numbers of tables with `TableType = Temporary`; they take no license ID, so they are not counted at all.
 */
export function computeUsage(
  license: License, used: ReadonlyArray<{ type: string; id: number }>, th: Thresholds, temporaryTables: ReadonlySet<number> = new Set(),
): Usage {
  const ids = new Map<LicenseType, Set<number>>();
  for (const u of used) {
    if (!isLicensed(u.type) || (u.type === 'table' && temporaryTables.has(u.id))) { continue; }
    const set = ids.get(u.type) ?? new Set<number>();
    set.add(u.id);
    ids.set(u.type, set);
  }
  const types: UsageType[] = [];
  const outside: Usage['outside'] = [];
  for (const type of LICENSE_TYPES) {
    const ranges = license.ranges.filter(r => r.type === type).sort((a, b) => a.from - b.from || a.to - b.to);
    const mine = ids.get(type) ?? new Set<number>();
    if (ranges.length === 0) { // a type the customer did not buy at all: every registered ID of it is outside the license
      for (const id of [...mine].sort((a, b) => a - b)) { outside.push({ type, id }); }
      continue;
    }
    const claimed = new Set<number>();
    const usage = ranges.map<UsageRange>(r => {
      let n = 0;
      for (const id of mine) {
        if (id >= r.from && id <= r.to && !claimed.has(id)) { claimed.add(id); n++; }
      }
      const total = r.to - r.from + 1;
      return { from: r.from, to: r.to, total, used: n, free: total - n, full: total - n === 0, ...(r.included ? { included: true } : {}) };
    });
    const total = usage.reduce((s, r) => s + r.total, 0);
    const usedCount = usage.reduce((s, r) => s + r.used, 0);
    types.push({ type, total, used: usedCount, free: total - usedCount, severity: severityOf(total - usedCount, total, th), ranges: usage });
    for (const id of [...mine].sort((a, b) => a - b)) { if (!claimed.has(id)) { outside.push({ type, id }); } }
  }
  return { customer: license.customer, types, outside };
}

/** "138 / 141 · 3 free" */
export const countLabel = (used: number, total: number): string => {
  const free = total - used;
  return `${used} / ${total} · ${free} free`;
};

/** One row of the license tree, in plain data (the VS Code layer only turns it into a TreeItem). */
export interface LicenseNode { kind: 'type' | 'range' | 'outside' | 'outsideType' | 'outsideItem'; label: string; description: string; severity: Severity; children: LicenseNode[] }

/** Shown next to a range a module includes (not one of "Object Assignment"). */
export const INCLUDED_LABEL = 'included in modules';

/** The rows under the customer: a node per licensed type with its ranges, then "Outside license" (grouped by object type) when some registered ID is outside. A range is red only when full. */
export function licenseNodes(usage: Usage): LicenseNode[] {
  const nodes = usage.types.map<LicenseNode>(t => ({
    kind: 'type', label: LICENSE_LABEL[t.type], description: countLabel(t.used, t.total), severity: t.severity,
    children: t.ranges.map<LicenseNode>(r => ({
      kind: 'range', label: r.from === r.to ? String(r.from) : `${r.from}–${r.to}`,
      description: countLabel(r.used, r.total) + (r.included ? ` · ${INCLUDED_LABEL}` : ''),
      severity: r.full ? 'critical' : 'ok', children: [],
    })),
  }));
  if (usage.outside.length > 0) {
    const groups = LICENSE_TYPES.flatMap<LicenseNode>(type => {
      const ids = usage.outside.filter(o => o.type === type); // computeUsage already orders them by ID
      return ids.length === 0 ? [] : [{
        kind: 'outsideType', label: LICENSE_LABEL[type], description: `${ids.length} ID`, severity: 'critical',
        children: ids.map<LicenseNode>(o => ({ kind: 'outsideItem', label: String(o.id), description: '', severity: 'critical', children: [] })),
      }];
    });
    nodes.push({ kind: 'outside', label: 'Outside license', description: `${usage.outside.length} ID`, severity: 'critical', children: groups });
  }
  return nodes;
}

/** The notification text for IDs just reserved, or undefined when nothing is outside the license (or the type is not licensed). */
export function licenseWarning(license: License, type: string, ids: number[]): string | undefined {
  if (!isLicensed(type) || license.ranges.length === 0) { return undefined; }
  const mine = license.ranges.filter(r => r.type === type); // empty when the customer did not buy this type: then every ID is outside
  const outside = ids.filter(id => !mine.some(r => id >= r.from && id <= r.to));
  if (outside.length === 0) { return undefined; }
  const list = outside.map(id => `${type} ${id}`).join(', ');
  return outside.length === 1
    ? `${list} is outside the customer license ranges (${license.customer}). The ID was assigned anyway: load the updated license.`
    : `${list} are outside the customer license ranges (${license.customer}). The IDs were assigned anyway: load the updated license.`;
}

// ---------- AL-License.md ----------

const sectionOf = (heading: string): string | undefined => {
  const h = heading.trim().toLowerCase();
  return LICENSE_TYPES.includes(h as LicenseType) ? h : undefined;
};

/** Origin cell of a range: "Object Assignment" or a module ("Module Objects and Permissions"). Older files have no such column. */
const ORIGIN = { assigned: 'Assignment', included: 'Module' } as const;

/** The file written to the registry branch: ranges per type, ordered, with who loaded it and when. */
export function renderLicenseMd(license: License, loadedBy: string, dateUtc: string, source: string): string {
  const lines = [
    '# AL License',
    '',
    '> Managed by AL ID Sentinel. Changed only by "Load license file".',
    `> Customer: ${cell(license.customer)} · Loaded by: ${cell(loadedBy)} · Date (UTC): ${cell(dateUtc)} · Source: ${cell(source)}`,
  ];
  const sorted = [...license.ranges].sort(byTypeThenFrom);
  for (const type of LICENSE_TYPES) {
    const rows = sorted.filter(r => r.type === type);
    if (rows.length === 0) { continue; }
    lines.push('', `## ${type}`, '', '| From | To | Quantity | Origin |', '|---:|---:|---:|---|');
    for (const r of rows) { lines.push(`| ${r.from} | ${r.to} | ${r.quantity} | ${r.included ? ORIGIN.included : ORIGIN.assigned} |`); }
  }
  return lines.join('\n') + '\n';
}

const META = /^>\s*Customer:\s*(.*?) · Loaded by: (.*?) · Date \(UTC\): (.*?) · Source: (.*?)\s*$/m;

/** The license stored on the branch, or undefined when it holds no range (empty or corrupt). */
export function parseLicenseMd(md: string): License | undefined {
  const ranges: LicenseRange[] = [];
  for (const r of parseSectioned(md, sectionOf)) {
    const to = parseInt(r.cells[0], 10);
    const quantity = parseInt(r.cells[1], 10);
    if (Number.isNaN(to) || Number.isNaN(quantity) || to < r.id) { continue; } // a hand-corrupted row must not become a negative range
    const included = r.cells[2]?.toLowerCase() === ORIGIN.included.toLowerCase();
    ranges.push({ type: r.section as LicenseType, from: r.id, to, quantity, ...(included ? { included: true } : {}) });
  }
  if (ranges.length === 0) { return undefined; }
  const meta = META.exec(md);
  return {
    customer: meta?.[1] ?? '', ranges: ranges.sort(byTypeThenFrom),
    loadedBy: meta?.[2], date: meta?.[3], source: meta?.[4],
  };
}
