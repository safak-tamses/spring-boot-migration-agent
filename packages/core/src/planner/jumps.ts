import { javaFor, stopsBetween } from '../policy/chain.js';
import { compareVersions, jumpKey, minorOf } from '../util/version.js';
import type { JumpFacts, PlanContext } from './types.js';

/** Derive J1..Jn from policy stops; never skips an intermediate stop. Problems are returned, not guessed around. */
export function deriveJumps(ctx: PlanContext, current: string, targetMinor: string): { jumps: JumpFacts[]; problems: string[] } {
  const p = ctx.policy.policy;
  const problems: string[] = [];
  if (!p.chain.allowedTargets.includes(targetMinor)) problems.push(`target ${targetMinor} is not in chain.allowedTargets`);
  let stops: string[];
  try { stops = stopsBetween(p, current, targetMinor); } catch (e) { return { jumps: [], problems: [...problems, (e as Error).message] }; }
  const jumps: JumpFacts[] = [];
  let from = minorOf(current);
  let fromVersion = current;
  let javaBefore = ctx.inputs?.java.current ?? javaFor(p, from) ?? 0;
  if (!ctx.inputs?.java.current) problems.push('current Java release unresolved (IN-06)');
  stops.forEach((to, i) => {
    const key = jumpKey(from, to);
    const toPin = p.boot.pins[to] ?? '';
    const recipe = p.tools.rewrite.recipes[key];
    if (!toPin) problems.push(`boot.pins.${to} missing`);
    if (!recipe) problems.push(`tools.rewrite.recipes.${key} missing`);
    const required = javaFor(p, to);
    if (required === undefined) problems.push(`java.required has no entry covering ${to}`);
    const after = Math.max(javaBefore, required ?? javaBefore);
    let cloud: JumpFacts['cloud'];
    if (ctx.facts.usesCloud) {
      const t = p.cloud?.trains?.[to];
      if (!t) problems.push(`Spring Cloud is used but cloud.trains.${to} is missing`);
      else {
        if (t.minimum && compareVersions(t.version, t.minimum) < 0) problems.push(`cloud.trains.${to}.version ${t.version} is below minimum ${t.minimum}`);
        cloud = { ...t };
      }
    }
    jumps.push({
      id: `J${i + 1}`, index: i + 1, key, final: i === stops.length - 1, from, to, fromVersion, sourcePin: p.boot.pins[from], toPin,
      recipe: recipe?.recipe ?? '', recipeArtifacts: recipe?.artifacts ?? [], cloud,
      java: { before: javaBefore, after, rewriteJdk: after, recipe: p.java.migration?.enabled ? p.java.migration.recipes?.[String(after)] : undefined },
      banned: p.dependencies?.banned ?? [], swaps: p.dependencies?.swaps?.[key] ?? [],
      deploymentCeiling: ctx.inputs?.deploymentCeiling ?? p.deployment?.ceiling,
    });
    from = to;
    fromVersion = toPin;
    javaBefore = after;
  });
  return { jumps, problems };
}
