import { BOOT_GROUP } from '../pom/boot.js';
import type { PomFile } from '../pom/pom-file.js';
import { compareVersions } from '../util/version.js';
import type { StepContext, StepExecutor } from './context.js';
import { bootRefs, failed, lifecycleOutcome, needJump, passed, repo, runLifecycle, savePom } from './common.js';
import { bootPropertyDeprecations, propertyKeys } from './metadata.js';
import { migratorReport, startApp } from './runtime.js';

export const MIGRATOR = { groupId: BOOT_GROUP, artifactId: 'spring-boot-properties-migrator' };

/** Set the Boot version at each reference, preserving parent/BOM/property kind. */
export async function setBootVersion(ctx: StepContext, version: string, opts: { enterprise?: boolean } = {}): Promise<{ pom: string; kind: string; from?: string; to: string }[]> {
  const { refs } = await bootRefs(ctx);
  const changes: { pom: string; kind: string; from?: string; to: string }[] = [];
  for (const { pom, ref } of refs) {
    let next: PomFile = pom;
    if (ref.kind === 'parent' || (ref.kind === 'enterprise-parent' && opts.enterprise)) next = pom.setParentVersion(version);
    else if (ref.kind === 'bom') next = pom.setDependencyVersion(pom.findDependency(BOOT_GROUP, 'spring-boot-dependencies', 'dependencyManagement')!, version);
    else if (ref.kind === 'property') next = pom.setProperty(ref.property!, version);
    else continue;
    if (next.text !== pom.text) { await savePom(ctx, next); changes.push({ pom: pom.path, kind: ref.kind, from: ref.version ?? ref.parentVersion, to: version }); }
  }
  return changes;
}

const F1_1: StepExecutor = {
  id: 'F1.1', async run(ctx) {
    const pin = String(ctx.args.pin);
    const changes = await setBootVersion(ctx, pin, { enterprise: !!ctx.args.enterprise });
    await ctx.artifact('source-pin.json', { pin, changes });
    return passed(`source pinned to ${pin} (${changes.length} POM change(s))`, { pin, changes }, { commitKind: 'automation' });
  },
};

const F1_2: StepExecutor = {
  id: 'F1.2', async run(ctx) {
    const d = await runLifecycle(ctx, ['clean', 'compile'], { jdk: ctx.args.jdk as number, extra: ['-Dmaven.compiler.showDeprecation=true', '-Dmaven.compiler.showWarnings=true'] });
    const deprecations = d.warnings.filter((w) => /deprecat/i.test(w.message));
    await ctx.artifact('deprecations.json', { count: deprecations.length, items: deprecations });
    return lifecycleOutcome(d, `compile with deprecations (${deprecations.length} found)`, { deprecations: deprecations.length, success: d.success });
  },
};

const F1_3: StepExecutor = {
  id: 'F1.3', async run(ctx) {
    const r = await repo(ctx);
    const added: string[] = [];
    for (const pom of r.poms) {
      if (pom.packaging === 'pom') continue;
      if (!pom.dependencies().some((d) => d.groupId === BOOT_GROUP)) continue;
      if (pom.findDependency(MIGRATOR.groupId, MIGRATOR.artifactId)) continue;
      await savePom(ctx, pom.addDependency({ ...MIGRATOR, scope: 'runtime' }));
      added.push(pom.path);
    }
    await ctx.artifact('migrator.json', { added, scope: 'runtime', versionManagedByBom: true });
    return passed(added.length ? `temporary properties migrator added to ${added.join(', ')}` : 'properties migrator already present / no Boot modules', { added }, { commitKind: 'automation' });
  },
};

export async function projectPropertyKeys(ctx: StepContext): Promise<{ file: string; key: string; line: number }[]> {
  const files = await ctx.fs.walk((f) => /(^|\/)src\/main\/resources\/(application|bootstrap)[^/]*\.(properties|ya?ml)$/.test(f));
  const out: { file: string; key: string; line: number }[] = [];
  for (const f of files) for (const k of propertyKeys(await ctx.fs.read(f), /\.ya?ml$/.test(f))) out.push({ file: f, ...k });
  return out;
}

