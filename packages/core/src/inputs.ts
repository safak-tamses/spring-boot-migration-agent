import { SbuError } from './errors.js';
import { PATHS } from './engine/paths.js';
import type { Policy } from './policy/types.js';
import type { NodeFileSystem } from './util/fs.js';
import { minorOf } from './util/version.js';

export interface LocalStart { possible: boolean; profile?: string; module?: string; healthUrl?: string }
/** `.spring-upgrade/user-inputs.json`: the only place user answers are stored. Never contains secrets. */
export interface UserInputs {
  version: 1;
  targetBoot?: string;
  baseBranch?: string;
  changeRequest?: string;
  localStart?: LocalStart;
  deploymentCeiling?: string;
  /** Optional declaration of the current Boot version; a mismatch with the POM is a validation error. */
  declaredCurrentBoot?: string;
  decidedBy?: string;
  updatedAt?: string;
}
export type UserInputsPatch = Partial<Omit<UserInputs, 'version'>>;

const KEYS = new Set(['version', 'targetBoot', 'baseBranch', 'changeRequest', 'localStart', 'deploymentCeiling', 'declaredCurrentBoot', 'decidedBy', 'updatedAt']);

export function validateUserInputs(policy: Policy, inputs: UserInputs): string[] {
  const issues: string[] = [];
  for (const k of Object.keys(inputs)) if (!KEYS.has(k)) issues.push(`unknown field "${k}"`);
  if (inputs.targetBoot !== undefined) {
    const t = minorOf(inputs.targetBoot);
    if (!/^\d+\.\d+$/.test(t)) issues.push(`targetBoot "${inputs.targetBoot}" is not a minor version`);
    else if (!policy.chain.allowedTargets.includes(t)) issues.push(`targetBoot ${t} is not in policy chain.allowedTargets (${policy.chain.allowedTargets.join(', ')})`);
  }
  if (inputs.baseBranch !== undefined && !/^[\w./-]+$/.test(inputs.baseBranch)) issues.push(`baseBranch "${inputs.baseBranch}" is not a valid branch name`);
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
