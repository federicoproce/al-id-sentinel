// Differential test: the targeted lookups used before releasing an ID (declaredOnRefs, declaredInWorkingTree) must answer EXACTLY
// like the full scans they replaced (scanRefs, scanWorkingTree), whatever the files look like. Releasing an ID that is still
// declared would hand it out again, so a single difference is a failure. Repositories are generated from fixed seeds: reproducible.
import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import { OBJECT_TYPES, allCommits, declaredInWorkingTree, declaredOnRefs, scanRefs, scanWorkingTree } from '../appinfo';
import { ID, appJson, codeRepo, g, test, run, tmpDir } from './helpers';

const tmp = tmpDir('al-id-sentinel-eq-');

/** Small deterministic PRNG (mulberry32): the same seed always builds the same repository. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const TYPES = ['table', 'codeunit', 'page', 'enum', 'report', 'tableextension', 'permissionset'];
const BOM = '﻿';

type Variant = (type: string, id: number, name: string) => Buffer;
const buf = (s: string) => Buffer.from(s, 'utf8');
const body = '\n{\n    procedure P()\n    begin\n    end;\n}\n';

// every way an object declaration (or something that only looks like one) can be written
const VARIANTS: { name: string; make: Variant }[] = [
  { name: 'plain LF', make: (t, i, n) => buf(`${t} ${i} "${n}"${body}`) },
  { name: 'CRLF', make: (t, i, n) => buf(`${t} ${i} "${n}"${body}`.replace(/\n/g, '\r\n')) },
  { name: 'BOM', make: (t, i, n) => buf(`${BOM}${t} ${i} "${n}"${body}`) },
  { name: 'BOM+CRLF', make: (t, i, n) => buf(`${BOM}${t} ${i} "${n}"${body}`.replace(/\n/g, '\r\n')) },
  { name: 'BOM+indent', make: (t, i, n) => buf(`${BOM}   ${t} ${i} "${n}"${body}`) },
  { name: 'tabs', make: (t, i, n) => buf(`\t${t}\t${i}\t"${n}"${body}`) },
  { name: 'upper-case keyword', make: (t, i, n) => buf(`${t.toUpperCase()} ${i} "${n}"${body}`) },
  { name: 'mixed-case keyword', make: (t, i, n) => buf(`${t[0].toUpperCase()}${t.slice(1)} ${i} ${n.replace(/\W/g, '')}${body}`) },
  { name: 'leading zeros in the ID', make: (t, i, n) => buf(`${t} 0${i} "${n}"${body}`) },
  { name: 'declaration after a header comment', make: (t, i, n) => buf(`// header\n/// <summary>${n}</summary>\n${t} ${i} "${n}"${body}`) },
  { name: 'ID only in a // comment, no real object', make: (t, i) => buf(`// was ${t} ${i} "Old"\n${t === 'page' ? 'table' : 'page'} 59999 "Other"${body}`) },
  { name: 'ID in a block comment on a line of its own', make: (t, i) => buf(`/*\n${t} ${i} "Commented out"\n*/\ntable 59998 "Real"${body}`) },
  { name: 'declaration in the middle of a line', make: (t, i) => buf(`namespace X; { ${t} ${i} "Not at line start"${body}`) },
  { name: 'no space after the ID', make: (t, i) => buf(`${t} ${i}"Quoted"${body}`) },
  { name: 'no space after the keyword', make: (t, i) => buf(`${t}${i} "x"${body}`) },
  { name: 'ID at end of file, nothing after', make: (t, i) => buf(`// c\n${t} ${i}`) },
  { name: 'longer ID containing the number', make: (t, i) => buf(`${t} ${i}7 "Longer"${body}`) },
  { name: 'longer ID ending with the number', make: (t, i) => buf(`${t} 7${i} "Longer"${body}`) },
  { name: 'two objects in one file', make: (t, i, n) => buf(`${t} ${i} "${n}"${body}\npage ${i + 1} "Second"${body}`) },
  { name: 'stray NUL byte (git says binary)', make: (t, i, n) => buf(`${t} ${i} "${n}"\n{\n// \u0000 pasted\n}\n`) },
  { name: 'Latin-1 byte (not UTF-8)', make: (t, i) => Buffer.concat([Buffer.from([0x2f, 0x2f, 0x20, 0xe8, 0x0a]), buf(`${t} ${i} "Latin1"${body}`)]) },
  { name: 'lone CR line ends', make: (t, i, n) => buf(`${t} ${i} "${n}"${body}`.replace(/\n/g, '\r')) },
  { name: 'U+2028 inside the file', make: (t, i, n) => buf(`// a ${t} ${i} "${n}"${body}`) },
  { name: 'huge ID', make: (t) => buf(`${t} 99999999999999999999 "Huge"${body}`) },
  { name: 'declaration far into a big file', make: (t, i, n) => buf(`// ${'x'.repeat(20000)}\n${t} ${i} "${n}"${body}`) },
  { name: 'empty file', make: () => Buffer.alloc(0) },
];

