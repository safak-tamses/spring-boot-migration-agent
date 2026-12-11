import { isMap, isSeq, parseDocument, visit } from 'yaml';
import type { VersionCatalog } from '../artifactory/catalog.js';
import { ga, PomFile as PomFileCtor, type PomFile } from '../pom/pom-file.js';
import { compareMinors, compareVersions, jumpKey, minorOf } from '../util/version.js';
import { isPlaceholder } from './load.js';
import { stopsBetween } from './chain.js';
import type { Policy } from './types.js';

/**
 * Policy suggestions: values looked up from the configured Artifactory catalogue (or well-known
 * naming conventions) for policy paths the plan needs but the policy leaves empty or as a placeholder.
 * A suggestion is never applied by itself — a human approves each value before it is written.
 */
export interface PolicySuggestion {
  /** Dotted display path, e.g. boot.pins.3.5 */
  path: string;
  /** YAML key path (minor keys like "3.5" stay whole). */
  keys: string[];
  value: unknown;
  source: string;
  note?: string;
}

export interface SuggestionResult { suggestions: PolicySuggestion[]; unresolved: { path: string; reason: string }[] }

export const BOOT_BOM_GA = 'org.springframework.boot:spring-boot-dependencies';
export const REWRITE_PLUGIN_GA = 'org.openrewrite.maven:rewrite-maven-plugin';
export const REWRITE_SPRING_GA = 'org.openrewrite.recipe:rewrite-spring';
export const CLOUD_BOM_GA = 'org.springframework.cloud:spring-cloud-dependencies';
const BOOT_STARTER_PARENT = 'org.springframework.boot:spring-boot-starter-parent';

/** Spring Cloud release train per Boot minor (spring.io compatibility table). Unknown minors are not guessed. */
export const KNOWN_CLOUD_TRAINS: Record<string, string> = {
  '2.6': '2021.0', '2.7': '2021.0', '3.0': '2022.0', '3.1': '2022.0', '3.2': '2023.0', '3.3': '2023.0', '3.4': '2024.0', '3.5': '2025.0', '4.0': '2025.1', '4.1': '2025.1',
};
/** Runbook minimums (M41-03: Boot 4.1 needs Spring Cloud 2025.1 at least 2025.1.2). */
export const KNOWN_CLOUD_MINIMUMS: Record<string, string> = { '4.1': '2025.1.2' };

const PRE_RELEASE = /SNAPSHOT|[.-](M|RC|alpha|beta|CR)\d*\b/i;
export const isRelease = (v: string): boolean => !PRE_RELEASE.test(v);
const latestOf = (versions: string[]): string | undefined => [...versions].sort(compareVersions).pop();

function missingValue(v: unknown): boolean {
  return v === undefined || v === null || v === '' || isPlaceholder(v) || (Array.isArray(v) && (v.length === 0 || v.some(isPlaceholder)));
}

/**
 * Minors without their own UpgradeSpringBoot_X_Y composite in the open-source rewrite-spring (checked against
 * 6.37.1): the previous composite plus the property recipe of the minor. tools.rewrite.recipes.*.recipe accepts a
 * comma-separated list (it is passed to -Drewrite.activeRecipes as is).
 */
export const RECIPE_COMPOSITES: Record<string, string[]> = {
  '4.1': ['org.openrewrite.java.spring.boot4.UpgradeSpringBoot_4_0', 'org.openrewrite.java.spring.boot4.SpringBootProperties_4_1'],
};

export function recipeNameFor(to: string): string | undefined {
  if (RECIPE_COMPOSITES[to]) return RECIPE_COMPOSITES[to]!.join(',');
  const [maj, min] = to.split('.');
  if (maj === '3' || maj === '4') return `org.openrewrite.java.spring.boot${maj}.UpgradeSpringBoot_${maj}_${min}`;
  return undefined;
}

/** The recipes of a policy recipe value (one name or a comma-separated list). */
export function splitRecipes(recipe: string): string[] {
  return recipe.split(',').map((r) => r.trim()).filter(Boolean);
}

