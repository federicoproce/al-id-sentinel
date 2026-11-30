// The registry: one Markdown file on an orphan branch of the project repository (pure Node, no "vscode" import).
// Each machine keeps a small bare clone of that branch only and writes with plumbing commands (no index, no working tree),
// so several processes (VS Code windows, CLI agents) can share it. Concurrency model: git push is the compare-and-swap.
// Every commit is built on the tip we just fetched; if anyone pushed since, the push is rejected and we start over.
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { IdRange, OBJECT_TYPES, ObjEntry, UsedEntry } from './appinfo';
import { covers, SyncedTables } from './fieldconfig';
import { addFieldRows, EMPTY_FIELDS, FIELD_FILE, FieldRow, getSynced, parseFieldRows, removeFieldRows, setSynced } from './fieldfile';
import { FieldUsed, pickNextField } from './fields';
import { git, gitBuffer, stderrOf } from './git';
import { cell, deleteSectioned, insertSectioned, parseSectioned, SectionOf } from './mdrows';

export const REGISTRY_BRANCH = 'users/al-object-ids/al-object-ids';
export const REGISTRY_FILE = 'AL-Object-IDs.md';
export const LICENSE_FILE = 'AL-License.md';
const MAX_ATTEMPTS = 50; // 8 developers reserving non-stop needed up to 27 in the concurrency test

export interface RegistryConfig {
  repoUrl: string;
  branch: string;
  localPath: string; // this machine's bare clone of the registry branch
  /** Objects that already exist in the code; written into the very first commit when the branch is created. */
  seed?: () => Promise<UsedEntry[]>;
}

export interface Row { type: string; id: number; app: string; by: string; date: string }

export interface AllocateRequest { type: string; app: string; ranges: IdRange[]; count: number; localUsed: number[] }
export interface AllocateResult { ids: number[]; attempts: number }

/** `localUsed` = field IDs of that app and table in the working tree. */
export interface FieldAllocateRequest { table: number; app: string; ranges: IdRange[]; step: number; count: number; localUsed: number[] }

export class FieldRegistryError extends Error {
  constructor(readonly code: 'no-field-registry' | 'table-not-synced', message: string) {
    super(message);
    this.name = 'FieldRegistryError';
  }
}

// ---------- file format: Markdown edited in place, so hand-written notes and odd rows are never lost ----------

const EMPTY = [
  '# AL Object IDs',
  '',
  '> Managed by the AL ID Sentinel extension. Key = object type + ID, unique across all apps of this repository.',
  '> To free an ID, delete its row (keep the "| ID | ..." format). Other text is left alone.',
  '',
].join('\n');
const sectionOf: SectionOf = heading => OBJECT_TYPES.includes(heading.toLowerCase()) ? heading.toLowerCase() : undefined;

/** Rows under "## <object type>" headings. Any row starting with "| <number> |" counts; other lines are ignored. */
export function parseRows(md: string): Row[] {
  return parseSectioned(md, sectionOf).map(r => {
    const [app = '', by = '', date = ''] = r.cells;
    return { type: r.section, id: r.id, app, by, date };
  });
}

/** Insert rows in ID order inside their type's section (created at the end if missing). Every other line is kept as-is. */
export function addRows(md: string, rows: Row[]): string {
  return insertSectioned(md, EMPTY, rows.map(r => ({ section: r.type, id: r.id, text: `| ${r.id} | ${r.app} | ${r.by} | ${r.date} |` })),
    sectionOf, (a, b) => a.localeCompare(b));
}

/** Delete the rows of the given (type, ID) pairs. Every other line is kept as-is. */
export function removeRows(md: string, entries: ObjEntry[]): string {
  const drop = new Set(entries.map(e => `${e.type} ${e.id}`));
  return deleteSectioned(md, sectionOf, r => drop.has(`${r.section} ${r.id}`));
}

const today = () => new Date().toISOString().slice(0, 10);

