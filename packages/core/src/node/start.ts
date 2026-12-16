import { branchNameProblem, normalizeWorkItem, readUserInputs, writeUserInputs, type UserInputs } from '../inputs.js';
import { PATHS } from '../engine/paths.js';
import type { UpgradePlan } from '../planner/types.js';
import { jdkHomeFor } from '../policy/chain.js';
import { isPlaceholder } from '../policy/load.js';
import { bootNotEditable, enterpriseParentsOf, parentVersionFor, javaReleaseOf, CLOUD_BOM } from '../pom/boot.js';
import { SbuError } from '../errors.js';
import { resolveEffectiveBoot } from '../pom/effective.js';
import { ga } from '../pom/pom-file.js';
import { collectRepoFiles } from '../pom/reactor.js';
import { parseJavaRelease } from '../steps/env.js';
import { deriveEnterprisePins } from '../steps/f0.js';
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
  /** The project cannot be upgraded here (e.g. Boot inherited from a company parent); no target is offered. */
  blocked?: string;
}

/**
 * Everything needed to offer the target choice, with no question asked: the current version is read from the POMs
 * (or resolved with Maven's effective POM, read-only) and only standard versions above it are offered.
 */
export async function upgradeChoices(c: Composed, opts: { signal?: AbortSignal; log?: (m: string) => void } = {}): Promise<UpgradeChoices> {
  const inProgress = await c.fs.readJson<UpgradePlan>(PATHS.planLock);
  const repo = await collectRepoFiles(c.fs);
  const ui = await readUserInputs(c.fs);
  const stat = detectCurrentBoot(repo.poms, enterpriseParentsOf(repo.poms, c.policy.policy.enterprise?.parents));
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
  // Two ways to declare Boot: in the project (starter parent, BOM import, property) or through a company parent whose
  // version follows the Boot version it brings (checked with the effective POM). Anything else is refused here.
  const company = stat.refs.find((r) => r.kind === 'enterprise-parent');
  let blocked = company ? undefined : bootNotEditable(repo.poms, stat.refs);
  if (company && current && company.parentVersion && !parentVersionFor(company.parentVersion, current, current)) {
    blocked = deriveEnterprisePins(c.policy.policy, company.coordinate!, company.parentVersion, current) as string;
  }
  if (company && !blocked && current) opts.log?.(`Spring Boot ${current} comes from the company parent ${company.coordinate}:${company.parentVersion}; the upgrade moves that parent to the version of the target.`);
  if (blocked && !inProgress) return { current, reason: blocked, options: [], blocked };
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

export interface BaseBranchChoices { current?: string; branches: string[] }

/** The local branches the upgrade branch can be created from; the checked-out one first. */
export async function baseBranchChoices(c: Composed): Promise<BaseBranchChoices> {
  const current = await c.git.currentBranch();
  const all = await c.git.localBranches();
  return { current, branches: [...(current ? [current] : []), ...all.filter((b) => b !== current && !b.startsWith('upgrade/spring-boot-'))] };
}

/**
 * Record the developer's base branch (IN-01). A branch other than the checked-out one is checked out now, with a
 * clean tree only, so the baseline, the target list and the upgrade branch all start from it.
 */
export async function chooseBaseBranch(c: Composed, branch: string, decidedBy: string): Promise<UserInputs> {
  const current = await c.git.currentBranch();
  if (branch !== current) {
    const dirty = await c.git.dirty();
    if (dirty.length) throw new SbuError('STATE', `cannot switch to ${branch}: the working tree has changes (${dirty.slice(0, 5).join(', ')}); commit or discard them first`);
    await c.git.checkout(branch);
  }
  return writeUserInputs(c.fs, c.policy.policy, { baseBranch: branch, decidedBy });
}

/** Default name of the upgrade branch: upgrade/spring-boot-<target>-<work item>. */
export function defaultWorkBranch(target: string, workItem?: string): string {
  return `upgrade/spring-boot-${target}${workItem ? `-${workItem}` : ''}`;
}

/** Answer check for the work item question (TEAM-1234). */
export function workItemProblem(v: string): string | undefined {
  return normalizeWorkItem(v) ? undefined : 'enter the work item as TEAM-1234 (team name, dash, work number), e.g. COMPASS-1234';
}

/** Answer check for the branch name question; `existing` are the local branches (a branch is never reused). */
export function workBranchProblem(v: string, existing: readonly string[]): string | undefined {
  return branchNameProblem(v) ?? (existing.includes(v.trim()) ? `branch ${v.trim()} already exists; choose another name` : undefined);
}

/** Record the work item every agent commit message starts with (COMPASS-1234). */
export async function chooseWorkItem(c: Composed, item: string, decidedBy: string): Promise<UserInputs> {
  const n = normalizeWorkItem(item);
  if (!n) throw new SbuError('INPUT_INVALID', workItemProblem(item)!);
  return writeUserInputs(c.fs, c.policy.policy, { workItem: n, decidedBy });
}

/** Record the name of the upgrade branch the agent creates from the base branch. */
export async function chooseWorkBranch(c: Composed, name: string, decidedBy: string): Promise<UserInputs> {
  const why = workBranchProblem(name, await c.git.localBranches());
  if (why) throw new SbuError('INPUT_INVALID', why);
  return writeUserInputs(c.fs, c.policy.policy, { workBranch: name.trim(), decidedBy });
}
