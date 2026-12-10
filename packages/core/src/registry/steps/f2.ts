import { presentMinimums } from '../facts.js';
import { ok, skip, type StepDef } from '../types.js';
import { jumpOf, lifecycle } from './shared.js';

export const F2_STEPS: StepDef[] = [
  { id: 'F2.1', tool: 'pom-edit:java-release', plan: (_c, j) => ok({ release: jumpOf(j).java.after }) },
  {
    id: 'F2.2', tool: 'pom-edit:minimum-versions', plan: (ctx, j) => {
      const mins = presentMinimums(ctx.policy.policy.java.minimumVersions?.[String(jumpOf(j).java.after)], ctx.facts.dependencies);
      return Object.keys(mins).length ? ok({ minimums: mins }) : skip('no policy Java minimum applies to coordinates present in the build');
    },
  },
  {
    id: 'F2.3', tool: 'rewrite', plan: (ctx, j) => {
      const m = ctx.policy.policy.java.migration;
      const recipe = m?.recipes?.[String(jumpOf(j).java.after)];
      if (!m?.enabled) return skip('java.migration.enabled is false');
      if (!recipe) return skip(`no Java migration recipe for release ${jumpOf(j).java.after}`);
      return ok({ recipe, artifacts: m.artifacts ?? [], plugin: ctx.policy.policy.tools.rewrite.plugin, jdk: jumpOf(j).java.after });
    },
  },
  { id: 'F2.4', tool: 'scan:java-risks', plan: (_c, j) => ok({ release: jumpOf(j).java.after }) },
  {
    id: 'F2.5', tool: 'llm:compile.fix', plan: (ctx, j) => ctx.facts.llmMode === 'off' ? skip('llm.mode is off: compile errors go to manual work') : !ctx.facts.llmAvailable ? skip('no allowed model/provider configured') : ok({ jdk: jumpOf(j).java.after, mode: ctx.facts.llmMode }),
  },
  { id: 'F2.6', tool: 'approval:ci-jdk', plan: (ctx, j) => ok({ files: ctx.facts.jdkMentions, release: jumpOf(j).java.after }) },
  { id: 'F2.7', tool: 'mvn:lifecycle', remeasure: true, plan: (_c, j) => ok(lifecycle(['clean', 'verify'], jumpOf(j).java.after, { output: 'tests-F2.json' })) },
];
