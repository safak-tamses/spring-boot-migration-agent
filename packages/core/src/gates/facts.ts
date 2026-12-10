import type { Approval } from '../approvals.js';
import type { CommitInfo } from '../engine/git.js';
import type { LlmRecord } from '../llm/records.js';
import type { JumpFacts, PlannedPhase, UpgradePlan } from '../planner/types.js';

export interface StepFact { status: string; data?: Record<string, unknown>; files: Record<string, unknown>; commit?: string }
export interface PomSnapshot { refs: { pom: string; kind: string; version?: string; coordinate?: string; parentVersion?: string }[]; deps: Record<string, string[]>; flags: string[]; parents: Record<string, string | undefined> }

export interface GateFacts {
  key: string;
  phase: string;
  jumpId: string;
  jump?: JumpFacts;
  planPhase: PlannedPhase;
  plan?: UpgradePlan;
  steps: Record<string, StepFact>;
  expect: {
    allowedFlags: string[]; localStart: boolean; enterprise: boolean; final: boolean;
    intermediateEnterpriseTolerance: boolean; corporateGroups: string[];
    corporate?: { parent?: string; parentPin?: string; sourceParentPin?: string; libraries: Record<string, string> };
    slotsRequiredAtF0: string[];
  };
  baseline: { build?: { success: boolean; exitCode: number | null }; tests?: { total: number; failures: number; errors: number; skipped: number } };
  tree: { clean: boolean; dirty: string[] };
  commits: CommitInfo[];
  pom: { start?: PomSnapshot; now: PomSnapshot };
  planLock: { exists: boolean; hashValid: boolean; hash?: string };
  envJson: boolean;
  approvals: Approval[];
  slotsBound: string[];
  llmRecords: LlmRecord[];
  treeHash?: string;
}

/** Data of a Passed step (undefined otherwise): a missing or failed step can never make a gate pass. */
export function stepData<T = Record<string, unknown>>(f: GateFacts, id: string): T | undefined {
  const s = f.steps[id];
  return s && s.status === 'Passed' ? (s.data as T | undefined) ?? ({} as T) : undefined;
}
