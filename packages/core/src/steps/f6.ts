import { hashOf } from '../util/hash.js';
import { logSignatures } from '../node/app.js';
import type { StepContext, StepExecutor } from './context.js';
import { awaitApproval, awaitApprovals, failed, lifecycleOutcome, notApplicable, passed, repo, runLifecycle, savePom } from './common.js';
import { modelFix } from './llm-fix.js';
import { smokeSelection } from '../knowledge/drafts.js';

/** First lines that say why Maven failed (outside test results), for the step summary and evidence. */
function buildErrorLines(log: string): string[] {
  const lines = log.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const errs = lines.filter((l) => /^\[ERROR\]/.test(l) && !/^\[ERROR\]\s*(->|$|Re-run|To see|For more|Help 1)/.test(l)).map((l) => l.replace(/^\[ERROR\]\s*/, ''));
  if (errs.length) return errs.slice(0, 5).map((l) => l.slice(0, 300));
  // No Maven output at all, e.g. the shell refused the command ("The command line is too long.")
  return lines.slice(-3).map((l) => l.slice(0, 300));
}
import type { TestCase } from './maven.js';
import { dependencyTrees } from './f0.js';
import { MIGRATOR } from './f1.js';
import { migratorReport, startApp } from './runtime.js';

async function testsF6(ctx: StepContext): Promise<{ cases: TestCase[]; totals: Record<string, number> } | undefined> {
  return ctx.evidence.artifact(ctx.key, 'F6.1', 'tests-F6.json').then((x) => (x as { tests?: { cases: TestCase[]; totals: Record<string, number> } } | undefined)?.tests);
}

const F6_1: StepExecutor = {
  id: 'F6.1', async run(ctx) {
    const rerun = Number(ctx.args.rerun ?? 0);
    const d = await runLifecycle(ctx, ['clean', 'verify'], { jdk: ctx.args.jdk as number, extra: rerun ? [`-Dsurefire.rerunFailingTestsCount=${rerun}`, `-Dfailsafe.rerunFailingTestsCount=${rerun}`] : [], output: 'tests-F6.json' });
    return lifecycleOutcome(d, 'jump clean verify', { success: d.success, exitCode: d.exitCode, timedOut: d.timedOut, tests: d.tests.totals, flaky: d.tests.cases.filter((c) => c.outcome === 'flaky').map((c) => c.id) });
  },
};

export function classifyFailure(c: TestCase): string {
  const m = `${c.message ?? ''}\n${c.stack ?? ''}`;
  if (c.outcome === 'flaky') return 'flaky';
  if (/NoSuchMethodError|NoClassDefFoundError|ClassNotFoundException|NoSuchFieldError|AbstractMethodError/.test(m)) return 'classpath';
  if (/javax\.|jakarta\./.test(m) && /ClassNotFound|cannot be cast|NoClassDef/.test(m)) return 'jakarta';
  if (/BeanCreationException|UnsatisfiedDependencyException|ApplicationContext|NoSuchBeanDefinition|BeanDefinitionOverride/.test(m)) return 'context';
  if (/ConfigurationProperties|BindException|Failed to bind properties/.test(m)) return 'configuration';
  if (/AssertionError|AssertionFailedError|expected:|ComparisonFailure/.test(m)) return 'assertion';
  if (/Timeout|timed out/i.test(m)) return 'timeout';
  if (/SQL|Hibernate|JDBC|DataAccess/.test(m)) return 'persistence';
  if (/40[134]|Forbidden|Unauthorized|AccessDenied/.test(m)) return 'security';
  return 'unclassified';
}

const F6_2: StepExecutor = {
  id: 'F6.2', async run(ctx) {
    const t = await testsF6(ctx);
    const failing = (t?.cases ?? []).filter((c) => c.outcome === 'failed' || c.outcome === 'error' || c.outcome === 'flaky');
    const classes = failing.map((c) => ({ id: c.id, outcome: c.outcome, class: classifyFailure(c), message: c.message }));
    await ctx.artifact('failure-classes.json', { classes });
    const by = classes.reduce<Record<string, number>>((a, c) => { a[c.class] = (a[c.class] ?? 0) + 1; return a; }, {});
    return passed(`${classes.length} failure(s) classified: ${Object.entries(by).map(([k, v]) => `${k}=${v}`).join(', ') || 'none'}`, { byClass: by, unclassified: by.unclassified ?? 0 });
  },
};

