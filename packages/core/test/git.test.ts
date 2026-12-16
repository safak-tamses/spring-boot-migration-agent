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
  git('init', '-q', '-b', 'main'); git('config', 'user.name', 't'); git('config', 'user.email', 't@t');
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
  git('init', '-q', '-b', 'main'); git('config', 'user.name', 't'); git('config', 'user.email', 't@t');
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

test('agent commits carry the developer git identity as author and committer; none set → refused', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'sbu-git-'));
  const git = (...a: string[]) => execFileSync('git', a, { cwd: root, stdio: 'ignore' });
  git('init', '-q', '-b', 'main'); git('config', 'user.name', 'Dev One'); git('config', 'user.email', 'dev@example.com');
  writeFileSync(path.join(root, 'pom.xml'), '<project/>');
  git('add', '-A'); git('commit', '-qm', 'init');
  writeFileSync(path.join(root, 'pom.xml'), '<project><dependencies/></project>');
  const ops = new GitOps(new Exec(new NodeProcessRunner(), root), root);
  assert.ok(await ops.commit('all', 'step'));
  const who = execFileSync('git', ['log', '-1', '--format=%an <%ae>|%cn <%ce>'], { cwd: root }).toString().trim();
  assert.equal(who, 'Dev One <dev@example.com>|Dev One <dev@example.com>');
  // No identity anywhere (isolated global/system config): the commit is refused instead of using a made-up one.
  const empty = path.join(root, 'empty.gitconfig'); writeFileSync(empty, '');
  git('config', '--unset', 'user.name'); git('config', '--unset', 'user.email');
  writeFileSync(path.join(root, 'pom.xml'), '<project><build/></project>');
  const inner = new NodeProcessRunner();
  const runner = { run: (c: string, a: string[], o: Parameters<NodeProcessRunner['run']>[2]) => inner.run(c, a, { ...o, env: { ...o.env, GIT_CONFIG_GLOBAL: empty, GIT_CONFIG_NOSYSTEM: '1' } }) };
  const isolated = new GitOps(new Exec(runner, root), root);
  await assert.rejects(isolated.commit('all', 'step'), /user\.name and user\.email are not set/);
});
