import { failed, passed } from './common.js';
import type { StepContext } from './context.js';
import type { StepOutcome } from '../engine/types.js';
import { parsePatch, patchesEqual } from './patch.js';
import { compareByContent } from './patch-content.js';

export const PATCH = 'target/rewrite/rewrite.patch';

export function rewriteArgs(goal: 'dryRun' | 'run', a: { plugin: string; recipe: string; artifacts: string[] }): string[] {
  return [`org.openrewrite.maven:rewrite-maven-plugin:${a.plugin}:${goal}`, `-Drewrite.activeRecipes=${a.recipe}`, `-Drewrite.recipeArtifactCoordinates=${a.artifacts.join(',')}`, '-Drewrite.exportDatatables=true', '-Drewrite.failOnDryRunResults=false'];
}

export async function rewriteDryRun(ctx: StepContext, a: { plugin: string; recipe: string; artifacts: string[]; jdk?: number }): Promise<{ ok: boolean; patch: string; log: string }> {
  await ctx.fs.remove(PATCH);
  const res = await ctx.maven.run(rewriteArgs('dryRun', a), { jdk: a.jdk, signal: ctx.signal });
  const log = await ctx.log(`rewrite-dryrun.log`, res.stdout + res.stderr);
  const patch = (await ctx.fs.readOptional(PATCH)) ?? '';
  return { ok: res.code === 0 && !res.timedOut, patch, log };
}

export async function rewriteRun(ctx: StepContext, a: { plugin: string; recipe: string; artifacts: string[]; jdk?: number }): Promise<{ ok: boolean; diff: string; log: string }> {
  const res = await ctx.maven.run(rewriteArgs('run', a), { jdk: a.jdk, signal: ctx.signal });
  const log = await ctx.log(`rewrite-run.log`, res.stdout + res.stderr);
  const diff = await ctx.git.diff();
  return { ok: res.code === 0 && !res.timedOut, diff, log };
}

/**
 * Dry-run vs run: equal patch text is enough; otherwise the authoritative check is by content (base + dry-run
 * patch == file after the run), because two diff tools may align the same edit differently.
 */
export async function compareRewrite(ctx: StepContext, dry: string, runDiff: string) {
  const eol = ctx.policy.policy.gateContract?.normalizeLineEndings !== false;
  const text = patchesEqual(dry, runDiff, eol);
  if (text.equal) return { ...text, method: 'text' as const };
  const content = await compareByContent(ctx.exec, ctx.fs.root, dry, 'HEAD', (f) => ctx.fs.readOptional(f), parsePatch(runDiff, eol).map((f) => f.path), eol);
  return { ...content, details: text.details, textEqual: false };
}

/** Full recipe execution used by F2.3: dry-run, run, compare. */
export async function rewriteDryRunAndRun(ctx: StepContext, a: { plugin: string; recipe: string; artifacts: string[]; jdk?: number }, name: string): Promise<StepOutcome> {
  const dry = await rewriteDryRun(ctx, a);
  if (!dry.ok) return failed(`${a.recipe} dry-run failed`, { log: dry.log });
  await ctx.artifact(`${name}-dryrun.patch`, dry.patch);
  const run = await rewriteRun(ctx, a);
  if (!run.ok) return failed(`${a.recipe} run failed`, { log: run.log });
  await ctx.artifact(`${name}-run.patch`, run.diff);
  const cmp = await compareRewrite(ctx, dry.patch, run.diff);
  await ctx.artifact(`${name}.json`, { recipe: a.recipe, patchEqual: cmp.equal, ...cmp });
  return passed(`${a.recipe}: ${run.diff ? 'changes applied' : 'no changes'}; dry-run ${cmp.equal ? '==' : '!='} run`, { patchEqual: cmp.equal, ...cmp }, { commitKind: 'automation' });
}
