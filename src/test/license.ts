import * as assert from 'assert';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import {
  NO_REGISTRY_MESSAGE, allocateFor, licenseWarningFor, loadLicenseFor, readRegistryTip, resolveTarget,
} from '../project';
import {
  allocate, allocateField, ensureRegistry, loadLicense, merge, readTip, rebuild, rebuildFields, refreshIfStale, release, whoAmI,
} from '../registry';
import {
  DEFAULT_THRESHOLDS, LICENSE_TYPES, License, computeUsage, countLabel, decodeLicenseBytes, licenseNodes, licenseWarning,
  parseLicenseMd, parseLicenseTxt, renderLicenseMd,
} from '../license';
import { ID, appJson, codeRepo, g, remoteRegistry, rowCount, run, test, tmpDir } from './helpers';

// ---------- the .txt the customer license comes in ----------

const RULER = '-'.repeat(89);
const MINIMAL = [
  'Object Assignment',
  '*'.repeat(110),
  '',
  'Object Type                   Quantity       Range From     Range To       Permission',
  RULER,
  'TableData                     141            50010          50150          RIMDX',
  'TableData                     100            50151          50250          RIMDX',
  'TableData                     4              65000          65003          RIMDX',
  'Report                        101            50100          50200          RIMDX',
  'Codeunit                      131            50020          50150          RIMDX',
  'Page                          101            50100          50200          RIMDX',
  'XMLPort                       2              70000          70001          RIMDX',
  'Query                         101            50100          50200          RIMDX',
  '',
].join('\n');

const FULL = [
  '',
  'License and Address Information',
  '*'.repeat(110),
  '',
  'VOICE Account Number     : 1234567',
  'Name                     : CONTOSO LTD.   ',
  'Address                  : 1 Example Street',
  'Product Version          : 28',
  '',
  'Module                                                      Quantity       Included       Purchased',
  RULER,
  'Dyn365 Business Central Tables (10)                         490            10             480',
  'Dyn365 Business Central Codeunits (100)                     1000           0              1000',
  '',
  '      Named Full User: 144',
  'Maximum No. of Companies......: 10000002',
  '',
  'Purchased TableData........: 490',
  'Assigned Page..............: 494',
  '',
  MINIMAL,
  'Module Objects and Permissions',
  '*'.repeat(110),
  '',
].join('\n');

/** A full export with module rows: what counts is Insert (uppercase I) on the object, inside 50000-99999, not already assigned. */
const NBSP = ' ';
const WITH_MODULES = [
  FULL.trimEnd(),
  '',
  'Module                                                       Range From     Range To       Object Type        Permission',
  '-'.repeat(124),
  '18006600 EX023 EMA Extended Management Accounting           18006600       18006695       Codeunit           R-MDX',
  'Essentials Objects (hidden)                                  50000          50000          TableData          RIMD-',
  'Essentials Objects (hidden)                                  50000          50000          TableDescription   RIMDX',
  'Essentials Objects (hidden)                                  50001          50009          TableDescription   RIMDX',
  'Essentials Objects (hidden)                                  53606          53606          TableData          RIMD-',
  'Essentials Objects (hidden)                                  53606          53606          TableDescription   R-MDX',
  'Essentials Objects (hidden)                                  53610          53610          TableDescription   RimD-',
  'Essentials Objects (hidden)                                  50000          50099          Codeunit           RIMDX',
  'Essentials Objects (hidden)                                  50000          50000          Page               RIMDX',
  'Essentials Objects (hidden)                                  50001          50001          Page               RIMDX',
  'Essentials Objects (hidden)                                  50002          50002          Page               RIMDX',
  `Essentials Objects (hidden)${NBSP}${NBSP}${NBSP}50003${NBSP}${NBSP}50003${NBSP}${NBSP}Page${NBSP}${NBSP}RIMDX${NBSP}`,
  'Essentials Objects (hidden)                                  5241           5241           Page               RIMD-',
  'Essentials Objects (hidden)                                  14125500       14125509       Page               RIMDX',
  'Essentials Objects (hidden)                                  99990          100010         Report             RIMDX',
  'Essentials Objects (hidden)                                  50100          50200          Query              RIMDX',
  'Essentials Objects (hidden)                                  50000          99999          FieldNo            -IMD-',
  'MS AL Only Development                                       50000          99999          TableDescription   --MD-',
  '',
  '',
  'Limited Usage Ranges',
  '*'.repeat(110),
  '',
  'Range From     Range To       Limited Table Access',
  '-'.repeat(93),
  '17             17             Excluded',
  'Essentials Objects (hidden)                                  60000          60000          Query              RIMDX',
  '',
].join('\r\n');

