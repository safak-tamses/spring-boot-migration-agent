import { SbuError } from '../errors.js';
import { compareMinors, compareVersions, minorOf } from '../util/version.js';
import type { Policy } from './types.js';

const EXACT_TARGET = /^\d+\.\d+\.\d+$/;

/** True when `target` names an exact version (3.5.16) rather than a minor (3.5). */
export function isExactTarget(target: string): boolean { return EXACT_TARGET.test(target.trim()); }

/**
 * Exact Boot version a target resolves to: an exact target is itself, a minor resolves to its policy pin.
 * Returns undefined when a minor has no pin.
 */
export function targetPin(policy: Policy, target: string): string | undefined {
  return isExactTarget(target) ? target.trim() : policy.boot.pins[minorOf(target)];
}

/** Whether the policy allows `target` (standard versions when listed, otherwise allowed target minors). */
export function targetAllowed(policy: Policy, target: string): string | undefined {
  const std = policy.boot.standardVersions;
  if (std?.length) {
    if (!isExactTarget(target)) return `${target} is not an exact version; choose one of the standard versions (${std.join(', ')})`;
    return std.includes(target.trim()) ? undefined : `${target} is not a standard version (${std.join(', ')})`;
  }
  return policy.chain.allowedTargets.includes(minorOf(target)) ? undefined : `${minorOf(target)} is not in chain.allowedTargets (${policy.chain.allowedTargets.join(', ')})`;
}

/**
 * Policy stops strictly after `current` and up to and including `target`, in order. An exact target in the
 * current minor (3.5.8 -> 3.5.16) is a single patch jump within that minor. Never a downgrade.
 */
export function stopsBetween(policy: Policy, current: string, target: string): string[] {
  const cur = minorOf(current);
  const tgt = minorOf(target);
  const stops = [...policy.chain.stops].sort(compareMinors);
  if (!stops.includes(tgt)) throw new SbuError('TARGET_INVALID', `target ${tgt} is not a policy chain stop (${stops.join(', ')})`);
  if (compareMinors(tgt, cur) < 0) throw new SbuError('TARGET_INVALID', `target ${tgt} is a downgrade from ${cur}`);
  if (compareMinors(tgt, cur) === 0) {
    if (isExactTarget(target) && isExactTarget(current) && compareVersions(target, current) > 0) return [tgt];
    throw new SbuError('TARGET_INVALID', `target ${target} is not above the current version ${current}`);
  }
  if (isExactTarget(target) && isExactTarget(current) && compareVersions(target, current) <= 0) throw new SbuError('TARGET_INVALID', `target ${target} is not above the current version ${current}`);
  return stops.filter((s) => compareMinors(s, cur) > 0 && compareMinors(s, tgt) <= 0);
}

/** Java release required by a Boot minor: the highest java.required entry whose key <= minor. */
export function javaFor(policy: Policy, minor: string): number | undefined {
  let best: { k: string; v: number } | undefined;
  for (const [k, v] of Object.entries(policy.java.required)) {
    if (compareMinors(k, minor) <= 0 && (!best || compareMinors(k, best.k) > 0)) best = { k, v };
  }
  return best?.v;
}

/** JDK directory for a Java release: java.jdkHomes.<release>, else the single java.home. */
export function jdkHomeFor(policy: Policy, release: number | string): string | undefined {
  return policy.java.jdkHomes?.[String(release)] || policy.java.home || undefined;
}

/** Policy path that configures the JDK for a release (for "missing or placeholder" messages). */
export function jdkPathFor(policy: Policy, release: number | string): string {
  return policy.java.jdkHomes?.[String(release)] ? `java.jdkHomes.${release}` : policy.java.home !== undefined ? 'java.home' : `java.jdkHomes.${release}`;
}
