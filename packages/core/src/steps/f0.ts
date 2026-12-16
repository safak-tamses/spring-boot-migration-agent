import * as path from 'node:path';
import { PATHS } from '../engine/paths.js';
import { compilePlan } from '../planner/compile.js';
import type { EnterprisePins, ResolvedInputs, UpgradePlan } from '../planner/types.js';
import { scanInventory, type Inventory } from '../inventory/scan.js';
import { javaFor, jdkHomeFor, stopsBetween, targetAllowed, targetPin } from '../policy/chain.js';
import { BOOT_BOM, bootNotEditable, enterpriseParentsOf, parentVersionFor, CLOUD_BOM, cloudVersionOf, javaReleaseOf } from '../pom/boot.js';
import { parseEffectivePom as parseEffective, type EffectiveProject } from '../pom/effective.js';
import { projectFacts } from '../registry/facts.js';
import { detectCurrentBoot } from '../targets/index.js';
import { hashOf } from '../util/hash.js';
import { compareVersions, minorOf } from '../util/version.js';
import type { StepExecutor } from './context.js';
import { awaitApproval, awaitApprovals, failed, lifecycleOutcome, needInputs, passed, repo, runLifecycle } from './common.js';
import { lifecycleEvidence } from './maven.js';
import { logSignatures } from '../node/app.js';
import { startApp } from './runtime.js';
import { bootVersionOfParent } from './parent-boot.js';
import { recipeAlternative, splitRecipes } from '../policy/recipes.js';

import { measureEnvironment, parseJavaRelease } from './env.js';
export { parseJavaRelease };

const F0_1: StepExecutor = {
  id: 'F0.1', async run(ctx) {
    if (!Object.keys(ctx.policy.policy.java.jdkHomes ?? {}).length && !ctx.policy.policy.java.home) return failed('no JDK configured in the policy (java.home)', {}, [{ title: 'Configure the JDK', reason: 'F0.1 needs a JDK', owner: 'developer', instruction: 'Set java.home in the policy to a JDK 17+ installation', verification: 'sbu run', blocking: true }]);
    const m = await measureEnvironment(ctx.exec, ctx.maven, ctx.policy, (ctx.args.javaReleases as number[] | undefined) ?? [], ctx.signal);
    await ctx.artifact('env.json', { ...m.env, envHash: m.envHash, jdkHomes: m.jdkHomes });
    if (m.problems.length) return failed(`environment problems: ${m.problems.join('; ')}`, { envHash: m.envHash, problems: m.problems }, m.problems.map((p) => ({ title: p, reason: 'F0.1 environment fingerprint', owner: 'platform', instruction: 'Install/configure the JDK or Maven named by the policy', verification: 'sbu run', blocking: true })));
    ctx.state.envHash = m.envHash;
    return passed(`environment locked (Maven ${m.mavenVersion}, JDKs ${Object.keys(m.jdkHomes).join(', ')})`, { envHash: m.envHash, maven: m.mavenVersion });
  },
};

