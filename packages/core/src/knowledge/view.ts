import { jumpKey, minorOf } from '../util/version.js';
import type { KnowledgeBinding, KnowledgeLock } from './session.js';
import type { SlotId } from './slots.js';

/** Read-only view of locked knowledge, with stale detection against current source hashes. */
export class KnowledgeView {
  constructor(readonly lock: KnowledgeLock | undefined, readonly currentSources: Record<string, string>) {}

  get hash(): string { return this.lock ? JSON.stringify(this.lock.bindings.map((b) => b.hash).sort()) : 'none'; }

  stale(): string[] {
    if (!this.lock) return [];
    return this.lock.bindings.filter((b) => this.currentSources[b.source] !== this.lock!.sources[b.source]).map((b) => `${b.slot} (${b.source} changed since lock)`);
  }

  bindings(slot: SlotId): KnowledgeBinding[] { return this.lock?.bindings.filter((b) => b.slot === slot) ?? []; }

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
