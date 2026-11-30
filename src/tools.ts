import * as fs from 'fs';
import * as vscode from 'vscode';
import { TableRef, normTableName, onlyTableOf } from './fields';
import { refreshLicenseView } from './licenseview';
import { checkType, clampCount, licenseWarningFor, releaseIds, reserveFieldIds, reserveIds } from './project';
import { REGISTRY_BRANCH } from './registry';
import { absolutePath, readFieldSettings, targetFor } from './workspace';

interface AllocateInput { objectType: string; targetFilePath?: string; appPath?: string; count?: number }
interface ReleaseInput { objectType: string; ids: number[]; targetFilePath?: string; appPath?: string }
interface AllocateFieldInput { targetFilePath: string; tableId?: number; tableName?: string; count?: number }

const text = (s: string) => new vscode.LanguageModelToolResult([new vscode.LanguageModelTextPart(s)]);

const NEED_TABLE = 'Say which table: pass tableId (the table number) or tableName (for a tableextension: the name after "extends"), ' +
  'or a targetFilePath whose file declares exactly one table or table extension.';

/** The table of a field reservation: tableId, else tableName, else the only table or table extension of the file on disk. */
function fieldTable(input: AllocateFieldInput, file: string): TableRef {
  if (input.tableId !== undefined && input.tableId !== null) {
    const n = Number(input.tableId);
    if (!Number.isSafeInteger(n) || n < 1) { throw new Error(`tableId must be a positive integer, got "${input.tableId}".`); }
    return { id: n };
  }
  if (typeof input.tableName === 'string' && input.tableName.trim()) { return { name: normTableName(input.tableName) }; }
  let source: string | undefined;
  try { source = fs.statSync(file).isFile() ? fs.readFileSync(file, 'utf8') : undefined; } catch { source = undefined; }
  const ref = source === undefined ? undefined : onlyTableOf(source);
  if (!ref) { throw new Error(NEED_TABLE); }
  return ref;
}

export const tableLabel = (ref: TableRef) => 'id' in ref ? String(ref.id) : `'${ref.name}'`;

/** Unresolved table extensions mean uncounted local fields: the one way left to a silent collision, so never hide it. */
export function showFieldWarnings(warnings: string[]): void {
  for (const w of warnings) { void vscode.window.showWarningMessage(`AL ID Sentinel: ${w}`); }
}

