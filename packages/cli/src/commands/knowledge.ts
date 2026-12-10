import { cacheManifest, CONFLUENCE_ENV, SbuError, SLOT_IDS, type Composed, type SyncResult } from '@spring-upgrade/core';
import { syncKnowledge } from '@spring-upgrade/core/node';
import { table } from '../io.js';
import type { CliContext } from '../runtime.js';

/** Sync Confluence (cache write). Synced pages are knowledge sources, not approved knowledge. */
export async function prepareKnowledge(ctx: CliContext, c: Composed, mode: 'auto' | 'refresh'): Promise<SyncResult> {
  const r = await syncKnowledge(c, mode, { signal: ctx.signal, progress: (m) => { if (!ctx.json) ctx.io.err(`  ${m}`); } });
  if (r.status === 'needs-token') ctx.io.err(`Confluence: token missing; set ${CONFLUENCE_ENV.token} (CONF slots stay unbound until approved knowledge exists)`);
  for (const w of r.warnings) ctx.io.err(`warning: ${w}`);
  return r;
}

export async function cmdKnowledge(ctx: CliContext): Promise<number> {
  const sub = ctx.args[0] ?? 'status';
  const c = await ctx.core();
  const k = c.knowledgeSession;
  switch (sub) {
    case 'sync':
    case 'refresh': {
      const r = await prepareKnowledge(ctx, c, sub === 'refresh' ? 'refresh' : 'auto');
      ctx.print(ctx.json ? JSON.stringify(r) : `Confluence: ${r.status} (${r.pages} page(s)). Next: sbu knowledge propose`);
      return 0;
    }
    case 'propose': {
      const ids = await k.propose();
      ctx.print(ids.length ? `${ids.length} approval request(s) opened: ${ids.join(', ')}\nReview with sbu approvals, decide with sbu approve <id>, then sbu knowledge lock` : 'nothing new to propose');
      return 0;
    }
    case 'status': {
      const st = await k.status();
      if (ctx.json) { ctx.print(JSON.stringify(st, null, 2)); return 0; }
      ctx.print(table(st.map((s) => [s.slot, s.scope || '*', s.state, s.approval ?? '', `${s.source}:${s.lines[0]}`, s.issues.join('; ')]), ['slot', 'scope', 'state', 'approval', 'source', 'issues']));
      const bound = SLOT_IDS.filter((x) => c.knowledge.bound(x));
      ctx.print(`locked slots: ${bound.join(', ') || 'none'}${c.knowledge.stale().length ? `\nSTALE: ${c.knowledge.stale().join('; ')}` : ''}`);
      return 0;
    }
    case 'lock': {
      const lock = await k.lock();
      ctx.print(`knowledge.lock.json written with ${lock.bindings.length} approved binding(s): ${[...new Set(lock.bindings.map((b) => b.slot))].join(', ') || 'none'}`);
      return 0;
    }
    case 'info': {
      const m = await cacheManifest(c.fs);
      const info = { confluence: c.confluence ? { baseUrl: c.confluence.baseUrl, cql: c.confluence.cql, token: c.confluence.credentials ? `present (${c.confluence.credentialSource})` : 'missing' } : 'not configured', cache: m ? { pages: m.pages.length, syncedAt: m.syncedAt } : 'empty', directories: c.knowledgeDirs };
      ctx.print(JSON.stringify(info, null, 2));
      return 0;
    }
    case 'clear': {
      await c.fs.remove('.spring-upgrade/cache/confluence');
      ctx.print('Confluence cache cleared');
      return 0;
    }
    default: throw new SbuError('USAGE', 'usage: sbu knowledge <sync|refresh|propose|status|lock|info|clear>');
  }
}
