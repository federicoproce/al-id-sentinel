// Ties an AL app to its repository registry (pure Node, shared by the VS Code extension and the CLI).
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import {
  AppInfo, FileScan, OBJECT_TYPES, UsedEntry, allCommits, findAppJsonUp, gitRoot, listRemoteBranches, loadApp, originUrl,
  declaredInWorkingTree, declaredOnRefs, scanFileFull, scanRefsFull, scanWorkingTree, scanWorkingTreeFull, workspaceAppsOnRef,
} from './appinfo';
import { FieldSettings, SyncedTables, covers, syncedTablesOf } from './fieldconfig';
import { FieldUsed, ScannedField, TableDecl, TableRef, normTableName, pickNextField, resolveFields } from './fields';
import { git } from './git';
import { License, licenseWarning, parseLicenseMd, renderLicenseMd } from './license';
import { cell } from './mdrows';
import {
  AllocateResult, FieldRegistryError, REGISTRY_BRANCH, RegistryConfig, Row, allocate, allocateField, loadLicense, merge, mergeFields,
  pickNext, read, readFast, readFields, readFieldsFast, readTip, rebuild, rebuildFields, registryExists, release, releaseFields, whoAmI,
} from './registry';
import { TableIndex, buildTableIndex, dependencyTables } from './symbols';

export interface Target {
  app: AppInfo;
  appRel: string;   // app folder relative to the repo root ('.' = root); shown in the registry's App column
  root: string;     // repo root
  cfg: RegistryConfig;
}

interface Scanned { objects: UsedEntry[]; fields: ScannedField[]; tables: TableDecl[] }

/** Every object, field and table on all remote branches and in the working tree (each branch read once). Used by the additive Sync. */
async function scanEverything(root: string, registryBranch: string): Promise<Scanned & { branches: number }> {
  const branches = await listRemoteBranches(root, registryBranch);
  const refs = await scanRefsFull(root, branches);
  const tree = [...(await scanWorkingTreeFull(root)).values()];
  return {
    objects: [...refs.objects, ...tree.flatMap(s => s.objects)],
    fields: [...refs.fields, ...tree.flatMap(s => s.fields)],
    tables: [...refs.tables, ...tree.flatMap(s => s.tables)],
    branches: branches.length,
  };
}

/**
 * A path given by an agent may be relative to a workspace folder (or to its parent, e.g. "AppA/src/X.al").
 * Absolute paths are returned as they are; a relative one must match exactly one app.
 */
export function resolveHint(hint: string, folders: string[]): string {
  if (path.isAbsolute(hint)) { return path.resolve(hint); }
  const bases = [...new Set(folders.flatMap(f => [f, path.dirname(f)]))];
  const byApp = new Map<string, string>();
  for (const candidate of bases.map(b => path.join(b, hint))) {
    if (!fs.existsSync(candidate) && !fs.existsSync(path.dirname(candidate))) { continue; }
    const aj = findAppJsonUp(candidate);
    if (aj && !byApp.has(aj)) { byApp.set(aj, candidate); }
  }
  if (byApp.size === 1) { return [...byApp.values()][0]; }
  throw new Error(byApp.size > 1
    ? `The relative path "${hint}" is ambiguous (it matches ${byApp.size} apps). Pass the absolute path of the new .al file.`
    : `Cannot resolve the relative path "${hint}". Pass the absolute path of the new .al file.`);
}

/**
 * Which of the `app.json` files found under the workspace folders belong to the workspace.
 * When some workspace folders ARE apps (a multi-root workspace listing each app, possibly together with the repository root),
 * only those apps count: an app whose folder entry was removed or commented out is out even though it still lies under the root folder.
 * When no workspace folder is an app (one folder with the apps inside), every app found counts.
 */
export function selectWorkspaceApps(appJsons: string[], workspaceFolders: string[]): string[] {
  const key = (p: string) => process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p);
  const folders = new Set(workspaceFolders.map(key));
  const explicit = appJsons.filter(a => folders.has(key(path.dirname(a))));
  return explicit.length ? explicit : appJsons;
}

