import * as assert from 'assert';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import {
  covers, FIELD_SETTING_KEYS, isManaged, normalizeFieldSettings, readFieldSettingsFromFiles, syncedTablesOf,
} from '../fieldconfig';
import { scanRefsFull, scanWorkingTreeFull } from '../appinfo';
import {
  addFieldRows, EMPTY_FIELDS, FieldRow, getSynced, parseFieldRows, removeFieldRows, setSynced,
} from '../fieldfile';
import {
  normTableName, onlyTableOf, parseFieldDecls, parseTableDecls, pickNextField, resolveFields, tableAtOffset, tablesIn,
} from '../fields';
import {
  allocateFor, findFieldOrphans, NO_FIELD_REGISTRY_MESSAGE, peekLocalField, rebuildFrom, releaseFieldOrphans, resolveTarget,
  reserveFieldIds, syncAll, trackRepo, updateLocalFile,
} from '../project';
import {
  allocateField, ensureRegistry, FieldAllocateRequest, FieldRegistryError, merge, mergeFields, readFields, readFieldsFast, rebuild,
  rebuildFields, releaseFields, whoAmI,
} from '../registry';
import { findOutOfRange } from '../rangecheck';
import { buildTableIndex, dependencyTables, readAppTables } from '../symbols';
import {
  appJson, codeRepo, g, ID, makeAppFile, pushBranch, remoteFieldRegistry, remoteRegistry, rowCount, run, test, tmpDir, write,
} from './helpers';

const TABLE = `table 50100 "My Table"
{
    fields
    {
        field(1; "No."; Code[20]) { }
        field(50010; Foo; Integer) { }
    }
}
`;

const TABLE_EXT = `tableextension 50101 "Sales Ext" extends "Sales Header"
{
    fields
    {
        field(50000; Bar; Text[10]) { }
    }
}
`;

test('table and tableextension fields are attributed to their object', () => {
  assert.deepStrictEqual(parseFieldDecls(TABLE + '\n' + TABLE_EXT), [
    { ref: { id: 50100 }, id: 1 },
    { ref: { id: 50100 }, id: 50010 },
    { ref: { name: 'sales header' }, id: 50000 },
  ]);
});

test('fields and tables are parsed also when the file starts with a UTF-8 BOM', () => {
  const text = '\uFEFF' + TABLE;
  assert.ok(parseFieldDecls(TABLE).length > 0);
  assert.deepStrictEqual(parseFieldDecls(text), parseFieldDecls(TABLE));
  assert.deepStrictEqual(parseTableDecls(text), parseTableDecls(TABLE));
});

test('fields of pages, pageextensions and reports are ignored, also after a table in the same file', () => {
  const text = TABLE + `
pageextension 50102 P extends "Customer Card"
{
    layout
    {
        addlast(General)
        {
            field("Name"; Rec.Name) { }
            field(7; Foo) { }
        }
    }
}
`;
  assert.deepStrictEqual(parseFieldDecls(text), [
    { ref: { id: 50100 }, id: 1 },
    { ref: { id: 50100 }, id: 50010 },
  ]);
});

test('comments do not declare fields', () => {
  const text = `table 50100 T
{
    fields
    {
        // field(50020; X; Integer)
        /* field(50030; Y) */
        /*
        field(50040; Z)
        */
        field(2; Real; Integer) { } // field(50050; W)
    }
}
`;
  assert.deepStrictEqual(parseFieldDecls(text), [{ ref: { id: 50100 }, id: 2 }]);
});

test('extends forms', () => {
  const ext = (extendsClause: string) =>
    `tableextension 50101 E ${extendsClause}\n{\n    fields\n    {\n        field(50000; A; Integer) { }\n    }\n}\n`;
  const nameOf = (text: string) => parseFieldDecls(text)[0].ref;
  assert.deepStrictEqual(nameOf(ext('extends Customer')), { name: 'customer' });
  assert.deepStrictEqual(nameOf(ext('extends "Sales Header"')), { name: 'sales header' });
  assert.deepStrictEqual(nameOf(ext('extends Microsoft.Sales.Document."Sales Header"')), { name: 'sales header' });
  assert.deepStrictEqual(nameOf(ext('\n    extends "Sales Header"')), { name: 'sales header' });
  assert.strictEqual(normTableName('Microsoft.Sales.Document."Sales Header"'), 'sales header');
  assert.strictEqual(normTableName('"Item Ledger Entry"'), 'item ledger entry');
  // dotted names are not namespaces
  assert.deepStrictEqual(nameOf(ext('extends "Cust. Ledger Entry"')), { name: 'cust. ledger entry' });
  assert.strictEqual(normTableName('Microsoft.Sales.Customer'), 'customer');
  assert.strictEqual(normTableName('Microsoft.Sales."Cust. Ledger Entry"'), 'cust. ledger entry');
  assert.strictEqual(normTableName('Cust. Ledger Entry'), 'cust. ledger entry');
  for (const n of ['cust. ledger entry', 'sales header', 'customer', 'gen. journal line']) { assert.strictEqual(normTableName(n), n); }
});

test('table declarations', () => {
  assert.deepStrictEqual(parseTableDecls(TABLE + TABLE_EXT), [{ id: 50100, name: 'my table' }]);
});

test('table declarations: TableType = Temporary is flagged on its own table only', () => {
  const t = (id: number, body: string) => `table ${id} T${id}\n{\n${body}\n    fields\n    {\n        field(1; A; Integer) { }\n    }\n}\n`;
  const text = t(50001, '    TableType = Temporary;') + t(50002, '    TableType = Normal;') + t(50003, '    // TableType = Temporary;')
    + t(50004, '    /* TableType = Temporary; */') + t(50005, '    tabletype=temporary ;') + t(50006, '') + TABLE_EXT.replace('{', '{\n    TableType = Temporary;');
  assert.deepStrictEqual(parseTableDecls(text).map(d => [d.id, d.temporary === true]),
    [[50001, true], [50002, false], [50003, false], [50004, false], [50005, true], [50006, false]], 'extensions are not tables; a flag stops at the next object');
});

test('enclosing table of an offset', () => {
  const page = 'page 50110 "My Page"\n{\n    layout\n    {\n        field(7; Foo) { }\n    }\n}\n';
  const two = TABLE + '\n' + TABLE_EXT;
  const inExt = two.indexOf('field(50000');
  assert.deepStrictEqual(tableAtOffset(two, inExt), { name: 'sales header' });
  assert.deepStrictEqual(tableAtOffset(two, two.indexOf('field(1;')), { id: 50100 });
  const withPage = two + '\n' + page;
  assert.strictEqual(tableAtOffset(withPage, withPage.indexOf('field(7;')), undefined);
  assert.strictEqual(onlyTableOf(two), undefined);
  assert.strictEqual(onlyTableOf(TABLE + TABLE.replace('50100', '50200')), undefined);
  assert.deepStrictEqual(onlyTableOf(TABLE), { id: 50100 });
  assert.deepStrictEqual(onlyTableOf(TABLE_EXT), { name: 'sales header' });
  assert.strictEqual(onlyTableOf(page), undefined);
});

test('CRLF (and stray CR) line endings give the same result, extends on the next line included', () => {
  const sample = TABLE + '\n' + TABLE_EXT.replace('"Sales Ext" extends', '"Sales Ext"\n    extends');
  const expected = parseFieldDecls(sample);
  assert.strictEqual(expected.length, 3);
  assert.deepStrictEqual(parseFieldDecls(sample.replace(/\n/g, '\r\n')), expected);
  assert.deepStrictEqual(parseFieldDecls(sample.replace(/\n/g, '\r\r\n')), expected);
});

test('a string or quoted name containing // does not hide a real field on the same line', () => {
  const t = (line: string) => `table 50100 T\n{\n    fields\n    {\n        ${line}\n    }\n}\n`;
  const want = [{ ref: { id: 50100 }, id: 50010 }];
  assert.deepStrictEqual(parseFieldDecls(t(`field(50010; Foo; Text[30]) { InitValue = 'http://x'; }`)), want);
  assert.deepStrictEqual(parseFieldDecls(t(`field(50010; "A//B"; Integer) { }`)), want);
  assert.deepStrictEqual(parseFieldDecls(t(`Caption = 'http://x'; field(50010; Foo; Integer) { }`)), want);
});

// ---------- numbering rule ----------

const R = [{ from: 50000, to: 50099 }];
const used = (...ids: number[]) => new Set(ids);

test('pickNextField: previous + step inside the range', () => {
  assert.deepStrictEqual(pickNextField(R, used(), 10, 1), [50000]);
  assert.deepStrictEqual(pickNextField(R, used(50000, 50010), 10, 1), [50020]);
  assert.deepStrictEqual(pickNextField(R, used(50000, 50010), 10, 3), [50020, 50030, 50040]);
  assert.deepStrictEqual(pickNextField(R, used(50000, 50030), 10, 1), [50040]); // gaps are not refilled
  assert.deepStrictEqual(pickNextField(R, used(1, 2, 3), 10, 1), [50000]); // outside the range: ignored
  assert.deepStrictEqual(pickNextField(R, used(50003), 10, 1), [50013]);
  assert.deepStrictEqual(pickNextField(R, used(50000), 5, 2), [50005, 50010]);
  assert.deepStrictEqual(pickNextField([{ from: 50000, to: 50010 }], used(50000), 10, 1), [50010]); // == to is allowed
});

