import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import { main, helpText } from '../src/main.js';
import { captureIo, composeWith, effectivePomFor, ENTERPRISE_POM, POM, FakeRunner, fakeHttp, policyYaml, project, ScriptedPrompter } from './harness.js';

const TOKEN = 'conf-secret-token-98765';
const NO_LOCAL = { select: /^No/ };

function filesUnder(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => path.join(e.parentPath, e.name));
}

test('wizard is registered in help and keeps existing commands', () => {
  const h = helpText();
  for (const c of ['wizard', 'init', 'targets', 'run', 'approve', 'report', 'cost']) assert.match(h, new RegExp(`\\n  ${c}\\s`));
  assert.match(helpText('wizard'), /sbu wizard \[global options\]/);
});

test('declining the final confirmation writes nothing and never starts the engine', async () => {
  const root = project();
  const runner = new FakeRunner();
  const cap = captureIo(root);
  const p = new ScriptedPrompter([{ text: root }, NO_LOCAL, { select: /3\.5/ }, { confirm: false }]);
  const code = await main(['wizard'], cap.io, { prompter: p, compose: composeWith(runner) });
  assert.equal(code, 0, cap.text());
  assert.equal(p.remaining, 0);
  assert.match(cap.text(), /Nothing was written/);
  assert.equal(existsSync(path.join(root, '.spring-upgrade')), false);
  assert.deepEqual(runner.calls, [], 'no Maven/Java process ran before confirmation');
  // detection and exact pins were shown
  assert.match(cap.text(), /3\.3\.2 \(parent\)/);
  assert.match(cap.text(), /exact pin 3\.5\.16/);
  assert.match(cap.text(), /J1 3\.3->3\.4→3\.4\.13, J2 3\.4->3\.5→3\.5\.16/);
});

