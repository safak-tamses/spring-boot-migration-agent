import type { Inventory } from '../inventory/scan.js';
import type { KnowledgeView } from '../knowledge/view.js';
import type { LoadedPolicy } from '../policy/types.js';
import type { ProjectFacts, ResolvedInputs } from '../planner/types.js';

export function projectFacts(policy: LoadedPolicy, inputs: ResolvedInputs | undefined, inventory: Inventory | undefined, llmAvailable: boolean): ProjectFacts {
  const tech = new Set(inventory?.technologies ?? []);
  const deps = inventory?.dependencies ?? [];
  return {
    usesCloud: tech.has('spring-cloud') || !!inputs?.cloud.current,
    configServer: tech.has('config-server'),
    configClient: tech.has('config-client'),
    sleuth: tech.has('sleuth'),
    springfox: tech.has('springfox'),
    enterpriseParent: inputs?.boot.source === 'enterprise-parent',
    localStart: !!inputs?.localStart.possible,
    llmMode: policy.policy.llm?.mode ?? 'off',
    llmAvailable,
    technologies: [...tech].sort(),
    dependencies: deps,
    jdkMentions: [...(inventory?.files.infra ?? []), ...(inventory?.files.ci ?? [])],
    findings: inventory?.counts ?? {},
  };
}

/** Minimum versions applicable to coordinates actually present in the build. */
export function presentMinimums(minimums: Record<string, string> | undefined, dependencies: string[]): Record<string, string> {
  const present = new Set(dependencies);
  return Object.fromEntries(Object.entries(minimums ?? {}).filter(([gaKey]) => present.has(gaKey)));
}
