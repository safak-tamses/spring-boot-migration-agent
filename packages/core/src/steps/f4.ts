import { BOOT_GROUP, CLOUD_BOM } from '../pom/boot.js';
import { ga, PomFile } from '../pom/pom-file.js';
import { matchesAny } from '../util/glob.js';
import { compareMinors, compareVersions, isDynamicVersion } from '../util/version.js';
import type { CoordinateSwap } from '../policy/types.js';
import type { StepContext, StepExecutor } from './context.js';
import { failed, needJump, passed, repo, savePom } from './common.js';
import { dependencyTrees } from './f0.js';
import { bomManaged } from './metadata.js';

const F4_1: StepExecutor = {
  id: 'F4.1', async run(ctx) {
    const version = String(ctx.args.version);
    const changes: string[] = [];
    let found = false;
    for (const pom of (await repo(ctx)).poms) {
      const d = pom.findDependency('org.springframework.cloud', 'spring-cloud-dependencies', 'dependencyManagement');
      const prop = pom.properties()['spring-cloud.version'];
      if (d) { found = true; if (d.version !== version) { await savePom(ctx, pom.setDependencyVersion(d, version)); changes.push(pom.path); } }
      else if (prop !== undefined) { found = true; if (prop !== version) { await savePom(ctx, pom.setProperty('spring-cloud.version', version)); changes.push(pom.path); } }
    }
    if (!found) {
      const root = (await repo(ctx)).poms[0]!;
      await savePom(ctx, root.addDependency({ groupId: 'org.springframework.cloud', artifactId: 'spring-cloud-dependencies', version, type: 'pom', scope: 'import' }, 'dependencyManagement'));
      changes.push(`${root.path} (BOM import added)`);
    }
    await ctx.artifact('cloud-bom.json', { train: ctx.args.train, version, changes });
    return passed(`Spring Cloud ${ctx.args.train} (${version}) applied`, { version, changes }, { commitKind: 'automation' });
  },
};

const F4_2: StepExecutor = {
  id: 'F4.2', async run(ctx) {
    const parentPin = ctx.args.parentPin as string | undefined;
    const libs = (ctx.args.libraries as Record<string, string>) ?? {};
    const allowSnapshots = !!ctx.args.allowSnapshots;
    const bad = [parentPin, ...Object.values(libs)].filter((v) => v && /SNAPSHOT/i.test(v) && !allowSnapshots);
    if (bad.length) return failed(`SNAPSHOT pins require an explicit policy enterprise.allowSnapshots decision: ${bad.join(', ')}`);
    const changes: { pom: string; ga: string; to: string }[] = [];
    for (const pom of (await repo(ctx)).poms) {
      let next = pom;
      const parent = pom.parent();
      if (parentPin && parent && ga(parent) === ctx.args.parent && parent.version !== parentPin) { next = next.setParentVersion(parentPin); changes.push({ pom: pom.path, ga: ga(parent), to: parentPin }); }
      for (const d of next.allDependencies()) {
        const pin = libs[ga(d)];
        if (pin && d.version && d.version !== pin) { next = next.setDependencyVersion(d, pin); changes.push({ pom: pom.path, ga: ga(d), to: pin }); }
      }
      if (next !== pom) await savePom(ctx, next);
    }
    // Corporate libraries whose version follows the source Boot version (e.g. 3.4.5-LIV-112): their release for the
    // target is not derivable (build numbers), so the developer sets it; nothing is guessed.
    const sourceBoot = ctx.args.sourceBoot as string | undefined;
    const groups = (ctx.args.groups as string[] | undefined) ?? [];
    const tied: { pom: string; ga: string; version: string; property?: string }[] = [];
    if (sourceBoot) for (const pom of (await repo(ctx)).poms) for (const d of pom.allDependencies()) {
      if (libs[ga(d)] || !d.version || !groups.some((g) => d.groupId === g || d.groupId.startsWith(`${g}.`))) continue;
      if (d.version === sourceBoot || d.version.startsWith(`${sourceBoot}-`)) tied.push({ pom: pom.path, ga: ga(d), version: d.version, property: d.rawVersion && /^\$\{([^}]+)\}$/.exec(d.rawVersion)?.[1] || undefined });
    }
    await ctx.artifact('ent-lib-pins.json', { parent: ctx.args.parent, parentPin, libraries: libs, changes, versionFollowsBoot: tied });
    const target = String(parentPin ?? '').replace(/-.*$/, '') || 'the target';
    const actions = tied.map((t) => ({ title: `Set the ${t.ga} release for Spring Boot ${target}`, reason: `${t.ga} ${t.version} follows Spring Boot ${sourceBoot}; its release for ${target} cannot be derived`, owner: 'developer', location: `${t.pom}${t.property ? ` (property ${t.property})` : ''}`, instruction: `Set ${t.property ?? t.ga} to the ${t.ga} release built for Spring Boot ${target}`, verification: 'sbu run (F4.6 dependency rules, F5/F6 build)', blocking: false }));
    return passed(`${changes.length} corporate pin(s) applied${tied.length ? `; ${tied.length} corporate library version(s) follow Boot ${sourceBoot} (to-do)` : ''}`, { changes, versionFollowsBoot: tied.length }, { commitKind: 'automation', actions });
  },
};

