import * as assert from 'assert';
import { execFileSync, spawn } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import {
  declaredInWorkingTree, declaredOnRefs, listRemoteBranches, matchDeclarationPrefix, parseJsonc, parseObjects, scanRefs, scanWorkingTree,
} from '../appinfo';
import {
  allocateFor, findOrphans, peekLocal, rebuildFrom, releaseOrphans, removeLocalFile, resolveHint, resolveTarget, selectWorkspaceApps, syncAll, trackRepo, updateLocalFile,
} from '../project';
import { addRows, classifyGitError, ensureRegistry, freshenForSuggestion, parseRows, removeRows } from '../registry';
import { ID, appJson, codeRepo, g, pushBranch, remoteRegistry, rowCount, run, test, tmpDir, write } from './helpers';

const tal = (type: string, id: number, name: string) => `${type} ${id} "${name}"\n{\n}\n`;
const tmp = tmpDir('al-id-sentinel-beh-');

// Repo with three apps. A and B share the same range (as in real monorepos); C has a tiny range.
const { remote, work } = codeRepo(tmp, 'code', {
  'A/app.json': appJson('aaaa', 'App A', 50100, 50199),
  'A/src/t.al': tal('table', 50100, 'A Tab'),
  'B/app.json': appJson('bbbb', 'App B', 50100, 50199),
  'B/src/p.al': tal('page', 50100, 'B Page'),
  'C/app.json': appJson('cccc', 'App C', 50100, 50101),
  'loose.al': tal('table', 50999, 'Outside any app'),
  'A/.alpackages/dep.al': tal('table', 50998, 'Symbol, not ours'),
});
pushBranch(work, 'feature', {
  'A/src/x.al': tal('table', 50101, 'A Feat'),
  'B/src/c.al': tal('codeunit', 50100, 'B Cod'),
});
const storage1 = path.join(tmp, 'storage1');
const key = (e: { type: string; id: number; app: string }) => `${e.type} ${e.id} ${e.app}`;

test('IntelliSense trigger detection', () => {
  assert.deepStrictEqual(matchDeclarationPrefix('table '), { type: 'table', typed: '' });
  assert.deepStrictEqual(matchDeclarationPrefix('  codeunit 50'), { type: 'codeunit', typed: '50' });
  assert.deepStrictEqual(matchDeclarationPrefix('Page '), { type: 'page', typed: '' });
  for (const no of ['mytable ', 'table 50100 "X"', 'var', 'field(1; ', 'procedure Table ', '']) {
    assert.strictEqual(matchDeclarationPrefix(no), undefined, `should not trigger: "${no}"`);
  }
});

test('declarations are parsed', () => {
  assert.deepStrictEqual(
    parseObjects('table 50100 "A"\n{\n}\n\npage 50101 "B"\n{\n}\ntableextension 50102 "C" extends Customer\n{}\n'),
    [{ type: 'table', id: 50100 }, { type: 'page', id: 50101 }, { type: 'tableextension', id: 50102 }]);
});

test('declarations are parsed also when the file starts with a UTF-8 BOM', () => {
  // AL files saved by VS Code / Visual Studio often start with U+FEFF, and the declaration is then on the very first line
  assert.deepStrictEqual(parseObjects('\uFEFFcodeunit 50048 "FAR UI Report Functions"\n{\n}\n'), [{ type: 'codeunit', id: 50048 }]);
  assert.deepStrictEqual(parseObjects('\uFEFF  codeunit 50049 "X"\r\n{\r\n}\r\n'), [{ type: 'codeunit', id: 50049 }]);
});

test('working tree scan labels each object with its app folder and ignores files outside apps', async () => {
  assert.deepStrictEqual((await scanWorkingTree(work)).map(key).sort(), ['page 50100 B', 'table 50100 A']);
});

test('remote branches are scanned without checkout', async () => {
  const branches = await listRemoteBranches(work);
  assert.deepStrictEqual(branches, ['origin/feature', 'origin/main']);
  const found = (await scanRefs(work, branches)).map(key).sort();
  assert.deepStrictEqual(found, ['codeunit 50100 B', 'page 50100 B', 'table 50100 A', 'table 50101 A']);
  assert.ok(!fs.existsSync(path.join(work, 'A/src/x.al')), 'no checkout happened');
});

