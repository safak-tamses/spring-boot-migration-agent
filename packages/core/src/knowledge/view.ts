import { canonicalJson, sha256 } from '../util/hash.js';
import { jumpKey, minorOf } from '../util/version.js';
import type { KnowledgeBinding, KnowledgeLock } from './session.js';
import type { SlotId } from './slots.js';

/**
 * Read-only view of locked knowledge, with stale detection against current source hashes. Knowledge the policy
 * itself fixes (policy.knowledge) is bound too: it is approved with the policy and needs no lock.
 */
export class KnowledgeView {
  /** Knowledge the agent derives from the project itself (e.g. company parent pins from the parent version). */
  private derived: KnowledgeBinding[] = [];

  constructor(readonly lock: KnowledgeLock | undefined, readonly currentSources: Record<string, string>, readonly fromPolicy: KnowledgeBinding[] = []) {}

  /** Bind derived content to a slot; locked or policy knowledge of the same slot still wins. */
  derive(slot: SlotId, content: unknown): void {
    const hash = sha256(canonicalJson({ slot, scope: '', content }));
    this.derived = [...this.derived.filter((b) => b.slot !== slot), { itemId: `derived:${slot}`, slot, scope: '', source: 'derived', lines: [0, 0], hash, content, approvalId: 'derived' }];
  }

  /** Bindings of the policy's knowledge section (source "policy"). */
  static policyBindings(knowledge: Partial<Record<SlotId, unknown>> | undefined): KnowledgeBinding[] {
    return Object.entries(knowledge ?? {}).map(([slot, content]) => {
      const hash = sha256(canonicalJson({ slot, scope: '', content }));
      return { itemId: `policy:${slot}`, slot: slot as SlotId, scope: '', source: 'policy', lines: [0, 0] as [number, number], hash, content, approvalId: 'policy' };
    });
  }

  get hash(): string {
    const hashes = [...(this.lock?.bindings ?? []), ...this.fromPolicy, ...this.derived].map((b) => b.hash).sort();
    return hashes.length || this.lock ? JSON.stringify(hashes) : 'none';
  }

  stale(): string[] {
    if (!this.lock) return [];
    return this.lock.bindings.filter((b) => this.currentSources[b.source] !== this.lock!.sources[b.source]).map((b) => `${b.slot} (${b.source} changed since lock)`);
  }

  /** Locked bindings of a slot; the policy's binding only when nothing is locked; derived knowledge last. */
  bindings(slot: SlotId): KnowledgeBinding[] {
    const locked = this.lock?.bindings.filter((b) => b.slot === slot) ?? [];
    if (locked.length) return locked;
    const policy = this.fromPolicy.filter((b) => b.slot === slot);
    return policy.length ? policy : this.derived.filter((b) => b.slot === slot);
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

  /** Bound by a lock or the policy (not only derived by the agent). */
  declared(slot: SlotId): boolean { return this.bindings(slot).some((b) => b.source !== 'derived'); }
}
