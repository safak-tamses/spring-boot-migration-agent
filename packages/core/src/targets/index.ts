import type { VersionCatalog, Availability } from '../artifactory/catalog.js';
import { SbuError } from '../errors.js';
import { writeUserInputs, type UserInputs } from '../inputs.js';
import { javaFor, stopsBetween } from '../policy/chain.js';
import { isPlaceholder } from '../policy/load.js';
import type { Policy } from '../policy/types.js';
import { BOOT_BOM, bootRefOf, type BootRef, type BootSourceKind } from '../pom/boot.js';
import type { PomFile } from '../pom/pom-file.js';
import type { NodeFileSystem } from '../util/fs.js';
import { compareMinors, jumpKey, minorOf } from '../util/version.js';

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
  minor: string;
  pin?: string;
  selectable: boolean;
  reason?: string;
  recommended: boolean;
  jumps: { id: string; key: string; from: string; to: string; pin?: string; java?: number; cloud?: string; recipe?: string }[];
  java?: number;
  cloudTrain?: string;
  availability: Availability;
}

/** Selectability, jumps, Java/Cloud and catalog availability, computed only from policy. */
export async function targetOptions(policy: Policy, current: string | undefined, catalog?: VersionCatalog, opts: { usesCloud?: boolean; signal?: AbortSignal; refresh?: boolean } = {}): Promise<TargetOption[]> {
  const out: TargetOption[] = [];
  const stops = [...policy.chain.stops].sort(compareMinors);
  for (const minor of stops) {
    if (current && compareMinors(minor, current) <= 0) continue;
    const pin = policy.boot.pins[minor];
    const opt: TargetOption = { minor, pin, selectable: true, recommended: false, jumps: [], java: javaFor(policy, minor), cloudTrain: policy.cloud?.trains?.[minor]?.train, availability: 'unknown' };
    const reasons: string[] = [];
    if (!current) reasons.push('current Boot version unresolved');
    if (!policy.chain.allowedTargets.includes(minor)) reasons.push('not an allowed target (intermediate stop only)');
    if (current) {
      const path = stopsBetween(policy, current, minor);
      let from = minorOf(current);
      path.forEach((to, i) => {
        const key = jumpKey(from, to);
        opt.jumps.push({ id: `J${i + 1}`, key, from, to, pin: policy.boot.pins[to], java: javaFor(policy, to), cloud: policy.cloud?.trains?.[to]?.version, recipe: policy.tools.rewrite.recipes[key]?.recipe });
        from = to;
      });
      for (const j of opt.jumps) {
        if (!j.pin || isPlaceholder(j.pin)) reasons.push(`no exact Boot pin for ${j.to}`);
        if (!j.recipe || isPlaceholder(j.recipe)) reasons.push(`no rewrite recipe for ${j.key}`);
        if (j.java === undefined) reasons.push(`no java.required entry covering ${j.to}`);
        if (opts.usesCloud && (!policy.cloud?.trains?.[j.to] || isPlaceholder(policy.cloud.trains[j.to]!.version))) reasons.push(`Spring Cloud is used but no train is pinned for ${j.to}`);
      }
    }
    if (pin && !isPlaceholder(pin) && catalog?.configured) opt.availability = await catalog.availability(BOOT_BOM, pin, { signal: opts.signal });
    if (reasons.length) { opt.selectable = false; opt.reason = [...new Set(reasons)].join('; '); }
    out.push(opt);
  }
  const best = [...out].reverse().find((o) => o.selectable);
  if (best) best.recommended = true;
  return out;
}

export function describeTarget(o: TargetOption): string {
  const path = o.jumps.map((j) => j.to).join(' → ');
  const parts = [`${o.minor}${o.pin ? ` (pin ${o.pin})` : ''}`, path ? `path: ${path}` : '', o.java ? `Java ${o.java}` : '', o.cloudTrain ? `Cloud ${o.cloudTrain}` : '', `artifact: ${o.availability}`];
  if (o.recommended) parts.push('recommended');
  if (!o.selectable) parts.push(`not selectable: ${o.reason}`);
  return parts.filter(Boolean).join(' · ');
}

export async function selectTarget(fs: NodeFileSystem, policy: Policy, options: TargetOption[], minor: string): Promise<UserInputs> {
  const o = options.find((x) => x.minor === minorOf(minor));
  if (!o) throw new SbuError('TARGET_INVALID', `${minor} is not a policy stop above the current version (options: ${options.map((x) => x.minor).join(', ') || 'none'})`);
  if (!o.selectable) throw new SbuError('TARGET_INVALID', `${o.minor} is not selectable: ${o.reason}`);
  return writeUserInputs(fs, policy, { targetBoot: o.minor });
}