export function registerTools(ctx: vscode.ExtensionContext): void {
  ctx.subscriptions.push(
    vscode.lm.registerTool<AllocateInput>('alIdSentinel_allocateObjectId', {
      async invoke(options) {
        const { objectType, targetFilePath, appPath, count } = options.input;
        try {
          const type = checkType(objectType);
          const t = await targetFor(ctx, targetFilePath ?? appPath);
          const { ids } = await reserveIds(t, type, clampCount(count));
          const warning = await licenseWarningFor(t, type, ids); // never fails: the license does not get in the way of a reservation
          refreshLicenseView();
          return text(
            `Reserved ${type} ID(s) ${ids.join(', ')} for app "${t.app.name}" (folder ${t.appRel}). ` +
            'Use exactly these ID(s) in the object declaration(s).' + (warning ? ` WARNING: ${warning}` : ''));
        } catch (e) {
          return text(`ERROR: ${(e as Error).message}\nDo NOT invent an object ID. Tell the user the ID registry is unavailable and why.`);
        }
      },
      prepareInvocation(options) {
        const n = clampCount(options.input.count);
        const where = options.input.targetFilePath ? ` for ${vscode.workspace.asRelativePath(options.input.targetFilePath)}` : '';
        return {
          invocationMessage: `Reserving ${n} ${options.input.objectType} ID(s)${where}…`,
          confirmationMessages: {
            title: 'Reserve AL object ID',
            message: new vscode.MarkdownString(
              `Reserve **${n}** \`${options.input.objectType}\` ID(s)${where} in the team registry (branch \`${REGISTRY_BRANCH}\`)?`),
          },
        };
      },
    }),

    vscode.lm.registerTool<ReleaseInput>('alIdSentinel_releaseObjectId', {
      async invoke(options) {
        const { objectType, ids, targetFilePath, appPath } = options.input;
        try {
          const type = checkType(objectType);
          const t = await targetFor(ctx, targetFilePath ?? appPath);
          const { released, kept } = await releaseIds(t, type, ids);
          if (released.length) { refreshLicenseView(); }
          return text(
            (released.length ? `Released ${type} ID(s) ${released.join(', ')} for app "${t.app.name}" (folder ${t.appRel}). ` : `Nothing released for app "${t.app.name}" (folder ${t.appRel}). `) +
            (kept.length ? `Kept ${kept.join(', ')}: still declared in the working tree, on another branch or in the stash, or not registered for this app.` : ''));
        } catch (e) {
          return text(`ERROR: ${(e as Error).message}\nTell the user the ID could not be released and why. Do NOT edit the registry by hand.`);
        }
      },
      prepareInvocation(options) {
        const n = Array.isArray(options.input.ids) ? options.input.ids.length : 0;
        const where = options.input.targetFilePath ? ` for ${vscode.workspace.asRelativePath(options.input.targetFilePath)}` : '';
        return {
          invocationMessage: `Releasing ${n} ${options.input.objectType} ID(s)${where}…`,
          confirmationMessages: {
            title: 'Release AL object ID',
            message: new vscode.MarkdownString(
              `Release **${n}** \`${options.input.objectType}\` ID(s)${where} in the team registry (branch \`${REGISTRY_BRANCH}\`)?`),
          },
        };
      },
    }),

    vscode.lm.registerTool<AllocateFieldInput>('alIdSentinel_allocateFieldId', {
      async invoke(options) {
        try {
          if (typeof options.input.targetFilePath !== 'string' || !options.input.targetFilePath.trim()) {
            throw new Error('targetFilePath is required: the full path of the .al file that will contain the field(s).');
          }
          const file = absolutePath(options.input.targetFilePath); // a relative path must not be read against the host's cwd
          const table = fieldTable(options.input, file);
          const t = await targetFor(ctx, file);
          const r = await reserveFieldIds(t, readFieldSettings(), table, clampCount(options.input.count));
          if (!r.managed) {
            return text(`Field IDs are not managed for table ${r.table ?? tableLabel(table)}: choose the ID by hand following the app's idRange and step.` +
              (r.reason ? ` (${r.reason})` : ''));
          }
          showFieldWarnings(r.warnings);
          return text(
            `Reserved field ID(s) ${r.ids.join(', ')} of table ${r.table} for app "${t.app.name}" (folder ${t.appRel}). ` +
            'Use exactly these ID(s) in the field declaration(s).' +
            r.warnings.map(w => `\nWARNING: ${w} Tell the user: a field ID collision with those extensions is possible.`).join(''));
        } catch (e) {
          return text(`ERROR: ${(e as Error).message}\nTell the user the field ID could not be reserved and why. Do NOT invent a field ID.`);
        }
      },
      prepareInvocation(options) {
        const n = clampCount(options.input.count);
        const { tableId, tableName, targetFilePath } = options.input;
        const table = tableId !== undefined && tableId !== null ? ` of table ${tableId}` : tableName ? ` of table "${tableName}"` : '';
        const where = targetFilePath ? ` for ${vscode.workspace.asRelativePath(targetFilePath)}` : '';
        return {
          invocationMessage: `Reserving ${n} field ID(s)${table}${where}…`,
          confirmationMessages: {
            title: 'Reserve AL table field ID',
            message: new vscode.MarkdownString(`Reserve **${n}** field ID(s)${table}${where} in the team registry (branch \`${REGISTRY_BRANCH}\`)?`),
          },
        };
      },
    }),
  );
}
