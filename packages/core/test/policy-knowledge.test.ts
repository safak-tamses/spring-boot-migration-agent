import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parsePolicy } from '../src/policy/load.js';
import { ApprovalStore } from '../src/approvals.js';
import { KnowledgeSession, parseKnowledgeMarkdown } from '../src/knowledge/session.js';
import { KnowledgeView } from '../src/knowledge/view.js';
import { NodeFileSystem } from '../src/util/fs.js';
import { readUserInputs, writeUserInputs } from '../src/inputs.js';
import { redact, registerSecret } from '../src/util/redact.js';
import { ModelSelection } from '../src/llm/models.js';
import { summarizeCost } from '../src/llm/records.js';
import { POLICY_YAML, policy, tmp } from './helpers.js';

test('policy validation rejects inexact pins, unknown targets and http URLs', () => {
  assert.throws(() => parsePolicy(POLICY_YAML.replace('"3.5": "3.5.16"', '"3.5": "3.5.+"'), 'p'), /exact 3\.5\.x/);
  assert.throws(() => parsePolicy(POLICY_YAML.replace('allowedTargets: ["3.4", "3.5"]', 'allowedTargets: ["3.6"]'), 'p'), /not a chain stop/);
  assert.throws(() => parsePolicy(POLICY_YAML + 'artifactory: { baseUrl: "https://repo.example.com", repository: "r" }\n', 'p'), /never connects to Artifactory/);
  assert.throws(() => parsePolicy(POLICY_YAML + 'confluence: { baseUrl: "https://wiki.example.com" }\n', 'p'), /never connects to Confluence/);
  const ok = policy();
  assert.deepEqual(ok.placeholders, ['tools.rewrite.recipes.2.7->3.0.artifacts[0]']);
});

test('approvals: idempotent requests, required fields, rejection needs a note', async () => {
  const fs = new NodeFileSystem(tmp());
  const s = await ApprovalStore.open(fs);
  const a = await s.request({ kind: 'evidence', ref: 'J1/F7/F7.5', title: 'x', required: [{ name: 'ticket', description: 'ticket', pattern: '^T-\\d+$' }] });
  assert.equal((await s.request({ kind: 'evidence', ref: 'J1/F7/F7.5', title: 'x' })).id, a.id);
  await assert.rejects(s.decide(a.id, 'approved', { by: 'me' }), /requires field "ticket"/);
  await assert.rejects(s.decide(a.id, 'approved', { by: 'me', data: { ticket: 'nope' } }), /does not match/);
  await assert.rejects(s.decide(a.id, 'rejected', { by: 'me' }), /note/);
  const d = await s.decide(a.id, 'approved', { by: 'me', data: { ticket: 'T-1' } });
  assert.equal(d.status, 'approved');
  assert.equal((await ApprovalStore.open(fs)).get(a.id)!.status, 'approved');
});

test('knowledge: fetched content is not approved until proposed, decided and locked', async () => {
  const fs = new NodeFileSystem(tmp());
  await fs.write('knowledge/k.md', '# K\n<!-- slot: SMOKE_SUITE -->\n```json\n{ "tests": ["A"] }\n```\n<!-- slot: PRECHECKS -->\n```json\n{ "bad": 1 }\n```\n');
  const approvals = await ApprovalStore.open(fs);
  const k = new KnowledgeSession(fs, approvals, ['knowledge']);
  const st = await k.status();
  assert.deepEqual(st.map((s) => s.state), ['unproposed', 'invalid']);
  const ids = await k.propose();
  assert.equal(ids.length, 1);
  assert.equal((await k.lock()).bindings.length, 0, 'pending items are not locked');
  await approvals.decide(ids[0]!, 'approved', { by: 'me' });
  const lock = await k.lock();
  assert.equal(lock.bindings.length, 1);
  const view = new KnowledgeView(lock, await k.sources());
  assert.deepEqual(view.get('SMOKE_SUITE'), { tests: ['A'] });
  assert.deepEqual(view.stale(), []);
  await fs.write('knowledge/k.md', (await fs.read('knowledge/k.md')).replace('"A"', '"B"'));
  assert.equal(new KnowledgeView(lock, await k.sources()).stale().length, 1, 'source change makes the lock stale');
});

test('knowledge scopes: jump key beats minor beats unscoped', () => {
  const items = parseKnowledgeMarkdown('k.md', '<!-- slot: SMOKE_SUITE -->\n```json\n{"tests":["any"]}\n```\n<!-- slot: SMOKE_SUITE -->\n<!-- scope: 3.5 -->\n```json\n{"tests":["minor"]}\n```\n');
  const view = new KnowledgeView({ version: 1, sources: {}, lockedAt: '', bindings: items.map((i) => ({ itemId: i.id, slot: i.slot, scope: i.scope, source: i.source, lines: i.lines, hash: i.hash, content: i.content, approvalId: 'x' })) }, {});
  assert.deepEqual(view.get('SMOKE_SUITE', { from: '3.4', to: '3.5' }), { tests: ['minor'] });
  assert.deepEqual(view.get('SMOKE_SUITE', { from: '3.3', to: '3.4' }), { tests: ['any'] });
});

test('user inputs use the existing schema and are validated against policy', async () => {
  const fs = new NodeFileSystem(tmp());
  const p = policy().policy;
  await assert.rejects(writeUserInputs(fs, p, { targetBoot: '3.3' }), /allowedTargets/);
  await assert.rejects(writeUserInputs(fs, p, { changeRequest: 'X' }), /does not match/);
  await assert.rejects(writeUserInputs(fs, p, { deploymentCeiling: 'prod' }), /exceeds/);
  await writeUserInputs(fs, p, { targetBoot: '3.5', localStart: { possible: false } });
  assert.equal((await readUserInputs(fs)).targetBoot, '3.5');
});

test('secrets are redacted everywhere once registered', () => {
  registerSecret('super-secret-token-123');
  assert.equal(redact('token super-secret-token-123 here'), 'token *** here');
  assert.match(redact('Authorization: Bearer abcdefghijklmnop'), /Authorization: \*\*\*/);
  assert.match(redact('<password>hunter22</password>'), /<password>\*\*\*<\/password>/);
});

test('model allowlist and cost only when pricing covers every model', () => {
  assert.throws(() => new ModelSelection('gpt-x', undefined, ['claude-*']), /not in policy llm\.allowedModels/);
  assert.equal(new ModelSelection('claude-haiku-5-5', 'claude-sonnet-5-5', ['claude-*']).model('small'), 'claude-haiku-5-5');
  const rec = (model: string, i: number) => ({ id: String(i), slot: 'compile.fix', phaseKey: 'J1/F5', model, tier: 'small', request: { system: '', prompt: '' }, inputTokens: 1000, outputTokens: 500, validation: { ok: true, issues: [] }, replayed: false, at: '' });
  const priced = summarizeCost([rec('a', 1)], { a: { inputPerMTok: 1, outputPerMTok: 2 } });
  assert.equal(priced.priced, true);
  assert.equal(priced.cost, (1000 * 1 + 500 * 2) / 1e6);
  const unpriced = summarizeCost([rec('a', 1), rec('b', 2)], { a: { inputPerMTok: 1, outputPerMTok: 2 } });
  assert.equal(unpriced.cost, undefined);
  assert.deepEqual(unpriced.unpricedModels, ['b']);
});
