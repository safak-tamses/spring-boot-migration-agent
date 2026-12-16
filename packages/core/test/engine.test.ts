import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import * as path from 'node:path';
import { composeServices } from '../src/node/compose.js';
import { Engine } from '../src/engine/engine.js';
import { NodeProcessRunner, type ProcessRunner } from '../src/exec.js';
import { compilePlan } from '../src/planner/compile.js';
import { projectFacts } from '../src/registry/facts.js';
import { PATHS } from '../src/engine/paths.js';
import { GATE_EVALUATORS } from '../src/gates/index.js';
import { ALL_EXECUTORS } from '../src/steps/index.js';
import type { StepExecutor } from '../src/steps/context.js';
import type { ResolvedInputs } from '../src/planner/types.js';
import type { GateResult } from '../src/engine/types.js';
import { tmp } from './helpers.js';

class Runner implements ProcessRunner {
  private real = new NodeProcessRunner();
  async run(command: string, args: string[], opts: Parameters<ProcessRunner['run']>[2]) {
    if (command.endsWith('git')) return this.real.run(command, args, opts);
    const out = command.endsWith('java') ? { stdout: '', stderr: 'openjdk version "17.0.9"' } : { stdout: 'Apache Maven 3.9.9', stderr: '' };
    return { command, args, cwd: opts.cwd, code: 0, timedOut: false, durationMs: 1, ...out };
  }
}

function setup(opts: { gitignore?: string; hostileGit?: boolean } = {}) {
  const root = tmp('sbu-engine-');
  const jdk = path.join(root + '-jdk', 'bin');
  mkdirSync(jdk, { recursive: true });
  writeFileSync(path.join(jdk, 'java'), '');
  chmodSync(path.join(jdk, 'java'), 0o755);
  writeFileSync(path.join(root, 'pom.xml'), '<project><modelVersion>4.0.0</modelVersion><parent><groupId>org.springframework.boot</groupId><artifactId>spring-boot-starter-parent</artifactId><version>3.3.2</version></parent><artifactId>d</artifactId></project>\n');
  mkdirSync(path.join(root, 'src'));
  writeFileSync(path.join(root, 'src/App.java'), 'class App {}\n');
  writeFileSync(path.join(root, '.gitignore'), opts.gitignore ?? 'target/\n');
  writeFileSync(path.join(root, 'policy.yaml'), `version: 1
chain: { stops: ["3.3", "3.4"], allowedTargets: ["3.4"] }
boot: { pins: { "3.3": "3.3.13", "3.4": "3.4.13" } }
java: { required: { "3.0": 17 }, jdkHomes: { "17": "${root}-jdk" } }
tools: { rewrite: { plugin: "6.46.1", recipes: { "3.3->3.4": { recipe: "R", artifacts: ["org.openrewrite.recipe:rewrite-spring:6.37.1"] } } } }
`);
  const git = (...a: string[]) => execFileSync('git', a, { cwd: root, stdio: 'ignore' });
  git('init', '-q', '-b', 'main'); git('config', 'user.name', 't'); git('config', 'user.email', 't@t'); git('add', '-A'); git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'init');
  if (opts.hostileGit) {
    // corporate-style repository settings that must not break engine commits
    git('config', 'commit.gpgsign', 'true'); git('config', 'gpg.program', 'false');
    git('config', 'core.autocrlf', 'true'); git('config', 'advice.addIgnoredFile', 'true');
    writeFileSync(path.join(root, '.git/hooks/pre-commit'), '#!/bin/sh\nexit 1\n'); chmodSync(path.join(root, '.git/hooks/pre-commit'), 0o755);
  }
  return root;
}