/** What the modules of WITH_MODULES add: tables 50000-50009, codeunits 50000-50019 (50020+ is assigned), pages 50000-50003, reports clipped at 99999. */
const INCLUDED = [
  { type: 'table', from: 50000, to: 50009, quantity: 10, included: true },
  { type: 'codeunit', from: 50000, to: 50019, quantity: 20, included: true },
  { type: 'page', from: 50000, to: 50003, quantity: 4, included: true },
  { type: 'report', from: 99990, to: 99999, quantity: 10, included: true },
];

const EXPECTED = [
  { type: 'table', from: 50010, to: 50150, quantity: 141 },
  { type: 'table', from: 50151, to: 50250, quantity: 100 },
  { type: 'table', from: 65000, to: 65003, quantity: 4 },
  { type: 'report', from: 50100, to: 50200, quantity: 101 },
  { type: 'codeunit', from: 50020, to: 50150, quantity: 131 },
  { type: 'page', from: 50100, to: 50200, quantity: 101 },
  { type: 'xmlport', from: 70000, to: 70001, quantity: 2 },
  { type: 'query', from: 50100, to: 50200, quantity: 101 },
];

test('parseLicenseTxt: the minimal file gives the ranges in file order, the customer from the file name', () => {
  const { license, ignored, moduleSection } = parseLicenseTxt(MINIMAL, 'Contoso_20260928 - Copy.txt');
  assert.deepStrictEqual(license.ranges, EXPECTED);
  assert.strictEqual(license.customer, 'Contoso_20260928 - Copy');
  assert.strictEqual(ignored, 0);
  assert.strictEqual(moduleSection, false, 'the minimal file has no module section: the load says so');
});

test('parseLicenseTxt: a full export keeps the Name line and ignores the header, module list and custom area', () => {
  const { license, ignored, moduleSection } = parseLicenseTxt(FULL, 'whatever.txt');
  assert.strictEqual(license.customer, 'CONTOSO LTD.');
  assert.deepStrictEqual(license.ranges, EXPECTED, 'an empty module section adds nothing');
  assert.strictEqual(ignored, 0);
  assert.strictEqual(moduleSection, true);
});

test('parseLicenseTxt: module objects with Insert on the object, in 50000-99999, are added as included ranges minus the assigned ones', () => {
  const { license, ignored, moduleSection } = parseLicenseTxt(WITH_MODULES, 'whatever.txt');
  assert.deepStrictEqual(license.ranges, [...EXPECTED, ...INCLUDED],
    'TableData, R-MDX, lowercase rimd, FieldNo, IDs outside 50000-99999, assigned IDs and rows after the section are not added');
  assert.strictEqual(license.customer, 'CONTOSO LTD.');
  assert.strictEqual(ignored, 0);
  assert.strictEqual(moduleSection, true);
});

test('parseLicenseTxt: a module range splits around the assigned ranges inside it', () => {
  const text = ['Codeunit  10  50010  50019  RIMDX', 'Codeunit  5  50030  50034  RIMDX', '', 'Module Objects and Permissions', '*'.repeat(110),
    'Essentials Objects (hidden)  50000  50039  Codeunit  RIMDX', 'Essentials Objects (hidden)  50020  50020  Codeunit  RIMDX'].join('\n');
  assert.deepStrictEqual(parseLicenseTxt(text, 'x.txt').license.ranges.filter(r => r.included).map(r => [r.from, r.to, r.quantity]),
    [[50000, 50009, 10], [50020, 50029, 10], [50035, 50039, 5]]);
});

test('parseLicenseTxt: non-breaking spaces, CRLF, tabs and any letter case read the same', () => {
  const text = ['tabledata  141  50010  50150  RIMDX',
    'XMLPORT\t2\t70000\t70001\tRIMDX', '  Codeunit  131  50020  50150  RIMDX  '].join('\r\n');
  assert.deepStrictEqual(parseLicenseTxt(text, 'x.txt').license.ranges, [
    { type: 'table', from: 50010, to: 50150, quantity: 141 },
    { type: 'xmlport', from: 70000, to: 70001, quantity: 2 },
    { type: 'codeunit', from: 50020, to: 50150, quantity: 131 },
  ]);
});

test('parseLicenseTxt: From > To is ignored and counted; a file with no range throws', () => {
  const { license, ignored } = parseLicenseTxt('Page 10 60 50 RIMDX\nPage 10 50 60 RIMDX\n', 'x.txt');
  assert.deepStrictEqual(license.ranges, [{ type: 'page', from: 50, to: 60, quantity: 10 }]);
  assert.strictEqual(ignored, 1);
  assert.throws(() => parseLicenseTxt('Object Assignment\nnothing here\n', 'x.txt'), /No license range/);
  assert.throws(() => parseLicenseTxt('Page 10 60 50 RIMDX', 'x.txt'), /No license range/);
});

