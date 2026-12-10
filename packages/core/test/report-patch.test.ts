import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateReport, type UpgradeReport } from '../src/report/schema.js';
import { writeReport } from '../src/report/reporter.js';
import { patchesEqual, analyzePatch } from '../src/steps/patch.js';
import { validateEdits } from '../src/steps/llm-fix.js';
import { NodeFileSystem } from '../src/util/fs.js';
import { tmp } from './helpers.js';

const report = (o: Partial<UpgradeReport> = {}): UpgradeReport => ({
  schemaVersion: 1, generatedAt: new Date(0).toISOString(), project: { root: '.' }, result: 'in-progress', jumps: [], phases: [{ key: 'J0/F0', title: 'Baseline', status: 'Passed', applicable: true, attempts: 1, steps: [{ id: 'F0.1', title: 't', status: 'Passed' }], gates: [{ id: 'G0.1', status: 'Pass' }] }],
  developerActions: [], approvals: { pending: 0, approved: 0, rejected: 0, items: [] }, validation: { failedGates: [] },
  models: { rows: [], calls: 0, inputTokens: 0, outputTokens: 0, priced: false, unpricedModels: [], pricingConfigured: false }, risks: [], ...o,
});

test('invalid reports are rejected and nothing is written', async () => {
  const fs = new NodeFileSystem(tmp());
  const bad = report({ result: 'complete', developerActions: [{ id: 'a', phaseKey: 'J1/F1', title: 't', reason: 'r', owner: 'o', instruction: 'i', verification: 'v', blocking: true }] });
  assert.ok(validateReport(bad).length > 0);
  await assert.rejects(writeReport(fs, bad), /schema validation/);
  assert.equal(fs.exists('.spring-upgrade/upgrade-report.json'), false);
  await writeReport(fs, report());
  assert.equal(fs.exists('.spring-upgrade/upgrade-report.md'), true);
});

const A = 'diff --git a/x.java b/x.java\nindex 1..2\n--- a/x.java\n+++ b/x.java\n@@ -1,2 +1,2 @@\n-old\n+new\n';
test('patch comparison ignores hunk offsets and (by policy) line endings', () => {
  assert.equal(patchesEqual(A, A.replace('@@ -1,2 +1,2 @@', '@@ -5,2 +5,2 @@'), true).equal, true);
  assert.equal(patchesEqual(A, A.replace(/\n/g, '\r\n'), true).equal, true);
  assert.equal(patchesEqual(A, A.replace(/\n/g, '\r\n'), false).equal, false);
  assert.deepEqual(patchesEqual(A, A.replace('+new', '+other'), true).differing, ['x.java']);
});

test('patch analysis flags test weakening (R8)', () => {
  const t = 'diff --git a/src/test/java/T.java b/src/test/java/T.java\n--- a/src/test/java/T.java\n+++ b/src/test/java/T.java\n@@ -1 +1 @@\n-    @Test\n+    @Disabled\n';
  assert.ok(analyzePatch(t).risks.some((r) => /R8/.test(r)));
});

test('model edits may not touch build files, weaken tests or leave the cluster', () => {
  const read = (f: string) => (f === 'src/main/java/A.java' ? 'class A { int x; }' : f === 'src/test/java/T.java' ? '@Test void t() { assertEquals(1, 1); }' : undefined);
  const scope = { kind: 'compile' as const, allowedFiles: ['src/main/java/A.java'], maxFiles: 2, maxLines: 10 };
  assert.deepEqual(validateEdits({ edits: [{ file: 'src/main/java/A.java', search: 'int x;', replace: 'long x;' }], rationale: 'r' }, scope, read), []);
  assert.ok(validateEdits({ edits: [{ file: 'pom.xml', search: 'a', replace: 'b' }], rationale: 'r' }, scope, read).some((i) => /R9/.test(i)));
  assert.ok(validateEdits({ edits: [{ file: 'src/main/java/B.java', search: 'a', replace: 'b' }], rationale: 'r' }, scope, read).some((i) => /cluster/.test(i)));
  const tscope = { kind: 'test' as const, allowedFiles: [], maxFiles: 2, maxLines: 10 };
  assert.ok(validateEdits({ edits: [{ file: 'src/test/java/T.java', search: 'assertEquals(1, 1);', replace: '' }], rationale: 'r' }, tscope, read).some((i) => /R8/.test(i)));
});