const INPUTS: ResolvedInputs = {
  version: 1, repo: { root: '.', baseBranch: 'main', currentBranch: 'main', workBranch: 'upgrade/test' }, buildTool: 'maven', wrapper: false, modules: [''],
  boot: { source: 'parent', version: '3.3.2', minor: '3.3', refs: [], effective: {} }, target: { minor: '3.4', pin: '3.4.13' }, java: { current: 17, target: 17, modules: {} },
  cloud: {}, enterprise: {}, tools: {}, localStart: { possible: false }, conflicts: [], missing: [],
};

/** Stub executors: write expected evidence; F0.2/F0.4/F0.8 produce inputs, inventory and the real compiled plan; F3.4 mutates. */
function stubs(): StepExecutor[] {
  return ALL_EXECUTORS.map((e) => ({
    id: e.id,
    async run(ctx) {
      for (const f of ctx.step.expected) await ctx.artifact(f, {});
      if (e.id === 'F0.1') ctx.state.envHash = (await import('../src/steps/env.js').then((m) => m.measureEnvironment(ctx.exec, ctx.maven, ctx.policy, [17]))).envHash;
      if (e.id === 'F0.2') await ctx.fs.writeJson(PATHS.inputs, INPUTS);
      if (e.id === 'F0.4') await ctx.artifact('inventory.json', { modules: [''], files: { sources: [], tests: [], resources: [], poms: [], infra: [], ci: [] }, dependencies: [], technologies: [], findings: [], counts: {} });
      if (e.id === 'F0.8') {
        const inv = await ctx.evidence.artifact(ctx.key, 'F0.4', 'inventory.json');
        const plan = compilePlan({ ctx: { policy: ctx.policy, inputs: INPUTS, inventory: inv as never, knowledge: ctx.knowledge, facts: projectFacts(ctx.policy, INPUTS, inv as never) }, runbook: ctx.runbook, registry: ctx.registry });
        await ctx.fs.writeJson(PATHS.planLock, plan);
      }
      if (e.id === 'F3.4') { await ctx.fs.write('src/App.java', `class App { int v = ${Date.now()}; }\n`); return { status: 'Passed', summary: 'rewritten', commitKind: 'automation' }; }
      return { status: 'Passed', summary: 'ok' };
    },
  }));
}

