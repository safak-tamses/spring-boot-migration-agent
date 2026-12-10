import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GATE_EVALUATORS } from '../../src/gates/index.js';
import { facts, green, verify } from './fixture.js';

const g = (id: string) => GATE_EVALUATORS[id]!;

// §9 discrepancy G1.2 / G2.2: verify gates must enforce build exit, failures/errors and baseline count.
for (const [gate, step, phase] of [['G1.2', 'F1.6', 'F1'], ['G2.2', 'F2.7', 'F2'], ['G6.1', 'F6.1', 'F6']] as const) {
  test(`${gate} passes on a green verify with baseline count`, () => {
    assert.equal(g(gate)(facts({ phase, steps: { [step]: verify(green) } })).status, 'Pass');
  });
  test(`${gate} fails on non-zero exit`, () => {
    const r = g(gate)(facts({ phase, steps: { [step]: verify({ ...green, success: false, exitCode: 1 }) } }));
    assert.equal(r.status, 'Fail');
    assert.match(r.rationale, /build failed/);
  });
  test(`${gate} fails on test failures/errors`, () => {
    const r = g(gate)(facts({ phase, steps: { [step]: verify({ ...green, tests: { total: 10, failures: 1, errors: 1, skipped: 0 } }) } }));
    assert.equal(r.status, 'Fail');
    assert.match(r.rationale, /1 failure\(s\) \+ 1 error\(s\)/);
  });
  test(`${gate} fails when fewer tests than baseline ran`, () => {
    const r = g(gate)(facts({ phase, steps: { [step]: verify({ ...green, tests: { total: 9, failures: 0, errors: 0, skipped: 0 } }) } }));
    assert.equal(r.status, 'Fail');
    assert.match(r.rationale, /9 tests < baseline 10/);
  });
  test(`${gate} fails on timeout and on a missing/failed step`, () => {
    assert.equal(g(gate)(facts({ phase, steps: { [step]: verify({ ...green, timedOut: true }) } })).status, 'Fail');
    assert.equal(g(gate)(facts({ phase, steps: {} })).status, 'Fail');
    assert.equal(g(gate)(facts({ phase, steps: { [step]: { status: 'Failed', files: {} } } })).status, 'Fail');
  });
}

test('G6.1 surfaces flaky tests as tolerated but still passes a green build', () => {
  const r = g('G6.1')(facts({ phase: 'F6', steps: { 'F6.1': verify({ ...green, flaky: ['A#b'] }) } }));
  assert.equal(r.status, 'Pass');
  assert.deepEqual(r.tolerated, ['flaky: A#b']);
});

// §9 discrepancy G3.1: dry-run/run mismatch must fail.
test('G3.1 fails when dry-run and run differ, passes when equal', () => {
  const steps = (eq: boolean) => ({ 'F3.1': verify({}), 'F3.4': verify({ patchEqual: eq, onlyInDryRun: [], onlyInRun: eq ? [] : ['x.java'], differing: [] }) });
  assert.equal(g('G3.1')(facts({ phase: 'F3', steps: steps(false) })).status, 'Fail');
  assert.equal(g('G3.1')(facts({ phase: 'F3', steps: steps(true) })).status, 'Pass');
  assert.equal(g('G3.1')(facts({ phase: 'F3', steps: { 'F3.1': verify({}) } })).status, 'Fail');
});

// §9 discrepancy G4.1: any D1–D6 violation fails; narrow opt-in tolerance only.
const depRules = (violations: unknown[]) => ({ 'F4.6': { status: 'Passed', data: {}, files: { 'dep-rules.json': { violations } } } });
test('G4.1 fails on dependency rule violations and passes on none', () => {
  assert.equal(g('G4.1')(facts({ phase: 'F4', steps: depRules([]) })).status, 'Pass');
  const r = g('G4.1')(facts({ phase: 'F4', steps: depRules([{ rule: 'D6', ga: 'a:b', version: '1.0-SNAPSHOT', module: '.', detail: 'x' }]) }));
  assert.equal(r.status, 'Fail');
  assert.match(r.rationale, /D6=1/);
});
test('G4.1 tolerance is narrow: only D2/D5 corporate coordinates on a non-final enterprise jump when enabled', () => {
  const v = [{ rule: 'D5', ga: 'com.corp:lib', version: '1,2', module: '*', detail: 'x' }];
  const base = { phase: 'F4', steps: depRules(v) };
  assert.equal(g('G4.1')(facts(base)).status, 'Fail', 'disabled by default');
  const on = { allowedFlags: [], localStart: true, enterprise: true, final: false, intermediateEnterpriseTolerance: true, corporateGroups: ['com.corp'], slotsRequiredAtF0: [] };
  const r = g('G4.1')(facts({ ...base, expect: on }));
  assert.equal(r.status, 'Pass');
  assert.deepEqual(r.tolerated, ['D5 com.corp:lib:1,2']);
  assert.equal(g('G4.1')(facts({ ...base, expect: { ...on, final: true } })).status, 'Fail', 'never on the final jump');
  assert.equal(g('G4.1')(facts({ phase: 'F4', steps: depRules([{ ...v[0], ga: 'org.other:lib' }]), expect: on })).status, 'Fail', 'only corporate groups');
  assert.equal(g('G4.1')(facts({ phase: 'F4', steps: depRules([{ ...v[0], rule: 'D1' }]), expect: on })).status, 'Fail', 'only D2/D5');
});

test('every gate evaluator is deterministic and does not mutate facts', () => {
  for (const [id, ev] of Object.entries(GATE_EVALUATORS)) {
    const f = facts({ steps: { 'F1.6': verify(green) } });
    const before = JSON.stringify(f);
    const a = ev(f);
    const b = ev(f);
    assert.deepEqual(a, b, id);
    assert.equal(JSON.stringify(f), before, `${id} mutated facts`);
  }
});
