// Release of the registry rows of deleted objects, on throwaway repositories (remote + clone + registry branch), never on an existing one.
// Two rules are checked here: anyone may free an ID (not only the user who reserved it), and an object deleted from the working
// tree is released even though the branch it was deleted on still holds it until the deletion is committed and pushed.
import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import { ID, appJson, codeRepo, g, remoteRegistry, run, test, tmpDir, write } from './helpers';
import { findOrphans, releaseIds, releaseOrphans, removeLocalFile, resolveTarget, trackRepo, updateLocalFile, allocateFor } from '../project';
import { ensureRegistry, parseRows, refreshIfStale } from '../registry';
import type { Target } from '../project';

const tmp = tmpDir('eon-release-');
const tal = (type: string, id: number, name: string) => `${type} ${id} "${name}"\n{\n}\n`;
const key = (e: { type: string; id: number; app: string }) => `${e.type} ${e.id} ${e.app}`;

interface Scenario { remote: string; work: string; t: Target; file: (name: string) => string; tmp: string }
let n = 0;

/** A new remote with app A (table 50100 already in the code), a clone of it with origin/HEAD set, and a registry seeded from it ("sync" rows). */
async function scenario(): Promise<Scenario> {
  const name = `s${++n}`;
  const { remote, work } = codeRepo(tmp, name, { 'A/app.json': appJson('aaaa', 'A', 50100, 50199), 'A/t.al': tal('table', 50100, 'Synced') });
  g(work, 'remote', 'set-head', 'origin', 'main'); // a real clone has origin/HEAD: it must not bring a deleted branch's commit back
  await trackRepo(path.join(work, 'A/app.json'));
  const t = await resolveTarget(path.join(work, 'A'), path.join(tmp, `${name}-storage`));
  await ensureRegistry(t.cfg);
  return { remote, work, t, tmp, file: f => path.join(work, 'A', f) };
}

/** Reserve an ID of `type` for this user and declare it in a new file. */
async function reserve(s: Scenario, type: string, fileName: string): Promise<number> {
  const [id] = (await allocateFor(s.t, type, 1)).ids;
  write(s.work, `A/${fileName}`, tal(type, id, fileName));
  await updateLocalFile(s.file(fileName));
  return id;
}

const commitAll = (s: Scenario, message: string, branch = 'main') => {
  g(s.work, 'add', '-A');
  g(s.work, ...ID, 'commit', '-q', '-m', message);
  g(s.work, 'push', '-q', 'origin', `HEAD:${branch}`);
};

/** What the file watcher does when the file disappears. */
const deleteFile = async (s: Scenario, fileName: string) => {
  fs.rmSync(s.file(fileName));
  return (await removeLocalFile(s.file(fileName))).objects;
};

const inRegistry = (s: Scenario, type: string, id: number) => parseRows(remoteRegistry(s.remote)!).some(r => r.type === type && r.id === id);

test('an object that was committed and pushed, then deleted on its own branch, is released', async () => {
  const s = await scenario();
  const id = await reserve(s, 'codeunit', 'C.al');
  commitAll(s, 'add codeunit');
  const gone = await deleteFile(s, 'C.al'); // still on HEAD, on main and on origin/main
  assert.deepStrictEqual((await findOrphans(s.t, gone)).map(key), [`codeunit ${id} A`], 'quick check');
  assert.deepStrictEqual((await releaseOrphans(s.t, gone)).map(key), [`codeunit ${id} A`], 'thorough check, then the registry commit');
  assert.ok(!inRegistry(s, 'codeunit', id), 'the row is gone from the .md on the registry branch');
  assert.ok(inRegistry(s, 'table', 50100), 'the other rows are untouched');
});

