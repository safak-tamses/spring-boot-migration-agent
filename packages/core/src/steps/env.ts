import { existsSync, readFileSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Exec } from '../exec.js';
import { isPlaceholder } from '../policy/load.js';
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
  const versions = new Map<string, string | undefined>();
  const versionOf = async (home: string): Promise<string | undefined> => {
    if (!versions.has(home)) {
      const bin = path.join(home, 'bin', process.platform === 'win32' ? 'java.exe' : 'java');
      if (!existsSync(bin)) versions.set(home, undefined);
      else {
        const r = await exec.run(bin, ['-version'], { timeoutMs: 30000, signal });
        versions.set(home, /version "([^"]+)"/.exec(r.stderr + r.stdout)?.[1] ?? '');
      }
    }
    return versions.get(home);
  };
  const explicit = policy.policy.java.jdkHomes ?? {};
  const single = policy.policy.java.home && !isPlaceholder(policy.policy.java.home) ? policy.policy.java.home : undefined;
  if (policy.policy.java.home && !single) problems.push('java.home is not set in the policy (path to a JDK 17+ installation)');
  for (const [rel, home] of Object.entries(explicit).sort()) {
    const version = await versionOf(home);
    if (version === undefined) { jdks[rel] = { home, ok: false }; if (needed.includes(Number(rel))) problems.push(`JDK ${rel} not found at ${home}`); continue; }
    const ok = parseJavaRelease(version) === Number(rel);
    if (!ok) problems.push(`java.jdkHomes.${rel} reports version ${version || 'unknown'}`);
    jdks[rel] = { home, version, ok };
  }
  // The single JDK is recorded once (stable fingerprint); it has to be new enough for every release the plan needs.
  if (single) {
    const version = await versionOf(single);
    jdks.home = { home: single, version, ok: !!version };
    if (version === undefined) problems.push(`JDK not found at ${single} (java.home)`);
  }
  for (const n of needed) {
    if (explicit[String(n)]) continue;
    if (!single) { problems.push(`no JDK configured for Java ${n} (java.home)`); continue; }
    const major = parseJavaRelease(jdks.home?.version);
    if (jdks.home?.version !== undefined && (major === undefined || major < n)) problems.push(`java.home is JDK ${jdks.home.version || 'unknown'}, but this upgrade needs Java ${n} or newer`);
  }
  const mvn = await maven.run(['-v'], { timeoutMs: 60000, signal });
  const mavenVersion = /Apache Maven (\S+)/.exec(mvn.stdout)?.[1];
  if (!mavenVersion) {
    const out = `${mvn.stdout}\n${mvn.stderr}`.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).slice(-3).join(' | ');
    problems.push(`Maven is not available (${maven.command()} -v: ${mvn.error ?? (out || `exit code ${mvn.code}`)})`);
  }
  const settingsPath = path.join(os.homedir(), '.m2', 'settings.xml');
  const mavenHome = policy.policy.tools.maven?.home;
  if (mavenHome && isPlaceholder(mavenHome)) problems.push('tools.maven.home is not set in the policy (path to the Maven installation)');
  const env = { os: `${os.platform()} ${os.arch()}`, maven: mavenVersion, jdks: Object.fromEntries(Object.entries(jdks).map(([k, v]) => [k, { version: v.version, ok: v.ok }])), settingsXml: existsSync(settingsPath) ? sha256(readFileSync(settingsPath)) : 'none', mavenArgs: policy.policy.build?.mavenArgs ?? [] };
  return { env, envHash: hashOf(env), problems, jdkHomes: Object.fromEntries(Object.entries(jdks).map(([k, v]) => [k, v.home])), mavenVersion };
}
