import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import * as path from 'node:path';
import { EvidenceStore, NodeFileSystem } from '../src/index.js';
import { tmp } from './helpers.js';

test('archiving the same phase label twice (e.g. after a start-over) uses a new folder instead of failing', async () => {
  const root = tmp('sbu-ev-');
  const fs = new NodeFileSystem(root);
  const ev = new EvidenceStore(fs);
  await fs.write('.spring-upgrade/evidence/J1/F4/F4.6/result.json', '{"a":1}');
  await ev.archive('J1/F4', 'failed-2');
  await fs.write('.spring-upgrade/evidence/J1/F4/F4.6/result.json', '{"a":2}');
  await ev.archive('J1/F4', 'failed-2');
  assert.ok(existsSync(path.join(root, '.spring-upgrade/archive/J1-F4-failed-2/F4.6/result.json')));
  assert.ok(existsSync(path.join(root, '.spring-upgrade/archive/J1-F4-failed-2-2/F4.6/result.json')));
  assert.ok(!existsSync(path.join(root, '.spring-upgrade/evidence/J1/F4')));
});

test('atomic write survives a destination that is briefly locked (Windows EPERM) and leaves no temp file', async () => {
  const { promises: fsp, readdirSync, readFileSync } = await import('node:fs');
  const root = tmp('sbu-w-');
  const fs = new NodeFileSystem(root);
  await fs.write('.spring-upgrade/state.json', '{"v":1}');
  const orig = fsp.rename;
  let fails = 3;
  (fsp as { rename: typeof fsp.rename }).rename = (async (a: string, b: string) => { if (fails-- > 0) { const e = new Error('EPERM: operation not permitted, rename') as NodeJS.ErrnoException; e.code = 'EPERM'; throw e; } return orig(a, b); }) as typeof fsp.rename;
  try { await fs.write('.spring-upgrade/state.json', '{"v":2}'); } finally { (fsp as { rename: typeof fsp.rename }).rename = orig; }
  assert.equal(readFileSync(path.join(root, '.spring-upgrade/state.json'), 'utf8'), '{"v":2}');
  assert.deepEqual(readdirSync(path.join(root, '.spring-upgrade')).filter((f) => f.endsWith('.tmp')), []);
  fails = 100;
  (fsp as { rename: typeof fsp.rename }).rename = (async () => { const e = new Error('EPERM') as NodeJS.ErrnoException; e.code = 'EPERM'; throw e; }) as typeof fsp.rename;
  try { await fs.write('.spring-upgrade/state.json', '{"v":3}'); } finally { (fsp as { rename: typeof fsp.rename }).rename = orig; }
  assert.equal(readFileSync(path.join(root, '.spring-upgrade/state.json'), 'utf8'), '{"v":3}', 'falls back to an in-place write');
  assert.deepEqual(readdirSync(path.join(root, '.spring-upgrade')).filter((f) => f.endsWith('.tmp')), []);
});