test('target list is policy-only: intermediate stops are shown but disabled', async () => {
  const root = project();
  const cap = captureIo(root);
  const p = new ScriptedPrompter([{ text: root }, NO_LOCAL, { select: /3\.4/ }, { confirm: false }]);
  await main(['wizard'], cap.io, { prompter: p, compose: composeWith(new FakeRunner()) });
  const targetPrompt = p.asked.find((a) => /Target Spring Boot/.test(a.question))!;
  assert.deepEqual(targetPrompt.choices!.map((c) => c.replace(/ \[.*/, '')), ['Spring Boot 3.4 → 3.4.13', 'Spring Boot 3.5 → 3.5.16']);
  const root2 = project({ policy: (j) => policyYaml(j).replace('allowedTargets: ["3.4", "3.5"]', 'allowedTargets: ["3.5"]') });
  const p2 = new ScriptedPrompter([{ text: root2 }, NO_LOCAL, { select: /3\.4/ }]);
  const cap2 = captureIo(root2);
  const code = await main(['wizard'], cap2.io, { prompter: p2, compose: composeWith(new FakeRunner()) });
  assert.equal(code, 1);
  assert.match(cap2.text(), /choice is disabled: not an allowed target/);
});

test('a placeholder the plan needs stops the wizard; the model never fills it', async () => {
  const root = project({ policy: (j) => policyYaml(j).replace('"3.4": "3.4.13", ', '"3.4": "<approved 3.4.x>", ') });
  const cap = captureIo(root);
  const p = new ScriptedPrompter([{ text: root }, NO_LOCAL, { select: /3\.5/ }]);
  const code = await main(['wizard'], cap.io, { prompter: p, compose: composeWith(new FakeRunner()) });
  assert.equal(code, 1);
  assert.match(cap.text(), /error \[TARGET_INVALID\]: no selectable target|choice is disabled: no exact Boot pin for 3\.4/);
  assert.equal(existsSync(path.join(root, '.spring-upgrade')), false);
});

test('Gradle projects and missing policies are rejected with actionable errors', async () => {
  const g = project({ gradle: true, policy: (j) => policyYaml(j) });
  const cap = captureIo(g);
  assert.equal(await main(['wizard', '--repo', g], cap.io, { prompter: new ScriptedPrompter([]), compose: composeWith(new FakeRunner()) }), 1);
  assert.match(cap.text(), /Gradle builds are not supported/);
  const np = project({ policy: () => '' });
  const { rmSync } = await import('node:fs');
  rmSync(path.join(np, 'policy.yaml'));
  const cap2 = captureIo(np);
  assert.equal(await main(['wizard', '--repo', np], cap2.io, { prompter: new ScriptedPrompter([]), compose: composeWith(new FakeRunner()) }), 1);
  assert.match(cap2.text(), /POLICY_MISSING.*sbu init/s);
});

test('declared current version that contradicts the POM is a validation error', async () => {
  const root = project();
  const { mkdirSync, writeFileSync } = await import('node:fs');
  mkdirSync(path.join(root, '.spring-upgrade'));
  writeFileSync(path.join(root, '.spring-upgrade/user-inputs.json'), JSON.stringify({ version: 1, declaredCurrentBoot: '3.2' }));
  const cap = captureIo(root);
  const code = await main(['wizard', '--repo', root], cap.io, { prompter: new ScriptedPrompter([]), compose: composeWith(new FakeRunner()) });
  assert.equal(code, 1);
  assert.match(cap.text(), /declares current Boot 3\.2 but the POM says 3\.3\.2/);
});

const confPolicy = (j: string) => policyYaml(j, 'confluence: { baseUrl: "https://conf.example.com", cql: "space = UPG" }\n');

test('environment token takes precedence: no secret prompt, preview uses it, nothing is persisted', async () => {
  const root = project({ policy: confPolicy });
  const seen: { url: string; headers: Record<string, string> }[] = [];
  const cap = captureIo(root, { SBU_CONFLUENCE_TOKEN: TOKEN });
  const p = new ScriptedPrompter([{ text: root }, NO_LOCAL, { select: /3\.5/ }, { confirm: false }]);
  await main(['wizard'], cap.io, { prompter: p, compose: composeWith(new FakeRunner(), { http: fakeHttp(seen) }) });
  assert.ok(!p.asked.some((a) => a.kind === 'secret'));
  assert.match(cap.text(), /1 page\(s\) in scope: Upgrade guide/);
  assert.equal(seen[0]!.headers.Authorization, `Bearer ${TOKEN}`);
  assert.ok(!cap.text().includes(TOKEN));
  assert.equal(existsSync(path.join(root, '.spring-upgrade')), false, 'preview does not write the cache');
});

test('masked prompt when the token is absent; the secret never reaches output or files', async () => {
  const root = project({ policy: confPolicy });
  const seen: { url: string; headers: Record<string, string> }[] = [];
  const runner = new FakeRunner();
  const cap = captureIo(root);
  const p = new ScriptedPrompter([{ text: root }, { select: /Enter a token/ }, { secret: TOKEN }, NO_LOCAL, { select: /3\.5/ }, { confirm: true }, { select: /Stop here/ }]);
  const code = await main(['wizard'], cap.io, { prompter: p, compose: composeWith(runner, { http: fakeHttp(seen) }) });
  assert.ok([2, 3].includes(code), cap.text());
  assert.ok(p.asked.some((a) => a.kind === 'secret'));
  assert.ok(seen.some((s) => s.headers.Authorization === `Bearer ${TOKEN}`));
  assert.ok(!cap.text().includes(TOKEN), 'token not printed');
  for (const f of [...filesUnder(path.join(root, '.spring-upgrade')), path.join(root, 'policy.yaml')]) assert.ok(!readFileSync(f, 'utf8').includes(TOKEN), `token leaked into ${f}`);
});

test('non-interactive: no prompts, missing env var named, summary only without --yes', async () => {
  const root = project({ policy: confPolicy });
  await main(['inputs', '--repo', root, '--local-start', 'no'], captureIo(root).io, { compose: composeWith(new FakeRunner()) });
  await main(['target', '--repo', root, '3.5'], captureIo(root).io, { compose: composeWith(new FakeRunner()) });
  const runner = new FakeRunner();
  const cap = captureIo(root, {}, false);
  const code = await main(['wizard', '--repo', root], cap.io, { prompter: new ScriptedPrompter([]), compose: composeWith(runner, { http: fakeHttp([]) }) });
  assert.equal(code, 0, cap.text());
  assert.match(cap.text(), /token missing: set SBU_CONFLUENCE_TOKEN/);
  assert.match(cap.text(), /summary only\. Nothing was written/);
  assert.deepEqual(runner.calls, []);
});

test('accepted confirmation writes only user-inputs.json fields and runs the real engine', async () => {
  const root = project();
  const runner = new FakeRunner();
  const cap = captureIo(root);
  const p = new ScriptedPrompter([{ text: root }, { select: /^Yes/ }, { text: '' }, { text: 'http://localhost:18080/actuator/health' }, { select: /3\.5/ }, { confirm: true }, { select: /Stop here/ }]);
  const code = await main(['wizard'], cap.io, { prompter: p, compose: composeWith(runner) });
  const ui = JSON.parse(readFileSync(path.join(root, '.spring-upgrade/user-inputs.json'), 'utf8'));
  assert.equal(ui.targetBoot, '3.5');
  assert.equal(ui.baseBranch, 'main');
  assert.deepEqual(ui.localStart, { possible: true, healthUrl: 'http://localhost:18080/actuator/health' });
  assert.deepEqual(Object.keys(ui).sort(), ['baseBranch', 'decidedBy', 'localStart', 'targetBoot', 'updatedAt', 'version']);
  assert.ok(runner.mavenGoals.includes('help:effective-pom'), 'engine executed F0 steps through the core boundary');
  assert.equal(code, 2, 'blocked: inputs conflict or approval pending');
  assert.match(cap.text(), /\[9\/9\] Report and usage/);
  assert.match(cap.text(), /result\s+blocked/);
  assert.ok(existsSync(path.join(root, '.spring-upgrade/upgrade-report.md')));
});

test('approvals reviewed in the wizard are explicit human decisions recorded with the decider', async () => {
  const root = project();
  const cap = captureIo(root, { SBU_DECIDER: 'alice', SBU_ARTIFACTORY_TOKEN: 'art-token-123' });
  const runner = new FakeRunner();
  // F0.2 with fake Maven has no effective POM -> conflict (blocked without approvals); propose knowledge is offered when sources exist
  const { mkdirSync, writeFileSync } = await import('node:fs');
  mkdirSync(path.join(root, 'knowledge'));
  writeFileSync(path.join(root, 'knowledge/k.md'), '<!-- slot: PRECHECKS -->\n```json\n{"items":[{"id":"a","text":"owner told"}]}\n```\n');
  const p = new ScriptedPrompter([{ text: root }, NO_LOCAL, { select: /3\.5/ }, { confirm: true }, { select: /Open approval requests for 1 knowledge/ }, { select: /Review 1 pending/ }, { select: /^Approve$/ }, { select: /Stop here/ }]);
  await main(['wizard'], cap.io, { prompter: p, compose: composeWith(runner) });
  const approvals = JSON.parse(readFileSync(path.join(root, '.spring-upgrade/approvals.json'), 'utf8')).approvals;
  const k = approvals.find((a: { kind: string }) => a.kind === 'knowledge');
  assert.equal(k.status, 'approved');
  assert.equal(k.decidedBy, 'alice');
  assert.equal(approvals.filter((a: { status: string }) => a.status === 'approved').length, 1, 'nothing else was approved');
});

test('cancellation at a prompt exits 130 and writes nothing', async () => {
  const root = project();
  const cap = captureIo(root);
  const code = await main(['wizard'], cap.io, { prompter: new ScriptedPrompter([{ text: root }, { cancel: true }]), compose: composeWith(new FakeRunner()) });
  assert.equal(code, 130);
  assert.equal(existsSync(path.join(root, '.spring-upgrade')), false);
});

test('cancellation during the engine run returns 130', async () => {
  const root = project();
  const ac = new AbortController();
  const runner = new FakeRunner();
  const orig = runner.run.bind(runner);
  runner.run = async (c, a, o) => { if (a.includes('help:effective-pom')) ac.abort(); return orig(c, a, o); };
  const cap = captureIo(root);
  const p = new ScriptedPrompter([{ text: root }, NO_LOCAL, { select: /3\.5/ }, { confirm: true }]);
  const code = await main(['wizard'], cap.io, { prompter: p, compose: composeWith(runner), signal: ac.signal });
  assert.equal(code, 130, cap.text());
});

test('model choice: llm off shows no model; configured provider offers only allowed models and a no-model option', async () => {
  const llm = (j: string) => policyYaml(j, 'llm: { mode: suggest, provider: anthropic, allowedModels: ["claude-haiku-*", "claude-sonnet-5-5"], small: "claude-haiku-5-5", pricing: { "claude-haiku-5-5": { inputPerMTok: 1, outputPerMTok: 5 } } }\n');
  const root = project({ policy: llm });
  const cap = captureIo(root);
  const provider = { name: 'fake', complete: async () => ({ text: '{}', inputTokens: 1, outputTokens: 1 }), catalogue: async () => ['claude-haiku-5-5', 'gpt-5', 'claude-sonnet-5-5'] };
  const p = new ScriptedPrompter([{ text: root }, NO_LOCAL, { select: /3\.5/ }, { select: /Use claude-sonnet-5-5/ }, { confirm: false }]);
  await main(['wizard'], cap.io, { prompter: p, compose: composeWith(new FakeRunner(), { llmProvider: provider }) });
  const q = p.asked.find((a) => /Model for bounded slots/.test(a.question))!;
  assert.ok(!q.choices!.some((c) => c.includes('gpt-5')), 'non-allowed catalogue models are not offered');
  assert.ok(q.choices!.some((c) => /Continue without a model/.test(c)));
  assert.match(cap.text(), /model\s+fake: claude-sonnet-5-5/);
  const root2 = project({ policy: llm });
  const cap2 = captureIo(root2);
  const code = await main(['wizard', '--model-small', 'gpt-5'], cap2.io, { prompter: new ScriptedPrompter([{ text: root2 }, NO_LOCAL, { select: /3\.5/ }]), compose: composeWith(new FakeRunner(), { llmProvider: provider }) });
  assert.equal(code, 1);
  assert.match(cap2.text(), /not in policy llm\.allowedModels/);
});

test('enterprise parent: the current Boot version comes from the effective POM instead of a prompt', async () => {
  const root = project({ pom: ENTERPRISE_POM });
  const runner = new FakeRunner();
  runner.effectivePom = effectivePomFor('3.3.2');
  const cap = captureIo(root);
  const p = new ScriptedPrompter([{ text: root }, NO_LOCAL, { select: /^Skip/ }, { select: /3\.5/ }, { confirm: false }]);
  const code = await main(['wizard'], cap.io, { prompter: p, compose: composeWith(runner) });
  assert.equal(code, 0, cap.text());
  assert.equal(p.remaining, 0);
  assert.ok(!p.asked.some((a) => /Current Spring Boot version/.test(a.question)), 'no version prompt');
  assert.match(cap.text(), /Boot \(effective POM\)\s+3\.3\.2/);
  assert.match(cap.text(), /parent com\.corp\.pom:root-pom-spring-boot:3\.3\.2-SNAPSHOT\. Add it to policy enterprise\.parents/);
  assert.deepEqual(runner.mavenGoals, ['help:effective-pom'], 'only the read-only effective POM goal ran');
  assert.equal(existsSync(path.join(root, '.spring-upgrade')), false);
  assert.equal(existsSync(path.join(root, 'target')), false, 'effective POM output stays outside the project');
});

test('enterprise parent: when Maven cannot resolve the effective POM the wizard falls back to asking', async () => {
  const root = project({ pom: ENTERPRISE_POM });
  const runner = new FakeRunner();
  const cap = captureIo(root);
  const p = new ScriptedPrompter([{ text: root }, { text: '3.3.2' }, NO_LOCAL, { select: /3\.5/ }, { confirm: false }]);
  const code = await main(['wizard'], cap.io, { prompter: p, compose: composeWith(runner) });
  assert.equal(code, 0, cap.text());
  assert.equal(p.remaining, 0);
  assert.match(cap.text(), /effective POM: help:effective-pom failed/);
});

test('missing policy values are looked up in Artifactory and written only after approval, with an audit comment', async () => {
  const pom = ENTERPRISE_POM.replace('</properties>', `</properties>
    <dependencyManagement><dependencies>
      <dependency><groupId>com.corp.tools</groupId><artifactId>micro-tools</artifactId><version>3.3.2-LIV-7</version><type>pom</type><scope>import</scope></dependency>
    </dependencies></dependencyManagement>`);
  const root = project({
    pom,
    policy: (j) => policyYaml(j)
      .replace('"3.5": "3.5.16"', '"3.5": "<approved 3.5.x>"')
      .replace('plugin: "6.46.1"', 'plugin: "<rewrite-maven-plugin version>"')
      .replace('"3.4->3.5": { recipe: "R35", artifacts: ["org.openrewrite.recipe:rewrite-spring:6.37.1"] }', '"3.4->3.5": { recipe: "<recipe>", artifacts: ["<org.openrewrite.recipe:rewrite-spring:version>"] }')
      + 'artifactory: { baseUrl: "https://art.example", repository: "libs" }\n',
  });
  const meta: Record<string, string[]> = {
    'org/springframework/boot/spring-boot-dependencies': ['3.4.13', '3.5.0-RC1', '3.5.15', '3.5.16'],
    'org/openrewrite/maven/rewrite-maven-plugin': ['6.45.0', '6.46.1', '6.47.0-SNAPSHOT'],
    'org/openrewrite/recipe/rewrite-spring': ['6.36.0', '6.37.1'],
    'com/corp/pom/root-pom-spring-boot': ['3.3.2-SNAPSHOT', '3.4.13', '3.5.16', '3.5.800'],
    'com/corp/tools/micro-tools': ['3.3.2-LIV-7', '3.4.13-LIV-2', '3.5.16-LIV-1', '3.5.16-LIV-3'],
  };
  // corporate parents: numbering does not follow Boot (3.5.800-SNAPSHOT brings 3.5.8); the POM decides
  const parentPom = (boot: string, tools?: string) => `<project><parent><groupId>org.springframework.boot</groupId><artifactId>spring-boot-starter-parent</artifactId><version>${boot}</version></parent>${tools ? `<properties><micro-tools.version>${tools}</micro-tools.version></properties>` : ''}</project>`;
  const poms: Record<string, string> = {
    '3.4.13/root-pom-spring-boot-3.4.13.pom': parentPom('3.4.13'),
    '3.5.16/root-pom-spring-boot-3.5.16.pom': parentPom('3.5.16', '3.5.16-LIV-1'),
    '3.5.800/root-pom-spring-boot-3.5.800.pom': parentPom('3.5.8'),
  };
  const http = async (url: string) => {
    const pom = Object.keys(poms).find((k) => url.endsWith(`/com/corp/pom/root-pom-spring-boot/${k}`));
    if (pom) return { status: 200, text: poms[pom]! };
    const key = Object.keys(meta).find((k) => url.includes(`/libs/${k}/maven-metadata.xml`));
    return key ? { status: 200, text: `<metadata><versioning><versions>${meta[key]!.map((v) => `<version>${v}</version>`).join('')}</versions></versioning></metadata>` } : { status: 404, text: '' };
  };
  const runner = new FakeRunner();
  runner.effectivePom = effectivePomFor('3.3.2');
  const cap = captureIo(root, { SBU_DECIDER: 'alice', SBU_ARTIFACTORY_TOKEN: 'art-token-123' });
  const p = new ScriptedPrompter([
    { text: root }, NO_LOCAL,
    { select: /Approve all/ },            // enterprise parent, groups, allowSnapshots, boot pin 3.5, recipe 3.4->3.5
    { select: /3\.5/ },                   // target
    { select: /Review each/ },            // plugin, artifacts
    { select: /Approve/ }, { select: /Reject/ },
    { select: /^Skip/ },                  // ENT_LIB_PINS: not now
  ]);
  const code = await main(['wizard'], cap.io, { prompter: p, compose: composeWith(runner, { http }) });
  assert.equal(code, 1, 'the rejected artifact keeps the policy incomplete');
  assert.match(cap.text(), /policy tools\.rewrite\.recipes\.3\.4->3\.5\.artifacts is missing or a placeholder/);
  const policy = readFileSync(path.join(root, 'policy.yaml'), 'utf8');
  assert.match(policy, /"3\.5": "3\.5\.16"/);
  assert.match(policy, /plugin: "6\.46\.1"/);
  assert.match(policy, /^# boot\.pins\.3\.5 = 3\.5\.16 \(Artifactory org\.springframework\.boot:spring-boot-dependencies \(latest 3\.5\.x release\)\); approved by alice/m);
  assert.match(policy, /^# tools\.rewrite\.plugin = 6\.46\.1 .*approved by alice/m);
  assert.match(policy, /UpgradeSpringBoot_3_5/);
  assert.match(policy, /com\.corp\.pom:root-pom-spring-boot/);
  assert.match(policy, /allowSnapshots: true/);
  assert.match(policy, /<org\.openrewrite\.recipe:rewrite-spring:version>/, 'rejected value untouched');
  assert.equal(p.remaining, 0);
  // second run: approve the artifact; ENT_LIB_PINS is proposed from Artifactory and written as a knowledge source
  const p2 = new ScriptedPrompter([
    { text: root }, NO_LOCAL, { select: /3\.5/ },
    { select: /Approve all/ }, { select: /Write it/ }, { confirm: false },
  ]);
  const cap2 = captureIo(root, { SBU_DECIDER: 'alice', SBU_ARTIFACTORY_TOKEN: 'art-token-123' });
  const code2 = await main(['wizard'], cap2.io, { prompter: p2, compose: composeWith(runner, { http }) });
  assert.equal(code2, 0, cap2.text());
  assert.equal(p2.remaining, 0);
  assert.match(readFileSync(path.join(root, 'policy.yaml'), 'utf8'), /rewrite-spring:6\.37\.1/);
  const knowledge = readFileSync(path.join(root, '.spring-upgrade/knowledge/upgrade-knowledge.md'), 'utf8');
  assert.match(knowledge, /<!-- slot: ENT_LIB_PINS -->/);
  const json = JSON.parse(/```json\n([\s\S]*?)```/.exec(knowledge)![1]!);
  assert.deepEqual(json, { parent: { ga: 'com.corp.pom:root-pom-spring-boot', pins: { '3.3': '3.3.2-SNAPSHOT', '3.4': '3.4.13', '3.5': '3.5.16' } }, libraries: { 'com.corp.tools:micro-tools': { '3.3': '3.3.2-LIV-7', '3.4': '3.4.13-LIV-2', '3.5': '3.5.16-LIV-1' } } });
});

test('Spring Cloud version found nowhere: the wizard asks, validates the train and records the developer as source', async () => {
  const pom = POM('3.3.2').replace('<dependencies>', `<dependencyManagement><dependencies>
      <dependency><groupId>org.springframework.cloud</groupId><artifactId>spring-cloud-dependencies</artifactId><version>2023.0.3</version><type>pom</type><scope>import</scope></dependency>
    </dependencies></dependencyManagement>
    <dependencies>`);
  const root = project({ pom });
  const cap = captureIo(root, { SBU_DECIDER: 'bob' });
  const p = new ScriptedPrompter([
    { text: root }, NO_LOCAL,
    { text: '2024.0.2' },          // Boot 3.4 → train 2024.0
    { text: '' },                  // Boot 3.5 → left open
    { select: /Approve all/ },
    { select: /3\.4/ }, { confirm: false },
  ]);
  const code = await main(['wizard'], cap.io, { prompter: p, compose: composeWith(new FakeRunner()) });
  assert.equal(code, 0, cap.text());
  assert.equal(p.remaining, 0);
  assert.match(p.asked.find((a) => /Boot 3\.4/.test(a.question))!.question, /train 2024\.0\.x/);
  const policy = readFileSync(path.join(root, 'policy.yaml'), 'utf8');
  assert.match(policy, /"3\.4": \{ train: "2024\.0", version: "2024\.0\.2" \}|"3\.4":\s*\n\s*train: "2024\.0"\s*\n\s*version: "2024\.0\.2"/);
  assert.match(policy, /\(entered by bob\); approved by bob/);
  assert.match(cap.text(), /\? cloud\.trains\.3\.5\.version/);
});

test('upgrade in progress on the work branch: the source version comes from the locked inputs, not the changed POM', async () => {
  const root = project({ boot: '3.4.13' });
  const { mkdirSync, writeFileSync: w } = await import('node:fs');
  mkdirSync(path.join(root, '.spring-upgrade'), { recursive: true });
  w(path.join(root, '.spring-upgrade/state.json'), JSON.stringify({ version: 1, phases: {}, workBranch: 'upgrade/spring-boot-3.5', baseBranch: 'main' }));
  w(path.join(root, '.spring-upgrade/inputs.json'), JSON.stringify({ boot: { version: '3.3.2' } }));
  w(path.join(root, '.spring-upgrade/user-inputs.json'), JSON.stringify({ version: 1, declaredCurrentBoot: '3.3.2', baseBranch: 'main', targetBoot: '3.5' }));
  const cap = captureIo(root);
  const p = new ScriptedPrompter([{ text: root }, NO_LOCAL, { select: /3\.5/ }, { confirm: false }]);
  const code = await main(['wizard'], cap.io, { prompter: p, compose: composeWith(new FakeRunner()) });
  assert.equal(code, 0, cap.text());
  assert.match(cap.text(), /upgrade in progress on upgrade\/spring-boot-3\.5: source Boot 3\.3\.2/);
  assert.match(cap.text(), /Spring Boot\s+3\.3\.2 → 3\.5/);
});
