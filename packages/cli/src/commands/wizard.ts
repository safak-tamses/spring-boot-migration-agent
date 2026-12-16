import { existsSync } from 'node:fs';
import * as path from 'node:path';
import { CancelledError, EXIT_CODES, PATHS, SbuError, describeTarget, readUserInputs, type RunResult } from '@spring-upgrade/core';
import { baseBranchChoices, chooseWorkBranch, chooseWorkItem, defaultWorkBranch, workBranchProblem, workItemProblem, checkJavaHome, checkMavenHome, chooseBaseBranch, chooseTarget, detectJavaHome, detectMavenHome, managedPolicyPath, managedPolicyPaths, upgradeChoices, writeManagedPolicy } from '@spring-upgrade/core/node';
import { NonInteractivePrompter, TerminalPrompter, type Prompter } from '../prompt.js';
import type { CliContext } from '../runtime.js';
import { executeRun, printBlockers } from './run.js';

/**
 * `sbu wizard`: the deterministic flow. The first time it asks only for the Maven and JDK paths (written into the
 * embedded, git-ignored policy); then it shows the standard versions above the project's version, the developer
 * picks one, and the upgrade runs. Everything else comes from the policy and OpenRewrite: no other question.
 */
export async function cmdWizard(ctx: CliContext): Promise<number> {
  const p: Prompter = ctx.deps.prompter ?? (ctx.io.interactive ? new TerminalPrompter(process.stdin, process.stdout, ctx.signal) : new NonInteractivePrompter());
  try {
    return await wizard(ctx, p);
  } catch (e) {
    if (e instanceof CancelledError) { ctx.io.err('\nwizard cancelled'); return 130; }
    throw e;
  } finally {
    p.close();
  }
}

async function wizard(ctx: CliContext, p: Prompter): Promise<number> {
  const say = (t = '') => ctx.print(t);
  const root = path.resolve(ctx.io.cwd, (ctx.opts.repo as string) ?? '.');
  if (!existsSync(path.join(root, 'pom.xml'))) throw new SbuError('INPUT_INVALID', `${root} has no pom.xml (Maven project root)`);
  say(`Spring Upgrade Agent — ${root}`);

  // 1. Maven and JDK paths, only when the embedded policy does not have them yet.
  if (!ctx.opts.policy) {
    const known = managedPolicyPaths(root);
    let mavenHome = (ctx.opts.maven as string | undefined) ?? known?.mavenHome;
    let javaHome = (ctx.opts.java as string | undefined) ?? known?.javaHome;
    if (!mavenHome) mavenHome = await p.text('Maven installation directory', { default: detectMavenHome(ctx.io.env), validate: checkMavenHome });
    if (!javaHome) javaHome = await p.text('JDK directory (17 or newer)', { default: detectJavaHome(ctx.io.env), validate: checkJavaHome });
    if (!known || known.mavenHome !== mavenHome || known.javaHome !== javaHome) {
      writeManagedPolicy(root, { mavenHome, javaHome });
      say(`Policy written to ${path.relative(root, managedPolicyPath(root))} (git-ignored, never committed).`);
    }
  }

  let c = await ctx.core();
  // 2. Base branch: the upgrade branch is created from the branch the developer picks (the checked-out one first).
  const started = c.fs.exists(PATHS.planLock) || c.fs.exists(PATHS.state);
  if (!started) {
    const { current, branches } = await baseBranchChoices(c);
    if (!branches.length) throw new SbuError('STATE', 'no local Git branch: check out the branch to upgrade first');
    const base = await p.select('Create the upgrade branch from', branches.map((b) => ({ label: b, value: b, hint: b === current ? 'current branch' : undefined })), { default: 0 });
    await chooseBaseBranch(c, base, ctx.decider());
    say(`Base branch: ${base}${base !== current ? ` (checked out; was ${current ?? 'detached'})` : ''}.`);
    c = await ctx.core();
  }
  const choices = await upgradeChoices(c, { signal: ctx.signal, log: (m) => say(m) });
  let result: RunResult;
  if (choices.inProgress) {
    // 2a. An upgrade is already planned: continue it.
    say(`Continuing the upgrade ${choices.inProgress.current.version} → ${choices.inProgress.target.pin}.`);
  } else {
    // 2. Target: the only decision the developer makes.
    if (choices.blocked) throw new SbuError('UNSUPPORTED', `cannot upgrade this project: ${choices.blocked}`);
    if (!choices.current) throw new SbuError('INPUT_INVALID', `current Spring Boot version could not be resolved (${choices.reason ?? 'unknown'}); declare it with sbu inputs --declared-current <x.y.z>`);
    const selectable = choices.options.filter((o) => o.selectable);
    say(`Current Spring Boot version: ${choices.current}`);
    if (!selectable.length) {
      say(choices.options.length ? `No selectable target:\n${choices.options.map((o) => `  ${o.target}: ${o.reason}`).join('\n')}` : 'The project is already at or above the highest standard version; nothing to upgrade.');
      return 0;
    }
    const target = await p.select('Upgrade to', selectable.map((o) => ({ label: o.target, value: o.target, hint: describeTarget(o) })), { default: selectable.length - 1 });
    await chooseTarget(c, choices.options, target, ctx.decider());
    // 3. Work item for the commit messages and the name of the upgrade branch.
    const item = (await chooseWorkItem(c, await p.text('Work item for the commit messages (TEAM-1234)', { validate: workItemProblem }), ctx.decider())).workItem!;
    const existing = await c.git.localBranches();
    const branch = await p.text('Name of the upgrade branch', { default: defaultWorkBranch(target, item), validate: (v) => workBranchProblem(v, existing) });
    await chooseWorkBranch(c, branch, ctx.decider());
    say(`Target ${target}, branch ${branch}, commits start with ${item}. Running the upgrade…`);
  }
  if (!(await readUserInputs(c.fs)).workItem) {
    // An upgrade started before the work item existed: its next commits need it too.
    await chooseWorkItem(c, await p.text('Work item for the commit messages (TEAM-1234)', { validate: workItemProblem }), ctx.decider());
  }

  // 3. Run to the end (or the first point that needs the developer).
  result = await executeRun(ctx, c, { kind: 'end' });
  say(`\n${result.outcome.toUpperCase()}: ${result.message}`);
  printBlockers(ctx, result);
  return EXIT_CODES[result.outcome];
}
