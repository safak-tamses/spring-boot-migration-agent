import { existsSync, readFileSync } from 'node:fs';
import * as path from 'node:path';
import { SbuError } from '../errors.js';
import { parsePolicy } from './load.js';
import type { LoadedPolicy } from './types.js';

export const POLICY_CANDIDATES = ['policy.yaml', '.spring-upgrade/policy.yaml', '.spring-upgrade/policy/policy.yaml'];

/** Explicit --policy first, then root policy.yaml, then .spring-upgrade/policy.yaml (and the VS Code managed path). */
export function locatePolicy(repoRoot: string, explicit?: string): string {
  if (explicit) {
    const p = path.resolve(repoRoot, explicit);
    if (!existsSync(p)) throw new SbuError('POLICY_MISSING', `policy not found: ${p}`);
    return p;
  }
  for (const c of POLICY_CANDIDATES) {
    const p = path.join(repoRoot, c);
    if (existsSync(p)) return p;
  }
  throw new SbuError('POLICY_MISSING', `no policy found in ${repoRoot} (looked for ${POLICY_CANDIDATES.join(', ')}); run "sbu init" and complete the placeholders with approved values`);
}

export function loadPolicyFile(file: string): LoadedPolicy {
  return parsePolicy(readFileSync(file, 'utf8'), file);
}
