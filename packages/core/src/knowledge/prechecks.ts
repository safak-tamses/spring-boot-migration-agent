import { minorOf } from '../util/version.js';

/**
 * PRECHECKS draft: extracted from the approved Confluence pages of the target Boot version when they
 * contain prerequisite sections or known-issue pages, otherwise generated from the project facts.
 * A draft is a knowledge *source*: it still goes through propose → human approval → lock.
 */
export interface PrecheckItem { id: string; text: string; source: string }
export interface PrecheckDraft { items: PrecheckItem[]; origin: 'confluence' | 'generated' | 'confluence+generated'; sources: string[] }

export interface PrecheckFacts {
  target: string;
  current?: string;
  baseBranch?: string;
  technologies?: string[];
  enterpriseParent?: string;
  enterpriseLibraries?: string[];
  cloud?: { current?: string; target?: string };
  localStart?: boolean;
  findings?: { rule: string; count: number }[];
}

/** Section headings that introduce prerequisites / checks (Turkish and English). */
const PRE_HEADING = /(ön\s*-?\s*koşul|önkoşul|ön\s*kontrol|ön\s*hazırlık|hazırlık|gereksinim|kontrol\s*listesi|yapılması\s+gereken|dikkat\s+edilmesi|başlamadan|öncesinde|pre-?\s*check|pre-?\s*requisite|prerequisite|before\s+(you\s+)?(start|upgrade)|checklist|requirements?)/i;
const KNOWN_ISSUES_TITLE = /(karşılaşılan\s+sorun|bilinen\s+sorun|known\s+issue|troubleshoot)/i;
const MAX_ITEMS = 25;

const versionsIn = (title: string): string[] => [...title.matchAll(/(?<![\d.])v?([1-9]\.\d+\.\d+)(?![\d.])/g)].map((m) => m[1]!);