const repoCache = new Map<string, { root: string; url: string }>(); // app folder -> repo (git calls are slow on the IntelliSense path)

/** Resolve the app that owns a file or folder (which may not exist yet: agents pass the path of the file they will create). */
export async function resolveTarget(fileOrDir: string, storageBase: string): Promise<Target> {
  const p = path.resolve(fileOrDir);
  const appJson = path.basename(p).toLowerCase() === 'app.json' ? p : findAppJsonUp(p);
  if (!appJson) { throw new Error(`No app.json found in or above ${p}.`); }
  const appDir = path.dirname(appJson);
  let repo = repoCache.get(appDir);
  if (!repo) {
    const root = await gitRoot(appDir);
    repo = { root, url: await originUrl(root) };
    repoCache.set(appDir, repo);
  }
  const { root, url } = repo;
  const key = url.replace(/^(https?:\/\/)[^@/]+@/i, '$1').toLowerCase(); // same repo whatever the user name in the URL
  return {
    app: loadApp(appJson),
    appRel: path.relative(root, appDir).split(path.sep).join('/') || '.',
    root,
    cfg: {
      repoUrl: url,
      branch: REGISTRY_BRANCH,
      localPath: path.join(storageBase, `registry-${crypto.createHash('sha256').update(key).digest('hex').slice(0, 12)}`),
      seed: () => scanWorkingTree(root), // other branches are added only by a manual Sync, where the user picks them
    },
  };
}

export function checkType(type: string): string {
  const t = (type ?? '').toLowerCase().trim();
  if (!OBJECT_TYPES.includes(t)) { throw new Error(`Unknown object type "${type}". Valid: ${OBJECT_TYPES.join(', ')}.`); }
  return t;
}

export const clampCount = (n?: number) => Math.min(20, Math.max(1, Math.floor(Number(n) || 1)));

// ---------- working-tree index for IntelliSense (kept current file by file by the extension's watcher) ----------

const fileKey = (f: string) => process.platform === 'win32' ? path.resolve(f).toLowerCase() : path.resolve(f);
const isInside = (root: string, f: string) => { const r = path.relative(root, f); return !!r && !r.startsWith('..') && !path.isAbsolute(r); };
const localIndex = new Map<string, Promise<Map<string, FileScan>>>(); // repo root -> (file key -> objects, fields, tables)

function indexOf(root: string): Promise<Map<string, FileScan>> {
  let p = localIndex.get(root);
  if (!p) {
    p = scanWorkingTreeFull(root).then(m => new Map([...m].map(([f, s]) => [fileKey(f), s])));
    localIndex.set(root, p);
    p.catch(() => localIndex.delete(root));
  }
  return p;
}

const localScans = async (root: string) => [...(await indexOf(root)).values()];

const entryKey = (e: UsedEntry) => `${e.type} ${e.id} ${e.app}`;
const missingFrom = (before: UsedEntry[], after: UsedEntry[]) => {
  const keep = new Set(after.map(entryKey));
  return before.filter(e => !keep.has(entryKey(e)));
};
const scannedKey = (f: ScannedField) => `${f.app} ${JSON.stringify(f.ref)} ${f.id}`;
const fieldsMissingFrom = (before: ScannedField[], after: ScannedField[]) => {
  const keep = new Set(after.map(scannedKey));
  return before.filter(f => !keep.has(scannedKey(f)));
};

/** What disappeared from a file: object declarations and table-field declarations. */
export interface Gone { objects: UsedEntry[]; fields: ScannedField[] }

/** Start indexing the repository of an app (the index must exist before a file changes to know what it declared). */
export async function trackRepo(appJson: string): Promise<void> {
  await indexOf(await gitRoot(path.dirname(appJson)));
}

