import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ApprovalStore } from '../src/approvals.js';
import { KnowledgeView } from '../src/knowledge/view.js';
import { deriveJumps } from '../src/planner/jumps.js';
import { neededPolicyPaths, unresolvedPaths } from '../src/planner/needed.js';
import type { PlanContext, ProjectFacts, ResolvedInputs } from '../src/planner/types.js';
import { EMBEDDED_RECIPES, renderEmbeddedPolicy, STANDARD_BOOT_VERSIONS } from '../src/policy/embedded.js';
import { parsePolicy } from '../src/policy/load.js';
import { awaitApprovals, POLICY_DECIDER } from '../src/steps/common.js';
import type { StepContext } from '../src/steps/context.js';
import { targetOptions } from '../src/targets/index.js';
import { NodeFileSystem } from '../src/util/fs.js';
import { tmp } from './helpers.js';

const embedded = (paths = { mavenHome: '/opt/maven', javaHome: '/opt/jdk21' }) => parsePolicy(renderEmbeddedPolicy(paths), 'policy.yaml');
const facts = (o: Partial<ProjectFacts> = {}): ProjectFacts => ({ usesCloud: false, configServer: false, configClient: false, sleuth: false, springfox: false, enterpriseParent: false, localStart: false, llmMode: 'off', llmAvailable: false, technologies: [], dependencies: [], jdkMentions: [], findings: {}, ...o });
const ctx = (current: string, target: string, java = 17, o: Partial<ProjectFacts> = {}): PlanContext => {
  const policy = embedded();
  return { policy, inputs: { java: { current: java }, target: { minor: target.split('.').slice(0, 2).join('.'), pin: target } } as unknown as ResolvedInputs, knowledge: new KnowledgeView(undefined, {}, KnowledgeView.policyBindings(policy.policy.knowledge)), facts: facts(o) };
};

test('the embedded policy is valid, offline and deterministic; only the two paths are placeholders until set', () => {
  const p = embedded();
  assert.deepEqual(p.placeholders, []);
  assert.deepEqual(p.policy.boot.standardVersions, [...STANDARD_BOOT_VERSIONS]);
  assert.equal(p.policy.llm?.mode, 'off');
  assert.equal(p.policy.approvals?.auto, true);
  assert.equal((p.policy as unknown as Record<string, unknown>).confluence, undefined);
  assert.equal((p.policy as unknown as Record<string, unknown>).artifactory, undefined);
  assert.deepEqual(parsePolicy(renderEmbeddedPolicy(), 'p').placeholders, ['tools.maven.home', 'java.home']);
  // Windows paths survive the YAML round trip.
  assert.equal(embedded({ mavenHome: 'C:\\tools\\maven', javaHome: 'C:\\Program Files\\Java\\jdk-21' }).policy.java.home, 'C:\\Program Files\\Java\\jdk-21');
});

test('targets are the standard versions strictly above the current version', () => {
  const p = embedded().policy;
  const offered = (current: string) => targetOptions(p, current).map((o) => [o.target, o.selectable]);
  assert.deepEqual(offered('3.3.2'), [['3.4.5', true], ['3.5.8', true], ['3.5.16', true], ['4.1.1', true]]);
  assert.deepEqual(offered('3.5.8'), [['3.5.16', true], ['4.1.1', true]]);
  assert.deepEqual(offered('3.5.10'), [['3.5.16', true], ['4.1.1', true]]);
  assert.deepEqual(offered('2.7.18'), [['3.1.5', true], ['3.2.5', true], ['3.3.2', true], ['3.4.5', true], ['3.5.8', true], ['3.5.16', true], ['4.1.1', true]]);
  assert.deepEqual(offered('4.1.1'), []);
  assert.deepEqual(offered('2.5.15').map(([t]) => t), [...STANDARD_BOOT_VERSIONS]);
});

test('every standard target is reachable from every older minor with a recipe for each jump', () => {
  const sources = ['1.5.22.RELEASE', '2.0.9.RELEASE', '2.3.12.RELEASE', '2.6.15', '2.7.0', '3.0.13', '3.1.0', '3.2.0', '3.3.0', '3.4.0', '3.5.0', '4.0.3', '4.1.0'];
  for (const current of sources) {
    for (const o of targetOptions(embedded().policy, current)) {
      assert.equal(o.selectable, true, `${current} -> ${o.target}: ${o.reason}`);
      const { jumps, problems } = deriveJumps(ctx(current, o.target), current, o.target);
      assert.deepEqual(problems, [], `${current} -> ${o.target}`);
      for (const j of jumps) assert.ok(EMBEDDED_RECIPES[j.key], `recipe for ${j.key}`);
      assert.equal(jumps.at(-1)!.toPin, o.target);
    }
  }
});