/**
 * Replacement for a recipe that `rewrite:discover` did not list, built only from recipes that it did list:
 * UpgradeSpringBoot_X_Y if present, else the newest UpgradeSpringBoot_X_* below Y plus the SpringBootProperties
 * recipes of the minors up to Y.
 */
export function recipeAlternative(discoverOutput: string, to: string): string | undefined {
  const [maj, minS] = to.split('.');
  const min = Number(minS);
  if (!maj || Number.isNaN(min)) return undefined;
  const ns = `org.openrewrite.java.spring.boot${maj}`;
  const found = new Set(discoverOutput.match(new RegExp(`${ns.replace(/\./g, '\\.')}\\.(?:UpgradeSpringBoot|SpringBootProperties)_${maj}_\\d+`, 'g')) ?? []);
  const upgrade = (m: number) => `${ns}.UpgradeSpringBoot_${maj}_${m}`;
  const props = (m: number) => `${ns}.SpringBootProperties_${maj}_${m}`;
  if (found.has(upgrade(min))) return upgrade(min);
  for (let m = min - 1; m >= 0; m--) {
    if (!found.has(upgrade(m))) continue;
    const extra: string[] = [];
    for (let k = m + 1; k <= min; k++) if (found.has(props(k))) extra.push(props(k));
    return [upgrade(m), ...extra].join(',');
  }
  return undefined;
}

/** A version named by an approved document (e.g. a Confluence page title "Spring Boot 3.5.16 Upgrade"). */
export interface DocumentedVersion { version: string; source: string }

/** A Spring Cloud version named in an approved document, tied to the Boot minor of that document. */
export interface DocumentedCloudVersion { bootMinor: string; version: string; source: string }

interface Lookup {
  catalog: VersionCatalog; signal?: AbortSignal; refresh?: boolean;
  documented?: DocumentedVersion[]; documentedCloud?: DocumentedCloudVersion[];
  /** Enterprise parent (g:a) whose per-minor POMs may pin Spring Cloud (e.g. com.corp:root-pom-spring-boot). */
  enterpriseParent?: string; allowSnapshots?: boolean;
}

/** Spring Cloud version a POM text pins: spring-cloud.version property or a literal spring-cloud-dependencies import. */
export function cloudVersionInPom(pom: string): string | undefined {
  const prop = /<spring-cloud\.version>\s*([^<\s]+)\s*<\/spring-cloud\.version>/.exec(pom)?.[1];
  if (prop && !prop.includes('${')) return prop;
  const dep = /<artifactId>\s*spring-cloud-dependencies\s*<\/artifactId>\s*<version>\s*([^<\s$]+)\s*<\/version>/.exec(pom)?.[1];
  return dep;
}

/** Spring Cloud from the enterprise parent POM of a Boot minor (the platform team's pin), looked up in Artifactory. */
async function parentCloudVersion(l: Lookup, minor: string): Promise<{ version: string; source: string } | undefined> {
  if (!l.enterpriseParent || !l.catalog.configured) return undefined;
  const { versions } = await versionsOf(l, l.enterpriseParent);
  const inMinor = versions.filter((v) => v.startsWith(`${minor}.`));
  const candidates = [...inMinor.filter(isRelease).sort(compareVersions).reverse(), ...(l.allowSnapshots ? inMinor.filter((v) => !isRelease(v)).sort(compareVersions).reverse() : [])];
  for (const v of candidates.slice(0, 3)) {
    try {
      const pom = await l.catalog.pom(l.enterpriseParent, v, { signal: l.signal });
      const cloud = pom && cloudVersionInPom(pom);
      if (cloud) return { version: cloud, source: `enterprise parent POM ${l.enterpriseParent}:${v} (Artifactory)` };
    } catch { /* next candidate */ }
  }
  return undefined;
}

const CLOUD_RE = /(?:spring[-\s]?cloud(?:[-.\s]?(?:dependencies|version|release|train|bom))?)[^\n\d]{0,80}?(20\d\d\.\d+\.\d+)/gi;