const F0_2: StepExecutor = {
  id: 'F0.2', async run(ctx) {
    const r = await repo(ctx);
    const ui = ctx.userInputs;
    const policy = ctx.policy.policy;
    const conflicts: string[] = [];
    const missing: string[] = [];
    const stat = detectCurrentBoot(r.poms, enterpriseParentsOf(r.poms, policy.enterprise?.parents));
    const staticJava = parseJavaRelease(javaReleaseOf(r.poms[0]!));
    const eff = await ctx.maven.run(['help:effective-pom', '-Doutput=target/sbu-effective-pom.xml'], { jdk: staticJava && jdkHomeFor(policy, staticJava) ? staticJava : undefined, signal: ctx.signal, timeoutMs: 600000 });
    await ctx.log('effective-pom.log', eff.stdout + eff.stderr);
    let effective: EffectiveProject[] = [];
    if (eff.code === 0 && ctx.fs.exists('target/sbu-effective-pom.xml')) {
      try { effective = parseEffective(await ctx.fs.read('target/sbu-effective-pom.xml')); } catch (e) { conflicts.push(`effective POM unreadable: ${(e as Error).message}`); }
    } else conflicts.push('help:effective-pom failed; see the F0.2 log');
    const effBoot = [...new Set(effective.map((e) => e.boot).filter(Boolean) as string[])];
    let bootVersion = stat.version;
    if (effBoot.length > 1) conflicts.push(`IN-04: reactor modules resolve different Boot versions: ${effBoot.join(', ')}`);
    else if (effBoot.length === 1) {
      if (stat.version && stat.version !== effBoot[0]) conflicts.push(`IN-04: static POM Boot ${stat.version} differs from effective POM ${effBoot[0]}`);
      bootVersion = effBoot[0];
    }
    if (stat.source === 'mixed') conflicts.push(`IN-03/IN-04: ${stat.reason}`);
    const notEditable = bootNotEditable(r.poms, stat.refs);
    if (notEditable && !stat.refs.some((x) => x.kind === 'enterprise-parent')) conflicts.push(`IN-03: ${notEditable}`);
    if (!bootVersion) missing.push(`IN-04: current Boot version unresolved (${stat.reason ?? 'no effective POM'})`);
    if (ui.declaredCurrentBoot && bootVersion && !bootVersion.startsWith(ui.declaredCurrentBoot)) conflicts.push(`IN-04: declared current Boot ${ui.declaredCurrentBoot} does not match the POM (${bootVersion}); the source project is not changed automatically`);
    const javaByModule: Record<string, string | undefined> = {};
    effective.forEach((e) => { javaByModule[e.artifactId] = e.java; });
    const javas = [...new Set(Object.values(javaByModule).map(parseJavaRelease).filter((x): x is number => x !== undefined))];
    if (javas.length > 1) conflicts.push(`IN-06: modules compile for different Java releases: ${javas.join(', ')}`);
    const currentJava = javas[0] ?? staticJava;
    if (!currentJava) missing.push('IN-06: current Java release unresolved');
    const target = ui.targetBoot ? minorOf(ui.targetBoot) : undefined;
    const targetVersion = ui.targetBoot ? targetPin(policy, ui.targetBoot) : undefined;
    const notAllowed = ui.targetBoot ? targetAllowed(policy, ui.targetBoot) : undefined;
    if (!target) missing.push('IN-05: target Boot version not selected (sbu target <version>)');
    else if (notAllowed) conflicts.push(`IN-05: ${notAllowed}`);
    else if (!targetVersion) conflicts.push(`IN-05: no exact version for target ${target}`);
    else if (bootVersion && compareVersions(targetVersion, bootVersion) <= 0) conflicts.push(`IN-05: target ${targetVersion} is not above the current version ${bootVersion} (no downgrade)`);
    const currentBranch = await ctx.git.currentBranch();
    const baseBranch = ui.baseBranch ?? currentBranch;
    if (!baseBranch) missing.push('IN-01: base branch unresolved (detached HEAD); set it with sbu inputs --base-branch');
    else if (ui.baseBranch && currentBranch && ui.baseBranch !== currentBranch) conflicts.push(`IN-01: base branch ${ui.baseBranch} is not checked out (current ${currentBranch})`);
    const crSlot = ctx.knowledge.get<{ pattern?: string; value?: string }>('CHANGE_REQUEST');
    const cr = ui.changeRequest ?? crSlot?.value;
    const pattern = policy.changeRequest?.pattern ?? crSlot?.pattern;
    if (policy.changeRequest?.required && !cr) missing.push('IN-09: change request required by policy (sbu inputs --cr <id>)');
    if (cr && pattern && !new RegExp(pattern).test(cr)) conflicts.push(`IN-09: change request ${cr} does not match ${pattern}`);
    // IN-11: without a declaration the agent does not start the application (deterministic default).
    const ceiling = ui.deploymentCeiling ?? policy.deployment?.ceiling;
    const enterprise = stat.refs.find((x) => x.kind === 'enterprise-parent');
    let derived: EnterprisePins | undefined;
    if (enterprise && !ctx.knowledge.declared('ENT_LIB_PINS') && bootVersion && enterprise.parentVersion) {
      const r = deriveEnterprisePins(policy, enterprise.coordinate!, enterprise.parentVersion, bootVersion, ui.targetBoot, targetVersion);
      if (typeof r === 'string') conflicts.push(`IN-08: ${r}`);
      else { derived = r; ctx.knowledge.derive('ENT_LIB_PINS', r); }
    }
    const envData = await ctx.stepData<{ maven?: string }>('F0.1');
    const usesCloud = r.poms.some((p) => p.dependencies('dependencyManagement').some((d) => `${d.groupId}:${d.artifactId}` === CLOUD_BOM));
    const inputs: ResolvedInputs = {
      version: 1,
      repo: { root: '.', baseBranch, currentBranch, workBranch: ui.workBranch ?? (target ? `upgrade/spring-boot-${targetVersion ?? target}${cr ? `-${cr.replace(/[^\w.-]/g, '')}` : ''}` : undefined) },
      buildTool: 'maven', wrapper: r.wrapper, modules: r.modules,
      boot: { source: enterprise ? 'enterprise-parent' : stat.source, version: bootVersion, minor: bootVersion ? minorOf(bootVersion) : undefined, refs: stat.refs, effective: Object.fromEntries(effective.map((e) => [e.artifactId, e.boot ?? ''])) },
      target: { minor: target, pin: targetVersion },
      java: { current: currentJava, target: target ? Math.max(currentJava ?? 0, javaFor(policy, target) ?? 0) : undefined, modules: javaByModule },
      cloud: { current: usesCloud ? cloudVersionOf(r.poms[0]!) ?? r.poms.map(cloudVersionOf).find(Boolean) : undefined, target: usesCloud && target ? policy.cloud?.trains?.[target]?.version : undefined },
      enterprise: { parent: enterprise?.coordinate, pins: derived?.parent.pins, derived },
      changeRequest: cr, tools: { maven: envData?.maven, rewritePlugin: policy.tools.rewrite.plugin },
      localStart: ui.localStart ?? { possible: false }, deploymentCeiling: ceiling,
      conflicts, missing,
    };
    await ctx.fs.writeJson(PATHS.inputs, inputs);
    await ctx.artifact('inputs.json', inputs);
    if (conflicts.length || missing.length) {
      return { status: 'Blocked', summary: `inputs incomplete: ${[...missing, ...conflicts].length} issue(s)`, data: { inputs }, actions: [...missing, ...conflicts].map((m) => ({ title: m, reason: conflicts.includes(m) ? 'input conflict' : 'missing input', owner: 'developer', instruction: m.includes('sbu ') ? m.replace(/^.*\((sbu [^)]+)\).*$/, 'Run: $1') : 'Resolve in the POM or with sbu target / sbu inputs, then sbu run', verification: 'F0.2 re-resolves inputs', blocking: true })) };
    }
    const { outcome } = await awaitApproval(ctx, { kind: 'inputs', ref: `${ctx.key}/F0.2`, fingerprint: hashOf(inputs), title: `Approve resolved inputs: Boot ${bootVersion} → ${targetVersion ?? target} (Java ${currentJava}), base ${baseBranch}`, details: JSON.stringify(inputs, null, 2) }, { inputs });
    return outcome ?? passed(`inputs resolved and approved: Boot ${bootVersion} → ${targetVersion ?? target}`, { inputs, inputsHash: hashOf(inputs) });
  },
};

