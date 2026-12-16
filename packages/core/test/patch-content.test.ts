import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { Exec, NodeProcessRunner } from '../src/index.js';
import { compareByContent } from '../src/steps/patch-content.js';
import { patchesEqual } from '../src/steps/patch.js';

const BASE = '<deps>\n  <dependency>\n    <a>1</a>\n  </dependency>\n  <dependency>\n    <a>2</a>\n  </dependency>\n</deps>\n';
const AFTER = '<deps>\n  <dependency>\n    <a>1</a>\n  </dependency>\n  <dependency>\n    <a>new</a>\n  </dependency>\n  <dependency>\n    <a>2</a>\n  </dependency>\n</deps>\n';
// the same edit, aligned differently (as OpenRewrite's diff may do it)
const DRY = `diff --git a/pom.xml b/pom.xml
--- a/pom.xml
+++ b/pom.xml
@@ -1,7 +1,10 @@ org.openrewrite.java.spring.boot3.UpgradeSpringBoot_3_5
 <deps>
   <dependency>
     <a>1</a>
+  </dependency>
+  <dependency>
+    <a>new</a>
   </dependency>
   <dependency>
     <a>2</a>
   </dependency>
`;

function repo() {
  const root = mkdtempSync(path.join(tmpdir(), 'sbu-pc-'));
  const git = (...a: string[]) => execFileSync('git', a, { cwd: root, stdio: 'ignore' });
  git('init', '-q', '-b', 'main'); git('config', 'user.name', 't'); git('config', 'user.email', 't@t');
  writeFileSync(path.join(root, 'pom.xml'), BASE);
  git('add', '-A'); git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'base');
  writeFileSync(path.join(root, 'pom.xml'), AFTER);
  const diff = execFileSync('git', ['diff'], { cwd: root }).toString();
  return { root, diff };
}

test('dry-run and run that align the same edit differently are equal by content (not by patch text)', async () => {
  const { root, diff } = repo();
  assert.equal(patchesEqual(DRY, diff, true).equal, false, 'the patch texts differ');
  const exec = new Exec(new NodeProcessRunner(), root);
  const read = async (f: string) => { try { return readFileSync(path.join(root, f), 'utf8'); } catch { return undefined; } };
  const r = await compareByContent(exec, root, DRY, 'HEAD', read, ['pom.xml'], true);
  assert.equal(r.equal, true, JSON.stringify(r));
  // a real difference is still caught
  writeFileSync(path.join(root, 'pom.xml'), AFTER.replace('<a>new</a>', '<a>other</a>'));
  const r2 = await compareByContent(exec, root, DRY, 'HEAD', read, ['pom.xml'], true);
  assert.deepEqual(r2.differing, ['pom.xml']);
  // CRLF in the working tree is normalised
  writeFileSync(path.join(root, 'pom.xml'), AFTER.replace(/\n/g, '\r\n'));
  assert.equal((await compareByContent(exec, root, DRY, 'HEAD', read, ['pom.xml'], true)).equal, true);
  // a file the run changed that the dry-run did not touch
  assert.deepEqual((await compareByContent(exec, root, DRY, 'HEAD', read, ['pom.xml', 'src/X.java'], true)).onlyInRun, ['src/X.java']);
});

test('content comparison is immune to a global core.autocrlf=true (Windows Git default)', async () => {
  const { root } = repo();
  const home = mkdtempSync(path.join(tmpdir(), 'sbu-home-'));
  writeFileSync(path.join(home, '.gitconfig'), '[core]\n\tautocrlf = true\n\tsafecrlf = true\n[apply]\n\twhitespace = error\n');
  const prev = { HOME: process.env.HOME, XDG: process.env.XDG_CONFIG_HOME };
  process.env.HOME = home; process.env.XDG_CONFIG_HOME = path.join(home, 'xdg');
  try {
    const exec = new Exec(new NodeProcessRunner(), root);
    const read = async (f: string) => readFileSync(path.join(root, f), 'utf8');
    const r = await compareByContent(exec, root, DRY, 'HEAD', read, ['pom.xml'], true);
    assert.equal(r.equal, true, JSON.stringify(r));
  } finally { process.env.HOME = prev.HOME; process.env.XDG_CONFIG_HOME = prev.XDG; }
});