export function pickNext(type: string, ranges: IdRange[], used: Set<number>, count: number): number[] {
  const out: number[] = [];
  for (const r of ranges) {
    for (let id = r.from; id <= r.to && out.length < count; id++) {
      if (!used.has(id)) { out.push(id); }
    }
  }
  if (out.length < count) {
    throw new Error(`No free ${type} ID left in range(s) ${ranges.map(r => `${r.from}-${r.to}`).join(', ')} (needed ${count}, found ${out.length}).`);
  }
  return out;
}

// ---------- git error classification (local git + Azure DevOps messages) ----------

export type GitErrorKind = 'retry' | 'missing' | 'policy' | 'auth' | 'network' | 'other';

export function classifyGitError(stderr: string): GitErrorKind {
  const s = stderr;
  if (/TF401028|already been updated by another client|\[rejected\]|non-fast-forward|fetch first|cannot lock ref|failed to update ref|stale info|unable to create '[^']*\.lock'|could not lock config file/i.test(s)) { return 'retry'; }
  if (/couldn't find remote ref|could not find remote ref/i.test(s)) { return 'missing'; }
  if (/TF402455|TF402453|branch is locked|branch polic|pull request to update/i.test(s)) { return 'policy'; }
  if (/Authentication failed|could not read Username|terminal prompts disabled|\b40[13]\b|TF401019|TF401027|TF400813|permission|not authorized/i.test(s)) { return 'auth'; }
  if (/Could not resolve host|unable to access|timed out|Connection (refused|reset|was reset)|SSL/i.test(s)) { return 'network'; }
  return 'other';
}

/** Turns a git failure into a message that says what to do. */
function explain(cfg: RegistryConfig, e: unknown): Error {
  const s = stderrOf(e);
  switch (classifyGitError(s)) {
    case 'policy': return new Error(`Pushes to branch "${cfg.branch}" are blocked by a branch policy or lock in ${cfg.repoUrl}. Ask an admin to exempt "${cfg.branch}". (${s})`);
    case 'auth': return new Error(`Git could not authenticate or lacks permission on ${cfg.repoUrl} (needs read, contribute and create branch for "${cfg.branch}"). Run a "git fetch" in the project once to sign in. (${s})`);
    case 'network': return new Error(`Cannot reach ${cfg.repoUrl}: ${s}`);
    default: return e instanceof Error ? e : new Error(s);
  }
}

// ---------- the local bare clone ----------

const nonce = () => crypto.randomBytes(4).toString('hex');
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const hasOrigin = (dir: string) => {
  try { return /\[remote "origin"\]/.test(fs.readFileSync(path.join(dir, 'config'), 'utf8')); } catch { return false; }
};

/** Create the bare clone atomically: built in a temp folder and renamed, so parallel processes never see half of it. */
async function initClone(cfg: RegistryConfig): Promise<void> {
  if (hasOrigin(cfg.localPath)) { return; }
  if (fs.existsSync(cfg.localPath)) { fs.rmSync(cfg.localPath, { recursive: true, force: true }); } // leftover of an interrupted init
  const tmp = `${cfg.localPath}.tmp-${nonce()}`;
  fs.mkdirSync(tmp, { recursive: true });
  await git(tmp, ['init', '--quiet', '--bare']);
  // URL only, no fetch refspec: a push must not also update a local tracking ref (its lock would make a successful push look failed).
  await git(tmp, ['config', 'remote.origin.url', cfg.repoUrl]);
  for (let i = 1; ; i++) {
    try { fs.renameSync(tmp, cfg.localPath); return; }
    catch (e) {
      if (hasOrigin(cfg.localPath)) { fs.rmSync(tmp, { recursive: true, force: true }); return; } // another process won the race: use its clone
      if (i >= 10) { fs.rmSync(tmp, { recursive: true, force: true }); throw e; }
      await sleep(50 + Math.random() * 100 * i); // Windows: EPERM while a scanner/another process still holds the new folder
    }
  }
}

/** Fetch the registry branch; returns its tip, or undefined if the branch does not exist on the remote. */
async function fetchTip(cfg: RegistryConfig): Promise<string | undefined> {
  for (let i = 1; ; i++) {
    try {
      await git(cfg.localPath, ['fetch', '--quiet', 'origin', `+refs/heads/${cfg.branch}:refs/remotes/origin/${cfg.branch}`]);
      break;
    } catch (e) {
      const kind = classifyGitError(stderrOf(e));
      if (kind === 'missing') { return undefined; }
      if (kind !== 'retry' || i >= 10) { throw explain(cfg, e); }
      await sleep(50 + Math.random() * 200 * i); // another process on this machine is fetching into the same clone
    }
  }
  return (await git(cfg.localPath, ['rev-parse', '--verify', `refs/remotes/origin/${cfg.branch}^{commit}`])).trim();
}

const readAt = async (cfg: RegistryConfig, sha: string) => {
  try { return await git(cfg.localPath, ['show', `${sha}:${REGISTRY_FILE}`]); } catch { return ''; }
};

interface FieldFile { md: string; blob: string }

/**
 * The field file at `sha`: content and blob id, or undefined only when the tree really has no such file.
 * Any git failure throws: reading it as "absent" would make the next object commit drop everyone's field rows.
 */
async function readFieldsAt(cfg: RegistryConfig, sha: string): Promise<FieldFile | undefined> {
  const out = await gitBuffer(cfg.localPath, ['cat-file', '--batch'], `${sha}:${FIELD_FILE}\n`);
  const nl = out.indexOf(0x0a);
  const head = out.subarray(0, nl < 0 ? out.length : nl).toString('utf8');
  const m = /^([0-9a-f]{40,64}) blob (\d+)$/.exec(head);
  if (!m) {
    if (/ missing$/.test(head)) { return undefined; }
    throw new Error(`Cannot read ${FIELD_FILE} of the registry: ${head}`);
  }
  return { md: out.subarray(nl + 1, nl + 1 + parseInt(m[2], 10)).toString('utf8'), blob: m[1] };
}

async function identityArgs(cwd: string): Promise<string[]> {
  const has = async (key: string) => { try { return (await git(cwd, ['config', key])).trim().length > 0; } catch { return false; } };
  const args: string[] = [];
  if (!(await has('user.name'))) { args.push('-c', `user.name=${os.userInfo().username || 'al-id-sentinel'}`); }
  if (!(await has('user.email'))) { args.push('-c', 'user.email=al-id-sentinel@localhost'); }
  return args;
}

async function whoami(cwd: string): Promise<string> {
  try { const n = (await git(cwd, ['config', 'user.name'])).trim(); if (n) { return cell(n); } } catch { /* fall through */ }
  return cell(os.userInfo().username || 'unknown');
}

interface Files { objects: string; fields?: string; license?: string }

/**
 * Build a commit object (no index, no working tree). The nonce keeps every commit hash unique. The field file is in the tree
 * only when `fields` is defined; when it equals `known` (the file as read) its blob is reused, so it is carried forward byte for byte.
 */
async function makeCommit(cfg: RegistryConfig, parent: string | undefined, files: Files, message: string, known?: FieldFile): Promise<string> {
  const cwd = cfg.localPath;
  const hash = async (text: string) => (await git(cwd, ['hash-object', '-w', '--stdin'], text)).trim();
  let entries = '';
  if (files.fields !== undefined) {
    const fieldBlob = known && known.md === files.fields ? known.blob : await hash(files.fields);
    entries += `100644 blob ${fieldBlob}\t${FIELD_FILE}\0`;
  }
  if (files.license !== undefined) { entries += `100644 blob ${await hash(files.license)}\t${LICENSE_FILE}\0`; }
  entries += `100644 blob ${await hash(files.objects)}\t${REGISTRY_FILE}\0`;
  // Every other file of the parent commit (the license when this commit does not write it, anything a newer version added) is carried forward as it is.
  if (parent) {
    for (const rec of (await git(cwd, ['ls-tree', '-z', parent])).split('\0')) {
      const m = /^(\d+) (\w+) ([0-9a-f]+)\t(.+)$/s.exec(rec);
      if (!m || m[4] === REGISTRY_FILE || m[4] === FIELD_FILE || (m[4] === LICENSE_FILE && files.license !== undefined)) { continue; }
      entries += `${m[1]} ${m[2]} ${m[3]}\t${m[4]}\0`;
    }
  }
  const tree = (await git(cwd, ['mktree', '-z'], entries)).trim();
  return (await git(cwd, [...(await identityArgs(cwd)), 'commit-tree', tree, ...(parent ? ['-p', parent] : []), '-m', `${message} [${nonce()}]`])).trim();
}

/** Push a commit to the registry branch. False if the remote moved on (someone else was faster). */
async function push(cfg: RegistryConfig, sha: string): Promise<boolean> {
  try {
    await git(cfg.localPath, ['push', '--quiet', 'origin', `${sha}:refs/heads/${cfg.branch}`]);
    // Our copy of origin/<branch> must not lag behind what we just pushed (the license panel reads it); the next fetch fixes a failure here.
    try { await git(cfg.localPath, ['update-ref', `refs/remotes/origin/${cfg.branch}`, sha]); } catch { /* another process holds the lock */ }
    return true;
  } catch (e) {
    if (classifyGitError(stderrOf(e)) === 'retry') { return false; }
    throw explain(cfg, e);
  }
}

// Last known content for the no-network IntelliSense path. Written atomically; readers never see half a file.
const snapshotFile = (cfg: RegistryConfig) => path.join(cfg.localPath, 'al-id-sentinel-snapshot.md');
const fieldSnapshotFile = (cfg: RegistryConfig) => path.join(cfg.localPath, 'al-id-sentinel-fields-snapshot.md');
function writeAtomic(file: string, md: string): void {
  const tmp = `${file}.${nonce()}`;
  try { fs.writeFileSync(tmp, md, 'utf8'); fs.renameSync(tmp, file); }
  catch { fs.rmSync(tmp, { force: true }); }
}
const saveSnapshot = (cfg: RegistryConfig, md: string) => writeAtomic(snapshotFile(cfg), md);
/** No field file on the branch: no field snapshot either. */
function saveFieldSnapshot(cfg: RegistryConfig, md: string | undefined): void {
  if (md !== undefined) { writeAtomic(fieldSnapshotFile(cfg), md); return; }
  try { fs.rmSync(fieldSnapshotFile(cfg), { force: true }); } catch { /* the next refresh tries again */ }
}

function seedRows(entries: UsedEntry[]): Row[] {
  const seen = new Set<string>();
  const rows: Row[] = [];
  for (const e of entries) {
    const k = `${e.type} ${e.id}`;
    if (seen.has(k)) { continue; }
    seen.add(k);
    rows.push({ type: e.type, id: e.id, app: cell(e.app), by: 'sync', date: today() });
  }
  return rows;
}

const lastRefresh = new Map<string, number>();

interface Current { tip: string; md: string; fields?: FieldFile; state: 'existing' | 'created' }

/**
 * Current tip and content of both files, creating the branch (already filled with the seed, no field file) if it does not exist yet.
 * With `create` false a missing branch is a FieldRegistryError instead: field operations never create the registry.
 */
async function refresh(cfg: RegistryConfig, create = true): Promise<Current> {
  await initClone(cfg);
  let tip = await fetchTip(cfg);
  let state: 'existing' | 'created' = 'existing';
  if (!tip) {
    if (!create) {
      saveFieldSnapshot(cfg, undefined);
      throw new FieldRegistryError('no-field-registry', `The registry branch "${cfg.branch}" does not exist yet in ${cfg.repoUrl}.`);
    }
    const md = addRows(EMPTY, seedRows(cfg.seed ? await cfg.seed() : []));
    if (await push(cfg, await makeCommit(cfg, undefined, { objects: md }, 'al-id-sentinel: create registry'))) { state = 'created'; }
    tip = await fetchTip(cfg);
    if (!tip) { throw new Error(`Branch "${cfg.branch}" could not be created in ${cfg.repoUrl}.`); }
  }
  const md = await readAt(cfg, tip);
  const fields = await readFieldsAt(cfg, tip);
  saveSnapshot(cfg, md);
  saveFieldSnapshot(cfg, fields?.md);
  lastRefresh.set(cfg.localPath, Date.now());
  return { tip, md, fields, state };
}

// Jitter de-synchronizes developers who keep colliding.
const backoff = (attempt: number) => sleep(Math.random() * Math.min(2000, 100 * attempt));

// Calls within one process queue up (fewer pointless push races); other processes are handled by the compare-and-swap.
const queues = new Map<string, Promise<unknown>>();
function serialize<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const next = (queues.get(key) ?? Promise.resolve()).then(fn, fn);
  queues.set(key, next.catch(() => undefined));
  return next;
}