const F6_3: StepExecutor = {
  id: 'F6.3', async run(ctx) {
    const classes = (await ctx.evidence.artifact<{ classes: { id: string; class: string; message?: string }[] }>(ctx.key, 'F6.2', 'failure-classes.json'))?.classes ?? [];
    const un = classes.filter((c) => c.class === 'unclassified');
    if (!un.length) return notApplicable('no unclassified failures');
    const res = await ctx.llm.run<{ items: { id: string; class: string; rationale: string }[] }>({
      slot: 'test.triage', phaseKey: ctx.key, tier: 'small', system: 'Classify Java test failures after a Spring Boot upgrade. JSON only.',
      prompt: `Failures:\n${un.map((u) => `${u.id}: ${u.message ?? ''}`).join('\n').slice(0, 20000)}\nReply {"items":[{"id","class","rationale"}]}`,
      validate: (v) => { const x = v as { items?: unknown[] }; return Array.isArray(x?.items) ? [] : ['items[] required']; },
      semantic: (v) => v.items.filter((i) => !un.some((u) => u.id === i.id)).map((i) => `unknown test id ${i.id}`), signal: ctx.signal,
    });
    await ctx.artifact('test-triage.json', { reportOnly: true, ok: res.ok, issues: res.issues, suggestions: res.value?.items ?? [] });
    return passed(`report-only triage for ${un.length} unclassified failure(s) (does not change classification or gates)`, { suggestions: res.value?.items.length ?? 0 });
  },
};

const F6_4: StepExecutor = { id: 'F6.4', run: (ctx) => modelFix(ctx, 'test', ctx.args.jdk as number, 'llm-test-fix.json') };

const F6_5: StepExecutor = {
  id: 'F6.5', async run(ctx) {
    const base = (await ctx.evidence.artifact<{ cases: TestCase[] }>('J0/F0', 'F0.5', 'tests-baseline.json'))?.cases ?? [];
    const cur = (await testsF6(ctx))?.cases ?? [];
    const bm = new Map(base.map((c) => [c.id, c]));
    const cm = new Map(cur.map((c) => [c.id, c]));
    const missing = base.filter((c) => !cm.has(c.id)).map((c) => c.id);
    const added = cur.filter((c) => !bm.has(c.id)).map((c) => c.id);
    const newlySkipped = cur.filter((c) => c.outcome === 'skipped' && bm.get(c.id) && bm.get(c.id)!.outcome !== 'skipped').map((c) => c.id);
    const changed = cur.filter((c) => bm.get(c.id) && bm.get(c.id)!.outcome !== c.outcome && c.outcome !== 'skipped').map((c) => ({ id: c.id, from: bm.get(c.id)!.outcome, to: c.outcome }));
    const diff = { baseline: base.length, current: cur.length, missing, added, newlySkipped, changed };
    await ctx.artifact('tests-diff.json', diff);
    if (!missing.length && !newlySkipped.length) return passed(`tests: ${base.length} → ${cur.length}, none missing or newly skipped`, diff);
    const { outcome, approval } = await awaitApproval(ctx, { kind: 'exception', ref: `${ctx.key}/F6.5`, fingerprint: hashOf({ missing, newlySkipped }), title: `Explain ${missing.length} missing and ${newlySkipped.length} newly skipped test(s): ${[...missing, ...newlySkipped].slice(0, 5).join(', ')}`, required: [{ name: 'explanation', description: 'why each test is gone/skipped (R8: no test weakening)' }] }, diff);
    return outcome ?? passed('missing/skipped tests explained and approved', { ...diff, approvalId: approval.id });
  },
};

const F6_6: StepExecutor = {
  id: 'F6.6', async run(ctx) {
    if (ctx.args.manual) {
      const { outcome, approval } = await awaitApproval(ctx, { kind: 'evidence', ref: `${ctx.key}/F6.6`, title: `Manual startup evidence for ${ctx.jump?.key} with Java ${ctx.args.jdk} (IN-11: no local startup)`, required: [{ name: 'startupLog', description: 'link/reference to a startup log with health UP' }] });
      if (outcome) return outcome;
      await ctx.artifact('startup-jump.json', { manual: true, approvalId: approval.id, evidence: approval.data?.startupLog });
      return passed('manual startup evidence approved', { manual: true, healthy: true });
    }
    const res = await startApp(ctx, ctx.args, 'jump');
    const signatures = logSignatures(res.log);
    await ctx.artifact('startup-jump.json', { healthy: res.healthy, status: res.status, startupMs: res.startupMs, signatures, migrator: migratorReport(res.log), error: res.error });
    return passed(`startup ${res.healthy ? 'healthy' : `NOT healthy (${res.error ?? res.status})`} in ${res.startupMs} ms`, { healthy: res.healthy, startupMs: res.startupMs, migratorItems: migratorReport(res.log).length });
  },
};

