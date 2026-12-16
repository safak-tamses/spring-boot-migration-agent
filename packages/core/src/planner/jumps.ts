import { javaFor, stopsBetween, targetAllowed, targetPin } from '../policy/chain.js';
import { compareVersions, jumpKey, minorOf } from '../util/version.js';
import type { JumpFacts, PlanContext } from './types.js';

/**
 * Derive J1..Jn from policy stops; never skips an intermediate stop. `target` is an exact standard version
 * (3.5.16) or a minor (3.5, resolved to its pin). Intermediate stops use their policy pin, the last jump the target.
 * Problems are returned, not guessed around.
 */
export function deriveJumps(ctx: PlanContext, current: string, target: string): { jumps: JumpFacts[]; problems: string[] } {
  const p = ctx.policy.policy;
  const problems: string[] = [];
  const notAllowed = targetAllowed(p, target);
  if (notAllowed) problems.push(`target ${notAllowed}`);
  const finalPin = targetPin(p, target);
  let stops: string[];
  try { stops = stopsBetween(p, current, finalPin ?? target); } catch (e) { return { jumps: [], problems: [...problems, (e as Error).message] }; }
  const jumps: JumpFacts[] = [];
  let from = minorOf(current);
  let fromVersion = current;
  let javaBefore = ctx.inputs?.java.current ?? javaFor(p, from) ?? 0;
  if (!ctx.inputs?.java.current) problems.push('current Java release unresolved (IN-06)');
  stops.forEach((to, i) => {
    const key = jumpKey(from, to);
    const final = i === stops.length - 1;
    const toPin = (final ? finalPin : p.boot.pins[to]) ?? '';
    // Source preparation (F1.1) only moves up to the source minor's pin, never down and never past the target.
    const minorPin = p.boot.pins[from];
    const sourcePin = from !== to && minorPin && compareVersions(minorPin, fromVersion) > 0 ? minorPin : fromVersion;
    const recipe = p.tools.rewrite.recipes[key];
    if (!toPin) problems.push(final ? `target ${target} has no exact version (boot.pins.${to} missing)` : `boot.pins.${to} missing`);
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
      id: `J${i + 1}`, index: i + 1, key, final, from, to, fromVersion, sourcePin, toPin,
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
