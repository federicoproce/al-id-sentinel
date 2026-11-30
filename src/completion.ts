// Ctrl+Space / auto-popup after "table ", "page 5", ... : suggests the next free ID without involving Copilot.
// Same for "field(" inside a table or tableextension whose field IDs are managed: the next free field ID of that table.
// The suggestion comes from the local registry copy (fast, no network); the ID is reserved for real when the item is accepted.
import * as vscode from 'vscode';
import { matchDeclarationPrefix } from './appinfo';
import { TableRef, tableAtOffset } from './fields';
import { notifyIfOutsideLicense, refreshLicenseView } from './licenseview';
import { NO_FIELD_REGISTRY_MESSAGE, NO_REGISTRY_MESSAGE, peekLocal, peekLocalField, reserveFieldIds, reserveIds, resolveTarget } from './project';
import { ensureRegistry, freshenForSuggestion, readFast, refreshInBackground, registryExists } from './registry';
import { showFieldWarnings, tableLabel } from './tools';
import { readFieldSettings } from './workspace';

const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));

/** A warning with the Sync button, at most once a minute (the popup fires on every keystroke, do not stack warnings). */
function throttledSyncWarning(message: string): () => void {
  let last = 0;
  return () => {
    if (Date.now() - last < 60_000) { return; }
    last = Date.now();
    const run = 'Run Sync registry';
    void vscode.window.showWarningMessage(`AL ID Sentinel: ${message}`, run).then(c => { if (c === run) { void vscode.commands.executeCommand('alIdSentinel.sync'); } });
  };
}
const warnNoRegistry = throttledSyncWarning(NO_REGISTRY_MESSAGE);
const warnNoFieldRegistry = throttledSyncWarning(NO_FIELD_REGISTRY_MESSAGE);