test('declaredOnRefs finds only real declarations (type + ID), with or without a BOM, and skips symbol folders', async () => {
  const r = codeRepo(tmp, 'grepcheck', {
    'A/app.json': appJson('aaaa', 'App A', 50100, 50199),
    'A/src/bom.al': '\uFEFFcodeunit 50048 "First line behind a BOM"\r\n{\r\n}\r\n',
    'A/src/upper.al': 'CodeUnit 50049 "Case does not matter"\r\n{\r\n}\r\n',
    'A/src/note.al': '/// see codeunit 50050 "Only mentioned in a comment"\r\ncodeunit 50051 "Real"\r\n{\r\n}\r\n',
    'A/src/other.al': tal('page', 50052, 'Same number, another type'),
    'A/.alpackages/dep.al': tal('codeunit', 50053, 'Symbol, not ours'),
    // things git itself treats specially, which the full scan never did: upper-case extension, a NUL byte (git thinks "binary"), an odd path
    'A/src/Caps.AL': tal('codeunit', 50055, 'Extension in capitals'),
    'A/src/stray-null.al': 'codeunit 50056 "Stray NUL"\r\n{\r\n// \u0000 pasted by mistake\r\n}\r\n',
    'A/src/Perché è così.al': tal('codeunit', 50057, 'Accents and spaces in the path'),
  });
  const wanted = [50048, 50049, 50050, 50051, 50052, 50053, 50054, 50055, 50056, 50057].map(id => ({ type: 'codeunit', id }));
  const expected = ['codeunit 50048', 'codeunit 50049', 'codeunit 50051', 'codeunit 50055', 'codeunit 50056', 'codeunit 50057'];
  const refs = g(r.work, 'for-each-ref', '--format=%(objectname)', 'refs/heads').split(/\r?\n/).filter(Boolean);
  assert.deepStrictEqual([...await declaredOnRefs(r.work, refs, wanted)].sort(),
    expected, 'BOM, upper case, .AL, NUL and odd paths found; a comment, another type, a symbol folder and an unknown ID are not declarations');
  assert.deepStrictEqual([...await declaredOnRefs(r.work, refs, [])], [], 'nothing asked');
  assert.deepStrictEqual([...await declaredOnRefs(r.work, [], wanted)], [], 'nothing to read');
  const many = Array.from({ length: 250 }, (_, i) => ({ type: 'codeunit', id: 60000 + i })).concat(wanted);
  assert.deepStrictEqual([...await declaredOnRefs(r.work, refs, many)].sort(), expected,
    'a long list (full scan instead of git grep) gives the same answer');
});

test('declaredInWorkingTree counts the files of apps only, like the full scan', async () => {
  const wanted = [{ type: 'table', id: 50100 }, { type: 'page', id: 50100 }, { type: 'table', id: 50999 }, { type: 'table', id: 50998 }, { type: 'table', id: 50101 }];
  assert.deepStrictEqual([...await declaredInWorkingTree(work, wanted)].sort(), ['page 50100', 'table 50100'],
    'outside any app (50999), symbol folder (50998) and other branches (50101) do not count');
});

test('target resolves from a file that does not exist yet', async () => {
  const t = await resolveTarget(path.join(work, 'A/src/sub/New.Table.al'), storage1);
  assert.strictEqual(t.appRel, 'A');
  assert.strictEqual(t.app.name, 'App A');
  assert.strictEqual(t.cfg.branch, 'users/al-object-ids/al-object-ids');
  assert.strictEqual(path.resolve(t.cfg.repoUrl), path.resolve(remote));
});

test('first allocation creates the orphan branch from the working tree; the rebuild reads only the picked branches, for all apps', async () => {
  assert.strictEqual(remoteRegistry(remote), undefined);
  const tA = await resolveTarget(path.join(work, 'A'), storage1);
  assert.strictEqual((await rebuildFrom(tA, ['origin/main'])).branches, 1);
  assert.doesNotMatch(remoteRegistry(remote)!, /\| 50101 \|/, 'feature was not picked');
  assert.strictEqual((await rebuildFrom(tA, ['origin/main', 'origin/feature'])).rows, 4, 'table A 50100+50101, page B 50100, codeunit B 50100: both apps');
  assert.deepStrictEqual((await allocateFor(tA, 'table', 1)).ids, [50102], '50100 (main) and 50101 (feature) are taken');
  const md = remoteRegistry(remote)!;
  assert.match(md, /\| 50100 \| A \| sync \|/);
  assert.match(md, /\| 50101 \| A \| sync \|/);
  assert.match(md, /\| 50102 \| A \| \S[^|]* \| \d{4}-\d\d-\d\d \|/);
  assert.throws(() => g(remote, 'merge-base', 'main', 'users/al-object-ids/al-object-ids'), 'registry branch shares no history with code');
});