test('the same object after the deletion was committed and pushed (nothing else holds it) is released too', async () => {
  const s = await scenario();
  const id = await reserve(s, 'codeunit', 'C.al');
  commitAll(s, 'add codeunit');
  const gone = await deleteFile(s, 'C.al');
  commitAll(s, 'delete codeunit');
  assert.deepStrictEqual((await releaseOrphans(s.t, gone)).map(key), [`codeunit ${id} A`]);
  assert.ok(!inRegistry(s, 'codeunit', id));
});

test('an object that never reached a commit (new file, then deleted or discarded) is released', async () => {
  const s = await scenario();
  const id = await reserve(s, 'page', 'P.al');
  const gone = await deleteFile(s, 'P.al');
  assert.deepStrictEqual((await releaseOrphans(s.t, gone)).map(key), [`page ${id} A`]);
  assert.ok(!inRegistry(s, 'page', id));
});

test("a row of the code's first sync (reserved by \"sync\", nobody's) is released when its file is deleted", async () => {
  const s = await scenario();
  assert.match(remoteRegistry(s.remote)!, /\| 50100 \| A \| sync \|/);
  const gone = await deleteFile(s, 't.al'); // tracked, committed, and the registry says "sync"
  assert.deepStrictEqual((await releaseOrphans(s.t, gone)).map(key), ['table 50100 A']);
  assert.ok(!inRegistry(s, 'table', 50100));
});

test("a colleague's row is released too; a stale local copy of the registry does not hide it", async () => {
  const s = await scenario();
  const colleague = await resolveTarget(s.file('t.al'), path.join(tmp, `${n}-colleague`));
  await ensureRegistry(colleague.cfg);
  g(colleague.cfg.localPath, 'config', 'user.name', 'colleague');
  const [id] = (await allocateFor(colleague, 'codeunit', 1)).ids; // pushed by someone else: this machine has not fetched it
  assert.match(remoteRegistry(s.remote)!, new RegExp(`\\| ${id} \\| A \\| colleague \\|`));
  write(s.work, 'A/Theirs.al', tal('codeunit', id, 'Pulled from the colleague'));
  await updateLocalFile(s.file('Theirs.al'));
  const gone = await deleteFile(s, 'Theirs.al');
  assert.deepStrictEqual(await findOrphans(s.t, gone), [], 'the snapshot of this machine does not know the row yet');
  await refreshIfStale(s.t.cfg, 0); // what the extension does before asking
  assert.deepStrictEqual((await findOrphans(s.t, gone)).map(key), [`codeunit ${id} A`], 'known after the refresh');
  assert.deepStrictEqual((await releaseOrphans(s.t, gone)).map(key), [`codeunit ${id} A`]);
  assert.ok(!inRegistry(s, 'codeunit', id));
});

test('an object that exists on another branch is kept, even if that branch is at the very same commit', async () => {
  const s = await scenario();
  const id = await reserve(s, 'codeunit', 'C.al');
  commitAll(s, 'add codeunit'); // on main and origin/main
  g(s.work, 'checkout', '-q', '-b', 'feat'); // feat = main's commit
  const gone = await deleteFile(s, 'C.al');
  assert.deepStrictEqual(await findOrphans(s.t, gone), [], 'main still has it');
  assert.deepStrictEqual(await releaseOrphans(s.t, gone), []);
  assert.ok(inRegistry(s, 'codeunit', id));
});

test('a branch switch is not a deletion: the object is on the branch that was left', async () => {
  const s = await scenario();
  g(s.work, 'checkout', '-q', '-b', 'feat');
  const id = await reserve(s, 'codeunit', 'C.al');
  commitAll(s, 'add codeunit', 'feat');
  g(s.work, 'checkout', '-q', 'main'); // the file leaves the disk
  const gone = (await removeLocalFile(s.file('C.al'))).objects;
  assert.deepStrictEqual(gone.map(key), [`codeunit ${id} A`]);
  assert.deepStrictEqual(await findOrphans(s.t, gone), []);
  assert.deepStrictEqual(await releaseOrphans(s.t, gone), []);
  assert.ok(inRegistry(s, 'codeunit', id));
});

