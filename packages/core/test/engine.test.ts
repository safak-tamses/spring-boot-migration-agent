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

function setup() {
  const root = tmp('sbu-engine-');
  const jdk = path.join(root + '-jdk', 'bin');
  mkdirSync(jdk, { recursive: true });
  writeFileSync(path.join(jdk, 'java'), '');
  chmodSync(path.join(jdk, 'java'), 0o755);
  writeFileSync(path.join(root, 'pom.xml'), '<project><modelVersion>4.0.0</modelVersion><parent><groupId>org.springframework.boot</groupId><artifactId>spring-boot-starter-parent</artifactId><version>3.3.2</version></parent><artifactId>d</artifactId></project>\n');
  mkdirSync(path.join(root, 'src'));
  writeFileSync(path.join(root, 'src/App.java'), 'class App {}\n');
  writeFileSync(path.join(root, '.gitignore'), 'target/\n');
  writeFileSync(path.join(root, 'policy.yaml'), `version: 1
chain: { stops: ["3.3", "3.4"], allowedTargets: ["3.4"] }
boot: { pins: { "3.3": "3.3.13", "3.4": "3.4.13" } }
java: { required: { "3.0": 17 }, jdkHomes: { "17": "${root}-jdk" } }
tools: { rewrite: { plugin: "6.46.1", recipes: { "3.3->3.4": { recipe: "R", artifacts: ["org.openrewrite.recipe:rewrite-spring:6.37.1"] } } } }
`);
  const git = (...a: string[]) => execFileSync('git', a, { cwd: root, stdio: 'ignore' });
  git('init', '-q', '-b', 'main'); git('add', '-A'); git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'init');
  return root;
}

const INPUTS: ResolvedInputs = {
  version: 1, repo: { root: '.', baseBranch: 'main', currentBranch: 'main', workBranch: 'upgrade/test' }, buildTool: 'maven', wrapper: false, modules: [''],
  boot: { source: 'parent', version: '3.3.2', minor: '3.3', refs: [], effective: {} }, target: { minor: '3.4', pin: '3.4.13' }, java: { current: 17, target: 17, modules: {} },
  cloud: {}, enterprise: {}, tools: {}, localStart: { possible: false }, llmMode: 'off', conflicts: [], missing: [],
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
        const plan = compilePlan({ ctx: { policy: ctx.policy, inputs: INPUTS, inventory: inv as never, knowledge: ctx.knowledge, facts: projectFacts(ctx.policy, INPUTS, inv as never, false) }, runbook: ctx.runbook, registry: ctx.registry });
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
