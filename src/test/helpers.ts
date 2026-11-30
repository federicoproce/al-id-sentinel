// Test utilities: throwaway Git remotes and working copies on disk.
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as zlib from 'zlib';

export const ID = ['-c', 'user.name=tester', '-c', 'user.email=t@t'];

export function g(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, stdio: 'pipe' }).toString();
}

export function tmpDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export function write(root: string, rel: string, text: string): void {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), text);
}

export const appJson = (id: string, name: string, from: number, to: number) =>
  JSON.stringify({ id, name, publisher: 'P', idRanges: [{ from, to }] });

/** Bare remote `<tmp>/<name>.git` + working clone `<tmp>/<name>`, with an initial commit of `files` on main. */
export function codeRepo(tmp: string, name: string, files: Record<string, string>): { remote: string; work: string } {
  const remote = path.join(tmp, `${name}.git`);
  const work = path.join(tmp, name);
  g(tmp, 'init', '--bare', '-q', '-b', 'main', remote);
  g(tmp, 'clone', '-q', remote, work);
  for (const [rel, text] of Object.entries(files)) { write(work, rel, text); }
  g(work, 'add', '.');
  g(work, ...ID, 'commit', '-q', '-m', 'init');
  g(work, 'push', '-q', 'origin', 'HEAD:main');
  return { remote, work };
}

/** Commit `files` on a new branch, push it, and go back to main (the files disappear from the working tree). */
export function pushBranch(work: string, branch: string, files: Record<string, string>): void {
  g(work, 'checkout', '-q', '-b', branch);
  for (const [rel, text] of Object.entries(files)) { write(work, rel, text); }
  g(work, 'add', '.');
  g(work, ...ID, 'commit', '-q', '-m', branch);
  g(work, 'push', '-q', 'origin', branch);
  g(work, 'checkout', '-q', 'main');
}

/** Content of the registry file on the remote branch, or undefined if the branch does not exist. */
export function remoteRegistry(remote: string): string | undefined {
  try { return g(remote, 'show', 'users/al-object-ids/al-object-ids:AL-Object-IDs.md'); } catch { return undefined; }
}

/** Content of the field registry file on the remote branch, or undefined if the branch or the file does not exist. */
export function remoteFieldRegistry(remote: string): string | undefined {
  try { return g(remote, 'show', 'users/al-object-ids/al-object-ids:AL-Field-IDs.md'); } catch { return undefined; }
}

export const rowCount =(md: string) => (md.match(/^\| \d+ \|/gm) ?? []).length;

/** A minimal `.app` file: a 40-byte `NAVX` header, then a ZIP with one deflated `SymbolReference.json`.
 *  Like the real packages, the ZIP offsets are relative to the ZIP start (the header is not counted). */
export function makeAppFile(file: string, symbolReference: object): void {
  const name = Buffer.from('SymbolReference.json');
  const raw = Buffer.from(JSON.stringify(symbolReference));
  const data = zlib.deflateRawSync(raw);
  const header = Buffer.alloc(40);
  header.write('NAVX');
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4); // version needed
  local.writeUInt16LE(8, 8); // deflate
  local.writeUInt32LE(zlib.crc32(raw), 14);
  local.writeUInt32LE(data.length, 18);
  local.writeUInt32LE(raw.length, 22);
  local.writeUInt16LE(name.length, 26);
  const localEntry = Buffer.concat([local, name, data]);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(20, 4); // version made by
  central.writeUInt16LE(20, 6); // version needed
  central.writeUInt16LE(8, 10);
  central.writeUInt32LE(zlib.crc32(raw), 16);
  central.writeUInt32LE(data.length, 20);
  central.writeUInt32LE(raw.length, 24);
  central.writeUInt16LE(name.length, 28);
  central.writeUInt32LE(0, 42); // local header offset, from the ZIP start
  const centralEntry = Buffer.concat([central, name]);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(1, 8);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(centralEntry.length, 12);
  end.writeUInt32LE(localEntry.length, 16);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, Buffer.concat([header, localEntry, centralEntry, end]));
}

type Test = { name: string; fn: () => Promise<void> | void };
const tests: Test[] = [];
export function test(name: string, fn: () => Promise<void> | void): void { tests.push({ name, fn }); }

export async function run(title: string): Promise<void> {
  let failed = 0;
  for (const t of tests) {
    try { await t.fn(); console.log(`  ok   ${t.name}`); }
    catch (e) { failed++; console.log(`  FAIL ${t.name}\n       ${(e as Error).stack ?? e}`); }
  }
  console.log(`${title}: ${tests.length - failed}/${tests.length} passed`);
  if (failed) { process.exit(1); }
}
