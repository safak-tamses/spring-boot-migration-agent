import { readUserInputs, writeUserInputs, type UserInputs } from '../inputs.js';
import { PATHS } from '../engine/paths.js';
import type { UpgradePlan } from '../planner/types.js';
import { jdkHomeFor } from '../policy/chain.js';
import { isPlaceholder } from '../policy/load.js';
import { javaReleaseOf, CLOUD_BOM } from '../pom/boot.js';
import { resolveEffectiveBoot } from '../pom/effective.js';
import { ga } from '../pom/pom-file.js';
import { collectRepoFiles } from '../pom/reactor.js';
import { parseJavaRelease } from '../steps/env.js';
import { detectCurrentBoot, selectTarget, targetOptions, type TargetOption } from '../targets/index.js';
import type { Composed } from './compose.js';

export interface UpgradeChoices {
  /** Current Boot version (static POM, else effective POM, else the user's earlier declaration). */
  current?: string;
  /** Why the current version could not be resolved. */
  reason?: string;
  /** Targets above the current version; only `selectable` ones can be chosen. */
  options: TargetOption[];
  /** A locked plan of an upgrade in progress: it continues, no new target is chosen. */
  inProgress?: UpgradePlan;
}

/**
 * Everything needed to offer the target choice, with no question asked: the current version is read from the POMs
 * (or resolved with Maven's effective POM, read-only) and only standard versions above it are offered.
 */
export async function upgradeChoices(c: Composed, opts: { signal?: AbortSignal; log?: (m: string) => void } = {}): Promise<UpgradeChoices> {
  const inProgress = await c.fs.readJson<UpgradePlan>(PATHS.planLock);
  const repo = await collectRepoFiles(c.fs);
  const ui = await readUserInputs(c.fs);
  const stat = detectCurrentBoot(repo.poms, c.policy.policy.enterprise?.parents ?? []);
  let current = stat.version;
  let reason = stat.reason;
  if (!current && stat.source !== 'mixed' && repo.poms.length) {
    const java = parseJavaRelease(javaReleaseOf(repo.poms[0]!));
    const home = java !== undefined ? jdkHomeFor(c.policy.policy, java) : undefined;
    const eff = await resolveEffectiveBoot(c.maven, { jdk: home && !isPlaceholder(home) ? java : undefined, signal: opts.signal });
    if (eff.version) {
      current = eff.version;
      reason = undefined;
      await writeUserInputs(c.fs, c.policy.policy, { declaredCurrentBoot: eff.version });
      opts.log?.(`Current Spring Boot ${eff.version} resolved from the effective POM.`);
    } else {
      reason = eff.error ?? reason;
      opts.log?.(`Effective POM: ${eff.error ?? 'no Spring Boot version'}`);
    }
  }
  current ??= ui.declaredCurrentBoot;
  const usesCloud = repo.poms.some((p) => p.allDependencies().some((d) => ga(d) === CLOUD_BOM || d.groupId === 'org.springframework.cloud'));
  return { current, reason: current ? undefined : reason, options: targetOptions(c.policy.policy, current, { usesCloud }), inProgress: inProgress ?? undefined };
}

/**
 * Record the chosen target with deterministic defaults for everything else: the base branch is the branch checked
 * out (F0.2), the application is not started locally (IN-11). No further question is needed before the run.
 */
export async function chooseTarget(c: Composed, options: TargetOption[], target: string, decidedBy: string): Promise<UserInputs> {
  await selectTarget(c.fs, c.policy.policy, options, target);
  const ui = await readUserInputs(c.fs);
  return writeUserInputs(c.fs, c.policy.policy, { localStart: ui.localStart ?? { possible: false }, decidedBy });
}