/**
 * Spring Cloud versions named in page texts ("spring-cloud.version 2025.0.0", "Spring Cloud: 2025.0.1"),
 * attributed to the Boot minor(s) named in the page title. Pages without a Boot version in the title are ignored.
 */
export function documentedCloudVersions(pages: { title: string; text?: string }[]): DocumentedCloudVersion[] {
  const out: DocumentedCloudVersion[] = [];
  for (const p of pages) {
    if (!p.text) continue;
    const minors = [...new Set(documentedVersions([p.title]).map((d) => minorOf(d.version)))];
    if (minors.length !== 1) continue;
    for (const m of p.text.matchAll(CLOUD_RE)) out.push({ bootMinor: minors[0]!, version: m[1]!, source: `Confluence page "${p.title}"` });
  }
  return out;
}

/** x.y.z versions named in document titles (Confluence pages in the policy scope). */
export function documentedVersions(titles: string[]): DocumentedVersion[] {
  const out: DocumentedVersion[] = [];
  for (const t of titles) for (const m of t.matchAll(/(?<![\d.])v?([1-9]\.\d+\.\d+)(?![\d.])/g)) out.push({ version: m[1]!, source: `Confluence page "${t}"` });
  return out;
}

async function versionsOf(l: Lookup, gaKey: string): Promise<{ versions: string[]; error?: string }> {
  if (!l.catalog.configured) return { versions: l.catalog.cached(gaKey)?.versions ?? [], error: l.catalog.cached(gaKey) ? undefined : 'Artifactory is not configured or has no credentials' };
  try {
    const versions = (await l.catalog.get(gaKey, { refresh: l.refresh, signal: l.signal }))?.versions ?? [];
    return versions.length ? { versions } : { versions, error: `Artifactory repository ${l.catalog.config?.repository ?? ''} has no maven-metadata.xml for ${gaKey} (it may not proxy Maven Central)` };
  } catch (e) { return { versions: l.catalog.cached(gaKey)?.versions ?? [], error: (e as Error).message }; }
}

/**
 * Values that decide whether targets are selectable at all (exact pins, recipe names, Cloud trains) for every stop
 * up to the highest allowed target: these must be settled before the target list is meaningful.
 */
export function selectabilityGaps(policy: Policy, current: string, usesCloud: boolean): { target?: string; missing: string[] } {
  const targets = policy.chain.allowedTargets.filter((m) => policy.chain.stops.includes(m) && compareMinors(m, minorOf(current)) > 0).sort(compareMinors);
  const target = targets[targets.length - 1];
  if (!target) return { missing: [] };
  const missing: string[] = [];
  let from = minorOf(current);
  for (const to of stopsBetween(policy, current, target)) {
    const key = jumpKey(from, to);
    if (missingValue(policy.boot.pins[to])) missing.push(`boot.pins.${to}`);
    if (missingValue(policy.tools.rewrite.recipes[key]?.recipe)) missing.push(`tools.rewrite.recipes.${key}.recipe`);
    if (usesCloud && missingValue(policy.cloud?.trains?.[to]?.version)) missing.push(`cloud.trains.${to}.version`);
    from = to;
  }
  return { target, missing };
}

/**
 * Suggestions for the paths a concrete path current → target still misses (rewrite plugin/recipes, Cloud trains, Boot pins).
 * `missing` is the planner's list of unresolved paths (neededPolicyPaths ∩ unresolvedPaths).
 */