const clean = (s: string): string => s.replace(/\*\*|__|`/g, '').replace(/\[([^\]]+)\]\([^)]*\)/g, '$1').replace(/\s+/g, ' ').trim();

function headingOf(line: string): { level: number; text: string } | undefined {
  const m = /^(#{1,6})\s+(.*)$/.exec(line.trim());
  return m ? { level: m[1]!.length, text: clean(m[2]!) } : undefined;
}

/** Pages written for the target version: exact pin first, then any page of the same minor. */
export function pagesForTarget<T extends { title: string }>(pages: T[], target: string, pin?: string): T[] {
  const minor = minorOf(target);
  const exact = pin ? pages.filter((p) => versionsIn(p.title).includes(pin)) : [];
  return exact.length ? exact : pages.filter((p) => versionsIn(p.title).some((v) => minorOf(v) === minor));
}

/** Bullet/numbered items under prerequisite headings; for known-issue pages, one check per issue heading. */
export function extractPrechecks(pages: { title: string; text: string }[]): PrecheckItem[] {
  const out: PrecheckItem[] = [];
  for (const p of pages) {
    const source = `Confluence page "${p.title}"`;
    const lines = p.text.split(/\r?\n/);
    if (KNOWN_ISSUES_TITLE.test(p.title)) {
      for (const l of lines.slice(1)) {
        const h = headingOf(l);
        if (h && h.text && !KNOWN_ISSUES_TITLE.test(h.text)) out.push({ id: '', text: `Bilinen sorun kontrol edildi ve gerekiyorsa uygulandı: ${h.text}`, source });
      }
      continue;
    }
    let inSection: number | undefined;
    for (const l of lines) {
      const h = headingOf(l);
      if (h) { inSection = PRE_HEADING.test(h.text) ? h.level : inSection !== undefined && h.level > inSection ? inSection : undefined; continue; }
      if (inSection === undefined) continue;
      const item = /^\s*(?:[-*•]|\d+[.)])\s+(.*)$/.exec(l);
      const text = item && clean(item[1]!);
      if (text && text.length >= 6) out.push({ id: '', text: text.slice(0, 300), source });
    }
  }
  const seen = new Set<string>();
  return out.filter((i) => { const k = i.text.toLowerCase(); if (seen.has(k)) return false; seen.add(k); return true; });
}

const TECH_CHECKS: Record<string, string> = {
  feign: 'OpenFeign istemcileri, hata çözücüler ve timeout ayarları hedef Spring Cloud sürümüyle uyumlu',
  kafka: 'spring-kafka sürüm değişikliği gözden geçirildi; consumer/producer ayarları ve serializer’lar kontrol edildi',
  'spring-cloud': 'Spring Cloud bileşenleri (config client, service registry, loadbalancer) hedef train ile uyumlu',
  web: 'Web katmanı (MVC, filtreler, hata yanıtları, actuator uçları) için değişiklik notları okundu',
  security: 'Spring Security yapılandırması hedef sürümün değişiklik notlarına göre kontrol edildi',
  jpa: 'JPA/Hibernate sürüm değişikliği ve veritabanı şeması etkileri kontrol edildi',
  batch: 'Spring Batch şema ve job yapılandırması hedef sürüm notlarına göre kontrol edildi',
  redis: 'Redis istemci ve serileştirme ayarları kontrol edildi',
  tracing: 'Tracing/observability ayarları (Micrometer tracing) hedef sürüme göre kontrol edildi',
};

/** Deterministic checks from the project facts (used when Confluence has none, and to cover the project's stack). */
export function generatePrechecks(f: PrecheckFacts): PrecheckItem[] {
  const src = 'generated from project inspection';
  const items: PrecheckItem[] = [];
  const add = (text: string) => items.push({ id: '', text, source: src });
  add(`Base branch${f.baseBranch ? ` (${f.baseBranch})` : ''} güncel; açık merge çatışması veya bekleyen kritik PR yok`);
  add(`Mevcut sürüm${f.current ? ` (${f.current})` : ''} test ortamında sorunsuz çalışıyor; bilinen açık hata yok`);
  add(`Spring Boot ${f.target} sürüm notları ve geçiş kılavuzu okundu`);
  if (f.enterpriseParent) add(`Kurum parent’ı ${f.enterpriseParent} için ${minorOf(f.target)} sürümü Artifactory’de yayınlanmış`);
  for (const lib of f.enterpriseLibraries ?? []) add(`Kurum kütüphanesi ${lib} için ${minorOf(f.target)} uyumlu sürüm yayınlanmış`);
  if (f.cloud?.current || f.cloud?.target) add(`Spring Cloud ${f.cloud.current ?? '?'} → ${f.cloud.target ?? '?'} geçişi ve bileşen uyumu kontrol edildi`);
  for (const t of f.technologies ?? []) if (TECH_CHECKS[t]) add(TECH_CHECKS[t]!);
  for (const fd of f.findings ?? []) if (fd.count) add(`Envanter bulgusu ‘${fd.rule}’ (${fd.count} yer) gözden geçirildi`);
  add(f.localStart ? 'Uygulama lokal ortamda ayağa kalkıyor ve health endpoint’i UP dönüyor' : 'Lokal açılış yapılamadığı için test ortamında açılış ve smoke kontrolü planlandı');
  add('Deploy ortamı ve ortam değişkenleri hedef sürüm için hazır; geri dönüş (rollback) planı belli');
  return items;
}

/** Confluence first; generated checks fill in when Confluence yields nothing (or too little to cover the stack). */
export function draftPrechecks(pages: { title: string; text: string }[], facts: PrecheckFacts, pin?: string): PrecheckDraft {
  const relevant = pagesForTarget(pages, facts.target, pin);
  const extracted = extractPrechecks(relevant);
  const generated = generatePrechecks(facts);
  let items: PrecheckItem[];
  let origin: PrecheckDraft['origin'];
  if (!extracted.length) { items = generated; origin = 'generated'; }
  else if (extracted.length < 3) { items = [...extracted, ...generated]; origin = 'confluence+generated'; }
  else { items = extracted; origin = 'confluence'; }
  items = items.slice(0, MAX_ITEMS).map((i, n) => ({ ...i, id: `PC-${String(n + 1).padStart(2, '0')}` }));
  return { items, origin, sources: [...new Set(items.map((i) => i.source))] };
}
