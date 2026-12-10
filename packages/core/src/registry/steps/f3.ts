import { ok, skip, type StepDef } from '../types.js';
import { jumpOf, lifecycle } from './shared.js';

const rw = (ctx: Parameters<StepDef['plan']>[0], j: Parameters<StepDef['plan']>[1]) => ({ recipe: jumpOf(j).recipe, artifacts: jumpOf(j).recipeArtifacts, plugin: ctx.policy.policy.tools.rewrite.plugin, jdk: jumpOf(j).java.rewriteJdk });

export const F3_STEPS: StepDef[] = [
  { id: 'F3.1', tool: 'rewrite:dryRun', plan: (ctx, j) => ok(rw(ctx, j)) },
  { id: 'F3.2', tool: 'patch-analyze', plan: () => ok({ patch: 'target/rewrite/rewrite.patch' }) },
  { id: 'F3.3', tool: 'approval:rewrite-patch', plan: () => ok({ patch: 'target/rewrite/rewrite.patch' }) },
  { id: 'F3.4', tool: 'rewrite:run', plan: (ctx, j) => ok(rw(ctx, j)) },
  { id: 'F3.5', tool: 'pom-edit:pin-versions', plan: (ctx, j) => ctx.facts.enterpriseParent ? skip('enterprise parent: target parent pin is applied by F4.2') : ok({ boot: jumpOf(j).toPin, cloud: jumpOf(j).cloud?.version }) },
  { id: 'F3.6', tool: 'mvn:lifecycle', remeasure: true, plan: (_c, j) => ok(lifecycle(['clean', 'test-compile'], jumpOf(j).java.after, { tolerateFailure: true, output: 'compile-errors-F3.json' })) },
  { id: 'F3.7', tool: 'scan:residual', remeasure: true, plan: (_c, j) => ok({ jump: jumpOf(j).key }) },
];
