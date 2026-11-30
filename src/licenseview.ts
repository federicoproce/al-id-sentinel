// The customer-license panel: a native tree in its own Activity Bar view, the "Load license file" command and the
// warning shown when a reserved ID is outside the license. The numbers come from the registry branch (see project.ts).
import * as path from 'path';
import * as vscode from 'vscode';
import {
  DEFAULT_THRESHOLDS, INCLUDED_LABEL, LicenseNode, Severity, Thresholds, Usage, computeUsage, decodeLicenseBytes, licenseNodes, parseLicenseTxt,
} from './license';
import { Target, licenseWarningFor, loadLicenseFor, readRegistryTip, temporaryTableIds } from './project';
import { refreshIfStale } from './registry';
import { repoTargets } from './workspace';

type State = 'ok' | 'no-license' | 'no-registry' | 'error';
interface Source { state: State; usage?: Usage; message?: string }
type Item = { kind: 'customer'; usage: Usage } | { kind: 'node'; node: LicenseNode };

const STATE_KEY = 'alIdSentinel.licenseState';
const REFRESH_MS = 60_000;

const changed = new vscode.EventEmitter<void>();

/** Redraw the panel (after a reservation, a release, a Sync or a license load). Safe to call before the view exists. */
export const refreshLicenseView = (): void => changed.fire();

function thresholds(): Thresholds {
  const c = vscode.workspace.getConfiguration('alIdSentinel.license');
  return {
    criticalFree: c.get<number>('criticalFree', DEFAULT_THRESHOLDS.criticalFree),
    warningPercent: c.get<number>('warningPercent', DEFAULT_THRESHOLDS.warningPercent),
  };
}

const COLOR: Record<Severity, string> = { critical: 'charts.red', warning: 'charts.yellow', ok: 'charts.green' };
const dot = (s: Severity) => new vscode.ThemeIcon('circle-filled', new vscode.ThemeColor(COLOR[s]));

class LicenseTree implements vscode.TreeDataProvider<Item> {
  readonly onDidChangeTreeData = changed.event;
  view?: vscode.TreeView<Item>;
  private source: Source = { state: 'no-registry' };

  constructor(private readonly ctx: vscode.ExtensionContext) {}

  /** The first repository of the workspace whose registry holds a license (one workspace is one customer). */
  private async load(): Promise<Source> {
    let targets: { target: Target }[];
    try { targets = await repoTargets(this.ctx); }
    catch (e) { return { state: 'error', message: (e as Error).message }; }
    let registry = false;
    for (const { target } of targets) {
      try {
        const tip = await readRegistryTip(target);
        if (!tip) { continue; }
        registry = true;
        if (tip.license) { return { state: 'ok', usage: computeUsage(tip.license, tip.rows, thresholds(), await temporaryTableIds(target)) }; }
      } catch { /* try the next repository */ }
    }
    return { state: registry ? 'no-license' : 'no-registry' };
  }

  async getChildren(item?: Item): Promise<Item[]> {
    if (!item) {
      this.source = await this.load();
      void vscode.commands.executeCommand('setContext', STATE_KEY, this.source.state);
      if (this.view) { this.view.message = this.source.state === 'error' ? this.source.message : undefined; }
      return this.source.usage ? [{ kind: 'customer', usage: this.source.usage }] : [];
    }
    if (item.kind === 'customer') { return licenseNodes(item.usage).map(node => ({ kind: 'node', node })); }
    return item.node.children.map(node => ({ kind: 'node', node }));
  }

  getTreeItem(item: Item): vscode.TreeItem {
    if (item.kind === 'customer') {
      const ti = new vscode.TreeItem(item.usage.customer || 'License', vscode.TreeItemCollapsibleState.Expanded);
      ti.iconPath = new vscode.ThemeIcon('organization');
      return ti;
    }
    const n = item.node;
    const state = n.children.length === 0 ? vscode.TreeItemCollapsibleState.None
      : n.kind === 'outside' || n.kind === 'outsideType' ? vscode.TreeItemCollapsibleState.Expanded : vscode.TreeItemCollapsibleState.Collapsed;
    const ti = new vscode.TreeItem(n.label, state);
    ti.description = n.description;
    ti.iconPath = n.kind === 'outside' ? new vscode.ThemeIcon('warning', new vscode.ThemeColor(COLOR.critical))
      : n.kind === 'range' && n.severity === 'ok' ? new vscode.ThemeIcon('symbol-number')      : dot(n.severity);
    return ti;
  }
}

