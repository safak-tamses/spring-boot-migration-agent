import type { ApprovalKind } from '../approvals.js';
import type { SlotId } from '../knowledge/slots.js';

export type LlmMode = 'off' | 'suggest' | 'bounded';

export interface CoordinateSwap {
  /** groupId:artifactId to match */
  from: string;
  /** replacement groupId:artifactId (omit to remove) */
  to?: string;
  version?: string;
  classifier?: string;
  /** add `to` only when `from` is present (keeps `from`) */
  addWhenPresent?: boolean;
  remove?: boolean;
}

export interface Policy {
  version: 1;
  chain: { stops: string[]; allowedTargets: string[] };
  /**
   * pins: exact version per chain stop (used for intermediate stops and source preparation).
   * standardVersions: the exact versions a project may be upgraded to; when set, only these are offered as targets.
   */
  boot: { pins: Record<string, string>; standardVersions?: string[] };
  enterprise?: { parents?: string[]; groups?: string[]; allowSnapshots?: boolean };
  cloud?: { trains?: Record<string, { train: string; version: string; minimum?: string }> };
  java: {
    required: Record<string, number>;
    /** JDK per Java release; java.home is used for every release without an entry. */
    jdkHomes?: Record<string, string>;
    /** One JDK for every release (its major version must be at least the highest release the plan needs). */
    home?: string;
    migration?: { enabled: boolean; recipes?: Record<string, string>; artifacts?: string[] };
    minimumVersions?: Record<string, Record<string, string>>;
  };
  tools: {
    /** home: Maven installation directory (or the mvn executable); used instead of the wrapper and PATH. */
    maven?: { minVersion?: string; home?: string };
    rewrite: { plugin: string; recipes: Record<string, { recipe: string; artifacts: string[] }> };
  };
  dependencies?: {
    banned?: string[];
    minimums?: Record<string, string>;
    swaps?: Record<string, CoordinateSwap[]>;
    allowedJvmFlags?: string[];
    propertyRenames?: Record<string, Record<string, string>>;
    packageRenames?: Record<string, Record<string, string>>;
  };
  build?: {
    mavenArgs?: string[];
    timeoutMinutes?: number;
    rerunFailingTestsCount?: number;
    startup?: { healthUrl?: string; timeoutSeconds?: number; jvmArgs?: string[] };
  };
  deployment?: { environments?: string[]; ceiling?: string };
  changeRequest?: { required?: boolean; pattern?: string };
  /**
   * auto: approvals the engine would otherwise wait for are recorded as approved by the policy, except the kinds
   * listed in `human` (a real choice the developer has to make).
   */
  approvals?: { auto?: boolean; human?: ApprovalKind[] };
  /** Knowledge slot contents approved by the policy itself (no external source, no separate lock needed). */
  knowledge?: Partial<Record<SlotId, unknown>>;
  llm?: {
    mode?: LlmMode;
    /** copilot: VS Code language models (GitHub Copilot) through the extension; local: OpenAI-compatible endpoint (Ollama, LM Studio, gateway). */
    provider?: 'copilot' | 'local' | 'anthropic' | 'openai' | 'none';
    /** Environment variable holding the API key (local/openai/anthropic); local endpoints may need none. */
    apiKeyEnv?: string;
    /** false: the wizard does not offer the model choice when models are off or unavailable. */
    prompt?: boolean;
    baseUrl?: string;
    allowedModels?: string[];
    small?: string;
    default?: string;
    replayOnly?: boolean;
    budget?: { maxCallsPerPhase?: number; maxTokensPerRun?: number };
    pricing?: Record<string, { inputPerMTok: number; outputPerMTok: number }>;
    limits?: { maxFiles?: number; maxLines?: number; maxAttempts?: number };
  };
  evidence?: { commitRawLogs?: boolean };
  /** Gate-contract switches (see docs/gate-contract.md). Defaults are the strict contract. */
  gateContract?: { normalizeLineEndings?: boolean; intermediateEnterpriseTolerance?: boolean };
}

export interface LoadedPolicy {
  path: string;
  text: string;
  hash: string;
  /** Hash of the plan-relevant policy (without llm): model settings never stale a plan. */
  planHash: string;
  policy: Policy;
  /** Dotted paths whose value is still an unresolved placeholder. */
  placeholders: string[];
}