// where a file can live and how it can be named (the app folders are A and B; "loose" is outside any app)
const PLACES = [
  'A/src', 'A/src/deep/er/still', 'B/src', 'B', 'A/sub', 'loose', '', 'A/outer', 'A/src/Codeunit',
  'A/.alpackages', 'A/node_modules/x', 'A/.snapshots', 'A/out', 'A/.vscode', 'A/.altestrunner', 'B/.buildcache',
];
const NAMES = (n: number, ext: string) => [
  `f${n}.${ext}`, `codeunit 5${n} Name.${ext}`, `Perché è così ${n}.${ext}`, `a-b_c.${n}.${ext}`, `UPPER${n}.${ext.toUpperCase()}`, `Mixed${n}.Al`,
];

interface Made { rel: string; data: Buffer }

function makeFile(r: () => number, n: number, pool: number[]): Made {
  const v = VARIANTS[Math.floor(r() * VARIANTS.length)];
  const type = TYPES[Math.floor(r() * TYPES.length)];
  const id = pool[Math.floor(r() * pool.length)];
  const place = PLACES[Math.floor(r() * PLACES.length)];
  const ext = r() < 0.9 ? 'al' : ['txt', 'json', 'alx', 'al.bak'][Math.floor(r() * 4)];
  const names = NAMES(n, ext);
  const name = names[Math.floor(r() * names.length)];
  return { rel: place ? `${place}/${name}` : name, data: v.make(type, id, `Obj ${n}`) };
}

function put(root: string, f: Made): void {
  const full = path.join(root, f.rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, f.data);
}

const key = (e: { type: string; id: number }) => `${e.type} ${e.id}`;

/** Build one random repository (branches, an uncommitted tree, a stash) and compare the two ways of answering for every ID in play. */
async function checkSeed(seed: number): Promise<{ declaredRefs: number; declaredTree: number; asked: number }> {
  const r = rng(seed);
  const pool = Array.from({ length: 14 }, (_, i) => 50100 + i);
  const initial: Record<string, string> = {
    'A/app.json': appJson('aaaa', 'App A', 50100, 50199),
    'B/app.json': appJson('bbbb', 'App B', 50100, 50199),
    'A/sub/app.json': appJson('cccc', 'Sub app', 50100, 50199), // an app inside an app
  };
  const { work } = codeRepo(tmp, `eq${seed}`, initial);
  // half of the repositories keep CRLF inside the blobs (autocrlf off), half let git normalise them as it does by default on Windows
  g(work, 'config', 'core.autocrlf', seed % 2 === 0 ? 'false' : 'true');
  const commit = (msg: string) => { g(work, 'add', '-A', '-f'); try { g(work, ...ID, 'commit', '-q', '-m', msg); } catch { /* nothing to commit */ } };

  // main: a batch of files
  let n = 0;
  for (let i = 0; i < 24; i++) { put(work, makeFile(r, n++, pool)); }
  commit('main files');
  g(work, 'push', '-q', 'origin', 'HEAD:main');

  // a few branches, some pushed (remote-tracking refs), some local only; some delete or rewrite files of main
  for (let b = 0; b < 3; b++) {
    g(work, 'checkout', '-q', '-b', `br${b}`, 'main');
    for (let i = 0; i < 8; i++) { put(work, makeFile(r, n++, pool)); }
    const tracked = g(work, 'ls-files', '-z').split('\0').filter(Boolean);
    for (let i = 0; i < 3 && tracked.length; i++) { fs.rmSync(path.join(work, tracked[Math.floor(r() * tracked.length)]), { force: true }); }
    commit(`br${b}`);
    if (b < 2) { g(work, 'push', '-q', 'origin', `br${b}`); }
  }
  g(work, 'checkout', '-q', 'main');

  // stash with untracked files, then an uncommitted working tree: new files, deleted tracked files
  for (let i = 0; i < 4; i++) { put(work, makeFile(r, n++, pool)); }
  g(work, ...ID, 'stash', 'push', '-q', '-u');
  for (let i = 0; i < 6; i++) { put(work, makeFile(r, n++, pool)); }
  const tracked = g(work, 'ls-files', '-z').split('\0').filter(Boolean);
  for (let i = 0; i < 3 && tracked.length; i++) { fs.rmSync(path.join(work, tracked[Math.floor(r() * tracked.length)]), { force: true }); }

  // the reference answers: the full scans
  const refs = await allCommits(work, false);
  const onRefs = new Set((await scanRefs(work, refs, '?')).map(key));
  const inTree = new Set((await scanWorkingTree(work)).map(key));

  // everything that could be asked: all declared, their neighbours, other types, absent IDs, odd values
  const asked = new Map<string, { type: string; id: number }>();
  const ask = (type: string, id: number) => asked.set(`${type} ${id}`, { type, id });
  for (const k of [...onRefs, ...inTree]) {
    const [type, id] = k.split(' ');
    ask(type, +id);
    ask(type, +id + 1);
    ask(type, +id - 1);
    ask(TYPES[(TYPES.indexOf(type) + 1) % TYPES.length], +id);
  }
  for (const t of OBJECT_TYPES) { for (const id of [0, 1, 7, 50099, 50100, 50113, 50114, 59998, 59999, 99999]) { ask(t, id); } }
  const all = [...asked.values()];

  const diff: string[] = [];
  const compare = async (label: string, oracle: Set<string>, ask: (w: { type: string; id: number }[]) => Promise<Set<string>>) => {
    // lists of 1, 3 and 40 IDs use git grep / the targeted read; a list of everything takes the fallback path
    const answers = new Map<string, boolean>();
    for (const size of [1, 3, 40]) {
      for (let i = 0; i < all.length; i += size) {
        if (size === 1 && i % 5 !== 0) { continue; } // one-by-one on every fifth ID keeps the run short
        const chunk = all.slice(i, i + size);
        const got = await ask(chunk);
        for (const w of chunk) { if (got.has(key(w)) !== oracle.has(key(w))) { answers.set(`${size}:${key(w)}`, got.has(key(w))); } }
        for (const k of got) { if (!chunk.some(w => key(w) === k)) { diff.push(`${label}: returned ${k}, which was not asked`); } }
      }
    }
    const got = await ask(all);
    for (const w of all) { if (got.has(key(w)) !== oracle.has(key(w))) { answers.set(`all:${key(w)}`, got.has(key(w))); } }
    for (const [k, v] of answers) { diff.push(`${label}: ${k} -> new says ${v}, full scan says ${!v}`); }
  };
  await compare('refs', onRefs, w => declaredOnRefs(work, refs, w));
  await compare('tree', inTree, w => declaredInWorkingTree(work, w));
  assert.deepStrictEqual(diff, [], `seed ${seed}: the targeted lookup differs from the full scan`);
  return { declaredRefs: onRefs.size, declaredTree: inTree.size, asked: all.length };
}

