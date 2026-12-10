import { SbuError } from '../errors.js';
import type { LlmMode } from '../policy/types.js';
import { canonicalJson, sha256 } from '../util/hash.js';
import { redact } from '../util/redact.js';
import type { ModelSelection, ModelTier } from './models.js';
import type { LlmProvider } from './provider.js';
import type { LlmRecord, LlmRecordStore } from './records.js';

export type SlotName = 'compile.fix' | 'test.triage' | 'test.fix' | 'report.narrative' | 'explain' | 'guide' | 'skillify';
export interface SlotCall<T> {
  slot: SlotName; phaseKey: string; tier: ModelTier; system: string; prompt: string; maxTokens?: number;
  /** Schema check on parsed JSON. */
  validate: (v: unknown) => string[];
  /** Semantic check (grounding etc). */
  semantic?: (v: T) => string[];
  signal?: AbortSignal;
}
export interface SlotResult<T> { ok: boolean; value?: T; issues: string[]; record: LlmRecord }

export function extractJson(text: string): unknown {
  const fence = /```(?:json)?\s*([\s\S]*?)```/.exec(text);
  const body = fence ? fence[1]! : text;
  const start = body.search(/[{[]/);
  if (start < 0) throw new Error('no JSON in response');
  const open = body[start]!;
  const close = open === '{' ? '}' : ']';
  const end = body.lastIndexOf(close);
  return JSON.parse(body.slice(start, end + 1));
}

/** Bounded slot execution: redaction, record/replay by request hash, schema/semantic validation and budgets. */
export class SlotRunner {
  private callsByPhase = new Map<string, number>();
  constructor(
    readonly mode: LlmMode,
    private readonly provider: LlmProvider | undefined,
    readonly models: ModelSelection,
    private readonly store: LlmRecordStore,
    private readonly opts: { replayOnly?: boolean; maxCallsPerPhase?: number; maxTokensPerRun?: number; now?: () => Date } = {},
  ) {}

  get available(): boolean { return this.mode !== 'off' && (!!this.provider || !!this.opts.replayOnly) && !!this.models.model('small'); }

  describe(): { mode: LlmMode; provider: string; small?: string; default?: string; replayOnly: boolean } {
    return { mode: this.mode, provider: this.provider?.name ?? 'none', small: this.models.small, default: this.models.dflt, replayOnly: !!this.opts.replayOnly };
  }

  async run<T>(call: SlotCall<T>): Promise<SlotResult<T>> {
    if (this.mode === 'off') throw new SbuError('LLM', 'llm.mode is off');
    const model = this.models.model(call.tier);
    if (!model) throw new SbuError('LLM', 'no model configured');
    const system = redact(call.system);
    const prompt = redact(call.prompt);
    const id = sha256(canonicalJson({ slot: call.slot, model, system, prompt }));
    const existing = await this.store.get(call.slot, id);
    let text: string;
    let inputTokens = 0;
    let outputTokens = 0;
    let replayed = false;
    if (existing?.response !== undefined) { text = existing.response; replayed = true; }
    else {
      if (this.opts.replayOnly) throw new SbuError('LLM', `replay-only: no record for ${call.slot} ${id.slice(0, 12)}`);
      if (!this.provider) throw new SbuError('LLM', 'no LLM provider configured');
      const used = this.callsByPhase.get(call.phaseKey) ?? 0;
      if (this.opts.maxCallsPerPhase !== undefined && used >= this.opts.maxCallsPerPhase) throw new SbuError('BUDGET', `model call budget for ${call.phaseKey} exhausted (${used})`);
      if (this.opts.maxTokensPerRun !== undefined) {
        const total = (await this.store.all()).filter((r) => !r.replayed).reduce((s, r) => s + r.inputTokens + r.outputTokens, 0);
        if (total >= this.opts.maxTokensPerRun) throw new SbuError('BUDGET', `model token budget exhausted (${total}/${this.opts.maxTokensPerRun})`);
      }
      this.callsByPhase.set(call.phaseKey, used + 1);
      const res = await this.provider.complete({ model, system, prompt, maxTokens: call.maxTokens ?? 4096, signal: call.signal });
      text = redact(res.text);
      inputTokens = res.inputTokens;
      outputTokens = res.outputTokens;
    }
    let value: T | undefined;
    const issues: string[] = [];
    try { value = extractJson(text) as T; issues.push(...call.validate(value)); } catch (e) { issues.push(`response is not valid JSON: ${(e as Error).message}`); }
    if (!issues.length && call.semantic && value !== undefined) issues.push(...call.semantic(value));
    const record: LlmRecord = { id, slot: call.slot, phaseKey: call.phaseKey, model, tier: call.tier, request: { system, prompt }, response: text, inputTokens, outputTokens, validation: { ok: issues.length === 0, issues }, replayed, at: (this.opts.now ?? (() => new Date()))().toISOString() };
    if (replayed) await this.store.put({ ...record, id: `${id}`, replayed: false, inputTokens: existing!.inputTokens, outputTokens: existing!.outputTokens });
    else await this.store.put(record);
    return { ok: issues.length === 0, value: issues.length ? undefined : value, issues, record };
  }

  async markAccepted(record: LlmRecord, approvalId: string | undefined, accepted: boolean): Promise<void> {
    await this.store.put({ ...record, approvalId, accepted });
  }
}