/** Re-read one created/changed .al file into the index. Returns the declarations the file no longer has. */
export async function updateLocalFile(file: string): Promise<Gone> {
  const gone: Gone = { objects: [], fields: [] };
  for (const [root, p] of localIndex) {
    if (!isInside(root, file)) { continue; }
    const scan = await scanFileFull(root, file);
    const index = await p;
    const before = index.get(fileKey(file));
    gone.objects.push(...missingFrom(before?.objects ?? [], scan.objects));
    gone.fields.push(...fieldsMissingFrom(before?.fields ?? [], scan.fields));
    index.set(fileKey(file), scan);
  }
  return gone;
}

/** Drop a deleted .al file from the index. Returns the declarations it had. */
export async function removeLocalFile(file: string): Promise<Gone> {
  const gone: Gone = { objects: [], fields: [] };
  for (const [root, p] of localIndex) {
    if (!isInside(root, file)) { continue; }
    const index = await p;
    const before = index.get(fileKey(file));
    gone.objects.push(...(before?.objects ?? []));
    gone.fields.push(...(before?.fields ?? []));
    index.delete(fileKey(file));
  }
  return gone;
}

/** Next free ID from the local registry snapshot + working tree, no network. Undefined if this machine has no registry copy yet. */
export async function peekLocal(t: Target, type: string): Promise<number | undefined> {
  const rows = readFast(t.cfg);
  if (!rows) { return undefined; }
  const local = (await localScans(t.root)).flatMap(s => s.objects);
  const used = new Set<number>([...rows, ...local].filter(e => e.type === type).map(e => e.id));
  return pickNext(type, t.app.ranges, used, 1)[0];
}

// ---------- operations ----------

/** Remote branches (e.g. "origin/main") available to Sync, after a fetch. The registry branch is left out. */
export function listSyncBranches(t: Target): Promise<string[]> {
  return listRemoteBranches(t.root, t.cfg.branch);
}

/**
 * Register every object found on all remote branches and in the working tree (additive). With field IDs managed by `settings`,
 * the fields of the managed tables are added too (after the objects: field writes never create the registry branch);
 * `unresolved` lists the extended table names that could not be turned into a number (their fields are left out).
 */
export async function syncAll(t: Target, settings?: FieldSettings): Promise<{ added: number; branches: number; fields: number; unresolved: string[] }> {
  const s = await scanEverything(t.root, t.cfg.branch);
  const added = await merge(t.cfg, s.objects);
  const synced = settings && syncedTablesOf(settings);
  if (!synced) { return { added, branches: s.branches, fields: 0, unresolved: [] }; }
  const { fields, unresolved } = await managedFields(t, s.fields, s.tables, synced);
  return { added, branches: s.branches, fields: await mergeFields(t.cfg, fields, synced), unresolved };
}

/**
 * Empty the registry completely and fill it again with the objects found on the given branches (as listed by listSyncBranches).
 * Only those branches count: neither the checked-out working tree nor the open workspace decide anything, so the result does not
 * depend on the current checkout. Reservations made until now are discarded.
 * Of each branch only the apps its own .code-workspace file includes are taken (an entry commented out there leaves its app out);
 * a branch without a usable workspace file falls back to `apps` (the apps of the open workspace), or to all its apps without it.
 * `workspaceFile` (relative to the repo root) picks the workspace file when a branch has several.
 * With field IDs managed by `settings`, the field file is emptied and rebuilt the same way (same branches, same apps, managed tables only);
 * otherwise it is not touched.
 */