test('decodeLicenseBytes: UTF-8 with BOM, UTF-16 LE with BOM and Windows-1252 decode to the same text', () => {
  const text = 'Località Esempio\nPage 1 5 6 RIMDX';
  assert.strictEqual(decodeLicenseBytes(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(text, 'utf8')])), text);
  assert.strictEqual(decodeLicenseBytes(Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')])), text);
  const w1252 = Buffer.from(text, 'latin1');
  assert.ok(w1252.includes(0xe0) && w1252.includes(0xa0));
  assert.strictEqual(decodeLicenseBytes(w1252), text);
});

// ---------- AL-License.md ----------

const byType = (a: { type: string; from: number }, b: { type: string; from: number }) =>
  LICENSE_TYPES.indexOf(a.type as never) - LICENSE_TYPES.indexOf(b.type as never) || a.from - b.from;

test('license md: render then parse round-trips, ranges ordered by type then From', () => {
  const license = parseLicenseTxt(MINIMAL, 'x.txt').license;
  const md = renderLicenseMd(license, 'federico', '2026-11-05', 'x.txt');
  assert.ok(md.startsWith('# AL License'));
  assert.deepStrictEqual(parseLicenseMd(md), {
    customer: 'x', ranges: [...EXPECTED].sort(byType), loadedBy: 'federico', date: '2026-11-05', source: 'x.txt',
  });
});

test('license md: the included ranges round-trip; a file written before the Origin column reads as assigned', () => {
  const license = parseLicenseTxt(WITH_MODULES, 'x.txt').license;
  const md = renderLicenseMd(license, 'federico', '2026-11-12', 'x.txt');
  assert.ok(md.includes('| From | To | Quantity | Origin |') && md.includes('| 50000 | 50009 | 10 | Module |') && md.includes('| 50010 | 50150 | 141 | Assignment |'));
  assert.deepStrictEqual(parseLicenseMd(md)!.ranges, [...license.ranges].sort(byType));
  const old = '# AL License\n\n## page\n\n| From | To | Quantity |\n|---:|---:|---:|\n| 10 | 20 | 11 |\n';
  assert.deepStrictEqual(parseLicenseMd(old)!.ranges, [{ type: 'page', from: 10, to: 20, quantity: 11 }]);
});

test('license md: sections of other types and a customer containing " · " do not break parsing', () => {
  const l: License = { customer: 'A · B', ranges: [{ type: 'page', from: 10, to: 20, quantity: 11 }] };
  const md = renderLicenseMd(l, 'me', '2026-11-05', 'f.txt') + '\n## tableextension\n\n| From | To | Quantity |\n|---:|---:|---:|\n| 1 | 5 | 5 |\n';
  const back = parseLicenseMd(md)!;
  assert.strictEqual(back.customer, 'A · B');
  assert.deepStrictEqual(back.ranges, l.ranges);
});

test('license md: an empty or corrupt file is undefined', () => {
  assert.strictEqual(parseLicenseMd('# AL License\n'), undefined);
  assert.strictEqual(parseLicenseMd('garbage'), undefined);
  assert.strictEqual(parseLicenseMd(''), undefined);
});

// ---------- counting ----------

const TABLES = parseLicenseTxt(MINIMAL, 'x.txt').license; // table ranges 50010-50150, 50151-50250, 65000-65003
const rowsOf = (type: string, ...ids: number[]) => ids.map(id => ({ type, id }));
const oneRange = (type: 'page' | 'xmlport', from: number, to: number): License =>
  ({ customer: 'C', ranges: [{ type, from, to, quantity: to - from + 1 }] });

test('computeUsage: counts per range and per type', () => {
  const u = computeUsage(TABLES, rowsOf('table', 50010, 50011, 50012, 50151), DEFAULT_THRESHOLDS);
  const table = u.types.find(t => t.type === 'table')!;
  assert.deepStrictEqual([table.total, table.used, table.free], [245, 4, 241]);
  assert.deepStrictEqual(table.ranges[0], { from: 50010, to: 50150, total: 141, used: 3, free: 138, full: false });
  assert.deepStrictEqual([table.ranges[1].used, table.ranges[1].free], [1, 99]);
  assert.deepStrictEqual(u.types.map(t => t.type), ['table', 'codeunit', 'page', 'report', 'query', 'xmlport']);
  assert.strictEqual(u.customer, 'x');
});

test('computeUsage: an ID is counted once, with duplicate rows or overlapping ranges', () => {
  const l: License = { customer: 'C', ranges: [{ type: 'page', from: 50015, to: 50030, quantity: 16 }, { type: 'page', from: 50010, to: 50020, quantity: 11 }] };
  const page = computeUsage(l, rowsOf('page', 50016, 50016), DEFAULT_THRESHOLDS).types[0];
  assert.deepStrictEqual(page.ranges.map(r => [r.from, r.used]), [[50010, 1], [50015, 0]], 'ascending From, counted in the first range');
  assert.strictEqual(page.used, 1);
});

