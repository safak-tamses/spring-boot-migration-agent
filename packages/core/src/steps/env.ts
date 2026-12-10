import { existsSync, readFileSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Exec } from '../exec.js';
import type { LoadedPolicy } from '../policy/types.js';
import { hashOf, sha256 } from '../util/hash.js';
import type { Maven } from './maven.js';

export const parseJavaRelease = (v: string | undefined): number | undefined => {
  if (!v) return undefined;
  const m = /^1\.(\d+)$/.exec(v.trim()) ?? /^(\d+)/.exec(v.trim());
  return m ? Number(m[1]) : undefined;
};

/** F0.1 measurement, reused by the engine for environment drift checks (R11). */
export async function measureEnvironment(exec: Exec, maven: Maven, policy: LoadedPolicy, needed: number[], signal?: AbortSignal) {
  const jdks: Record<string, { home: string; version?: string; ok: boolean }> = {};
  const problems: string[] = [];
  for (const [rel, home] of Object.entries(policy.policy.java.jdkHomes).sort()) {
    const bin = path.join(home, 'bin', process.platform === 'win32' ? 'java.exe' : 'java');
    if (!existsSync(bin)) { jdks[rel] = { home, ok: false }; if (needed.includes(Number(rel))) problems.push(`JDK ${rel} not found at ${home}`); continue; }
    const r = await exec.run(bin, ['-version'], { timeoutMs: 30000, signal });
    const version = /version "([^"]+)"/.exec(r.stderr + r.stdout)?.[1];
    const ok = parseJavaRelease(version) === Number(rel);
    if (!ok) problems.push(`java.jdkHomes.${rel} reports version ${version ?? 'unknown'}`);
    jdks[rel] = { home, version, ok };
  }
  for (const n of needed) if (!jdks[String(n)]) problems.push(`java.jdkHomes.${n} is not configured`);
  const mvn = await maven.run(['-v'], { timeoutMs: 60000, signal });
  const mavenVersion = /Apache Maven (\S+)/.exec(mvn.stdout)?.[1];
  if (!mavenVersion) {
    const out = `${mvn.stdout}\n${mvn.stderr}`.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).slice(-3).join(' | ');
    problems.push(`Maven is not available (${maven.command()} -v: ${mvn.error ?? (out || `exit code ${mvn.code}`)})`);
  }
  const settingsPath = path.join(os.homedir(), '.m2', 'settings.xml');
  const env = { os: `${os.platform()} ${os.arch()}`, maven: mavenVersion, jdks: Object.fromEntries(Object.entries(jdks).map(([k, v]) => [k, { version: v.version, ok: v.ok }])), settingsXml: existsSync(settingsPath) ? sha256(readFileSync(settingsPath)) : 'none', mavenArgs: policy.policy.build?.mavenArgs ?? [] };
  return { env, envHash: hashOf(env), problems, jdkHomes: Object.fromEntries(Object.entries(jdks).map(([k, v]) => [k, v.home])), mavenVersion };
}