/** What one attempt writes: the new content of a file (undefined = keep it as read), or nothing at all when `write` is false. */
interface Step<T> { write: boolean; objects?: string; fields?: string; license?: string; message: string; result: T }

/**
 * Read-modify-push loop shared by every write (objects and fields). Each attempt starts from the tip just fetched and commits
 * both files; the file the step does not touch is carried forward byte for byte. A rejected push means someone was faster:
 * fetch again and recompute. A step that throws aborts before anything is written.
 */
function commitLoop<T>(cfg: RegistryConfig, create: boolean, step: (cur: Current, by: string) => Step<T>): Promise<T & { attempts: number }> {
  return serialize(cfg.localPath, async () => {
    let by = '';
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      const cur = await refresh(cfg, create);
      if (!by) { by = await whoami(cfg.localPath).catch(() => 'unknown'); } // after refresh: on first use the clone does not exist before it
      const s = step(cur, by);
      if (!s.write) { return { ...s.result, attempts: attempt }; }
      const objects = s.objects ?? cur.md;
      const fields = s.fields ?? cur.fields?.md;
      if (await push(cfg, await makeCommit(cfg, cur.tip, { objects, fields, license: s.license }, s.message, cur.fields))) {
        saveSnapshot(cfg, objects);
        saveFieldSnapshot(cfg, fields);
        return { ...s.result, attempts: attempt };
      }
      await backoff(attempt);
    }
    throw new Error(`The registry is very busy (${MAX_ATTEMPTS} attempts). Try again in a moment.`);
  });
}