test('computeUsage: unmapped types change nothing; a mapped ID in no range is only "outside"', () => {
  const u = computeUsage(TABLES, [...rowsOf('tableextension', 50010), ...rowsOf('table', 50300, 50010), ...rowsOf('page', 50100)], DEFAULT_THRESHOLDS);
  assert.strictEqual(u.types.find(t => t.type === 'table')!.used, 1, 'only 50010 counts');
  assert.deepStrictEqual(u.outside, [{ type: 'table', id: 50300 }], 'page 50100 is inside the page range, tableextension is not licensed here');
  assert.strictEqual(u.types.find(t => t.type === 'page')!.used, 1);
});

test('computeUsage: an ID of a licensed type outside every range is listed as outside, ordered', () => {
  const l: License = { customer: 'C', ranges: [{ type: 'table', from: 1, to: 5, quantity: 5 }, { type: 'page', from: 1, to: 5, quantity: 5 }] };
  const u = computeUsage(l, [...rowsOf('page', 9, 3), ...rowsOf('table', 70, 2, 60)], DEFAULT_THRESHOLDS);
  assert.deepStrictEqual(u.outside, [{ type: 'table', id: 60 }, { type: 'table', id: 70 }, { type: 'page', id: 9 }]);
  assert.strictEqual(u.types.find(t => t.type === 'table')!.used, 1);
});

test('computeUsage: severity is red at 10 free or fewer, yellow at 20% or less, otherwise ok', () => {
  const sev = (usedCount: number) => computeUsage(oneRange('page', 1, 100), rowsOf('page', ...Array.from({ length: usedCount }, (_, i) => i + 1)), DEFAULT_THRESHOLDS).types[0].severity;
  assert.deepStrictEqual([sev(90), sev(89), sev(80), sev(79)], ['critical', 'warning', 'warning', 'ok']);
  const custom = computeUsage(oneRange('page', 1, 100), rowsOf('page', ...Array.from({ length: 95 }, (_, i) => i + 1)), { criticalFree: 3, warningPercent: 50 });
  assert.strictEqual(custom.types[0].severity, 'warning', 'thresholds come from the arguments');
  assert.strictEqual(computeUsage(oneRange('xmlport', 70000, 70001), [], DEFAULT_THRESHOLDS).types[0].severity, 'critical', 'a type of 2 IDs is red even unused');
});

test('computeUsage: a range is full only at 0 free, whatever its size', () => {
  const l = oneRange('page', 75550, 75550);
  assert.strictEqual(computeUsage(l, [], DEFAULT_THRESHOLDS).types[0].ranges[0].full, false);
  const full = computeUsage(l, rowsOf('page', 75550), DEFAULT_THRESHOLDS).types[0].ranges[0];
  assert.deepStrictEqual([full.used, full.free, full.full], [1, 0, true]);
});

test('countLabel: used / total and the free count, singular and plural', () => {
  assert.strictEqual(countLabel(138, 141), '138 / 141 · 3 free');
  assert.strictEqual(countLabel(140, 141), '140 / 141 · 1 free');
  assert.strictEqual(countLabel(141, 141), '141 / 141 · 0 free');
});

test('licenseWarning: outside the ranges, singular and plural; silent when covered, unmapped or empty', () => {
  assert.strictEqual(licenseWarning(TABLES, 'table', [50300]),
    "table 50300 is outside the customer license ranges (x). The ID was assigned anyway: load the updated license.");
  assert.strictEqual(licenseWarning(TABLES, 'table', [50010, 50300, 60000]),
    'table 50300, table 60000 are outside the customer license ranges (x). The IDs were assigned anyway: load the updated license.');
  assert.strictEqual(licenseWarning(TABLES, 'table', [50010, 65003]), undefined);
  assert.strictEqual(licenseWarning(TABLES, 'tableextension', [1]), undefined);
  assert.strictEqual(licenseWarning({ customer: 'C', ranges: [] }, 'table', [1]), undefined);
});

test('licenseNodes: labels, descriptions, nesting, full ranges and the "Outside license" node', () => {
  const nodes = licenseNodes(computeUsage(TABLES, rowsOf('table', 50010, 50011, 50300), DEFAULT_THRESHOLDS));
  assert.deepStrictEqual(nodes.map(n => n.kind), ['type', 'type', 'type', 'type', 'type', 'type', 'outside']);
  const table = nodes[0];
  assert.deepStrictEqual([table.label, table.description, table.severity], ['Table', '2 / 245 · 243 free', 'ok']);
  assert.deepStrictEqual(table.children[0], { kind: 'range', label: '50010–50150', description: '2 / 141 · 139 free', severity: 'ok', children: [] });
  const outside = nodes[6];
  assert.deepStrictEqual([outside.label, outside.description, outside.severity], ['Outside license', '1 ID', 'critical']);
  assert.deepStrictEqual(outside.children, [{
    kind: 'outsideType', label: 'Table', description: '1 ID', severity: 'critical',
    children: [{ kind: 'outsideItem', label: '50300', description: '', severity: 'critical', children: [] }],
  }]);
  assert.ok(!licenseNodes(computeUsage(TABLES, [], DEFAULT_THRESHOLDS)).some(n => n.kind === 'outside'), 'no node when nothing is outside');
  const small = licenseNodes(computeUsage(oneRange('page', 75550, 75550), rowsOf('page', 75550), DEFAULT_THRESHOLDS))[0].children[0];
  assert.deepStrictEqual([small.label, small.severity], ['75550', 'critical'], 'a single-ID range is just its number; full = red');
});

