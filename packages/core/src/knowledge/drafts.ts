import { minorOf } from '../util/version.js';
import { pagesForTarget } from './prechecks.js';

/**
 * Drafts for the remaining knowledge slots (TOOLING_APPROVAL, SMOKE_SUITE, ENV_ORDER, DOCS), built from the
 * synced Confluence pages of the target version, the policy and the project. Like PRECHECKS they are knowledge
 * sources only: written to the knowledge file, then proposed → approved by a human → locked.
 */
export interface DraftContext {
  target: string;
  pin?: string;
  decider: string;
  pages: { title: string; text: string }[];
  rewrite?: { plugin?: string; recipe?: string; artifacts?: string[] };
  environments?: string[];
  ceiling?: string;
  testFiles: string[];
  repoFiles: string[];
}

export interface SlotDraft { slot: string; content: unknown; sources: string[] }

const ENV_RE = /\b(dev|development|test|tst|uat|preprod|pre-prod|stage|staging|prep|prod|production|canl[ıi])\b/gi;
const ENV_CANON: Record<string, string> = { development: 'dev', tst: 'test', 'pre-prod': 'preprod', staging: 'stage', production: 'prod', canlı: 'prod', canli: 'prod' };

/** OpenRewrite tooling approval: who approves (the deciding developer) and the approved reference page. */
export function draftToolingApproval(c: DraftContext): SlotDraft {
  const page = pagesForTarget(c.pages, c.target, c.pin).find((p) => /spring\s*boot/i.test(p.title)) ?? pagesForTarget(c.pages, c.target, c.pin)[0];
  return {
    slot: 'TOOLING_APPROVAL',
    content: {
      approvedBy: c.decider,
      reference: page ? `Confluence: ${page.title}` : `policy tools.rewrite (Spring Boot ${c.target})`,
      tools: { 'rewrite-maven-plugin': c.rewrite?.plugin, recipe: c.rewrite?.recipe, artifacts: c.rewrite?.artifacts },
    },
    sources: [page ? `Confluence page "${page.title}"` : 'policy', 'policy tools.rewrite'],
  };
}

// Case-insensitive smoke words; the IT suffix is matched case-sensitively below so that LimitTest/CreditTest are not smoke tests.
const SMOKE_NAME = /(smoke|health|contextloads|sanity|application|integration)$/i;

/** Longest -Dtest/-Dit.test value kept as a list of names; Windows cmd.exe refuses command lines over 8191 chars. */
export const SMOKE_ARG_LIMIT = 2500;

/** Surefire pattern that covers a smoke test class by its suffix (`*IntegrationTest`, `*IT`), else the name itself. */
export function smokePattern(name: string): string {
  const m = /(Smoke|Health|ContextLoads|Sanity|Application|Integration)(Tests?|IT|ITCase)$/.exec(name) ?? /(ITCase|IT)$/.exec(name);
  return m ? `*${m[0]}` : name;
}

/**
 * Test selection for the smoke run. A short list is passed as is; a long one is widened to suffix patterns
 * (a superset: more tests run, never fewer); if that is still too long, the whole suite runs.
 */
export function smokeSelection(tests: string[] | undefined): { tests?: string[]; mode: 'list' | 'patterns' | 'all' } {
  if (!tests?.length) return { mode: 'all' };
  if (tests.join(',').length <= SMOKE_ARG_LIMIT) return { tests, mode: 'list' };
  const patterns = [...new Set(tests.map(smokePattern))].sort();
  return patterns.join(',').length <= SMOKE_ARG_LIMIT ? { tests: patterns, mode: 'patterns' } : { mode: 'all' };
}

