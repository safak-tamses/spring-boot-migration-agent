import { ok, skip, type StepDef } from '../types.js';
import { jumpOf, lifecycle, startupArgs } from './shared.js';

export const F1_STEPS: StepDef[] = [
  {
    id: 'F1.1', tool: 'pom-edit:boot-version', plan: (ctx, j) => {
      const jump = jumpOf(j);
      if (ctx.facts.enterpriseParent) {
        const pin = ctx.knowledge.get<{ parent?: { pins?: Record<string, string> } }>('ENT_LIB_PINS', { to: jump.from })?.parent?.pins?.[jump.from];
        return pin ? ok({ enterprise: true, pin }) : skip('enterprise parent: no approved source-minor parent pin in ENT_LIB_PINS');
      }
      if (!jump.sourcePin) return skip(`no policy pin for source minor ${jump.from}`);
      if (jump.sourcePin === jump.fromVersion) return skip(`already at exact source pin ${jump.sourcePin}`);
      return ok({ pin: jump.sourcePin });
    },
  },
  { id: 'F1.2', tool: 'mvn:lifecycle', plan: (_c, j) => ok(lifecycle(['clean', 'compile'], jumpOf(j).java.before, { deprecation: true })) },
  { id: 'F1.3', tool: 'pom-edit:add-migrator', plan: () => ok({ ga: 'org.springframework.boot:spring-boot-properties-migrator', scope: 'runtime' }) },
  { id: 'F1.4', tool: 'properties-report', plan: (ctx, j) => ok({ mode: ctx.facts.localStart ? 'startup' : 'metadata', ...startupArgs(ctx, jumpOf(j).java.before), targetPin: jumpOf(j).toPin }) },
  { id: 'F1.5', tool: 'mvn:dep-analyze', plan: (_c, j) => ok({ jdk: jumpOf(j).java.before }) },
  { id: 'F1.6', tool: 'mvn:lifecycle', remeasure: true, plan: (_c, j) => ok(lifecycle(['clean', 'verify'], jumpOf(j).java.before, { output: 'tests-F1.json' })) },
];