test('licenseNodes: "Outside license" is grouped by type, in display order, IDs ascending', () => {
  const l: License = { customer: 'C', ranges: [{ type: 'table', from: 1, to: 5, quantity: 5 }, { type: 'page', from: 1, to: 5, quantity: 5 }] };
  const outside = licenseNodes(computeUsage(l, [...rowsOf('page', 9), ...rowsOf('table', 70, 60), ...rowsOf('query', 3)], DEFAULT_THRESHOLDS)).at(-1)!;
  assert.deepStrictEqual([outside.kind, outside.description], ['outside', '4 ID']);
  assert.deepStrictEqual(outside.children.map(c => [c.kind, c.label, c.description, c.children.map(i => i.label)]),
    [['outsideType', 'Table', '2 ID', ['60', '70']], ['outsideType', 'Page', '1 ID', ['9']], ['outsideType', 'Query', '1 ID', ['3']]]);
});

test('computeUsage: a temporary table takes no license ID, in a range or outside every range', () => {
  const temporary = new Set([50011, 50300]);
  const u = computeUsage(TABLES, [...rowsOf('table', 50010, 50011, 50300, 50301), ...rowsOf('page', 50300)], DEFAULT_THRESHOLDS, temporary);
  assert.strictEqual(u.types.find(t => t.type === 'table')!.used, 1, 'only 50010 counts');
  assert.deepStrictEqual(u.outside, [{ type: 'table', id: 50301 }, { type: 'page', id: 50300 }], 'a page with the same number is not a temporary table');
  assert.strictEqual(computeUsage(TABLES, rowsOf('table', 50011), DEFAULT_THRESHOLDS).types[0].used, 1, 'without the set it counts');
});

test('included ranges: they count, are marked in the tree and silence the warning', () => {
  const license = parseLicenseTxt(WITH_MODULES, 'x.txt').license;
  const u = computeUsage(license, rowsOf('table', 50000, 50005, 50010), DEFAULT_THRESHOLDS);
  assert.deepStrictEqual(u.outside, [], 'tables 50000-50009 are licensed by the module');
  const table = u.types.find(t => t.type === 'table')!;
  assert.deepStrictEqual([table.total, table.used], [255, 3]);
  assert.deepStrictEqual(table.ranges[0], { from: 50000, to: 50009, total: 10, used: 2, free: 8, full: false, included: true });
  const node = licenseNodes(u)[0].children[0];
  assert.deepStrictEqual([node.label, node.description], ['50000–50009', '2 / 10 · 8 free · included in modules']);
  assert.strictEqual(licenseNodes(u)[0].children[1].description, '1 / 141 · 140 free', 'an assigned range has no mark');
  assert.strictEqual(licenseWarning(license, 'table', [50000, 50009]), undefined);
  assert.match(licenseWarning(license, 'table', [50251])!, /^table 50251 is outside/);
});

// ---------- AL-License.md on the registry branch ----------

/** A code repo whose object registry exists (created by a first object reservation). */
async function registryRepo(tmp: string, name: string) {
  const { remote, work } = codeRepo(tmp, name, { 'App/app.json': appJson('aaaa', 'App', 50100, 50199) });
  const t = await resolveTarget(path.join(work, 'App'), path.join(tmp, `${name}-storage`));
  await allocateFor(t, 'table', 1);
  return { remote, work, t, cfg: t.cfg };
}
const blobOf = (remote: string, file: string) => g(remote, 'rev-parse', `users/al-object-ids/al-object-ids:${file}`).trim();
const remoteFile = (remote: string, file: string) => { try { return g(remote, 'show', `users/al-object-ids/al-object-ids:${file}`); } catch { return undefined; } };
const licenseMd = (text = MINIMAL) => renderLicenseMd(parseLicenseTxt(text, 'x.txt').license, 'tester', '2026-11-05', 'x.txt');
const commits = (remote: string) => parseInt(g(remote, 'rev-list', '--count', 'users/al-object-ids/al-object-ids'), 10);
const FIELD_REQ = { table: 36, app: 'A', ranges: [{ from: 50000, to: 50099 }], step: 10, count: 1, localUsed: [] };

