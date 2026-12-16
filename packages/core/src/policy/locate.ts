import { existsSync, readFileSync } from 'node:fs';
import * as path from 'node:path';
import { SbuError } from '../errors.js';
import { parsePolicy } from './load.js';
import type { LoadedPolicy } from './types.js';

/** The generated (embedded) policy first, then hand-written ones. */
export const POLICY_CANDIDATES = ['.spring-upgrade/policy/policy.yaml', 'policy.yaml', '.spring-upgrade/policy.yaml'];

/** Explicit --policy first, then the generated .spring-upgrade/policy/policy.yaml, then policy.yaml files. */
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
  throw new SbuError('POLICY_MISSING', `no policy found in ${repoRoot} (looked for ${POLICY_CANDIDATES.join(', ')}); create it with "sbu init --maven <maven home> --java <JDK home>" (or open the project in VS Code with the Spring Upgrade extension)`);
}

export function loadPolicyFile(file: string): LoadedPolicy {
  return parsePolicy(readFileSync(file, 'utf8'), file);
}