interface Change<T> { add: Row[]; remove?: ObjEntry[]; replace?: Row[]; message: string; result: T }

/** Object writes. `change` returns the rows to add and remove, or the complete new content in `replace` (none = nothing to write). */
function update<T>(cfg: RegistryConfig, change: (rows: Row[], by: string) => Change<T>): Promise<T & { attempts: number }> {
  return commitLoop(cfg, true, ({ md }, by) => {
    const { add, remove = [], replace, message, result } = change(parseRows(md), by);
    if (!replace && add.length === 0 && remove.length === 0) { return { write: false, message, result }; }
    let next = replace ? addRows(EMPTY, replace) : add.length ? addRows(md, add) : md;
    if (remove.length) { next = removeRows(next, remove); }
    if (replace && next === md) { return { write: false, message, result }; }
    return { write: true, objects: next, message, result };
  });
}

/** Field writes. `change` gets the field file (undefined = none) and returns its new content (undefined or unchanged = nothing to write). */
function updateFields<T>(cfg: RegistryConfig, change: (md: string | undefined, by: string) => { md?: string; message: string; result: T }): Promise<T & { attempts: number }> {
  return commitLoop(cfg, false, ({ fields }, by) => {
    const { md, message, result } = change(fields?.md, by);
    if (md === undefined || md === fields?.md) { return { write: false, message, result }; }
    return { write: true, fields: md, message, result };
  });
}

