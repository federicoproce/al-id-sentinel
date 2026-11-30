import * as path from 'path';
import * as vscode from 'vscode';
import { OBJECT_TYPES, UsedEntry, findAppJsonUp, loadApp } from './appinfo';
import { registerCompletion } from './completion';
import { FieldSettings, syncedTablesOf } from './fieldconfig';
import { FieldUsed, ScannedField, TableRef, tableAtOffset, tablesIn } from './fields';
import {
  Gone, Target, findFieldOrphans, findOrphans, listSyncBranches, rebuildFrom, releaseFieldOrphans, releaseOrphans, removeLocalFile,
  reserveFieldIds, reserveIds, resolveTarget, trackRepo, updateLocalFile,
} from './project';
import { notifyIfOutsideLicense, refreshLicenseView, registerLicenseView } from './licenseview';
import { findOutOfRange, formatRanges } from './rangecheck';
import { refreshIfStale } from './registry';
import { registerTools, showFieldWarnings, tableLabel } from './tools';
import { readFieldSettings, repoTargets, targetFor } from './workspace';

/** What `activate` returns: nothing yet (the end-to-end tests only need the extension to be activated). */
export interface ExtensionApi {}

export function activate(context: vscode.ExtensionContext): ExtensionApi {
  const api: ExtensionApi = {};
  registerTools(context);
  registerCompletion(context);
  registerLicenseView(context);

  const guard = async (fn: () => Promise<void>) => {
    try { await fn(); }
    catch (e) { vscode.window.showErrorMessage(`AL ID Sentinel: ${(e as Error).message}`); }
  };

  // An index of the IDs declared in the working tree, kept current file by file (edits, branch switch, pull, Copilot discard).
  // It serves IntelliSense and tells which declarations disappeared: those may be released (see offerRelease).
  void vscode.workspace.findFiles('**/app.json', '**/{node_modules,.alpackages,.snapshots,.git}/**', 100)
    .then(apps => Promise.all(apps.map(a => trackRepo(a.fsPath).catch(() => undefined))));
  const watcher = vscode.workspace.createFileSystemWatcher('**/*.al');
  const releaser = offerRelease(context);
  const update = (uri: vscode.Uri) => { // the license view reads the index too (temporary tables take no license ID)
    void updateLocalFile(uri.fsPath).then(g => { releaser.add(uri.fsPath, g); refreshLicenseView(); }, () => undefined);
  };

  // IDs typed by hand outside the app's idRange: a warning on the ID, refreshed every time the file is saved.
  const rangeWarnings = vscode.languages.createDiagnosticCollection('alIdSentinel');

  context.subscriptions.push(
    watcher,
    releaser,
    rangeWarnings,
    vscode.workspace.onDidSaveTextDocument(doc => checkRange(doc, rangeWarnings)),
    watcher.onDidDelete(uri => rangeWarnings.delete(uri)),
    watcher.onDidCreate(update),
    watcher.onDidChange(update),
    watcher.onDidDelete(uri => { void removeLocalFile(uri.fsPath).then(g => releaser.add(uri.fsPath, g), () => undefined); }),

    vscode.commands.registerCommand('alIdSentinel.allocate', () => guard(async () => {
      const type = await vscode.window.showQuickPick(OBJECT_TYPES, { placeHolder: 'Object type' });
      if (!type) { return; }
      const t = await targetFor(context, undefined, true);
      const r = await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: `Reserving ${type} ID for ${t.app.name}…` },
        () => reserveIds(t, type, 1));
      const editor = vscode.window.activeTextEditor;
      if (editor) { await editor.edit(b => b.insert(editor.selection.active, String(r.ids[0]))); }
      vscode.window.showInformationMessage(`Reserved ${type} ${r.ids[0]} for ${t.app.name}.`);
      void notifyIfOutsideLicense(t, type, r.ids);
      refreshLicenseView();
    })),

    vscode.commands.registerCommand('alIdSentinel.allocateField', () => guard(async () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor || editor.document.uri.scheme !== 'file') { throw new Error('Open the .al file of the table or table extension first.'); }
      const doc = editor.document;
      const table = await pickTable(doc.getText(), doc.offsetAt(editor.selection.active));
      if (!table) { return; }
      const t = await targetFor(context, doc.uri.fsPath, true);
      const r = await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: `Reserving field ID of table ${tableLabel(table)} for ${t.app.name}…` },
        () => reserveFieldIds(t, readFieldSettings(), table, 1));
      if (!r.managed) {
        vscode.window.showInformationMessage(`Field IDs are not managed for table ${r.table ?? tableLabel(table)}: choose the ID by hand. ${r.reason ?? ''}`.trim());
        return;
      }
      showFieldWarnings(r.warnings);
      await editor.edit(b => b.insert(editor.selection.active, String(r.ids[0])));
      vscode.window.showInformationMessage(`Reserved field ${r.ids[0]} of table ${r.table} for ${t.app.name}.`);
    })),

    vscode.commands.registerCommand('alIdSentinel.sync', () => guard(async () => {
      // Per repository (normally one), never per app: the registry is emptied and rebuilt for all the apps of the workspace.
      for (const { target: t, apps, workspaceFile } of await repoTargets(context)) {
        const repoName = path.basename(t.root);
        const available = await vscode.window.withProgress(
          { location: vscode.ProgressLocation.Notification, title: `Fetching remote branches of ${repoName}…` },
          () => listSyncBranches(t));
        const settings = readFieldSettings();
        const withFields = syncedTablesOf(settings) !== undefined;
        const picked = await vscode.window.showQuickPick(
          available.map(label => ({ label })),
          {
            canPickMany: true,
            title: withFields
              ? `Sync registry of ${repoName}: the object and field registry files will be EMPTIED and rebuilt (field ID reservations are discarded too)`
              : `Sync registry of ${repoName}: the registry file will be EMPTIED and rebuilt`,
            placeHolder: `Select the remote branches to read, apps taken from each branch's own .code-workspace file (the checkout is not read)`,
          });
        if (!picked) { return; }
        const r = await vscode.window.withProgress(
          { location: vscode.ProgressLocation.Notification, title: `Rebuilding the registry of ${repoName} from ${picked.length} branch(es)…` },
          () => rebuildFrom(t, picked.map(p => p.label), apps, workspaceFile, settings));
        vscode.window.showInformationMessage(
          `Registry of ${repoName} rebuilt: ${r.rows} ID(s)${withFields ? ` and ${r.fields} field row(s)` : ''} from ${r.branches} branch(es).`);
        refreshLicenseView();
        if (r.fallback.length) {
          vscode.window.showWarningMessage(`No usable .code-workspace file on ${r.fallback.join(', ')}: the apps of the open workspace were used for ${r.fallback.length === 1 ? 'it' : 'them'}.`);
        }
        if (r.unresolved.length) {
          vscode.window.showWarningMessage(
            `AL ID Sentinel: the fields of the table extension(s) of ${r.unresolved.map(n => `'${n}'`).join(', ')} were NOT registered: ` +
            'their table number cannot be resolved (download symbols, then Sync again). A field ID collision on those tables is possible.');
        }
      }
    })),
  );
  return api;
}