const F6_7: StepExecutor = {
  id: 'F6.7', async run(ctx) {
    const base = (await ctx.evidence.artifact<{ signatures: { level: string; signature: string }[] }>('J0/F0', 'F0.6', 'startup-baseline.json'))?.signatures ?? [];
    const cur = (await ctx.evidence.artifact<{ signatures: { level: string; signature: string }[] }>(ctx.key, 'F6.6', 'startup-jump.json'))?.signatures ?? [];
    const key = (s: { level: string; signature: string }) => `${s.level}|${s.signature}`;
    const bs = new Set(base.map(key));
    const added = cur.filter((s) => !bs.has(key(s)));
    await ctx.artifact('log-diff.json', { added, removed: base.filter((s) => !cur.some((c) => key(c) === key(s))) });
    if (!added.length) return passed('no new WARN/ERROR log signatures', { added: 0 });
    const { outcome, approval } = await awaitApproval(ctx, { kind: 'exception', ref: `${ctx.key}/F6.7`, fingerprint: hashOf(added), title: `Approve ${added.length} new WARN/ERROR log signature(s): ${added.slice(0, 3).map((a) => a.signature.slice(0, 60)).join(' | ')}`, details: added.map((a) => `${a.level} ${a.signature}`).join('\n'), required: [{ name: 'justification', description: 'why each new signature is acceptable' }] }, { added: added.length });
    return outcome ?? passed(`${added.length} new log signature(s) approved`, { added: added.length, approvalId: approval.id });
  },
};

const F6_8: StepExecutor = {
  id: 'F6.8', async run(ctx) {
    const startup = await ctx.evidence.artifact<{ migrator?: { key: string; replacement?: string }[]; manual?: boolean }>(ctx.key, 'F6.6', 'startup-jump.json');
    const items = startup?.migrator ?? [];
    if (items.length) return { status: 'Blocked', summary: `properties migrator still reports ${items.length} key(s)`, data: { items }, actions: items.map((i) => ({ title: `Rename property ${i.key}${i.replacement ? ` -> ${i.replacement}` : ''}`, reason: 'spring-boot-properties-migrator report must be empty before removal', owner: 'developer', instruction: 'Rename the key in application properties/YAML (and external config), then sbu run', verification: 'F6.6/F6.8 migrator report empty', blocking: true })) };
    const removed: string[] = [];
    for (const pom of (await repo(ctx)).poms) {
      const d = pom.findDependency(MIGRATOR.groupId, MIGRATOR.artifactId);
      if (d) { await savePom(ctx, pom.removeDependency(d)); removed.push(pom.path); }
    }
    let finalHealthy: boolean | undefined;
    if (ctx.args.startup) {
      const res = await startApp(ctx, ctx.args, 'final');
      finalHealthy = res.healthy;
      await ctx.fs.write(`${ctx.evidence.dir(ctx.key, 'F6.8')}/startup-final.log`, res.log.slice(-200000));
    }
    await ctx.artifact('migrator-cleanup.json', { reportEmpty: true, removed, finalHealthy, manualStartup: !!startup?.manual });
    if (finalHealthy === false) return failed('application did not start after migrator removal', { removed });
    return passed(`migrator report empty; migrator removed from ${removed.length} POM(s)`, { reportEmpty: true, removed, finalHealthy }, { commitKind: 'automation' });
  },
};