test('(type, ID) is unique across apps; the same number is fine for another type', async () => {
  const tA = await resolveTarget(path.join(work, 'A'), storage1);
  const tB = await resolveTarget(path.join(work, 'B'), storage1);
  assert.deepStrictEqual((await allocateFor(tB, 'table', 1)).ids, [50103], 'tables 50100-50102 belong to app A');
  assert.deepStrictEqual((await allocateFor(tB, 'codeunit', 1)).ids, [50101], 'codeunit 50100 exists on feature');
  assert.deepStrictEqual((await allocateFor(tA, 'page', 2)).ids, [50101, 50102], 'page 50100 belongs to app B');
  assert.match(remoteRegistry(remote)!, /## codeunit[\s\S]*\| 50101 \| B \|/);
});

test('a second developer sees the same next ID offline and gets it reserved', async () => {
  const work2 = path.join(tmp, 'code2');
  g(tmp, 'clone', '-q', remote, work2);
  const t2 = await resolveTarget(path.join(work2, 'A'), path.join(tmp, 'storage2'));
  assert.strictEqual(await peekLocal(t2, 'table'), undefined, 'no local registry yet');
  assert.strictEqual(await ensureRegistry(t2.cfg), 'existing');
  assert.strictEqual(await peekLocal(t2, 'table'), 50104);
  assert.deepStrictEqual((await allocateFor(t2, 'table', 1)).ids, [50104]);
});

test('a suggestion after a pause does not offer an ID a colleague reserved meanwhile', async () => {
  const work3 = path.join(tmp, 'code3');
  g(tmp, 'clone', '-q', remote, work3);
  const mine = await resolveTarget(path.join(work3, 'A'), path.join(tmp, 'storage3'));
  await ensureRegistry(mine.cfg);
  const stale = await peekLocal(mine, 'permissionset');
  const colleague = await resolveTarget(path.join(work, 'A'), storage1);
  assert.deepStrictEqual((await allocateFor(colleague, 'permissionset', 1)).ids, [stale]);
  assert.strictEqual(await peekLocal(mine, 'permissionset'), stale, 'the old copy still offers the taken ID');
  await freshenForSuggestion(mine.cfg, 5000); // always fetches, even right after the previous fetch
  assert.strictEqual(await peekLocal(mine, 'permissionset'), stale! + 1);
});

test('an exhausted range fails without touching the registry', async () => {
  const tC = await resolveTarget(path.join(work, 'C'), storage1);
  const before = remoteRegistry(remote)!;
  await assert.rejects(allocateFor(tC, 'table', 1), /No free table ID/);
  assert.strictEqual(remoteRegistry(remote), before);
});

test('a hand-edited registry (CRLF, extra notes) keeps its notes and rows', async () => {
  const edit = path.join(tmp, 'edit');
  g(tmp, 'clone', '-q', '--branch', 'users/al-object-ids/al-object-ids', remote, edit);
  const file = path.join(edit, 'AL-Object-IDs.md');
  const md = fs.readFileSync(file, 'utf8');
  const rows = rowCount(md);
  fs.writeFileSync(file, md.replace(/\n/, '\nNote: ask Mario before using 5015x.\n').replace(/\n/g, '\r\n'));
  g(edit, ...ID, 'commit', '-q', '-am', 'manual edit');
  g(edit, 'push', '-q', 'origin', 'users/al-object-ids/al-object-ids');

  const tA = await resolveTarget(path.join(work, 'A'), storage1);
  assert.deepStrictEqual((await allocateFor(tA, 'report', 1)).ids, [50100]);
  const after = remoteRegistry(remote)!;
  assert.match(after, /Note: ask Mario before using 5015x\./);
  assert.strictEqual(rowCount(after), rows + 1);
});

test('an app at the repository root is labelled "."', async () => {
  const solo = codeRepo(tmp, 'solo', { 'app.json': appJson('dddd', 'Solo', 50100, 50199), 'Root.al': tal('table', 50100, 'R') });
  const t = await resolveTarget(solo.work, path.join(tmp, 'storage-solo'));
  assert.strictEqual(t.appRel, '.');
  assert.deepStrictEqual((await allocateFor(t, 'table', 1)).ids, [50101]);
  assert.match(remoteRegistry(solo.remote)!, /\| 50100 \| \. \| sync \|/);
});

test('two developers creating the registry at the same moment lose nothing', async () => {
  const race = codeRepo(tmp, 'race', { 'A/app.json': appJson('eeee', 'Race', 50100, 50199), 'A/t.al': tal('table', 50100, 'T') });
  const t1 = await resolveTarget(path.join(race.work, 'A'), path.join(tmp, 'race-s1'));
  const t2 = await resolveTarget(path.join(race.work, 'A'), path.join(tmp, 'race-s2'));
  const [r1, r2] = await Promise.all([allocateFor(t1, 'table', 1), allocateFor(t2, 'table', 1)]);
  assert.deepStrictEqual([...r1.ids, ...r2.ids].sort(), [50101, 50102]);
  assert.strictEqual(rowCount(remoteRegistry(race.remote)!), 3, 'synced 50100 + two reservations');
});

test('rebuild empties the registry completely: reservations, notes, unpicked branches and the working tree disappear', async () => {
  const rb = codeRepo(tmp, 'rb', { 'A/app.json': appJson('rrrr', 'Rb', 50100, 50199), 'A/t.al': tal('table', 50100, 'Here') });
  pushBranch(rb.work, 'old', { 'A/o.al': tal('page', 50105, 'Old') });
  const t = await resolveTarget(path.join(rb.work, 'A'), path.join(tmp, 'rb-s'));
  const mine = (await allocateFor(t, 'codeunit', 1)).ids[0];
  const edit = path.join(tmp, 'rb-edit');
  g(tmp, 'clone', '-q', '--branch', 'users/al-object-ids/al-object-ids', rb.remote, edit);
  const file = path.join(edit, 'AL-Object-IDs.md');
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(/\n/, '\nNote: hand written.\n'));
  g(edit, 'add', '-A');
  g(edit, ...ID, 'commit', '-q', '-m', 'note');
  g(edit, 'push', '-q', 'origin', 'users/al-object-ids/al-object-ids');
  write(rb.work, 'A/uncommitted.al', tal('table', 50150, 'Only in the working tree'));
  assert.strictEqual((await rebuildFrom(t, ['origin/main'])).rows, 1);
  const md = remoteRegistry(rb.remote)!;
  assert.ok(mine >= 50100 && !md.includes('## codeunit'), 'the reservation is gone');
  assert.doesNotMatch(md, /hand written/);
  assert.doesNotMatch(md, /50105/, 'branch old was not picked');
  assert.doesNotMatch(md, /50150/, 'the checked-out working tree is not read');
  assert.match(md, /\| 50100 \| A \| sync \|/, 'the picked branch is there');
});

