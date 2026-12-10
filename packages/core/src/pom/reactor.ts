import { SbuError } from '../errors.js';
import type { NodeFileSystem } from '../util/fs.js';
import { PomFile } from './pom-file.js';

export interface RepoFiles {
  root: string;
  poms: PomFile[];
  /** Module directories relative to repo root ('' for the root module). */
  modules: string[];
  gradle: string[];
  wrapper: boolean;
}

/** Collect the Maven reactor starting at pom.xml, following <modules>. Gradle is detected but unsupported. */
export async function collectRepoFiles(fs: NodeFileSystem): Promise<RepoFiles> {
  const gradle = ['build.gradle', 'build.gradle.kts', 'settings.gradle', 'settings.gradle.kts'].filter((f) => fs.exists(f));
  if (!fs.exists('pom.xml')) {
    if (gradle.length) throw new SbuError('UNSUPPORTED', `Gradle build detected (${gradle.join(', ')}); only Maven projects are supported`);
    throw new SbuError('NOT_FOUND', `no pom.xml at ${fs.root}`);
  }
  const poms: PomFile[] = [];
  const modules: string[] = [];
  const seen = new Set<string>();
  const visit = async (dir: string): Promise<void> => {
    const rel = dir ? `${dir}/pom.xml` : 'pom.xml';
    if (seen.has(rel)) return;
    seen.add(rel);
    if (!fs.exists(rel)) throw new SbuError('NOT_FOUND', `module POM missing: ${rel}`);
    let pom: PomFile;
    try { pom = new PomFile(rel, await fs.read(rel)); } catch (e) { throw new SbuError('INPUT_INVALID', `cannot parse ${rel}: ${(e as Error).message}`); }
    poms.push(pom);
    modules.push(dir);
    for (const m of pom.modules()) {
      const sub = normalize(dir ? `${dir}/${m}` : m);
      await visit(sub.endsWith('.xml') ? sub.replace(/\/?[^/]+\.xml$/, '') : sub);
    }
  };
  await visit('');
  return { root: fs.root, poms, modules, gradle, wrapper: fs.exists('mvnw') || fs.exists('mvnw.cmd') };
}

function normalize(p: string): string {
  const out: string[] = [];
  for (const s of p.split('/')) {
    if (!s || s === '.') continue;
    if (s === '..') out.pop(); else out.push(s);
  }
  return out.join('/');
}
