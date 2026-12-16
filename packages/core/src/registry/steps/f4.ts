import { ok, skip, type StepDef } from '../types.js';
import { jumpOf } from './shared.js';
import type { PlanContext } from '../../planner/types.js';

/** Corporate groups: from the policy and from ENT_LIB_PINS (derived from the company parent's groupId). */
export function corporateGroups(ctx: Pick<PlanContext, 'policy' | 'knowledge'>): string[] {
  return [...new Set([...(ctx.policy.policy.enterprise?.groups ?? []), ...(ctx.knowledge.get<{ groups?: string[] }>('ENT_LIB_PINS')?.groups ?? [])])];
}

export const F4_STEPS: StepDef[] = [
  {
    id: 'F4.1', tool: 'pom-edit:cloud-bom', plan: (ctx, j) => {
      if (!ctx.facts.usesCloud) return skip('Spring Cloud is not used');
      const c = jumpOf(j).cloud;
      return c ? ok({ train: c.train, version: c.version, minimum: c.minimum }) : skip(`no Spring Cloud train pinned for ${jumpOf(j).to}`);
    },
  },
  {
    id: 'F4.2', tool: 'conf:ENT_LIB_PINS', plan: (ctx, j) => {
      const pins = ctx.knowledge.get<{ parent?: { ga: string; pins?: Record<string, string> }; libraries?: Record<string, Record<string, string>>; allowSnapshots?: boolean }>('ENT_LIB_PINS', { from: jumpOf(j).from, to: jumpOf(j).to });
      const to = jumpOf(j).to;
      const parentPin = pins?.parent?.pins?.[to];
      const libs = Object.fromEntries(Object.entries(pins?.libraries ?? {}).filter(([gaKey, v]) => v[to] && ctx.facts.dependencies.includes(gaKey)).map(([gaKey, v]) => [gaKey, v[to]!]));
      if (!parentPin && !Object.keys(libs).length) return skip('no approved corporate parent/library pin applies to this jump');
      return ok({ parent: pins?.parent?.ga, parentPin, libraries: libs, allowSnapshots: !!(pins?.allowSnapshots || ctx.policy.policy.enterprise?.allowSnapshots), sourceBoot: ctx.inputs?.boot.version, groups: corporateGroups(ctx) });
    },
  },
  { id: 'F4.3', tool: 'pom-edit:managed-versions', plan: (ctx, j) => ok({ minimums: ctx.policy.policy.dependencies?.minimums ?? {}, boot: jumpOf(j).toPin }) },
  { id: 'F4.4', tool: 'pom-edit:coordinate-swaps', plan: (_c, j) => jumpOf(j).swaps?.length ? ok({ swaps: jumpOf(j).swaps }) : skip(`no coordinate swaps defined for ${jumpOf(j).key}`) },
  {
    id: 'F4.5', tool: 'pom-edit:tracing', plan: (ctx, j) => {
      if (jumpOf(j).key !== '2.7->3.0') return skip('tracing migration only applies to 2.7->3.0');
      if (!ctx.facts.sleuth && !ctx.facts.springfox) return skip('no Sleuth/Springfox usage');
      return ok({ slot: 'TRACING_STACK' });
    },
  },
  { id: 'F4.6', tool: 'mvn:dep-tree', remeasure: true, plan: (_c, j) => ok({ jdk: jumpOf(j).java.after, rules: true, output: `deps-${jumpOf(j).id}.json` }) },
];
