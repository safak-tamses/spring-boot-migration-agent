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