/**
 * ENT_LIB_PINS derived from the project's own company parent, with no external source: the parent version follows the
 * Boot version it brings (3.4.5-SNAPSHOT brings 3.4.5), so every stop gets the policy Boot pin plus the same suffix.
 * The source minor keeps the parent as it is. F0.8 then resolves every derived parent and checks the Boot it brings.
 */
export function deriveEnterprisePins(policy: Parameters<typeof stopsBetween>[0], parentGa: string, parentVersion: string, currentBoot: string, target?: string, targetVersion?: string): EnterprisePins | string {
  if (!parentVersionFor(parentVersion, currentBoot, currentBoot)) {
    return `company parent ${parentGa}:${parentVersion} brings Spring Boot ${currentBoot}, but its version does not follow the Boot version, so the parent version for the target cannot be derived; set the Spring Boot version in the project (spring-boot.version property or spring-boot-dependencies import) or use a parent whose version follows Boot`;
  }
  const pins: Record<string, string> = { [minorOf(currentBoot)]: parentVersion };
  if (target && targetVersion && compareVersions(targetVersion, currentBoot) > 0) {
    let stops: string[] = [];
    try { stops = stopsBetween(policy, currentBoot, target); } catch { stops = []; }
    stops.forEach((m, i) => {
      const boot = i === stops.length - 1 ? targetVersion : policy.boot.pins[m];
      if (boot) pins[m] = parentVersionFor(parentVersion, currentBoot, boot)!;
    });
  }
  const [g1, g2] = parentGa.split(':')[0]!.split('.');
  return {
    parent: { ga: parentGa, pins }, libraries: {}, groups: g2 ? [`${g1}.${g2}`] : [g1!],
    allowSnapshots: /SNAPSHOT/i.test(parentVersion),
    basis: `derived from ${parentGa}:${parentVersion} (brings Spring Boot ${currentBoot}): parent version = Boot version${parentVersion.slice(currentBoot.length) ? ` + "${parentVersion.slice(currentBoot.length)}"` : ''}`,
  };
}

