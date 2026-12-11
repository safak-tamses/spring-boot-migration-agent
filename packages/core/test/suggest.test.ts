import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { applyPolicySuggestions, suggestNewTargets, cloudVersionInPom, documentedCloudVersions, documentedVersions, parsePolicy, suggestPolicyValues, VersionCatalog, NodeFileSystem } from '../src/index.js';

const POLICY = `version: 1
chain: { stops: ["3.4", "3.5", "4.0"], allowedTargets: ["3.5", "4.0"] }
boot: { pins: { "3.4": "3.4.5", "3.5": "<approved 3.5.x>", "4.0": "<approved 4.0.x>" } }
java: { required: { "3.0": 17 }, jdkHomes: { "17": "/jdk17" } }
tools:
  rewrite:
    plugin: "6.46.1"
    recipes:
      "3.4->3.5": { recipe: "<recipe>", artifacts: ["<org.openrewrite.recipe:rewrite-spring:version>"] }
`;

async function catalog(meta: Record<string, string[]>) {
  const fs = new NodeFileSystem(mkdtempSync(path.join(tmpdir(), 'sbu-sug-')));
  const http = async (url: string) => {
    const k = Object.keys(meta).find((x) => url.includes(`/${x.replace(/[.:]/g, '/')}/maven-metadata.xml`));
    return k ? { status: 200, text: `<metadata><versioning><versions>${meta[k]!.map((v) => `<version>${v}</version>`).join('')}</versions></versioning></metadata>` } : { status: 404, text: '' };
  };
  return VersionCatalog.open(fs, http, { baseUrl: 'https://art.example', repository: 'tech-java', credentialSource: 'env', credentials: { token: 't' } });
}

test('documented versions come from Confluence page titles', () => {
  const d = documentedVersions(['PAS/PKS/AKS/OCP Ortam Upgrade (v3.5.16)', 'Spring Boot 3.1.5 Upgrade', 'Spring Boot 3.5.8 notes', 'No version here', 'Java 17 guide']);
  assert.deepEqual(d.map((x) => x.version), ['3.5.16', '3.1.5', '3.5.8']);
});

test('pins prefer the approved documentation; a missing recipe entry is proposed whole (recipe + artifacts) and stays valid', async () => {
  const policy = parsePolicy(POLICY, 'p.yaml');
  const cat = await catalog({ 'org.openrewrite.recipe:rewrite-spring': ['6.37.1'] });
  const documented = documentedVersions(['Ortam Upgrade (v3.5.16)', 'Spring Boot 3.5.8 Upgrade', 'Spring Boot 4.0.1 Upgrade']);
  const missing = ['boot.pins.3.5', 'boot.pins.4.0', 'tools.rewrite.recipes.3.4->3.5.recipe', 'tools.rewrite.recipes.3.5->4.0.recipe'];
  const r = await suggestPolicyValues(policy.policy, '3.4.5', '4.0', missing, { catalog: cat, documented });
  const by = Object.fromEntries(r.suggestions.map((s) => [s.path, s]));
  assert.equal(by['boot.pins.3.5']!.value, '3.5.16');
  assert.match(by['boot.pins.3.5']!.source, /Confluence page "Ortam Upgrade \(v3\.5\.16\)"/);
  assert.match(by['boot.pins.3.5']!.note!, /NOT found in Artifactory/);
  assert.equal(by['boot.pins.4.0']!.value, '4.0.1');
  assert.deepEqual(by['tools.rewrite.recipes.3.5->4.0']!.value, { recipe: 'org.openrewrite.java.spring.boot4.UpgradeSpringBoot_4_0', artifacts: ['org.openrewrite.recipe:rewrite-spring:6.37.1'] });
  const text = applyPolicySuggestions(POLICY, r.suggestions, 'approved by t');
  const after = parsePolicy(text, 'p.yaml');
  assert.equal(after.policy.tools.rewrite.recipes['3.5->4.0']!.recipe, 'org.openrewrite.java.spring.boot4.UpgradeSpringBoot_4_0');
  assert.equal(after.policy.boot.pins['4.0'], '4.0.1');
});

