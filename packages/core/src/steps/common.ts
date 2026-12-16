import type { Approval, ApprovalKind, ApprovalRequest } from '../approvals.js';
import type { Policy } from '../policy/types.js';
import { SbuError } from '../errors.js';
import type { StepOutcome } from '../engine/types.js';
import { collectRepoFiles } from '../pom/reactor.js';
import { PomFile } from '../pom/pom-file.js';
import { bootRefOf, enterpriseParentsOf } from '../pom/boot.js';
import type { StepContext } from './context.js';
import { lifecycleEvidence, type LifecycleData } from './maven.js';

export function arg<T>(ctx: StepContext, name: string): T {
  const v = ctx.args[name];
  if (v === undefined) throw new SbuError('INTERNAL', `${ctx.step.id}: compiled argument "${name}" missing`);
  return v as T;
}
export function needJump(ctx: StepContext) { if (!ctx.jump) throw new SbuError('INTERNAL', `${ctx.step.id} requires a jump`); return ctx.jump; }
export function needInputs(ctx: StepContext) { if (!ctx.inputs) throw new SbuError('INTERNAL', `${ctx.step.id} requires resolved inputs (F0.2)`); return ctx.inputs; }
export function needPlan(ctx: StepContext) { if (!ctx.plan) throw new SbuError('INTERNAL', `${ctx.step.id} requires the plan`); return ctx.plan; }

export const passed = (summary: string, data?: Record<string, unknown>, extra: Partial<StepOutcome> = {}): StepOutcome => ({ status: 'Passed', summary, data, ...extra });
export const failed = (summary: string, data?: Record<string, unknown>, actions: StepOutcome['actions'] = []): StepOutcome => ({ status: 'Failed', summary, data, actions });
export const notApplicable = (summary: string, data?: Record<string, unknown>): StepOutcome => ({ status: 'NotApplicable', summary, data });

export function approveAction(a: Approval, verification = 'approval recorded'): NonNullable<StepOutcome['actions']>[number] {
  const fields = a.required?.length ? ` --field ${a.required.map((f) => `${f.name}=<${f.description}>`).join(' --field ')}` : '';
  return { title: a.title, reason: 'human decision required', owner: 'developer', instruction: `Review and run: sbu approve ${a.id}${fields} (or --reject --note "<why>")`, verification, blocking: true, approvalId: a.id };
}

/** Identity recorded for approvals the policy gives (approvals.auto). */
export const POLICY_DECIDER = 'policy (deterministic)';

/** True when the policy records this kind of approval itself instead of waiting for the developer. */
export function autoApproves(policy: Policy, kind: ApprovalKind): boolean {
  return policy.approvals?.auto === true && !(policy.approvals.human ?? []).includes(kind);
}

/**
 * Request approvals; returns a Blocked/Failed outcome when any is pending/rejected, otherwise undefined.
 * With approvals.auto, a new pending request is recorded as approved by the policy (its required fields say so);
 * only the kinds in approvals.human wait for a developer decision. A rejection is never overridden.
 */
export async function awaitApprovals(ctx: StepContext, reqs: ApprovalRequest[], data?: Record<string, unknown>): Promise<{ outcome?: StepOutcome; approvals: Approval[] }> {
  const approvals: Approval[] = [];
  for (const r of reqs) {
    let a = await ctx.approvals.request(r);
    const fields = a.required ?? [];
    if (a.status === 'pending' && autoApproves(ctx.policy.policy, a.kind) && fields.every((f) => !f.pattern)) {
      a = await ctx.approvals.decide(a.id, 'approved', { by: POLICY_DECIDER, note: 'recorded by the policy (approvals.auto)', data: Object.fromEntries(fields.map((f) => [f.name, `policy: ${f.description}`])) });
    }
    approvals.push(a);
  }
  const rejected = approvals.filter((a) => a.status === 'rejected');
  if (rejected.length) return { approvals, outcome: failed(`rejected: ${rejected.map((a) => `${a.title} (${a.note ?? ''})`).join('; ')}`, { ...data, approvals: approvals.map(summaryOf) }, rejected.map((a) => ({ title: `Rejected: ${a.title}`, reason: a.note ?? 'rejected', owner: 'developer', instruction: 'Resolve the reason for rejection, then restart the phase with sbu restart', verification: 'phase restarted', blocking: true, approvalId: a.id }))) };
  const pending = approvals.filter((a) => a.status === 'pending');
  if (pending.length) return { approvals, outcome: { status: 'Blocked', summary: `waiting for ${pending.length} approval(s)`, data: { ...data, approvals: approvals.map(summaryOf) }, actions: pending.map((a) => approveAction(a)) } };
  return { approvals };
}

export const awaitApproval = async (ctx: StepContext, req: ApprovalRequest, data?: Record<string, unknown>) => {
  const r = await awaitApprovals(ctx, [req], data);
  return { outcome: r.outcome, approval: r.approvals[0]! };
};

export function summaryOf(a: Approval) { return { id: a.id, kind: a.kind, status: a.status, decidedBy: a.decidedBy, decidedAt: a.decidedAt, note: a.note, data: a.data }; }

export async function repo(ctx: StepContext) { return collectRepoFiles(ctx.fs); }

export async function savePom(ctx: StepContext, pom: PomFile): Promise<void> { await ctx.fs.write(pom.path, pom.text); }

export async function loadPom(ctx: StepContext, rel: string): Promise<PomFile> { return new PomFile(rel, await ctx.fs.read(rel)); }

export async function bootRefs(ctx: StepContext) {
  const r = await repo(ctx);
  return { repo: r, refs: r.poms.map((p) => ({ pom: p, ref: bootRefOf(p, enterpriseParentsOf(r.poms, ctx.policy.policy.enterprise?.parents)) })) };
}

/** Run a lifecycle, store the raw log and a summarised evidence artefact. */
export async function runLifecycle(ctx: StepContext, goals: string[], opts: { jdk?: number; extra?: string[]; output?: string } = {}): Promise<LifecycleData> {
  const d = await ctx.maven.lifecycle(goals, { jdk: opts.jdk, extra: opts.extra, signal: ctx.signal, modules: ctx.modules });
  const logPath = await ctx.log(`${goals.join('-')}.log`, d.log);
  if (opts.output) await ctx.artifact(opts.output, lifecycleEvidence(d, logPath));
  return d;
}

/** A Maven timeout or failure to start the process is an executor failure; build/test results are measurements for gates. */
export function lifecycleOutcome(d: LifecycleData, what: string, data: Record<string, unknown>): StepOutcome {
  if (d.timedOut) return failed(`${what}: Maven timed out`, data);
  if (d.exitCode === null) return failed(`${what}: Maven could not be started (${d.error ?? 'unknown error'})`, data);
  const t = d.tests.totals;
  const ranTests = d.goals.some((g) => ['test', 'verify', 'install', 'package'].includes(g));
  return passed(`${what}: ${d.success ? 'BUILD SUCCESS' : `BUILD FAILURE (exit ${d.exitCode})`}${ranTests ? `; tests ${t.total} (failures ${t.failures}, errors ${t.errors}, skipped ${t.skipped}${t.flaky ? `, flaky ${t.flaky}` : ''})` : ''}${d.compileErrors.length ? `; compile errors ${d.compileErrors.length}` : ''}`, data);
}

export function pathsOfRefs(refs: { pom: PomFile }[]): string[] { return refs.map((r) => r.pom.path); }
