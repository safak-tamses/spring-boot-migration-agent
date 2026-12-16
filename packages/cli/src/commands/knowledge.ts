import { SbuError, SLOT_IDS } from '@spring-upgrade/core';
import { table } from '../io.js';
import type { CliContext } from '../runtime.js';

/** Local knowledge files (optional): the policy's knowledge section already binds what the runbook needs. */
export async function cmdKnowledge(ctx: CliContext): Promise<number> {
  const sub = ctx.args[0] ?? 'status';
  const c = await ctx.core();
  const k = c.knowledgeSession;
  switch (sub) {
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
      ctx.print(`bound slots (policy or lock): ${bound.join(', ') || 'none'}${c.knowledge.stale().length ? `\nSTALE: ${c.knowledge.stale().join('; ')}` : ''}`);
      return 0;
    }
    case 'lock': {
      const lock = await k.lock();
      ctx.print(`knowledge.lock.json written with ${lock.bindings.length} approved binding(s): ${[...new Set(lock.bindings.map((b) => b.slot))].join(', ') || 'none'}`);
      return 0;
    }
    default: throw new SbuError('USAGE', 'usage: sbu knowledge <status|propose|lock>');
  }
}
