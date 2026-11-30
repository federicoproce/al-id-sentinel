// Field-ID settings model and file reader (pure Node, no "vscode" import: the extension host and the CLI both use it).
import * as fs from 'fs';
import * as path from 'path';
import { parseJsonc } from './appinfo';

export interface FieldSettings { enabled: boolean; tables: number[]; allTables: boolean; step: number }
/** What the registry has to track: every table, or these table numbers. */
export type SyncedTables = 'all' | number[];

export const FIELD_SETTING_KEYS = {
  enabled: 'alIdSentinel.fieldIds.enabled',
  tables: 'alIdSentinel.fieldIds.tables',
  allTables: 'alIdSentinel.fieldIds.allTables',
  step: 'alIdSentinel.fieldIds.step',
};

const DEFAULT_STEP = 10;

export function normalizeFieldSettings(raw: { enabled?: unknown; tables?: unknown; allTables?: unknown; step?: unknown }): FieldSettings {
  const tables = Array.isArray(raw.tables)
    ? [...new Set(raw.tables.filter((t): t is number => typeof t === 'number' && Number.isInteger(t) && t > 0))].sort((a, b) => a - b)
    : [];
  const step = typeof raw.step === 'number' && Number.isInteger(raw.step) && raw.step >= 1 ? raw.step : DEFAULT_STEP;
  return { enabled: raw.enabled === true, tables, allTables: raw.allTables === true, step };
}

/** The tables whose field IDs are managed, or undefined when none is (disabled, or neither allTables nor a table list). */
export function syncedTablesOf(s: FieldSettings): SyncedTables | undefined {
  if (!s.enabled) { return undefined; }
  if (s.allTables) { return 'all'; }
  return s.tables.length ? s.tables : undefined;
}

export function covers(synced: SyncedTables, table: number): boolean {
  return synced === 'all' || synced.includes(table);
}

export function isManaged(s: FieldSettings, table: number): boolean {
  const synced = syncedTablesOf(s);
  return synced !== undefined && covers(synced, table);
}

function readSettingsObject(file: string, section: boolean): Record<string, unknown> | undefined {
  try {
    const json = parseJsonc(fs.readFileSync(file, 'utf8')) as Record<string, unknown> | null;
    const obj = section && json ? json.settings : json;
    return obj && typeof obj === 'object' && !Array.isArray(obj) ? obj as Record<string, unknown> : undefined;
  } catch { return undefined; }
}

/**
 * The field-ID settings stored in files: `.vscode/settings.json` from `appFolder` up to `repoRoot` (nearest first), then the
 * `settings` section of the single `*.code-workspace` file at `repoRoot`. Per key, the first file that defines it wins.
 */
export function readFieldSettingsFromFiles(appFolder: string, repoRoot: string): FieldSettings {
  const sources: Record<string, unknown>[] = [];
  const root = path.resolve(repoRoot);
  const norm = (p: string) => process.platform === 'win32' ? p.toLowerCase() : p;
  // '' = the root itself, undefined = outside it (also another drive); compared in one letter case on Windows
  const below = (dir: string): string | undefined => {
    const r = path.relative(norm(root), norm(dir));
    return r === '' || (r !== '..' && !r.startsWith('..' + path.sep) && !path.isAbsolute(r)) ? r : undefined;
  };
  let dir = path.resolve(appFolder);
  while (below(dir) !== undefined) {
    const s = readSettingsObject(path.join(dir, '.vscode', 'settings.json'), false);
    if (s) { sources.push(s); }
    const parent = path.dirname(dir);
    if (below(dir) === '' || parent === dir) { break; }
    dir = parent;
  }
  try {
    const ws = fs.readdirSync(root).filter(n => n.toLowerCase().endsWith('.code-workspace'));
    if (ws.length === 1) {
      const s = readSettingsObject(path.join(root, ws[0]), true);
      if (s) { sources.push(s); }
    }
  } catch { /* unreadable root: no workspace file */ }
  const pick = (key: string): unknown => sources.find(s => s[key] !== undefined)?.[key];
  const K = FIELD_SETTING_KEYS;
  return normalizeFieldSettings({ enabled: pick(K.enabled), tables: pick(K.tables), allTables: pick(K.allTables), step: pick(K.step) });
}
