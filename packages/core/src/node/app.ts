import { spawn } from 'node:child_process';
import * as path from 'node:path';
import { mergeEnv, winQuote } from '../exec.js';

export interface AppStartOptions { root: string; module?: string; profile?: string; javaHome?: string; mavenCmd: string; mavenArgs: string[]; healthUrl: string; timeoutSeconds: number; jvmArgs: string[]; signal?: AbortSignal }
export interface AppStartResult { healthy: boolean; status?: string; startupMs: number; log: string; error?: string }
export interface AppRunner { start(opts: AppStartOptions): Promise<AppStartResult> }

/** Starts the application with spring-boot:run, waits for health UP, captures the log and stops it. */
export class NodeAppRunner implements AppRunner {
  async start(o: AppStartOptions): Promise<AppStartResult> {
    const started = Date.now();
    const args = ['-B', '-ntp', ...o.mavenArgs, 'spring-boot:run', ...(o.module ? ['-f', path.join(o.module, 'pom.xml')] : []), ...(o.profile ? [`-Dspring-boot.run.profiles=${o.profile}`] : []), ...(o.jvmArgs.length ? [`-Dspring-boot.run.jvmArguments=${o.jvmArgs.join(' ')}`] : [])];
    const env = mergeEnv(process.env, o.javaHome ? { JAVA_HOME: o.javaHome, PATH: `${path.join(o.javaHome, 'bin')}${path.delimiter}${process.env.PATH ?? process.env.Path ?? ''}` } : undefined);
    const win = process.platform === 'win32';
    const child = win && /\.(cmd|bat)$/i.test(o.mavenCmd)
      ? spawn([o.mavenCmd, ...args].map(winQuote).join(' '), { cwd: o.root, env, shell: true, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
      : spawn(o.mavenCmd, args, { cwd: o.root, env, detached: !win, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let log = '';
    child.stdout.on('data', (d: Buffer) => { if (log.length < 5e6) log += d.toString(); });
    child.stderr.on('data', (d: Buffer) => { if (log.length < 5e6) log += d.toString(); });
    let exited = false;
    child.on('exit', () => { exited = true; });
    const stop = async () => {
      // Windows: the app JVM is a grandchild of cmd.exe/mvn.cmd, so kill the whole tree.
      try { if (child.pid && !win) process.kill(-child.pid, 'SIGTERM'); else if (child.pid) spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }); } catch { /* gone */ }
      for (let i = 0; i < 40 && !exited; i++) await new Promise((r) => setTimeout(r, 250));
      if (!exited && !win) try { if (child.pid) process.kill(-child.pid, 'SIGKILL'); } catch { /* gone */ }
    };
    const deadline = started + o.timeoutSeconds * 1000;
    let status: string | undefined;
    try {
      while (Date.now() < deadline && !exited && !o.signal?.aborted) {
        await new Promise((r) => setTimeout(r, 2000));
        try {
          const res = await fetch(o.healthUrl, { signal: AbortSignal.timeout(3000) });
          const text = await res.text();
          try { status = (JSON.parse(text) as { status?: string }).status; } catch { status = res.ok ? 'UP' : `HTTP ${res.status}`; }
          if (status === 'UP') return { healthy: true, status, startupMs: Date.now() - started, log };
        } catch { /* not up yet */ }
      }
      return { healthy: false, status, startupMs: Date.now() - started, log, error: exited ? 'application exited before becoming healthy' : o.signal?.aborted ? 'cancelled' : 'health check timed out' };
    } finally {
      await stop();
    }
  }
}

/** Normalise WARN/ERROR log lines into stable signatures. */
export function logSignatures(log: string): { level: string; signature: string; count: number }[] {
  const map = new Map<string, { level: string; signature: string; count: number }>();
  for (const line of log.split(/\r?\n/)) {
    const m = /\b(WARN|ERROR)\b\s+(.*)$/.exec(line);
    if (!m || /^\[(WARN|ERROR)/.test(line.trim()) && /maven|BUILD/.test(line)) continue;
    const sig = m[2]!.replace(/^\d+\s+---\s+/, '').replace(/\[[^\]]*\]/g, '').replace(/\b[0-9a-f]{8,}\b/gi, 'H').replace(/\d+/g, 'N').replace(/\s+/g, ' ').trim().slice(0, 200);
    const k = `${m[1]}|${sig}`;
    const cur = map.get(k) ?? { level: m[1]!, signature: sig, count: 0 };
    cur.count++;
    map.set(k, cur);
  }
  return [...map.values()].sort((a, b) => a.level.localeCompare(b.level) || a.signature.localeCompare(b.signature));
}
