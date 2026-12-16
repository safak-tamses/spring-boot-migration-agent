import { ga, type PomFile } from './pom-file.js';

export type BootSourceKind = 'parent' | 'bom' | 'enterprise-parent' | 'property' | 'none';
export interface BootRef {
  pom: string;
  kind: BootSourceKind;
  /** Statically known Boot version (undefined for enterprise parents: needs effective POM). */
  version?: string;
  /** Coordinate holding the version: parent GA, BOM GA, or enterprise parent GA. */
  coordinate?: string;
  /** Version as written in the enterprise parent (parent's own version), when kind = enterprise-parent. */
  parentVersion?: string;
  property?: string;
}

export const BOOT_GROUP = 'org.springframework.boot';
export const BOOT_PARENT = `${BOOT_GROUP}:spring-boot-starter-parent`;
export const BOOT_BOM = `${BOOT_GROUP}:spring-boot-dependencies`;
export const CLOUD_BOM = 'org.springframework.cloud:spring-cloud-dependencies';

/**
 * Classify how a POM obtains Spring Boot. Enterprise parents are recognised only when listed in
 * policy (`enterprise.parents`); their Boot version is never guessed from the parent coordinate.
 */
export function bootRefOf(pom: PomFile, enterpriseParents: readonly string[] = []): BootRef {
  const parent = pom.parent();
  if (parent && ga(parent) === BOOT_PARENT) return { pom: pom.path, kind: 'parent', version: pom.resolve(parent.version), coordinate: BOOT_PARENT };
  const bom = pom.dependencies('dependencyManagement').find((d) => ga(d) === BOOT_BOM && d.scope === 'import');
  if (bom) {
    const prop = bom.rawVersion && /^\$\{([^}]+)\}$/.exec(bom.rawVersion)?.[1];
    return { pom: pom.path, kind: 'bom', version: bom.version, coordinate: BOOT_BOM, property: prop || undefined };
  }
  if (parent && enterpriseParents.includes(ga(parent))) return { pom: pom.path, kind: 'enterprise-parent', coordinate: ga(parent), parentVersion: parent.version };
  const prop = pom.properties()['spring-boot.version'];
  if (prop) return { pom: pom.path, kind: 'property', version: prop, property: 'spring-boot.version' };
  return { pom: pom.path, kind: 'none' };
}

/**
 * Why the Boot version cannot be changed in this repository, or undefined when a POM declares it (starter parent,
 * spring-boot-dependencies import or spring-boot.version property). Typical case: a company parent POM that inherits
 * Spring Boot; its own version decides the Boot version.
 */
export function bootNotEditable(poms: PomFile[], refs: BootRef[]): string | undefined {
  if (refs.length) return undefined;
  const parent = poms[0]?.parent();
  const from = parent ? `the parent POM ${ga(parent)}:${parent.version ?? '?'}` : 'outside this repository';
  return `no POM in this repository declares the Spring Boot version (no spring-boot-starter-parent, no spring-boot-dependencies import, no spring-boot.version property); it is inherited from ${from}, so the agent cannot change it here`;
}

/**
 * Enterprise (company) parents: those the policy lists, plus every parent from outside the repository of a POM that
 * declares no Spring Boot version itself (no starter parent, spring-boot-dependencies import or spring-boot.version).
 * Such a parent can only bring Boot by inheritance; F0.2 checks that with the effective POM and the parent chain.
 */
export function enterpriseParentsOf(poms: PomFile[], listed: readonly string[] = []): string[] {
  const own = new Set(poms.map((p) => `${p.groupId}:${p.artifactId}`));
  const out = new Set(listed);
  for (const p of poms) {
    const parent = p.parent();
    if (!parent || own.has(ga(parent)) || ga(parent) === BOOT_PARENT || ga(parent) === BOOT_BOM) continue;
    if (bootRefOf(p).kind === 'none') out.add(ga(parent));
  }
  return [...out];
}

/**
 * The company parent version for each Boot version, derived from the project's own parent: the parent follows the
 * Boot version it brings (root-pom-spring-boot 3.4.5-SNAPSHOT brings Boot 3.4.5), so Boot X maps to X plus the same
 * suffix. Undefined when the parent version does not start with the Boot version: then nothing is guessed.
 */
export function parentVersionFor(parentVersion: string, currentBoot: string, boot: string): string | undefined {
  if (!parentVersion.startsWith(currentBoot)) return undefined;
  const suffix = parentVersion.slice(currentBoot.length);
  if (suffix && !/^[-.]/.test(suffix)) return undefined;
  return `${boot}${suffix}`;
}

export function cloudVersionOf(pom: PomFile): string | undefined {
  const d = pom.dependencies('dependencyManagement').find((x) => ga(x) === CLOUD_BOM);
  return d?.version ?? pom.properties()['spring-cloud.version'];
}

/** Java release from compiler properties/plugin configuration. */
export function javaReleaseOf(pom: PomFile): string | undefined {
  const p = pom.properties();
  const direct = p['maven.compiler.release'] ?? p['java.version'] ?? p['maven.compiler.target'] ?? p['maven.compiler.source'];
  if (direct) return pom.resolve(direct);
  const compiler = pom.plugins().find((x) => x.artifactId === 'maven-compiler-plugin');
  const cfg = compiler?.el.children.find((c) => c.name === 'configuration');
  const rel = cfg?.children.find((c) => c.name === 'release' || c.name === 'target' || c.name === 'source');
  return rel ? pom.resolve(rel.text) : undefined;
}