test('on a detached HEAD no branch is left out: the object is still on its branch', async () => {
  const s = await scenario();
  const id = await reserve(s, 'codeunit', 'C.al');
  commitAll(s, 'add codeunit');
  g(s.work, 'checkout', '-q', '--detach');
  const gone = await deleteFile(s, 'C.al');
  assert.deepStrictEqual(await releaseOrphans(s.t, gone), []);
  assert.ok(inRegistry(s, 'codeunit', id));
});

test('an object still declared in the working tree (renamed file) is not released', async () => {
  const s = await scenario();
  const id = await reserve(s, 'codeunit', 'C.al');
  commitAll(s, 'add codeunit');
  fs.renameSync(s.file('C.al'), s.file('Renamed.al'));
  const gone = (await removeLocalFile(s.file('C.al'))).objects;
  await updateLocalFile(s.file('Renamed.al'));
  assert.deepStrictEqual(await releaseOrphans(s.t, gone), []);
  assert.ok(inRegistry(s, 'codeunit', id));
});

test('the branch left out is matched by its exact name, whatever characters it has', async () => {
  const s = await scenario();
  const odd = 'users/fede+x.y/feat(1)';
  g(s.work, 'checkout', '-q', '-b', odd); // main never has the object: only this branch and its remote copy do
  const id = await reserve(s, 'codeunit', 'C.al');
  g(s.work, 'add', '-A');
  g(s.work, ...ID, 'commit', '-q', '-m', 'add codeunit');
  g(s.work, 'push', '-q', '-u', 'origin', odd);
  const gone = await deleteFile(s, 'C.al');
  assert.deepStrictEqual((await releaseOrphans(s.t, gone)).map(key), [`codeunit ${id} A`]);
});

test('releaseIds frees the row of a deleted object, with no notification', async () => {
  const s = await scenario();
  const id = await reserve(s, 'codeunit', 'C.al');
  await deleteFile(s, 'C.al');
  assert.deepStrictEqual(await releaseIds(s.t, 'codeunit', [id]), { released: [id], kept: [] });
  assert.ok(!inRegistry(s, 'codeunit', id));
});

test('releaseIds keeps an ID still declared on another branch', async () => {
  const s = await scenario();
  const id = await reserve(s, 'codeunit', 'C.al');
  commitAll(s, 'add codeunit');
  g(s.work, 'checkout', '-q', '-b', 'feat');
  await deleteFile(s, 'C.al');
  assert.deepStrictEqual(await releaseIds(s.t, 'codeunit', [id]), { released: [], kept: [id] });
  assert.ok(inRegistry(s, 'codeunit', id));
});

test('releaseIds keeps an ID that has no row, and several IDs are handled together', async () => {
  const s = await scenario();
  const id1 = await reserve(s, 'codeunit', 'C1.al');
  const id2 = await reserve(s, 'codeunit', 'C2.al');
  await deleteFile(s, 'C1.al');
  await deleteFile(s, 'C2.al');
  assert.deepStrictEqual(await releaseIds(s.t, 'codeunit', [id1, id2, id1, 50198]), { released: [id1, id2], kept: [50198] });
  assert.ok(!inRegistry(s, 'codeunit', id1) && !inRegistry(s, 'codeunit', id2));
});

test('releaseIds rejects bad input', async () => {
  const s = await scenario();
  await assert.rejects(releaseIds(s.t, 'codeunit', []), /at least one/i);
  await assert.rejects(releaseIds(s.t, 'codeunit', [0]), /"0"/);
  await assert.rejects(releaseIds(s.t, 'codeunit', [1.5]), /"1.5"/);
  await assert.rejects(releaseIds(s.t, 'codeunit', Array.from({ length: 21 }, (_, i) => 50100 + i)), /at most 20/i);
  await assert.rejects(releaseIds(s.t, 'foo', [1]), /Unknown object type/);
});

run('release').then(() => fs.rmSync(tmp, { recursive: true, force: true }));