test('pickNextField: second range when the first is full; throws when exhausted', () => {
  const two = [{ from: 50000, to: 50010 }, { from: 60000, to: 60099 }];
  assert.deepStrictEqual(pickNextField(two, used(50000, 50010), 10, 1), [60000]);
  assert.deepStrictEqual(pickNextField(two, used(50000, 60000), 10, 3), [50010, 60010, 60020]);
  assert.throws(() => pickNextField([{ from: 50000, to: 50010 }], used(50000, 50010), 10, 1), /No free field ID/);
  assert.throws(() => pickNextField([{ from: 50000, to: 50010 }], used(), 10, 3), /No free field ID/);
  assert.throws(() => pickNextField([], used(), 10, 1), /No free field ID/);
});

// ---------- settings model ----------

test('settings: defaults and normalisation', () => {
  assert.deepStrictEqual(normalizeFieldSettings({}), { enabled: false, tables: [], allTables: false, step: 10 });
  for (const bad of [0, -1, 2.5, 'x', null, NaN]) { assert.strictEqual(normalizeFieldSettings({ step: bad }).step, 10); }
  assert.strictEqual(normalizeFieldSettings({ step: 5 }).step, 5);
  assert.deepStrictEqual(normalizeFieldSettings({ tables: [37, 36, 36, 0, -3, 1.5, 'x', 3] }).tables, [3, 36, 37]);
  assert.deepStrictEqual(normalizeFieldSettings({ tables: 'nope' }).tables, []);
  assert.strictEqual(normalizeFieldSettings({ enabled: 'yes', allTables: 1 }).enabled, false);
});

test('settings: which tables are managed', () => {
  const s = (o: object) => normalizeFieldSettings(o);
  assert.strictEqual(isManaged(s({ enabled: true }), 36), false);
  assert.strictEqual(syncedTablesOf(s({ enabled: true })), undefined);
  assert.strictEqual(syncedTablesOf(s({ tables: [36] })), undefined); // disabled
  assert.strictEqual(isManaged(s({ enabled: true, tables: [36] }), 36), true);
  assert.strictEqual(isManaged(s({ enabled: true, tables: [36] }), 37), false);
  assert.deepStrictEqual(syncedTablesOf(s({ enabled: true, tables: [37, 36] })), [36, 37]);
  assert.strictEqual(isManaged(s({ enabled: true, allTables: true, tables: [36] }), 99), true); // allTables wins
  assert.strictEqual(syncedTablesOf(s({ enabled: true, allTables: true, tables: [36] })), 'all');
  assert.strictEqual(isManaged(s({ enabled: false, allTables: true }), 36), false);
  assert.strictEqual(syncedTablesOf(s({ enabled: false, allTables: true })), undefined);
  assert.strictEqual(covers('all', 99), true);
  assert.strictEqual(covers([36], 36), true);
  assert.strictEqual(covers([36], 37), false);
});

