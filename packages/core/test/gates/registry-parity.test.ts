import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import * as path from 'node:path';
import { parseRunbook } from '../../src/runbook/parse.js';
import { EMBEDDED_RUNBOOK } from '../../src/runbook/embedded.js';
import { checkRegistry, defaultRegistry } from '../../src/registry/index.js';
import { ALL_EXECUTORS } from '../../src/steps/index.js';
import { GATE_EVALUATORS } from '../../src/gates/index.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../..');

test('runbook has 61 steps, 37 gates, 38 checklist items, 14 rules, 6 dep rules, 13 inputs, 11 slots', () => {
  const rb = parseRunbook(EMBEDDED_RUNBOOK);
  assert.equal(rb.steps.length, 61);
  assert.equal(rb.gates.length, 37);
  assert.equal(rb.checklist.length, 38);
  assert.equal(rb.rules.length, 14);
  assert.equal(rb.dependencyRules.length, 6);
  assert.equal(rb.inputs.length, 13);
  assert.equal(rb.slots.length, 11);
  assert.equal(rb.phases.filter((p) => p.once).map((p) => p.id).join(), 'F0,F8');
});

test('embedded runbook equals the documented runbook', () => {
  const doc = readFileSync(path.join(root, 'docs/runbook/spring-boot-upgrade-runbook.v2.1.md'), 'utf8').replace(/\r\n/g, '\n');
  assert.equal(EMBEDDED_RUNBOOK, doc);
});

test('runbook ↔ registry ↔ executors ↔ evaluators parity, no duplicates', () => {
  const rb = parseRunbook(EMBEDDED_RUNBOOK);
  const r = checkRegistry(rb, defaultRegistry(), { executors: ALL_EXECUTORS.map((e) => e.id), evaluators: Object.keys(GATE_EVALUATORS) });
  assert.deepEqual(r.problems, []);
  assert.equal(new Set(ALL_EXECUTORS.map((e) => e.id)).size, ALL_EXECUTORS.length);
});

test('a runbook with an unknown step is rejected by parity', () => {
  const rb = parseRunbook(EMBEDDED_RUNBOOK.replace('| F8.6 | complete |', '| F8.7 | complete |'));
  assert.equal(checkRegistry(rb, defaultRegistry()).ok, false);
});