/** Smoke suite: test classes whose names mark them as smoke/context/integration tests, else every test class. */
export function draftSmokeSuite(c: DraftContext): SlotDraft {
  const classes = [...new Set(c.testFiles.filter((f) => /\.(java|kt)$/.test(f)).map((f) => f.split('/').pop()!.replace(/\.(java|kt)$/, '')).filter((n) => /(Test|Tests|IT|ITCase)$/.test(n)))].sort();
  const smoke = classes.filter((n) => SMOKE_NAME.test(n.replace(/(Tests?|ITCase|IT)$/, '')) || /[a-z0-9](IT|ITCase)$/.test(n));
  if (!smoke.length) return { slot: 'SMOKE_SUITE', content: { tests: [] }, sources: [`no smoke-named test class: the whole suite (${classes.length} test classes) is the smoke run`] };
  const sel = smokeSelection(smoke);
  return { slot: 'SMOKE_SUITE', content: { tests: sel.tests ?? [] }, sources: [`test classes named as smoke/context/integration tests${sel.mode === 'patterns' ? ` (${smoke.length} classes, written as name patterns)` : sel.mode === 'all' ? ` (${smoke.length} classes: the whole suite runs)` : ''}`] };
}

/** Environment order: environments named on the target's Confluence pages in their order, else the policy list. */
export function draftEnvOrder(c: DraftContext): SlotDraft {
  const rel = pagesForTarget(c.pages, c.target, c.pin);
  const seen: string[] = [];
  for (const p of rel) for (const m of p.text.matchAll(ENV_RE)) {
    const e = ENV_CANON[m[1]!.toLowerCase()] ?? m[1]!.toLowerCase();
    if (!seen.includes(e)) seen.push(e);
  }
  const policyEnvs = c.environments ?? [];
  const order = ['dev', 'test', 'uat', 'preprod', 'stage', 'prod'];
  const fromPages = seen.sort((a, b) => order.indexOf(a) - order.indexOf(b));
  const environments = policyEnvs.length ? policyEnvs : fromPages.length ? fromPages : ['dev', 'test', 'prod'];
  return {
    slot: 'ENV_ORDER',
    content: { environments, rollbackPlan: `Önceki sürüm (Spring Boot ${c.target} öncesi) imajına/artefaktına geri dönüş; aynı ortam sırasıyla geri alınır` },
    sources: [policyEnvs.length ? 'policy deployment.environments' : fromPages.length ? `environments named on Confluence pages of ${minorOf(c.target)}` : 'default order'],
  };
}

/** Documentation tasks: files in the repository that usually describe versions, plus the release note and PR text. */
export function draftDocs(c: DraftContext): SlotDraft {
  const tasks: { id: string; text: string }[] = [];
  const add = (text: string) => tasks.push({ id: `DOC-${String(tasks.length + 1).padStart(2, '0')}`, text });
  for (const f of c.repoFiles.filter((x) => /(^|\/)(README|CHANGELOG|RELEASE[-_]?NOTES)(\.[a-z]+)?$/i.test(x)).sort()) add(`${f}: Spring Boot ${c.target} ve ilgili sürümler güncellendi`);
  if (c.repoFiles.some((x) => /^docs?\//i.test(x))) add('docs/ altındaki teknik dokümanlarda sürüm ve yapılandırma notları güncellendi');
  if (c.repoFiles.some((x) => /(^|\/)(manifest[^/]*\.ya?ml|Dockerfile|values[^/]*\.ya?ml|deployment[^/]*\.ya?ml)$/i.test(x))) add('Deploy tanımları (manifest/Dockerfile/Helm) Java ve sürüm notlarıyla tutarlı');
  add(`Servisin Confluence/wiki sayfasında Spring Boot ${c.target} geçişi not edildi`);
  add('PR açıklaması (sbu report --format pr) gözden geçirilip son hali verildi');
  return { slot: 'DOCS', content: { tasks }, sources: ['repository files', 'release practice'] };
}

export function draftSlot(slot: string, c: DraftContext): SlotDraft | undefined {
  switch (slot) {
    case 'TOOLING_APPROVAL': return draftToolingApproval(c);
    case 'SMOKE_SUITE': return draftSmokeSuite(c);
    case 'ENV_ORDER': return draftEnvOrder(c);
    case 'DOCS': return draftDocs(c);
    default: return undefined;
  }
}

export const DRAFTABLE_SLOTS = ['PRECHECKS', 'TOOLING_APPROVAL', 'SMOKE_SUITE', 'ENV_ORDER', 'DOCS'] as const;
