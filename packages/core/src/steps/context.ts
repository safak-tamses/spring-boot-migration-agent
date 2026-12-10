import type { ApprovalStore } from '../approvals.js';
import type { VersionCatalog } from '../artifactory/catalog.js';
import type { EvidenceStore } from '../engine/evidence.js';
import type { GitOps } from '../engine/git.js';
import type { EngineEvent, EngineState, PhaseState, StepOutcome } from '../engine/types.js';
import type { Exec } from '../exec.js';
import type { HttpClient } from '../http.js';
import type { UserInputs } from '../inputs.js';
import type { KnowledgeView } from '../knowledge/view.js';
import type { LlmRecordStore } from '../llm/records.js';
import type { SlotRunner } from '../llm/slot-runner.js';
import type { AppRunner } from '../node/app.js';
import type { JumpFacts, PlannedStep, ResolvedInputs, UpgradePlan } from '../planner/types.js';
import type { LoadedPolicy } from '../policy/types.js';
import type { Registry } from '../registry/index.js';
import type { PhaseId, Runbook } from '../runbook/parse.js';
import type { NodeFileSystem } from '../util/fs.js';
import type { Maven } from './maven.js';

export interface StepServices {
  policy: LoadedPolicy; fs: NodeFileSystem; exec: Exec; git: GitOps; maven: Maven; app: AppRunner;
  evidence: EvidenceStore; approvals: ApprovalStore; llm: SlotRunner; records: LlmRecordStore; knowledge: KnowledgeView;
  http: HttpClient; catalog: VersionCatalog; runbook: Runbook; registry: Registry; decider: string;
  env: Record<string, string | undefined>; now: () => Date;
}

export interface StepContext extends StepServices {
  key: string; jumpId: string; phase: PhaseId; step: PlannedStep; args: Record<string, unknown>;
  plan?: UpgradePlan; jump?: JumpFacts; userInputs: UserInputs; inputs?: ResolvedInputs;
  state: EngineState; phaseState: PhaseState; modules: string[];
  signal: AbortSignal; emit(e: EngineEvent): void;
  artifact(name: string, value: unknown): Promise<string>;
  log(name: string, text: string): Promise<string>;
  /** `data` of a Passed step result (same phase by default). */
  stepData<T = Record<string, unknown>>(stepId: string, key?: string): Promise<T | undefined>;
  localRepo(): Promise<string>;
}

export interface StepExecutor { id: string; run(ctx: StepContext): Promise<StepOutcome> }
