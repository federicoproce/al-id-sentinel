// Command-line entry point for agents that cannot call VS Code Language Model Tools (e.g. Claude Code, Codex).
// Usage: node out/cli.js allocate --type page (--file <path of the new .al file> | --app <app folder>) [--count 2]
//        node out/cli.js allocate-field (--table <n> | --table-name <name>) (--file <path> | --app <app folder>) [--count 2]
//        node out/cli.js release --type <type> --id <n>[,<n>...] (--file <path of the deleted .al file> | --app <app folder>)
//        node out/cli.js sync (--file <path> | --app <app folder>)
// No configuration for objects: the registry is the "users/al-object-ids/al-object-ids" branch of the app's git "origin".
// Field IDs follow the settings committed in the repo (.vscode/settings.json or the single .code-workspace file).
// allocate-field without --table / --table-name takes the table from --file, which must declare exactly one table or table extension.
// Prints one JSON object on stdout; exit code 1 + {"error": ...} on failure (the caller must then NOT invent IDs).
// A table whose field IDs are not managed is not a failure: {"managed": false, "reserved": false, "reason": ...}, exit code 0.
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { readFieldSettingsFromFiles } from './fieldconfig';
import { TableRef, normTableName, onlyTableOf } from './fields';
import { Target, checkType, releaseIds, reserveFieldIds, reserveIds, resolveTarget, syncAll } from './project';

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

const USAGE = 'Usage: node cli.js allocate --type <type> (--file <path> | --app <dir>) [--count n]  |  ' +
  'node cli.js allocate-field (--table <n> | --table-name <name>) (--file <path> | --app <dir>) [--count n]  |  ' +
  'node cli.js release --type <type> --id <n>[,<n>...] (--file <path> | --app <dir>)  |  ' +
  'node cli.js sync (--file <path> | --app <dir>)';

const NEED_TABLE = 'Say which table: pass --table <number> or --table-name <name>, or --file with a file that declares exactly one table or table extension.';

/** The table to reserve a field for: --table, --table-name, or the only table of --file. */
function tableRef(): TableRef {
  const no = arg('table');
  if (no !== undefined) {
    if (!/^\d+$/.test(no) || !Number.isSafeInteger(Number(no)) || Number(no) < 1) { throw new Error(`--table must be a positive integer, got "${no}".`); }
    return { id: Number(no) };
  }
  const name = arg('table-name');
  if (name !== undefined) {
    if (!name.trim()) { throw new Error('--table-name is empty.'); }
    return { name: normTableName(name) };
  }
  const file = arg('file');
  let text: string | undefined;
  try { text = file && fs.statSync(file).isFile() ? fs.readFileSync(file, 'utf8') : undefined; } catch { text = undefined; }
  const ref = text === undefined ? undefined : onlyTableOf(text);
  if (!ref) { throw new Error(NEED_TABLE); }
  return ref;
}

const fieldSettings = (t: Target) => readFieldSettingsFromFiles(path.join(t.root, t.appRel), t.root);

/** --id 50100,50101 → [50100, 50101]; anything that is not a positive integer is an error naming the value. */
function idList(): number[] {
  const raw = arg('id');
  if (raw === undefined) { throw new Error('Pass --id <n>[,<n>...]: the ID(s) to release.'); }
  return raw.split(',').map(x => {
    if (!/^\s*\d+\s*$/.test(x) || !Number.isSafeInteger(Number(x)) || Number(x) < 1) { throw new Error(`--id must be positive integers, got "${x.trim()}".`); }
    return Number(x);
  });
}

async function main(): Promise<unknown> {
  const cmd = process.argv[2];
  if (cmd !== 'allocate' && cmd !== 'allocate-field' && cmd !== 'release' && cmd !== 'sync') { throw new Error(USAGE); }
  const type = cmd === 'allocate' || cmd === 'release' ? checkType(arg('type') ?? '') : '';
  const ids = cmd === 'release' ? idList() : [];
  const table = cmd === 'allocate-field' ? tableRef() : undefined;
  const storage = path.join(process.env.LOCALAPPDATA ?? path.join(os.homedir(), '.cache'), 'al-id-sentinel-cli');
  const t = await resolveTarget(arg('file') ?? arg('app') ?? process.cwd(), storage);

  if (cmd === 'sync') {
    const r = await syncAll(t, fieldSettings(t));
    return { app: t.app.name, appFolder: t.appRel, added: r.added, branches: r.branches, fields: r.fields, unresolved: r.unresolved };
  }
  if (cmd === 'allocate-field') {
    const r = await reserveFieldIds(t, fieldSettings(t), table!, parseInt(arg('count') ?? '1', 10));
    if (!r.managed) { return { managed: false, reserved: false, reason: r.reason }; }
    return { app: t.app.name, appFolder: t.appRel, table: r.table, ids: r.ids, reserved: true, warnings: r.warnings };
  }
  if (cmd === 'release') {
    const r = await releaseIds(t, type, ids);
    return { app: t.app.name, appFolder: t.appRel, type, released: r.released, kept: r.kept };
  }
  const r = await reserveIds(t, type, parseInt(arg('count') ?? '1', 10));
  return { app: t.app.name, appFolder: t.appRel, type, ids: r.ids, reserved: true };
}

main().then(r => console.log(JSON.stringify(r)), e => {
  const cmd = process.argv[2];
  const advice = cmd === 'release' ? 'Do NOT edit the registry by hand.' : `Do NOT invent ${cmd === 'allocate-field' ? 'a field' : 'an object'} ID.`;
  console.log(JSON.stringify({ error: `${(e as Error).message} ${advice}` }));
  process.exit(1);
});
