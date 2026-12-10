import { PATHS } from '../engine/paths.js';
import { buildReport } from '../report/build.js';
import { renderPr, writeReport } from '../report/reporter.js';
import { validateReport, type UpgradeReport } from '../report/schema.js';
import { hashOf } from '../util/hash.js';
import type { StepContext, StepExecutor } from './context.js';
import { awaitApproval, awaitApprovals, failed, lifecycleOutcome, passed, runLifecycle } from './common.js';

const report = (ctx: StepContext) => buildReport({ fs: ctx.fs, evidence: ctx.evidence, approvals: ctx.approvals, policy: ctx.policy, runbook: ctx.runbook, now: ctx.now });

export function templateNarrative(r: UpgradeReport): string {
  const t = r.validation.latestTests;
  return `Spring Boot was upgraded from ${r.source?.version ?? '?'} to ${r.target?.pin ?? r.target?.minor ?? '?'} through ${r.jumps.length} policy jump(s) (${r.jumps.map((j) => j.key).join(', ')}). ` +
    `${r.phases.filter((p) => p.status === 'Passed').length} phase(s) passed their gates. ` + (t ? `The final verify ran ${t.total} test(s) with ${t.failures} failure(s) and ${t.errors} error(s). ` : '') +
    `${r.approvals.approved} human approval(s) were recorded; ${r.developerActions.length} developer action(s) remain.`;
}

const F8_1: StepExecutor = {
  id: 'F8.1', async run(ctx) {
    const r = await report(ctx);
    try { await writeReport(ctx.fs, r); } catch (e) { return failed((e as Error).message, { valid: false }); }
    await ctx.artifact('report.json', { valid: true, result: r.result, actions: r.developerActions.length, files: [PATHS.reportJson, PATHS.reportMd, PATHS.todo, PATHS.actions, PATHS.pr] });
    return passed(`schema-valid report written (${r.developerActions.length} developer action(s))`, { valid: true });
  },
};

const F8_2: StepExecutor = {
  id: 'F8.2', async run(ctx) {
    const r = await report(ctx);
    const template = templateNarrative(r);
    let text = template;
    let source = 'template';
    let issues: string[] = [];
    if (!ctx.args.template) {
      try {
        const facts = JSON.stringify({ source: r.source, target: r.target, jumps: r.jumps, phases: r.phases.map((p) => ({ key: p.key, status: p.status })), validation: r.validation, actions: r.developerActions.map((a) => a.title), approvals: r.approvals.approved });
        const res = await ctx.llm.run<{ text: string }>({
          slot: 'report.narrative', phaseKey: ctx.key, tier: 'small', system: 'Write a factual 4-6 sentence summary of a Spring Boot upgrade from the given JSON only. JSON output.',
          prompt: `Facts:\n${facts}\nReply {"text":"..."}`, validate: (v) => typeof (v as { text?: unknown })?.text === 'string' ? [] : ['text required'],
          semantic: (v) => [...v.text.matchAll(/\b\d+\.\d+(?:\.\d+)?\b/g)].map((m) => m[0]).filter((num) => !facts.includes(num)).map((n) => `ungrounded number ${n}`), signal: ctx.signal,
        });
        if (res.ok && res.value) { text = res.value.text; source = 'model'; } else issues = res.issues;
      } catch (e) { issues = [(e as Error).message]; }
    }
    await ctx.artifact('narrative.json', { source, text, fallbackReason: issues });
    return passed(`narrative from ${source}${issues.length ? ` (fallback: ${issues[0]})` : ''}`, { source });
  },
};

const F8_3: StepExecutor = {
  id: 'F8.3', async run(ctx) {
    const r = await report(ctx);
    const open = r.developerActions.filter((a) => !a.blocking && !a.phaseKey.endsWith('/F8'));
    await ctx.artifact('followups.json', { drafts: open.map((a) => ({ title: a.title, owner: a.owner, location: a.location, instruction: a.instruction, verification: a.verification })) });
    if (!open.length) return passed('no open manual items need follow-up', { followups: 0 });
    const { outcome, approvals } = await awaitApprovals(ctx, open.map((a) => ({ kind: 'followup' as const, ref: `${ctx.key}/F8.3/${a.id}`, title: `Follow-up for ${a.phaseKey}${a.stepId ? ` ${a.stepId}` : ''}: ${a.title}`, details: `${a.reason}\n${a.instruction}`, required: [{ name: 'ticket', description: 'ticket/issue reference (the agent does not open tickets)' }] })));
    return outcome ?? passed(`${approvals.length} follow-up reference(s) recorded`, { followups: approvals.length, tickets: approvals.map((a) => a.data?.ticket) });
  },
};