export async function rebuildFrom(
  t: Target, branches: string[], apps?: ReadonlySet<string>, workspaceFile?: string, settings?: FieldSettings,
): Promise<{ rows: number; branches: number; fallback: string[]; fields: number; unresolved: string[] }> {
  const objects: UsedEntry[] = [];
  const scanned: ScannedField[] = [];
  const tables: TableDecl[] = [];
  const fallback: string[] = [];
  for (const b of branches) {
    const onBranch = await scanRefsFull(t.root, [b]);
    let allowed: ReadonlySet<string> | undefined = await workspaceAppsOnRef(t.root, b, workspaceFile);
    if (!allowed) { fallback.push(b); allowed = apps; }
    objects.push(...(allowed ? onBranch.objects.filter(e => allowed!.has(e.app)) : onBranch.objects));
    scanned.push(...(allowed ? onBranch.fields.filter(f => allowed!.has(f.app)) : onBranch.fields));
    tables.push(...onBranch.tables);
  }
  const rows = await rebuild(t.cfg, objects); // first: it creates the branch the field file lives on
  const synced = settings && syncedTablesOf(settings);
  if (!synced) { return { rows, branches: branches.length, fallback, fields: 0, unresolved: [] }; }
  const { fields, unresolved } = await managedFields(t, scanned, tables, synced);
  return { rows, branches: branches.length, fallback, fields: await rebuildFields(t.cfg, fields, synced), unresolved };
}

// ---------- field IDs ----------