/** Fetch each registry of the workspace in the background (never creating one), then redraw: colleagues' reservations and licenses show up. */
async function fetchAndRefresh(ctx: vscode.ExtensionContext, force: boolean): Promise<void> {
  try {
    for (const { target } of await repoTargets(ctx)) { await refreshIfStale(target.cfg, force ? 0 : undefined); }
  } catch { /* nothing to fetch */ }
  refreshLicenseView();
}

async function loadLicenseCommand(ctx: vscode.ExtensionContext): Promise<void> {
  const picked = await vscode.window.showOpenDialog({
    canSelectMany: false, openLabel: 'Load license', filters: { 'License (txt)': ['txt'], 'All files': ['*'] },
  });
  if (!picked?.[0]) { return; }
  try {
    const file = picked[0];
    const { license, ignored, moduleSection } = parseLicenseTxt(decodeLicenseBytes(Buffer.from(await vscode.workspace.fs.readFile(file))), path.basename(file.fsPath));
    const targets = (await repoTargets(ctx)).map(x => x.target);
    let t = targets[0];
    if (targets.length > 1) {
      const choice = await vscode.window.showQuickPick(targets.map(x => ({ label: path.basename(x.root), target: x })), { placeHolder: 'Repository for this license' });
      if (!choice) { return; }
      t = choice.target;
    }
    await refreshIfStale(t.cfg, 0); // the confirmation must name the license on the branch now, not the one seen at the last fetch
    const current = (await readRegistryTip(t))?.license;
    if (current) {
      const answer = await vscode.window.showWarningMessage(
        `A license is already loaded (${current.customer}, ${current.ranges.length} range(s), loaded by ${current.loadedBy ?? '?'} on ${current.date ?? '?'}). ` +
        `Replace it with this one (${license.customer}, ${license.ranges.length} range(s))?`, { modal: true }, 'Replace');
      if (answer !== 'Replace') { return; }
    }
    await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: 'Loading the license…' },
      () => loadLicenseFor(t, license, path.basename(file.fsPath)));
    const included = license.ranges.filter(r => r.included).length;
    const text = `License loaded: ${license.ranges.length} range(s)` + (included ? ` (${included} ${INCLUDED_LABEL}).` : '.') +
      (ignored ? ` ${ignored} line(s) ignored (From > To).` : '');
    if (moduleSection) { vscode.window.showInformationMessage(text); }
    else {
      vscode.window.showWarningMessage(`${text} The file has no "Module Objects and Permissions" section: objects included in modules ` +
        '(e.g. tables 50000–50009 of Essentials) will show as outside the license. Load the full license export.');
    }
  } catch (e) {
    vscode.window.showErrorMessage(`AL ID Sentinel: ${(e as Error).message}`);
  } finally {
    refreshLicenseView();
  }
}

/** After a reservation: tell the user when an ID is outside the customer license. The ID stays assigned; nothing here can fail a reservation. */
export async function notifyIfOutsideLicense(t: Target, type: string, ids: number[]): Promise<void> {
  try {
    const text = await licenseWarningFor(t, type, ids);
    if (!text) { return; }
    const answer = await vscode.window.showWarningMessage(`AL ID Sentinel: ${text}`, 'Load license…', 'Ignore');
    if (answer === 'Load license…') { await vscode.commands.executeCommand('alIdSentinel.loadLicense'); }
  } catch { /* never in the way of a reservation */ }
}

export function registerLicenseView(ctx: vscode.ExtensionContext): void {
  const tree = new LicenseTree(ctx);
  const view = vscode.window.createTreeView<Item>('alIdSentinel.license', { treeDataProvider: tree });
  tree.view = view;

  let timer: NodeJS.Timeout | undefined;
  const start = () => { timer ??= setInterval(refreshLicenseView, REFRESH_MS); }; // local reads only, no network
  const stop = () => { if (timer) { clearInterval(timer); timer = undefined; } };

  ctx.subscriptions.push(
    view,
    view.onDidChangeVisibility(e => {
      if (e.visible) { start(); void fetchAndRefresh(ctx, false); } else { stop(); }
    }),
    vscode.commands.registerCommand('alIdSentinel.refreshLicense', () => fetchAndRefresh(ctx, true)),
    vscode.commands.registerCommand('alIdSentinel.loadLicense', () => loadLicenseCommand(ctx)),
    { dispose: stop },
  );
  if (view.visible) { start(); void fetchAndRefresh(ctx, false); }
}