test('jumps: intermediate stops use their pin, the last jump the chosen version; sources are never moved down', () => {
  const to41 = deriveJumps(ctx('3.4.1', '4.1.1'), '3.4.1', '4.1.1').jumps;
  assert.deepEqual(to41.map((j) => [j.key, j.sourcePin, j.toPin]), [['3.4->3.5', '3.4.5', '3.5.16'], ['3.5->4.1', '3.5.16', '4.1.1']]);
  assert.equal(to41[1]!.recipe, 'org.openrewrite.java.spring.boot4.UpgradeSpringBoot_4_0,org.openrewrite.java.spring.boot4.SpringBootProperties_4_1');
  const to358 = deriveJumps(ctx('3.4.1', '3.5.8'), '3.4.1', '3.5.8').jumps;
  assert.deepEqual(to358.map((j) => [j.key, j.toPin]), [['3.4->3.5', '3.5.8']]);
  const patch = deriveJumps(ctx('3.5.8', '3.5.16'), '3.5.8', '3.5.16').jumps;
  assert.deepEqual(patch.map((j) => [j.key, j.sourcePin, j.toPin, j.recipe]), [['3.5->3.5', '3.5.8', '3.5.16', 'org.openrewrite.java.spring.boot3.UpgradeSpringBoot_3_5']]);
  // 2.7.18 is above the 2.7.11 pin: the source stays at 2.7.18 (no downgrade), Java moves 8 -> 17 with the Java recipe.
  const from27 = deriveJumps(ctx('2.7.18', '3.1.5', 8), '2.7.18', '3.1.5').jumps;
  assert.deepEqual(from27.map((j) => [j.key, j.sourcePin, j.toPin, j.java.before, j.java.after, j.java.recipe]), [['2.7->3.1', '2.7.18', '3.1.5', 8, 17, 'org.openrewrite.java.migrate.UpgradeToJava17']]);
  assert.match(deriveJumps(ctx('3.5.16', '3.5.8'), '3.5.16', '3.5.8').problems.join(), /not above/);
});

test('a plan on the embedded policy needs only its own values: java.home and tools.maven.home, no pins per JDK', () => {
  const c = ctx('3.3.2', '4.1.1', 17, { usesCloud: true });
  const { jumps, problems } = deriveJumps(c, '3.3.2', '4.1.1');
  assert.deepEqual(problems, []);
  const needed = neededPolicyPaths(c, jumps);
  assert.ok(needed.includes('java.home') && needed.includes('tools.maven.home'));
  assert.ok(!needed.some((x) => x.startsWith('java.jdkHomes')));
  assert.ok(!needed.includes('boot.pins.4.1'), 'an exact standard target is its own pin');
  assert.deepEqual(unresolvedPaths(c, needed), []);
  const unset = { ...c, policy: parsePolicy(renderEmbeddedPolicy(), 'p') };
  assert.deepEqual(unresolvedPaths(unset, needed).sort(), ['java.home', 'tools.maven.home']);
});

test('policy knowledge binds the runbook slots without a lock; a locked binding wins', () => {
  const p = embedded().policy;
  const view = new KnowledgeView(undefined, {}, KnowledgeView.policyBindings(p.knowledge));
  for (const s of ['PRECHECKS', 'TOOLING_APPROVAL', 'SMOKE_SUITE', 'ENV_ORDER', 'DOCS'] as const) assert.ok(view.bound(s), s);
  assert.deepEqual(view.get('DOCS'), { tasks: [] });
  const lock = { version: 1 as const, sources: {}, lockedAt: '', bindings: [{ itemId: 'x', slot: 'DOCS' as const, scope: '', source: 'k.md', lines: [1, 2] as [number, number], hash: 'h', content: { tasks: [{ id: 'a', text: 'b' }] }, approvalId: 'a1' }] };
  assert.deepEqual(new KnowledgeView(lock, {}, KnowledgeView.policyBindings(p.knowledge)).get('DOCS'), { tasks: [{ id: 'a', text: 'b' }] });
});

test('approvals.auto records non-choice approvals from the policy; human kinds and rejections are untouched', async () => {
  const fs = new NodeFileSystem(tmp());
  const approvals = await ApprovalStore.open(fs);
  const step = { policy: embedded(), approvals } as unknown as StepContext;
  const r = await awaitApprovals(step, [
    { kind: 'plan', ref: 'J0/F0/F0.8', title: 'plan' },
    { kind: 'evidence', ref: 'J1/F7/F7.5', title: 'deploy', required: [{ name: 'smokeEvidence', description: 'smoke ticket' }] },
  ]);
  assert.equal(r.outcome, undefined);
  assert.deepEqual(r.approvals.map((a) => [a.status, a.decidedBy]), [['approved', POLICY_DECIDER], ['approved', POLICY_DECIDER]]);
  assert.equal(r.approvals[1]!.data?.smokeEvidence, 'policy: smoke ticket');
  const human = await awaitApprovals(step, [{ kind: 'model-patch', ref: 'J1/F5/F5.3/c1', title: 'model fix' }]);
  assert.equal(human.outcome?.status, 'Blocked');
  const rejected = await approvals.request({ kind: 'patch', ref: 'J1/F3/F3.3', title: 'patch' });
  await approvals.decide(rejected.id, 'rejected', { by: 'dev', note: 'no' });
  assert.equal((await awaitApprovals(step, [{ kind: 'patch', ref: 'J1/F3/F3.3', title: 'patch' }])).outcome?.status, 'Failed');
  // Without approvals.auto (older policies) nothing is decided on the developer's behalf.
  const legacy = { policy: parsePolicy(renderEmbeddedPolicy({ mavenHome: '/m', javaHome: '/j' }).replace('auto: true', 'auto: false'), 'p'), approvals } as unknown as StepContext;
  assert.equal((await awaitApprovals(legacy, [{ kind: 'inputs', ref: 'J0/F0/F0.2', title: 'inputs' }])).outcome?.status, 'Blocked');
});