/** The app folders of the checkout (labels relative to the repo root, '.' for the root): their .alpackages hold the dependency symbols. */
async function checkoutApps(root: string): Promise<string[]> {
  let out = '';
  try { out = await git(root, ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', '*app.json']); } catch { return []; }
  return [...new Set(out.split('\0').filter(f => /(^|\/)app\.json$/i.test(f) && !/(^|\/)(\.alpackages|node_modules)\//i.test(f))
    .map(f => f.slice(0, -'app.json'.length).replace(/\/$/, '') || '.'))];
}

const symbolCache = (t: Target) => path.join(path.dirname(t.cfg.localPath), 'symbols');

/** Table name -> number from the given repo tables plus the symbol packages of the given app folders. */
function tableIndex(t: Target, repoTables: TableDecl[], apps: Iterable<string>): TableIndex {
  const cache = symbolCache(t);
  return buildTableIndex(repoTables, ...[...new Set(apps)].map(a => dependencyTables(path.join(t.root, a), cache)));
}

/** Resolve scanned fields with the repo tables and the symbols of every app of the checkout; keep the managed tables. */
async function managedFields(t: Target, scanned: ScannedField[], tables: TableDecl[], synced: SyncedTables): Promise<{ fields: FieldUsed[]; unresolved: string[] }> {
  const r = resolveFields(scanned, tableIndex(t, tables, [t.appRel, ...await checkoutApps(t.root)]));
  return { fields: r.fields.filter(f => covers(synced, f.table)), unresolved: r.unresolved.sort() };
}

/** The table number of a reference; a name that is unknown or maps to several tables throws, naming it. */
function tableNumber(ref: TableRef, index: TableIndex): number {
  if ('id' in ref) { return ref.id; }
  const name = normTableName(ref.name);
  const n = index.resolve(name);
  if (n === undefined) { throw new Error(`cannot resolve table number of '${name}': download symbols (or pass the table number).`); }
  if (n === 'ambiguous') { throw new Error(`cannot resolve table number of '${name}': the name matches several tables, pass the table number.`); }
  return n;
}

const unresolvedWarning = (name: string) =>
  `Fields of the table extension(s) of '${name}' in the working tree were not counted: its table number cannot be resolved (download symbols).`;

const offReason = (s: FieldSettings) => s.enabled
  ? 'No table is selected for field IDs (alIdSentinel.fieldIds.tables or allTables).'
  : 'Field IDs are disabled (alIdSentinel.fieldIds.enabled).';

export const NO_FIELD_REGISTRY_MESSAGE =
  'The field ID registry does not exist yet or does not cover this table. First run ' +
  '"AL ID Sentinel: Sync registry with selected branches" from the VS Code Command Palette (command line: "node cli.js sync"), ' +
  'so it is built from the branches you choose for the selected tables.';

export interface FieldReservation { managed: boolean; reason?: string; table?: number; ids: number[]; warnings: string[] }

/**
 * Reserve the next field IDs of a table for the app of `t`. Feature off or table not selected: `managed: false`, no network.
 * An unresolvable table name throws; a field registry that is missing or was not synced for the table throws a
 * FieldRegistryError with NO_FIELD_REGISTRY_MESSAGE (field reservations never create the registry).
 */
export async function reserveFieldIds(t: Target, settings: FieldSettings, table: TableRef, count = 1): Promise<FieldReservation> {
  const synced = syncedTablesOf(settings);
  if (!synced) { return { managed: false, reason: offReason(settings), ids: [], warnings: [] }; }
  const scans = [...(await scanWorkingTreeFull(t.root)).values()];
  const index = tableIndex(t, scans.flatMap(s => s.tables), [t.appRel]);
  const no = tableNumber(table, index);
  if (!covers(synced, no)) {
    return { managed: false, reason: `Field IDs are not managed for table ${no}.`, table: no, ids: [], warnings: [] };
  }
  // only this app's fields: the index holds this app's symbols, so another app's extension names could not be resolved here
  const { fields, unresolved } = resolveFields(scans.flatMap(s => s.fields).filter(f => f.app === t.appRel), index);
  const localUsed = fields.filter(f => f.table === no).map(f => f.id);
  try {
    const r = await allocateField(t.cfg, { table: no, app: t.appRel, ranges: t.app.ranges, step: settings.step, count: clampCount(count), localUsed });
    return { managed: true, table: no, ids: r.ids, warnings: unresolved.sort().map(unresolvedWarning) };
  } catch (e) {
    if (e instanceof FieldRegistryError) { throw new FieldRegistryError(e.code, NO_FIELD_REGISTRY_MESSAGE); }
    throw e;
  }
}

export type FieldPeek = { status: 'ok'; id: number } | { status: 'unmanaged' } | { status: 'needs-sync' } | { status: 'unresolved' };

/** Next field ID from the local snapshot + working-tree index, no network (IntelliSense). */
export async function peekLocalField(t: Target, settings: FieldSettings, table: TableRef): Promise<FieldPeek> {
  const synced = syncedTablesOf(settings);
  if (!synced) { return { status: 'unmanaged' }; }
  const scans = await localScans(t.root);
  const index = tableIndex(t, scans.flatMap(s => s.tables), [t.appRel]);
  let no: number;
  try { no = tableNumber(table, index); } catch { return { status: 'unresolved' }; }
  if (!covers(synced, no)) { return { status: 'unmanaged' }; }
  const snap = readFieldsFast(t.cfg);
  if (!snap?.synced || !covers(snap.synced, no)) { return { status: 'needs-sync' }; }
  const app = cell(t.appRel);
  const local = resolveFields(scans.flatMap(s => s.fields), index).fields.filter(f => f.app === t.appRel && f.table === no);
  const used = new Set([...snap.rows.filter(r => r.table === no && r.app === app).map(r => r.id), ...local.map(f => f.id)]);
  return { status: 'ok', id: pickNextField(t.app.ranges, used, settings.step, 1)[0] };
}

/** A resolved field (e.g. an orphan found earlier) as a scanned one. */
const asScanned = (f: ScannedField | FieldUsed): ScannedField => 'ref' in f ? f : { app: f.app, ref: { id: f.table }, id: f.id };

/**
 * Of the fields that disappeared from a file, those that can be released: managed table, reserved by this user for the same app,
 * and the triple (app, table, id) declared nowhere any more (working tree, local and remote branches, stash). Same `thorough`
 * rule as findOrphans. A stash's untracked file has no app: a field there with the same table and id counts for every app.
 */
export async function findFieldOrphans(t: Target, settings: FieldSettings, gone: (ScannedField | FieldUsed)[], thorough = false): Promise<FieldUsed[]> {
  const synced = syncedTablesOf(settings);
  if (!synced || gone.length === 0) { return []; }
  const snap = thorough ? await readFields(t.cfg) : readFieldsFast(t.cfg);
  if (!snap) { return []; }
  const goneFields = gone.map(asScanned);
  const local = thorough ? [...(await scanWorkingTreeFull(t.root)).values()] : await localScans(t.root);
  const apps = new Set([t.appRel, ...goneFields.map(f => f.app)]);
  const localTables = local.flatMap(s => s.tables);
  const me = await whoAmI(t.cfg);
  let candidates = resolveFields(goneFields, tableIndex(t, localTables, apps)).fields.filter(f => covers(synced, f.table) &&
    snap.rows.some(r => r.table === f.table && r.id === f.id && r.app === cell(f.app) && r.by === me));
  if (candidates.length === 0) { return []; }

  const key = (app: string, f: FieldUsed) => `${cell(app)} ${f.table} ${f.id}`;
  const declaredIn = (fields: FieldUsed[]) => {
    const keys = new Set(fields.map(f => key(f.app, f)));
    return (f: FieldUsed) => keys.has(key(f.app, f)) || keys.has(key('?', f));
  };
  const inTree = declaredIn(resolveFields(local.flatMap(s => s.fields), tableIndex(t, localTables, apps)).fields);
  candidates = candidates.filter(f => !inTree(f));
  if (candidates.length === 0) { return []; }
  const refs = await scanRefsFull(t.root, await allCommits(t.root, thorough), '?');
  const onRefs = declaredIn(resolveFields(refs.fields, tableIndex(t, [...localTables, ...refs.tables], apps)).fields);
  return candidates.filter(f => !onRefs(f));
}

/** Re-check the field orphans with fresh data and delete their registry rows. Returns the fields actually released. */
export async function releaseFieldOrphans(t: Target, settings: FieldSettings, gone: (ScannedField | FieldUsed)[]): Promise<FieldUsed[]> {
  const orphans = await findFieldOrphans(t, settings, gone, true);
  return orphans.length ? releaseFields(t.cfg, orphans) : [];
}

export const NO_REGISTRY_MESSAGE =
  'The ID registry does not exist yet in this repository. First run "AL ID Sentinel: Sync registry with selected branches" ' +
  'from the VS Code Command Palette (command line: "node cli.js sync"), so it is built from the branches you choose.';

/**
 * Reserve IDs for a new object, but only if the registry already exists: IntelliSense, the command, the agent tool and the CLI
 * never create it (it would be seeded from the checkout only). Create it with Sync first.
 */
export async function reserveIds(t: Target, type: string, count = 1): Promise<AllocateResult> {
  checkType(type);
  if (!(await registryExists(t.cfg))) { throw new Error(NO_REGISTRY_MESSAGE); }
  return allocateFor(t, type, count);
}

/** Reserve IDs for a new object. The first use in a repository creates the registry, seeded from the working tree. */
export async function allocateFor(t: Target, type: string, count = 1): Promise<AllocateResult> {
  const objType = checkType(type);
  const localUsed = (await scanWorkingTree(t.root)).filter(e => e.type === objType).map(e => e.id);
  return allocate(t.cfg, { type: objType, app: t.appRel, ranges: t.app.ranges, count: clampCount(count), localUsed });
}

/**
 * Of the declarations that disappeared from a file, those that can be released: registered for the same app (whoever reserved them:
 * anyone may free an ID), and declared nowhere any more (working tree, local and remote branches other than the current one, stash).
 * The current branch does not count: its last commit still holds a file that was just deleted. `thorough` fetches all remotes and reads a
 * fresh registry and a full working-tree scan (network, used right before releasing); otherwise everything is local.
 */
export async function findOrphans(t: Target, gone: UsedEntry[], thorough = false): Promise<UsedEntry[]> {
  const rows = thorough ? await read(t.cfg) : readFast(t.cfg);
  if (!rows || gone.length === 0) { return []; }
  const seen = new Set<string>();
  let candidates = gone.filter(e => {
    const k = entryKey(e);
    if (seen.has(k)) { return false; }
    seen.add(k);
    return rows.some(r => r.type === e.type && r.id === e.id && r.app === cell(e.app));
  });
  if (candidates.length === 0) { return []; }

  // (type, ID) is unique across apps: declared in any app, anywhere, means still in use
  const typeId = (e: { type: string; id: number }) => `${e.type} ${e.id}`;
  // only these few (type, ID) pairs are looked for, never the whole tree or all branches parsed: that took ~10 s on a big repository
  const inTree = thorough
    ? await declaredInWorkingTree(t.root, candidates)
    : new Set((await localScans(t.root)).flatMap(s => s.objects).map(typeId));
  candidates = candidates.filter(e => !inTree.has(typeId(e)));
  if (candidates.length === 0) { return []; }
  const onRefs = await declaredOnRefs(t.root, await allCommits(t.root, thorough, true), candidates);
  return candidates.filter(e => !onRefs.has(typeId(e)));
}

/** Re-check the orphans with fresh data and delete their registry rows. Returns the IDs actually released. */
export async function releaseOrphans(t: Target, gone: UsedEntry[]): Promise<UsedEntry[]> {
  const orphans = await findOrphans(t, gone, true);
  return orphans.length ? release(t.cfg, orphans) : [];
}

/**
 * Free object IDs by number (what an agent does right after deleting a file, outside the file watcher). Same safety as the watcher:
 * a row is deleted only for an ID registered for this app and declared nowhere else. `kept` holds the others, in input order.
 */
export async function releaseIds(t: Target, type: string, ids: number[]): Promise<{ released: number[]; kept: number[] }> {
  const objType = checkType(type);
  if (!Array.isArray(ids) || ids.length === 0) { throw new Error('Give at least one ID to release.'); }
  for (const id of ids) {
    if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 1) { throw new Error(`An object ID must be a positive integer, got "${id}".`); }
  }
  const unique = [...new Set(ids)];
  if (unique.length > 20) { throw new Error('Release at most 20 IDs per call.'); }
  if (!(await registryExists(t.cfg))) { throw new Error(NO_REGISTRY_MESSAGE); }
  const done = await releaseOrphans(t, unique.map(id => ({ type: objType, id, app: t.appRel })));
  const released = unique.filter(id => done.some(e => e.id === id));
  return { released, kept: unique.filter(id => !released.includes(id)) };
}

// ---------- customer license (AL-License.md on the registry branch) ----------

/** Registered IDs and the stored license, both from the tip of this machine's copy of origin/<registry branch> (no network). A corrupt license reads as none. */
export async function readRegistryTip(t: Target): Promise<{ rows: Row[]; license?: License } | undefined> {
  const tip = await readTip(t.cfg);
  if (!tip) { return undefined; }
  return { rows: tip.objects, license: tip.license === undefined ? undefined : parseLicenseMd(tip.license) };
}

/** Numbers of the tables of the working tree declared with `TableType = Temporary`: they take no license ID. */
export async function temporaryTableIds(t: Target): Promise<Set<number>> {
  return new Set((await localScans(t.root)).flatMap(s => s.tables).filter(x => x.temporary).map(x => x.id));
}

/** Store `license` on the registry branch, replacing the previous one. The registry must already exist (the license never creates it). */
export async function loadLicenseFor(t: Target, license: License, source: string): Promise<void> {
  if (!(await registryExists(t.cfg))) { throw new Error(NO_REGISTRY_MESSAGE); }
  await loadLicense(t.cfg, renderLicenseMd(license, await whoAmI(t.cfg), new Date().toISOString().slice(0, 10), source));
}

/** The warning for IDs just reserved, or undefined: no license, nothing outside it, or any failure (the license never gets in the way of a reservation). */
export async function licenseWarningFor(t: Target, type: string, ids: number[]): Promise<string | undefined> {
  try {
    const license = (await readRegistryTip(t))?.license;
    return license ? licenseWarning(license, type, ids) : undefined;
  } catch { return undefined; }
}