export async function suggestPolicyValues(policy: Policy, current: string, target: string, missing: string[], l: Lookup): Promise<SuggestionResult> {
  const out: SuggestionResult = { suggestions: [], unresolved: [] };
  const want = new Set(missing);
  const stops = stopsBetween(policy, current, target);
  const cache: Record<string, Promise<{ versions: string[]; error?: string }>> = {};
  const vers = (g: string) => (cache[g] ??= versionsOf(l, g));
  const handled = new Set<string>();
  const push = (s: PolicySuggestion) => { out.suggestions.push(s); handled.add(s.path); };
  const fail = (path: string, reason: string) => { out.unresolved.push({ path, reason }); handled.add(path); };

  if (want.has('tools.rewrite.plugin')) {
    const r = await vers(REWRITE_PLUGIN_GA);
    const v = latestOf(r.versions.filter(isRelease));
    if (v) push({ path: 'tools.rewrite.plugin', keys: ['tools', 'rewrite', 'plugin'], value: v, source: `Artifactory ${REWRITE_PLUGIN_GA} (latest release)` });
    else fail('tools.rewrite.plugin', r.error ?? `${REWRITE_PLUGIN_GA} not found in Artifactory`);
  }
  let from = minorOf(current);
  for (const to of stops) {
    const key = jumpKey(from, to);
    const pinPath = `boot.pins.${to}`;
    if (want.has(pinPath)) {
      const r = await vers(BOOT_BOM_GA);
      // Approved documentation first (the organisation's pin), Artifactory's latest release otherwise.
      const docs = (l.documented ?? []).filter((d) => minorOf(d.version) === to && isRelease(d.version));
      const doc = docs.find((d) => d.version === latestOf(docs.map((x) => x.version)));
      if (doc) {
        const exists = r.versions.includes(doc.version) ? 'available' : await l.catalog.exists(BOOT_BOM_GA, doc.version, { signal: l.signal });
        const avail = exists === 'available' ? 'available in Artifactory' : exists === 'missing' ? 'NOT found in Artifactory' : 'Artifactory availability unknown';
        push({ path: pinPath, keys: ['boot', 'pins', to], value: doc.version, source: doc.source, note: avail });
      } else {
        const v = latestOf(r.versions.filter((x) => minorOf(x) === to && isRelease(x)));
        if (v) push({ path: pinPath, keys: ['boot', 'pins', to], value: v, source: `Artifactory ${BOOT_BOM_GA} (latest ${to}.x release)` });
        else fail(pinPath, `no approved document names a ${to}.x version, and ${r.error ?? `Artifactory has no ${to}.x release`}`);
      }
    }
    const recipePath = `tools.rewrite.recipes.${key}.recipe`;
    const artPath = `tools.rewrite.recipes.${key}.artifacts`;
    if (want.has(recipePath)) {
      const name = recipeNameFor(to);
      if (!name) fail(recipePath, `no OpenRewrite recipe convention for Boot ${to}`);
      else if (!policy.tools.rewrite.recipes[key]) {
        // No entry at all: a recipe needs its artifacts in the same entry (policy schema).
        const r = await vers(REWRITE_SPRING_GA);
        const v = latestOf(r.versions.filter(isRelease));
        push({ path: `tools.rewrite.recipes.${key}`, keys: ['tools', 'rewrite', 'recipes', key], value: { recipe: name, artifacts: [v ? `${REWRITE_SPRING_GA}:${v}` : `<${REWRITE_SPRING_GA}:version>`] }, source: `OpenRewrite naming convention${v ? ` + Artifactory ${REWRITE_SPRING_GA} (latest release)` : ''}`, note: v ? 'confirm the recipe exists in this rewrite-spring version' : 'rewrite-spring version still to be filled' });
        handled.add(recipePath);
        if (v) handled.add(artPath);
      } else push({ path: recipePath, keys: ['tools', 'rewrite', 'recipes', key, 'recipe'], value: name, source: 'OpenRewrite rewrite-spring naming convention', note: 'confirm the recipe exists in the rewrite-spring version below' });
    }
    if (want.has(artPath) && !handled.has(artPath)) {
      const r = await vers(REWRITE_SPRING_GA);
      const v = latestOf(r.versions.filter(isRelease));
      if (v) push({ path: artPath, keys: ['tools', 'rewrite', 'recipes', key, 'artifacts'], value: [`${REWRITE_SPRING_GA}:${v}`], source: `Artifactory ${REWRITE_SPRING_GA} (latest release)` });
      else fail(artPath, r.error ?? `${REWRITE_SPRING_GA} not found in Artifactory`);
    }
    const cloudPath = `cloud.trains.${to}.version`;
    if (want.has(cloudPath)) {
      const declared = policy.cloud?.trains?.[to]?.train;
      const known = declared && !isPlaceholder(declared) ? declared : KNOWN_CLOUD_TRAINS[to];
      const minimum = policy.cloud?.trains?.[to]?.minimum ? { minimum: policy.cloud.trains[to]!.minimum } : KNOWN_CLOUD_MINIMUMS[to] ? { minimum: KNOWN_CLOUD_MINIMUMS[to] } : {};
      // 1) approved documentation (Confluence pages of this Boot minor), 2) Artifactory, 3) the wizard asks.
      const docs = (l.documentedCloud ?? []).filter((d) => d.bootMinor === to && isRelease(d.version) && (!known || d.version.startsWith(`${known}.`)));
      const doc = docs.find((d) => d.version === latestOf(docs.map((x) => x.version)));
      const train = known;
      const parent = doc ? undefined : await parentCloudVersion(l, to);
      const parentOk = parent && isRelease(parent.version) && (!known || parent.version.startsWith(`${known}.`)) ? parent : undefined;
      if (!doc && parentOk) {
        push({ path: `cloud.trains.${to}`, keys: ['cloud', 'trains', to], value: { ...minimum, train: train ?? parentOk.version.split('.').slice(0, 2).join('.'), version: parentOk.version }, source: parentOk.source });
        handled.add(cloudPath);
      } else if (doc) {
        const docTrain = doc.version.split('.').slice(0, 2).join('.');
        push({ path: `cloud.trains.${to}`, keys: ['cloud', 'trains', to], value: { ...minimum, train: train ?? docTrain, version: doc.version }, source: doc.source });
        handled.add(cloudPath);
      } else if (!train) fail(cloudPath, `no Confluence page of Boot ${to} names a Spring Cloud version, and no known train for Boot ${to}`);
      else {
        const r = await vers(CLOUD_BOM_GA);
        const v = latestOf(r.versions.filter((x) => x.startsWith(`${train}.`) && isRelease(x)));
        if (!v) fail(cloudPath, `no Confluence page of Boot ${to} names a ${train}.x version${l.enterpriseParent ? `, the enterprise parent ${to}.x POM pins none` : ''}, and ${r.error ?? `the Artifactory metadata lists no ${train}.x release of ${CLOUD_BOM_GA}`}`);
        else push({ path: `cloud.trains.${to}`, keys: ['cloud', 'trains', to], value: { ...minimum, train, version: v }, source: `Artifactory ${CLOUD_BOM_GA} (latest ${train}.x release${declared ? '' : '; train from the Spring Cloud compatibility table'})` });
        handled.add(cloudPath);
      }
    }
    from = to;
  }
  for (const m of missing) if (!handled.has(m)) out.unresolved.push({ path: m, reason: m.startsWith('java.jdkHomes') ? 'a local JDK installation path; set it to the approved JDK on this machine' : 'no lookup source; fill it from the approved documentation' });
  return out;
}