test('Artifactory without the artifact explains the repository gap', async () => {
  const policy = parsePolicy(POLICY, 'p.yaml');
  const r = await suggestPolicyValues(policy.policy, '3.4.5', '3.5', ['boot.pins.3.5'], { catalog: await catalog({}) });
  assert.match(r.unresolved[0]!.reason, /tech-java has no maven-metadata\.xml for org\.springframework\.boot:spring-boot-dependencies/);
});

test('Spring Cloud: Confluence page of the Boot minor first, Artifactory second, otherwise unresolved (the wizard asks)', async () => {
  const policy = parsePolicy(POLICY.replace('"3.4->3.5": { recipe: "<recipe>", artifacts: ["<org.openrewrite.recipe:rewrite-spring:version>"] }', '"3.4->3.5": { recipe: "R", artifacts: ["a:b:1"] }') , 'p.yaml');
  const pages = [
    { title: 'PAS/PKS/AKS/OCP Ortam Upgrade (v3.5.16)', text: 'Adımlar\n- <spring-cloud.version>2025.0.0</spring-cloud.version>\n- Spring Cloud sürümü: 2025.0.1 olmalı\n- Spring Cloud 2024.0.1 eski' },
    { title: 'Spring Cloud 2025.0 notes', text: 'spring-cloud-dependencies 2025.0.9' },
    { title: 'Spring Boot 4.0.1 Upgrade', text: 'no cloud info' },
  ];
  const documentedCloud = documentedCloudVersions(pages);
  assert.deepEqual(documentedCloud.map((d) => `${d.bootMinor}=${d.version}`), ['3.5=2025.0.0', '3.5=2025.0.1', '3.5=2024.0.1']);
  const cat = await catalog({ 'org.springframework.cloud:spring-cloud-dependencies': ['2025.1.0', '2025.1.1', '2025.1.2-RC1'] });
  const r = await suggestPolicyValues(policy.policy, '3.4.5', '4.0', ['cloud.trains.3.5.version', 'cloud.trains.4.0.version'], { catalog: cat, documentedCloud });
  const by = Object.fromEntries(r.suggestions.map((s) => [s.path, s]));
  assert.deepEqual(by['cloud.trains.3.5']!.value, { train: '2025.0', version: '2025.0.1' });
  assert.match(by['cloud.trains.3.5']!.source, /Confluence page "PAS\/PKS\/AKS\/OCP Ortam Upgrade \(v3\.5\.16\)"/);
  assert.deepEqual(by['cloud.trains.4.0']!.value, { train: '2025.1', version: '2025.1.1' });
  assert.match(by['cloud.trains.4.0']!.source, /Artifactory/);
  const none = await suggestPolicyValues(policy.policy, '3.4.5', '3.5', ['cloud.trains.3.5.version'], { catalog: await catalog({}) });
  assert.equal(none.suggestions.length, 0);
  assert.match(none.unresolved[0]!.reason, /no Confluence page of Boot 3\.5 names a 2025\.0\.x version/);
});

test('Spring Cloud from the enterprise parent POM of the target minor (SNAPSHOT resolved via version metadata)', async () => {
  const policy = parsePolicy(POLICY, 'p.yaml');
  const fs = new NodeFileSystem(mkdtempSync(path.join(tmpdir(), 'sbu-sug-')));
  const base = 'https://art.example/tech-java/com/corp/pom/root-pom-spring-boot';
  const files: Record<string, string> = {
    [`${base}/maven-metadata.xml`]: '<metadata><versioning><versions><version>3.4.5-SNAPSHOT</version><version>3.5.16-SNAPSHOT</version></versions></versioning></metadata>',
    [`${base}/3.5.16-SNAPSHOT/maven-metadata.xml`]: '<metadata><versioning><snapshot><timestamp>20261201.101010</timestamp><buildNumber>7</buildNumber></snapshot></versioning></metadata>',
    [`${base}/3.5.16-SNAPSHOT/root-pom-spring-boot-3.5.16-20261201.101010-7.pom`]: '<project><properties><spring-cloud.version>2025.0.1</spring-cloud.version></properties></project>',
  };
  const http = async (url: string) => files[url] ? { status: 200, text: files[url]! } : { status: 404, text: '' };
  const cat = await VersionCatalog.open(fs, http, { baseUrl: 'https://art.example', repository: 'tech-java', credentialSource: 'env', credentials: { token: 't' } });
  const r = await suggestPolicyValues(policy.policy, '3.4.5', '3.5', ['cloud.trains.3.5.version'], { catalog: cat, enterpriseParent: 'com.corp.pom:root-pom-spring-boot', allowSnapshots: true });
  assert.deepEqual(r.suggestions[0]!.value, { train: '2025.0', version: '2025.0.1' });
  assert.match(r.suggestions[0]!.source, /enterprise parent POM com\.corp\.pom:root-pom-spring-boot:3\.5\.16-SNAPSHOT/);
  assert.equal(cloudVersionInPom('<dependency><groupId>org.springframework.cloud</groupId><artifactId>spring-cloud-dependencies</artifactId><version>2024.0.1</version></dependency>'), '2024.0.1');
  assert.equal(cloudVersionInPom('<spring-cloud.version>${x}</spring-cloud.version>'), undefined);
});

