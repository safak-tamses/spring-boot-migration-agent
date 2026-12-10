import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GATE_EVALUATORS } from '../../src/gates/index.js';
import { facts, verify } from './fixture.js';

const g = (id: string) => GATE_EVALUATORS[id]!;
const approval = (o: Record<string, unknown>) => ({ id: 'a', ref: 'r', title: 't', fingerprint: '', status: 'approved', requestedAt: '', kind: 'plan', ...o }) as never;

test('G0.1 requires resolved inputs, bound F0 slots and passed prechecks', () => {
  const ok = facts({ phase: 'F0', steps: { 'F0.2': verify({ inputs: { conflicts: [], missing: [] } }), 'F0.7': verify({}) } });
  assert.equal(g('G0.1')(ok).status, 'Pass');
  assert.equal(g('G0.1')({ ...ok, slotsBound: [] }).status, 'Fail');
  assert.equal(g('G0.1')(facts({ phase: 'F0', steps: { 'F0.2': verify({ inputs: { conflicts: ['x'], missing: [] } }), 'F0.7': verify({}) } })).status, 'Fail');
});

test('G0.2/G0.3 are strict on the baseline', () => {
  assert.equal(g('G0.2')(facts({ steps: { 'F0.5': verify({ build: { success: false, exitCode: 1 } }) } })).status, 'Fail');
  assert.equal(g('G0.3')(facts({ steps: { 'F0.5': verify({ tests: { total: 3, failures: 1, errors: 0, skipped: 0 } }) } })).status, 'Fail');
  assert.equal(g('G0.3')(facts({ steps: { 'F0.5': verify({ tests: { total: 3, failures: 0, errors: 0, skipped: 0 } }) } })).status, 'Pass');
});

test('G0.5 needs a valid lock and a human approval for that exact plan hash', () => {
  assert.equal(g('G0.5')(facts()).status, 'Fail');
  assert.equal(g('G0.5')(facts({ approvals: [approval({ fingerprint: 'h' })] })).status, 'Pass');
  assert.equal(g('G0.5')(facts({ approvals: [approval({ fingerprint: 'other' })] })).status, 'Fail');
  assert.equal(g('G0.5')(facts({ approvals: [approval({ fingerprint: 'h', status: 'pending' })] })).status, 'Fail');
});

test('G1.1 checks the exact source pin; G1.4 only allows the runtime migrator', () => {
  assert.equal(g('G1.1')(facts({ steps: { 'F1.1': verify({}) } })).status, 'Pass');
  const wrong = facts({ steps: { 'F1.1': verify({}) }, pom: { now: { refs: [{ pom: 'pom.xml', kind: 'parent', version: '3.4.1' }], deps: {}, flags: [], parents: {} } } });
  assert.equal(g('G1.1')(wrong).status, 'Fail');
  const start = { refs: [], deps: { 'pom.xml': ['a:b|compile|'] }, flags: [], parents: {} };
  const mig = facts({ pom: { start, now: { ...start, deps: { 'pom.xml': ['a:b|compile|', 'org.springframework.boot:spring-boot-properties-migrator|runtime|'] } } } });
  assert.equal(g('G1.4')(mig).status, 'Pass');
  const extra = facts({ pom: { start, now: { ...start, deps: { 'pom.xml': ['a:b|compile|', 'x:y|compile|1'] } } } });
  assert.equal(g('G1.4')(extra).status, 'Fail');
});

test('G2.3 rejects new add-opens flags not allowlisted or not approved', () => {
  const pom = { start: { refs: [], deps: {}, flags: [], parents: {} }, now: { refs: [], deps: {}, flags: ['java.base/java.lang=ALL-UNNAMED'], parents: {} } };
  assert.equal(g('G2.3')(facts({ pom })).status, 'Fail');
  const allowed = { ...facts().expect, allowedFlags: ['java.base/java.lang=ALL-UNNAMED'] };
  assert.equal(g('G2.3')(facts({ pom, expect: allowed })).status, 'Fail');
  assert.equal(g('G2.3')(facts({ pom, expect: allowed, approvals: [approval({ kind: 'flags', ref: 'J1/F2/flags/java.base/java.lang=ALL-UNNAMED' })] })).status, 'Pass');
});

test('G3.4 requires automation commits for mutating rewrite steps', () => {
  const steps = { 'F3.4': { status: 'Passed', data: {}, files: {}, commit: 'abc' } };
  assert.equal(g('G3.4')(facts({ steps })).status, 'Fail');
  assert.equal(g('G3.4')(facts({ steps, commits: [{ sha: 'abc', subject: '', kind: 'automation', step: 'F3.4' }] })).status, 'Pass');
  assert.equal(g('G3.4')(facts({ steps, commits: [{ sha: 'abc', subject: '', kind: 'model', step: 'F3.4' }] })).status, 'Fail');
});

test('G5.2 blocks pending blocking checklist items; G5.3 requires approval of accepted model patches', () => {
  assert.equal(g('G5.2')(facts({ steps: { 'F5.5': verify({ items: [{ id: 'M35-02', severity: 'Blocking', status: 'pending' }] }) } })).status, 'Fail');
  assert.equal(g('G5.2')(facts({ steps: { 'F5.5': verify({ items: [{ id: 'M35-01', severity: 'Advisory', status: 'review' }] }) } })).status, 'Pass');
  const rec = { id: 'r1', slot: 'compile.fix', phaseKey: 'J1/F1', model: 'm', tier: 'small', request: { system: '', prompt: '' }, inputTokens: 1, outputTokens: 1, validation: { ok: true, issues: [] }, replayed: false, at: '', accepted: true, approvalId: 'a' };
  assert.equal(g('G5.3')(facts({ llmRecords: [rec] })).status, 'Fail');
  assert.equal(g('G5.3')(facts({ llmRecords: [rec], approvals: [approval({ kind: 'model-patch' })], commits: [{ sha: 's', subject: '', kind: 'model' }] })).status, 'Pass');
});

test('G6.2/G6.5 enforce test identity explanations and a non-empty smoke suite', () => {
  assert.equal(g('G6.2')(facts({ steps: { 'F6.5': verify({ baseline: 3, current: 2, missing: ['a'], newlySkipped: [] }) } })).status, 'Fail');
  assert.equal(g('G6.2')(facts({ steps: { 'F6.5': verify({ baseline: 3, current: 2, missing: ['a'], newlySkipped: [], approvalId: 'x' }) } })).status, 'Pass');
  assert.equal(g('G6.5')(facts({ steps: { 'F6.9': verify({ success: true, tests: { failures: 0, errors: 0 }, executed: 0 }) } })).status, 'Fail');
  assert.equal(g('G6.5')(facts({ steps: { 'F6.9': verify({ success: true, tests: { failures: 0, errors: 0 }, executed: 2 }) } })).status, 'Pass');
});

test('G7/G8 rely only on recorded evidence', () => {
  assert.equal(g('G7.1')(facts({ steps: { 'F7.5': verify({ smokeEvidence: 'T-1', lastAllowed: 'test' }) } })).status, 'Pass');
  assert.equal(g('G7.2')(facts({ steps: { 'F7.5': verify({ smokeEvidence: 'T-1' }) } })).status, 'Fail');
  assert.equal(g('G8.5')(facts({ steps: { 'F8.6': verify({ checks: { cleanTree: true, reviewCurrent: false } }) } })).status, 'Fail');
});
