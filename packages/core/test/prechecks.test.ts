import { test } from 'node:test';
import assert from 'node:assert/strict';
import { draftPrechecks, extractPrechecks, pagesForTarget, parseKnowledgeMarkdown, upsertKnowledgeBlock } from '../src/index.js';

const ENV_PAGE = { title: 'PAS/PKS/AKS/OCP Ortam Upgrade (v3.5.16)', text: `# PAS/PKS/AKS/OCP Ortam Upgrade (v3.5.16)

## Genel Bilgi
- Bu sayfa 3.5.16 geçişini anlatır

## Ön Koşullar
- **root-pom-spring-boot** 3.5.16 sürümüne geçilmeli
- ykb-micro-tools 3.5.16-LIV sürümü kullanılmalı
1. Java 17 kurulu olmalı

### Detay
- Config server profilleri kontrol edilmeli

## Adımlar
- pom.xml güncellenir
` };
const ISSUES = { title: 'Karşılaşılan Sorunlar ve Çözümler (v3.5.16)', text: `# Karşılaşılan Sorunlar ve Çözümler (v3.5.16)

## Feign client 404 hatası
çözüm...

## Kafka deserializer uyarısı
çözüm...
` };
const OLD = { title: 'Spring Boot 3.4.5 Upgrade', text: '# x\n## Ön Koşullar\n- eski madde burada\n' };

test('PRECHECKS are extracted from prerequisite sections and known-issue pages of the target version only', () => {
  const rel = pagesForTarget([ENV_PAGE, ISSUES, OLD, { title: 'PAS/PKS/AKS/OCP Ortam Upgrade (v3.5.8)', text: '' }], '3.5.16', '3.5.16');
  assert.deepEqual(rel.map((p) => p.title), [ENV_PAGE.title, ISSUES.title]);
  const items = extractPrechecks(rel);
  assert.deepEqual(items.map((i) => i.text), [
    'root-pom-spring-boot 3.5.16 sürümüne geçilmeli',
    'ykb-micro-tools 3.5.16-LIV sürümü kullanılmalı',
    'Java 17 kurulu olmalı',
    'Config server profilleri kontrol edilmeli',
    'Bilinen sorun kontrol edildi ve gerekiyorsa uygulandı: Feign client 404 hatası',
    'Bilinen sorun kontrol edildi ve gerekiyorsa uygulandı: Kafka deserializer uyarısı',
  ]);
  const d = draftPrechecks([ENV_PAGE, ISSUES, OLD], { target: '3.5.16' }, '3.5.16');
  assert.equal(d.origin, 'confluence');
  assert.equal(d.items[0]!.id, 'PC-01');
  assert.match(d.items[0]!.source, /Ortam Upgrade \(v3\.5\.16\)/);
});

test('without usable Confluence content the PRECHECKS are generated from the project facts', () => {
  const d = draftPrechecks([OLD], { target: '3.5.16', current: '3.4.5', baseBranch: 'feature/x', technologies: ['feign', 'kafka', 'spring-cloud', 'web'], enterpriseParent: 'com.corp:root', enterpriseLibraries: ['com.corp:tools'], cloud: { current: '2024.0.1', target: '2025.0.0' }, localStart: false, findings: [{ rule: 'javax-ee', count: 2 }] }, '3.5.16');
  assert.equal(d.origin, 'generated');
  const text = d.items.map((i) => i.text).join('\n');
  for (const re of [/feature\/x/, /3\.4\.5/, /com\.corp:root/, /com\.corp:tools/, /2024\.0\.1 → 2025\.0\.0/, /OpenFeign/, /spring-kafka/, /javax-ee/, /Lokal açılış yapılamadığı/]) assert.match(text, re);
  // the block written for the knowledge file parses and validates as PRECHECKS
  const md = upsertKnowledgeBlock('# Upgrade knowledge\n', 'PRECHECKS', { items: d.items }, 'generated');
  const parsed = parseKnowledgeMarkdown('k.md', md);
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0]!.slot, 'PRECHECKS');
  assert.deepEqual(parsed[0]!.issues, []);
  // replacing keeps one block
  assert.equal(parseKnowledgeMarkdown('k.md', upsertKnowledgeBlock(md, 'PRECHECKS', { items: d.items.slice(0, 1) }, 'again')).length, 1);
});
