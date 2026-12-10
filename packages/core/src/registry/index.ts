import { SbuError } from '../errors.js';
import type { PhaseId, Runbook } from '../runbook/parse.js';
import { F0_STEPS } from './steps/f0.js';
import { F1_STEPS } from './steps/f1.js';
import { F2_STEPS } from './steps/f2.js';
import { F3_STEPS } from './steps/f3.js';
import { F4_STEPS } from './steps/f4.js';
import { F5_STEPS } from './steps/f5.js';
import { F6_STEPS } from './steps/f6.js';
import { F7_STEPS } from './steps/f7.js';
import { F8_STEPS } from './steps/f8.js';
import { GATE_DEFS } from './gates.js';
import { CHECKLIST_DETECTORS } from './checklist.js';
import type { GateCriterionDef, PhaseDef, StepDef } from './types.js';

export const STEP_DEFS: StepDef[] = [...F0_STEPS, ...F1_STEPS, ...F2_STEPS, ...F3_STEPS, ...F4_STEPS, ...F5_STEPS, ...F6_STEPS, ...F7_STEPS, ...F8_STEPS];

export const PHASE_DEFS: PhaseDef[] = [
  { id: 'F0', applicable: () => true },
  { id: 'F1', applicable: () => true },
  { id: 'F2', applicable: (_c, j) => j && j.java.after > j.java.before ? true : `Java stays at ${j?.java.before}: no Java baseline change for this jump` },
  ...(['F3', 'F4', 'F5', 'F6', 'F7', 'F8'] as PhaseId[]).map((id) => ({ id, applicable: () => true as const })),
];

export interface Registry { steps: Map<string, StepDef>; gates: Map<string, GateCriterionDef>; phases: Map<PhaseId, PhaseDef>; checklist: Set<string> }

export function defaultRegistry(): Registry {
  return {
    steps: new Map(STEP_DEFS.map((s) => [s.id, s])),
    gates: new Map(GATE_DEFS.map((g) => [g.id, g])),
    phases: new Map(PHASE_DEFS.map((p) => [p.id, p])),
    checklist: new Set(Object.keys(CHECKLIST_DETECTORS)),
  };
}

export interface ParityReport { ok: boolean; problems: string[]; counts: { steps: number; gates: number; checklist: number } }

function diff(kind: string, expected: string[], actual: string[], out: string[]): void {
  const a = new Set(actual);
  const e = new Set(expected);
  for (const x of expected) if (!a.has(x)) out.push(`${kind} missing: ${x}`);
  for (const x of actual) if (!e.has(x)) out.push(`${kind} extra: ${x}`);
}

/** Runbook ↔ registry ↔ executor/evaluator parity. */
export function checkRegistry(runbook: Runbook, registry: Registry, impl?: { executors: string[]; evaluators: string[] }): ParityReport {
  const problems: string[] = [];
  diff('registry step', runbook.steps.map((s) => s.id), [...registry.steps.keys()], problems);
  diff('registry gate', runbook.gates.map((g) => g.id), [...registry.gates.keys()], problems);
  diff('checklist detector', runbook.checklist.map((c) => c.id), [...registry.checklist], problems);
  for (const s of runbook.steps) {
    const def = registry.steps.get(s.id);
    if (def && def.tool !== s.tool) problems.push(`step ${s.id}: runbook tool "${s.tool}" != registry tool "${def.tool}"`);
  }
  if (impl) {
    diff('executor', runbook.steps.map((s) => s.id), impl.executors, problems);
    diff('evaluator', runbook.gates.map((g) => g.id), impl.evaluators, problems);
  }
  return { ok: problems.length === 0, problems, counts: { steps: runbook.steps.length, gates: runbook.gates.length, checklist: runbook.checklist.length } };
}

export function assertRegistry(runbook: Runbook, registry: Registry, impl?: { executors: string[]; evaluators: string[] }): void {
  const r = checkRegistry(runbook, registry, impl);
  if (!r.ok) throw new SbuError('REGISTRY_MISMATCH', `runbook/registry mismatch:\n  - ${r.problems.join('\n  - ')}`, r.problems);
}