export function flattenTree(json: unknown): { ga: string; version: string; scope?: string }[] {
  const out: { ga: string; version: string; scope?: string }[] = [];
  const visit = (n: { groupId?: string; artifactId?: string; version?: string; scope?: string; children?: unknown[] }, root: boolean) => {
    if (!root && n.groupId) out.push({ ga: `${n.groupId}:${n.artifactId}`, version: n.version ?? '', scope: n.scope });
    for (const c of n.children ?? []) visit(c as typeof n, false);
  };
  visit(json as Parameters<typeof visit>[0], true);
  return out;
}

/** Dependency trees for all modules via maven-dependency-plugin JSON output. */
export async function dependencyTrees(ctx: Parameters<StepExecutor['run']>[0], jdk: number | undefined): Promise<{ ok: boolean; modules: Record<string, { ga: string; version: string; scope?: string }[]>; log: string }> {
  const res = await ctx.maven.run(['org.apache.maven.plugins:maven-dependency-plugin:3.8.1:tree', '-DoutputType=json', '-DoutputFile=target/sbu-dep-tree.json', '-DappendOutput=false'], { jdk, signal: ctx.signal, timeoutMs: 900000 });
  const log = await ctx.log('dep-tree.log', res.stdout + res.stderr);
  const modules: Record<string, { ga: string; version: string; scope?: string }[]> = {};
  for (const m of ctx.modules) {
    const f = m ? `${m}/target/sbu-dep-tree.json` : 'target/sbu-dep-tree.json';
    const text = await ctx.fs.readOptional(f);
    if (text) { try { modules[m || '.'] = flattenTree(JSON.parse(text)); } catch { /* unreadable */ } }
  }
  return { ok: res.code === 0 && !res.timedOut && Object.keys(modules).length > 0, modules, log };
}

const F0_3: StepExecutor = {
  id: 'F0.3', async run(ctx) {
    const t = await dependencyTrees(ctx, needInputs(ctx).java.current);
    await ctx.artifact('deps-before.json', { modules: t.modules });
    if (!t.ok) return failed('baseline dependency tree could not be resolved', { log: t.log });
    return passed(`dependency tree for ${Object.keys(t.modules).length} module(s)`, { modules: Object.keys(t.modules).length, coordinates: Object.values(t.modules).reduce((s, l) => s + l.length, 0) });
  },
};

const F0_4: StepExecutor = {
  id: 'F0.4', async run(ctx) {
    const r = await repo(ctx);
    const inv = await scanInventory(ctx.fs, r.poms, r.modules);
    await ctx.artifact('inventory.json', inv);
    return passed(`inventory: ${inv.files.sources.length} sources, ${inv.files.tests.length} tests, ${inv.findings.length} findings, technologies ${inv.technologies.join(', ') || 'none'}`, { technologies: inv.technologies, counts: inv.counts });
  },
};

const F0_5: StepExecutor = {
  id: 'F0.5', async run(ctx) {
    const jdk = ctx.args.jdk as number | undefined;
    const d = await runLifecycle(ctx, ['clean', 'verify'], { jdk });
    const logPath = `${PATHS.logs}/${ctx.key}/F0.5-clean-verify.log`;
    await ctx.artifact('build-baseline.json', { ...lifecycleEvidence(d, logPath), tests: undefined });
    await ctx.artifact('tests-baseline.json', { totals: d.tests.totals, cases: d.tests.cases });
    return lifecycleOutcome(d, 'baseline clean verify', { build: { success: d.success, exitCode: d.exitCode, timedOut: d.timedOut }, tests: d.tests.totals, testIds: d.tests.cases.map((c) => c.id) });
  },
};

const F0_6: StepExecutor = {
  id: 'F0.6', async run(ctx) {
    const res = await startApp(ctx, ctx.args, 'baseline');
    const signatures = logSignatures(res.log);
    await ctx.artifact('startup-baseline.json', { healthy: res.healthy, status: res.status, startupMs: res.startupMs, signatures, error: res.error });
    if (!res.healthy) return failed(`baseline application did not become healthy (${res.error ?? res.status ?? 'unknown'}) although IN-11 declares local startup possible`, { healthy: false }, [{ title: 'Baseline startup failed', reason: res.error ?? 'health not UP', owner: 'developer', location: String(ctx.args.healthUrl), instruction: 'Fix local startup (profile/module/health URL) or declare IN-11 "no" with sbu inputs --local-start no', verification: 'F0.6 health UP', blocking: true }]);
    return passed(`baseline healthy in ${res.startupMs} ms, ${signatures.length} WARN/ERROR signatures`, { healthy: true, startupMs: res.startupMs, signatures: signatures.length });
  },
};