const F4_3: StepExecutor = {
  id: 'F4.3', async run(ctx) {
    const boot = String(ctx.args.boot);
    const minimums = (ctx.args.minimums as Record<string, string>) ?? {};
    const bom = bomManaged(await ctx.localRepo(), BOOT_GROUP, 'spring-boot-dependencies', boot);
    if (!bom.found) return failed(`Boot BOM ${boot} not found in the local repository (F0.8 should have resolved it)`);
    const protectedGa = new Set([...Object.keys(minimums), ...corporateGas(ctx)]);
    const removed: { pom: string; ga: string; version: string }[] = [];
    for (const pom of (await repo(ctx)).poms) {
      let next = pom;
      for (const d of pom.dependencies('dependencies')) {
        const key = ga(d);
        if (!d.rawVersion || !bom.managed.has(key) || protectedGa.has(key)) continue;
        next = next.removeDependencyVersion(d);
        removed.push({ pom: pom.path, ga: key, version: d.rawVersion });
      }
      if (next !== pom) await savePom(ctx, next);
    }
    await ctx.artifact('managed-versions.json', { boot, removed, kept: [...protectedGa] });
    return passed(`${removed.length} explicit override(s) of BOM-managed versions removed`, { removed: removed.length }, { commitKind: 'automation' });
  },
};

function corporateGas(ctx: StepContext): string[] {
  const libs = ctx.knowledge.get<{ libraries?: Record<string, unknown> }>('ENT_LIB_PINS')?.libraries ?? {};
  return Object.keys(libs);
}

export function applySwaps(pom: PomFile, swaps: CoordinateSwap[]): { pom: PomFile; applied: string[] } {
  let next = pom;
  const applied: string[] = [];
  for (const s of swaps) {
    const [g, a] = s.from.split(':');
    for (const section of ['dependencies', 'dependencyManagement'] as const) {
      const d = next.findDependency(g!, a!, section);
      if (!d) continue;
      if (s.remove) { next = next.removeDependency(d, section); applied.push(`remove ${s.from}`); continue; }
      if (!s.to) continue;
      const [tg, ta] = s.to.split(':');
      if (s.addWhenPresent) {
        if (!next.findDependency(tg!, ta!, section)) { next = next.addDependency({ groupId: tg!, artifactId: ta!, version: s.version, classifier: s.classifier, scope: d.scope }, section); applied.push(`add ${s.to} (with ${s.from})`); }
      } else { next = next.setCoordinate(d, { groupId: tg!, artifactId: ta!, version: s.version ?? (d.version && !s.version ? undefined : s.version) }); applied.push(`${s.from} -> ${s.to}`); }
    }
  }
  return { pom: next, applied };
}

