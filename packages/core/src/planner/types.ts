import type { LocalStart } from '../inputs.js';
import type { Inventory } from '../inventory/scan.js';
import type { KnowledgeView } from '../knowledge/view.js';
import type { LoadedPolicy } from '../policy/types.js';
import type { BootRef, BootSourceKind } from '../pom/boot.js';
import type { PhaseId } from '../runbook/parse.js';

/** F0.2 output (inputs.json): IN-01…IN-13 resolved, with conflicts and missing values listed. */
export interface ResolvedInputs {
  version: 1;
  repo: { root: string; baseBranch?: string; currentBranch?: string; workBranch?: string };
  buildTool: 'maven';
  wrapper: boolean;
  modules: string[];
  boot: { source: BootSourceKind | 'mixed' | 'unresolved'; version?: string; minor?: string; refs: BootRef[]; effective: Record<string, string> };
  target: { minor?: string; pin?: string };
  java: { current?: number; target?: number; modules: Record<string, string | undefined> };
  cloud: { current?: string; target?: string };
  enterprise: { parent?: string; pins?: Record<string, string>; derived?: EnterprisePins };
  changeRequest?: string;
  tools: { maven?: string; rewritePlugin?: string };
  localStart: LocalStart;
  deploymentCeiling?: string;
  conflicts: string[];
  missing: string[];
}

/** ENT_LIB_PINS content: company parent version per Boot minor, corporate groups and library pins. */
export interface EnterprisePins {
  parent: { ga: string; pins: Record<string, string> };
  libraries: Record<string, Record<string, string>>;
  groups: string[];
  allowSnapshots: boolean;
  /** How the pins were obtained (shown in the evidence). */
  basis: string;
}

export interface ProjectFacts {
  usesCloud: boolean;
  configServer: boolean;
  configClient: boolean;
  sleuth: boolean;
  springfox: boolean;
  enterpriseParent: boolean;
  localStart: boolean;
  technologies: string[];
  dependencies: string[];
  jdkMentions: string[];
  findings: Record<string, number>;
}

export interface JumpFacts {
  id: string;
  index: number;
  key: string;
  final: boolean;
  from: string;
  to: string;
  fromVersion: string;
  sourcePin?: string;
  toPin: string;
  recipe: string;
  recipeArtifacts: string[];
  cloud?: { train: string; version: string; minimum?: string };
  java: { before: number; after: number; rewriteJdk: number; recipe?: string };
  banned: string[];
  swaps: NonNullable<NonNullable<LoadedPolicy['policy']['dependencies']>['swaps']>[string];
  deploymentCeiling?: string;
}

export interface PlanContext {
  policy: LoadedPolicy;
  inputs?: ResolvedInputs;
  inventory?: Inventory;
  knowledge: KnowledgeView;
  facts: ProjectFacts;
}

export type Applicability = { applicable: true; args: Record<string, unknown> } | { applicable: false; reason: string };

export interface PlannedStep { id: string; phase: PhaseId; tool: string; mutating: boolean; applicable: boolean; reason?: string; args: Record<string, unknown>; expected: string[]; remeasure: boolean; title: string }
export interface PlannedGate { id: string; phase: PhaseId; text: string; applicable: boolean; reason?: string }
export interface PlannedChecklistItem { id: string; severity: 'Blocking' | 'Advisory'; topic: string; applicable: boolean; reason?: string; initialFindings: number; rules: string[]; manualEvidence: boolean }
export interface PlannedPhase { key: string; jump: string; phase: PhaseId; title: string; applicable: boolean; reason?: string; steps: PlannedStep[]; gates: PlannedGate[]; checklist: PlannedChecklistItem[] }

export interface UpgradePlan {
  version: 1;
  engineVersion: string;
  createdAt: string;
  hashes: { runbook: string; policy: string; knowledge: string; inputs: string; inventory: string };
  current: { version: string; minor: string; source: string };
  target: { minor: string; pin: string };
  jumps: JumpFacts[];
  phases: PlannedPhase[];
  slots: { required: { slot: string; phase: string }[]; warnings: string[] };
  neededPolicyPaths: string[];
  javaReleases: number[];
  planHash: string;
}
