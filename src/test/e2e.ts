// End-to-end: builds a throwaway remote + clone + registry, starts the installed VS Code (Extension Development Host, isolated
// user-data and extensions folders) on that clone with this extension loaded, and runs e2e-suite.js inside it.
// Usage: npm run test:e2e   (set CODE_EXE if VS Code is not in the default per-user install folder)
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { appJson, codeRepo, g, tmpDir, write } from './helpers';
import { ensureRegistry } from '../registry';
import { resolveTarget } from '../project';

const candidates = [
  process.env.CODE_EXE,
  path.join(process.env.LOCALAPPDATA ?? '', 'Programs', 'Microsoft VS Code', 'Code.exe'),
  'C:\\Program Files\\Microsoft VS Code\\Code.exe',
];

async function main(): Promise<void> {
  const codeExe = candidates.find(c => c && fs.existsSync(c));
  if (!codeExe) { throw new Error('VS Code not found: set CODE_EXE to the path of Code.exe.'); }
  const tmp = tmpDir('eon-e2e-');
  try {
    const tal = (type: string, id: number, name: string) => `${type} ${id} "${name}"\n{\n}\n`;
    const { remote, work } = codeRepo(tmp, 'code', { 'A/app.json': appJson('aaaa', 'A', 50100, 50199), 'A/t.al': tal('table', 50100, 'Synced') });
    g(work, 'remote', 'set-head', 'origin', 'main');
    const storage = path.join(tmp, 'storage');
    await ensureRegistry((await resolveTarget(path.join(work, 'A'), path.join(storage, 'tester'))).cfg); // seeded from the code: 50100 by "sync"
    const result = path.join(tmp, 'result.txt');
    const envFile = path.join(tmp, 'env.json');
    fs.writeFileSync(envFile, JSON.stringify({ work, remote, storage, result }));
    write(tmp, 'ud/User/settings.json', JSON.stringify({
      'files.enableTrash': false, 'git.discardUntrackedChangesToTrash': false, 'git.autofetch': false, 'git.confirmSync': false,
      'security.workspace.trust.enabled': false, 'telemetry.telemetryLevel': 'off', 'update.mode': 'none', 'workbench.startupEditor': 'none',
    }));
    const repoRoot = path.resolve(__dirname, '..', '..');
    const childEnv: NodeJS.ProcessEnv = { ...process.env, EON_E2E: envFile };
    delete childEnv.ELECTRON_RUN_AS_NODE; // set when started from a VS Code terminal: it would make Code.exe behave as plain Node
    console.log(`Starting ${codeExe} on ${work}`);
    const r = spawnSync(codeExe, [
      work,
      `--user-data-dir=${path.join(tmp, 'ud')}`, `--extensions-dir=${path.join(tmp, 'ext')}`,
      `--extensionDevelopmentPath=${repoRoot}`, `--extensionTestsPath=${path.join(repoRoot, 'out', 'test', 'e2e-suite.js')}`,
      '--disable-workspace-trust', '--disable-telemetry', '--skip-release-notes', '--skip-welcome', '--no-sandbox',
    ], { env: childEnv, stdio: 'inherit', timeout: 10 * 60_000 });
    const report = fs.existsSync(result) ? fs.readFileSync(result, 'utf8') : '(VS Code wrote no report)';
    console.log(report);
    if (r.status !== 0 || /\nFAIL /.test(`\n${report}`) || !/e2e: \d+\/\d+ passed/.test(report)) { process.exitCode = 1; }
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
}

main().catch(e => { console.error(e); process.exit(1); });
