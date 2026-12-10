import type { PhaseId } from '../runbook/parse.js';
import type { Applicability, JumpFacts, PlanContext } from '../planner/types.js';

export interface StepDef {
  id: string;
  tool: string;
  /** Re-run after a Fixing/resume because its measurement depends on later manual fixes. */
  remeasure?: boolean;
  plan(ctx: PlanContext, jump: JumpFacts | undefined): Applicability;
}
export interface GateCriterionDef { id: string; applicable(ctx: PlanContext, jump: JumpFacts | undefined): true | string }
export interface PhaseDef { id: PhaseId; applicable(ctx: PlanContext, jump: JumpFacts | undefined): true | string }

export const ok = (args: Record<string, unknown> = {}): Applicability => ({ applicable: true, args });
export const skip = (reason: string): Applicability => ({ applicable: false, reason });
