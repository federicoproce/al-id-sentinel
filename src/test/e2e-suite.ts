// Runs INSIDE a real VS Code (the Extension Development Host started by e2e.ts): deletes and discards .al files the way a user does
// (Explorer-style WorkspaceEdit, the built-in Git extension's discard, an external `git checkout`) and checks the registry on the remote.
import * as assert from 'assert';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import type { ExtensionApi } from '../extension';
import { allocateFor, resolveTarget } from '../project';
import { ensureRegistry, parseRows } from '../registry';

interface Env { work: string; remote: string; storage: string; result: string }

const env: Env = JSON.parse(fs.readFileSync(process.env.EON_E2E!, 'utf8'));
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const logLines: string[] = [];
const log = (s: string) => { logLines.push(s); fs.writeFileSync(env.result, logLines.join('\n')); };

const git = (...a: string[]) => execFileSync('git', ['-c', 'user.name=e2e', '-c', 'user.email=e2e@e2e', ...a], { cwd: env.work, stdio: 'pipe' }).toString();
const registryRows = () => parseRows(execFileSync('git', ['show', 'users/al-object-ids/al-object-ids:AL-Object-IDs.md'], { cwd: env.remote, stdio: 'pipe' }).toString());
const inRegistry = (type: string, id: number) => registryRows().some(r => r.type === type && r.id === id);
const decl = (type: string, id: number, name: string) => `${type} ${id} "${name}"\n{\n}\n`;
const appFile = (...p: string[]) => path.join(env.work, 'A', ...p);

async function until(what: string, cond: () => boolean, ms = 40_000): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (cond()) { return; } await sleep(500); }
  throw new Error(`timed out after ${ms / 1000}s waiting for: ${what}`);
}

/** What the Explorer does for "Delete": a WorkspaceEdit with deleteFile. */
async function explorerDelete(p: string): Promise<void> {
  const we = new vscode.WorkspaceEdit();
  we.deleteFile(vscode.Uri.file(p), { recursive: true, ignoreIfNotExists: true });
  assert.ok(await vscode.workspace.applyEdit(we), 'the delete edit was applied');
}

/** Reserve an ID the way the extension and the CLI do (a registry clone of its own, not the one VS Code uses), write the file, optionally commit and push. */
async function newObject(type: string, file: string, committed: boolean, user = 'tester', branch = 'main'): Promise<number> {
  const t = await resolveTarget(appFile('app.json'), path.join(env.storage, user));
  if (user !== 'tester') { await ensureRegistry(t.cfg); execFileSync('git', ['config', 'user.name', user], { cwd: t.cfg.localPath }); }
  const [id] = (await allocateFor(t, type, 1)).ids;
  fs.mkdirSync(path.dirname(appFile(file)), { recursive: true });
  fs.writeFileSync(appFile(file), decl(type, id, file));
  if (committed) { git('add', '-A'); git('commit', '-q', '-m', file); git('push', '-q', 'origin', `HEAD:${branch}`); }
  await sleep(1500); // the extension's file watcher indexes the new file
  return id;
}

const tests: { name: string; fn: () => Promise<void> }[] = [];
const test = (name: string, fn: () => Promise<void>) => tests.push({ name, fn });

test('delete a committed object file from VS Code (Explorer delete) releases its registry row', async () => {
  const id = await newObject('codeunit', 'Explorer.al', true);
  assert.ok(inRegistry('codeunit', id));
  await explorerDelete(appFile('Explorer.al'));
  await until(`codeunit ${id} to leave the registry`, () => !inRegistry('codeunit', id));
});

test('discard (Git: Discard Changes) of a new, untracked object file releases its registry row', async () => {
  const id = await newObject('page', 'Discard.al', false);
  assert.ok(inRegistry('page', id));
  const repo = await gitRepo();
  await repo.status();
  await repo.clean([appFile('Discard.al')]);
  assert.ok(!fs.existsSync(appFile('Discard.al')), 'the discard removed the file');
  await until(`page ${id} to leave the registry`, () => !inRegistry('page', id));
});