test('R7: first gate failure -> Fixing; developer fix is a manual commit; second failure STOPs with rollback; restart completes', async () => {
  const root = setup();
  let g31 = 0;
  let allowG31 = false;
  const evaluators = Object.fromEntries(Object.keys(GATE_EVALUATORS).map((id) => [id, (): GateResult => (id === 'G3.1' && !allowG31 ? (g31++, { id, status: 'Fail', rationale: 'dry-run != run' }) : { id, status: 'Pass', rationale: 'ok' })]));
  const open = async () => Engine.open(await composeServices({ repoRoot: root, cwd: root, processRunner: new Runner(), env: {} }), { executors: stubs(), evaluators });
  // knowledge slots are required by plan compile for F0 (PRECHECKS): provide an approved lock
  const { ApprovalStore } = await import('../src/approvals.js');
  const { NodeFileSystem } = await import('../src/util/fs.js');
  const { KnowledgeSession } = await import('../src/knowledge/session.js');
  const fs = new NodeFileSystem(root);
  const slot = (id: string, json: string) => `<!-- slot: ${id} -->\n\`\`\`json\n${json}\n\`\`\`\n`;
  await fs.write('knowledge/k.md', [slot('PRECHECKS', '{"items":[]}'), slot('TOOLING_APPROVAL', '{"approvedBy":"sec"}'), slot('SMOKE_SUITE', '{"tests":["A"]}'), slot('ENV_ORDER', '{"environments":["dev"]}'), slot('DOCS', '{"tasks":[]}')].join('\n'));
  const store = await ApprovalStore.open(fs);
  const ks = new KnowledgeSession(fs, store, ['knowledge']);
  for (const id of await ks.propose()) await store.decide(id, 'approved', { by: 't' });
  await ks.lock();
  execFileSync('git', ['add', '-A'], { cwd: root });
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'knowledge'], { cwd: root });

  let e = await open();
  let r = await e.run();
  assert.equal(r.outcome, 'blocked', r.message);
  assert.equal(r.key, 'J1/F3');
  assert.equal(e.state.phases['J1/F3']!.status, 'Fixing');
  assert.equal(e.state.workBranch, 'upgrade/test');
  assert.equal(e.state.phases['J1/F2']!.status, 'NotApplicable');
  const startSha = e.state.phases['J1/F3']!.startSha!;
  const log = execFileSync('git', ['log', '--format=%s', 'upgrade/test'], { cwd: root }).toString();
  assert.match(log, /sbu\(J1\/F3\): automation F3\.4/);
  assert.match(log, /sbu\(J0\/F0\): lock/);

  // developer fixes something (left uncommitted) -> committed as manual on resume, remeasure steps re-run
  writeFileSync(path.join(root, 'src/Fix.java'), 'class Fix {}\n');
  e = await open();
  r = await e.run();
  assert.equal(r.outcome, 'failed');
  assert.match(r.message, /STOP/);
  const ps = e.state.phases['J1/F3']!;
  assert.equal(ps.status, 'Failed');
  assert.equal(ps.gateAttempts.length, 2);
  assert.ok(ps.failedBranch);
  const failedLog = execFileSync('git', ['log', '--format=%s', ps.failedBranch!], { cwd: root }).toString();
  assert.match(failedLog, /manual developer fix after gate failure/, 'attempted changes kept on the failed branch');
  assert.equal(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root }).toString().trim(), startSha, 'work branch rolled back to the phase boundary');
  assert.equal(existsSync(path.join(root, 'src/Fix.java')), false);
  assert.ok(JSON.parse(readFileSync(path.join(root, PATHS.approvals), 'utf8')).approvals.length >= 1, 'approvals survive the rollback');

  // STOPped phase cannot continue without a restart with a reason
  r = await (await open()).run();
  assert.equal(r.outcome, 'failed');
  e = await open();
  await assert.rejects(e.restartPhase('J1/F3', '', 'me'), /reason/);
  await e.restartPhase('J1/F3', 'recipe fixed upstream', 'me');
  allowG31 = true;
  r = await (await open()).run();
  assert.equal(r.outcome, 'complete', r.message);
  assert.ok(g31 >= 2);
  const report = JSON.parse(readFileSync(path.join(root, PATHS.reportJson), 'utf8'));
  assert.equal(report.result, 'complete');
});

test('the baseline refuses a dirty tree (no automatic stash) and --next pauses after one step', async () => {
  const root = setup();
  writeFileSync(path.join(root, 'src/App.java'), 'class App { /* local edit */ }\n');
  const c = await composeServices({ repoRoot: root, cwd: root, processRunner: new Runner(), env: {} });
  let r = await (await Engine.open(c, { executors: stubs() })).run();
  assert.equal(r.outcome, 'blocked');
  assert.match(r.message, /not clean/);
  execFileSync('git', ['checkout', '--', 'src/App.java'], { cwd: root });
  r = await (await Engine.open(c, { executors: stubs() })).run({ kind: 'next' });
  assert.equal(r.outcome, 'paused');
  assert.equal(r.step, 'F0.1');
});

test('a read-only step that changes the tree fails; cancellation is reported as cancelled', async () => {
  const root = setup();
  const ex = stubs().map((s) => (s.id === 'F0.3' ? { id: s.id, run: async (ctx: Parameters<StepExecutor['run']>[0]) => { await ctx.fs.write('src/App.java', 'changed'); for (const f of ctx.step.expected) await ctx.artifact(f, {}); return { status: 'Passed' as const, summary: 'x' }; } } : s));
  const c = await composeServices({ repoRoot: root, cwd: root, processRunner: new Runner(), env: {} });
  const r = await (await Engine.open(c, { executors: ex })).run();
  assert.equal(r.outcome, 'failed');
  assert.match(r.message, /read-only step changed the working tree/);
  const ac = new AbortController();
  ac.abort();
  const root2 = setup();
  const r2 = await (await Engine.open(await composeServices({ repoRoot: root2, cwd: root2, processRunner: new Runner(), env: {} }), { executors: stubs() })).run({ kind: 'end' }, { signal: ac.signal });
  assert.equal(r2.outcome, 'cancelled');
});