const F4_4: StepExecutor = {
  id: 'F4.4', async run(ctx) {
    const swaps = ctx.args.swaps as CoordinateSwap[];
    const out: { pom: string; applied: string[] }[] = [];
    for (const pom of (await repo(ctx)).poms) {
      const r = applySwaps(pom, swaps);
      if (r.applied.length) { await savePom(ctx, r.pom); out.push({ pom: pom.path, applied: r.applied }); }
    }
    await ctx.artifact('coordinate-swaps.json', { swaps, changes: out });
    return passed(`${out.reduce((s, x) => s + x.applied.length, 0)} coordinate swap(s) applied`, { changes: out }, { commitKind: 'automation' });
  },
};

const F4_5: StepExecutor = {
  id: 'F4.5', async run(ctx) {
    const stack = ctx.knowledge.get<{ stack: 'brave' | 'otel'; exporter?: string; propagation?: string }>('TRACING_STACK');
    if (!stack) return { status: 'Blocked', summary: 'TRACING_STACK knowledge slot is required for Sleuth migration', actions: [{ title: 'Bind TRACING_STACK', reason: 'Sleuth/Springfox detected in a 2.7->3.0 jump', owner: 'developer', instruction: 'Approve a TRACING_STACK knowledge block (brave|otel, exporter, propagation) and lock it', verification: 'sbu knowledge status', blocking: true }] };
    const changes: string[] = [];
    for (const pom of (await repo(ctx)).poms) {
      let next = pom;
      let had = false;
      for (const d of pom.dependencies()) if (/^org\.springframework\.cloud:spring-cloud-(starter-)?sleuth/.test(ga(d))) { next = next.removeDependency(d); had = true; changes.push(`${pom.path}: removed ${ga(d)}`); }
      if (had) {
        const bridge = stack.stack === 'brave' ? 'micrometer-tracing-bridge-brave' : 'micrometer-tracing-bridge-otel';
        next = next.addDependency({ groupId: 'io.micrometer', artifactId: bridge });
        changes.push(`${pom.path}: added io.micrometer:${bridge}`);
        if (stack.exporter) { const [g, a] = stack.exporter.split(':'); next = next.addDependency({ groupId: g!, artifactId: a! }); changes.push(`${pom.path}: added ${stack.exporter}`); }
        if (!next.findDependency(BOOT_GROUP, 'spring-boot-starter-actuator')) { next = next.addDependency({ groupId: BOOT_GROUP, artifactId: 'spring-boot-starter-actuator' }); changes.push(`${pom.path}: added actuator`); }
        await savePom(ctx, next);
      }
    }
    await ctx.artifact('tracing.json', { stack, changes });
    return passed(`tracing migrated to Micrometer (${stack.stack})`, { changes }, { commitKind: 'automation', actions: stack.propagation ? [] : [{ title: 'Confirm trace propagation format', reason: 'TRACING_STACK has no propagation', owner: 'developer', instruction: 'Set management.tracing.propagation.type (W3C/B3) consistently with consumers', verification: 'F7.4 observability review', blocking: false }] });
  },
};

export interface DepRuleViolation { rule: string; ga: string; version: string; module: string; detail: string }

