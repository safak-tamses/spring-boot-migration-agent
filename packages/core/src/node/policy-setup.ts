import { existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import * as path from 'node:path';
import { MANAGED_POLICY, PATHS, POLICY_IGNORE, RUNTIME_GITIGNORE } from '../engine/paths.js';
import { SbuError } from '../errors.js';
import { isPlaceholder, parsePolicy } from '../policy/load.js';
import { renderEmbeddedPolicy } from '../policy/embedded.js';
import { mavenExecutable } from '../steps/maven.js';
import { parseJavaRelease } from '../steps/env.js';

/** Lowest JDK the embedded policy accepts: Boot 3.x/4.x need Java 17, and JDK 17 also builds Java 8/11 projects. */
export const MIN_JDK = 17;

export function managedPolicyPath(root: string): string { return path.join(root, MANAGED_POLICY); }

/** Maven and JDK paths of the generated policy (undefined while missing or still a placeholder). */
export function managedPolicyPaths(root: string): { mavenHome?: string; javaHome?: string } | undefined {
  const file = managedPolicyPath(root);
  if (!existsSync(file)) return undefined;
  try {
    const p = parsePolicy(readFileSync(file, 'utf8'), file).policy;
    const keep = (v: string | undefined) => (v && !isPlaceholder(v) ? v : undefined);
    return { mavenHome: keep(p.tools.maven?.home), javaHome: keep(p.java.home) };
  } catch { return {}; }
}

/** Problem with a Maven path (installation directory or mvn executable), or undefined when it works. */
export function checkMavenHome(home: string): string | undefined {
  const p = home.trim();
  if (!p) return 'enter the Maven installation directory';
  if (!existsSync(p)) return `${p} does not exist`;
  const exe = mavenExecutable(p);
  if (!existsSync(exe)) return `no Maven executable at ${exe} (choose the directory that contains bin/mvn)`;
  return undefined;
}

/** Java major version of a JDK directory: its `release` file, else `java -version`. */
export function jdkMajor(home: string): number | undefined {
  const release = path.join(home, 'release');
  if (existsSync(release)) {
    const v = /^JAVA_VERSION="([^"]+)"/m.exec(readFileSync(release, 'utf8'))?.[1];
    if (v) return parseJavaRelease(v);
  }
  const java = path.join(home, 'bin', process.platform === 'win32' ? 'java.exe' : 'java');
  if (!existsSync(java)) return undefined;
  try {
    const out = execFileSync(java, ['-version'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 15000, windowsHide: true });
    return parseJavaRelease(/version "([^"]+)"/.exec(out)?.[1]);
  } catch (e) {
    const err = (e as { stderr?: string }).stderr ?? '';
    return parseJavaRelease(/version "([^"]+)"/.exec(err)?.[1]);
  }
}

/** Problem with a JDK path, or undefined when it is a JDK 17+ installation. */
export function checkJavaHome(home: string): string | undefined {
  const p = home.trim();
  if (!p) return 'enter the JDK installation directory';
  if (!existsSync(p) || !statSync(p).isDirectory()) return `${p} is not a directory`;
  if (!existsSync(path.join(p, 'bin', process.platform === 'win32' ? 'java.exe' : 'java'))) return `no bin/java under ${p} (choose the JDK home directory)`;
  const major = jdkMajor(p);
  if (major === undefined) return `cannot read the Java version of ${p}`;
  if (major < MIN_JDK) return `${p} is JDK ${major}; JDK ${MIN_JDK} or newer is required`;
  return undefined;
}

/** Make sure .spring-upgrade/.gitignore exists and ignores the generated policy. */
export function ensurePolicyIgnored(root: string): void {
  const file = path.join(root, PATHS.gitignore);
  mkdirSync(path.dirname(file), { recursive: true });
  if (!existsSync(file)) { writeFileSync(file, RUNTIME_GITIGNORE); return; }
  const text = readFileSync(file, 'utf8');
  if (!text.split(/\r?\n/).includes(POLICY_IGNORE)) writeFileSync(file, `${text.replace(/\s*$/, '\n')}${POLICY_IGNORE}\n`);
}

/**
 * Write the embedded policy with the given Maven and JDK paths to .spring-upgrade/policy/policy.yaml and git-ignore
 * it (the file holds machine paths and is never committed). Paths are validated first.
 */
export function writeManagedPolicy(root: string, paths: { mavenHome: string; javaHome: string }): string {
  const problems = [checkMavenHome(paths.mavenHome), checkJavaHome(paths.javaHome)].filter(Boolean) as string[];
  if (problems.length) throw new SbuError('INPUT_INVALID', problems.join('; '));
  const file = managedPolicyPath(root);
  mkdirSync(path.dirname(file), { recursive: true });
  const text = renderEmbeddedPolicy({ mavenHome: path.resolve(paths.mavenHome.trim()), javaHome: path.resolve(paths.javaHome.trim()) });
  parsePolicy(text, file);
  ensurePolicyIgnored(root);
  writeFileSync(file, text);
  return file;
}

/** Maven installation from MAVEN_HOME/M2_HOME, else the directory of `mvn` on PATH (symlinks resolved). */
export function detectMavenHome(env: Record<string, string | undefined> = process.env): string | undefined {
  for (const v of [env.MAVEN_HOME, env.M2_HOME]) if (v && !checkMavenHome(v)) return v;
  const names = process.platform === 'win32' ? ['mvn.cmd'] : ['mvn'];
  for (const dir of (env.PATH ?? env.Path ?? '').split(path.delimiter).filter(Boolean)) {
    for (const n of names) {
      const exe = path.join(dir, n);
      if (!existsSync(exe)) continue;
      try {
        const home = path.dirname(path.dirname(realpathSync(exe)));
        if (!checkMavenHome(home)) return home;
      } catch { /* next */ }
    }
  }
  return undefined;
}

/** JDK 17+ from JAVA_HOME, else undefined (the developer names it). */
export function detectJavaHome(env: Record<string, string | undefined> = process.env): string | undefined {
  const v = env.JAVA_HOME;
  return v && !checkJavaHome(v) ? v : undefined;
}
