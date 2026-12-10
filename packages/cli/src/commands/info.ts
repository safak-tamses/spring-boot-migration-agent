import {
  BOOT_BOM, checkRegistry, CLOUD_BOM, formatReport, SbuError, summarizeCost, writeReport, ALL_EXECUTORS, GATE_EVALUATORS, PATHS,
  type Approval, type Composed, type LlmRecord, type ReportFormat, type UpgradeReport,
} from '@spring-upgrade/core';
import { describeModels } from '@spring-upgrade/core/node';
import { table } from '../io.js';
import { currentReport, matchId, type CliContext } from '../runtime.js';
import { bootCatalog } from './setup.js';

export async function cmdTodo(ctx: CliContext): Promise<number> {
  const c = await ctx.core();
  const r = await currentReport(c);
  ctx.print(ctx.json ? JSON.stringify(r.phases, null, 2) : formatReport(r, 'md').split('\n').filter((l) => /^(#|- )/.test(l)).join('\n'));
  return 0;
}

export async function cmdActions(ctx: CliContext): Promise<number> {
  const r = await currentReport(await ctx.core());
  if (ctx.json) { ctx.print(JSON.stringify(r.developerActions, null, 2)); return 0; }
  if (!r.developerActions.length) { ctx.print('no open developer actions'); return 0; }
  ctx.print(table(r.developerActions.map((a) => [a.id, a.blocking ? 'blocking' : '', a.phaseKey, a.title]), ['id', '', 'phase', 'action']));
  return 0;
}

async function guideText(c: Composed, r: UpgradeReport, id: string | undefined, phaseKey: string): Promise<string> {
  const a = id ? matchId(r.developerActions, id, (x) => x.id, 'action') : r.developerActions.find((x) => x.blocking) ?? r.developerActions[0];
  if (!a) return 'no open developer actions';
  const base = `${a.title}\nphase: ${a.phaseKey}${a.stepId ? ` / ${a.stepId}` : ''}\nreason: ${a.reason}\nowner: ${a.owner}${a.location ? `\nlocation: ${a.location}` : ''}\ninstruction: ${a.instruction}\nverification: ${a.verification}`;
  if (!c.llm.available) return base;
  try {
    const res = await c.llm.run<{ steps: string[] }>({ slot: 'guide', phaseKey, tier: 'small', system: 'Give concise developer steps for this upgrade action, grounded only in the given action. JSON only.', prompt: `${base}\nReply {"steps":["..."]}`, validate: (v) => Array.isArray((v as { steps?: unknown })?.steps) ? [] : ['steps[] required'] });
    return res.ok && res.value ? `${base}\n\nsuggested steps (model, ${res.record.model}):\n${res.value.steps.map((s, i) => `  ${i + 1}. ${s}`).join('\n')}` : base;
  } catch { return base; }
}

export async function cmdGuide(ctx: CliContext): Promise<number> {
  const c = await ctx.core();
  ctx.print(await guideText(c, await currentReport(c), ctx.args[0], 'guide'));
  return 0;
}

export async function cmdApprovals(ctx: CliContext): Promise<number> {
  const c = await ctx.core();
  await c.approvals.reload();
  const list = c.approvals.list(ctx.opts.all ? {} : { status: 'pending' });
  if (ctx.json) { ctx.print(JSON.stringify(list, null, 2)); return 0; }
  if (!list.length) { ctx.print(ctx.opts.all ? 'no approvals recorded' : 'no pending approvals'); return 0; }
  ctx.print(table(list.map((a) => [a.id, a.kind, a.status, a.ref, a.title, (a.required ?? []).map((f) => f.name).join(',')]), ['id', 'kind', 'status', 'ref', 'title', 'required']));
  return 0;
}

export function parseFields(list: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  for (const f of (list as string[] | undefined) ?? []) {
    const i = f.indexOf('=');
    if (i <= 0) throw new SbuError('USAGE', `--field expects name=value (got "${f}")`);
    out[f.slice(0, i)] = f.slice(i + 1);
  }
  return out;
}

/** A human decision recorded in the approval store. `--yes` never approves anything. */
export async function decide(c: Composed, a: Approval, decision: 'approved' | 'rejected', by: string, note?: string, data?: Record<string, string>): Promise<Approval> {
  return c.approvals.decide(a.id, decision, { by, note, data });
}

export async function cmdApprove(ctx: CliContext): Promise<number> {
  const id = ctx.args[0];
  if (!id) throw new SbuError('USAGE', 'usage: sbu approve <id> [--reject --note "<why>"] [--field name=value]');
  const c = await ctx.core();
  await c.approvals.reload();
  const a = matchId(c.approvals.list(), id, (x) => x.id, 'approval');
  if (a.status !== 'pending') throw new SbuError('STATE', `approval ${a.id} is already ${a.status}`);
  const decided = await decide(c, a, ctx.opts.reject ? 'rejected' : 'approved', ctx.decider(), typeof ctx.opts.note === 'string' ? ctx.opts.note : undefined, parseFields(ctx.opts.field));
  ctx.print(`${decided.id} ${decided.status} by ${decided.decidedBy}: ${decided.title}`);
  return 0;
}

export async function cmdExplain(ctx: CliContext): Promise<number> {
  const c = await ctx.core();
  const r = await currentReport(c);
  const question = ctx.args.join(' ') || 'Why is the upgrade blocked and what happens next?';
  const blocked = r.phases.filter((p) => ['Blocked', 'Fixing', 'Failed'].includes(p.status));
  const facts = { result: r.result, blocked: blocked.map((p) => ({ key: p.key, status: p.status, steps: p.steps.filter((s) => s.status === 'Blocked' || s.status === 'Failed') })), actions: r.developerActions.slice(0, 10).map((a) => ({ id: a.id, title: a.title, instruction: a.instruction })), failedGates: r.validation.failedGates };
  const deterministic = `result: ${r.result}\n${blocked.map((p) => `${p.key} ${p.status}: ${p.steps.filter((s) => s.status === 'Blocked' || s.status === 'Failed').map((s) => `${s.id} ${s.summary ?? ''}`).join('; ')}`).join('\n') || 'nothing blocked'}\n${r.developerActions.slice(0, 5).map((a) => `- ${a.title}: ${a.instruction}`).join('\n')}`;
  if (!c.llm.available) { ctx.print(deterministic); return 0; }
  try {
    const res = await c.llm.run<{ answer: string; references: string[] }>({ slot: 'explain', phaseKey: 'explain', tier: 'small', system: 'Answer only from the report facts given; cite phase/step/gate ids. JSON only.', prompt: `Question: ${question}\nFacts: ${JSON.stringify(facts)}\nReply {"answer":"...","references":["J1/F3 F3.3"]}`, validate: (v) => typeof (v as { answer?: unknown })?.answer === 'string' ? [] : ['answer required'] });
    ctx.print(res.ok && res.value ? `${res.value.answer}\n(references: ${res.value.references?.join(', ') ?? '-'}; model ${res.record.model})` : deterministic);
  } catch { ctx.print(deterministic); }
  return 0;
}

export async function cmdReport(ctx: CliContext): Promise<number> {
  const c = await ctx.core();
  const r = await currentReport(c);
  const format = ((ctx.opts.format as string) ?? (ctx.json ? 'json' : 'md')) as ReportFormat;
  if (!['json', 'md', 'pr'].includes(format)) throw new SbuError('USAGE', '--format must be json, md or pr');
  if (ctx.opts.write) { const files = await writeReport(c.fs, r); ctx.io.err(`written: ${files.join(', ')}`); }
  ctx.print(formatReport(r, format));
  return 0;
}

export async function cmdVersions(ctx: CliContext): Promise<number> {
  const c = await ctx.core();
  const { catalog, warning } = await bootCatalog(c, { refresh: !!ctx.opts.refresh, save: true, signal: ctx.signal });
  if (warning) ctx.io.err(`warning: ${warning}`);
  const rows: (string | undefined)[][] = [];
  for (const [minor, pin] of Object.entries(c.policy.policy.boot.pins)) {
    const avail = catalog.configured ? await catalog.availability(BOOT_BOM, pin) : 'unknown';
    const latest = catalog.patchesOf(BOOT_BOM, minor).pop();
    rows.push(['boot', minor, pin, avail, latest]);
  }
  for (const [minor, t] of Object.entries(c.policy.policy.cloud?.trains ?? {})) rows.push(['cloud', minor, t.version, catalog.configured ? await catalog.availability(CLOUD_BOM, t.version) : 'unknown', catalog.cached(CLOUD_BOM)?.latest]);
  const ent = c.knowledge.get<{ parent?: { ga: string; pins?: Record<string, string> } }>('ENT_LIB_PINS');
  for (const [minor, v] of Object.entries(ent?.parent?.pins ?? {})) rows.push(['corporate', minor, v, 'knowledge lock', undefined]);
  if (ctx.json) { ctx.print(JSON.stringify(rows)); return 0; }
  ctx.print(table(rows, ['kind', 'minor', 'policy pin', 'availability', 'latest in catalog']));
  ctx.print('catalog versions are informational only: the policy pin decides the upgrade version.');
  return 0;
}

export async function cmdModels(ctx: CliContext): Promise<number> {
  const c = await ctx.core();
  const d = await describeModels(c);
  if (ctx.json) { ctx.print(JSON.stringify(d, null, 2)); return 0; }
  ctx.print(`mode: ${d.mode}${d.replayOnly ? ' (replay only)' : ''}\nprovider: ${d.provider}\nsmall: ${d.small ?? '-'}\ndefault: ${d.default ?? '-'}\nallowed: ${d.allowed.join(', ') || 'none'}${d.catalogue ? `\ncatalogue: ${d.catalogue.join(', ')}` : ''}`);
  return 0;
}

export async function allRecords(c: Composed): Promise<LlmRecord[]> { return c.records.all(); }

export async function cmdCost(ctx: CliContext): Promise<number> {
  const c = await ctx.core();
  const s = summarizeCost(await allRecords(c), c.policy.policy.llm?.pricing);
  if (ctx.json) { ctx.print(JSON.stringify(s, null, 2)); return 0; }
  if (!s.rows.length) { ctx.print('no model calls recorded'); return 0; }
  ctx.print(table(s.rows.map((r) => [r.slot, r.model, r.calls, r.replayed, r.inputTokens, r.outputTokens, r.cost === undefined ? 'n/a' : `$${r.cost.toFixed(4)}`]), ['slot', 'model', 'calls', 'replayed', 'input', 'output', 'cost']));
  ctx.print(s.priced ? `total: ${s.inputTokens} in / ${s.outputTokens} out, $${s.cost!.toFixed(4)}` : `total: ${s.inputTokens} in / ${s.outputTokens} out; cost unavailable (no pricing for ${s.unpricedModels.join(', ')})`);
  return 0;
}

export async function cmdVerifyRegistry(ctx: CliContext): Promise<number> {
  const { defaultRegistry, parseRunbook, EMBEDDED_RUNBOOK } = await import('@spring-upgrade/core');
  const rb = parseRunbook(EMBEDDED_RUNBOOK, 'embedded');
  const r = checkRegistry(rb, defaultRegistry(), { executors: ALL_EXECUTORS.map((e) => e.id), evaluators: Object.keys(GATE_EVALUATORS) });
  ctx.print(r.ok ? `registry OK: ${r.counts.steps} steps, ${r.counts.gates} gates, ${r.counts.checklist} checklist items match runbook ${rb.version}` : `registry mismatch:\n  - ${r.problems.join('\n  - ')}`);
  void PATHS;
  return r.ok ? 0 : 1;
}
