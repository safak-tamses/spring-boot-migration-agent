import { EXIT_CODES, SbuError, summarizeCost, type Composed, type EngineEvent, type RunResult, type RunUntil } from '@spring-upgrade/core';
import { openEngine } from '@spring-upgrade/core/node';
import { table } from '../io.js';
import { currentReport, type CliContext } from '../runtime.js';
import { prepareKnowledge } from './knowledge.js';

const ICON: Record<string, string> = { Passed: '✓', Pass: '✓', NotApplicable: '–', Blocked: '⛔', Failed: '✗', Fail: '✗', Cancelled: '⏹', Fixing: '🛠' };

export function renderEvent(e: EngineEvent): string | undefined {
  switch (e.type) {
    case 'phase-start': return `▶ ${e.key} ${e.title}`;
    case 'phase-end': return `${ICON[e.status] ?? '•'} ${e.key} ${e.status}`;
    case 'step-start': return `  … ${e.step} ${e.title}`;
    case 'step-end': return `  ${ICON[e.status] ?? '•'} ${e.step} ${e.summary}`;
    case 'gate': return `  ${ICON[e.result.status] ?? '•'} ${e.result.id} ${e.result.rationale}${e.result.tolerated?.length ? ` (tolerated: ${e.result.tolerated.join(', ')})` : ''}`;
    case 'commit': return `  ⎇ ${e.kind} commit ${e.sha.slice(0, 8)}`;
    case 'warning': return `  ! ${e.message}`;
    case 'blocked': return undefined;
  }
}

export function parseUntil(opts: Record<string, unknown>): RunUntil {
  if (opts.next) return { kind: 'next' };
  if (typeof opts.until === 'string') {
    const u = opts.until;
    if (/^J\d+\/F\d$/.test(u)) return { kind: 'phase', key: u };
    if (/^F[08]$/.test(u)) return { kind: 'phase', key: `J0/${u}` };
    if (/^F[1-7]$/.test(u)) return { kind: 'phase', key: `J1/${u}` };
    throw new SbuError('USAGE', '--until expects F# or J#/F#');
  }
  return { kind: 'end' };
}

export function printBlockers(ctx: CliContext, r: RunResult): void {
  if (!r.actions.length) return;
  ctx.print(`\n${r.outcome === 'blocked' ? 'Blocked' : 'Open actions'}: ${r.message}`);
  for (const a of r.actions) ctx.print(`  ⛔ ${a.title}\n     ${a.instruction}${a.location ? `\n     at ${a.location}` : ''}`);
}

/** Shared engine run: event rendering, blockers, report refresh. Used by `run` and the wizard. */
export async function executeRun(ctx: CliContext, c: Composed, until: RunUntil, opts: { sync?: boolean } = {}): Promise<RunResult> {
  if (opts.sync !== false && c.confluence) await prepareKnowledge(ctx, c, 'auto');
  const engine = await openEngine(c);
  const r = await engine.run(until, { signal: ctx.signal, onEvent: (e) => { if (!ctx.json) { const l = renderEvent(e); if (l) ctx.print(l); } } });
  await engine.refreshReport();
  return r;
}

export async function cmdRun(ctx: CliContext): Promise<number> {
  const c = await ctx.core();
  const r = await executeRun(ctx, c, parseUntil(ctx.opts), { sync: ctx.opts.sync !== false });
  if (ctx.json) ctx.print(JSON.stringify(r, null, 2));
  else { ctx.print(`\n${r.outcome.toUpperCase()}: ${r.message}`); printBlockers(ctx, r); }
  return EXIT_CODES[r.outcome];
}