/** Enterprise parent that supplies Boot but is not declared in policy enterprise.parents (plus the SNAPSHOT decision it implies). */
export function suggestEnterpriseParent(policy: Policy, rootPom: PomFile, bootResolvedThroughParent: boolean): PolicySuggestion[] {
  const parent = rootPom.parent();
  if (!parent || !bootResolvedThroughParent || ga(parent) === BOOT_STARTER_PARENT) return [];
  const out: PolicySuggestion[] = [];
  const parents = policy.enterprise?.parents ?? [];
  if (!parents.includes(ga(parent))) {
    out.push({ path: 'enterprise.parents', keys: ['enterprise', 'parents'], value: [...parents, ga(parent)], source: `root pom.xml parent ${ga(parent)}:${parent.version}`, note: 'Boot is inherited through this parent; upgrades then bump the parent version' });
    if (!policy.enterprise?.groups?.length) {
      const group = parent.groupId.split('.').slice(0, 2).join('.');
      out.push({ path: 'enterprise.groups', keys: ['enterprise', 'groups'], value: [group], source: `group of parent ${ga(parent)}` });
    }
  }
  if (parent.version && /SNAPSHOT/i.test(parent.version) && !policy.enterprise?.allowSnapshots) {
    out.push({ path: 'enterprise.allowSnapshots', keys: ['enterprise', 'allowSnapshots'], value: true, source: `parent version ${parent.version} is a SNAPSHOT`, note: 'approve only if your organisation allows SNAPSHOT parents' });
  }
  return out;
}

