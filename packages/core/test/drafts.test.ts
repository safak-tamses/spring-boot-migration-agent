import { test } from 'node:test';
import assert from 'node:assert/strict';
import { draftSlot, parseKnowledgeMarkdown, upsertKnowledgeBlock, type DraftContext } from '../src/index.js';

const ctx: DraftContext = {
  target: '3.5.16', pin: '3.5.16', decider: 'U0104979',
  pages: [
    { title: 'Spring Boot 3.5.16 Upgrade', text: '# Spring Boot 3.5.16 Upgrade\nÖnce dev, sonra test ve en son prod ortamına çıkılır.' },
    { title: 'Spring Boot 3.4.5 Upgrade', text: 'uat' },
  ],
  rewrite: { plugin: '6.24.0', recipe: 'org.openrewrite.java.spring.boot3.UpgradeSpringBoot_3_5', artifacts: ['org.openrewrite.recipe:rewrite-spring:6.17.0'] },
  environments: [], testFiles: ['src/test/java/a/ContactHistoryApplicationTests.java', 'src/test/java/a/FooServiceTest.java', 'src/test/java/a/KafkaIT.java', 'src/test/java/a/Helper.java'],
  repoFiles: ['README.md', 'pom.xml', 'manifest.yml', 'src/main/java/A.java'],
};

test('knowledge drafts are valid slot content built from Confluence, policy and project', () => {
  const tooling = draftSlot('TOOLING_APPROVAL', ctx)!;
  assert.deepEqual(tooling.content, { approvedBy: 'U0104979', reference: 'Confluence: Spring Boot 3.5.16 Upgrade', tools: { 'rewrite-maven-plugin': '6.24.0', recipe: 'org.openrewrite.java.spring.boot3.UpgradeSpringBoot_3_5', artifacts: ['org.openrewrite.recipe:rewrite-spring:6.17.0'] } });
  assert.deepEqual(draftSlot('SMOKE_SUITE', ctx)!.content, { tests: ['ContactHistoryApplicationTests', 'KafkaIT'] });
  const env = draftSlot('ENV_ORDER', ctx)!.content as { environments: string[] };
  assert.deepEqual(env.environments, ['dev', 'test', 'prod'], 'order from the target page only (uat is on the 3.4 page)');
  assert.deepEqual(draftSlot('ENV_ORDER', { ...ctx, environments: ['dev', 'test', 'prod'] })!.sources, ['policy deployment.environments']);
  const docs = (draftSlot('DOCS', ctx)!.content as { tasks: { id: string; text: string }[] }).tasks.map((t) => t.text).join('\n');
  assert.match(docs, /README\.md/);
  assert.match(docs, /Deploy tanımları/);
  let md = '# k\n';
  for (const slot of ['TOOLING_APPROVAL', 'SMOKE_SUITE', 'ENV_ORDER', 'DOCS']) md = upsertKnowledgeBlock(md, slot, draftSlot(slot, ctx)!.content, 'draft');
  const items = parseKnowledgeMarkdown('k.md', md);
  assert.deepEqual(items.map((i) => i.slot), ['TOOLING_APPROVAL', 'SMOKE_SUITE', 'ENV_ORDER', 'DOCS']);
  assert.deepEqual(items.flatMap((i) => i.issues), []);
});

test('smoke selection: names, LimitTest is not a smoke test, long lists widen to patterns or the whole suite', async () => {
  const { smokeSelection, smokePattern, draftSmokeSuite } = await import('../src/index.js');
  const files = ['LimitTest', 'CreditTest', 'OrderIntegrationTest', 'KafkaIT', 'HealthCheckTests'].map((n) => `src/test/java/a/${n}.java`);
  assert.deepEqual(draftSmokeSuite({ ...ctx, testFiles: files }).content, { tests: ['KafkaIT', 'OrderIntegrationTest'] });
  assert.deepEqual(draftSmokeSuite({ ...ctx, testFiles: ['src/test/java/a/LimitTest.java'] }).content, { tests: [] }, 'no smoke class: whole suite');
  assert.equal(smokePattern('PaymentIntegrationTest'), '*IntegrationTest');
  assert.equal(smokePattern('KafkaIT'), '*IT');
  assert.deepEqual(smokeSelection(['AIT']), { tests: ['AIT'], mode: 'list' });
  const many = Array.from({ length: 300 }, (_, i) => `Module${i}PaymentFlowIntegrationTest`).concat(['KafkaIT']);
  assert.deepEqual(smokeSelection(many), { tests: ['*IT', '*IntegrationTest'], mode: 'patterns' });
  assert.deepEqual(smokeSelection(Array.from({ length: 300 }, (_, i) => `Module${i}PaymentFlowSpec`)), { mode: 'all' });
  assert.deepEqual(smokeSelection([]), { mode: 'all' });
});

test('test reports older than the run are ignored', async () => {
  const { readTestReports } = await import('../src/steps/maven.js');
  const { mkdtempSync, mkdirSync, writeFileSync, utimesSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const root = mkdtempSync(join(tmpdir(), 'sbu-rep-'));
  mkdirSync(join(root, 'target', 'surefire-reports'), { recursive: true });
  const f = join(root, 'target', 'surefire-reports', 'TEST-a.ATest.xml');
  writeFileSync(f, '<testsuite name="a.ATest"><testcase classname="a.ATest" name="x"/></testsuite>');
  assert.equal(readTestReports(root, ['']).totals.total, 1);
  const old = new Date(Date.now() - 60000);
  utimesSync(f, old, old);
  assert.equal(readTestReports(root, [''], Date.now()).totals.total, 0);
});
