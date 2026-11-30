// N developers (each with their own registry clone) reserve IDs at the same time, starting from a repo with no registry branch.
// Then the same for field IDs of one app and table.
import * as fs from 'fs';
import * as path from 'path';
import { allocateFor, resolveTarget } from '../project';
import { allocateField, rebuildFields } from '../registry';
import { appJson, codeRepo, remoteFieldRegistry, remoteRegistry, rowCount, tmpDir } from './helpers';

const DEVS = 8, PER_DEV = 5;
const tmp = tmpDir('al-id-sentinel-conc-');
const { remote, work } = codeRepo(tmp, 'code', { 'App/app.json': appJson('ffff', 'TestApp', 50100, 50199) });

type Run = { ids: number[]; attempts: number[] };

async function dev(i: number): Promise<Run> {
  const t = await resolveTarget(path.join(work, 'App'), path.join(tmp, `dev${i}`));
  const ids: number[] = [], attempts: number[] = [];
  for (let k = 0; k < PER_DEV; k++) {
    const r = await allocateFor(t, 'table', 1);
    ids.push(...r.ids); attempts.push(r.attempts);
  }
  return { ids, attempts };
}

// Own clone per developer (separate storage), so every race goes through the push compare-and-swap.
async function fieldDev(i: number): Promise<Run> {
  const t = await resolveTarget(path.join(work, 'App'), path.join(tmp, `fdev${i}`));
  const ids: number[] = [], attempts: number[] = [];
  for (let k = 0; k < PER_DEV; k++) {
    const r = await allocateField(t.cfg, { table: 36, app: t.appRel, ranges: [{ from: 50000, to: 59999 }], step: 10, count: 1, localUsed: [] });
    ids.push(...r.ids); attempts.push(r.attempts);
  }
  return { ids, attempts };
}

async function race(label: string, fn: (i: number) => Promise<Run>, rowsOf: () => number): Promise<boolean> {
  const t0 = Date.now();
  const results = await Promise.all(Array.from({ length: DEVS }, (_, i) => fn(i)));
  const ms = Date.now() - t0;
  const all = results.flatMap(r => r.ids);
  const unique = new Set(all);
  const attempts = results.flatMap(r => r.attempts);
  const rows = rowsOf();
  console.log(`${label}: devs=${DEVS} allocations=${all.length} unique=${unique.size} rows=${rows} range=${Math.min(...all)}..${Math.max(...all)}`);
  console.log(`${label}: retried=${attempts.filter(a => a > 1).length} maxAttempts=${Math.max(...attempts)} total=${ms}ms (${Math.round(ms / all.length)} ms/alloc, local remote)`);
  return all.length === DEVS * PER_DEV && unique.size === all.length && rows === all.length;
}

(async () => {
  const objectsOk = await race('objects', dev, () => rowCount(remoteRegistry(remote) ?? ''));
  const objectsMd = remoteRegistry(remote);
  await rebuildFields((await resolveTarget(path.join(work, 'App'), path.join(tmp, 'dev0'))).cfg, [], [36]);
  const fieldsOk = await race('fields', fieldDev, () => rowCount(remoteFieldRegistry(remote) ?? ''))
    && remoteRegistry(remote) === objectsMd;
  const ok = objectsOk && fieldsOk;
  console.log(ok ? 'concurrency: PASS (no duplicate IDs, no lost rows)' : 'concurrency: FAIL');
  fs.rmSync(tmp, { recursive: true, force: true });
  process.exit(ok ? 0 : 1);
})().catch(e => { console.error(e); process.exit(1); });
