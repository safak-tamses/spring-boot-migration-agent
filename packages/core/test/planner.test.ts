import { test } from 'node:test';
import assert from 'node:assert/strict';
import { stopsBetween } from '../src/policy/chain.js';
import { deriveJumps } from '../src/planner/jumps.js';
import { neededPolicyPaths, unresolvedPaths } from '../src/planner/needed.js';
import { targetOptions } from '../src/targets/index.js';
import { KnowledgeView } from '../src/knowledge/view.js';
import { policy } from './helpers.js';
import type { PlanContext, ProjectFacts } from '../src/planner/types.js';

const facts = (o: Partial<ProjectFacts> = {}): ProjectFacts => ({ usesCloud: false, configServer: false, configClient: false, sleuth: false, springfox: false, enterpriseParent: false, localStart: true, llmMode: 'off', llmAvailable: false, technologies: [], dependencies: [], jdkMentions: [], findings: {}, ...o });
const ctx = (o: Partial<ProjectFacts> = {}, java = 17): PlanContext => ({ policy: policy(), inputs: { java: { current: java } } as never, knowledge: new KnowledgeView(undefined, {}), facts: facts(o) });

test('stopsBetween never skips an intermediate stop and rejects downgrades/same minor', () => {
  const p = policy().policy;
  assert.deepEqual(stopsBetween(p, '3.3.2', '3.5'), ['3.4', '3.5']);
  assert.throws(() => stopsBetween(p, '3.5.1', '3.4'), /downgrade/);
  assert.throws(() => stopsBetween(p, '3.4.1', '3.4'), /not above/);
  assert.throws(() => stopsBetween(p, '3.4.13', '3.4.5'), /not above/);
  assert.deepEqual(stopsBetween(p, '3.4.1', '3.4.13'), ['3.4'], 'a higher patch in the same minor is one jump');
  assert.throws(() => stopsBetween(p, '3.3.1', '3.6'), /not a policy chain stop/);
});

test('deriveJumps produces J1..Jn with exact pins, Java and recipes', () => {
  const { jumps, problems } = deriveJumps(ctx(), '3.3.2', '3.5');
  assert.deepEqual(problems, []);
  assert.deepEqual(jumps.map((j) => [j.id, j.key, j.sourcePin, j.toPin, j.recipe, j.final]), [['J1', '3.3->3.4', '3.3.13', '3.4.13', 'R34', false], ['J2', '3.4->3.5', '3.4.13', '3.5.16', 'R35', true]]);
  assert.equal(jumps[1]!.fromVersion, '3.4.13');
});

test('Java is raised to the policy minimum of the target minor', () => {
  const text = `version: 1
chain: { stops: ["2.7", "3.0"], allowedTargets: ["3.0"] }
boot: { pins: { "2.7": "2.7.18", "3.0": "3.0.13" } }
java: { required: { "2.7": 8, "3.0": 17 }, jdkHomes: { "11": "/jdk11", "17": "/jdk17" } }
tools: { rewrite: { plugin: "6.46.1", recipes: { "2.7->3.0": { recipe: "R30", artifacts: ["org.openrewrite.recipe:rewrite-spring:6.37.1"] } } } }
`;
  const c = { ...ctx({}, 11), policy: policy(text) };
  const { jumps, problems } = deriveJumps(c, '2.7.18', '3.0');
  assert.deepEqual(problems, []);
  assert.equal(jumps[0]!.java.before, 11);
  assert.equal(jumps[0]!.java.after, 17);
  assert.deepEqual(neededPolicyPaths(c, jumps).filter((p) => p.startsWith('java.jdkHomes')), ['java.jdkHomes.11', 'java.jdkHomes.17']);
});

test('cloud projects need a pinned train per stop', () => {
  const { problems } = deriveJumps(ctx({ usesCloud: true }), '3.3.2', '3.5');
  assert.ok(problems.some((p) => /cloud\.trains\.3\.4/.test(p)));
});

test('only needed policy paths must be exact: placeholders elsewhere are fine, needed ones are reported', () => {
  const c = ctx();
  const { jumps } = deriveJumps(c, '3.3.2', '3.5');
  const needed = neededPolicyPaths(c, jumps);
  assert.ok(needed.includes('boot.pins.3.5') && needed.includes('java.jdkHomes.17'));
  assert.ok(!needed.some((p) => p.includes('2.7->3.0')), 'unused 2.7->3.0 placeholder recipe is not needed');
  assert.deepEqual(unresolvedPaths(c, needed), []);
  const bad = { ...c, policy: policy(c.policy.text.replace('"3.5": "3.5.16"', '"3.5": "<approved 3.5.x>"')) };
  assert.deepEqual(unresolvedPaths(bad, needed), ['boot.pins.3.5']);
});

test('targetOptions: intermediate stops are not selectable, missing recipes block, recommendation is the highest selectable', async () => {
  const opts = await targetOptions(policy().policy, '3.3.2');
  const by = Object.fromEntries(opts.map((o) => [o.minor, o]));
  assert.equal(by['3.4']!.selectable, true);
  assert.equal(by['3.5']!.selectable, true);
  assert.equal(by['3.5']!.recommended, true);
  assert.deepEqual(by['3.5']!.jumps.map((j) => j.key), ['3.3->3.4', '3.4->3.5']);
  const old = await targetOptions(policy().policy, '2.7.18');
  const t34 = old.find((o) => o.minor === '3.4')!;
  assert.equal(t34.selectable, false);
  assert.match(t34.reason!, /no rewrite recipe for 3\.0->3\.3/);
  assert.equal(old.find((o) => o.minor === '3.0')!.reason?.includes('not an allowed target'), true);
});
