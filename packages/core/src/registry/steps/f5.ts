import { ok, skip, type StepDef } from '../types.js';
import { jumpOf, lifecycle } from './shared.js';

export const F5_STEPS: StepDef[] = [
  {
    id: 'F5.1', tool: 'codemod', plan: (ctx, j) => ok({
      jump: jumpOf(j).key,
      properties: ctx.policy.policy.dependencies?.propertyRenames?.[jumpOf(j).key] ?? {},
      packages: ctx.policy.policy.dependencies?.packageRenames?.[jumpOf(j).key] ?? {},
    }),
  },
  { id: 'F5.2', tool: 'mvn:lifecycle', remeasure: true, plan: (_c, j) => ok(lifecycle(['clean', 'test-compile'], jumpOf(j).java.after, { tolerateFailure: true, clusters: true, output: 'clusters-F5.json' })) },
  { id: 'F5.3', tool: 'llm:compile.fix', plan: (ctx, j) => ctx.facts.llmMode === 'off' ? skip('llm.mode is off') : !ctx.facts.llmAvailable ? skip('no allowed model/provider configured') : ok({ jdk: jumpOf(j).java.after, mode: ctx.facts.llmMode }) },
  { id: 'F5.4', tool: 'approval:manual-clusters', remeasure: true, plan: (_c, j) => ok({ jdk: jumpOf(j).java.after }) },
  { id: 'F5.5', tool: 'checklist-status', remeasure: true, plan: (_c, j) => ok({ jump: jumpOf(j).key }) },
];