// ---------- public API ----------

/** Make sure the local clone exists and is current; creates (and seeds) the remote branch on first use. */
export function ensureRegistry(cfg: RegistryConfig): Promise<'existing' | 'created'> {
  return serialize(cfg.localPath, async () => (await refresh(cfg)).state);
}

/** True if the registry exists, locally or on the remote. Unlike ensureRegistry it never creates the branch. */
export function registryExists(cfg: RegistryConfig): Promise<boolean> {
  if (readFast(cfg)) { return Promise.resolve(true); }
  return serialize(cfg.localPath, async () => { await initClone(cfg); return (await fetchTip(cfg)) !== undefined; });
}

/** Atomically reserve the next free IDs of `type` in the app's ranges. */
export async function allocate(cfg: RegistryConfig, req: AllocateRequest): Promise<AllocateResult> {
  const r = await update(cfg, (rows, by) => {
    const used = new Set<number>([...rows.filter(x => x.type === req.type).map(x => x.id), ...req.localUsed]);
    const ids = pickNext(req.type, req.ranges, used, req.count);
    return {
      add: ids.map(id => ({ type: req.type, id, app: cell(req.app), by, date: today() })),
      message: `al-id-sentinel: reserve ${req.type} ${ids.join(',')} for ${req.app}`,
      result: { ids },
    };
  });
  return { ids: r.ids, attempts: r.attempts };
}

