import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { main, helpText } from '../src/main.js';
import { captureIo, composeWith, effectivePomFor, FakeRunner, project, ScriptedPrompter } from './harness.js';

/** A directory that passes the Maven and JDK checks (bin/mvn, bin/java and a JDK `release` file). */
function tools(): { maven: string; jdk: string } {
  const base = mkdtempSync(path.join(tmpdir(), 'sbu-tools-'));
  const maven = path.join(base, 'maven');
  const jdk = path.join(base, 'jdk21');
  for (const [dir, exe] of [[maven, 'mvn'], [jdk, 'java']] as const) {
    mkdirSync(path.join(dir, 'bin'), { recursive: true });
    writeFileSync(path.join(dir, 'bin', exe), '#!/bin/sh\n');
    chmodSync(path.join(dir, 'bin', exe), 0o755);
  }
  writeFileSync(path.join(jdk, 'release'), 'JAVA_VERSION="21.0.8"\n');
  return { maven, jdk };
}

/** A project without any policy (the wizard creates the embedded one). */
function bare(boot: string): string {
  const root = project({ boot });
  rmSync(path.join(root, 'policy.yaml'));
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qam', 'no policy'], { cwd: root, stdio: 'ignore' });
  return root;
}

test('help lists the deterministic wizard and init with Maven/JDK paths', () => {
  assert.match(helpText(), /\n {2}wizard\s/);
  assert.match(helpText('init'), /sbu init --maven <dir> --java <dir>/);
  assert.doesNotMatch(helpText(), /Confluence token|SBU_CONFLUENCE_TOKEN|ARTIFACTORY/);
});

test('first run asks only the Maven path, the JDK path, the base branch, the target, the work item and the branch name; the policy is embedded and git-ignored', async () => {
  const root = bare('3.3.2');
  const current = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
  execFileSync('git', ['branch', 'release/1.0'], { cwd: root });
  const t = tools();
  const runner = new FakeRunner();
  runner.effectivePom = effectivePomFor('3.3.2');
  const p = new ScriptedPrompter([{ text: t.maven }, { text: t.jdk }, { select: /^release\/1\.0$/ }, { select: /^3\.5\.16$/ }, { text: 'compass-1234' }, { text: undefined }]);
  const cap = captureIo(root, { PATH: '' });
  await main(['wizard', '--repo', root], cap.io, { prompter: p, compose: composeWith(runner) });
  assert.equal(p.remaining, 0, cap.text());
  assert.deepEqual(p.asked.map((a) => a.kind), ['text', 'text', 'select', 'select', 'text', 'text'], 'no other question is asked');
  // The upgrade branch starts from a branch the developer picks; the checked-out one is offered first.
  assert.deepEqual(p.asked[2]!.choices, [current, 'release/1.0']);
  // Only standard versions above 3.3.2 are offered.
  assert.deepEqual(p.asked[3]!.choices, ['3.4.5', '3.5.8', '3.5.16', '4.1.1']);
  const policy = readFileSync(path.join(root, '.spring-upgrade/policy/policy.yaml'), 'utf8');
  assert.match(policy, new RegExp(`home: "${t.maven.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')}"`));
  assert.match(policy, /standardVersions: \["2\.7\.11", "3\.1\.5", "3\.2\.5", "3\.3\.2", "3\.4\.5", "3\.5\.8", "3\.5\.16", "4\.1\.1"\]/);
  assert.match(readFileSync(path.join(root, '.spring-upgrade/.gitignore'), 'utf8'), /^policy\/$/m);
  assert.equal(execFileSync('git', ['check-ignore', '.spring-upgrade/policy/policy.yaml'], { cwd: root, encoding: 'utf8' }).trim(), '.spring-upgrade/policy/policy.yaml');
  const ui = JSON.parse(readFileSync(path.join(root, '.spring-upgrade/user-inputs.json'), 'utf8'));
  assert.equal(ui.targetBoot, '3.5.16');
  assert.equal(ui.baseBranch, 'release/1.0');
  assert.equal(ui.workItem, 'COMPASS-1234');
  assert.equal(ui.workBranch, 'upgrade/spring-boot-3.5.16-COMPASS-1234');
  assert.deepEqual(ui.localStart, { possible: false });
  // The engine ran with the policy's Maven, never a Confluence/Artifactory call.
  assert.ok(runner.calls.some((c) => c.command === 'mvn'), cap.text());
  assert.doesNotMatch(cap.text(), /confluence|artifactory/i);
});

test('later runs do not ask for paths again; a project on the highest version has no target to choose', async () => {
  const root = bare('4.1.1');
  const t = tools();
  const cap = captureIo(root, { PATH: '' });
  assert.equal(await main(['init', '--repo', root, '--maven', t.maven, '--java', t.jdk], cap.io), 0, cap.text());
  const p = new ScriptedPrompter([{ select: 0 }]);
  const cap2 = captureIo(root, { PATH: '' });
  assert.equal(await main(['wizard', '--repo', root], cap2.io, { prompter: p, compose: composeWith(new FakeRunner()) }), 0, cap2.text());
  assert.deepEqual(p.asked.map((a) => a.kind), ['select'], 'only the base branch; no path question again');
  assert.match(cap2.text(), /nothing to upgrade/);
});