export async function cmdStatus(ctx: CliContext): Promise<number> {
  const c = await ctx.core();
  const engine = await openEngine(c);
  const plan = await engine.plan();
  const next = await engine.next();
  const report = await currentReport(c);
  const cost = summarizeCost(await c.records.all(), c.policy.policy.llm?.pricing);
  const stale = plan ? await engine.staleness(plan) : [];
  const status = { result: report.result, planHash: plan?.planHash, stale, workBranch: engine.state.workBranch, next: next ? { phase: next.key, step: next.step?.id, title: next.step?.title, status: next.status } : undefined, phases: report.phases.map((p) => ({ key: p.key, status: p.status })), pendingApprovals: report.approvals.pending, actions: report.developerActions.length, model: c.llm.describe(), usage: { calls: cost.calls, inputTokens: cost.inputTokens, outputTokens: cost.outputTokens, cost: cost.cost } };
  if (ctx.json) { ctx.print(JSON.stringify(status, null, 2)); return 0; }
  ctx.print(`result: ${status.result}${plan ? `  plan ${plan.planHash.slice(0, 12)}${stale.length ? ` (STALE: ${stale.join('; ')})` : ''}` : '  (no plan yet)'}`);
  if (status.workBranch) ctx.print(`work branch: ${status.workBranch}`);
  ctx.print(`next: ${next ? `${next.key} ${next.step?.id ?? ''} ${next.step?.title ?? ''} [${next.status}]` : 'nothing (complete)'}`);
  ctx.print(table(report.phases.map((p) => [p.key, p.title, p.status, p.attempts || ''] ), ['phase', 'title', 'status', 'gate attempts']));
  ctx.print(`approvals pending: ${status.pendingApprovals}; developer actions: ${status.actions}; model: ${status.model.mode}/${status.model.provider}; tokens ${cost.inputTokens}/${cost.outputTokens}`);
  return 0;
}

export async function cmdRestart(ctx: CliContext): Promise<number> {
  const key = ctx.args[0];
  const reason = typeof ctx.opts.reason === 'string' ? ctx.opts.reason : '';
  if (!key || !reason) throw new SbuError('USAGE', 'usage: sbu restart <J#/F#> --reason "<why>"');
  const engine = await openEngine(await ctx.core());
  await engine.restartPhase(key, reason, ctx.decider());
  ctx.print(`${key} reopened; evidence archived. Run sbu run to execute it again.`);
  return 0;
}

export async function cmdRecover(ctx: CliContext): Promise<number> {
  const engine = await openEngine(await ctx.core());
  const ok = ctx.opts.yes || (ctx.io.interactive && ctx.io.confirm ? await ctx.io.confirm('Discard all uncommitted changes on the work branch?') : false);
  if (!ok) { ctx.io.err('recover needs confirmation (interactive prompt or --yes); nothing changed'); return 1; }
  const discarded = await engine.recover();
  ctx.print(`discarded ${discarded.length} path(s): ${discarded.join(', ') || 'none'}`);
  return 0;
}

export async function cmdStartOver(ctx: CliContext): Promise<number> {
  const reason = typeof ctx.opts.reason === 'string' ? ctx.opts.reason : '';
  if (reason.trim().length < 5) throw new SbuError('USAGE', 'usage: sbu start-over --reason "<why>" [--yes]');
  const engine = await openEngine(await ctx.core());
  const ok = ctx.opts.yes || (ctx.io.interactive && ctx.io.confirm ? await ctx.io.confirm(`Start the upgrade over from F0? The work branch ${engine.state.workBranch ?? '-'} is kept as -abandoned-N and run evidence is archived.`) : false);
  if (!ok) { ctx.io.err('start-over needs confirmation (interactive prompt or --yes); nothing changed'); return 1; }
  const r = await engine.startOver(reason, ctx.decider());
  ctx.print(`started over: ${r.abandonedBranch ? `work branch kept as ${r.abandonedBranch}; ` : ''}evidence archived in ${r.archive}. Run sbu run (or sbu wizard) to begin at F0.`);
  return 0;
}

export async function cmdReopen(ctx: CliContext): Promise<number> {
  const id = ctx.args[0];
  if (!id) throw new SbuError('USAGE', 'usage: sbu reopen <approval-id>');
  const c = await ctx.core();
  const a = await c.approvals.reopen(id, ctx.decider());
  ctx.print(`reopened ${a.id} (${a.title}); run sbu run to decide it again`);
  return 0;
}