/** Replace the warnings of a saved .al file: one per object or table-extension field ID that is not inside the app's idRange(s). */
function checkRange(doc: vscode.TextDocument, collection: vscode.DiagnosticCollection): void {
  if (doc.uri.scheme !== 'file' || !doc.fileName.toLowerCase().endsWith('.al')) { return; }
  try {
    const appJson = findAppJsonUp(doc.uri.fsPath);
    if (!appJson) { collection.delete(doc.uri); return; }
    const app = loadApp(appJson);
    const found = findOutOfRange(doc.getText(), app.ranges, readFieldSettings().enabled);
    collection.set(doc.uri, found.map(f => {
      const start = doc.positionAt(f.offset);
      const d = new vscode.Diagnostic(
        new vscode.Range(start, doc.positionAt(f.offset + f.length)),
        `${f.label} is outside the idRange of ${app.name} (${formatRanges(app.ranges)}).`,
        vscode.DiagnosticSeverity.Warning);
      d.source = 'AL ID Sentinel';
      d.code = 'idOutOfRange';
      return d;
    }));
  } catch { collection.delete(doc.uri); } // unreadable app.json: not ours to report
}

/** The table of the field to reserve: the one around the cursor, else one of the file's tables, else a number typed by the user. */
async function pickTable(text: string, offset: number): Promise<TableRef | undefined> {
  const here = tableAtOffset(text, offset);
  if (here) { return here; }
  const found = tablesIn(text);
  if (found.length === 1) { return found[0].ref; }
  if (found.length > 1) {
    return (await vscode.window.showQuickPick(found.map(f => ({ label: f.label, ref: f.ref })), { placeHolder: 'Table of the new field' }))?.ref;
  }
  const typed = await vscode.window.showInputBox({
    prompt: 'Table number of the new field (for a table extension: the number of the extended table)',
    validateInput: v => /^\s*\d+\s*$/.test(v) && Number(v) >= 1 && Number.isSafeInteger(Number(v)) ? undefined : 'A positive table number',
  });
  return typed === undefined ? undefined : { id: Number(typed) };
}