const F8_4: StepExecutor = {
  id: 'F8.4', async run(ctx) {
    const docs = ctx.knowledge.get<{ tasks: { id: string; text: string }[] }>('DOCS');
    if (!docs) return { status: 'Blocked', summary: 'DOCS knowledge slot is not bound', actions: [{ title: 'Bind DOCS', reason: 'F8.4 needs documentation/notification tasks', owner: 'developer', instruction: 'Approve and lock a DOCS block with tasks', verification: 'sbu knowledge status', blocking: true }] };
    const { outcome, approvals } = await awaitApprovals(ctx, docs.tasks.map((t) => ({ kind: 'docs' as const, ref: `${ctx.key}/F8.4/${t.id}`, title: `DOCS ${t.id}: ${t.text}`, required: [{ name: 'evidence', description: 'link/reference showing the task is done' }] })));
    await ctx.artifact('docs.json', { tasks: docs.tasks, approvals: approvals.map((a) => ({ id: a.id, status: a.status, evidence: a.data?.evidence })) });
    return outcome ?? passed(`${docs.tasks.length} DOCS task(s) complete`, { tasks: docs.tasks.length, complete: true });
  },
};

const F8_5: StepExecutor = {
  id: 'F8.5', async run(ctx) {
    const base = ctx.state.baseSha;
    const tree = await ctx.git.treeHash();
    const files = base ? await ctx.git.changedFiles(base) : [];
    const d = await runLifecycle(ctx, ['clean', 'verify'], { jdk: ctx.args.jdk as number, output: 'review-verify.json' });
    const verify = lifecycleOutcome(d, 'final review verify', { success: d.success });
    if (verify.status === 'Failed') return verify;
    const pkg = { baseSha: base, tree, files, verify: { success: d.success, tests: d.tests.totals } };
    await ctx.artifact('review.json', pkg);
    if (!d.success || d.tests.totals.failures + d.tests.totals.errors > 0) return { status: 'Blocked', summary: 'final verify is not green; fix before review', data: pkg, actions: [{ title: 'Final verify failed', reason: `exit ${d.exitCode}, failures ${d.tests.totals.failures}, errors ${d.tests.totals.errors}`, owner: 'developer', instruction: 'Fix the build on the work branch and sbu run', verification: 'F8.5 clean verify green', blocking: true }] };
    const { outcome, approval } = await awaitApproval(ctx, { kind: 'review', ref: `${ctx.key}/F8.5`, fingerprint: tree, title: `Review the upgrade diff (${files.length} file(s) changed since ${base?.slice(0, 8)}); tree ${tree.slice(0, 12)}`, details: files.join('\n') }, pkg);
    return outcome ?? passed(`review approved by ${approval.decidedBy} for tree ${tree.slice(0, 12)}`, { ...pkg, approvalId: approval.id, fingerprint: tree });
  },
};

const F8_6: StepExecutor = {
  id: 'F8.6', async run(ctx) {
    const checks: Record<string, boolean> = {};
    checks.cleanTree = (await ctx.git.dirty()).length === 0;
    const plan = ctx.plan!;
    checks.phasesComplete = plan.phases.filter((p) => p.phase !== 'F8').every((p) => ['Passed', 'NotApplicable'].includes(ctx.state.phases[p.key]?.status ?? (p.applicable ? 'Pending' : 'NotApplicable')));
    const r = await report(ctx);
    checks.reportValid = validateReport(r).length === 0;
    checks.noBlockersOutsideF8 = !r.developerActions.some((a) => a.blocking && !a.phaseKey.endsWith('/F8'));
    const review = await ctx.stepData<{ fingerprint?: string }>('F8.5');
    checks.reviewCurrent = !!review?.fingerprint && review.fingerprint === (await ctx.git.treeHash());
    await ctx.fs.write(PATHS.pr, renderPr(r));
    await ctx.artifact('completion.json', { checks, at: ctx.now().toISOString(), hash: hashOf(checks) });
    const failedChecks = Object.entries(checks).filter(([, v]) => !v).map(([k]) => k);
    if (failedChecks.length) return { status: 'Blocked', summary: `completion checks failed: ${failedChecks.join(', ')}`, data: { checks }, actions: failedChecks.map((c) => ({ title: `Completion check ${c} failed`, reason: 'F8.6', owner: 'developer', instruction: c === 'reviewCurrent' ? 'Code changed after review: restart F8 review (sbu run re-requests review)' : 'Resolve and run sbu run', verification: 'F8.6 passes', blocking: true })) };
    return passed('all completion checks passed; push/PR remain developer actions', { checks });
  },
};

export const F8_EXECUTORS: StepExecutor[] = [F8_1, F8_2, F8_3, F8_4, F8_5, F8_6];