const SEEDS = Array.from({ length: Number(process.env.EQ_SEEDS) || 30 }, (_, i) => 1000 + i * 7919);
let totals = { declaredRefs: 0, declaredTree: 0, asked: 0 };

for (const seed of SEEDS) {
  test(`random repository, seed ${seed}: targeted lookups == full scans, for every ID asked`, async () => {
    const t = await checkSeed(seed);
    totals = { declaredRefs: totals.declaredRefs + t.declaredRefs, declaredTree: totals.declaredTree + t.declaredTree, asked: totals.asked + t.asked };
  });
}

test('the variants cover what the scanner is supposed to find and to ignore', async () => {
  // sanity of the generator itself: a variant that the full scan never counts, and one that it always counts, both exist
  const { parseObjects } = await import('../appinfo');
  const counted = VARIANTS.filter(v => parseObjects(v.make('codeunit', 50123, 'X').toString('utf8')).some(o => o.id === 50123)).map(v => v.name);
  const ignored = VARIANTS.filter(v => !parseObjects(v.make('codeunit', 50123, 'X').toString('utf8')).some(o => o.id === 50123)).map(v => v.name);
  assert.ok(counted.includes('BOM') && counted.includes('leading zeros in the ID') && counted.includes('upper-case keyword'), `counted: ${counted}`);
  assert.ok(ignored.includes('declaration in the middle of a line') && ignored.includes('no space after the ID'), `ignored: ${ignored}`);
  // the comparison must not be vacuous: over all the repositories there is plenty to find, on refs and in the working trees
  assert.ok(totals.declaredRefs >= SEEDS.length * 5 && totals.declaredTree >= SEEDS.length, `too little declared: ${JSON.stringify(totals)}`);
  console.log(`       (${counted.length} variants counted, ${ignored.length} ignored; ${SEEDS.length} seeds; ` +
    `${totals.declaredRefs} declarations on refs, ${totals.declaredTree} in working trees, ${totals.asked} IDs compared)`);
});

run('equivalence').finally(() => fs.rmSync(tmp, { recursive: true, force: true }));
