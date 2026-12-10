import { existsSync } from 'node:fs';
import * as path from 'node:path';
import {
  collectRepoFiles, describeTarget, detectCurrentBoot, PATHS, POLICY_CANDIDATES, readUserInputs, SbuError, selectTarget, targetOptions, writeUserInputs,
  CLOUD_BOM, ga, type Composed, type CurrentBoot, type RepoFiles, type TargetOption, type UserInputsPatch, type VersionCatalog,
} from '@spring-upgrade/core';
import { openCatalog } from '@spring-upgrade/core/node';
import { table } from '../io.js';
import type { CliContext } from '../runtime.js';
import { EXAMPLE_KNOWLEDGE, EXAMPLE_POLICY } from '../example-policy.js';

export async function cmdInit(ctx: CliContext): Promise<number> {
  const root = path.resolve(ctx.io.cwd, (ctx.opts.repo as string) ?? '.');
  const existing = POLICY_CANDIDATES.map((c) => path.join(root, c)).find((p) => existsSync(p));
  const { promises: fsp } = await import('node:fs');
  if (existing) ctx.print(`policy already exists: ${path.relative(root, existing) || existing} (unchanged)`);
  else {
    await fsp.writeFile(path.join(root, 'policy.yaml'), EXAMPLE_POLICY);
    ctx.print('wrote policy.yaml (example). Its <...> placeholders are NOT approved pins: fill them with approved values before planning.');
  }
  const kdir = path.join(root, 'knowledge');
  if (!existsSync(path.join(kdir, 'upgrade-knowledge.md'))) {
    await fsp.mkdir(kdir, { recursive: true });
    await fsp.writeFile(path.join(kdir, 'upgrade-knowledge.md'), EXAMPLE_KNOWLEDGE);
    ctx.print('wrote knowledge/upgrade-knowledge.md (example sources; propose/approve/lock before use)');
  }
  return 0;
}

/** Spring Boot BOM catalogue; refresh failures fall back to cache with a warning. Saving is the caller's decision. */
export async function bootCatalog(c: Composed, opts: { refresh?: boolean; save?: boolean; signal?: AbortSignal } = {}): Promise<{ catalog: VersionCatalog; warning?: string }> {
  const catalog = await openCatalog(c);
  let warning: string | undefined;
  if (catalog.configured) {
    try { await catalog.get('org.springframework.boot:spring-boot-dependencies', { refresh: opts.refresh, signal: opts.signal }); }
    catch (e) { warning = `Artifactory catalog unavailable (${(e as Error).message}); using cached data`; }
    if (opts.save) await catalog.save();
  }
  return { catalog, warning };
}

export async function inspectProject(c: Composed): Promise<{ repo: RepoFiles; current: CurrentBoot; usesCloud: boolean }> {
  const repo = await collectRepoFiles(c.fs);
  const current = detectCurrentBoot(repo.poms, c.policy.policy.enterprise?.parents ?? []);
  const usesCloud = repo.poms.some((p) => p.allDependencies().some((d) => ga(d) === CLOUD_BOM || d.groupId === 'org.springframework.cloud'));
  return { repo, current, usesCloud };
}

export async function loadTargets(c: Composed, opts: { refresh?: boolean; save?: boolean; signal?: AbortSignal; declaredCurrent?: string; currentOverride?: string } = {}): Promise<{ current: CurrentBoot; options: TargetOption[]; usesCloud: boolean; warnings: string[]; catalog: VersionCatalog }> {
  const { current, usesCloud } = await inspectProject(c);
  const ui = await readUserInputs(c.fs);
  const { catalog, warning } = await bootCatalog(c, opts);
  const version = opts.currentOverride ?? current.version ?? opts.declaredCurrent ?? ui.declaredCurrentBoot;
  const options = await targetOptions(c.policy.policy, version, catalog, { usesCloud, signal: opts.signal });
  return { current, options, usesCloud, catalog, warnings: [warning, current.reason && !current.version && !opts.currentOverride ? `current Boot: ${current.reason}` : undefined].filter(Boolean) as string[] };
}

export async function cmdTargets(ctx: CliContext): Promise<number> {
  const c = await ctx.core();
  const t = await loadTargets(c, { refresh: !!ctx.opts.refresh, save: true, signal: ctx.signal });
  if (ctx.json) { ctx.print(JSON.stringify({ current: t.current, options: t.options, warnings: t.warnings }, null, 2)); return 0; }
  ctx.print(`current Boot: ${t.current.version ?? 'unresolved'} (${t.current.source})`);
  for (const w of t.warnings) ctx.io.err(`warning: ${w}`);
  ctx.print(table(t.options.map((o) => [o.minor + (o.recommended ? ' *' : ''), o.pin, o.jumps.map((j) => j.to).join('→'), o.java, o.cloudTrain, o.availability, o.selectable ? 'yes' : `no: ${o.reason}`]), ['target', 'pin', 'path', 'java', 'cloud', 'artifact', 'selectable']));
  ctx.print('artifact availability is informational; it never changes a policy pin.');
  return 0;
}

export async function cmdTarget(ctx: CliContext): Promise<number> {
  const minor = ctx.args[0];
  if (!minor) throw new SbuError('USAGE', 'usage: sbu target <minor>');
  const c = await ctx.core();
  const t = await loadTargets(c, { signal: ctx.signal });
  const inputs = await selectTarget(c.fs, c.policy.policy, t.options, minor);
  const o = t.options.find((x) => x.minor === inputs.targetBoot)!;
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
