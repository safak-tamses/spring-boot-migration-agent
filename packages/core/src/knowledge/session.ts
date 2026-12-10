import type { ApprovalStore } from '../approvals.js';
import { SbuError } from '../errors.js';
import type { NodeFileSystem } from '../util/fs.js';
import { canonicalJson, sha256, shortId } from '../util/hash.js';
import { slotSpec, type SlotId } from './slots.js';

export interface KnowledgeItem {
  id: string;
  slot: SlotId;
  /** Optional scope: a Boot minor ("3.5") or jump key ("3.4->3.5"); empty = all. */
  scope: string;
  source: string;
  lines: [number, number];
  content: unknown;
  hash: string;
  issues: string[];
}
export interface KnowledgeBinding { itemId: string; slot: SlotId; scope: string; source: string; lines: [number, number]; hash: string; content: unknown; approvalId: string }
export interface KnowledgeLock { version: 1; sources: Record<string, string>; bindings: KnowledgeBinding[]; lockedAt: string }

export const KNOWLEDGE_LOCK = '.spring-upgrade/knowledge.lock.json';
export const DEFAULT_KNOWLEDGE_DIRS = ['knowledge', '.spring-upgrade/knowledge', '.spring-upgrade/cache/confluence/pages'];

/** Parse knowledge markdown: blocks marked with <!-- slot: X --> (and optional <!-- scope: 3.5 -->) followed by a ```json fence. */
export function parseKnowledgeMarkdown(source: string, text: string): KnowledgeItem[] {
  const lines = text.split(/\r?\n/);
  const out: KnowledgeItem[] = [];
  let slot: string | undefined;
  let scope = '';
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i]!;
    const s = /<!--\s*slot:\s*([A-Z_]+)\s*-->/.exec(l);
    if (s) { slot = s[1]; scope = ''; }
    const sc = /<!--\s*scope:\s*([\d.>-]+)\s*-->/.exec(l);
    if (sc) scope = sc[1]!;
    if (slot && /^```json\s*$/.test(l.trim())) {
      const start = i + 1;
      let end = start;
      while (end < lines.length && lines[end]!.trim() !== '```') end++;
      const body = lines.slice(start, end).join('\n');
      let content: unknown;
      const issues: string[] = [];
      try { content = JSON.parse(body); } catch (e) { issues.push(`invalid JSON: ${(e as Error).message}`); }
      const spec = slotSpec(slot);
      if (!spec) issues.push(`unknown slot ${slot}`);
      else if (content !== undefined) issues.push(...spec.validate(content));
      const hash = sha256(canonicalJson({ slot, scope, content: content ?? body }));
      out.push({ id: shortId(source, slot, scope, hash), slot: slot as SlotId, scope, source, lines: [start + 1, end], content, hash, issues });
      slot = undefined;
      scope = '';
      i = end;
    }
  }
  return out;
}

/** Knowledge lifecycle: discovered -> proposed (approval) -> approved -> locked. Fetching is never approval. */
export class KnowledgeSession {
  constructor(private readonly fs: NodeFileSystem, private readonly approvals: ApprovalStore, private readonly dirs: string[] = DEFAULT_KNOWLEDGE_DIRS, private readonly now: () => Date = () => new Date()) {}

  async sources(): Promise<Record<string, string>> {
    const out: Record<string, string> = {};
    for (const d of this.dirs) {
      for (const f of await this.fs.list(d)) {
        if (!f.endsWith('.md')) continue;
        const rel = `${d}/${f}`;
        out[rel] = sha256((await this.fs.read(rel)).replace(/\r\n/g, '\n'));
      }
    }
    return out;
  }

  async items(): Promise<KnowledgeItem[]> {
    const out: KnowledgeItem[] = [];
    for (const rel of Object.keys(await this.sources())) out.push(...parseKnowledgeMarkdown(rel, await this.fs.read(rel)));
    return out;
  }

  async status(): Promise<(KnowledgeItem & { approval?: string; state: 'invalid' | 'unproposed' | 'pending' | 'approved' | 'rejected' })[]> {
    return (await this.items()).map((it) => {
      if (it.issues.length) return { ...it, state: 'invalid' as const };
      const a = this.approvals.find(`knowledge:${it.slot}:${it.scope}:${it.source}`, it.hash);
      return { ...it, approval: a?.id, state: a ? a.status : 'unproposed' as const };
    });
  }

  /** Open approval requests for valid, unproposed items. */
  async propose(): Promise<string[]> {
    const ids: string[] = [];
    for (const it of await this.items()) {
      if (it.issues.length) continue;
      const a = await this.approvals.request({ kind: 'knowledge', ref: `knowledge:${it.slot}:${it.scope}:${it.source}`, fingerprint: it.hash, title: `Approve ${it.slot}${it.scope ? ` (${it.scope})` : ''} from ${it.source}:${it.lines[0]}-${it.lines[1]}`, details: JSON.stringify(it.content, null, 2) });
      if (a.status === 'pending') ids.push(a.id);
    }
    return ids;
  }

  /** Write knowledge.lock.json with approved items only; conflicting approved items abort. */
  async lock(): Promise<KnowledgeLock> {
    const status = await this.status();
    const approved = status.filter((s) => s.state === 'approved');
    const byKey = new Map<string, typeof approved>();
    for (const a of approved) byKey.set(`${a.slot}|${a.scope}`, [...(byKey.get(`${a.slot}|${a.scope}`) ?? []), a]);
    const conflicts = [...byKey.entries()].filter(([, v]) => new Set(v.map((x) => canonicalJson(x.content))).size > 1).map(([k]) => k);
    if (conflicts.length) throw new SbuError('INPUT_INVALID', `conflicting approved knowledge for ${conflicts.join(', ')}; reject one of the items first`);
    const lock: KnowledgeLock = {
      version: 1, sources: await this.sources(), lockedAt: this.now().toISOString(),
      bindings: approved.map((a) => ({ itemId: a.id, slot: a.slot, scope: a.scope, source: a.source, lines: a.lines, hash: a.hash, content: a.content, approvalId: a.approval! })),
    };
    await this.fs.writeJson(KNOWLEDGE_LOCK, lock);
    return lock;
  }
}
