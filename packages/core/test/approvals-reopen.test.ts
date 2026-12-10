import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ApprovalStore, NodeFileSystem } from '../src/index.js';
import { tmp } from './helpers.js';

test('a rejected request can be reopened and decided again; the rejection stays in its history', async () => {
  const fs = new NodeFileSystem(tmp('sbu-ap-'));
  const s = await ApprovalStore.open(fs);
  const a = await s.request({ kind: 'evidence', ref: 'J1/F7/F7.5', title: 'deploy evidence', required: [{ name: 'smokeEvidence', description: 'x' }] });
  await s.decide(a.id, 'rejected', { by: 'u', note: 'not deployed yet' });
  await assert.rejects(s.reopen(a.id, ''), /identity/);
  const r = await s.reopen(a.id, 'u');
  assert.equal(r.status, 'pending');
  assert.equal(r.history![0]!.note, 'not deployed yet');
  assert.equal((await s.request({ kind: 'evidence', ref: 'J1/F7/F7.5', title: 'deploy evidence' })).status, 'pending', 'the step sees a pending request again');
  await s.decide(a.id, 'approved', { by: 'u', data: { smokeEvidence: 'CHG-1' } });
  await assert.rejects(s.reopen(a.id, 'u'), /only a rejected/);
  const again = await ApprovalStore.open(fs);
  assert.equal(again.get(a.id)!.history!.length, 1);
});