/** Add objects found in the code (never removes). Returns how many rows were added. */
export async function merge(cfg: RegistryConfig, entries: UsedEntry[]): Promise<number> {
  const r = await update(cfg, rows => {
    const have = new Set(rows.map(x => `${x.type} ${x.id}`));
    const add = seedRows(entries.filter(e => !have.has(`${e.type} ${e.id}`)));
    return { add, message: `al-id-sentinel: sync ${add.length} id(s)`, result: { added: add.length } };
  });
  return r.added;
}

/** Empty the registry file completely (rows and notes) and write only the given objects. Returns how many rows it holds now. */
export async function rebuild(cfg: RegistryConfig, entries: UsedEntry[]): Promise<number> {
  const r = await update(cfg, () => {
    const replace = seedRows(entries);
    return { add: [], replace, message: `al-id-sentinel: rebuild registry with ${replace.length} id(s)`, result: { rows: replace.length } };
  });
  return r.rows;
}

/**
 * Delete the rows of objects that no longer exist: the rows of that (type, ID) still registered for the same app, whoever
 * reserved them (anyone may free an ID). Returns the entries actually released.
 */
export async function release(cfg: RegistryConfig, entries: UsedEntry[]): Promise<UsedEntry[]> {
  const r = await update(cfg, rows => {
    const gone = entries.filter(e => rows.some(x => x.type === e.type && x.id === e.id && x.app === cell(e.app)));
    return {
      add: [],
      remove: gone,
      message: `al-id-sentinel: release ${gone.map(e => `${e.type} ${e.id}`).join(', ')}`,
      result: { released: gone },
    };
  });
  return r.released;
}

// ---------- field IDs: AL-Field-IDs.md on the same branch (never creates the branch) ----------

function fieldSeedRows(fields: FieldUsed[]): FieldRow[] {
  const seen = new Set<string>();
  const rows: FieldRow[] = [];
  for (const f of fields) {
    const app = cell(f.app);
    const k = `${app} ${f.table} ${f.id}`;
    if (seen.has(k)) { continue; }
    seen.add(k);
    rows.push({ table: f.table, id: f.id, app, by: 'sync', date: today() });
  }
  return rows;
}

const syncedKey = (s: SyncedTables) => s === 'all' ? 'all' : [...new Set(s)].sort((a, b) => a - b).join(',');

/**
 * Atomically reserve the next field IDs of `req.table` for `req.app`: previous + step, counting only that app's rows of that table.
 * Throws FieldRegistryError when there is no field file or it was not synced for the table (nothing is written).
 */
export async function allocateField(cfg: RegistryConfig, req: FieldAllocateRequest): Promise<AllocateResult> {
  const app = cell(req.app);
  const r = await updateFields(cfg, (md, by) => {
    if (md === undefined) { throw new FieldRegistryError('no-field-registry', `The registry has no ${FIELD_FILE} yet. Sync the field IDs first.`); }
    const synced = getSynced(md);
    if (!synced || !covers(synced, req.table)) {
      throw new FieldRegistryError('table-not-synced', `Table ${req.table} is not synced in ${FIELD_FILE}. Sync the field IDs first.`);
    }
    const used = new Set<number>([...parseFieldRows(md).filter(x => x.table === req.table && x.app === app).map(x => x.id), ...req.localUsed]);
    const ids = pickNextField(req.ranges, used, req.step, req.count);
    return {
      md: addFieldRows(md, ids.map(id => ({ table: req.table, id, app, by, date: today() }))),
      message: `al-id-sentinel: reserve field ${req.table}:${ids.join(',')} for ${req.app}`,
      result: { ids },
    };
  });
  return { ids: r.ids, attempts: r.attempts };
}

