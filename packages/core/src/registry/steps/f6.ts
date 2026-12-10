import { ok, skip, type StepDef } from '../types.js';
import { jumpOf, lifecycle, startupArgs } from './shared.js';

export const F6_STEPS: StepDef[] = [
  { id: 'F6.1', tool: 'mvn:lifecycle', remeasure: true, plan: (ctx, j) => ok(lifecycle(['clean', 'verify'], jumpOf(j).java.after, { rerun: ctx.policy.policy.build?.rerunFailingTestsCount ?? 1, output: 'tests-F6.json' })) },
  { id: 'F6.2', tool: 'classify', remeasure: true, plan: () => ok() },
  { id: 'F6.3', tool: 'llm:test.triage', remeasure: true, plan: (ctx) => ctx.facts.llmMode === 'off' ? skip('llm.mode is off: unclassified failures are reported as-is') : !ctx.facts.llmAvailable ? skip('no allowed model/provider configured') : ok({ reportOnly: true }) },
  { id: 'F6.4', tool: 'llm:test.fix', plan: (ctx, j) => ctx.facts.llmMode !== 'bounded' ? skip(`llm.mode is ${ctx.facts.llmMode}: bounded test fixes disabled`) : !ctx.facts.llmAvailable ? skip('no allowed model/provider configured') : ok({ jdk: jumpOf(j).java.after }) },
  { id: 'F6.5', tool: 'tests-diff', remeasure: true, plan: () => ok() },
  { id: 'F6.6', tool: 'app', remeasure: true, plan: (ctx, j) => ok({ ...startupArgs(ctx, jumpOf(j).java.after), manual: !ctx.facts.localStart, output: 'startup-jump.json' }) },
  { id: 'F6.7', tool: 'log-diff', remeasure: true, plan: (ctx) => ctx.facts.localStart ? ok() : skip('IN-11: no local startup, log diff comes from the manual startup evidence') },
  { id: 'F6.8', tool: 'migrator-cleanup', plan: (ctx, j) => ok({ ...startupArgs(ctx, jumpOf(j).java.after), startup: ctx.facts.localStart }) },
  { id: 'F6.9', tool: 'conf:SMOKE_SUITE', plan: (_c, j) => ok({ slot: 'SMOKE_SUITE', jdk: jumpOf(j).java.after }) },
  { id: 'F6.10', tool: 'mvn:dep-tree', remeasure: true, plan: (_c, j) => ok({ jdk: jumpOf(j).java.after, diff: true, output: 'deps-diff.json' }) },
  { id: 'F6.11', tool: 'conf:PERF', plan: (ctx) => ctx.knowledge.bound('PERF') ? ok({ slot: 'PERF' }) : skip('PERF slot is optional and unbound') },
];