/**
 * Collects declarations that disappeared (file deleted, ID changed, Copilot discard) for a short while, keeps those registered
 * that exist nowhere any more (whoever reserved them), and deletes their registry rows without asking (objects; fields still ask). A branch switch asks nothing:
 * the objects are still on the branch that was left.
 */
function offerRelease(ctx: vscode.ExtensionContext): vscode.Disposable & { add(file: string, gone: Gone): void } {
  let pending: { file: string; gone: Gone }[] = [];
  let timer: NodeJS.Timeout | undefined;

  const releaseObjects = async (t: Target, gone: UsedEntry[]) => {
    const orphans = await findOrphans(t, gone);
    if (orphans.length === 0) { return; }
    const list = orphans.map(e => `${e.type} ${e.id}`).join(', ');
    // No question: the object is gone, so is its row (releaseOrphans checks again with fresh data and keeps what is still declared).
    const released = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: `Releasing ${list}…` },
      () => releaseOrphans(t, orphans));
    const kept = orphans.filter(o => !released.some(r => r.type === o.type && r.id === o.id));
    if (released.length) { refreshLicenseView(); vscode.window.showInformationMessage(`AL ID Sentinel: released ${released.map(e => `${e.type} ${e.id}`).join(', ')} (no longer declared anywhere).`); }
    if (kept.length) { vscode.window.showWarningMessage(`Kept ${kept.map(e => `${e.type} ${e.id}`).join(', ')}: declared again, or still in use on another branch.`); }
  };

  // same rules as objects, per (app, table, field ID); only managed tables (findFieldOrphans returns nothing with the feature off)
  const releaseFields = async (t: Target, settings: FieldSettings, gone: ScannedField[]) => {
    const orphans = await findFieldOrphans(t, settings, gone);
    if (orphans.length === 0) { return; }
    const label = (f: FieldUsed) => `${f.id} of table ${f.table} (${f.app})`;
    const same = (a: FieldUsed, b: FieldUsed) => a.app === b.app && a.table === b.table && a.id === b.id;
    const list = orphans.map(label).join(', ');
    const answer = await vscode.window.showInformationMessage(
      `AL ID Sentinel: Field(s) ${list} no longer declared anywhere (working tree, branches, stash). Release in the registry?`, 'Release', 'Keep');
    if (answer !== 'Release') { return; }
    const released = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: `Releasing field(s) ${list}…` },
      () => releaseFieldOrphans(t, settings, orphans));
    const kept = orphans.filter(o => !released.some(r => same(r, o)));
    if (released.length) { vscode.window.showInformationMessage(`Released field(s) ${released.map(label).join(', ')}.`); }
    if (kept.length) { vscode.window.showWarningMessage(`Kept field(s) ${kept.map(label).join(', ')}: still in use on another branch or reserved by someone else.`); }
  };

  const flush = async () => {
    const batch = pending;
    pending = [];
    const byRegistry = new Map<string, { t: Target; objects: UsedEntry[]; fields: ScannedField[] }>(); // one registry per repository
    for (const { file, gone } of batch) {
      try {
        const t = await resolveTarget(file, ctx.globalStorageUri.fsPath);
        const g = byRegistry.get(t.cfg.localPath) ?? { t, objects: [], fields: [] };
        g.objects.push(...gone.objects);
        g.fields.push(...gone.fields);
        byRegistry.set(t.cfg.localPath, g);
      } catch { /* not in an app or not in a repository */ }
    }
    const settings = readFieldSettings();
    for (const { t, objects, fields } of byRegistry.values()) {
      // The local copy of the registry may not know the rows yet (reserved through the CLI or by another window, never fetched here):
      // fetch first, or the quick check finds nothing to release and no question is ever asked. Offline is fine: it keeps the old copy.
      if (objects.length) { await refreshIfStale(t.cfg, 0); }
      try { await releaseObjects(t, objects); }
      catch (e) { vscode.window.showErrorMessage(`AL ID Sentinel: could not release the IDs (${(e as Error).message}).`); }
      try { await releaseFields(t, settings, fields); }
      catch (e) { vscode.window.showErrorMessage(`AL ID Sentinel: could not release the field IDs (${(e as Error).message}).`); }
    }
  };

  return {
    add(file, gone) {
      if (gone.objects.length === 0 && gone.fields.length === 0) { return; }
      pending.push({ file, gone });
      if (timer) { clearTimeout(timer); }
      timer = setTimeout(() => { timer = undefined; void flush(); }, 2000); // one question for a multi-file discard; a rename cancels out
    },
    dispose() { if (timer) { clearTimeout(timer); } },
  };
}

export function deactivate(): void { /* nothing to clean up */ }
