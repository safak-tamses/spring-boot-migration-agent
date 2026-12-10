import { SbuError } from '../errors.js';
import { checkRegistry, type Registry } from '../registry/index.js';
import { planChecklist } from '../registry/checklist.js';
import { SLOT_SPECS } from '../knowledge/slots.js';
import type { PhaseId, Runbook } from '../runbook/parse.js';
import { hashOf } from '../util/hash.js';
import { phaseKey } from '../engine/paths.js';
import { deriveJumps } from './jumps.js';
import { neededJavaReleases, neededPolicyPaths, unresolvedPaths } from './needed.js';
import type { JumpFacts, PlanContext, PlannedPhase, UpgradePlan } from './types.js';

export const ENGINE_VERSION = '1.0.0';

export function planPhase(ctx: PlanContext, runbook: Runbook, registry: Registry, jumpId: string, phase: PhaseId, jump?: JumpFacts): PlannedPhase {
  const rbPhase = runbook.phases.find((p) => p.id === phase)!;
  const phaseDef = registry.phases.get(phase)!;
  const pa = phaseDef.applicable(ctx, jump);
  const steps = runbook.steps.filter((s) => s.phase === phase).map((s) => {
    const def = registry.steps.get(s.id)!;
    const base = { id: s.id, phase, tool: s.tool, mutating: s.mutating, expected: s.evidence, remeasure: !!def.remeasure, title: s.title };
    if (pa !== true) return { ...base, applicable: false, reason: `phase not applicable: ${pa}`, args: {} };
    const r = def.plan(ctx, jump);
    return r.applicable ? { ...base, applicable: true, args: r.args } : { ...base, applicable: false, reason: r.reason, args: {} };
  });
  const gates = runbook.gates.filter((g) => g.phase === phase).map((g) => {
    if (pa !== true) return { id: g.id, phase, text: g.text, applicable: false, reason: `phase not applicable: ${pa}` };
    const a = registry.gates.get(g.id)!.applicable(ctx, jump);
    return a === true ? { id: g.id, phase, text: g.text, applicable: true } : { id: g.id, phase, text: g.text, applicable: false, reason: a };
  });
  const checklist = phase === 'F5' && jump && pa === true ? planChecklist(ctx, jump, runbook.checklist) : [];
  return { key: phaseKey(jumpId, phase), jump: jumpId, phase, title: rbPhase.title, applicable: pa === true, reason: pa === true ? undefined : pa, steps, gates, checklist };
}

export interface CompileInput { ctx: PlanContext; runbook: Runbook; registry: Registry; now?: () => Date }

/** F0.8: compile the hashed UpgradePlan or throw PLAN_INVALID with every problem found. */
export function compilePlan({ ctx, runbook, registry, now = () => new Date() }: CompileInput): UpgradePlan {
  const problems: string[] = [];
  const parity = checkRegistry(runbook, registry);
  problems.push(...parity.problems);
  problems.push(...ctx.knowledge.stale().map((s) => `knowledge stale: ${s}`));
  const inputs = ctx.inputs;
  if (!inputs) throw new SbuError('PLAN_INVALID', 'resolved inputs (F0.2) are missing');
  if (!ctx.inventory) throw new SbuError('PLAN_INVALID', 'inventory (F0.4) is missing');
  problems.push(...inputs.conflicts.map((c) => `input conflict: ${c}`), ...inputs.missing.map((m) => `input missing: ${m}`));
  if (!inputs.boot.version) problems.push('current Boot version unresolved (IN-04)');
  if (!inputs.target.minor) problems.push('target Boot minor not selected (IN-05)');
  const p = ctx.policy.policy;
  if (p.changeRequest?.required && !inputs.changeRequest) problems.push('policy requires a change request (IN-09)');
  if (p.llm?.mode && p.llm.mode !== inputs.llmMode) problems.push(`IN-13: resolved llm mode ${inputs.llmMode} differs from policy ${p.llm.mode}`);
  if (inputs.tools.rewritePlugin && inputs.tools.rewritePlugin !== p.tools.rewrite.plugin) problems.push('IN-10: resolved rewrite plugin differs from policy');
  const { jumps, problems: jp } = inputs.boot.version && inputs.target.minor ? deriveJumps(ctx, inputs.boot.version, inputs.target.minor) : { jumps: [], problems: [] };
  problems.push(...jp);
  const needed = neededPolicyPaths(ctx, jumps);
  problems.push(...unresolvedPaths(ctx, needed).map((x) => `policy ${x} is required by this plan but missing or a placeholder`));
  const required: { slot: string; phase: string }[] = [];
  const warnings: string[] = [];
  for (const s of SLOT_SPECS) {
    let phase: string | undefined;
    if (s.requirement.kind === 'phase') phase = s.requirement.phase;
    else if (s.requirement.kind === 'conditional') {
      const when = s.requirement.when;
      const applies = when === 'enterprise' ? ctx.facts.enterpriseParent : when === 'tracing' ? jumps.some((j) => j.key === '2.7->3.0') && (ctx.facts.sleuth || ctx.facts.springfox) : ctx.facts.configServer || ctx.facts.configClient;
      if (applies) phase = s.requirement.phase;
    }
    if (!phase) continue;
    required.push({ slot: s.id, phase });
    if (!ctx.knowledge.bound(s.id)) {
      if (phase === 'F0') problems.push(`knowledge slot ${s.id} is required at F0 but not bound (approve and lock it)`);
      else warnings.push(`knowledge slot ${s.id} is required before ${phase} but not bound yet`);
    }
  }
  if (problems.length) throw new SbuError('PLAN_INVALID', `plan cannot be compiled:\n  - ${[...new Set(problems)].join('\n  - ')}`, problems);
  const phases: PlannedPhase[] = [planPhase(ctx, runbook, registry, 'J0', 'F0')];
  for (const j of jumps) for (const ph of ['F1', 'F2', 'F3', 'F4', 'F5', 'F6', 'F7'] as PhaseId[]) phases.push(planPhase(ctx, runbook, registry, j.id, ph, j));
  phases.push(planPhase(ctx, runbook, registry, 'J0', 'F8'));
  const body: Omit<UpgradePlan, 'planHash' | 'createdAt'> = {
    version: 1, engineVersion: ENGINE_VERSION,
    hashes: { runbook: runbook.hash, policy: ctx.policy.hash, knowledge: ctx.knowledge.hash, inputs: hashOf(inputs), inventory: hashOf(ctx.inventory) },
    current: { version: inputs.boot.version!, minor: inputs.boot.minor!, source: inputs.boot.source },
    target: { minor: inputs.target.minor!, pin: jumps[jumps.length - 1]!.toPin },
    jumps, phases, slots: { required, warnings }, neededPolicyPaths: needed, javaReleases: neededJavaReleases(ctx, jumps),
  };
  return { ...body, createdAt: now().toISOString(), planHash: hashOf(body) };
}

export function verifyPlanHash(plan: UpgradePlan): boolean {
  const { planHash, createdAt: _c, ...body } = plan;
  return hashOf(body) === planHash;
}
