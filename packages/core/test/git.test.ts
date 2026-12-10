import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { Exec, GitOps, NodeProcessRunner } from '../src/index.js';

test('commit skips paths the project .gitignore excludes (e.g. .spring-upgrade/) instead of failing', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'sbu-git-'));
  const git = (...a: string[]) => execFileSync('git', a, { cwd: root, stdio: 'ignore' });
  git('init', '-q', '-b', 'main');
  writeFileSync(path.join(root, '.gitignore'), '.spring-upgrade/\n');
  writeFileSync(path.join(root, 'pom.xml'), '<project/>');
  git('add', '-A'); git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'init');
  mkdirSync(path.join(root, '.spring-upgrade'));
  writeFileSync(path.join(root, '.spring-upgrade/state.json'), '{}');
  writeFileSync(path.join(root, 'pom.xml'), '<project><!-- changed --></project>');
  const ops = new GitOps(new Exec(new NodeProcessRunner(), root), root);
  assert.equal(await ops.ignored('.spring-upgrade'), true);
  assert.equal(await ops.ignored('pom.xml'), false);
  assert.equal(await ops.commit(['.spring-upgrade'], 'only ignored'), undefined, 'nothing to commit, no error');
  const sha = await ops.commit(['.spring-upgrade', 'pom.xml'], 'mixed');
  assert.ok(sha);
  assert.equal(execFileSync('git', ['show', '--name-only', '--format=', 'HEAD'], { cwd: root }).toString().trim(), 'pom.xml');
});

test("commit('all') works when the project .gitignore lists the runtime directory", async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'sbu-git-'));
  const git = (...a: string[]) => execFileSync('git', a, { cwd: root, stdio: 'ignore' });
  git('init', '-q', '-b', 'main');
  writeFileSync(path.join(root, '.gitignore'), '.spring-upgrade\ntarget/\n');
  writeFileSync(path.join(root, 'pom.xml'), '<project/>');
  git('add', '-A'); git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'init');
  mkdirSync(path.join(root, '.spring-upgrade'));
  mkdirSync(path.join(root, 'target'));
  writeFileSync(path.join(root, '.spring-upgrade/state.json'), '{}');
  writeFileSync(path.join(root, 'target/x.class'), '');
  writeFileSync(path.join(root, 'pom.xml'), '<project><dependencies/></project>');
  const ops = new GitOps(new Exec(new NodeProcessRunner(), root), root);
  const sha = await ops.commit('all', 'step');
  assert.ok(sha);
  assert.equal(execFileSync('git', ['show', '--name-only', '--format=', 'HEAD'], { cwd: root }).toString().trim(), 'pom.xml');
});