test('settings: read from .vscode/settings.json and the workspace file', () => {
  const K = FIELD_SETTING_KEYS;
  const defaults = normalizeFieldSettings({});
  const tmp = tmpDir('eon-fieldcfg-');
  try {
    // the file beside the app wins over the repo root, per key; a key set nowhere else comes from the workspace file (last)
    const a = path.join(tmp, 'a');
    write(a, 'App/.vscode/settings.json', `{\n  // app level\n  "${K.step}": 5,\n  "${K.tables}": [36, 37,],\n}\n`);
    write(a, '.vscode/settings.json', `{ "${K.enabled}": true, "${K.step}": 20, /* x */ "${K.tables}": [1] }`);
    write(a, 'x.code-workspace', `{ "settings": { "${K.allTables}": true } }`);
    assert.deepStrictEqual(readFieldSettingsFromFiles(path.join(a, 'App'), a), { enabled: true, tables: [36, 37], allTables: true, step: 5 });
    // no .vscode file: a single workspace file at the repo root is used
    const b = path.join(tmp, 'b');
    write(b, 'App/app.json', '{}');
    write(b, 'w.code-workspace', `{ // c\n "folders": [{ "path": "." }], "settings": { "${K.enabled}": true, "${K.allTables}": true, } }`);
    assert.deepStrictEqual(readFieldSettingsFromFiles(path.join(b, 'App'), b), { enabled: true, tables: [], allTables: true, step: 10 });
    // two workspace files: ignored
    const c = path.join(tmp, 'c');
    write(c, 'App/app.json', '{}');
    write(c, 'one.code-workspace', `{ "settings": { "${K.enabled}": true } }`);
    write(c, 'two.code-workspace', `{ "settings": { "${K.enabled}": true } }`);
    assert.deepStrictEqual(readFieldSettingsFromFiles(path.join(c, 'App'), c), defaults);
    // nothing, or an unreadable file: defaults
    const d = path.join(tmp, 'd');
    write(d, 'App/app.json', '{}');
    assert.deepStrictEqual(readFieldSettingsFromFiles(path.join(d, 'App'), d), defaults);
    write(d, '.vscode/settings.json', '{ not json');
    assert.deepStrictEqual(readFieldSettingsFromFiles(path.join(d, 'App'), d), defaults);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('buildTableIndex resolves names, flags conflicts', () => {
  const idx = buildTableIndex([{ id: 36, name: 'sales header' }, { id: 18, name: 'customer' }], [{ id: 36, name: 'sales header' }, { id: 50100, name: 'dup' }], [{ id: 50101, name: 'dup' }]);
  assert.strictEqual(idx.resolve('"Sales Header"'), 36);
  assert.strictEqual(idx.resolve('sales header'), 36);
  assert.strictEqual(idx.resolve('Microsoft.Sales.Document."Sales Header"'), 36);
  assert.strictEqual(idx.resolve('Dup'), 'ambiguous');
  assert.strictEqual(idx.resolve('Nope'), undefined);
});

test('buildTableIndex resolves dotted table names', () => {
  const idx = buildTableIndex([{ id: 21, name: 'cust. ledger entry' }], [{ id: 5, name: 'ledger entry x' }]);
  assert.strictEqual(idx.resolve('Cust. Ledger Entry'), 21);
  assert.strictEqual(idx.resolve('"Cust. Ledger Entry"'), 21);
  assert.strictEqual(idx.resolve('Microsoft.Sales.Receivables."Cust. Ledger Entry"'), 21);
  assert.strictEqual(idx.resolve('Ledger Entry'), undefined);
  // raw symbol names are normalised once, already-normalised names stay as they are
  assert.strictEqual(buildTableIndex([{ id: 21, name: 'Cust. Ledger Entry' }]).resolve('cust. ledger entry'), 21);
});

const SYMBOLS = {
  Tables: [{ Id: 18, Name: 'Customer' }, { Id: 21, Name: 'Cust. Ledger Entry' }],
  Namespaces: [{ Name: 'Microsoft', Namespaces: [{ Name: 'Sales', Tables: [{ Id: 36, Name: 'Sales Header' }] }] }, { Name: 'System', Tables: [{ Id: 2000000004, Name: 'Permission Set' }] }],
};

test('readAppTables reads top-level and namespaced tables', () => {
  const tmp = tmpDir('eon-sym-');
  try {
    const f = path.join(tmp, 'x.app');
    makeAppFile(f, SYMBOLS);
    assert.deepStrictEqual(readAppTables(f).sort((a, b) => a.id - b.id), [
      { id: 18, name: 'customer' }, { id: 21, name: 'cust. ledger entry' }, { id: 36, name: 'sales header' }, { id: 2000000004, name: 'permission set' }]);
    write(tmp, 'bad.app', 'not an app');
    assert.throws(() => readAppTables(path.join(tmp, 'bad.app')));
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('dependencyTables skips corrupt packages, caches, and invalidates when the package changes', () => {
  const tmp = tmpDir('eon-dep-');
  try {
    const app = path.join(tmp, 'app');
    const pkg = path.join(app, '.alpackages', 'good.app');
    makeAppFile(pkg, SYMBOLS);
    write(tmp, 'app/.alpackages/garbage.app', 'garbage');
    const cache = path.join(tmp, 'cache');
    const first = dependencyTables(app, cache);
    assert.strictEqual(first.length, 4);
    assert.deepStrictEqual(dependencyTables(path.join(tmp, 'nothing'), cache), []);
    // unchanged package: served from the cache (one cache file, not rewritten)
    const files = fs.readdirSync(cache);
    assert.strictEqual(files.length, 1);
    const stamp = fs.statSync(path.join(cache, files[0])).mtimeMs;
    assert.deepStrictEqual(dependencyTables(app, cache), first);
    assert.deepStrictEqual(fs.readdirSync(cache), files);
    assert.strictEqual(fs.statSync(path.join(cache, files[0])).mtimeMs, stamp);
    // the cache really is used: a tampered cache file is what comes back
    fs.writeFileSync(path.join(cache, files[0]), JSON.stringify([{ id: 1, name: 'from cache' }]));
    assert.deepStrictEqual(dependencyTables(app, cache), [{ id: 1, name: 'from cache' }]);
    // a cache file that parses but is not an array is recomputed
    fs.writeFileSync(path.join(cache, files[0]), '{"not":"an array"}');
    assert.deepStrictEqual(dependencyTables(app, cache), first);
    // changed package (different size): new tables, new cache entry
    makeAppFile(pkg, { Tables: [{ Id: 50000, Name: 'Brand New Table With A Long Name' }] });
    assert.deepStrictEqual(dependencyTables(app, cache), [{ id: 50000, name: 'brand new table with a long name' }]);
    assert.strictEqual(fs.readdirSync(cache).length, 2);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

// ---------- scanning ----------

const A_TABLE = TABLE;
const CUSTOMER_EXT = `tableextension 50300 "Cust Ext" extends Customer
{
    fields
    {
        field(50000; Bar; Text[10]) { }
    }
}
`;
const FEATURE_TABLE = `table 50200 "Feature Table"
{
    fields
    {
        field(7; Seven; Integer) { }
    }
}
`;

const scanFixture = () => ({
  'A/app.json': appJson('11111111-1111-1111-1111-111111111111', 'A', 50000, 50099),
  'B/app.json': appJson('22222222-2222-2222-2222-222222222222', 'B', 60000, 60099),
  'A/src/t.al': A_TABLE + '\n' + CUSTOMER_EXT,
  'B/src/e.al': CUSTOMER_EXT, // same text as in A: one blob, two apps
});

const fieldKeys = (xs: { app: string; ref: unknown; id: number }[]) => xs.map(f => `${f.app} ${JSON.stringify(f.ref)} ${f.id}`).sort();

test('scanWorkingTreeFull labels fields with their app', async () => {
  const tmp = tmpDir('eon-scan-');
  try {
    for (const [rel, text] of Object.entries(scanFixture())) { write(tmp, rel, text); }
    const scan = await scanWorkingTreeFull(tmp);
    const all = [...scan.values()];
    assert.deepStrictEqual(fieldKeys(all.flatMap(s => s.fields)), [
      'A {"id":50100} 1', 'A {"id":50100} 50010', 'A {"name":"customer"} 50000', 'B {"name":"customer"} 50000']);
    assert.deepStrictEqual(all.flatMap(s => s.tables), [{ id: 50100, name: 'my table' }]);
    assert.strictEqual(all.flatMap(s => s.objects).length, 3);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('scanRefsFull reads fields from branches without checkout, each blob once', async () => {
  const tmp = tmpDir('eon-scanref-');
  try {
    const { work } = codeRepo(tmp, 'work', scanFixture());
    pushBranch(work, 'feature', { 'A/src/f.al': FEATURE_TABLE });
    assert.ok(!fs.existsSync(path.join(work, 'A/src/f.al')));
    const r = await scanRefsFull(work, ['origin/main', 'origin/feature']);
    assert.deepStrictEqual(fieldKeys(r.fields), [
      'A {"id":50100} 1', 'A {"id":50100} 50010', 'A {"id":50200} 7', 'A {"name":"customer"} 50000', 'B {"name":"customer"} 50000']);
    assert.deepStrictEqual(r.tables.map(t => t.id).sort(), [50100, 50200]);
    assert.strictEqual(r.objects.length, 4); // table 50100, ext 50300 in A and B, table 50200
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('resolveFields resolves own tables, extensions by name, keeps apps apart and reports unknown names', async () => {
  const tmp = tmpDir('eon-resolve-');
  try {
    for (const [rel, text] of Object.entries(scanFixture())) { write(tmp, rel, text); }
    write(tmp, 'B/src/x.al', 'tableextension 50301 X extends "Mystery Table"\n{\n  fields\n  {\n    field(50001; Z; Integer) { }\n  }\n}\n');
    const scans = [...(await scanWorkingTreeFull(tmp)).values()];
    const idx = buildTableIndex(scans.flatMap(s => s.tables), [{ id: 18, name: 'customer' }]);
    const r = resolveFields(scans.flatMap(s => s.fields), idx);
    const key = (f: { app: string; table: number; id: number }) => `${f.app} ${f.table} ${f.id}`;
    assert.deepStrictEqual(r.fields.map(key).sort(), ['A 18 50000', 'A 50100 1', 'A 50100 50010', 'B 18 50000']);
    assert.deepStrictEqual(r.unresolved, ['mystery table']);
    // an extension of a dotted table name resolves through the index
    const extText = 'tableextension 50400 D extends "Cust. Ledger Entry"\n{\n  fields\n  {\n    field(50002; W; Integer) { }\n  }\n}\n';
    const dotted = resolveFields(parseFieldDecls(extText).map(f => ({ app: 'A', ...f })),
      buildTableIndex([{ id: 21, name: 'cust. ledger entry' }]));
    assert.deepStrictEqual(dotted.fields, [{ app: 'A', table: 21, id: 50002 }]);
    assert.deepStrictEqual(dotted.unresolved, []);
    const amb = resolveFields(scans.flatMap(s => s.fields), buildTableIndex([{ id: 18, name: 'customer' }], [{ id: 99, name: 'customer' }]));
    assert.ok(amb.unresolved.includes('customer (ambiguous)'));
    // duplicates of the same (app, table, id) collapse
    assert.strictEqual(resolveFields([{ app: 'A', ref: { id: 5 }, id: 1 }, { app: 'A', ref: { id: 5 }, id: 1 }], idx).fields.length, 1);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('appinfo and fields load in either order (circular import is safe)', () => {
  const out = path.resolve(__dirname, '..');
  for (const order of [['appinfo', 'fields'], ['fields', 'appinfo']]) {
    const req = (name: string) => `require(${JSON.stringify(path.join(out, name))})`;
    const code = `${req(order[0])}; ${req(order[1])}; const f = ${req('fields')}; const i = ${req('appinfo')};` +
      ` if (f.parseFieldDecls('table 1 T\\n{\\n field(1; A; Integer) { }\\n}').length !== 1 || i.parseObjects('table 1 T ').length !== 1) process.exit(3);`;
    execFileSync(process.execPath, ['-e', code], { stdio: 'pipe' });
  }
});

// ---------- the field registry file ----------

const fr = (table: number, id: number, app: string): FieldRow => ({ table, id, app, by: 'me', date: '2026-11-02' });

test('rows under "## <table number>" parse to that table', () => {
  const md = '# AL Field IDs\n\n## 36\n\n| ID | App | Reserved by | Date (UTC) |\n|---:|---|---|---|\n| 50000 | A | x | 2026-01-01 |\n\n## Notes\n| 50001 | A | x | 2026-01-01 |\n\n## 037\n| 7 | B | y | 2026-02-02 |\n';
  assert.deepStrictEqual(parseFieldRows(md), [
    { table: 36, id: 50000, app: 'A', by: 'x', date: '2026-01-01' },
    { table: 37, id: 7, app: 'B', by: 'y', date: '2026-02-02' },
  ]);
  assert.deepStrictEqual(parseFieldRows(EMPTY_FIELDS), []);
});

test('addFieldRows creates sections in numeric order and inserts rows in ID order', () => {
  let md = addFieldRows('', [fr(100, 50010, 'A'), fr(36, 50020, 'A'), fr(36, 50000, 'A'), fr(9, 1, 'A')]);
  assert.ok(md.startsWith('# AL Field IDs'));
  assert.deepStrictEqual(md.match(/^## .+$/gm), ['## 9', '## 36', '## 100']);
  // a section created later lands in numeric position, not at the end
  md = addFieldRows(md, [fr(36, 50010, 'A'), fr(36, 50030, 'A'), fr(50, 5, 'B'), fr(200, 1, 'B'), fr(2, 1, 'B')]);
  assert.deepStrictEqual(parseFieldRows(md).map(r => `${r.table}:${r.id}`), ['2:1', '9:1', '36:50000', '36:50010', '36:50020', '36:50030', '50:5', '100:50010', '200:1']);
  assert.deepStrictEqual(md.match(/^## .+$/gm), ['## 2', '## 9', '## 36', '## 50', '## 100', '## 200']);
  assert.ok(!/\n\n\n/.test(md) && !/[^\n]\n## /.test(md), 'blank line before every heading, no doubled blanks');
});

test('the same ID of two apps under one table are both kept; remove deletes only the matching app+table+id', () => {
  const md = addFieldRows('', [fr(36, 50000, 'A'), fr(36, 50000, 'B'), fr(37, 50000, 'A')]);
  assert.deepStrictEqual(parseFieldRows(md).map(r => `${r.table} ${r.id} ${r.app}`), ['36 50000 A', '36 50000 B', '37 50000 A']);
  const out = removeFieldRows(md, [{ app: 'A', table: 36, id: 50000 }, { app: 'C', table: 37, id: 50000 }]);
  assert.deepStrictEqual(parseFieldRows(out).map(r => `${r.table} ${r.id} ${r.app}`), ['36 50000 B', '37 50000 A']);
  assert.strictEqual(out, md.replace('| 50000 | A | me | 2026-11-02 |\n', ''), 'only the matching row is gone');
});

test('notes, CRLF and doubled-CR line ends survive an edit; only the edited lines change', () => {
  const lines = [
    '# AL Field IDs', '', '> note', '', '## 36', '', '| ID | App | Reserved by | Date (UTC) |', '|---:|---|---|---|',
    '| 50000 | A | x | 2026-01-01 | moved from the old app |', 'Reserved for Mario: see ticket 42.', '', '## Notes', 'Keep 5019x free.', '',
  ];
  const lf = lines.join('\n');
  const added = addFieldRows(lf, [fr(36, 50010, 'A')]);
  assert.strictEqual(added, lf.replace('Reserved for Mario', '| 50010 | A | me | 2026-11-02 |\nReserved for Mario'));
  assert.strictEqual(removeFieldRows(added, [{ app: 'A', table: 36, id: 50010 }]), lf);
  const crlf = lines.join('\r\n');
  const addedCrlf = addFieldRows(crlf, [fr(36, 50010, 'A')]);
  assert.ok(!/[^\r]\n/.test(addedCrlf), 'CRLF kept');
  assert.strictEqual(addedCrlf, crlf.replace('Reserved for Mario', '| 50010 | A | me | 2026-11-02 |\r\nReserved for Mario'));
  assert.strictEqual(removeFieldRows(addedCrlf, [{ app: 'A', table: 36, id: 50010 }]), crlf);
  // "\r\r\n" (Windows clone with core.autocrlf): rows still count and the line ends are kept as they are
  const odd = lines.join('\r\r\n');
  assert.deepStrictEqual(parseFieldRows(odd).map(r => r.id), [50000]);
  const oddOut = addFieldRows(odd, [fr(36, 50010, 'A')]);
  assert.strictEqual(oddOut, odd.replace('Reserved for Mario', '| 50010 | A | me | 2026-11-02 |\r\r\nReserved for Mario'));
  assert.strictEqual(removeFieldRows(oddOut, [{ app: 'A', table: 36, id: 50010 }]), odd);
  const oddSynced = setSynced(odd, [36]);
  assert.strictEqual(oddSynced, odd.replace('> note\r\r\n', '> note\r\r\n\r\r\n<!-- synced-tables: 36 -->\r\r\n'));
  assert.deepStrictEqual(getSynced(oddSynced), [36]);
});

test('setSynced and getSynced round-trip "all" and a table list; no header reads as undefined', () => {
  assert.strictEqual(getSynced(''), undefined);
  assert.strictEqual(getSynced(EMPTY_FIELDS), undefined);
  assert.strictEqual(getSynced('<!-- synced-tables: 36, x -->'), undefined);
  const all = setSynced(EMPTY_FIELDS, 'all');
  assert.strictEqual(getSynced(all), 'all');
  assert.ok(all.includes('<!-- synced-tables: all -->'));
  const some = setSynced(all, [37, 36, 36]);
  assert.deepStrictEqual(getSynced(some), [36, 37]);
  assert.ok(some.includes('<!-- synced-tables: 36, 37 -->') && !some.includes('all'));
  assert.deepStrictEqual(getSynced(setSynced('', [36])), [36]);
});

test('the synced header goes right after the title block and leaves the rest alone', () => {
  const md = addFieldRows(EMPTY_FIELDS, [fr(36, 50000, 'A')]);
  const out = setSynced(md, [36]);
  assert.strictEqual(out, md.replace('(keep the "| ID | ..." format). Other text is left alone.\n', '(keep the "| ID | ..." format). Other text is left alone.\n\n<!-- synced-tables: 36 -->\n'));
  assert.ok(out.indexOf('<!-- synced') < out.indexOf('## 36'));
  assert.deepStrictEqual(parseFieldRows(out), parseFieldRows(md));
  // replacing keeps everything else, then rows can still be added
  assert.strictEqual(setSynced(setSynced(out, 'all'), [36]), out);
  assert.deepStrictEqual(parseFieldRows(addFieldRows(setSynced(out, 'all'), [fr(36, 50010, 'A')])).map(r => r.id), [50000, 50010]);
  // no notes, no title, CRLF
  assert.strictEqual(setSynced('# Mine\n\n## 36\n| 1 | A | x | d |\n', 'all'), '# Mine\n\n<!-- synced-tables: all -->\n\n## 36\n| 1 | A | x | d |\n');
  assert.strictEqual(setSynced('## 36\n', 'all'), '<!-- synced-tables: all -->\n\n## 36\n');
  const crlf = setSynced(md.replace(/\n/g, '\r\n'), 'all');
  assert.ok(!/[^\r]\n/.test(crlf) && getSynced(crlf) === 'all');
});

// ---------- the field registry on the registry branch ----------

const blobOf = (remote: string, file: string) => g(remote, 'rev-parse', `users/al-object-ids/al-object-ids:${file}`).trim();
const today = () => new Date().toISOString().slice(0, 10);
const A36 = [{ app: 'A', table: 36, id: 50000 }, { app: 'A', table: 36, id: 50010 }];
const fieldReq = (o: Partial<FieldAllocateRequest> = {}): FieldAllocateRequest =>
  ({ table: 36, app: 'A', ranges: [{ from: 50000, to: 50099 }], step: 10, count: 1, localUsed: [], ...o });

/** A code repo whose object registry exists (created by a first object reservation). */
async function registryRepo(tmp: string, name: string) {
  const { remote, work } = codeRepo(tmp, name, { 'App/app.json': appJson('aaaa', 'App', 50100, 50199) });
  const t = await resolveTarget(path.join(work, 'App'), path.join(tmp, `${name}-storage`));
  await allocateFor(t, 'table', 1);
  return { remote, work, t, cfg: t.cfg };
}

test('field registry: errors before writing when the file is missing or the table is not synced', async () => {
  const tmp = tmpDir('eon-freg-err-');
  try {
    // no registry branch at all: nothing is created
    const bare = codeRepo(tmp, 'bare', { 'App/app.json': appJson('bbbb', 'App', 50100, 50199) });
    const tb = await resolveTarget(path.join(bare.work, 'App'), path.join(tmp, 'bare-storage'));
    await assert.rejects(allocateField(tb.cfg, fieldReq()), (e: unknown) => e instanceof FieldRegistryError && e.code === 'no-field-registry');
    assert.strictEqual(remoteRegistry(bare.remote), undefined, 'the branch was not created');
    assert.strictEqual(await readFields(tb.cfg), undefined);
    // the object registry exists, the field file does not
    const { remote, cfg } = await registryRepo(tmp, 'code');
    const objects = remoteRegistry(remote);
    await assert.rejects(allocateField(cfg, fieldReq()), (e: unknown) => e instanceof FieldRegistryError && e.code === 'no-field-registry');
    assert.strictEqual(remoteFieldRegistry(remote), undefined);
    assert.strictEqual(remoteRegistry(remote), objects);
    // synced for 36 only
    await rebuildFields(cfg, [], [36]);
    const fields = remoteFieldRegistry(remote);
    assert.ok(fields !== undefined && getSynced(fields) !== undefined);
    await assert.rejects(allocateField(cfg, fieldReq({ table: 37 })), (e: unknown) => e instanceof FieldRegistryError && e.code === 'table-not-synced');
    assert.strictEqual(remoteFieldRegistry(remote), fields);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('field registry: numbering per app and table, localUsed, count, rows written with app and user', async () => {
  const tmp = tmpDir('eon-freg-alloc-');
  try {
    const { remote, cfg } = await registryRepo(tmp, 'code');
    const me = await whoAmI(cfg);
    const reset = async () => assert.strictEqual(await rebuildFields(cfg, A36, [36]), 2);
    await reset();
    assert.deepStrictEqual((await allocateField(cfg, fieldReq())).ids, [50020]);
    const md = remoteFieldRegistry(remote)!;
    assert.ok(md.includes(`| 50020 | A | ${me} | ${today()} |`));
    assert.ok(md.indexOf('## 36') < md.indexOf('| 50020 |'));
    assert.deepStrictEqual(parseFieldRows(md).map(r => `${r.app} ${r.table} ${r.id} ${r.by}`), ['A 36 50000 sync', 'A 36 50010 sync', `A 36 50020 ${me}`]);
    await reset();
    assert.deepStrictEqual((await allocateField(cfg, fieldReq({ app: 'B' }))).ids, [50000], 'another app numbers on its own');
    await reset();
    assert.deepStrictEqual((await allocateField(cfg, fieldReq({ localUsed: [50020] }))).ids, [50030]);
    await reset();
    assert.deepStrictEqual((await allocateField(cfg, fieldReq({ count: 2 }))).ids, [50020, 50030]);
    assert.strictEqual(parseFieldRows(remoteFieldRegistry(remote)!).length, 4);
    // the fast read follows the last write
    const fast = readFieldsFast(cfg)!;
    assert.deepStrictEqual(fast.synced, [36]);
    assert.deepStrictEqual(fast.rows.map(r => r.id), [50000, 50010, 50020, 50030]);
    assert.deepStrictEqual((await readFields(cfg))!.rows, fast.rows);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('field registry: object and field commits carry the other file forward byte for byte', async () => {
  const tmp = tmpDir('eon-freg-carry-');
  try {
    const { remote, t, cfg } = await registryRepo(tmp, 'code');
    await rebuildFields(cfg, A36, [36]);
    const fieldBlob = blobOf(remote, 'AL-Field-IDs.md');
    const objectsBefore = remoteRegistry(remote)!;
    await allocateFor(t, 'table', 1);
    assert.strictEqual(blobOf(remote, 'AL-Field-IDs.md'), fieldBlob, 'object reservation keeps the field file');
    assert.strictEqual(rowCount(remoteRegistry(remote)!), rowCount(objectsBefore) + 1);
    const objectBlob = blobOf(remote, 'AL-Object-IDs.md');
    await allocateField(cfg, fieldReq());
    assert.strictEqual(blobOf(remote, 'AL-Object-IDs.md'), objectBlob, 'field reservation keeps the object file');
    // a hand-edited field file (odd line ends, a note saved as Latin-1, not UTF-8) survives object commits untouched
    const odd = Buffer.concat([Buffer.from(remoteFieldRegistry(remote)!.replace(/\n/g, '\r\r\n') + 'Note: '), Buffer.from([0xe8]), Buffer.from(' 5009x\r\r\n')]);
    const oddBlob = execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd: remote, input: odd }).toString().trim();
    const tree = execFileSync('git', ['mktree'], { cwd: remote, input: `100644 blob ${oddBlob}\tAL-Field-IDs.md\n100644 blob ${objectBlob}\tAL-Object-IDs.md\n` }).toString().trim();
    const commit = g(remote, ...ID, 'commit-tree', tree, '-p', 'users/al-object-ids/al-object-ids', '-m', 'hand edit').trim();
    g(remote, 'update-ref', 'refs/heads/users/al-object-ids/al-object-ids', commit);
    await allocateFor(t, 'page', 1);
    assert.strictEqual(blobOf(remote, 'AL-Field-IDs.md'), oddBlob);
    await merge(cfg, [{ type: 'codeunit', id: 50150, app: 'App' }]);
    await rebuild(cfg, [{ type: 'codeunit', id: 50150, app: 'App' }]);
    assert.strictEqual(blobOf(remote, 'AL-Field-IDs.md'), oddBlob, 'merge and rebuild of objects keep it too');
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('field registry: an exhausted range rejects and leaves the file unchanged', async () => {
  const tmp = tmpDir('eon-freg-full-');
  try {
    const { remote, cfg } = await registryRepo(tmp, 'code');
    await rebuildFields(cfg, A36, [36]);
    const before = remoteFieldRegistry(remote);
    await assert.rejects(allocateField(cfg, fieldReq({ ranges: [{ from: 50000, to: 50010 }] })), /No free field ID/);
    assert.strictEqual(remoteFieldRegistry(remote), before);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('field registry: merge is additive and sets the header; release frees only my rows of the same app', async () => {
  const tmp = tmpDir('eon-freg-merge-');
  try {
    const { remote, cfg } = await registryRepo(tmp, 'code');
    const input = [...A36, { app: 'B', table: 37, id: 7 }, { app: 'B', table: 37, id: 7 }];
    assert.strictEqual(await mergeFields(cfg, input, [36, 37]), 3);
    const once = remoteFieldRegistry(remote)!;
    assert.deepStrictEqual(getSynced(once), [36, 37]);
    assert.strictEqual(await mergeFields(cfg, input, [36, 37]), 0);
    assert.strictEqual(remoteFieldRegistry(remote), once, 'nothing new: no commit');
    assert.strictEqual(await mergeFields(cfg, [], 'all'), 0);
    assert.strictEqual(getSynced(remoteFieldRegistry(remote)!), 'all');
    // the same ID reserved by me for app A and app B; release of A leaves B's row
    const a = (await allocateField(cfg, fieldReq())).ids[0];
    const b = (await allocateField(cfg, fieldReq({ app: 'B', localUsed: [a - 10] }))).ids[0];
    assert.strictEqual(a, b);
    assert.deepStrictEqual(await releaseFields(cfg, [{ app: 'A', table: 36, id: a }, { app: 'A', table: 36, id: 50000 }]), [{ app: 'A', table: 36, id: a }],
      'a row reserved by "sync" is not mine');
    const rows = parseFieldRows(remoteFieldRegistry(remote)!).filter(r => r.id === a);
    assert.deepStrictEqual(rows.map(r => r.app), ['B']);
    assert.ok(parseFieldRows(remoteFieldRegistry(remote)!).some(r => r.app === 'A' && r.id === 50000));
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('field registry: the fast snapshot is dropped when a refresh finds no field file', async () => {
  const tmp = tmpDir('eon-freg-snap-');
  try {
    const { remote, cfg } = await registryRepo(tmp, 'code');
    assert.strictEqual(readFieldsFast(cfg), undefined);
    await rebuildFields(cfg, A36, [36]);
    assert.deepStrictEqual(readFieldsFast(cfg)!.synced, [36]);
    // someone removes the field file from the branch
    const objectBlob = blobOf(remote, 'AL-Object-IDs.md');
    const tree = execFileSync('git', ['mktree'], { cwd: remote, input: `100644 blob ${objectBlob}\tAL-Object-IDs.md\n` }).toString().trim();
    g(remote, 'update-ref', 'refs/heads/users/al-object-ids/al-object-ids', g(remote, ...ID, 'commit-tree', tree, '-p', 'users/al-object-ids/al-object-ids', '-m', 'drop').trim());
    assert.strictEqual(await readFields(cfg), undefined);
    assert.strictEqual(readFieldsFast(cfg), undefined);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

// ---------- project operations: reserve, peek, release, Sync ----------

const ON = normalizeFieldSettings({ enabled: true, tables: [18], step: 10 });
const OFF = normalizeFieldSettings({ enabled: false, tables: [18], step: 10 });
const CUSTOMER = { name: 'customer' };
const extOf = (id: number, name: string, target: string, fields: number[], props = '') =>
  `tableextension ${id} "${name}" extends ${target}\n{\n    fields\n    {\n` +
  fields.map(f => `        field(${f}; F${f}; Integer) { ${props} }\n`).join('') + '    }\n}\n';
const fkey = (f: { app: string; table: number; id: number }) => `${f.app} ${f.table} ${f.id}`;

/**
 * One repo, two apps with the SAME range, both extending Customer (no fields yet). Like real apps, each has its own
 * .alpackages with the base symbols (git-ignored, so branch switches leave them alone).
 */
async function twoApps(tmp: string, name = 'two') {
  const { remote, work } = codeRepo(tmp, name, {
    '.gitignore': '.alpackages/\n',
    'A/app.json': appJson('aaaaaaaa-0000-0000-0000-000000000001', 'A', 50000, 50099),
    'B/app.json': appJson('bbbbbbbb-0000-0000-0000-000000000002', 'B', 50000, 50099),
    'A/src/ACust.al': extOf(50000, 'A Cust', 'Customer', []),
    'B/src/BCust.al': extOf(50050, 'B Cust', 'Customer', []),
  });
  for (const app of ['A', 'B']) { makeAppFile(path.join(work, app, '.alpackages', 'Microsoft_Base Application.app'), SYMBOLS); }
  const storage = path.join(tmp, `${name}-storage`);
  return { remote, work, storage, tA: await resolveTarget(path.join(work, 'A'), storage), tB: await resolveTarget(path.join(work, 'B'), storage) };
}

const isSyncError = (e: unknown) => e instanceof Error && e.message === NO_FIELD_REGISTRY_MESSAGE;

test('reserveFieldIds: Sync first; then two apps extending the same table number it independently', async () => {
  const tmp = tmpDir('eon-proj-res-');
  try {
    const { remote, tA, tB } = await twoApps(tmp);
    await assert.rejects(reserveFieldIds(tA, ON, CUSTOMER), isSyncError);
    assert.strictEqual(remoteRegistry(remote), undefined, 'a field reservation never creates the registry');
    const r = await rebuildFrom(tA, ['origin/main'], undefined, undefined, ON);
    assert.strictEqual(r.fields, 0);
    assert.deepStrictEqual(r.unresolved, []);
    assert.deepStrictEqual(getSynced(remoteFieldRegistry(remote)!), [18]);
    assert.deepStrictEqual(await reserveFieldIds(tA, ON, CUSTOMER), { managed: true, table: 18, ids: [50000], warnings: [] });
    assert.deepStrictEqual((await reserveFieldIds(tB, ON, { name: '"Customer"' })).ids, [50000], 'app B numbers on its own');
    assert.deepStrictEqual((await reserveFieldIds(tA, ON, { id: 18 })).ids, [50010]);
    assert.deepStrictEqual(parseFieldRows(remoteFieldRegistry(remote)!).map(fkey).sort(), ['A 18 50000', 'A 18 50010', 'B 18 50000']);
    // a table selected after the last Sync is refused with the same message, nothing written
    const before = remoteFieldRegistry(remote);
    await assert.rejects(reserveFieldIds(tA, normalizeFieldSettings({ enabled: true, tables: [18, 37] }), { id: 37 }), (e: unknown) =>
      isSyncError(e) && e instanceof FieldRegistryError && e.code === 'table-not-synced');
    assert.strictEqual(remoteFieldRegistry(remote), before);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('reserveFieldIds: feature off or table not selected is managed:false with no network; allTables wins', async () => {
  const tmp = tmpDir('eon-proj-off-');
  try {
    const { remote, tA } = await twoApps(tmp);
    for (const s of [OFF, normalizeFieldSettings({ enabled: true })]) {
      const r = await reserveFieldIds(tA, s, { name: 'Mystery Table' }); // not even resolved
      assert.strictEqual(r.managed, false);
      assert.ok(r.reason);
      assert.deepStrictEqual([r.ids, r.warnings], [[], []]);
    }
    const only37 = await reserveFieldIds(tA, normalizeFieldSettings({ enabled: true, tables: [37] }), CUSTOMER);
    assert.deepStrictEqual([only37.managed, only37.table, only37.ids], [false, 18, []]);
    assert.ok(!fs.existsSync(tA.cfg.localPath), 'no registry clone, no fetch');
    assert.strictEqual(remoteRegistry(remote), undefined);
    // Sync with the feature off does not create the field file
    const rb = await rebuildFrom(tA, ['origin/main'], undefined, undefined, OFF);
    assert.deepStrictEqual([rb.fields, rb.unresolved], [0, []]);
    assert.ok(remoteRegistry(remote) !== undefined);
    assert.strictEqual(remoteFieldRegistry(remote), undefined);
    assert.deepStrictEqual((await syncAll(tA)).fields, 0);
    assert.strictEqual(remoteFieldRegistry(remote), undefined);
    // allTables with a list that does not name 18 still manages 18
    const all = normalizeFieldSettings({ enabled: true, allTables: true, tables: [37] });
    await rebuildFrom(tA, ['origin/main'], undefined, undefined, all);
    assert.strictEqual(getSynced(remoteFieldRegistry(remote)!), 'all');
    assert.deepStrictEqual(await reserveFieldIds(tA, all, CUSTOMER), { managed: true, table: 18, ids: [50000], warnings: [] });
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('an unresolvable table name: a reservation rejects naming it, Sync and the working-tree scan only report it', async () => {
  const tmp = tmpDir('eon-proj-unres-');
  try {
    const { work, tA } = await twoApps(tmp);
    pushBranch(work, 'mystery', { 'A/src/M.al': extOf(50010, 'M', '"Mystery Table"', [50040]) });
    const r = await rebuildFrom(tA, ['origin/main', 'origin/mystery'], undefined, undefined, ON);
    assert.deepStrictEqual([r.fields, r.unresolved], [0, ['mystery table']]);
    await assert.rejects(reserveFieldIds(tA, ON, { name: 'Mystery Table' }), /cannot resolve table number of 'mystery table': download symbols/i);
    write(work, 'A/src/M.al', extOf(50010, 'M', '"Mystery Table"', [50040]));
    const w = await reserveFieldIds(tA, ON, CUSTOMER);
    assert.deepStrictEqual(w.ids, [50000]);
    assert.strictEqual(w.warnings.length, 1);
    assert.match(w.warnings[0], /mystery table/);
    // the additive Sync reports it too
    assert.deepStrictEqual((await syncAll(tA, ON)).unresolved, ['mystery table']);
    // a name that maps to two numbers is refused as well
    write(work, 'A/src/T.al', 'table 50020 Customer\n{\n    fields\n    {\n        field(1; A; Integer) { }\n    }\n}\n');
    await assert.rejects(reserveFieldIds(tA, ON, CUSTOMER), /customer/i);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('Sync counts a field declared on another branch of the same app only', async () => {
  const tmp = tmpDir('eon-proj-branch-');
  try {
    const { remote, work, tA, tB } = await twoApps(tmp);
    pushBranch(work, 'feature', { 'A/src/ACust.al': extOf(50000, 'A Cust', 'Customer', [50020]) });
    const r = await rebuildFrom(tA, ['origin/main', 'origin/feature'], undefined, undefined, ON);
    assert.strictEqual(r.fields, 1);
    assert.deepStrictEqual(parseFieldRows(remoteFieldRegistry(remote)!).map(fkey), ['A 18 50020']);
    assert.deepStrictEqual((await reserveFieldIds(tA, ON, CUSTOMER)).ids, [50030]);
    assert.deepStrictEqual((await reserveFieldIds(tB, ON, CUSTOMER)).ids, [50000]);
    // the additive Sync adds a field of the working tree, keeps the reservations
    write(work, 'B/src/BCust.al', extOf(50050, 'B Cust', 'Customer', [50040]));
    const s = await syncAll(tA, ON);
    assert.deepStrictEqual([s.fields, s.unresolved], [1, []]);
    assert.deepStrictEqual(parseFieldRows(remoteFieldRegistry(remote)!).map(fkey).sort(), ['A 18 50020', 'A 18 50030', 'B 18 50000', 'B 18 50040']);
    assert.deepStrictEqual((await reserveFieldIds(tB, ON, CUSTOMER)).ids, [50050]);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('findFieldOrphans / releaseFieldOrphans: key (app, table, id), only my rows, declared nowhere', async () => {
  const tmp = tmpDir('eon-proj-orph-');
  try {
    const { remote, work, tA, tB } = await twoApps(tmp);
    await trackRepo(path.join(work, 'A/app.json'));
    await rebuildFrom(tA, ['origin/main'], undefined, undefined, ON);
    const file = path.join(work, 'A/src/ACust.al');
    // a field line deleted by hand
    const [x] = (await reserveFieldIds(tA, ON, CUSTOMER)).ids;
    write(work, 'A/src/ACust.al', extOf(50000, 'A Cust', 'Customer', [x]));
    assert.deepStrictEqual((await updateLocalFile(file)).fields, [], 'a new field loses nothing');
    write(work, 'A/src/ACust.al', extOf(50000, 'A Cust', 'Customer', []));
    const gone = await updateLocalFile(file);
    assert.deepStrictEqual(gone, { objects: [], fields: [{ app: 'A', ref: CUSTOMER, id: x }] });
    assert.deepStrictEqual(await findFieldOrphans(tA, ON, gone.fields), [{ app: 'A', table: 18, id: x }]);
    assert.deepStrictEqual(await findFieldOrphans(tA, OFF, gone.fields), [], 'feature off: nothing');
    assert.deepStrictEqual(await findFieldOrphans(tA, normalizeFieldSettings({ enabled: true, tables: [37] }), gone.fields), [], 'table not managed');
    assert.deepStrictEqual(await releaseFieldOrphans(tA, ON, gone.fields), [{ app: 'A', table: 18, id: x }]);
    assert.ok(!parseFieldRows(remoteFieldRegistry(remote)!).some(r => r.app === 'A' && r.id === x));
    // commented out: no longer declared (comments never declare a field), so it is an orphan too
    const [c] = (await reserveFieldIds(tA, ON, CUSTOMER)).ids;
    write(work, 'A/src/ACust.al', extOf(50000, 'A Cust', 'Customer', [c]));
    await updateLocalFile(file);
    write(work, 'A/src/ACust.al', extOf(50000, 'A Cust', 'Customer', [c]).replace(`field(${c};`, `// field(${c};`));
    const commented = await updateLocalFile(file);
    assert.deepStrictEqual(await findFieldOrphans(tA, ON, commented.fields), [{ app: 'A', table: 18, id: c }]);
    await releaseFieldOrphans(tA, ON, commented.fields);
    write(work, 'A/src/ACust.al', extOf(50000, 'A Cust', 'Customer', []));
    await updateLocalFile(file);
    // the same line still on another branch
    const [y] = (await reserveFieldIds(tA, ON, CUSTOMER)).ids;
    pushBranch(work, 'keep', { 'A/src/Keep.al': extOf(50001, 'Keep', 'Customer', [y]) });
    const yGone = [{ app: 'A', ref: CUSTOMER, id: y }];
    assert.deepStrictEqual(await findFieldOrphans(tA, ON, yGone), []);
    assert.deepStrictEqual(await releaseFieldOrphans(tA, ON, yGone), []);
    // obsolete but still declared (ObsoleteState = Removed) in the working tree
    const [z] = (await reserveFieldIds(tA, ON, CUSTOMER)).ids;
    write(work, 'A/src/Old.al', extOf(50002, 'Old', 'Customer', [z], 'ObsoleteState = Removed;'));
    await updateLocalFile(path.join(work, 'A/src/Old.al'));
    const zGone = [{ app: 'A', ref: CUSTOMER, id: z }];
    assert.deepStrictEqual(await findFieldOrphans(tA, ON, zGone), []);
    assert.deepStrictEqual(await findFieldOrphans(tA, ON, zGone, true), []);
    // a colleague's row is never mine
    const tC = await resolveTarget(path.join(work, 'A'), path.join(tmp, 'colleague'));
    await ensureRegistry(tC.cfg);
    g(tC.cfg.localPath, 'config', 'user.name', 'colleague');
    const [k] = (await reserveFieldIds(tC, ON, CUSTOMER)).ids;
    assert.ok(remoteFieldRegistry(remote)!.includes(`| ${k} | A | colleague |`));
    assert.deepStrictEqual(await findFieldOrphans(tA, ON, [{ app: 'A', ref: CUSTOMER, id: k }], true), []);
    // another app: B's row is not A's, and the other way round
    const bIds = (await reserveFieldIds(tB, ON, CUSTOMER, 5)).ids;
    const b = bIds[bIds.length - 1];
    assert.ok(!parseFieldRows(remoteFieldRegistry(remote)!).some(r => r.app === 'A' && r.id === b), 'A has no row with that id');
    assert.deepStrictEqual(await findFieldOrphans(tA, ON, [{ app: 'A', ref: CUSTOMER, id: b }], true), []);
    assert.deepStrictEqual(await findFieldOrphans(tB, ON, [{ app: 'B', ref: CUSTOMER, id: b }], true), [{ app: 'B', table: 18, id: b }]);
    assert.deepStrictEqual(await releaseFieldOrphans(tB, ON, [{ app: 'B', ref: CUSTOMER, id: b }]), [{ app: 'B', table: 18, id: b }]);
    assert.ok(parseFieldRows(remoteFieldRegistry(remote)!).some(r => r.app === 'A' && r.id === z), 'other rows untouched');
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('peekLocalField: needs-sync, ok from the snapshot and the working tree, unmanaged, unresolved', async () => {
  const tmp = tmpDir('eon-proj-peek-');
  try {
    const { work, tA } = await twoApps(tmp);
    assert.deepStrictEqual(await peekLocalField(tA, ON, CUSTOMER), { status: 'needs-sync' });
    assert.deepStrictEqual(await peekLocalField(tA, OFF, CUSTOMER), { status: 'unmanaged' });
    assert.deepStrictEqual(await peekLocalField(tA, ON, { id: 37 }), { status: 'unmanaged' });
    assert.deepStrictEqual(await peekLocalField(tA, ON, { name: 'Mystery Table' }), { status: 'unresolved' });
    await rebuildFrom(tA, ['origin/main'], undefined, undefined, ON);
    assert.deepStrictEqual(await peekLocalField(tA, ON, CUSTOMER), { status: 'ok', id: 50000 });
    await reserveFieldIds(tA, ON, CUSTOMER);
    assert.deepStrictEqual(await peekLocalField(tA, ON, { id: 18 }), { status: 'ok', id: 50010 });
    write(work, 'A/src/ACust.al', extOf(50000, 'A Cust', 'Customer', [50000, 50040]));
    await updateLocalFile(path.join(work, 'A/src/ACust.al'));
    assert.deepStrictEqual(await peekLocalField(tA, ON, CUSTOMER), { status: 'ok', id: 50050 });
    assert.deepStrictEqual(await peekLocalField(tA, normalizeFieldSettings({ enabled: true, tables: [18, 37] }), { id: 37 }), { status: 'needs-sync' });
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('reserveFieldIds: unresolved extension names of another app are not reported', async () => {
  const tmp = tmpDir('eon-proj-otherapp-');
  try {
    const { work, tA, tB } = await twoApps(tmp);
    await rebuildFrom(tA, ['origin/main'], undefined, undefined, ON);
    write(work, 'B/src/M.al', extOf(50060, 'M', '"Mystery Table"', [50040]));
    // B's .alpackages cannot name that table, and A's reservation does not depend on it
    assert.deepStrictEqual(await reserveFieldIds(tA, ON, CUSTOMER), { managed: true, table: 18, ids: [50000], warnings: [] });
    // the app that declares it is told
    const b = await reserveFieldIds(tB, ON, CUSTOMER);
    assert.strictEqual(b.warnings.length, 1);
    assert.match(b.warnings[0], /mystery table/);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('settings files: the walk up stops at the repo root, whatever the letter case, and never leaves it', () => {
  const K = FIELD_SETTING_KEYS;
  const defaults = normalizeFieldSettings({});
  const tmp = tmpDir('eon-fieldcfg-root-');
  try {
    write(tmp, '.vscode/settings.json', `{ "${K.enabled}": true, "${K.allTables}": true }`); // above the repo: must not count
    write(tmp, 'Repo/App/app.json', '{}');
    const app = path.join(tmp, 'Repo', 'App');
    const repo = path.join(tmp, 'Repo');
    assert.deepStrictEqual(readFieldSettingsFromFiles(app, repo), defaults);
    if (process.platform === 'win32') {
      assert.deepStrictEqual(readFieldSettingsFromFiles(app, repo.toLowerCase()), defaults, 'root spelled in another case');
      assert.deepStrictEqual(readFieldSettingsFromFiles(app.toUpperCase(), repo), defaults, 'app folder spelled in another case');
    }
    // the repo root file is still read
    write(tmp, 'Repo/.vscode/settings.json', `{ "${K.enabled}": true, "${K.tables}": [36] }`);
    const want = { enabled: true, tables: [36], allTables: false, step: 10 };
    assert.deepStrictEqual(readFieldSettingsFromFiles(app, repo), want);
    if (process.platform === 'win32') { assert.deepStrictEqual(readFieldSettingsFromFiles(app, repo.toLowerCase()), want); }
    // an app folder outside the repo root reads nothing from its own parents
    write(tmp, 'Other/App/.vscode/settings.json', `{ "${K.enabled}": true, "${K.allTables}": true }`);
    assert.deepStrictEqual(readFieldSettingsFromFiles(path.join(tmp, 'Other', 'App'), repo), defaults);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

// ---------- the command line ----------

const CLI = path.join(__dirname, '..', 'cli.js');
const FIELD_TABLE = 'table 50100 "My Table"\n{\n    fields\n    {\n        field(1; "No."; Code[20]) { }\n    }\n}\n';

interface CliResult { code: number; json: Record<string, unknown> }

/** Run the CLI with its own registry clone folder. A failure exit still has its JSON on stdout. */
function cli(storage: string, ...args: string[]): CliResult {
  const env = { ...process.env, LOCALAPPDATA: storage };
  try {
    return { code: 0, json: JSON.parse(execFileSync('node', [CLI, ...args], { env, stdio: 'pipe' }).toString()) };
  } catch (e) {
    const x = e as { status: number; stdout: Buffer };
    return { code: x.status, json: JSON.parse(x.stdout.toString()) };
  }
}

/** A repo whose committed .vscode/settings.json manages table 50100 (or nothing), with one app and the table in it. */
function cliRepo(tmp: string, name: string, settings: object | undefined, extra: Record<string, string> = {}) {
  return codeRepo(tmp, name, {
    'App/app.json': appJson('cccccccc-0000-0000-0000-000000000003', 'App', 50000, 50099),
    'App/src/MyTable.al': FIELD_TABLE,
    ...(settings ? { '.vscode/settings.json': JSON.stringify(settings) } : {}),
    ...extra,
  });
}

const FIELD_ON = { 'alIdSentinel.fieldIds.enabled': true, 'alIdSentinel.fieldIds.tables': [50100] };

test('CLI allocate-field: reserves after sync, by table number or name, with --count', () => {
  const tmp = tmpDir('eon-cli-fields-');
  try {
    const { remote, work } = cliRepo(tmp, 'on', FIELD_ON);
    const storage = path.join(tmp, 'storage');
    const app = path.join(work, 'App');
    const file = path.join(app, 'src', 'MyTable.al');
    // the registry does not exist yet: an error that forbids inventing IDs, exit 1, nothing created
    const early = cli(storage, 'allocate-field', '--table', '50100', '--app', app);
    assert.strictEqual(early.code, 1);
    assert.match(String(early.json.error), /Do NOT invent a field ID\.$/);
    assert.strictEqual(remoteRegistry(remote), undefined);
    // sync builds both registries from the settings file and prints the field figures
    const s = cli(storage, 'sync', '--app', app);
    assert.strictEqual(s.code, 0);
    assert.deepStrictEqual([s.json.added, s.json.fields, s.json.unresolved], [0, 1, []]); // the new registry was seeded with the table
    assert.deepStrictEqual(getSynced(remoteFieldRegistry(remote)!), [50100]);
    // success
    const a = cli(storage, 'allocate-field', '--table', '50100', '--file', file);
    assert.strictEqual(a.code, 0);
    assert.deepStrictEqual(a.json, { app: 'App', appFolder: 'App', table: 50100, ids: [50000], reserved: true, warnings: [] });
    // by table name; --count; the table taken from the file alone
    assert.deepStrictEqual(cli(storage, 'allocate-field', '--table-name', 'My Table', '--app', app, '--count', '2').json.ids, [50010, 50020]);
    assert.deepStrictEqual(cli(storage, 'allocate-field', '--file', file).json.ids, [50030]);
    assert.deepStrictEqual(parseFieldRows(remoteFieldRegistry(remote)!).map(r => r.id), [1, 50000, 50010, 50020, 50030]);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('CLI allocate-field: feature off or table not selected is managed:false with exit 0', () => {
  const tmp = tmpDir('eon-cli-fields-off-');
  try {
    const storage = path.join(tmp, 'storage');
    const off = cliRepo(tmp, 'off', undefined);
    const r = cli(storage, 'allocate-field', '--table', '50100', '--app', path.join(off.work, 'App'));
    assert.strictEqual(r.code, 0);
    assert.deepStrictEqual(Object.keys(r.json).sort(), ['managed', 'reason', 'reserved']);
    assert.deepStrictEqual([r.json.managed, r.json.reserved], [false, false]);
    assert.match(String(r.json.reason), /disabled/i);
    const other = cliRepo(tmp, 'other', { ...FIELD_ON, 'alIdSentinel.fieldIds.tables': [18] });
    const o = cli(storage, 'allocate-field', '--table', '50100', '--app', path.join(other.work, 'App'));
    assert.strictEqual(o.code, 0);
    assert.deepStrictEqual([o.json.managed, o.json.reserved], [false, false]);
    assert.ok(!fs.existsSync(storage), 'no registry clone was made');
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('CLI allocate-field: bad table selection is an error that forbids inventing IDs', () => {
  const tmp = tmpDir('eon-cli-fields-bad-');
  try {
    const { work } = cliRepo(tmp, 'bad', FIELD_ON, { 'App/src/Two.al': FIELD_TABLE.replace('50100', '50101').replace('My Table', 'Two') + '\n' + FIELD_TABLE.replace('50100', '50102').replace('My Table', 'Three') });
    const storage = path.join(tmp, 'storage');
    const app = path.join(work, 'App');
    const bad = (...args: string[]) => {
      const r = cli(storage, 'allocate-field', ...args);
      assert.strictEqual(r.code, 1, args.join(' '));
      assert.match(String(r.json.error), /Do NOT invent a field ID\.$/);
      return String(r.json.error);
    };
    assert.match(bad('--file', path.join(app, 'src', 'Two.al')), /--table/); // two tables, no option
    assert.match(bad('--app', app), /--table/); // no file, no option
    assert.match(bad('--file', path.join(app, 'src', 'NotThere.al')), /--table/); // the file does not exist yet
    for (const v of ['abc', '0', '-5', '1.5', '12x']) { assert.match(bad('--table', v, '--app', app), /positive integer/i, v); }
    assert.match(bad('--table-name', 'No Such Table', '--app', app), /cannot resolve table number/i);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

// ---------- VS Code manifest (the UI layer has no automated tests: at least the wiring is checked) ----------

const manifest = () => JSON.parse(fs.readFileSync(path.resolve(__dirname, '../../package.json'), 'utf8'));

test('manifest: the four field-ID settings, scope window, with their defaults', () => {
  const props = manifest().contributes.configuration.properties as Record<string, Record<string, unknown>>;
  const K = FIELD_SETTING_KEYS;
  const expected: [string, string, unknown][] = [
    [K.enabled, 'boolean', false], [K.tables, 'array', []], [K.allTables, 'boolean', false], [K.step, 'integer', 10],
  ];
  for (const [key, type, def] of expected) {
    const p = props[key];
    assert.ok(p, `${key} is declared`);
    assert.strictEqual(p.scope, 'window', key);
    assert.strictEqual(p.type, type, key);
    assert.deepStrictEqual(p.default, def, key);
  }
  assert.deepStrictEqual(props[K.tables].items, { type: 'integer' });
  assert.strictEqual(props[K.step].minimum, 1);
  assert.match(String(props[K.allTables].description), /overrides `?tables`?/i);
});

test('manifest: allocateField command and allocateFieldId tool', () => {
  const c = manifest().contributes;
  const cmd = c.commands.find((x: { command: string }) => x.command === 'alIdSentinel.allocateField');
  assert.ok(cmd, 'command declared');
  assert.strictEqual(cmd.title, 'AL ID Sentinel: Reserve next field ID and insert at cursor');
  const tool = c.languageModelTools.find((x: { name: string }) => x.name === 'alIdSentinel_allocateFieldId');
  assert.ok(tool, 'tool declared');
  assert.strictEqual(tool.toolReferenceName, 'allocateFieldId');
  assert.deepStrictEqual(tool.inputSchema.required, ['targetFilePath']);
  assert.deepStrictEqual(Object.keys(tool.inputSchema.properties).sort(), ['count', 'tableId', 'tableName', 'targetFilePath']);
  assert.match(tool.modelDescription, /NEVER invent/);
});

test('manifest: releaseObjectId tool', () => {
  const tool = manifest().contributes.languageModelTools.find((x: { name: string }) => x.name === 'alIdSentinel_releaseObjectId');
  assert.ok(tool, 'tool declared');
  assert.strictEqual(tool.toolReferenceName, 'releaseObjectId');
  assert.deepStrictEqual(tool.inputSchema.required, ['objectType', 'ids']);
  assert.deepStrictEqual(Object.keys(tool.inputSchema.properties).sort(), ['appPath', 'ids', 'objectType', 'targetFilePath']);
  assert.strictEqual(tool.inputSchema.properties.ids.type, 'array');
  assert.match(tool.modelDescription, /deleted|discarded/);
});

test('manifest: every declared command and tool is registered in the compiled extension', () => {
  const outDir = path.resolve(__dirname, '..'); // out/, not out/test: the tests themselves contain the ids
  const code = fs.readdirSync(outDir).filter(f => f.endsWith('.js')).map(f => fs.readFileSync(path.join(outDir, f), 'utf8')).join('\n');
  const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const c = manifest().contributes;
  for (const { command } of c.commands as { command: string }[]) {
    assert.match(code, new RegExp(`registerCommand\\(\\s*['"]${esc(command)}['"]`), `command ${command} is registered`);
  }
  for (const { name } of c.languageModelTools as { name: string }[]) {
    assert.match(code, new RegExp(`registerTool\\(\\s*['"]${esc(name)}['"]`), `tool ${name} is registered`);
  }
  assert.match(code, /registerCommand\(\s*'alIdSentinel\._commitField'/, 'internal _commitField is registered');
});

test('tablesIn lists the tables and table extensions of a file, in order', () => {
  const text = TABLE + '\ncodeunit 50105 X { }\n' + TABLE_EXT;
  assert.deepStrictEqual(tablesIn(text).map(t => t.ref), [{ id: 50100 }, { name: 'sales header' }]);
  assert.deepStrictEqual(tablesIn('codeunit 50105 X { }'), []);
  assert.ok(tablesIn(text)[1].label.includes('sales header'));
});

const RANGE = [{ from: 50000, to: 50099 }];

test('findOutOfRange: object IDs outside the idRange are reported with the position of the digits', () => {
  const text = 'table 50100 "A"\n{\n}\n  codeunit 50050 B\n{\n}\n';
  const found = findOutOfRange(text, RANGE, false);
  assert.deepStrictEqual(found.map(f => [f.label, f.id]), [['table 50100', 50100]]);
  assert.strictEqual(text.substr(found[0].offset, found[0].length), '50100');
});

test('findOutOfRange: the upper and lower bounds are inside; several ranges are all honoured', () => {
  assert.deepStrictEqual(findOutOfRange('codeunit 50000 A\ncodeunit 50099 B\ncodeunit 49999 C\ncodeunit 50100 D\n', RANGE, false).map(f => f.id), [49999, 50100]);
  const two = [{ from: 50000, to: 50009 }, { from: 60000, to: 60009 }];
  assert.deepStrictEqual(findOutOfRange('codeunit 50005 A\ncodeunit 60005 B\ncodeunit 55000 C\n', two, false).map(f => f.id), [55000]);
});

test('findOutOfRange: commented-out declarations are ignored', () => {
  assert.deepStrictEqual(findOutOfRange('// table 1 "A"\n/* codeunit 2 B */\ncodeunit 3 C\n', RANGE, false).map(f => f.id), [3]);
});

test('findOutOfRange: only table extension fields are checked, and only when asked', () => {
  const text = TABLE + '\n' + TABLE_EXT.replace('50000', '70010') + '\ntable 50103 "T2" { fields { field(1; X; Integer) { } } }\n';
  assert.deepStrictEqual(findOutOfRange(text, [{ from: 50000, to: 59999 }], true).map(f => f.label), ['field 70010 of tableextension 50101']);
  assert.deepStrictEqual(findOutOfRange(text, [{ from: 50000, to: 59999 }], false), []);
  const f = findOutOfRange(text, [{ from: 50000, to: 59999 }], true)[0];
  assert.strictEqual(text.substr(f.offset, f.length), '70010');
});

test('findOutOfRange: nothing to report without ranges or with every ID inside', () => {
  assert.deepStrictEqual(findOutOfRange('codeunit 1 A', [], true), []);
  assert.deepStrictEqual(findOutOfRange(TABLE_EXT, [{ from: 50000, to: 50199 }], true), []);
});

run('fields');