test('registry: AL-License.md survives every other operation byte for byte', async () => {
  const tmp = tmpDir('eon-lic-carry-');
  try {
    const { remote, t, cfg } = await registryRepo(tmp, 'code');
    await loadLicense(cfg, licenseMd());
    const blob = blobOf(remote, 'AL-License.md');
    const same = (what: string) => assert.strictEqual(blobOf(remote, 'AL-License.md'), blob, what);
    await allocateFor(t, 'page', 1); same('reservation');
    await merge(cfg, [{ type: 'codeunit', id: 50150, app: 'App' }]); same('merge');
    const q = await allocateFor(t, 'query', 1);
    await release(cfg, [{ type: 'query', id: q.ids[0], app: 'App' }]); same('release');
    await rebuild(cfg, [{ type: 'codeunit', id: 50150, app: 'App' }]); same('rebuild');
    await rebuildFields(cfg, [], [36]); same('field rebuild');
    await allocateField(cfg, FIELD_REQ); same('field reservation');
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('registry: a file this version does not know survives a reservation', async () => {
  const tmp = tmpDir('eon-lic-unknown-');
  try {
    const { remote, t } = await registryRepo(tmp, 'code');
    const notes = execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd: remote, input: 'hello\n' }).toString().trim();
    const tree = execFileSync('git', ['mktree'], { cwd: remote, input: g(remote, 'ls-tree', 'users/al-object-ids/al-object-ids') + `100644 blob ${notes}\tNOTES.md\n` }).toString().trim();
    g(remote, 'update-ref', 'refs/heads/users/al-object-ids/al-object-ids', g(remote, ...ID, 'commit-tree', tree, '-p', 'users/al-object-ids/al-object-ids', '-m', 'add notes').trim());
    await allocateFor(t, 'page', 1);
    assert.strictEqual(remoteFile(remote, 'NOTES.md'), 'hello\n');
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('registry: loading a license replaces the previous one completely', async () => {
  const tmp = tmpDir('eon-lic-replace-');
  try {
    const { remote, cfg } = await registryRepo(tmp, 'code');
    const first = licenseMd();
    const second = licenseMd('Page 10 50 59 RIMDX\n');
    const before = commits(remote);
    await loadLicense(cfg, first);
    assert.strictEqual(remoteFile(remote, 'AL-License.md'), first);
    await loadLicense(cfg, second);
    assert.strictEqual(remoteFile(remote, 'AL-License.md'), second);
    assert.strictEqual(commits(remote), before + 2);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('registry: loading a license without a registry branch fails and creates nothing', async () => {
  const tmp = tmpDir('eon-lic-nobranch-');
  try {
    const { remote, work } = codeRepo(tmp, 'bare', { 'App/app.json': appJson('bbbb', 'App', 50100, 50199) });
    const t = await resolveTarget(path.join(work, 'App'), path.join(tmp, 'bare-storage'));
    await assert.rejects(loadLicense(t.cfg, licenseMd()));
    assert.strictEqual(remoteRegistry(remote), undefined, 'the branch was not created');
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('readTip: equals the branch right after our own push, with no fetch in between', async () => {
  const tmp = tmpDir('eon-lic-tip-own-');
  try {
    const { remote, t, cfg } = await registryRepo(tmp, 'code');
    await loadLicense(cfg, licenseMd());
    await allocateFor(t, 'page', 1);
    const tip = (await readTip(cfg))!;
    assert.strictEqual(tip.objects.length, rowCount(remoteRegistry(remote)!));
    assert.strictEqual(tip.license, remoteFile(remote, 'AL-License.md'));
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test("readTip: a colleague's push shows only after a fetch; a repo without the branch is undefined", async () => {
  const tmp = tmpDir('eon-lic-tip-other-');
  try {
    const { remote, cfg } = await registryRepo(tmp, 'code');
    const before = (await readTip(cfg))!.objects.length;
    const colleague = { ...cfg, localPath: `${cfg.localPath}-b` };
    await allocate(colleague, { type: 'page', app: 'App', ranges: [{ from: 50100, to: 50199 }], count: 1, localUsed: [] });
    assert.strictEqual((await readTip(cfg))!.objects.length, before, 'not fetched yet');
    await ensureRegistry(cfg);
    assert.strictEqual((await readTip(cfg))!.objects.length, before + 1);
    assert.strictEqual(rowCount(remoteRegistry(remote)!), before + 1);
    const bare = codeRepo(tmp, 'bare', { 'App/app.json': appJson('bbbb', 'App', 50100, 50199) });
    const tb = await resolveTarget(path.join(bare.work, 'App'), path.join(tmp, 'bare-storage'));
    assert.strictEqual(await readTip(tb.cfg), undefined);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

// ---------- project glue ----------

test('loadLicenseFor then readRegistryTip: the license round-trips with who loaded it and when', async () => {
  const tmp = tmpDir('eon-lic-glue-');
  try {
    const { t, cfg } = await registryRepo(tmp, 'code');
    const { license } = parseLicenseTxt(MINIMAL, 'x.txt');
    await loadLicenseFor(t, license, 'x.txt');
    const tip = (await readRegistryTip(t))!;
    assert.strictEqual(tip.license!.loadedBy, await whoAmI(cfg));
    assert.match(tip.license!.date!, /^\d{4}-\d{2}-\d{2}$/);
    assert.strictEqual(tip.license!.source, 'x.txt');
    assert.strictEqual(tip.license!.ranges.length, license.ranges.length);
    assert.ok(tip.rows.some(r => r.type === 'table'), 'the registered IDs come from the same tip');
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('loading a second license drops the ranges the new file does not have', async () => {
  const tmp = tmpDir('eon-lic-replace2-');
  try {
    const { t } = await registryRepo(tmp, 'code');
    await loadLicenseFor(t, parseLicenseTxt(MINIMAL, 'x.txt').license, 'x.txt');
    assert.ok((await readRegistryTip(t))!.license!.ranges.some(r => r.type === 'query'));
    await loadLicenseFor(t, parseLicenseTxt('Page 10 50 59 RIMDX\n', 'y.txt').license, 'y.txt');
    const license = (await readRegistryTip(t))!.license!;
    assert.deepStrictEqual(license.ranges.map(r => r.type), ['page']);
    assert.strictEqual(license.customer, 'y');
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('loadLicenseFor without a registry rejects with NO_REGISTRY_MESSAGE and creates nothing', async () => {
  const tmp = tmpDir('eon-lic-noreg-');
  try {
    const { remote, work } = codeRepo(tmp, 'bare', { 'App/app.json': appJson('bbbb', 'App', 50100, 50199) });
    const t = await resolveTarget(path.join(work, 'App'), path.join(tmp, 'bare-storage'));
    await assert.rejects(loadLicenseFor(t, parseLicenseTxt(MINIMAL, 'x.txt').license, 'x.txt'), (e: Error) => e.message === NO_REGISTRY_MESSAGE);
    assert.strictEqual(remoteRegistry(remote), undefined);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('licenseWarningFor: silent without a license, with a covered ID or an unmapped type; words the outside ones', async () => {
  const tmp = tmpDir('eon-lic-warn-');
  try {
    const { t } = await registryRepo(tmp, 'code');
    assert.strictEqual(await licenseWarningFor(t, 'table', [50300]), undefined, 'no license stored');
    await loadLicenseFor(t, parseLicenseTxt(MINIMAL, 'x.txt').license, 'x.txt');
    assert.match((await licenseWarningFor(t, 'table', [50300]))!, /^table 50300 is outside the customer license ranges \(x\)/);
    assert.strictEqual(await licenseWarningFor(t, 'table', [50010]), undefined);
    assert.strictEqual(await licenseWarningFor(t, 'tableextension', [1]), undefined);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('a corrupt AL-License.md leaves the rows readable, the warning silent and reservation working', async () => {
  const tmp = tmpDir('eon-lic-corrupt-');
  try {
    const { remote, t, cfg } = await registryRepo(tmp, 'code');
    const blob = execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd: remote, input: 'garbage' }).toString().trim();
    const kept = g(remote, 'ls-tree', 'users/al-object-ids/al-object-ids').split('\n').filter(l => l && !l.endsWith('\tAL-License.md')).join('\n');
    const tree = execFileSync('git', ['mktree'], { cwd: remote, input: `${kept}\n100644 blob ${blob}\tAL-License.md\n` }).toString().trim();
    g(remote, 'update-ref', 'refs/heads/users/al-object-ids/al-object-ids', g(remote, ...ID, 'commit-tree', tree, '-p', 'users/al-object-ids/al-object-ids', '-m', 'corrupt').trim());
    await ensureRegistry(cfg);
    assert.strictEqual(await licenseWarningFor(t, 'table', [50300]), undefined);
    const tip = (await readRegistryTip(t))!;
    assert.strictEqual(tip.license, undefined);
    assert.ok(tip.rows.length > 0);
    assert.strictEqual((await allocateFor(t, 'page', 1)).ids.length, 1);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

// ---------- VS Code manifest ----------

const manifest = () => JSON.parse(fs.readFileSync(path.resolve(__dirname, '../../package.json'), 'utf8'));

test('manifest: the license view container (with its icon) and the view', () => {
  const c = manifest().contributes;
  const container = c.viewsContainers.activitybar.find((x: { id: string }) => x.id === 'alIdSentinel');
  assert.ok(container, 'activity bar container declared');
  assert.strictEqual(container.icon, 'media/sentinel.svg');
  assert.ok(fs.existsSync(path.resolve(__dirname, '../../', container.icon)), 'the icon file exists');
  assert.ok(c.views.alIdSentinel.some((v: { id: string }) => v.id === 'alIdSentinel.license'));
});

test('manifest: license commands, view/title buttons and welcome texts', () => {
  const c = manifest().contributes;
  for (const id of ['alIdSentinel.loadLicense', 'alIdSentinel.refreshLicense']) {
    assert.ok(c.commands.some((x: { command: string }) => x.command === id), `${id} declared`);
    const button = c.menus['view/title'].find((x: { command: string }) => x.command === id);
    assert.ok(button && /view == alIdSentinel\.license/.test(button.when), `${id} is a button of the license view`);
  }
  const welcome = c.viewsWelcome as { view: string; contents: string; when: string }[];
  const noLicense = welcome.find(w => /no-license/.test(w.when));
  assert.ok(noLicense && /command:alIdSentinel\.loadLicense/.test(noLicense.contents), 'no license: a button to load it');
  assert.ok(welcome.some(w => /no-registry/.test(w.when)), 'no registry: a text');
  assert.ok(welcome.every(w => w.view === 'alIdSentinel.license'));
});

test('manifest: the two license settings, scope window, and no setting for the file path', () => {
  const props = manifest().contributes.configuration.properties as Record<string, Record<string, unknown>>;
  const critical = props['alIdSentinel.license.criticalFree'];
  const percent = props['alIdSentinel.license.warningPercent'];
  assert.deepStrictEqual([critical.type, critical.default, critical.minimum, critical.scope], ['integer', 10, 0, 'window']);
  assert.deepStrictEqual([percent.type, percent.default, percent.minimum, percent.maximum, percent.scope], ['integer', 20, 0, 100, 'window']);
  assert.ok(!Object.keys(props).some(k => /license\.file/i.test(k)));
});

// ---------- fixes from the final review ----------

const TABLE_ONLY: License = { customer: 'C', ranges: [{ type: 'table', from: 1, to: 5, quantity: 5 }] };

test('computeUsage: IDs of a licensed type the license has no range for are all "outside"', () => {
  const u = computeUsage(TABLE_ONLY, [...rowsOf('query', 50001, 50000), ...rowsOf('table', 1, 9)], DEFAULT_THRESHOLDS);
  assert.deepStrictEqual(u.types.map(t => t.type), ['table'], 'a type without ranges has no row of its own');
  assert.deepStrictEqual(u.outside, [{ type: 'table', id: 9 }, { type: 'query', id: 50000 }, { type: 'query', id: 50001 }]);
});

test('licenseWarning: a type the license has no range for is warned; only an empty license is silent', () => {
  assert.match(licenseWarning(TABLE_ONLY, 'query', [50000])!, /^query 50000 is outside the customer license ranges \(C\)/);
  assert.strictEqual(licenseWarning(TABLE_ONLY, 'tableextension', [50000]), undefined, 'not a licensed type at all');
  assert.strictEqual(licenseWarning({ customer: 'C', ranges: [] }, 'query', [50000]), undefined);
});

test('license md: a row with To < From is ignored, so a corrupt file gives no negative count and no warning', () => {
  const md = '# AL License\n\n> Customer: C · Loaded by: me · Date (UTC): 2026-11-05 · Source: f.txt\n\n## table\n\n| From | To | Quantity |\n|---:|---:|---:|\n' +
    '| 50020 | 50010 | 1 |\n| 1 | 5 | 5 |\n';
  assert.deepStrictEqual(parseLicenseMd(md)!.ranges, [{ type: 'table', from: 1, to: 5, quantity: 5 }]);
  assert.strictEqual(parseLicenseMd(md.replace('| 1 | 5 | 5 |\n', '')), undefined, 'only bad rows: no license at all');
});

test('refreshIfStale: a colleague\'s push shows after it (age 0), a recent fetch is not repeated', async () => {
  const tmp = tmpDir('eon-lic-stale-');
  try {
    const { cfg } = await registryRepo(tmp, 'code');
    const before = (await readTip(cfg))!.objects.length;
    const colleague = { ...cfg, localPath: `${cfg.localPath}-b` };
    await allocate(colleague, { type: 'page', app: 'App', ranges: [{ from: 50100, to: 50199 }], count: 1, localUsed: [] });
    await refreshIfStale(cfg);
    assert.strictEqual((await readTip(cfg))!.objects.length, before, 'we fetched a moment ago: not again');
    await refreshIfStale(cfg, 0);
    assert.strictEqual((await readTip(cfg))!.objects.length, before + 1);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('refreshIfStale: without a registry branch it creates nothing and does not throw', async () => {
  const tmp = tmpDir('eon-lic-stale-none-');
  try {
    const { remote, work } = codeRepo(tmp, 'bare', { 'App/app.json': appJson('bbbb', 'App', 50100, 50199) });
    const t = await resolveTarget(path.join(work, 'App'), path.join(tmp, 'bare-storage'));
    await refreshIfStale(t.cfg, 0);
    assert.strictEqual(remoteRegistry(remote), undefined);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

run('license');