const FIELD_PREFIX = /^\s*field\(\s*(\d*)$/i;

export function registerCompletion(ctx: vscode.ExtensionContext): void {
  const storage = () => ctx.globalStorageUri.fsPath;

  const provider: vscode.CompletionItemProvider = {
    async provideCompletionItems(doc, pos) {
      const line = doc.lineAt(pos.line).text;
      const m = matchDeclarationPrefix(line.slice(0, pos.character));
      if (!m || /^\d/.test(line.slice(pos.character)) || doc.uri.scheme !== 'file') { return undefined; }
      try {
        const t = await resolveTarget(doc.uri.fsPath, storage());
        await freshenForSuggestion(t.cfg); // every Ctrl+Space reads the registry again: an old copy would suggest IDs a colleague already reserved
        let id = await peekLocal(t, m.type);
        if (id === undefined) {
          // no registry yet in the repository: never create it from here (it would be seeded from the checkout only)
          if (!(await registryExists(t.cfg).catch(() => true))) { warnNoRegistry(); return undefined; }
          // first use on this machine: wait (briefly) for the registry copy
          await Promise.race([ensureRegistry(t.cfg).catch(() => undefined), sleep(8000)]);
          id = await peekLocal(t, m.type);
          if (id === undefined) { return undefined; }
        }
        refreshInBackground(t.cfg); // keep the next suggestion fresh

        const start = pos.translate(0, -m.typed.length);
        const item = new vscode.CompletionItem({ label: String(id), description: 'AL ID Sentinel' }, vscode.CompletionItemKind.Value);
        item.detail = `Next free ${m.type} ID (reserved when accepted)`;
        item.insertText = String(id);
        item.filterText = String(id);
        item.sortText = '\u0000';
        item.preselect = true;
        item.range = new vscode.Range(start, pos);
        item.command = {
          command: 'alIdSentinel._commit',
          title: 'Reserve ID',
          arguments: [doc.uri, m.type, id, new vscode.Range(start, start.translate(0, String(id).length))],
        };
        return [item];
      } catch {
        return undefined; // never break IntelliSense
      }
    },
  };

  // "field(" inside a table or tableextension: the next free field ID of that table for this app.
  const fieldProvider: vscode.CompletionItemProvider = {
    async provideCompletionItems(doc, pos) {
      try {
        // cheap checks first: this runs on every "(" of every AL file
        const line = doc.lineAt(pos.line).text;
        const m = FIELD_PREFIX.exec(line.slice(0, pos.character));
        if (!m || /^\d/.test(line.slice(pos.character)) || doc.uri.scheme !== 'file') { return undefined; }
        const table = tableAtOffset(doc.getText(), doc.offsetAt(pos));
        if (!table) { return undefined; } // a page/report field, or no object header
        const settings = readFieldSettings();
        if (!settings.enabled) { return undefined; }

        const t = await resolveTarget(doc.uri.fsPath, storage());
        await freshenForSuggestion(t.cfg);
        let peek = await peekLocalField(t, settings, table);
        if (peek.status === 'needs-sync') {
          if (readFast(t.cfg)) {
            // this machine has a copy: the field file is missing or not synced for the table (a refresh may bring a colleague's Sync)
            refreshInBackground(t.cfg);
            warnNoFieldRegistry();
            return undefined;
          }
          // first use on this machine: no registry in the repository means Sync first, otherwise wait (briefly) for the copy
          if (!(await registryExists(t.cfg).catch(() => true))) { warnNoFieldRegistry(); return undefined; }
          await Promise.race([ensureRegistry(t.cfg).catch(() => undefined), sleep(8000)]);
          peek = await peekLocalField(t, settings, table);
          if (peek.status === 'needs-sync') { warnNoFieldRegistry(); return undefined; }
        }
        if (peek.status !== 'ok') { return undefined; } // not managed, or the table name cannot be resolved: silent
        refreshInBackground(t.cfg);

        const id = peek.id;
        const typed = m[1];
        const start = pos.translate(0, -typed.length);
        const item = new vscode.CompletionItem({ label: String(id), description: 'AL ID Sentinel' }, vscode.CompletionItemKind.Value);
        item.detail = `Next free field ID of table ${tableLabel(table)} (reserved when accepted)`;
        item.insertText = String(id);
        item.filterText = String(id);
        item.sortText = '\u0000';
        item.preselect = true;
        item.range = new vscode.Range(start, pos);
        item.command = {
          command: 'alIdSentinel._commitField',
          title: 'Reserve field ID',
          arguments: [doc.uri, table, id, new vscode.Range(start, start.translate(0, String(id).length))],
        };
        return [item];
      } catch {
        return undefined; // never break IntelliSense
      }
    },
  };

  ctx.subscriptions.push(
    vscode.languages.registerCompletionItemProvider({ language: 'al' }, provider, ' '),
    vscode.languages.registerCompletionItemProvider({ language: 'al' }, fieldProvider, '('),

    // The field suggestion was accepted: reserve for real; if a colleague took it meanwhile, swap in the real ID.
    vscode.commands.registerCommand('alIdSentinel._commitField', async (uri: vscode.Uri, table: TableRef, peeked: number, range: vscode.Range) => {
      try {
        const t = await resolveTarget(uri.fsPath, storage());
        const r = await vscode.window.withProgress(
          { location: vscode.ProgressLocation.Window, title: `Reserving field ${peeked}…` },
          () => reserveFieldIds(t, readFieldSettings(), table, 1));
        if (!r.managed) {
          vscode.window.showWarningMessage(`Field ${peeked} was NOT reserved: ${r.reason ?? 'field IDs are not managed for this table.'} Choose the ID by hand.`);
          return;
        }
        showFieldWarnings(r.warnings);
        const real = r.ids[0];
        if (real === peeked) { return; }
        const editor = vscode.window.visibleTextEditors.find(e => e.document.uri.toString() === uri.toString());
        if (editor && editor.document.getText(range) === String(peeked)) {
          await editor.edit(b => b.replace(range, String(real)));
          vscode.window.showInformationMessage(`Field ${peeked} of table ${r.table} was just taken. Reserved ${real} instead (already inserted).`);
        } else {
          vscode.window.showWarningMessage(`Field ${peeked} of table ${r.table} was taken. Reserved ${real}: update the ID manually.`);
        }
      } catch (e) {
        vscode.window.showErrorMessage(`AL ID Sentinel: could not reserve the field ID (${(e as Error).message}). Do not keep the suggested number.`);
      }
    }),

    // Runs when the suggestion is accepted: reserve for real; if a colleague took it meanwhile, swap in the real ID.
    vscode.commands.registerCommand('alIdSentinel._commit', async (uri: vscode.Uri, type: string, peeked: number, range: vscode.Range) => {
      try {
        const t = await resolveTarget(uri.fsPath, storage());
        const r = await vscode.window.withProgress(
          { location: vscode.ProgressLocation.Window, title: `Reserving ${type} ${peeked}…` },
          () => reserveIds(t, type, 1));
        const real = r.ids[0];
        void notifyIfOutsideLicense(t, type, [real]); // the ID that was actually reserved, which may differ from the suggestion
        refreshLicenseView();
        if (real === peeked) { return; }
        const editor = vscode.window.visibleTextEditors.find(e => e.document.uri.toString() === uri.toString());
        if (editor && editor.document.getText(range) === String(peeked)) {
          await editor.edit(b => b.replace(range, String(real)));
          vscode.window.showInformationMessage(`${type} ${peeked} was just taken. Reserved ${real} instead (already inserted).`);
        } else {
          vscode.window.showWarningMessage(`${type} ${peeked} was taken. Reserved ${real}: update the ID manually.`);
        }
      } catch (e) {
        vscode.window.showErrorMessage(`AL ID Sentinel: could not reserve the ID (${(e as Error).message}). Do not keep the suggested number.`);
      }
    }),
  );
}