test('discard of an edit that added a new object to a committed file releases that object only', async () => {
  const keep = await newObject('table', 'Edit.al', true);
  const t = await resolveTarget(appFile('app.json'), path.join(env.storage, 'tester'));
  const [added] = (await allocateFor(t, 'report', 1)).ids;
  fs.appendFileSync(appFile('Edit.al'), decl('report', added, 'Added'));
  await sleep(1500);
  const repo = await gitRepo();
  await repo.status();
  await repo.clean([appFile('Edit.al')]);
  assert.ok(!fs.readFileSync(appFile('Edit.al'), 'utf8').includes(`report ${added}`), 'the discard restored the file');
  await until(`report ${added} to leave the registry`, () => !inRegistry('report', added));
  assert.ok(inRegistry('table', keep), 'the object that stayed in the file keeps its row');
});

test('a file created by an edit (as Copilot does), open in an editor, then discarded releases its registry row', async () => {
  const t = await resolveTarget(appFile('app.json'), path.join(env.storage, 'tester'));
  const [id] = (await allocateFor(t, 'query', 1)).ids;
  const uri = vscode.Uri.file(appFile('Copilot.al'));
  const create = new vscode.WorkspaceEdit();
  create.createFile(uri, { ignoreIfExists: true });
  create.insert(uri, new vscode.Position(0, 0), decl('query', id, 'Copilot'));
  assert.ok(await vscode.workspace.applyEdit(create));
  const doc = await vscode.workspace.openTextDocument(uri);
  await vscode.window.showTextDocument(doc);
  assert.ok(await doc.save(), 'saved');
  await sleep(1500);
  assert.ok(inRegistry('query', id));
  await explorerDelete(appFile('Copilot.al')); // the discard of the new file
  await until('the file to be gone from the disk', () => !fs.existsSync(appFile('Copilot.al')), 10_000);
  await until(`query ${id} to leave the registry`, () => !inRegistry('query', id));
});

test('delete a file whose row is "sync" (first sync of the code) or a colleague\'s releases it', async () => {
  assert.ok(inRegistry('table', 50100));
  await explorerDelete(appFile('t.al'));
  await until('table 50100 (sync) to leave the registry', () => !inRegistry('table', 50100));
  const id = await newObject('enum', 'Theirs.al', true, 'colleague');
  assert.strictEqual(registryRows().find(r => r.type === 'enum' && r.id === id)?.by, 'colleague');
  await explorerDelete(appFile('Theirs.al'));
  await until(`enum ${id} (colleague) to leave the registry`, () => !inRegistry('enum', id));
});

test('a branch switch (objects stay on the branch that was left) releases nothing', async () => {
  git('checkout', '-q', '-b', 'feat');
  const id = await newObject('xmlport', 'OnFeat.al', true, 'tester', 'feat');
  git('checkout', '-q', 'main'); // the file leaves the disk
  await until('the file to be gone', () => !fs.existsSync(appFile('OnFeat.al')));
  await sleep(9000); // longer than the 2 s debounce + the checks
  assert.ok(inRegistry('xmlport', id), 'the row is still there');
});

async function gitRepo() {
  const ext = vscode.extensions.getExtension<{ getAPI(v: 1): { openRepository(u: vscode.Uri): Promise<{ status(): Promise<void>; clean(p: string[]): Promise<void> } | null> } }>('vscode.git')!;
  const exports = await ext.activate();
  const repo = await exports.getAPI(1).openRepository(vscode.Uri.file(env.work));
  assert.ok(repo, 'the Git extension opened the repository');
  return repo!;
}

export async function run(): Promise<void> {
  const ext = vscode.extensions.getExtension<ExtensionApi>('federicoproce.al-id-sentinel');
  assert.ok(ext, 'the extension under test is loaded');
  await ext!.activate();
  await sleep(4000); // the extension indexes the repository in the background after activation
  let failed = 0;
  for (const t of tests) {
    if (process.env.EON_ONLY && !t.name.includes(process.env.EON_ONLY)) { continue; }
    try { await t.fn(); log(`ok   ${t.name}`); }
    catch (e) { failed++; log(`FAIL ${t.name}\n     ${(e as Error).stack ?? e}`); }
  }
  log(`e2e: ${tests.length - failed}/${tests.length} passed`);
  if (failed) { throw new Error(`${failed} end-to-end test(s) failed`); }
}
