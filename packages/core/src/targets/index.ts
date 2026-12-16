import { SbuError } from '../errors.js';
import { writeUserInputs, type UserInputs } from '../inputs.js';
import { isExactTarget, javaFor, stopsBetween, targetAllowed, targetPin } from '../policy/chain.js';
import { isPlaceholder } from '../policy/load.js';
import type { Policy } from '../policy/types.js';
import { bootRefOf, type BootRef, type BootSourceKind } from '../pom/boot.js';
import type { PomFile } from '../pom/pom-file.js';
import type { NodeFileSystem } from '../util/fs.js';
import { compareMinors, compareVersions, jumpKey, minorOf } from '../util/version.js';

export interface CurrentBoot { version?: string; minor?: string; source: BootSourceKind | 'mixed' | 'unresolved'; refs: BootRef[]; reason?: string }

/** Static detection: one version across the reactor, otherwise unresolved (never guessed). */
export function detectCurrentBoot(poms: PomFile[], enterpriseParents: readonly string[] = []): CurrentBoot {
  const refs = poms.map((p) => bootRefOf(p, enterpriseParents)).filter((r) => r.kind !== 'none');
  if (!refs.length) return { source: 'unresolved', refs, reason: 'no Spring Boot parent, BOM import or spring-boot.version property found' };
  if (refs.some((r) => r.kind === 'enterprise-parent')) return { source: 'unresolved', refs, reason: 'enterprise parent: the Boot version needs the effective POM (F0.2 / IN-04)' };
  const versions = [...new Set(refs.map((r) => r.version).filter(Boolean) as string[])];
  if (versions.length > 1) return { source: 'mixed', refs, reason: `modules declare different Boot versions: ${versions.join(', ')}` };
  if (!versions.length || versions[0]!.includes('${')) return { source: 'unresolved', refs, reason: 'Boot version is not statically resolvable' };
  const kinds = [...new Set(refs.map((r) => r.kind))];
  return { version: versions[0], minor: minorOf(versions[0]!), source: kinds.length === 1 ? kinds[0]! : 'mixed', refs };
}

export interface TargetOption {
  /** What the developer picks and user-inputs.json records: an exact standard version, or a minor (legacy policies). */
  target: string;
  minor: string;
  pin?: string;
  selectable: boolean;
  reason?: string;
  recommended: boolean;
  jumps: { id: string; key: string; from: string; to: string; pin?: string; java?: number; cloud?: string; recipe?: string }[];
  java?: number;
  cloudTrain?: string;
}

/** Candidate targets above the current version: the policy's standard versions, or its chain stops. */
function candidates(policy: Policy, current: string | undefined): string[] {
  const std = policy.boot.standardVersions;
  if (std?.length) {
    const sorted = [...std].sort(compareVersions);
    if (!current) return sorted;
    // An exact current version compares exactly; a bare minor (3.5) only offers higher minors.
    return sorted.filter((v) => isExactTarget(current) ? compareVersions(v, current) > 0 : compareMinors(v, current) > 0);
  }
  return [...policy.chain.stops].sort(compareMinors).filter((m) => !current || compareMinors(m, current) > 0);
}

/** Selectability, jumps and Java/Cloud for every target above the current version, computed only from policy. */
export function targetOptions(policy: Policy, current: string | undefined, opts: { usesCloud?: boolean } = {}): TargetOption[] {
  const out: TargetOption[] = [];
  for (const target of candidates(policy, current)) {
    const minor = minorOf(target);
    const pin = targetPin(policy, target);
    const opt: TargetOption = { target, minor, pin, selectable: true, recommended: false, jumps: [], java: javaFor(policy, minor), cloudTrain: policy.cloud?.trains?.[minor]?.train };
    const reasons: string[] = [];
    if (!current) reasons.push('current Boot version unresolved');
    const notAllowed = targetAllowed(policy, target);
    if (notAllowed) reasons.push(notAllowed.includes('allowedTargets') ? 'not an allowed target (intermediate stop only)' : notAllowed);
    if (current) {
      try {
        const path = stopsBetween(policy, current, target);
        let from = minorOf(current);
        path.forEach((to, i) => {
          const key = jumpKey(from, to);
          const last = i === path.length - 1;
          opt.jumps.push({ id: `J${i + 1}`, key, from, to, pin: last ? pin : policy.boot.pins[to], java: javaFor(policy, to), cloud: policy.cloud?.trains?.[to]?.version, recipe: policy.tools.rewrite.recipes[key]?.recipe });
          from = to;
        });
      } catch (e) { reasons.push((e as Error).message); }
      for (const j of opt.jumps) {
        if (!j.pin || isPlaceholder(j.pin)) reasons.push(`no exact Boot pin for ${j.to}`);
        if (!j.recipe || isPlaceholder(j.recipe)) reasons.push(`no rewrite recipe for ${j.key}`);
        if (j.java === undefined) reasons.push(`no java.required entry covering ${j.to}`);
        if (opts.usesCloud && (!policy.cloud?.trains?.[j.to] || isPlaceholder(policy.cloud.trains[j.to]!.version))) reasons.push(`Spring Cloud is used but no train is pinned for ${j.to}`);
      }
    }
    if (reasons.length) { opt.selectable = false; opt.reason = [...new Set(reasons)].join('; '); }
    out.push(opt);
  }
  const best = [...out].reverse().find((o) => o.selectable);
  if (best) best.recommended = true;
  return out;
}

export function describeTarget(o: TargetOption): string {
  const path = o.jumps.map((j) => `${j.to}${j.pin ? ` (${j.pin})` : ''}`).join(' → ');
  const parts = [o.pin ?? o.minor, path ? `path: ${path}` : '', o.java ? `Java ${o.java}` : '', o.cloudTrain ? `Cloud ${o.cloudTrain}` : ''];
  if (o.recommended) parts.push('highest');
  if (!o.selectable) parts.push(`not selectable: ${o.reason}`);
  return parts.filter(Boolean).join(' · ');
}

export async function selectTarget(fs: NodeFileSystem, policy: Policy, options: TargetOption[], target: string): Promise<UserInputs> {
  const t = target.trim();
  const o = options.find((x) => x.target === t) ?? (isExactTarget(t) ? undefined : options.find((x) => x.minor === minorOf(t) && x.target === x.minor));
  if (!o) throw new SbuError('TARGET_INVALID', `${target} is not an upgrade target above the current version (options: ${options.map((x) => x.target).join(', ') || 'none'})`);
  if (!o.selectable) throw new SbuError('TARGET_INVALID', `${o.target} is not selectable: ${o.reason}`);
  return writeUserInputs(fs, policy, { targetBoot: o.target });
}