test('targets named by Confluence but missing from the policy are offered, with or without undocumented stops', () => {
  const policy = parsePolicy(POLICY, 'p.yaml');
  const documented = documentedVersions(['PAS/PKS/AKS/OCP Ortam Upgrade (v3.5.16)', 'Spring Boot 3.5.8 Upgrade', 'Spring Boot 4.1.1 Upgrade', 'PAS/PKS/AKS/OCP Ortam Upgrade (v4.1.1)', 'Spring Boot 3.1.5 Upgrade']);
  const offers = suggestNewTargets(policy.policy, '3.4.5', documented);
  assert.deepEqual(offers.map((o) => `${o.minor}=${o.pin}`), ['4.1=4.1.1'], '3.5 is already a target; older minors are ignored');
  const o = offers[0]!;
  assert.deepEqual(o.undocumentedStops, ['4.0']);
  const direct = parsePolicy(applyPolicySuggestions(POLICY, o.skipUndocumented, 'approved by t'), 'p.yaml').policy;
  assert.deepEqual(direct.chain.stops, ['3.4', '3.5', '4.1']);
  assert.deepEqual(direct.chain.allowedTargets, ['3.5', '4.1']);
  assert.equal(direct.boot.pins['4.1'], '4.1.1');
  const kept = parsePolicy(applyPolicySuggestions(POLICY, o.keep, 'approved by t'), 'p.yaml').policy;
  assert.deepEqual(kept.chain.stops, ['3.4', '3.5', '4.0', '4.1']);
  assert.deepEqual(kept.chain.allowedTargets, ['3.5', '4.0', '4.1']);
});

test('Boot 4.1 recipe: composite of UpgradeSpringBoot_4_0 and SpringBootProperties_4_1; alternatives come from discover output', async () => {
  const { recipeNameFor, recipeAlternative, splitRecipes } = await import('../src/policy/suggest.js');
  assert.equal(recipeNameFor('4.1'), 'org.openrewrite.java.spring.boot4.UpgradeSpringBoot_4_0,org.openrewrite.java.spring.boot4.SpringBootProperties_4_1');
  assert.equal(recipeNameFor('3.5'), 'org.openrewrite.java.spring.boot3.UpgradeSpringBoot_3_5');
  assert.deepEqual(splitRecipes('a.B, c.D'), ['a.B', 'c.D']);
  const out = '[INFO] Available Recipes:\n[INFO]     org.openrewrite.java.spring.boot4.UpgradeSpringBoot_4_0\n[INFO]     org.openrewrite.java.spring.boot4.SpringBootProperties_4_0\n[INFO]     org.openrewrite.java.spring.boot4.SpringBootProperties_4_1\n[INFO]     org.openrewrite.java.spring.boot3.UpgradeSpringBoot_3_5\n';
  assert.equal(recipeAlternative(out, '4.1'), 'org.openrewrite.java.spring.boot4.UpgradeSpringBoot_4_0,org.openrewrite.java.spring.boot4.SpringBootProperties_4_1');
  assert.equal(recipeAlternative(out, '4.0'), 'org.openrewrite.java.spring.boot4.UpgradeSpringBoot_4_0');
  assert.equal(recipeAlternative(out, '4.2'), 'org.openrewrite.java.spring.boot4.UpgradeSpringBoot_4_0,org.openrewrite.java.spring.boot4.SpringBootProperties_4_1');
  assert.equal(recipeAlternative('[INFO] nothing', '4.1'), undefined);
});
