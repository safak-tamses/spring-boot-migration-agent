import type { NodeFileSystem } from '../util/fs.js';

export const LLM_DIR = '.spring-upgrade/llm';
export interface LlmRecord {
  id: string; slot: string; phaseKey: string; model: string; tier: string;
  request: { system: string; prompt: string };
  response?: string; inputTokens: number; outputTokens: number;
  validation: { ok: boolean; issues: string[] };
  replayed: boolean; at: string; approvalId?: string; accepted?: boolean;
}

/** Hash-addressed, redacted model call records under .spring-upgrade/llm/<slot>/<hash>.json. */
export class LlmRecordStore {
  constructor(private readonly fs: NodeFileSystem) {}
  file(slot: string, id: string): string { return `${LLM_DIR}/${slot.replace(/[^\w.-]/g, '_')}/${id}.json`; }
  async get(slot: string, id: string): Promise<LlmRecord | undefined> { return this.fs.readJson<LlmRecord>(this.file(slot, id)); }
  async put(r: LlmRecord): Promise<void> { await this.fs.writeJson(this.file(r.slot, r.id), r); }
  async all(): Promise<LlmRecord[]> {
    const out: LlmRecord[] = [];
    for (const slot of await this.fs.list(LLM_DIR)) for (const f of await this.fs.list(`${LLM_DIR}/${slot}`)) {
      if (f.endsWith('.json')) { const r = await this.fs.readJson<LlmRecord>(`${LLM_DIR}/${slot}/${f}`); if (r) out.push(r); }
    }
    return out.sort((a, b) => a.at.localeCompare(b.at));
  }
}

export interface CostRow { slot: string; model: string; calls: number; replayed: number; inputTokens: number; outputTokens: number; cost?: number }
export interface CostSummary { rows: CostRow[]; calls: number; inputTokens: number; outputTokens: number; cost?: number; priced: boolean; unpricedModels: string[] }

/** Token usage per slot/model; monetary cost only when every recorded model has pricing. */
export function summarizeCost(records: LlmRecord[], pricing: Record<string, { inputPerMTok: number; outputPerMTok: number }> = {}): CostSummary {
  const rows = new Map<string, CostRow>();
  for (const r of records) {
    const key = `${r.slot}|${r.model}`;
    const row = rows.get(key) ?? { slot: r.slot, model: r.model, calls: 0, replayed: 0, inputTokens: 0, outputTokens: 0 };
    row.calls++;
    if (r.replayed) row.replayed++;
    else { row.inputTokens += r.inputTokens; row.outputTokens += r.outputTokens; }
    rows.set(key, row);
  }
  const unpriced = new Set<string>();
  for (const row of rows.values()) {
    const p = pricing[row.model];
    if (p) row.cost = (row.inputTokens * p.inputPerMTok + row.outputTokens * p.outputPerMTok) / 1_000_000;
    else unpriced.add(row.model);
  }
  const list = [...rows.values()].sort((a, b) => a.slot.localeCompare(b.slot) || a.model.localeCompare(b.model));
  const priced = list.length > 0 && unpriced.size === 0;
  return {
    rows: list, calls: list.reduce((s, r) => s + r.calls, 0), inputTokens: list.reduce((s, r) => s + r.inputTokens, 0), outputTokens: list.reduce((s, r) => s + r.outputTokens, 0),
    cost: priced ? list.reduce((s, r) => s + (r.cost ?? 0), 0) : undefined, priced, unpricedModels: [...unpriced].sort(),
  };
}
