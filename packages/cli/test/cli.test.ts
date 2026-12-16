import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import { main } from '../src/main.js';
import { parseArgs } from '../src/args.js';
import { captureIo, composeWith, FakeRunner, project } from './harness.js';

test('args: inline values, --no-x, lists, aliases and errors', () => {
  const r = parseArgs(['--a=1', '--no-b', '--l', 'x', '--l', 'y', '-y', 'pos', '--zz'], [{ name: 'a', type: 'string', description: '' }, { name: 'b', type: 'boolean', description: '' }, { name: 'l', type: 'list', description: '' }, { name: 'yes', alias: 'y', type: 'boolean', description: '' }]);
  assert.deepEqual(r.options, { a: '1', b: false, l: ['x', 'y'], yes: true });
  assert.deepEqual(r.positionals, ['pos']);
  assert.deepEqual(r.errors, ['unknown option --zz']);
});

test('targets/target/inputs use policy and the existing user-inputs schema', async () => {
  const root = project();
  const c = composeWith(new FakeRunner());
  const cap = captureIo(root);
  assert.equal(await main(['targets', '--repo', root], cap.io, { compose: c }), 0);
  assert.match(cap.text(), /3\.5\s+3\.4 \(3\.4\.13\) → 3\.5\s/);
  const bad = captureIo(root);
  assert.equal(await main(['target', '3.3', '--repo', root], bad.io, { compose: c }), 1);
  assert.equal(await main(['target', '3.5', '--repo', root], captureIo(root).io, { compose: c }), 0);
  assert.equal(await main(['inputs', '--repo', root, '--local-start', 'yes', '--profile', 'dev'], captureIo(root).io, { compose: c }), 0);
  const ui = JSON.parse(readFileSync(path.join(root, '.spring-upgrade/user-inputs.json'), 'utf8'));
  assert.equal(ui.targetBoot, '3.5');
  assert.deepEqual(ui.localStart, { possible: true, profile: 'dev' });
});

test('approve validates prefixes and never auto-approves with --yes', async () => {
  const root = project();
  const c = composeWith(new FakeRunner());
  const { ApprovalStore, NodeFileSystem } = await import('@spring-upgrade/core');
  const store = await ApprovalStore.open(new NodeFileSystem(root));
  const a = await store.request({ kind: 'evidence', ref: 'J1/F7/F7.5', title: 'deploy evidence', required: [{ name: 'ticket', description: 'ticket' }] });
  const cap = captureIo(root);
  assert.equal(await main(['approve', a.id.slice(0, 2), '--repo', root], cap.io, { compose: c }), 1);
  assert.match(cap.text(), /too short/);
  const cap2 = captureIo(root);
  assert.equal(await main(['approve', a.id.slice(0, 6), '--repo', root, '--yes'], cap2.io, { compose: c }), 1);
  assert.match(cap2.text(), /requires field "ticket"/);
  assert.equal(await main(['approve', a.id, '--repo', root, '--field', 'ticket=T-1', '--by', 'bob'], captureIo(root).io, { compose: c }), 0);
  const saved = JSON.parse(readFileSync(path.join(root, '.spring-upgrade/approvals.json'), 'utf8')).approvals[0];
  assert.equal(saved.decidedBy, 'bob');
});

test('unknown commands and bad options return 1; version prints', async () => {
  const cap = captureIo('/');
  assert.equal(await main(['nope'], cap.io), 1);
  assert.equal(await main(['run', '--bogus'], cap.io), 1);
  assert.equal(await main(['version'], cap.io), 0);
  assert.equal(await main(['verify-registry'], cap.io), 0);
  assert.match(cap.text(), /registry OK: 61 steps, 37 gates, 38 checklist/);
});

test('cost: token usage always, money only with full pricing', async () => {
  const root = project();
  const { LlmRecordStore, NodeFileSystem } = await import('@spring-upgrade/core');
  const store = new LlmRecordStore(new NodeFileSystem(root));
  await store.put({ id: 'x', slot: 'compile.fix', phaseKey: 'J1/F5', model: 'm1', tier: 'small', request: { system: '', prompt: '' }, inputTokens: 100, outputTokens: 50, validation: { ok: true, issues: [] }, replayed: false, at: '2026-01-01T00:00:00Z' });
  const cap = captureIo(root);
  await main(['cost', '--repo', root], cap.io, { compose: composeWith(new FakeRunner()) });
  assert.match(cap.text(), /cost unavailable \(no pricing for m1\)/);
});