test('workspace apps: an app whose folder entry is commented out is out even if the repo root is a workspace folder', () => {
  const r = path.join(tmp, 'wsapps');
  const aj = (d: string) => path.join(r, d, 'app.json');
  const all = [aj('A'), aj('B'), aj('Skipped')];
  assert.deepStrictEqual(selectWorkspaceApps(all, [r, path.join(r, 'A'), path.join(r, 'B'), path.join(r, 'Todo')]), [aj('A'), aj('B')]);
  assert.deepStrictEqual(selectWorkspaceApps(all, [r]), all, 'one folder with the apps inside: every app counts');
});

test('the .code-workspace file of the SELECTED branch decides the apps, not the checkout or the open workspace', async () => {
  const wsText = (bLine: string) => `{\n  "folders": [\n    { "path": "." },\n    { "path": "A" }, // the app\n    ${bLine}\n  ],\n  "settings": { "list": ["x\\\\y//z",], },\n}\n`;
  assert.deepStrictEqual(parseJsonc(wsText('{ "path": "B" }')), { folders: [{ path: '.' }, { path: 'A' }, { path: 'B' }], settings: { list: ['x\\y//z'] } });
  const wf = codeRepo(tmp, 'wf', {
    'A/app.json': appJson('wfaa', 'Wf A', 50100, 50199), 'A/t.al': tal('table', 50100, 'In A'),
    'B/app.json': appJson('wfbb', 'Wf B', 50100, 50199), 'B/t.al': tal('table', 50101, 'In B'),
    'wf.code-workspace': wsText('{ "path": "B" }'),
  });
  pushBranch(wf.work, 'test', { 'wf.code-workspace': wsText('// { "path": "B" }') }); // B commented out on this branch only
  const t = await resolveTarget(path.join(wf.work, 'A'), path.join(tmp, 'wf-s')); // checked out: main, where B is in the workspace
  const rows = async (branches: string[]) => (await rebuildFrom(t, branches, new Set(['A', 'B']))).rows;
  assert.strictEqual(await rows(['origin/main']), 2, 'main: A and B');
  assert.strictEqual(await rows(['origin/test']), 1, 'test: B is commented out in ITS workspace file');
  assert.doesNotMatch(remoteRegistry(wf.remote)!, /\| 50101 \|/);
  assert.deepStrictEqual((await rebuildFrom(t, ['origin/test'])).fallback, [], 'a workspace file was found: no fallback');
});

test('rebuild leaves out the apps that are not part of the workspace', async () => {
  const ws = codeRepo(tmp, 'ws', {
    'A/app.json': appJson('wwww', 'Ws A', 50100, 50199), 'A/t.al': tal('table', 50100, 'In workspace'),
    'B/app.json': appJson('vvvv', 'Ws B', 50100, 50199), 'B/t.al': tal('table', 50101, 'Not in workspace'),
  });
  pushBranch(ws.work, 'feat', { 'B/p.al': tal('page', 50100, 'B on a branch'), 'A/p.al': tal('page', 50101, 'A on a branch') });
  const t = await resolveTarget(path.join(ws.work, 'A'), path.join(tmp, 'ws-s'));
  assert.strictEqual((await rebuildFrom(t, ['origin/main', 'origin/feat'], new Set(['A']))).rows, 2, 'table 50100 and page 50101: only app A');
  const md = remoteRegistry(ws.remote)!;
  assert.doesNotMatch(md, /\| B \|/, 'no object of app B');
  assert.match(md, /\| 50100 \| A \| sync \|/);
  assert.match(md, /\| 50101 \| A \| sync \|/);
});

