import { SbuError } from '../errors.js';
import { compareMinors, minorOf } from '../util/version.js';
import type { Policy } from './types.js';

/** Policy stops strictly after `current` and up to and including `target`, in order. */
export function stopsBetween(policy: Policy, current: string, target: string): string[] {
  const cur = minorOf(current);
  const tgt = minorOf(target);
  const stops = [...policy.chain.stops].sort(compareMinors);
  if (!stops.includes(tgt)) throw new SbuError('TARGET_INVALID', `target ${tgt} is not a policy chain stop (${stops.join(', ')})`);
  if (compareMinors(tgt, cur) < 0) throw new SbuError('TARGET_INVALID', `target ${tgt} is a downgrade from ${cur}`);
  if (compareMinors(tgt, cur) === 0) throw new SbuError('TARGET_INVALID', `target ${tgt} equals the current minor`);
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