const F0_7: StepExecutor = {
  id: 'F0.7', async run(ctx) {
    const slot = ctx.knowledge.get<{ items: { id: string; text: string; evidence?: boolean }[] }>('PRECHECKS');
    if (!slot) return { status: 'Blocked', summary: 'PRECHECKS knowledge slot is not bound', actions: [{ title: 'Bind PRECHECKS', reason: 'F0.7 requires approved PRECHECKS knowledge', owner: 'developer', instruction: 'Add a PRECHECKS block to knowledge/*.md, then sbu knowledge propose, approve, sbu knowledge lock', verification: 'sbu knowledge status shows PRECHECKS locked', blocking: true }] };
    await ctx.artifact('prechecks.json', slot);
    const { outcome, approvals } = await awaitApprovals(ctx, slot.items.map((i) => ({ kind: 'prechecks' as const, ref: `${ctx.key}/F0.7/${i.id}`, title: `Precheck ${i.id}: ${i.text}`, required: i.evidence ? [{ name: 'evidence', description: 'link or reference proving the precheck' }] : undefined })));
    return outcome ?? passed(`${approvals.length} precheck(s) approved`, { items: slot.items.map((i) => i.id) });
  },
};

const F0_8: StepExecutor = {
  id: 'F0.8', async run(ctx) {
    const inputs = needInputs(ctx);
    const inventory = await ctx.evidence.artifact<Inventory>(ctx.key, 'F0.4', 'inventory.json');
    const facts = projectFacts(ctx.policy, inputs, inventory);
    let plan: UpgradePlan;
    try { plan = compilePlan({ ctx: { policy: ctx.policy, inputs, inventory, knowledge: ctx.knowledge, facts }, runbook: ctx.runbook, registry: ctx.registry, now: ctx.now }); }
    catch (e) {
      const problems = ((e as { details?: string[] }).details) ?? [(e as Error).message];
      await ctx.artifact('plan-problems.json', { problems });
      return { status: 'Blocked', summary: `plan cannot be compiled (${problems.length} problem(s))`, data: { problems }, actions: problems.map((p) => ({ title: p, reason: 'PLAN_INVALID', owner: 'developer', instruction: /policy/.test(p) ? 'Fill the approved value in policy.yaml (never a guessed version)' : /knowledge/.test(p) ? 'Approve and lock the knowledge slot (sbu knowledge propose/approve/lock)' : 'Resolve the input and run sbu run', verification: 'F0.8 compiles the plan', blocking: true })) };
    }
    // recipe discovery and pin resolution (read-only Maven calls)
    const problems: string[] = [];
    const discovered: Record<string, boolean> = {};
    for (const j of plan.jumps) {
      const res = await ctx.maven.run([`org.openrewrite.maven:rewrite-maven-plugin:${ctx.policy.policy.tools.rewrite.plugin}:discover`, `-Drewrite.recipeArtifactCoordinates=${j.recipeArtifacts.join(',')}`, '-Drewrite.recursion=0'], { jdk: j.java.rewriteJdk, signal: ctx.signal, timeoutMs: 900000 });
      const logPath = await ctx.log(`discover-${j.id}.log`, res.stdout + res.stderr);
      if (res.code !== 0) {
        discovered[j.recipe] = false;
        const why = (res.stdout + res.stderr).split(/\r?\n/).map((l) => l.trim()).find((l) => /^\[ERROR\]\s*\S/.test(l))?.replace(/^\[ERROR\]\s*/, '').slice(0, 300) ?? res.error ?? `exit ${res.code}`;
        problems.push(`rewrite:discover failed for ${j.key} with ${j.recipeArtifacts.join(', ')}: ${why} (log ${logPath})`);
        continue;
      }
      const missing = splitRecipes(j.recipe).filter((r) => !new RegExp(`(^|[^\\w.])${r.replace(/\./g, '\\.')}(?![\\w])`, 'm').test(res.stdout));
      discovered[j.recipe] = missing.length === 0;
      if (missing.length) {
        const alt = recipeAlternative(res.stdout, j.to);
        problems.push(`recipe ${missing.join(',')} not discoverable with ${j.recipeArtifacts.join(',')} (${j.key})${alt ? `; available instead: ${alt}` : ''}`);
      }
    }
    const pins: { artifact: string; resolved: boolean }[] = [];
    const resolvePin = async (artifact: string, jdk?: number) => {
      const res = await ctx.maven.run(['org.apache.maven.plugins:maven-dependency-plugin:3.8.1:get', `-Dartifact=${artifact}`, '-Dtransitive=false'], { jdk, signal: ctx.signal, timeoutMs: 600000 });
      pins.push({ artifact, resolved: res.code === 0 });
      if (res.code !== 0) problems.push(`pin ${artifact} could not be resolved from the configured repositories`);
    };
    for (const j of plan.jumps) {
      await resolvePin(`${BOOT_BOM}:${j.toPin}:pom`, inputs.java.current);
      if (j.cloud) await resolvePin(`${CLOUD_BOM}:${j.cloud.version}:pom`, inputs.java.current);
    }
    // Enterprise parent: the approved parent pin of every jump must bring exactly the policy Boot pin,
    // otherwise F4 would align the project to another Boot version and G4.3 would fail late.
    const corporate: { jump: string; parent: string; pin: string; boot?: string; chain: string[] }[] = [];
    const ent = inputs.boot.source === 'enterprise-parent' ? ctx.knowledge.get<{ parent?: { ga: string; pins?: Record<string, string> } }>('ENT_LIB_PINS') : undefined;
    if (ent?.parent?.ga) {
      for (const j of plan.jumps) {
        const pin = ent.parent.pins?.[j.to];
        if (!pin) { problems.push(`ENT_LIB_PINS has no ${ent.parent.ga} version for Boot ${j.to}`); continue; }
        const r = await bootVersionOfParent(ctx, ent.parent.ga, pin, inputs.java.current);
        corporate.push({ jump: j.key, parent: ent.parent.ga, pin, boot: r.boot, chain: r.chain });
        if (r.error) problems.push(`company parent ${ent.parent.ga}:${pin} for Spring Boot ${j.toPin}: ${r.error} (it must be published in your Maven repositories before this target can be used)`);
        else if (r.boot !== j.toPin) problems.push(`enterprise parent ${ent.parent.ga}:${pin} (ENT_LIB_PINS ${j.to}) brings Spring Boot ${r.boot}, but the policy pin for ${j.to} is ${j.toPin}: align ENT_LIB_PINS or boot.pins.${j.to}`);
      }
    }
    await ctx.artifact('upgrade-plan.json', plan);
    await ctx.artifact('pin-resolution.json', { discovered, pins, corporate });
    if (problems.length) return { status: 'Blocked', summary: `plan validation failed: ${problems.join('; ')}`, data: { problems }, actions: problems.map((p) => ({ title: p, reason: 'F0.8 recipe/pin validation', owner: 'developer', instruction: 'Fix the policy pin/recipe or repository access, then sbu run', verification: 'F0.8 resolves recipes and pins', blocking: true })) };
    const summary = plan.jumps.map((j) => `${j.id} ${j.key} (Boot ${j.toPin}, Java ${j.java.before}→${j.java.after}${j.cloud ? `, Cloud ${j.cloud.version}` : ''})`).join('; ');
    const { outcome } = await awaitApproval(ctx, { kind: 'plan', ref: `${ctx.key}/F0.8`, fingerprint: plan.planHash, title: `Approve upgrade plan ${plan.current.version} → ${plan.target.pin}: ${summary}`, details: `planHash ${plan.planHash}\nwarnings: ${plan.slots.warnings.join('; ') || 'none'}` }, { planHash: plan.planHash, jumps: plan.jumps.length });
    if (outcome) return outcome;
    await ctx.fs.writeJson(PATHS.planLock, plan);
    await ctx.fs.writeJson(PATHS.policyLock, { path: path.isAbsolute(ctx.policy.path) ? path.relative(ctx.fs.root, ctx.policy.path) || ctx.policy.path : ctx.policy.path, hash: ctx.policy.hash, lockedAt: ctx.now().toISOString() });
    if (!ctx.fs.exists(PATHS.knowledgeLock)) await ctx.fs.writeJson(PATHS.knowledgeLock, { version: 1, sources: {}, bindings: [], lockedAt: ctx.now().toISOString() });
    return passed(`plan approved and locked: ${summary}`, { planHash: plan.planHash, jumps: plan.jumps.map((j) => j.key), warnings: plan.slots.warnings });
  },
};

export const F0_EXECUTORS: StepExecutor[] = [F0_1, F0_2, F0_3, F0_4, F0_5, F0_6, F0_7, F0_8];
