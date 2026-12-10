import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { applyPolicySuggestions, documentedVersions, parsePolicy, suggestPolicyValues, VersionCatalog, NodeFileSystem } from '../src/index.js';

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
  assert.match(by['boot.pins.3.5']!.note!, /availability unknown/);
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
