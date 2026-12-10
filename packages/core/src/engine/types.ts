import type { PhaseId } from '../runbook/parse.js';

export type StepStatus = 'Pending' | 'Running' | 'Passed' | 'Failed' | 'Blocked' | 'NotApplicable' | 'Cancelled';
export type PhaseStatus = 'Pending' | 'Running' | 'Passed' | 'Fixing' | 'Failed' | 'Blocked' | 'NotApplicable' | 'Cancelled';
export type GateStatus = 'Pass' | 'Fail' | 'NotApplicable';
export type CommitKind = 'automation' | 'model' | 'manual' | 'evidence' | 'lock';

export interface DeveloperAction {
  id: string;
  phaseKey: string;
  stepId?: string;
  title: string;
  reason: string;
  owner: string;
  location?: string;
  instruction: string;
  verification: string;
  blocking: boolean;
  approvalId?: string;
}

export interface StepOutcome {
  status: 'Passed' | 'Failed' | 'Blocked' | 'NotApplicable';
  summary: string;
  data?: Record<string, unknown>;
  actions?: Omit<DeveloperAction, 'id' | 'phaseKey' | 'stepId'>[];
  /** For mutating steps: commit kind when the tree changed. */
  commitKind?: CommitKind;
}

export interface StepResult {
  id: string; phaseKey: string; status: StepOutcome['status'] | 'Cancelled'; summary: string;
  data?: Record<string, unknown>; actions: DeveloperAction[]; artifacts: string[];
  commands: { command: string; args: string[]; code: number | null; timedOut: boolean; durationMs: number }[];
  startedAt: string; finishedAt: string; durationMs: number; commit?: string; attempt: number;
}

export interface GateResult { id: string; status: GateStatus; rationale: string; measurements?: Record<string, unknown>; tolerated?: string[] }

export interface StepState {
  id: string; status: StepStatus; attempts: number; summary?: string; reason?: string; startedAt?: string; finishedAt?: string;
  /** The step finished and its changes are on disk, but the git commit failed: the next run retries the commit, never the step. */
  commitPending?: { kind: string; message: string; error: string };
}
export interface GateAttempt { attempt: number; at: string; passed: boolean; results: GateResult[] }
export interface PhaseState {
  key: string; jump: string; phase: PhaseId; status: PhaseStatus;
  startSha?: string; startedAt?: string; finishedAt?: string;
  steps: Record<string, StepState>; gateAttempts: GateAttempt[];
  blocker?: string; failedBranch?: string; restarts: { at: string; reason: string; by: string }[];
  pomSnapshot?: Record<string, unknown>;
}
export type RunOutcome = 'complete' | 'paused' | 'blocked' | 'failed' | 'cancelled';
export interface EngineState {
  version: 1;
  planHash?: string;
  baseBranch?: string;
  baseSha?: string;
  workBranch?: string;
  envHash?: string;
  phases: Record<string, PhaseState>;
  current?: string;
  outcome?: RunOutcome;
  updatedAt: string;
}

export type EngineEvent =
  | { type: 'phase-start'; key: string; title: string }
  | { type: 'phase-end'; key: string; status: PhaseStatus }
  | { type: 'step-start'; key: string; step: string; title: string }
  | { type: 'step-end'; key: string; step: string; status: string; summary: string }
  | { type: 'gate'; key: string; result: GateResult; attempt: number }
  | { type: 'commit'; key: string; sha: string; kind: CommitKind; message: string }
  | { type: 'warning'; message: string }
  | { type: 'blocked'; key: string; step?: string; message: string };

export type RunUntil = { kind: 'end' } | { kind: 'next' } | { kind: 'phase'; key: string };

export interface RunResult { outcome: RunOutcome; key?: string; step?: string; message: string; actions: DeveloperAction[] }