const fieldView = (md: string) => ({ rows: parseFieldRows(md), synced: getSynced(md) });

/** Fresh view of the field file; undefined if it (or the registry branch) does not exist. */
export function readFields(cfg: RegistryConfig): Promise<{ rows: FieldRow[]; synced?: SyncedTables } | undefined> {
  return serialize(cfg.localPath, async () => {
    try {
      const { fields } = await refresh(cfg, false);
      return fields ? fieldView(fields.md) : undefined;
    } catch (e) {
      if (e instanceof FieldRegistryError) { return undefined; }
      throw e;
    }
  });
}

/** Field rows from the last local snapshot (no network). Undefined without a snapshot or when the last refresh found no field file. */
export function readFieldsFast(cfg: RegistryConfig): { rows: FieldRow[]; synced?: SyncedTables } | undefined {
  try { return fieldView(fs.readFileSync(fieldSnapshotFile(cfg), 'utf8')); } catch { return undefined; }
}

/** Add fields found in the code (never removes) and set the synced-tables header. Returns how many rows were added. */
export async function mergeFields(cfg: RegistryConfig, fields: FieldUsed[], synced: SyncedTables): Promise<number> {
  const r = await updateFields(cfg, md => {
    const base = md ?? EMPTY_FIELDS;
    const have = new Set(parseFieldRows(base).map(x => `${x.app} ${x.table} ${x.id}`));
    const add = fieldSeedRows(fields).filter(x => !have.has(`${x.app} ${x.table} ${x.id}`));
    let next = add.length ? addFieldRows(base, add) : base;
    const current = getSynced(next);
    if (md === undefined || !current || syncedKey(current) !== syncedKey(synced)) { next = setSynced(next, synced); }
    return { md: next, message: `al-id-sentinel: sync ${add.length} field id(s)`, result: { added: add.length } };
  });
  return r.added;
}

/** Empty the field file completely and write only the given fields (by "sync") with the synced-tables header. Returns how many rows it holds now. */
export async function rebuildFields(cfg: RegistryConfig, fields: FieldUsed[], synced: SyncedTables): Promise<number> {
  const r = await updateFields(cfg, () => {
    const rows = fieldSeedRows(fields);
    return {
      md: setSynced(addFieldRows(EMPTY_FIELDS, rows), synced),
      message: `al-id-sentinel: rebuild field registry with ${rows.length} id(s)`,
      result: { rows: rows.length },
    };
  });
  return r.rows;
}

/** Delete the rows of fields that no longer exist: only rows reserved by this machine's user, for the same app. Returns the entries released. */
export async function releaseFields(cfg: RegistryConfig, entries: FieldUsed[]): Promise<FieldUsed[]> {
  const r = await updateFields(cfg, (md, by) => {
    const rows = md === undefined ? [] : parseFieldRows(md);
    const gone = entries.filter(e => rows.some(x => x.table === e.table && x.id === e.id && x.app === cell(e.app) && x.by === by));
    return {
      md: md !== undefined && gone.length ? removeFieldRows(md, gone) : undefined,
      message: `al-id-sentinel: release field ${gone.map(e => `${e.table}:${e.id}`).join(', ')}`,
      result: { released: gone },
    };
  });
  return r.released;
}

/** The name written in the "Reserved by" column for this machine's user. */
export function whoAmI(cfg: RegistryConfig): Promise<string> {
  return whoami(cfg.localPath);
}

/** Replace the stored customer license. Never creates the branch (the registry must exist: make a reservation or Sync first). */
export async function loadLicense(cfg: RegistryConfig, md: string): Promise<void> {
  await commitLoop(cfg, false, () => ({ write: true, license: md, message: 'al-id-sentinel: load license', result: {} }));
}