/** Ensure Boot jars of `version` are in the local repository (read-only resolution). */
export async function ensureBootJars(ctx: StepContext, version: string, jdk?: number): Promise<void> {
  for (const a of ['spring-boot', 'spring-boot-autoconfigure', 'spring-boot-actuator-autoconfigure']) {
    await ctx.maven.run(['org.apache.maven.plugins:maven-dependency-plugin:3.8.1:get', `-Dartifact=${BOOT_GROUP}:${a}:${version}`, '-Dtransitive=false'], { jdk, signal: ctx.signal, timeoutMs: 300000 });
  }
}

export async function metadataReport(ctx: StepContext, version: string, jdk?: number) {
  await ensureBootJars(ctx, version, jdk);
  const meta = bootPropertyDeprecations(await ctx.localRepo(), version);
  const keys = await projectPropertyKeys(ctx);
  const byName = new Map(meta.deprecations.map((d) => [d.name, d]));
  const findings = keys.filter((k) => byName.has(k.key)).map((k) => ({ ...k, replacement: byName.get(k.key)!.replacement, level: byName.get(k.key)!.level }));
  return { metadataFound: meta.found, findings };
}

const F1_4: StepExecutor = {
  id: 'F1.4', async run(ctx) {
    const jump = needJump(ctx);
    if (ctx.args.mode === 'startup') {
      const res = await startApp(ctx, ctx.args, 'migrator');
      const items = migratorReport(res.log);
      await ctx.artifact('properties-report.json', { mode: 'startup', healthy: res.healthy, items });
      if (!res.healthy) return failed(`application with migrator did not become healthy: ${res.error ?? res.status}`, { items: items.length });
      return passed(`${items.length} property migration warning(s) at startup`, { mode: 'startup', items: items.length });
    }
    const rep = await metadataReport(ctx, jump.toPin, ctx.args.jdk as number);
    await ctx.artifact('properties-report.json', { mode: 'metadata', target: jump.toPin, ...rep });
    if (!rep.metadataFound) return failed(`target Boot ${jump.toPin} metadata could not be resolved`, rep);
    return passed(`${rep.findings.length} deprecated/renamed property key(s) against Boot ${jump.toPin} metadata`, { mode: 'metadata', items: rep.findings.length });
  },
};

const F1_5: StepExecutor = {
  id: 'F1.5', async run(ctx) {
    const res = await ctx.maven.run(['org.apache.maven.plugins:maven-dependency-plugin:3.8.1:analyze', '-DfailOnWarning=false', '-DignoreNonCompile=true'], { jdk: ctx.args.jdk as number, signal: ctx.signal });
    await ctx.log('dep-analyze.log', res.stdout + res.stderr);
    if (res.timedOut || res.code === null) return failed('dependency:analyze did not run');
    const unused: string[] = [];
    let inUnused = false;
    for (const l of res.stdout.split(/\r?\n/)) {
      if (/Unused declared dependencies found/.test(l)) { inUnused = true; continue; }
      if (/Used undeclared|Non-test scoped|BUILD|\[INFO\] ---/.test(l)) inUnused = false;
      const m = /^\[WARNING\]\s{3,}([\w.-]+:[\w.-]+):\w+:([^:\s]+)/.exec(l);
      if (inUnused && m) unused.push(`${m[1]}:${m[2]}`);
    }
    const list = [...new Set(unused)].sort();
    await ctx.artifact('unused-candidates.json', { candidates: list, note: 'candidates only; removal needs human review (runtime/reflection use)' });
    return passed(`${list.length} unused dependency candidate(s) (not removed)`, { candidates: list.length }, { actions: list.length ? [{ title: `${list.length} unused dependency candidate(s)`, reason: 'dependency:analyze', owner: 'developer', location: 'pom.xml', instruction: 'Review unused-candidates.json; remove only after confirming no runtime/reflection use', verification: 'clean verify', blocking: false }] : [] });
  },
};

const F1_6: StepExecutor = {
  id: 'F1.6', async run(ctx) {
    const d = await runLifecycle(ctx, ['clean', 'verify'], { jdk: ctx.args.jdk as number, output: 'tests-F1.json' });
    return lifecycleOutcome(d, 'source-Java clean verify', { success: d.success, exitCode: d.exitCode, timedOut: d.timedOut, tests: d.tests.totals });
  },
};

export const F1_EXECUTORS: StepExecutor[] = [F1_1, F1_2, F1_3, F1_4, F1_5, F1_6];
export { compareVersions };
