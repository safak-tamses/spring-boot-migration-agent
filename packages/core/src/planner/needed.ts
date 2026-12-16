import { isExactTarget, jdkPathFor } from '../policy/chain.js';
import { isPlaceholder, policyValue } from '../policy/load.js';
import { presentMinimums } from '../registry/facts.js';
import type { JumpFacts, PlanContext } from './types.js';

/** Java releases the plan needs: current, every jump before/after and the rewrite JDK. */
export function neededJavaReleases(ctx: PlanContext, jumps: JumpFacts[] = []): number[] {
  const set = new Set<number>();
  if (ctx.inputs?.java.current) set.add(ctx.inputs.java.current);
  for (const j of jumps) { set.add(j.java.before); set.add(j.java.after); set.add(j.java.rewriteJdk); }
  return [...set].sort((a, b) => a - b);
}

/** Only the policy paths this plan actually uses must be exact (not the whole file). */
export function neededPolicyPaths(ctx: PlanContext, jumps: JumpFacts[]): string[] {
  const p = ctx.policy.policy;
  const paths = new Set<string>(['tools.rewrite.plugin']);
  const pin = ctx.inputs?.target?.pin;
  const exactTarget = !!pin && isExactTarget(pin) && !!p.boot.standardVersions?.includes(pin);
  jumps.forEach((j) => {
    // An exact standard target is its own pin; intermediate stops need theirs.
    if (!(j.final && exactTarget)) paths.add(`boot.pins.${j.to}`);
    paths.add(`tools.rewrite.recipes.${j.key}.recipe`);
    paths.add(`tools.rewrite.recipes.${j.key}.artifacts`);
    if (ctx.facts.usesCloud) paths.add(`cloud.trains.${j.to}.version`);
    if (p.java.migration?.enabled && j.java.after > j.java.before && p.java.migration.recipes?.[String(j.java.after)]) paths.add(`java.migration.recipes.${j.java.after}`);
    for (const ga of Object.keys(presentMinimums(p.java.minimumVersions?.[String(j.java.after)], ctx.facts.dependencies))) paths.add(`java.minimumVersions.${j.java.after}.${ga}`);
  });
  for (const r of neededJavaReleases(ctx, jumps)) paths.add(jdkPathFor(p, r));
  if (p.tools.maven?.home !== undefined) paths.add('tools.maven.home');
  for (const ga of Object.keys(presentMinimums(p.dependencies?.minimums, ctx.facts.dependencies))) paths.add(`dependencies.minimums.${ga}`);
  return [...paths].sort();
}

export function unresolvedPaths(ctx: PlanContext, paths: string[]): string[] {
  const out: string[] = [];
  for (const path of paths) {
    const v = policyValue(ctx.policy.policy, path);
    if (v === undefined || v === null || v === '' || isPlaceholder(v) || (Array.isArray(v) && (v.length === 0 || v.some(isPlaceholder)))) out.push(path);
  }
  for (const j of Object.values(ctx.policy.policy.dependencies?.swaps ?? {})) for (const s of j) if (s.version && isPlaceholder(s.version)) out.push(`dependencies.swaps(${s.from}).version`);
  return out;
}