/** Contents of several `<ref>:<path>` objects through one `cat-file --batch`; undefined for the ones that do not exist. */
async function catFiles(cwd: string, specs: string[]): Promise<(Buffer | undefined)[]> {
  const out = await gitBuffer(cwd, ['cat-file', '--batch'], specs.join('\n') + '\n');
  const result: (Buffer | undefined)[] = [];
  let pos = 0;
  for (let i = 0; i < specs.length; i++) {
    const nl = out.indexOf(0x0a, pos);
    if (nl < 0) { throw new Error(`Unexpected output of git cat-file for ${specs[i]}`); }
    const head = out.toString('utf8', pos, nl);
    pos = nl + 1;
    const m = /^[0-9a-f]{40,64} \w+ (\d+)$/.exec(head);
    if (!m) {
      if (/ missing$/.test(head)) { result.push(undefined); continue; }
      throw new Error(`Cannot read ${specs[i]}: ${head}`);
    }
    const len = parseInt(m[1], 10);
    result.push(out.subarray(pos, pos + len));
    pos += len + 1;
  }
  return result;
}

/**
 * The registry as it is at the tip of this machine's copy of `origin/<branch>` (no network): object rows and the license text.
 * Undefined when the copy does not exist yet. Used by the license panel and the license warning.
 */
export async function readTip(cfg: RegistryConfig): Promise<{ objects: Row[]; license?: string } | undefined> {
  const ref = `refs/remotes/origin/${cfg.branch}`;
  try {
    const [objects, license] = await catFiles(cfg.localPath, [`${ref}:${REGISTRY_FILE}`, `${ref}:${LICENSE_FILE}`]);
    if (!objects) { return undefined; }
    return { objects: parseRows(objects.toString('utf8')), license: license?.toString('utf8') };
  } catch { return undefined; }
}

/**
 * Fetch the registry into this machine's copy, unless the last fetch is newer than `maxAgeMs`. Unlike ensureRegistry it never creates
 * the branch, and any failure (offline, no registry branch yet) is ignored: it only makes what readTip returns more current.
 */
export function refreshIfStale(cfg: RegistryConfig, maxAgeMs = 15_000): Promise<void> {
  return serialize(cfg.localPath, async () => {
    if (Date.now() - (lastRefresh.get(cfg.localPath) ?? 0) < maxAgeMs) { return; }
    try { await refresh(cfg, false); } catch { /* offline, or the registry does not exist yet */ }
  }).catch(() => undefined);
}

/** Fresh view of the registry. */
export function read(cfg: RegistryConfig): Promise<Row[]> {
  return serialize(cfg.localPath, async () => parseRows((await refresh(cfg)).md));
}

/** Registry rows from the last local snapshot (no network). Undefined if this machine has no copy yet. */
export function readFast(cfg: RegistryConfig): Row[] | undefined {
  try { return parseRows(fs.readFileSync(snapshotFile(cfg), 'utf8')); } catch { return undefined; }
}

const lastFailure = new Map<string, number>();

/**
 * Before an IntelliSense suggestion: fetch the registry again, every time, and wait up to `waitMs` for it, so the suggested ID cannot
 * already belong to a colleague. Never creates the branch. A timeout just leaves the copy as it is (the fetch keeps running);
 * after a failed fetch (offline, no registry yet) the next `backoffMs` skip the wait, so being offline does not cost a wait per Ctrl+Space.
 */
export async function freshenForSuggestion(cfg: RegistryConfig, waitMs = 2500, backoffMs = 15_000): Promise<void> {
  if (Date.now() - (lastFailure.get(cfg.localPath) ?? 0) < backoffMs) { return; }
  const fetchNow = serialize(cfg.localPath, async () => {
    try { await refresh(cfg, false); lastFailure.delete(cfg.localPath); } catch { lastFailure.set(cfg.localPath, Date.now()); }
  }).catch(() => undefined);
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([fetchNow, new Promise<void>(r => { timer = setTimeout(r, waitMs); })]);
  } finally { clearTimeout(timer); }
}

/** Refresh the local copy in the background (throttled): stale-while-revalidate for IntelliSense. */
export function refreshInBackground(cfg: RegistryConfig, maxAgeMs = 15_000): void {
  if (Date.now() - (lastRefresh.get(cfg.localPath) ?? 0) < maxAgeMs) { return; }
  lastRefresh.set(cfg.localPath, Date.now()); // avoid a stampede while this one is in flight
  void ensureRegistry(cfg).catch(() => undefined);
}