test('targets never go below the current version: 3.5.8 offers 3.5.16 and 4.1.1 only, 3.5.8 itself is refused', async () => {
  const root = bare('3.5.8');
  const t = tools();
  assert.equal(await main(['init', '--repo', root, '--maven', t.maven, '--java', t.jdk], captureIo(root).io), 0);
  const c = composeWith(new FakeRunner());
  const cap = captureIo(root);
  assert.equal(await main(['targets', '--repo', root], cap.io, { compose: c }), 0);
  assert.match(cap.text(), /3\.5\.16\s+3\.5\s/);
  assert.match(cap.text(), /4\.1\.1\s+4\.1\s/);
  assert.doesNotMatch(cap.text(), /^3\.5\.8\s/m);
  const bad = captureIo(root);
  assert.equal(await main(['target', '3.4.5', '--repo', root], bad.io, { compose: c }), 1);
  assert.equal(await main(['target', '3.5.16', '--repo', root], captureIo(root).io, { compose: c }), 0);
});

test('init refuses a JDK older than 17 and a directory without Maven', async () => {
  const root = bare('3.3.2');
  const t = tools();
  writeFileSync(path.join(t.jdk, 'release'), 'JAVA_VERSION="11.0.2"\n');
  const cap = captureIo(root);
  assert.equal(await main(['init', '--repo', root, '--maven', t.jdk, '--java', t.jdk], cap.io), 1);
  assert.match(cap.text(), /no Maven executable/);
  assert.match(cap.text(), /JDK 11; JDK 17 or newer is required/);
  assert.equal(existsSync(path.join(root, '.spring-upgrade/policy/policy.yaml')), false);
});

test('a company parent whose version follows Boot (3.3.2-SNAPSHOT brings 3.3.2) is upgraded through the parent', async () => {
  const root = bare('3.3.2');
  const pom = readFileSync(path.join(root, 'pom.xml'), 'utf8')
    .replace(/<parent>[\s\S]*?<\/parent>/, '<parent><groupId>com.example.sdlc.pom</groupId><artifactId>root-pom-spring-boot</artifactId><version>3.3.2-SNAPSHOT</version></parent>');
  writeFileSync(path.join(root, 'pom.xml'), pom);
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qam', 'company parent'], { cwd: root, stdio: 'ignore' });
  const t = tools();
  assert.equal(await main(['init', '--repo', root, '--maven', t.maven, '--java', t.jdk], captureIo(root).io), 0);
  const runner = new FakeRunner();
  runner.effectivePom = effectivePomFor('3.3.2');
  const p = new ScriptedPrompter([{ select: 0 }, { select: /^3\.5\.8$/ }, { text: 'COMPASS-77' }, { text: 'feature/COMPASS-77-boot-3.5.8' }]);
  const cap = captureIo(root, { PATH: '' });
  await main(['wizard', '--repo', root], cap.io, { prompter: p, compose: composeWith(runner) });
  assert.deepEqual(p.asked[1]!.choices, ['3.4.5', '3.5.8', '3.5.16', '4.1.1'], cap.text());
  assert.match(cap.text(), /comes from the company parent com\.example\.sdlc\.pom:root-pom-spring-boot:3\.3\.2-SNAPSHOT/);
  assert.ok(existsSync(path.join(root, '.spring-upgrade/inputs.json')), cap.text());
  const inputs = JSON.parse(readFileSync(path.join(root, '.spring-upgrade/inputs.json'), 'utf8'));
  assert.equal(inputs.boot.source, 'enterprise-parent');
  assert.deepEqual(inputs.enterprise.pins, { '3.3': '3.3.2-SNAPSHOT', '3.4': '3.4.5-SNAPSHOT', '3.5': '3.5.8-SNAPSHOT' });
  assert.deepEqual(inputs.enterprise.derived.groups, ['com.example']);
  assert.equal(inputs.enterprise.derived.allowSnapshots, true);
  assert.deepEqual(inputs.conflicts, [], cap.text());
});

test('a company parent whose version does not follow Boot is refused before any branch or change', async () => {
  const root = bare('3.3.2');
  const pom = readFileSync(path.join(root, 'pom.xml'), 'utf8')
    .replace(/<parent>[\s\S]*?<\/parent>/, '<parent><groupId>com.example</groupId><artifactId>company-parent</artifactId><version>7.0.0</version></parent>');
  writeFileSync(path.join(root, 'pom.xml'), pom);
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qam', 'company parent'], { cwd: root, stdio: 'ignore' });
  const t = tools();
  assert.equal(await main(['init', '--repo', root, '--maven', t.maven, '--java', t.jdk], captureIo(root).io), 0);
  const runner = new FakeRunner();
  runner.effectivePom = effectivePomFor('3.3.2');
  const cap = captureIo(root, { PATH: '' });
  const code = await main(['wizard', '--repo', root], cap.io, { prompter: new ScriptedPrompter([{ select: 0 }]), compose: composeWith(runner) });
  assert.notEqual(code, 0);
  assert.match(cap.text(), /company parent com\.example:company-parent:7\.0\.0 brings Spring Boot 3\.3\.2, but its version does not follow the Boot version/);
  assert.equal(execFileSync('git', ['branch', '--list', 'upgrade/*'], { cwd: root, encoding: 'utf8' }).trim(), '');
});

test('work item and branch name answers are checked: TEAM-1234 only, valid and new branch names only', async () => {
  const { workItemProblem, workBranchProblem, defaultWorkBranch } = await import('@spring-upgrade/core/node');
  assert.equal(workItemProblem('COMPASS-1234'), undefined);
  assert.equal(workItemProblem('compass-1234'), undefined);
  assert.match(workItemProblem('COMPASS1234')!, /TEAM-1234/);
  assert.match(workItemProblem('1234')!, /TEAM-1234/);
  assert.equal(defaultWorkBranch('3.5.8', 'COMPASS-1234'), 'upgrade/spring-boot-3.5.8-COMPASS-1234');
  assert.equal(workBranchProblem('feature/COMPASS-1234', ['main']), undefined);
  assert.match(workBranchProblem('main', ['main'])!, /already exists/);
  assert.ok(workBranchProblem('bad name', []));
  assert.ok(workBranchProblem('a..b', []));
});
