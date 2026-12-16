import { canonicalJson, sha256 } from '../util/hash.js';
import { jumpKey, minorOf } from '../util/version.js';
import type { KnowledgeBinding, KnowledgeLock } from './session.js';
import type { SlotId } from './slots.js';

/**
 * Read-only view of locked knowledge, with stale detection against current source hashes. Knowledge the policy
 * itself fixes (policy.knowledge) is bound too: it is approved with the policy and needs no lock.
 */
export class KnowledgeView {
  constructor(readonly lock: KnowledgeLock | undefined, readonly currentSources: Record<string, string>, readonly fromPolicy: KnowledgeBinding[] = []) {}

  /** Bindings of the policy's knowledge section (source "policy"). */
  static policyBindings(knowledge: Partial<Record<SlotId, unknown>> | undefined): KnowledgeBinding[] {
    return Object.entries(knowledge ?? {}).map(([slot, content]) => {
      const hash = sha256(canonicalJson({ slot, scope: '', content }));
      return { itemId: `policy:${slot}`, slot: slot as SlotId, scope: '', source: 'policy', lines: [0, 0] as [number, number], hash, content, approvalId: 'policy' };
    });
  }

  get hash(): string {
    const hashes = [...(this.lock?.bindings ?? []), ...this.fromPolicy].map((b) => b.hash).sort();
    return hashes.length || this.lock ? JSON.stringify(hashes) : 'none';
  }

  stale(): string[] {
    if (!this.lock) return [];
    return this.lock.bindings.filter((b) => this.currentSources[b.source] !== this.lock!.sources[b.source]).map((b) => `${b.slot} (${b.source} changed since lock)`);
  }

  /** Locked bindings of a slot; the policy's binding only when nothing is locked for that slot. */
  bindings(slot: SlotId): KnowledgeBinding[] {
    const locked = this.lock?.bindings.filter((b) => b.slot === slot) ?? [];
    return locked.length ? locked : this.fromPolicy.filter((b) => b.slot === slot);
  }

  /** Most specific binding: exact jump key, then target minor, then unscoped. */
  get<T = Record<string, unknown>>(slot: SlotId, ctx: { from?: string; to?: string } = {}): T | undefined {
    const list = this.bindings(slot);
    const keys = [ctx.from && ctx.to ? jumpKey(ctx.from, ctx.to) : '', ctx.to ? minorOf(ctx.to) : '', ''].filter((k, i, a) => a.indexOf(k) === i);
    for (const k of keys) {
      const b = list.find((x) => x.scope === k);
      if (b) return b.content as T;
    }
    return undefined;
  }

  bound(slot: SlotId): boolean { return this.bindings(slot).length > 0; }
}
