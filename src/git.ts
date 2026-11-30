// Minimal git runner (pure Node). English messages so errors can be recognised; never blocks on a terminal prompt.
import { spawn } from 'child_process';

const ENV = { ...process.env, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C', LANGUAGE: 'C' };

export class GitError extends Error {
  constructor(readonly args: string[], readonly stderr: string) {
    super(`git ${args.join(' ')} failed: ${stderr || 'unknown error'}`);
  }
}

export function gitBuffer(cwd: string, args: string[], input?: string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const p = spawn('git', args, { cwd, env: ENV, windowsHide: true });
    const out: Buffer[] = [];
    let err = '';
    p.stdout.on('data', (d: Buffer) => out.push(d));
    p.stderr.on('data', (d: Buffer) => { err += d.toString(); });
    p.on('error', e => reject(new Error(`Cannot run git (is it installed and on PATH?): ${e.message}`)));
    p.on('close', code => code === 0 ? resolve(Buffer.concat(out)) : reject(new GitError(args, err.trim())));
    p.stdin.end(input ?? '');
  });
}

export async function git(cwd: string, args: string[], input?: string): Promise<string> {
  return (await gitBuffer(cwd, args, input)).toString('utf8');
}

export const stderrOf = (e: unknown): string => e instanceof GitError ? e.stderr : String((e as Error)?.message ?? e);
