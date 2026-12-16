import { existsSync } from 'node:fs';
import * as path from 'node:path';
import {
  collectRepoFiles, describeTarget, detectCurrentBoot, enterpriseParentsOf, PATHS, readUserInputs, SbuError, selectTarget, targetOptions, writeUserInputs,
  CLOUD_BOM, ga, type Composed, type CurrentBoot, type RepoFiles, type TargetOption, type UserInputsPatch,
} from '@spring-upgrade/core';
import { managedPolicyPath, managedPolicyPaths, upgradeChoices, writeManagedPolicy } from '@spring-upgrade/core/node';
import { table } from '../io.js';
import type { CliContext } from '../runtime.js';

/** `sbu init --maven <dir> --java <dir>`: write the embedded policy with these paths (git-ignored, never committed). */
export async function cmdInit(ctx: CliContext): Promise<number> {
  const root = path.resolve(ctx.io.cwd, (ctx.opts.repo as string) ?? '.');
  const file = managedPolicyPath(root);
  const known = managedPolicyPaths(root);
  const mavenHome = (ctx.opts.maven as string | undefined) ?? known?.mavenHome;
  const javaHome = (ctx.opts.java as string | undefined) ?? known?.javaHome;
  if (known && !ctx.opts.maven && !ctx.opts.java && known.mavenHome && known.javaHome) { ctx.print(`policy already exists: ${path.relative(root, file)} (Maven ${known.mavenHome}, JDK ${known.javaHome})`); return 0; }
  if (!mavenHome || !javaHome) throw new SbuError('USAGE', 'usage: sbu init --maven <Maven installation directory> --java <JDK 17+ directory>');
  const existed = existsSync(file);
  writeManagedPolicy(root, { mavenHome, javaHome });
  ctx.print(`${existed ? 'updated' : 'created'} ${path.relative(root, file)} (embedded policy; Maven ${mavenHome}, JDK ${javaHome}); it is git-ignored and never committed`);
  return 0;
}

export async function inspectProject(c: Composed): Promise<{ repo: RepoFiles; current: CurrentBoot; usesCloud: boolean }> {
  const repo = await collectRepoFiles(c.fs);
  const current = detectCurrentBoot(repo.poms, enterpriseParentsOf(repo.poms, c.policy.policy.enterprise?.parents));
  const usesCloud = repo.poms.some((p) => p.allDependencies().some((d) => ga(d) === CLOUD_BOM || d.groupId === 'org.springframework.cloud'));
  return { repo, current, usesCloud };
}

export async function loadTargets(c: Composed): Promise<{ current: CurrentBoot; options: TargetOption[]; usesCloud: boolean; warnings: string[] }> {
  const { current, usesCloud } = await inspectProject(c);
  // Same resolution as the wizard and VS Code: static POM first, then the effective POM (company parents).
  const ch = await upgradeChoices(c);
  if (ch.blocked) throw new SbuError('UNSUPPORTED', ch.blocked);
  const resolved: CurrentBoot = ch.current && !current.version ? { ...current, version: ch.current, source: current.refs.some((r) => r.kind === 'enterprise-parent') ? 'enterprise-parent' : current.source, reason: undefined } : current;
  return { current: resolved, options: ch.options, usesCloud, warnings: [ch.reason && !ch.current ? `current Boot: ${ch.reason}` : undefined].filter(Boolean) as string[] };
}

export async function cmdTargets(ctx: CliContext): Promise<number> {
  const c = await ctx.core();
  const t = await loadTargets(c);
  if (ctx.json) { ctx.print(JSON.stringify({ current: t.current, options: t.options, warnings: t.warnings }, null, 2)); return 0; }
  ctx.print(`current Boot: ${t.current.version ?? 'unresolved'} (${t.current.source})`);
  for (const w of t.warnings) ctx.io.err(`warning: ${w}`);
  ctx.print(table(t.options.map((o) => [o.target, o.jumps.map((j) => `${j.to}${j.pin && j.pin !== o.pin ? ` (${j.pin})` : ''}`).join(' → '), o.java, o.cloudTrain, o.selectable ? 'yes' : `no: ${o.reason}`]), ['target', 'path', 'java', 'cloud', 'selectable']));
  if (!t.options.length) ctx.print('no standard version above the current version');
  return 0;
}

export async function cmdTarget(ctx: CliContext): Promise<number> {
  const target = ctx.args[0];
  if (!target) throw new SbuError('USAGE', 'usage: sbu target <version>');
  const c = await ctx.core();
  const t = await loadTargets(c);
  const inputs = await selectTarget(c.fs, c.policy.policy, t.options, target);
  const o = t.options.find((x) => x.target === inputs.targetBoot)!;
  ctx.print(`target set: ${describeTarget(o)}`);
  if (c.fs.exists(PATHS.planLock)) ctx.io.err('warning: a plan lock exists; the baseline (F0) must be re-planned for a different target (sbu restart J0/F0 only before the work branch exists).');
  return 0;
}

export async function cmdInputs(ctx: CliContext): Promise<number> {
  const c = await ctx.core();
  const s = (k: string) => (typeof ctx.opts[k] === 'string' ? (ctx.opts[k] as string) : undefined);
  const patch: UserInputsPatch = {};
  if (s('base-branch')) patch.baseBranch = s('base-branch');
  if (s('cr')) patch.changeRequest = s('cr');
  if (s('work-branch')) patch.workBranch = s('work-branch');
  if (s('work-item')) patch.workItem = s('work-item')!.trim().toUpperCase();
  if (s('ceiling')) patch.deploymentCeiling = s('ceiling');
  if (s('declared-current')) patch.declaredCurrentBoot = s('declared-current');
  if (s('local-start')) {
    const v = s('local-start')!;
    if (!/^(yes|no)$/i.test(v)) throw new SbuError('USAGE', '--local-start must be yes or no');
    patch.localStart = { possible: /^yes$/i.test(v), profile: s('profile'), module: s('module'), healthUrl: s('health-url') };
  } else if (s('profile') || s('module') || s('health-url')) throw new SbuError('USAGE', '--profile/--module/--health-url require --local-start yes');
  if (Object.keys(patch).length) await writeUserInputs(c.fs, c.policy.policy, { ...patch, decidedBy: ctx.decider() });
  const current = await readUserInputs(c.fs);
  ctx.print(ctx.json ? JSON.stringify(current, null, 2) : table(Object.entries(current).filter(([k]) => k !== 'version').map(([k, v]) => [k, typeof v === 'object' ? JSON.stringify(v) : String(v)]), ['input', 'value']));
  return 0;
}