test('a project that git-ignores .spring-upgrade, signs commits and has failing hooks still runs every phase to completion', async () => {
  const root = setup({ gitignore: 'target/\n.spring-upgrade\n.spring-upgrade/\n', hostileGit: true });
  let g31 = 0;
  const evaluators = Object.fromEntries(Object.keys(GATE_EVALUATORS).map((id) => [id, (): GateResult => (id === 'G3.1' && g31++ === 0 ? { id, status: 'Fail', rationale: 'first attempt fails' } : { id, status: 'Pass', rationale: 'ok' })]));
  const open = async () => Engine.open(await composeServices({ repoRoot: root, cwd: root, processRunner: new Runner(), env: {} }), { executors: stubs(), evaluators });
  const { ApprovalStore } = await import('../src/approvals.js');
  const { NodeFileSystem } = await import('../src/util/fs.js');
  const { KnowledgeSession } = await import('../src/knowledge/session.js');
  const fs = new NodeFileSystem(root);
  const slot = (id: string, json: string) => `<!-- slot: ${id} -->\n\`\`\`json\n${json}\n\`\`\`\n`;
  // knowledge in the runtime directory (ignored by the project)
  await fs.write('.spring-upgrade/knowledge/k.md', [slot('PRECHECKS', '{"items":[]}'), slot('TOOLING_APPROVAL', '{"approvedBy":"sec"}'), slot('SMOKE_SUITE', '{"tests":["A"]}'), slot('ENV_ORDER', '{"environments":["dev"]}'), slot('DOCS', '{"tasks":[]}')].join('\n'));
  const store = await ApprovalStore.open(fs);
  const ks = new KnowledgeSession(fs, store, ['.spring-upgrade/knowledge']);
  for (const id of await ks.propose()) await store.decide(id, 'approved', { by: 't' });
  await ks.lock();

  let r = await (await open()).run();
  assert.equal(r.outcome, 'blocked', r.message);
  assert.equal(r.key, 'J1/F3', r.message);
  writeFileSync(path.join(root, 'src/Fix.java'), 'class Fix {}\r\n');
  r = await (await open()).run();
  assert.equal(r.outcome, 'complete', r.message);
  const log = execFileSync('git', ['log', '--format=%s', 'upgrade/test'], { cwd: root }).toString();
  assert.match(log, /automation F3\.4/);
  assert.match(log, /manual developer fix after gate failure/);
  const files = execFileSync('git', ['log', '--name-only', '--format=', 'upgrade/test'], { cwd: root }).toString();
  assert.doesNotMatch(files, /\.spring-upgrade\//, 'ignored runtime files are never forced into commits');
  assert.ok(existsSync(path.join(root, PATHS.reportJson)), 'evidence stays on disk');
});

test('a failed git commit after a mutating step blocks once; the next run retries only the commit (the step is not re-applied)', async () => {
  const root = setup();
  let failNext = false;
  let f34Runs = 0;
  class FlakyGit extends Runner {
    async run(command: string, args: string[], opts: Parameters<ProcessRunner['run']>[2]) {
      if (command.endsWith('git') && args.includes('commit') && failNext) { failNext = false; return { command, args, cwd: opts.cwd, code: 128, stdout: '', stderr: 'fatal: Unable to create index.lock: File exists', timedOut: false, durationMs: 1 }; }
      return super.run(command, args, opts);
    }
  }
  const ex = stubs().map((e) => e.id !== 'F3.4' ? e : { id: e.id, async run(ctx: Parameters<StepExecutor['run']>[0]) { f34Runs++; failNext = true; return e.run(ctx); } });
  const evaluators = Object.fromEntries(Object.keys(GATE_EVALUATORS).map((id) => [id, (): GateResult => ({ id, status: 'Pass', rationale: 'ok' })]));
  const open = async () => Engine.open(await composeServices({ repoRoot: root, cwd: root, processRunner: new FlakyGit(), env: {} }), { executors: ex, evaluators });
  const { ApprovalStore } = await import('../src/approvals.js');
  const { NodeFileSystem } = await import('../src/util/fs.js');
  const { KnowledgeSession } = await import('../src/knowledge/session.js');
  const fs = new NodeFileSystem(root);
  const slot = (id: string, json: string) => `<!-- slot: ${id} -->\n\`\`\`json\n${json}\n\`\`\`\n`;
  await fs.write('.spring-upgrade/knowledge/k.md', [slot('PRECHECKS', '{"items":[]}'), slot('TOOLING_APPROVAL', '{"approvedBy":"sec"}'), slot('SMOKE_SUITE', '{"tests":["A"]}'), slot('ENV_ORDER', '{"environments":["dev"]}'), slot('DOCS', '{"tasks":[]}')].join('\n'));
  const store = await ApprovalStore.open(fs);
  const ks = new KnowledgeSession(fs, store, ['.spring-upgrade/knowledge']);
  for (const id of await ks.propose()) await store.decide(id, 'approved', { by: 't' });
  await ks.lock();

  let r = await (await open()).run();
  assert.equal(r.outcome, 'blocked', r.message);
  assert.match(r.message, /changes kept, but the git commit failed: .*index\.lock/);
  r = await (await open()).run();
  assert.equal(r.outcome, 'complete', r.message);
  assert.equal(f34Runs, 1, 'the rewrite step ran once; only its commit was retried');
  assert.match(execFileSync('git', ['log', '--format=%s', 'upgrade/test'], { cwd: root }).toString(), /automation F3\.4/);
});

test('knowledge bound after the plan lock (slots needed before F3/F6/F7/F8) is not a plan change; editing plan-time knowledge is', async () => {
  const root = setup();
  const evaluators = Object.fromEntries(Object.keys(GATE_EVALUATORS).map((id) => [id, (): GateResult => ({ id, status: 'Pass', rationale: 'ok' })]));
  const open = async () => Engine.open(await composeServices({ repoRoot: root, cwd: root, processRunner: new Runner(), env: {} }), { executors: stubs(), evaluators });
  const { ApprovalStore } = await import('../src/approvals.js');
  const { NodeFileSystem } = await import('../src/util/fs.js');
  const { KnowledgeSession } = await import('../src/knowledge/session.js');
  const fs = new NodeFileSystem(root);
  const slot = (id: string, json: string) => `<!-- slot: ${id} -->\n\`\`\`json\n${json}\n\`\`\`\n`;
  const bind = async (md: string) => {
    await fs.write('.spring-upgrade/knowledge/k.md', md);
    const store = await ApprovalStore.open(fs);
    const ks = new KnowledgeSession(fs, store, ['.spring-upgrade/knowledge']);
    for (const id of await ks.propose()) await store.decide(id, 'approved', { by: 't' });
    await ks.lock();
  };
  const pre = slot('PRECHECKS', '{"items":[{"id":"a","text":"x"}]}');
  await bind(pre);
  let r = await (await open()).run();
  assert.equal(r.outcome, 'blocked', r.message);
  assert.match(r.message, /required before F3: TOOLING_APPROVAL/);
  await bind([pre, slot('TOOLING_APPROVAL', '{"approvedBy":"sec"}'), slot('SMOKE_SUITE', '{"tests":["A"]}'), slot('ENV_ORDER', '{"environments":["dev"]}'), slot('DOCS', '{"tasks":[]}')].join('\n'));
  r = await (await open()).run();
  assert.equal(r.outcome, 'complete', r.message);
  // a plan-time binding that changes afterwards still makes the plan stale
  await bind([slot('PRECHECKS', '{"items":[{"id":"a","text":"changed"}]}'), slot('TOOLING_APPROVAL', '{"approvedBy":"sec"}')].join('\n'));
  const e = await open();
  assert.deepEqual(await e.staleness((await e.plan())!), ['approved knowledge changed']);
});

test('an F3.4 result compared by patch text only is re-checked by content when the phase resumes (no STOP for alignment-only differences)', async () => {
  const root = setup();
  const BASE = '<deps>\n  <dependency>\n    <a>1</a>\n  </dependency>\n  <dependency>\n    <a>2</a>\n  </dependency>\n</deps>\n';
  const AFTER = BASE.replace('  <dependency>\n    <a>2</a>', '  <dependency>\n    <a>new</a>\n  </dependency>\n  <dependency>\n    <a>2</a>');
  const DRY = 'diff --git a/deps.xml b/deps.xml\n--- a/deps.xml\n+++ b/deps.xml\n@@ -1,7 +1,10 @@ Recipe\n <deps>\n   <dependency>\n     <a>1</a>\n+  </dependency>\n+  <dependency>\n+    <a>new</a>\n   </dependency>\n   <dependency>\n     <a>2</a>\n   </dependency>\n';
  writeFileSync(path.join(root, 'deps.xml'), BASE);
  execFileSync('git', ['add', '-A'], { cwd: root });
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'deps'], { cwd: root });
  const ex = stubs().map((e) => {
    if (e.id === 'F3.1') return { id: e.id, async run(ctx: Parameters<StepExecutor['run']>[0]) { await ctx.artifact('rewrite.patch', DRY); await ctx.artifact('rewrite-dryrun.json', {}); return { status: 'Passed' as const, summary: 'dry-run' }; } };
    if (e.id === 'F3.4') return { id: e.id, async run(ctx: Parameters<StepExecutor['run']>[0]) { await ctx.fs.write('deps.xml', AFTER); await ctx.artifact('run.patch', ''); await ctx.artifact('rewrite-run.json', {}); return { status: 'Passed' as const, summary: 'applied', data: { patchEqual: false, differing: ['deps.xml'] }, commitKind: 'automation' as const }; } };
    return e;
  });
  const evaluators = Object.fromEntries(Object.keys(GATE_EVALUATORS).map((id) => [id, id === 'G3.1' ? GATE_EVALUATORS[id]! : (): GateResult => ({ id, status: 'Pass', rationale: 'ok' })]));
  const open = async () => Engine.open(await composeServices({ repoRoot: root, cwd: root, processRunner: new Runner(), env: {} }), { executors: ex, evaluators });
  const { ApprovalStore } = await import('../src/approvals.js');
  const { NodeFileSystem } = await import('../src/util/fs.js');
  const { KnowledgeSession } = await import('../src/knowledge/session.js');
  const fs = new NodeFileSystem(root);
  const slot = (id: string, json: string) => `<!-- slot: ${id} -->\n\`\`\`json\n${json}\n\`\`\`\n`;
  await fs.write('.spring-upgrade/knowledge/k.md', [slot('PRECHECKS', '{"items":[]}'), slot('TOOLING_APPROVAL', '{"approvedBy":"sec"}'), slot('SMOKE_SUITE', '{"tests":["A"]}'), slot('ENV_ORDER', '{"environments":["dev"]}'), slot('DOCS', '{"tasks":[]}')].join('\n'));
  const store = await ApprovalStore.open(fs);
  const ks = new KnowledgeSession(fs, store, ['.spring-upgrade/knowledge']);
  for (const id of await ks.propose()) await store.decide(id, 'approved', { by: 't' });
  await ks.lock();
  let r = await (await open()).run();
  assert.equal(r.outcome, 'blocked', r.message);
  assert.match(r.message, /G3\.1/);
  r = await (await open()).run();
  assert.equal(r.outcome, 'complete', r.message);
  const e = await open();
  assert.equal(e.state.phases['J1/F3']!.gateAttempts.length, 2);
  const res = JSON.parse(readFileSync(path.join(root, '.spring-upgrade/evidence/J1/F3/F3.4/result.json'), 'utf8'));
  assert.equal(res.data.method, 'content');
  assert.equal(res.data.patchEqual, true);
});

