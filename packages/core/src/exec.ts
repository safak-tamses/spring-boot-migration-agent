import { spawn } from 'node:child_process';
import { CancelledError, SbuError } from './errors.js';
import { redact } from './util/redact.js';

export interface RunOptions { cwd: string; env?: Record<string, string | undefined>; timeoutMs?: number; signal?: AbortSignal; input?: string }
export interface RunResult {
  command: string; args: string[]; cwd: string; code: number | null; stdout: string; stderr: string;
  timedOut: boolean; durationMs: number; error?: string;
}
export interface ProcessRunner { run(command: string, args: string[], opts: RunOptions): Promise<RunResult> }

const MAX_OUTPUT = 20 * 1024 * 1024;

export class NodeProcessRunner implements ProcessRunner {
  run(command: string, args: string[], opts: RunOptions): Promise<RunResult> {
    return new Promise((resolve) => {
      const started = Date.now();
      let stdout = '';
      let stderr = '';
      let timedOut = false;
      let settled = false;
      const env = { ...process.env, ...opts.env } as Record<string, string>;
      const child = spawn(command, args, { cwd: opts.cwd, env, stdio: ['pipe', 'pipe', 'pipe'], detached: process.platform !== 'win32' });
      const kill = () => {
        try { if (child.pid && process.platform !== 'win32') process.kill(-child.pid, 'SIGTERM'); else child.kill('SIGTERM'); } catch { /* gone */ }
      };
      const timer = opts.timeoutMs ? setTimeout(() => { timedOut = true; kill(); }, opts.timeoutMs) : undefined;
      const onAbort = () => kill();
      opts.signal?.addEventListener('abort', onAbort, { once: true });
      child.stdout.on('data', (d: Buffer) => { if (stdout.length < MAX_OUTPUT) stdout += d.toString(); });
      child.stderr.on('data', (d: Buffer) => { if (stderr.length < MAX_OUTPUT) stderr += d.toString(); });
      if (opts.input !== undefined) child.stdin.end(opts.input); else child.stdin.end();
      const finish = (code: number | null, error?: string) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        opts.signal?.removeEventListener('abort', onAbort);
        resolve({ command, args, cwd: opts.cwd, code, stdout, stderr, timedOut, durationMs: Date.now() - started, error });
      };
      child.on('error', (e) => finish(null, e.message));
      child.on('close', (code) => finish(code));
    });
  }
}

export interface CommandRecord { command: string; args: string[]; cwd: string; code: number | null; timedOut: boolean; durationMs: number; error?: string }

/** Allow-listed command execution. Models never reach this; only executors with compiled args do. */
export class Exec {
  private readonly allowed = new Set(['mvn', 'mvnw', 'git', 'java', 'mvn.cmd', 'mvnw.cmd']);
  readonly records: CommandRecord[] = [];
  constructor(private readonly runner: ProcessRunner, private readonly root: string) {}

  async run(command: string, args: string[], opts: Partial<RunOptions> = {}): Promise<RunResult> {
    const base = command.split(/[\\/]/).pop()!;
    if (!this.allowed.has(base)) throw new SbuError('UNSUPPORTED', `command not allow-listed: ${base}`);
    if (opts.signal?.aborted) throw new CancelledError();
    const res = await this.runner.run(command, args, { cwd: opts.cwd ?? this.root, ...opts });
    this.records.push({ command: base, args: args.map(redact), cwd: res.cwd, code: res.code, timedOut: res.timedOut, durationMs: res.durationMs, error: res.error });
    if (opts.signal?.aborted) throw new CancelledError();
    return res;
  }

  drain(): CommandRecord[] { return this.records.splice(0, this.records.length); }
}
