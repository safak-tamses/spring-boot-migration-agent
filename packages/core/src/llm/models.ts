import { SbuError } from '../errors.js';
import type { Policy } from '../policy/types.js';
import { matchesAny } from '../util/glob.js';

export type ModelTier = 'small' | 'default';

/** Small/default model names validated against policy.llm.allowedModels globs. */
export class ModelSelection {
  constructor(readonly small: string | undefined, readonly dflt: string | undefined, readonly allowed: readonly string[]) {
    for (const [tier, m] of [['small', small], ['default', dflt]] as const) {
      if (m && !ModelSelection.isAllowed(m, allowed)) throw new SbuError('LLM', `model "${m}" (${tier}) is not in policy llm.allowedModels (${allowed.join(', ') || 'empty'})`);
    }
  }

  static isAllowed(model: string, allowed: readonly string[]): boolean { return allowed.length > 0 && matchesAny(model, allowed); }

  model(tier: ModelTier): string | undefined { return tier === 'small' ? this.small ?? this.dflt : this.dflt ?? this.small; }

  static fromPolicy(policy: Policy, override: { small?: string; default?: string } = {}): ModelSelection {
    const llm = policy.llm ?? {};
    return new ModelSelection(override.small ?? llm.small, override.default ?? llm.default, llm.allowedModels ?? []);
  }
}
