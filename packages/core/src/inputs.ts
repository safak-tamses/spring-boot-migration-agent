import { SbuError } from './errors.js';
import { PATHS } from './engine/paths.js';
import type { Policy } from './policy/types.js';
import type { NodeFileSystem } from './util/fs.js';
import { targetAllowed } from './policy/chain.js';

export interface LocalStart { possible: boolean; profile?: string; module?: string; healthUrl?: string }
/** `.spring-upgrade/user-inputs.json`: the only place user answers are stored. Never contains secrets. */
export interface UserInputs {
  version: 1;
  /** Exact standard version (3.5.16) or, for policies without standard versions, a minor (3.5). */
  targetBoot?: string;
  baseBranch?: string;
  /** Name of the upgrade branch the agent creates from the base branch. */
  workBranch?: string;
  /** Work item (TEAM-1234) every agent commit message starts with; company hooks refuse commits without it. */
  workItem?: string;
  changeRequest?: string;
  localStart?: LocalStart;
  deploymentCeiling?: string;
  /** Optional declaration of the current Boot version; a mismatch with the POM is a validation error. */
  declaredCurrentBoot?: string;
  decidedBy?: string;
  updatedAt?: string;
}
export type UserInputsPatch = Partial<Omit<UserInputs, 'version'>>;

const KEYS = new Set(['version', 'targetBoot', 'baseBranch', 'workBranch', 'workItem', 'changeRequest', 'localStart', 'deploymentCeiling', 'declaredCurrentBoot', 'decidedBy', 'updatedAt']);

/** Team name, a dash and the work number: COMPASS-1234. */
export const WORK_ITEM_PATTERN = /^[A-Z][A-Z0-9_]*-\d+$/;

/** Why a branch name is not usable (git check-ref-format rules that matter in practice), or undefined. */
export function branchNameProblem(name: string): string | undefined {
  const n = name.trim();
  if (!n) return 'the branch name is empty';
  if (!/^[\w./-]+$/.test(n)) return 'use letters, digits, ".", "_", "-" and "/" only';
  if (n.startsWith('/') || n.endsWith('/') || n.endsWith('.') || n.startsWith('-') || n.includes('..') || n.includes('//') || /(^|\/)\./.test(n) || n.endsWith('.lock')) return 'not a valid Git branch name';
  return undefined;
}

/** Normalise a work item answer (compass-1234 -> COMPASS-1234); undefined when it does not match TEAM-1234. */
export function normalizeWorkItem(v: string): string | undefined {
  const s = v.trim().toUpperCase();
  return WORK_ITEM_PATTERN.test(s) ? s : undefined;
}

export function validateUserInputs(policy: Policy, inputs: UserInputs): string[] {
  const issues: string[] = [];
  for (const k of Object.keys(inputs)) if (!KEYS.has(k)) issues.push(`unknown field "${k}"`);
  if (inputs.targetBoot !== undefined) {
    if (!/^\d+\.\d+(\.\d+)?$/.test(inputs.targetBoot.trim())) issues.push(`targetBoot "${inputs.targetBoot}" must look like 3.5 or 3.5.16`);
    else {
      const why = targetAllowed(policy, inputs.targetBoot);
      if (why) issues.push(`targetBoot ${why}`);
    }
  }
  if (inputs.baseBranch !== undefined && !/^[\w./-]+$/.test(inputs.baseBranch)) issues.push(`baseBranch "${inputs.baseBranch}" is not a valid branch name`);
  if (inputs.workBranch !== undefined) { const why = branchNameProblem(inputs.workBranch); if (why) issues.push(`workBranch "${inputs.workBranch}": ${why}`); }
  if (inputs.workItem !== undefined && !WORK_ITEM_PATTERN.test(inputs.workItem)) issues.push(`workItem "${inputs.workItem}" must look like TEAM-1234 (team name, dash, work number)`);
  if (inputs.changeRequest !== undefined && policy.changeRequest?.pattern && !new RegExp(policy.changeRequest.pattern).test(inputs.changeRequest)) issues.push(`changeRequest "${inputs.changeRequest}" does not match policy pattern ${policy.changeRequest.pattern}`);
  if (inputs.localStart) {
    if (typeof inputs.localStart.possible !== 'boolean') issues.push('localStart.possible must be true or false');
    if (inputs.localStart.healthUrl) { try { new URL(inputs.localStart.healthUrl); } catch { issues.push('localStart.healthUrl is not a URL'); } }
  }
  if (inputs.deploymentCeiling !== undefined) {
    const envs = policy.deployment?.environments ?? [];
    if (!envs.includes(inputs.deploymentCeiling)) issues.push(`deploymentCeiling "${inputs.deploymentCeiling}" is not in deployment.environments`);
    else if (policy.deployment?.ceiling && envs.indexOf(inputs.deploymentCeiling) > envs.indexOf(policy.deployment.ceiling)) issues.push(`deploymentCeiling "${inputs.deploymentCeiling}" exceeds the policy ceiling ${policy.deployment.ceiling}`);
  }
  if (inputs.declaredCurrentBoot !== undefined && !/^\d+\.\d+(\.\d+)?$/.test(inputs.declaredCurrentBoot)) issues.push('declaredCurrentBoot must look like 3.4 or 3.4.2');
  return issues;
}

export async function readUserInputs(fs: NodeFileSystem): Promise<UserInputs> {
  return (await fs.readJson<UserInputs>(PATHS.userInputs)) ?? { version: 1 };
}

export async function writeUserInputs(fs: NodeFileSystem, policy: Policy, patch: UserInputsPatch, now: () => Date = () => new Date()): Promise<UserInputs> {
  const current = await readUserInputs(fs);
  const next: UserInputs = { ...current, ...stripUndefined(patch), version: 1, updatedAt: now().toISOString() };
  const issues = validateUserInputs(policy, next);
  if (issues.length) throw new SbuError('INPUT_INVALID', `user inputs invalid:\n  - ${issues.join('\n  - ')}`, issues);
  await fs.writeJson(PATHS.userInputs, next);
  return next;
}

function stripUndefined<T extends object>(o: T): Partial<T> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as Partial<T>;
}
