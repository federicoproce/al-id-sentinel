import * as path from 'path';
import * as vscode from 'vscode';
import { FIELD_SETTING_KEYS, FieldSettings, normalizeFieldSettings } from './fieldconfig';
import { Target, resolveHint, resolveTarget, selectWorkspaceApps } from './project';

/** The field-ID settings of the workspace (scope window: one value per workspace, never per app folder). */
export function readFieldSettings(): FieldSettings {
  const c = vscode.workspace.getConfiguration();
  const K = FIELD_SETTING_KEYS;
  return normalizeFieldSettings({ enabled: c.get(K.enabled), tables: c.get(K.tables), allTables: c.get(K.allTables), step: c.get(K.step) });
}

/** An absolute path for a path given by an agent (absolute, or relative to a workspace folder). */
export function absolutePath(hint: string): string {
  return resolveHint(hint, (vscode.workspace.workspaceFolders ?? []).map(f => f.uri.fsPath));
}

/**
 * One target per Git repository of the workspace (any app of it will do), with the apps of that repository that are part
 * of the workspace (folders relative to the repo root, as in the registry's App column): for operations that concern all of them.
 */
export async function repoTargets(ctx: vscode.ExtensionContext): Promise<{ target: Target; apps: Set<string>; workspaceFile?: string }[]> {
  const found = (await vscode.workspace.findFiles('**/app.json', '**/{node_modules,.alpackages,.snapshots,.git}/**', 500))
    .map(u => u.fsPath).sort();
  const appJsons = selectWorkspaceApps(found, (vscode.workspace.workspaceFolders ?? []).map(f => f.uri.fsPath));
  if (appJsons.length === 0) { throw new Error('No app.json found in the workspace.'); }
  const byRepo = new Map<string, { target: Target; apps: Set<string>; workspaceFile?: string }[][number]>();
  const wsUri = vscode.workspace.workspaceFile;
  for (const a of appJsons) {
    try {
      const t = await resolveTarget(a, ctx.globalStorageUri.fsPath);
      const rel = wsUri?.scheme === 'file' ? path.relative(t.root, wsUri.fsPath).split(path.sep).join('/') : '';
      const repo = byRepo.get(t.cfg.localPath) ?? { target: t, apps: new Set<string>(), workspaceFile: rel && !rel.startsWith('..') ? rel : undefined };
      repo.apps.add(t.appRel);
      byRepo.set(t.cfg.localPath, repo);
    } catch { /* an app outside a repository, or without origin: not ours to rebuild */ }
  }
  if (byRepo.size === 0) { throw new Error('No app of the workspace is in a Git repository with an "origin" remote.'); }
  return [...byRepo.values()];
}

/**
 * The app to work on: the given path, else the active editor's file, else the only app of the workspace.
 * With several apps and no hint, `interactive` asks the user; otherwise it is an error (agents must pass a path).
 */
export async function targetFor(ctx: vscode.ExtensionContext, hint?: string, interactive = false): Promise<Target> {
  const storage = ctx.globalStorageUri.fsPath;
  if (hint) {
    const folders = (vscode.workspace.workspaceFolders ?? []).map(f => f.uri.fsPath);
    return resolveTarget(resolveHint(hint, folders), storage);
  }
  const active = vscode.window.activeTextEditor?.document.uri;
  if (active?.scheme === 'file') {
    try { return await resolveTarget(active.fsPath, storage); } catch { /* not inside an app: fall through */ }
  }
  const apps = (await vscode.workspace.findFiles('**/app.json', '**/{node_modules,.alpackages,.snapshots,.git}/**', 100))
    .map(u => u.fsPath).sort();
  if (apps.length === 1) { return resolveTarget(apps[0], storage); }
  if (apps.length === 0) { throw new Error('No app.json found in the workspace.'); }
  if (!interactive) { throw new Error('Several AL apps in the workspace: pass targetFilePath (the path of the new .al file).'); }
  const pick = await vscode.window.showQuickPick(
    apps.map(a => ({ label: vscode.workspace.asRelativePath(path.dirname(a)), a })), { placeHolder: 'AL app' });
  if (!pick) { throw new Error('No app selected.'); }
  return resolveTarget(pick.a, storage);
}