const F6_9: StepExecutor = {
  id: 'F6.9', async run(ctx) {
    const slot = ctx.knowledge.get<{ tests?: string[]; groups?: string[]; profile?: string }>('SMOKE_SUITE', { from: ctx.jump?.from, to: ctx.jump?.to });
    if (!slot) return { status: 'Blocked', summary: 'SMOKE_SUITE knowledge slot is not bound', actions: [{ title: 'Bind SMOKE_SUITE', reason: 'F6.9 runs the approved smoke/contract suite', owner: 'developer', instruction: 'Approve and lock a SMOKE_SUITE knowledge block (tests/groups/profile)', verification: 'sbu knowledge status', blocking: true }] };
    const extra = ['-Dsurefire.failIfNoSpecifiedTests=false', '-Dfailsafe.failIfNoSpecifiedTests=false'];
    // A long class list does not fit on a Windows command line (cmd.exe stops at 8191 characters).
    const sel = smokeSelection(slot.tests);
    if (sel.tests) extra.push(`-Dtest=${sel.tests.join(',')}`, `-Dit.test=${sel.tests.join(',')}`);
    if (slot.groups?.length) extra.push(`-Dgroups=${slot.groups.join(',')}`);
    if (slot.profile) extra.push(`-P${slot.profile}`);
    const d = await runLifecycle(ctx, ['verify'], { jdk: ctx.args.jdk as number, extra });
    const selection = sel.mode === 'list' ? `${sel.tests!.length} test class(es)` : sel.mode === 'patterns' ? `${slot.tests!.length} classes as ${sel.tests!.length} name pattern(s)` : 'whole test suite';
    const smoke = { slot, selection: { mode: sel.mode, tests: sel.tests }, success: d.success, timedOut: d.timedOut, exitCode: d.exitCode, totals: d.tests.totals, failed: d.tests.cases.filter((c) => c.outcome === 'failed' || c.outcome === 'error').map((c) => c.id), buildErrors: d.success ? [] : buildErrorLines(d.log) };
    await ctx.artifact('smoke.json', smoke);
    const out = lifecycleOutcome(d, `smoke suite (${selection})`, { success: d.success, tests: d.tests.totals, executed: d.tests.totals.total, selection: sel.mode, reason: d.success ? undefined : smoke.buildErrors[0] });
    if (!d.success && smoke.buildErrors.length && out.status === 'Passed') out.summary += `: ${smoke.buildErrors[0]}`;
    return out;
  },
};

const F6_10: StepExecutor = {
  id: 'F6.10', async run(ctx) {
    const t = await dependencyTrees(ctx, ctx.args.jdk as number);
    if (!t.ok) return failed('final dependency tree could not be resolved', { log: t.log });
    const before = (await ctx.evidence.artifact<{ modules: Record<string, { ga: string; version: string }[]> }>('J0/F0', 'F0.3', 'deps-before.json'))?.modules ?? {};
    const flat = (m: Record<string, { ga: string; version: string }[]>) => { const out = new Map<string, string>(); for (const l of Object.values(m)) for (const d of l) out.set(d.ga, d.version); return out; };
    const b = flat(before);
    const a = flat(t.modules);
    const diff = {
      added: [...a].filter(([k]) => !b.has(k)).map(([ga, version]) => ({ ga, version })),
      removed: [...b].filter(([k]) => !a.has(k)).map(([ga, version]) => ({ ga, version })),
      changed: [...a].filter(([k, v]) => b.has(k) && b.get(k) !== v).map(([ga, version]) => ({ ga, from: b.get(ga), to: version })),
    };
    const flaky = (await ctx.stepData<{ flaky?: string[] }>('F6.1'))?.flaky ?? [];
    await ctx.artifact('deps-diff.json', { ...diff, flakyTests: flaky });
    return passed(`dependency diff: +${diff.added.length} -${diff.removed.length} ~${diff.changed.length}`, { added: diff.added.length, removed: diff.removed.length, changed: diff.changed.length, flakyTests: flaky });
  },
};

const F6_11: StepExecutor = {
  id: 'F6.11', async run(ctx) {
    const perf = ctx.knowledge.get<{ startupMsMax?: number; manual?: string[] }>('PERF', { from: ctx.jump?.from, to: ctx.jump?.to })!;
    const startup = await ctx.stepData<{ startupMs?: number }>('F6.6');
    const measurements: Record<string, unknown> = { startupMs: startup?.startupMs };
    const breaches: string[] = [];
    if (perf.startupMsMax && startup?.startupMs !== undefined && startup.startupMs > perf.startupMsMax) breaches.push(`startup ${startup.startupMs} ms > ${perf.startupMsMax} ms`);
    const manual = perf.manual ?? [];
    const { outcome, approvals } = await awaitApprovals(ctx, manual.map((m) => ({ kind: 'evidence' as const, ref: `${ctx.key}/F6.11/${m}`, title: `PERF evidence: ${m}`, required: [{ name: 'measurement', description: `measured value for ${m}` }] })));
    await ctx.artifact('perf.json', { thresholds: perf, measurements, breaches, manual: approvals.map((a) => ({ id: a.id, status: a.status, data: a.data })) });
    if (outcome) return outcome;
    return passed(breaches.length ? `PERF threshold breached: ${breaches.join('; ')}` : 'PERF within thresholds', { breaches, withinThresholds: breaches.length === 0 });
  },
};

export const F6_EXECUTORS: StepExecutor[] = [F6_1, F6_2, F6_3, F6_4, F6_5, F6_6, F6_7, F6_8, F6_9, F6_10, F6_11];