export interface EntLibPinsSuggestion {
  content: { parent: { ga: string; pins: Record<string, string> }; libraries: Record<string, Record<string, string>> };
  sources: string[]; unresolved: string[];
  /** Boot version each inspected parent candidate brings, per minor (for the developer's decision). */
  parentBoot: Record<string, { version: string; boot?: string }[]>;
}

const BOOT_PARENT_GAS = new Set([BOOT_STARTER_PARENT, BOOT_BOM_GA]);

/** Spring Boot version (and merged properties) a POM chain brings, read from Artifactory without Maven. */
export async function bootOfPom(catalog: VersionCatalog, gaKey: string, version: string, signal?: AbortSignal): Promise<{ boot?: string; props: Record<string, string> }> {
  const props: Record<string, string> = {};
  let cur: { ga: string; version: string } | undefined = { ga: gaKey, version };
  for (let depth = 0; cur && depth < 5; depth++) {
    if (BOOT_PARENT_GAS.has(cur.ga)) return { boot: cur.version, props };
    let text: string | undefined;
    try { text = await catalog.pom(cur.ga, cur.version, { signal }); } catch { text = undefined; }
    if (!text) return { props };
    const pom = new PomFileCtor('pom.xml', text);
    for (const [k, v] of Object.entries(pom.properties())) props[k] ??= v;
    const res = (v?: string) => v?.replace(/\$\{([^}]+)\}/g, (_m, k: string) => props[k] ?? `\${${k}}`);
    const prop = res(props['spring-boot.version']);
    if (prop && !prop.includes('${')) return { boot: prop, props };
    const bom = pom.dependencies('dependencyManagement').find((d) => ga(d) === BOOT_BOM_GA);
    const bv = res(bom?.rawVersion ?? bom?.version);
    if (bv && !bv.includes('${')) return { boot: bv, props };
    const parent = pom.parent();
    cur = parent?.version ? { ga: ga(parent), version: res(parent.version)! } : undefined;
  }
  return { props };
}

/**
 * ENT_LIB_PINS proposal from Artifactory. For each Boot minor on the path the parent version is the one whose POM
 * chain brings exactly the policy Boot pin (corporate numbering such as 3.5.800-SNAPSHOT is not guessed from the
 * version string); enterprise BOM versions come from that parent's properties when it manages them, otherwise the
 * version built for the Boot pin, otherwise the newest of the minor. Written as a knowledge *source*; it is used
 * only after propose → approve → lock.
 */