test('start over: work branch kept as -abandoned-1, run evidence archived, knowledge approvals kept, F0 runs again', async () => {
  const root = setup();
  const evaluators = Object.fromEntries(Object.keys(GATE_EVALUATORS).map((id) => [id, (): GateResult => ({ id, status: 'Pass', rationale: 'ok' })]));
  const open = async () => Engine.open(await composeServices({ repoRoot: root, cwd: root, processRunner: new Runner(), env: {} }), { executors: stubs(), evaluators });
  const { ApprovalStore } = await import('../src/approvals.js');
  const { NodeFileSystem } = await import('../src/util/fs.js');
  const { KnowledgeSession } = await import('../src/knowledge/session.js');
  const fs = new NodeFileSystem(root);
  const slot = (id: string, json: string) => `<!-- slot: ${id} -->\n\`\`\`json\n${json}\n\`\`\`\n`;
  await fs.write('.spring-upgrade/knowledge/k.md', slot('PRECHECKS', '{"items":[]}'));
  const store = await ApprovalStore.open(fs);
  const ks = new KnowledgeSession(fs, store, ['.spring-upgrade/knowledge']);
  for (const id of await ks.propose()) await store.decide(id, 'approved', { by: 't' });
  await ks.lock();
  let r = await (await open()).run();
  assert.equal(r.outcome, 'blocked', r.message);
  assert.match(r.message, /TOOLING_APPROVAL/);
  const e = await open();
  await assert.rejects(e.startOver('', 'me'), /reason/);
  const res = await e.startOver('ENT_LIB_PINS corrected', 'me');
  assert.equal(res.abandonedBranch, 'upgrade/test-abandoned-1');
  const branches = execFileSync('git', ['branch', '--format=%(refname:short)'], { cwd: root }).toString();
  assert.match(branches, /upgrade\/test-abandoned-1/);
  assert.doesNotMatch(branches, /^upgrade\/test$/m);
  assert.equal(execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: root }).toString().trim(), 'main');
  assert.ok(existsSync(path.join(root, res.archive, 'state.json')));
  assert.ok(!existsSync(path.join(root, PATHS.planLock)));
  const approvals = JSON.parse(readFileSync(path.join(root, PATHS.approvals), 'utf8')).approvals as { kind: string }[];
  assert.ok(approvals.length > 0 && approvals.every((a) => a.kind === 'knowledge'), 'only knowledge approvals remain');
  r = await (await open()).run();
  assert.equal(r.outcome, 'blocked', r.message);
  assert.match(r.message, /TOOLING_APPROVAL/, 'F0 and F1 ran again and reached the same point');
  assert.equal((await open()).state.workBranch, 'upgrade/test');
});

test('agent commit messages start with the work item when one is set', async () => {
  const { commitMessage } = await import('../src/engine/git.js');
  assert.match(commitMessage('J1/F3', 'F3.4', 'automation', 'recipe applied', {}, 'COMPASS-1234'), /^COMPASS-1234 sbu\(J1\/F3\): automation F3\.4 recipe applied\n\nSbu-Kind: automation/);
  assert.match(commitMessage('J1/F3', undefined, 'evidence', 'x'), /^sbu\(J1\/F3\): evidence x/);
});