/** D1–D6 over the resolved dependency trees and declared POM versions. */
export async function measureDependencyRules(ctx: StepContext, trees: Record<string, { ga: string; version: string; scope?: string }[]>): Promise<{ violations: DepRuleViolation[]; byRule: Record<string, number> }> {
  const jump = needJump(ctx);
  const v: DepRuleViolation[] = [];
  const bom = bomManaged(await ctx.localRepo(), BOOT_GROUP, 'spring-boot-dependencies', jump.toPin);
  const framework = bom.properties['spring-framework.version'];
  const ent = ctx.knowledge.get<{ groups?: string[]; allowSnapshots?: boolean }>('ENT_LIB_PINS');
  const corporate = [...new Set([...(ctx.policy.policy.enterprise?.groups ?? []), ...(ent?.groups ?? [])])];
  const allowSnap = !!(ctx.policy.policy.enterprise?.allowSnapshots || ent?.allowSnapshots);
  const versionsByGa = new Map<string, Set<string>>();
  for (const [mod, list] of Object.entries(trees)) {
    for (const d of list) {
      const [g] = d.ga.split(':');
      if (g === BOOT_GROUP && d.version !== jump.toPin) v.push({ rule: 'D1', ga: d.ga, version: d.version, module: mod, detail: `expected ${jump.toPin}` });
      if (g === 'org.springframework' && framework && d.version !== framework) v.push({ rule: 'D2', ga: d.ga, version: d.version, module: mod, detail: `BOM manages ${framework}` });
      if (d.ga === CLOUD_BOM && jump.cloud && d.version !== jump.cloud.version) v.push({ rule: 'D3', ga: d.ga, version: d.version, module: mod, detail: `expected train ${jump.cloud.version}` });
      if (jump.banned.length && matchesAny(d.ga, jump.banned)) v.push({ rule: 'D4', ga: d.ga, version: d.version, module: mod, detail: 'banned by policy' });
      // Only the jump onto Jakarta (from 2.x) moves javax EE APIs; a project already on Boot 3 that still carries one
      // (usually through a library) is not a migration regression.
      if (compareMinors(jump.from, '3.0') < 0 && compareMinors(jump.to, '3.0') >= 0 && /^javax\.(servlet|persistence|validation|transaction|ws\.rs|annotation):|^javax\.xml\.bind:jaxb-api$/.test(d.ga)) v.push({ rule: 'D4', ga: d.ga, version: d.version, module: mod, detail: 'javax EE artifact on a Jakarta platform' });
      if ((g!.startsWith('org.springframework') || corporate.some((c) => g === c || g!.startsWith(`${c}.`)))) {
        const set = versionsByGa.get(d.ga) ?? new Set();
        set.add(d.version);
        versionsByGa.set(d.ga, set);
      }
      if (isDynamicVersion(d.version) && !(allowSnap && corporate.some((c) => g!.startsWith(c)))) v.push({ rule: 'D6', ga: d.ga, version: d.version, module: mod, detail: 'dynamic/snapshot version' });
    }
  }
  for (const [gaKey, set] of versionsByGa) if (set.size > 1) v.push({ rule: 'D5', ga: gaKey, version: [...set].sort(compareVersions).join(','), module: '*', detail: 'resolved to more than one version' });
  for (const pom of (await repo(ctx)).poms) for (const d of pom.allDependencies()) {
    if (d.rawVersion && isDynamicVersion(d.rawVersion) && !(allowSnap && corporate.some((c) => d.groupId.startsWith(c)))) v.push({ rule: 'D6', ga: ga(d), version: d.rawVersion, module: pom.path, detail: 'declared dynamic/snapshot version' });
    if (d.groupId === 'org.springframework.cloud' && d.section === 'dependencies' && d.rawVersion) v.push({ rule: 'D3', ga: ga(d), version: d.rawVersion, module: pom.path, detail: 'explicit Spring Cloud version overrides the train BOM' });
  }
  const byRule: Record<string, number> = { D1: 0, D2: 0, D3: 0, D4: 0, D5: 0, D6: 0 };
  for (const x of v) byRule[x.rule] = (byRule[x.rule] ?? 0) + 1;
  return { violations: v, byRule };
}

const F4_6: StepExecutor = {
  id: 'F4.6', async run(ctx) {
    const t = await dependencyTrees(ctx, ctx.args.jdk as number);
    await ctx.artifact(String(ctx.args.output ?? 'deps-jump.json'), { modules: t.modules });
    if (!t.ok) return failed('dependency tree could not be resolved with the target Java', { log: t.log });
    const rules = await measureDependencyRules(ctx, t.modules);
    await ctx.artifact('dep-rules.json', rules);
    return passed(`D1–D6: ${rules.violations.length} violation(s) (${Object.entries(rules.byRule).filter(([, n]) => n).map(([k, n]) => `${k}=${n}`).join(', ') || 'none'})`, { byRule: rules.byRule, violations: rules.violations.length });
  },
};

export const F4_EXECUTORS: StepExecutor[] = [F4_1, F4_2, F4_3, F4_4, F4_5, F4_6];
