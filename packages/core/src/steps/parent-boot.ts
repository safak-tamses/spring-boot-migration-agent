import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import { PomFile, ga } from '../pom/pom-file.js';
import type { StepContext } from './context.js';

const BOOT_PARENTS = new Set(['org.springframework.boot:spring-boot-starter-parent', 'org.springframework.boot:spring-boot-dependencies']);

/**
 * The Spring Boot version an enterprise parent brings, read from its POM chain in the local Maven repository
 * (resolved with dependency:get first). Looks at the parent's parent (Boot starter parent / dependencies),
 * a spring-boot.version property and a spring-boot-dependencies import, following up to five corporate parents.
 */
export async function bootVersionOfParent(ctx: StepContext, gaKey: string, version: string, jdk?: number): Promise<{ boot?: string; chain: string[]; error?: string }> {
  const repo = await ctx.localRepo();
  const chain: string[] = [];
  let cur: { ga: string; version: string } | undefined = { ga: gaKey, version };
  const props: Record<string, string> = {};
  for (let depth = 0; cur && depth < 6; depth++) {
    chain.push(`${cur.ga}:${cur.version}`);
    if (BOOT_PARENTS.has(cur.ga)) return { boot: cur.version, chain };
    const [g, a] = cur.ga.split(':') as [string, string];
    const file = path.join(repo, ...g.split('.'), a, cur.version, `${a}-${cur.version}.pom`);
    let text: string | undefined;
    try { text = readFileSync(file, 'utf8'); } catch {
      const r = await ctx.maven.run(['org.apache.maven.plugins:maven-dependency-plugin:3.8.1:get', `-Dartifact=${cur.ga}:${cur.version}:pom`, '-Dtransitive=false'], { jdk, signal: ctx.signal, timeoutMs: 600000 });
      if (r.code !== 0) return { chain, error: `${cur.ga}:${cur.version} could not be resolved` };
      try { text = readFileSync(file, 'utf8'); } catch { return { chain, error: `${file} not found after resolution` }; }
    }
    const pom = new PomFile(`${a}.pom`, text);
    for (const [k, v] of Object.entries(pom.properties())) props[k] ??= v;
    const resolve = (v?: string) => v?.replace(/\$\{([^}]+)\}/g, (_m, k: string) => props[k] ?? `\${${k}}`);
    const prop = resolve(props['spring-boot.version']);
    if (prop && !prop.includes('${')) return { boot: prop, chain };
    const bom = pom.dependencies('dependencyManagement').find((d) => ga(d) === 'org.springframework.boot:spring-boot-dependencies');
    const bomVersion = resolve(bom?.rawVersion ?? bom?.version);
    if (bomVersion && !bomVersion.includes('${')) return { boot: bomVersion, chain };
    const parent = pom.parent();
    cur = parent?.version ? { ga: ga(parent), version: resolve(parent.version)! } : undefined;
  }
  return { chain, error: 'no Spring Boot version found in the parent chain' };
}