test('sync is additive and idempotent', async () => {
  const tA = await resolveTarget(path.join(work, 'A'), storage1);
  write(work, 'B/src/manual.al', tal('query', 50100, 'Typed by hand'));
  const first = await syncAll(tA);
  assert.strictEqual(first.added, 1);
  assert.strictEqual(first.branches, 2);
  assert.strictEqual((await syncAll(tA)).added, 0);
  assert.match(remoteRegistry(remote)!, /## query[\s\S]*\| 50100 \| B \| sync \|/);
});

test('CLI allocate and sync print JSON; errors tell the agent not to invent IDs', () => {
  const cli = path.join(__dirname, '..', 'cli.js');
  const env = { ...process.env, LOCALAPPDATA: path.join(tmp, 'cli-storage') };
  const ok = JSON.parse(execFileSync('node', [cli, 'allocate', '--type', 'enum', '--file', path.join(work, 'B/src/New.Enum.al')], { env }).toString());
  assert.deepStrictEqual(ok.ids, [50100]);
  assert.strictEqual(ok.app, 'App B');
  const synced = JSON.parse(execFileSync('node', [cli, 'sync', '--app', path.join(work, 'A')], { env }).toString());
  assert.strictEqual(synced.added, 0);
  let out = '';
  try { execFileSync('node', [cli, 'allocate', '--type', 'tabel', '--app', path.join(work, 'A')], { env, stdio: 'pipe' }); }
  catch (e) { out = (e as { stdout: Buffer }).stdout.toString(); }
  assert.match(JSON.parse(out).error, /Unknown object type[\s\S]*Do NOT invent an object ID/);
});

test('CLI release frees an ID that nothing declares, keeps it the second time, and tells the agent not to edit the registry', () => {
  const cli = path.join(__dirname, '..', 'cli.js');
  const env = { ...process.env, LOCALAPPDATA: path.join(tmp, 'cli-release-storage') };
  const app = path.join(work, 'A');
  const { ids: [id] } = JSON.parse(execFileSync('node', [cli, 'allocate', '--type', 'report', '--app', app], { env }).toString());
  const hasRow = () => parseRows(remoteRegistry(remote)!).some(r => r.type === 'report' && r.id === id && r.app === 'A');
  assert.ok(hasRow(), 'reserved: the row is in the registry');
  const first = JSON.parse(execFileSync('node', [cli, 'release', '--type', 'report', '--id', String(id), '--app', app], { env }).toString());
  assert.deepStrictEqual([first.released, first.kept, first.type, first.app], [[id], [], 'report', 'App A']);
  assert.ok(!hasRow(), 'the row is gone from the .md');
  const second = JSON.parse(execFileSync('node', [cli, 'release', '--type', 'report', '--id', String(id), '--app', app], { env }).toString());
  assert.deepStrictEqual([second.released, second.kept], [[], [id]]);
  let out = '';
  try { execFileSync('node', [cli, 'release', '--type', 'report', '--id', 'x', '--app', app], { env, stdio: 'pipe' }); }
  catch (e) { out = (e as { stdout: Buffer }).stdout.toString(); }
  assert.match(JSON.parse(out).error, /"x"[\s\S]*Do NOT edit the registry by hand/);
});

// ---------- findings of the final review ----------

test('C1: a registry first created by IntelliSense contains the working tree only, not the other branches', async () => {
  const ide = codeRepo(tmp, 'ide', { 'A/app.json': appJson('gggg', 'Ide', 50100, 50199) });
  pushBranch(ide.work, 'feature', { 'A/t.al': tal('table', 50100, 'Only on feature') });
  const t = await resolveTarget(path.join(ide.work, 'A'), path.join(tmp, 'ide-s'));
  assert.strictEqual(await ensureRegistry(t.cfg), 'created'); // what the completion provider does on first use
  assert.strictEqual(await peekLocal(t, 'table'), 50100, 'the feature branch is unknown until someone runs Sync with it');
  assert.strictEqual((await rebuildFrom(t, ['origin/feature'])).rows, 1);
  assert.deepStrictEqual((await allocateFor(t, 'table', 1)).ids, [50101]);
});

test('C2: parallel CLI processes sharing one registry clone all succeed with unique IDs', async () => {
  const multi = codeRepo(tmp, 'multi', { 'A/app.json': appJson('hhhh', 'Multi', 50100, 50199) });
  const cli = path.join(__dirname, '..', 'cli.js');
  const env = { ...process.env, LOCALAPPDATA: path.join(tmp, 'multi-shared') };
  const runCli = () => new Promise<string>(resolve => {
    const p = spawn('node', [cli, 'allocate', '--type', 'page', '--app', path.join(multi.work, 'A')], { env });
    let out = '';
    p.stdout.on('data', d => { out += d; });
    p.on('close', () => resolve(out));
  });
  // allocate refuses when the registry branch does not exist: build it once (empty app, zero rows), then race on the shared clone
  const built = JSON.parse(execFileSync('node', [cli, 'sync', '--app', path.join(multi.work, 'A')], { env }).toString()) as { added?: number; error?: string };
  assert.strictEqual(built.error, undefined, 'registry built');
  assert.strictEqual(built.added, 0, 'an app with no objects adds no rows');
  const outs = await Promise.all(Array.from({ length: 6 }, runCli));
  const results = outs.map(o => JSON.parse(o) as { ids?: number[]; error?: string });
  assert.deepStrictEqual(results.filter(r => r.error).map(r => r.error), [], 'no process failed');
  const ids = results.flatMap(r => r.ids!);
  assert.strictEqual(new Set(ids).size, 6, `unique: ${ids}`);
  assert.strictEqual(rowCount(remoteRegistry(multi.remote)!), 6, 'every reported ID is really in the registry');
});

test('I3: Azure DevOps race rejections are retried, real permission problems are not', () => {
  const retry = [
    '! [remote rejected] 1a2b -> users/al-object-ids/al-object-ids (TF401028: The reference \'refs/heads/users/al-object-ids/al-object-ids\' has already been updated by another client, so you cannot update it. Please try again.)',
    '! [rejected]        1a2b -> users/al-object-ids/al-object-ids (fetch first)',
    "error: cannot lock ref 'refs/remotes/origin/users/al-object-ids/al-object-ids': is at 1a2b but expected 3c4d",
  ];
  for (const s of retry) { assert.strictEqual(classifyGitError(s), 'retry', s); }
  assert.strictEqual(classifyGitError("fatal: couldn't find remote ref users/al-object-ids/al-object-ids"), 'missing');
  assert.strictEqual(classifyGitError("fatal: Authentication failed for 'https://dev.azure.com/x/y/_git/z/'"), 'auth');
  assert.strictEqual(classifyGitError("! [remote rejected] 1a2b -> users/al-object-ids/al-object-ids (TF401027: You need the Git 'GenericContribute' permission to perform this action.)"), 'auth');
  assert.strictEqual(classifyGitError('! [remote rejected] 1a2b -> users/al-object-ids/al-object-ids (TF402455: Pushes to this branch are not permitted; you must use a pull request to update this branch.)'), 'policy');
  assert.strictEqual(classifyGitError('! [remote rejected] 1a2b -> users/al-object-ids/al-object-ids (TF402453: The branch is locked.)'), 'policy');
});

test('I4: hand edits survive a reservation byte for byte; only real rows count', () => {
  const md = [
    '# AL Object IDs', '', '## Notes', 'Keep 5019x for the integration.', '',
    '## table', '', '| ID | App | Reserved by | Date (UTC) |', '|---:|---|---|---|',
    '| 50100 | A | x | 2026-01-01 | moved from the old app |',
    '| 50103 | hand typed |',
    'Reserved for Mario: see ticket 42.', '',
    '## table extension', '| 50777 | A | x | 2026-01-01 |', '',
  ].join('\r\n');
  const out = addRows(md, [
    { type: 'table', id: 50101, app: 'B', by: 'me', date: '2026-10-05' },
    { type: 'codeunit', id: 50100, app: 'B', by: 'me', date: '2026-10-05' },
  ]);
  for (const line of md.split('\r\n').filter(l => l)) { assert.ok(out.includes(line), `kept: ${line}`); }
  const rows = parseRows(out);
  assert.deepStrictEqual(rows.filter(r => r.type === 'table').map(r => r.id).sort(), [50100, 50101, 50103]);
  assert.deepStrictEqual(rows.filter(r => r.type === 'codeunit').map(r => r.id), [50100]);
  assert.ok(!rows.some(r => r.id === 50777 && r.type === 'table'), 'rows under an unknown heading are not filed under "table"');
  assert.ok(out.indexOf('| 50101 | B |') > out.indexOf('| 50100 | A |') && out.indexOf('| 50101 | B |') < out.indexOf('| 50103 |'), 'inserted in ID order');
  assert.ok(!/[^\r]\n/.test(out), 'CRLF kept');
  // a Windows clone with core.autocrlf can leave "\r\r\n" line ends: rows must still count
  assert.deepStrictEqual(parseRows('## table\r\r\n| 50100 | A | x | 2026-01-01 |\r\r\n').map(r => r.id), [50100]);
});

test('I5: the IntelliSense index follows single-file changes without a full rescan', async () => {
  const t = await resolveTarget(path.join(work, 'A'), storage1);
  const before = await peekLocal(t, 'xmlport');
  const f = path.join(work, 'A/src/NewPort.al');
  write(work, 'A/src/NewPort.al', tal('xmlport', before!, 'Typed'));
  await updateLocalFile(f);
  assert.strictEqual(await peekLocal(t, 'xmlport'), before! + 1);
  fs.rmSync(f);
  await removeLocalFile(f);
  assert.strictEqual(await peekLocal(t, 'xmlport'), before);
});

test('relative targetFilePath from an agent resolves against the workspace folders', () => {
  const folders = [path.join(work, 'A'), path.join(work, 'B')];
  assert.strictEqual(resolveHint('A/src/New.al', folders), path.join(work, 'A/src/New.al'));
  assert.strictEqual(resolveHint(path.join(work, 'B/x.al'), folders), path.join(work, 'B/x.al'));
  assert.throws(() => resolveHint('src/New.al', folders), /ambiguous|absolute/i);
});

// ---------- releasing IDs of deleted objects ----------

test('removeRows deletes only the given (type, ID) rows and keeps everything else', () => {
  const md = [
    '# AL Object IDs', 'Note: keep me.', '', '## table', '', '| ID | App | Reserved by | Date (UTC) |', '|---:|---|---|---|',
    '| 50100 | A | x | 2026-01-01 |', '| 50101 | A | x | 2026-01-01 |', '', '## page', '', '| 50101 | A | x | 2026-01-01 |', '',
  ].join('\r\n');
  const out = removeRows(md, [{ type: 'table', id: 50101 }]);
  assert.strictEqual(out, md.replace('| 50101 | A | x | 2026-01-01 |\r\n', ''));
  assert.deepStrictEqual(parseRows(out).map(r => `${r.type} ${r.id}`), ['table 50100', 'page 50101']);
});

const rel = codeRepo(tmp, 'rel', { 'A/app.json': appJson('iiii', 'Rel', 50100, 50199), 'A/t.al': tal('table', 50100, 'Synced') });
const relStorage = path.join(tmp, 'rel-s');
const relFile = (name: string) => path.join(rel.work, 'A', name);

test('the index reports the declarations a deleted, edited or renamed file no longer has', async () => {
  await trackRepo(path.join(rel.work, 'A/app.json'));
  write(rel.work, 'A/a.al', tal('table', 50150, 'A') + tal('page', 50150, 'P'));
  assert.deepStrictEqual((await updateLocalFile(relFile('a.al'))).objects, [], 'a new file loses nothing');
  write(rel.work, 'A/a.al', tal('table', 50151, 'A') + tal('page', 50150, 'P'));
  assert.deepStrictEqual((await updateLocalFile(relFile('a.al'))).objects.map(key), ['table 50150 A'], 'ID changed by hand');
  fs.renameSync(relFile('a.al'), relFile('b.al'));
  const gone = (await removeLocalFile(relFile('a.al'))).objects;
  assert.deepStrictEqual(gone.map(key).sort(), ['page 50150 A', 'table 50151 A']);
  await updateLocalFile(relFile('b.al'));
  const t = await resolveTarget(relFile('b.al'), relStorage);
  await ensureRegistry(t.cfg);
  assert.deepStrictEqual(await findOrphans(t, gone), [], 'a rename is not a release');
  fs.rmSync(relFile('b.al'));
  await removeLocalFile(relFile('b.al'));
});

test('an object deleted before it was ever committed (e.g. Copilot discard) frees its ID', async () => {
  const t = await resolveTarget(relFile('New.Table.al'), relStorage);
  const [id] = (await allocateFor(t, 'table', 1)).ids;
  assert.strictEqual(id, 50101);
  write(rel.work, 'A/New.Table.al', tal('table', id, 'From Copilot'));
  await updateLocalFile(relFile('New.Table.al'));
  fs.rmSync(relFile('New.Table.al'));
  const gone = (await removeLocalFile(relFile('New.Table.al'))).objects;
  assert.deepStrictEqual((await findOrphans(t, gone)).map(key), ['table 50101 A'], 'found locally, without network');
  assert.deepStrictEqual((await releaseOrphans(t, gone)).map(key), ['table 50101 A']);
  assert.doesNotMatch(remoteRegistry(rel.remote)!, /\| 50101 \|/);
  assert.match(remoteRegistry(rel.remote)!, /\| 50100 \| A \| sync \|/, 'other rows untouched');
  assert.deepStrictEqual((await allocateFor(t, 'table', 1)).ids, [50101], 'the ID is free again');
});

test('an object that still exists on a branch (branch switch) is not released', async () => {
  const t = await resolveTarget(relFile('P.al'), relStorage);
  const [id] = (await allocateFor(t, 'page', 1)).ids;
  pushBranch(rel.work, 'feat', { 'A/P.al': tal('page', id, 'On feat') }); // back on main: the file is gone from disk
  const gone = [{ type: 'page', id, app: 'A' }];
  assert.deepStrictEqual(await findOrphans(t, gone), []);
  assert.deepStrictEqual(await releaseOrphans(t, gone), []);
  assert.match(remoteRegistry(rel.remote)!, new RegExp(String.raw`## page[\s\S]*\| ${id} \| A \|`));
});

test('an object kept in the stash (git stash -u) is not released', async () => {
  const t = await resolveTarget(relFile('R.al'), relStorage);
  const [id] = (await allocateFor(t, 'report', 1)).ids;
  write(rel.work, 'A/R.al', tal('report', id, 'Stashed'));
  g(rel.work, ...ID, 'stash', 'push', '-q', '-u');
  assert.ok(!fs.existsSync(relFile('R.al')));
  assert.deepStrictEqual(await findOrphans(t, [{ type: 'report', id, app: 'A' }]), []);
  g(rel.work, 'stash', 'pop', '-q');
});

// Releasing an ID that is still declared somewhere hands it out a second time: every way an object can still exist must keep its row.
const BOM_CHAR = String.fromCharCode(0xfeff);
const stillDeclared = async (file: string, branchFiles: Record<string, (id: number) => string>, branch: string, what: string) => {
  const t = await resolveTarget(relFile(file), relStorage);
  const [id] = (await allocateFor(t, 'codeunit', 1)).ids;
  const gone = [{ type: 'codeunit', id, app: 'A' }];
  pushBranch(rel.work, branch, Object.fromEntries(Object.entries(branchFiles).map(([p, f]) => [p, f(id)])));
  assert.deepStrictEqual(await findOrphans(t, gone), [], `${what}: quick check keeps it`);
  assert.deepStrictEqual(await releaseOrphans(t, gone), [], `${what}: thorough check keeps it`);
  assert.match(remoteRegistry(rel.remote)!, new RegExp(String.raw`## codeunit[\s\S]*\| ${id} \| A \|`), `${what}: the row is still in the registry`);
};
const withId = (f: (id: number) => string) => f;

test('an ID declared on a branch only in a file that starts with a BOM is not released', async () => {
  await stillDeclared('Bom.al', { 'A/Bom.al': withId(id => BOM_CHAR + tal('codeunit', id, 'Behind a BOM')) }, 'keep-bom', 'BOM file');
});

test('an ID declared on a branch in a file with an upper-case .AL extension is not released', async () => {
  await stillDeclared('Caps.AL', { 'A/Caps.AL': withId(id => tal('codeunit', id, 'Capitals')) }, 'keep-caps', '.AL file');
});

test('an ID declared on a branch in a file with CRLF line ends is not released', async () => {
  await stillDeclared('Crlf.al', { 'A/Crlf.al': withId(id => tal('codeunit', id, 'Windows').replace(/\n/g, '\r\n')) }, 'keep-crlf', 'CRLF file');
});

test('an ID declared on a branch in ANOTHER app of the repository is not released (unique across the apps of a project)', async () => {
  await stillDeclared('Other.al', {
    'B/app.json': () => appJson('bbbb', 'App B', 50100, 50199),
    'B/src/c.al': withId(id => tal('codeunit', id, 'In app B')),
  }, 'keep-other-app', 'other app');
});

test('an ID that exists only as an uncommitted new file is not released', async () => {
  const t = await resolveTarget(relFile('Wip.al'), relStorage);
  const [id] = (await allocateFor(t, 'codeunit', 1)).ids;
  const gone = [{ type: 'codeunit', id, app: 'A' }];
  write(rel.work, 'A/Wip.al', tal('codeunit', id, 'Work in progress'));
  await updateLocalFile(relFile('Wip.al'));
  assert.deepStrictEqual(await findOrphans(t, gone), [], 'quick check keeps it');
  assert.deepStrictEqual(await releaseOrphans(t, gone), [], 'thorough check keeps it (read from the disk, not from the index)');
  fs.rmSync(relFile('Wip.al'));
  await removeLocalFile(relFile('Wip.al'));
  assert.deepStrictEqual((await releaseOrphans(t, gone)).map(key), [`codeunit ${id} A`], 'once the file is gone the ID is released');
});

test('an ID that a branch only mentions in a comment is released', async () => {
  const t = await resolveTarget(relFile('Note.al'), relStorage);
  const [id] = (await allocateFor(t, 'codeunit', 1)).ids;
  pushBranch(rel.work, 'only-a-comment', { 'A/Note.al': `// codeunit ${id} "Removed long ago"\n${tal('page', 50190, 'Something else')}` });
  const gone = [{ type: 'codeunit', id, app: 'A' }];
  assert.deepStrictEqual((await findOrphans(t, gone)).map(key), [`codeunit ${id} A`]);
  assert.deepStrictEqual((await releaseOrphans(t, gone)).map(key), [`codeunit ${id} A`]);
});

test('when git cannot answer the lookup fails: it never reads as "declared nowhere"', async () => {
  await assert.rejects(declaredOnRefs(rel.work, ['0'.repeat(40)], [{ type: 'codeunit', id: 50100 }]));
});

test("a colleague's row is released like any other: anyone may free an ID (a \"sync\" row: see release.ts)", async () => {
  const edit = path.join(tmp, 'rel-edit');
  g(tmp, 'clone', '-q', '--branch', 'users/al-object-ids/al-object-ids', rel.remote, edit);
  const file = path.join(edit, 'AL-Object-IDs.md');
  fs.writeFileSync(file, addRows(fs.readFileSync(file, 'utf8'), [{ type: 'codeunit', id: 50199, app: 'A', by: 'colleague', date: '2026-10-05' }]));
  g(edit, ...ID, 'commit', '-q', '-am', 'colleague');
  g(edit, 'push', '-q', 'origin', 'users/al-object-ids/al-object-ids');
  const t = await resolveTarget(relFile('C.al'), relStorage);
  const gone = [{ type: 'codeunit', id: 50199, app: 'A' }];
  assert.deepStrictEqual((await releaseOrphans(t, gone)).map(key), ['codeunit 50199 A']);
  assert.doesNotMatch(remoteRegistry(rel.remote)!, /\| 50199 \| A \| colleague \|/);
  assert.match(remoteRegistry(rel.remote)!, /\| 50100 \| A \| sync \|/, 'other rows untouched');
});

run('behaviour').finally(() => fs.rmSync(tmp, { recursive: true, force: true }));
