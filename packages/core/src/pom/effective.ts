import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import type { Maven } from '../steps/maven.js';
import { child, childrenNamed, parseXml, path as xpath, textOf } from './xml.js';

export interface EffectiveProject { artifactId: string; boot?: string; java?: string; cloud?: string }

/** Boot/Java/Cloud versions per reactor project from `mvn help:effective-pom` output. */
export function parseEffectivePom(text: string): EffectiveProject[] {
  const root = parseXml(text);
  const projects = root.name === 'projects' ? childrenNamed(root, 'project') : [root];
  return projects.map((p) => {
    const deps = childrenNamed(xpath(p, 'dependencyManagement', 'dependencies'), 'dependency');
    const ver = (g: string, a: string) => deps.find((d) => textOf(d, 'groupId') === g && textOf(d, 'artifactId') === a)?.children.find((c) => c.name === 'version')?.text?.trim();
    const props = child(p, 'properties');
    const prop = (n: string) => props?.children.find((c) => c.name === n)?.text?.trim();
    return { artifactId: textOf(p, 'artifactId') ?? '', boot: ver('org.springframework.boot', 'spring-boot'), java: prop('maven.compiler.release') ?? prop('java.version') ?? prop('maven.compiler.target'), cloud: ver('org.springframework.cloud', 'spring-cloud-commons') };
  });
}

export interface EffectiveBoot { version?: string; versions: string[]; projects: EffectiveProject[]; error?: string; log: string }

/**
 * Read-only resolution of the Boot version through Maven's effective POM (enterprise parents, imported BOMs).
 * The output goes to a temporary directory outside the repository, so nothing in the project is written.
 */
export async function resolveEffectiveBoot(maven: Maven, opts: { jdk?: number; signal?: AbortSignal; timeoutMs?: number } = {}): Promise<EffectiveBoot> {
  const dir = mkdtempSync(path.join(tmpdir(), 'sbu-effective-'));
  const out = path.join(dir, 'effective-pom.xml');
  try {
    const r = await maven.run(['help:effective-pom', `-Doutput=${out}`], { jdk: opts.jdk, signal: opts.signal, timeoutMs: opts.timeoutMs ?? 600000 });
    const log = `${r.stdout}\n${r.stderr}`;
    if (r.code !== 0 || r.timedOut) {
      const err = log.split(/\r?\n/).filter((l) => l.startsWith('[ERROR]')).slice(0, 5).join('\n') || r.error || `exit code ${r.code}`;
      return { versions: [], projects: [], log, error: r.timedOut ? 'help:effective-pom timed out' : `help:effective-pom failed:\n${err}` };
    }
    let projects: EffectiveProject[];
    try { projects = parseEffectivePom(readFileSync(out, 'utf8')); } catch (e) { return { versions: [], projects: [], log, error: `effective POM unreadable: ${(e as Error).message}` }; }
    const versions = [...new Set(projects.map((p) => p.boot).filter(Boolean) as string[])];
    if (!versions.length) return { versions, projects, log, error: 'the effective POM manages no org.springframework.boot:spring-boot version' };
    if (versions.length > 1) return { versions, projects, log, error: `reactor modules resolve different Boot versions: ${versions.join(', ')}` };
    return { version: versions[0], versions, projects, log };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