export async function suggestEntLibPins(policy: Policy, rootPom: PomFile, current: string, target: string, l: Lookup): Promise<EntLibPinsSuggestion | undefined> {
  const parent = rootPom.parent();
  if (!parent || ga(parent) === BOOT_STARTER_PARENT) return undefined;
  const curMinor = minorOf(current);
  const minors = stopsBetween(policy, current, target);
  const allowSnap = !!policy.enterprise?.allowSnapshots;
  const groups = policy.enterprise?.groups?.length ? policy.enterprise.groups : [parent.groupId.split('.').slice(0, 2).join('.')];
  const byPin = (versions: string[], minor: string) => {
    const inMinor = versions.filter((v) => v.startsWith(`${minor}.`) && (allowSnap || isRelease(v)));
    const pin = policy.boot.pins[minor];
    const aligned = pin && !isPlaceholder(pin) ? inMinor.filter((v) => v === pin || v.startsWith(`${pin}-`)) : [];
    const pool = aligned.length ? aligned : inMinor;
    return latestOf(pool.filter(isRelease)) ?? latestOf(pool);
  };
  const res: EntLibPinsSuggestion = { content: { parent: { ga: ga(parent), pins: parent.version ? { [curMinor]: parent.version } : {} }, libraries: {} }, sources: [], unresolved: [], parentBoot: {} };
  const pv = await versionsOf(l, ga(parent));
  res.sources.push(`Artifactory ${ga(parent)}${pv.error ? ` (${pv.error})` : ''}`);
  const parentProps: Record<string, Record<string, string>> = {};
  for (const m of minors) {
    const pin = policy.boot.pins[m];
    const candidates = pv.versions.filter((v) => v.startsWith(`${m}.`) && (allowSnap || isRelease(v))).sort(compareVersions).reverse().slice(0, 20);
    res.parentBoot[m] = [];
    let chosen: string | undefined;
    for (const v of candidates) {
      const b = await bootOfPom(l.catalog, ga(parent), v, l.signal);
      res.parentBoot[m]!.push({ version: v, boot: b.boot });
      if (pin && b.boot === pin && (!chosen || (isRelease(v) && !isRelease(chosen)))) { chosen = v; parentProps[m] = b.props; }
    }
    if (chosen) res.content.parent.pins[m] = chosen;
    else res.unresolved.push(`no ${ga(parent)} ${m}.x version brings Spring Boot ${pin ?? '?'} (checked: ${res.parentBoot[m]!.map((x) => `${x.version}→${x.boot ?? '?'}`).join(', ') || 'none found'})`);
  }
  const libs = rootPom.dependencies('dependencyManagement').filter((d) => d.scope === 'import' && groups.some((g) => d.groupId === g || d.groupId.startsWith(`${g}.`)));
  for (const d of libs) {
    const key = ga(d);
    const pins: Record<string, string> = {};
    if (d.version) pins[curMinor] = d.version;
    const lv = await versionsOf(l, key);
    res.sources.push(`Artifactory ${key}${lv.error ? ` (${lv.error})` : ''}`);
    for (const m of minors) {
      const managed = parentProps[m] && Object.entries(parentProps[m]!).find(([k, v]) => k.startsWith(`${d.artifactId}.`) && /version$/.test(k) && !v.includes('${'))?.[1];
      const v = managed ?? byPin(lv.versions, m);
      if (v) pins[m] = v; else res.unresolved.push(`${key} has no version for ${m}`);
    }
    res.content.libraries[key] = pins;
  }
  return res;
}

/**
 * Apply approved suggestions to the policy YAML text, keeping comments and layout. Strings are written quoted
 * (so "4.0" stays a string); the audit trail (value, source, approver) is appended to the file's header comment.
 */
export function applyPolicySuggestions(text: string, approved: PolicySuggestion[], audit: string): string {
  const doc = parseDocument(text);
  const lines: string[] = [];
  for (const s of approved) {
    const node = doc.createNode(s.value);
    visit(node, { Scalar: (k, n) => { if (k !== 'key' && typeof n.value === 'string') n.type = 'QUOTE_DOUBLE'; } });
    const prev = doc.getIn(s.keys, true) as { flow?: boolean } | undefined;
    const parent = doc.getIn(s.keys.slice(0, -1), true) as { flow?: boolean } | undefined;
    if ((isMap(node) || isSeq(node)) && (prev?.flow || parent?.flow || isSeq(node))) node.flow = true;
    doc.setIn(s.keys, node);
    lines.push(` ${s.path} = ${typeof s.value === 'string' ? s.value : JSON.stringify(s.value)} (${s.source}); ${audit}`);
  }
  if (lines.length) doc.commentBefore = [doc.commentBefore, ...lines].filter((x) => x !== undefined && x !== null).join('\n');
  return doc.toString({ lineWidth: 0 });
}

/** Insert or replace the block of one knowledge slot in a knowledge Markdown file. */
export function upsertKnowledgeBlock(markdown: string, slot: string, content: unknown, header: string): string {
  const block = `<!-- slot: ${slot} -->\n<!-- ${header} -->\n\`\`\`json\n${JSON.stringify(content, null, 2)}\n\`\`\`\n`;
  const re = new RegExp(`<!--\\s*slot:\\s*${slot}\\s*-->[\\s\\S]*?\`\`\`json[\\s\\S]*?\`\`\`\\n?`);
  if (re.test(markdown)) return markdown.replace(re, block);
  return `${markdown.replace(/\s*$/, '')}${markdown.trim() ? '\n\n' : ''}${block}`;
}

/** Insert or replace the ENT_LIB_PINS block in a knowledge Markdown file. */
export function upsertEntLibPinsBlock(markdown: string, content: unknown, header: string): string {
  return upsertKnowledgeBlock(markdown, 'ENT_LIB_PINS', content, header);
}

export interface NewTargetOffer {
  minor: string;
  pin: string;
  source: string;
  /** Stops between the current version and this target that have neither an approved pin nor a document. */
  undocumentedStops: string[];
  /** Policy edits: add the stop/target and pin, with and without the undocumented stops. */
  keep: PolicySuggestion[];
  skipUndocumented: PolicySuggestion[];
}

/**
 * Targets the approved documents name but the policy does not offer (e.g. a "Spring Boot 4.1.1 Upgrade" page while
 * the chain ends at 4.0). Never applied by itself: the wizard shows the offer and the developer decides, including
 * whether intermediate stops without any approved pin or document stay in the chain (R1 applies to policy stops).
 */
export function suggestNewTargets(policy: Policy, current: string, documented: DocumentedVersion[]): NewTargetOffer[] {
  const cur = minorOf(current);
  const byMinor = new Map<string, DocumentedVersion>();
  for (const d of documented.filter((x) => isRelease(x.version) && compareMinors(minorOf(x.version), cur) > 0)) {
    const m = minorOf(d.version);
    const prev = byMinor.get(m);
    if (!prev || compareVersions(d.version, prev.version) > 0) byMinor.set(m, d);
  }
  const docMinors = new Set(byMinor.keys());
  const offers: NewTargetOffer[] = [];
  for (const [m, d] of [...byMinor].sort((a, b) => compareMinors(a[0], b[0]))) {
    if (policy.chain.allowedTargets.includes(m) && policy.chain.stops.includes(m)) continue; // pins of existing targets are suggested elsewhere
    const stops = [...new Set([...policy.chain.stops, m])].sort(compareMinors);
    const between = stops.filter((x) => compareMinors(x, cur) > 0 && compareMinors(x, m) < 0);
    const undocumentedStops = between.filter((x) => missingValue(policy.boot.pins[x]) && !docMinors.has(x));
    const targets = [...new Set([...policy.chain.allowedTargets, m])].sort(compareMinors);
    const pin: PolicySuggestion = { path: `boot.pins.${m}`, keys: ['boot', 'pins', m], value: d.version, source: d.source };
    const src = `${d.source} (target not in the policy chain)`;
    const keep: PolicySuggestion[] = [
      { path: 'chain.stops', keys: ['chain', 'stops'], value: stops, source: src },
      { path: 'chain.allowedTargets', keys: ['chain', 'allowedTargets'], value: targets, source: src },
      pin,
    ];
    const skipUndocumented: PolicySuggestion[] = undocumentedStops.length ? [
      { path: 'chain.stops', keys: ['chain', 'stops'], value: stops.filter((x) => !undocumentedStops.includes(x)), source: `${src}; stops ${undocumentedStops.join(', ')} have no approved pin or document` },
      { path: 'chain.allowedTargets', keys: ['chain', 'allowedTargets'], value: targets.filter((x) => !undocumentedStops.includes(x)), source: src },
      pin,
    ] : keep;
    offers.push({ minor: m, pin: d.version, source: d.source, undocumentedStops, keep, skipUndocumented });
  }
  return offers;
}
