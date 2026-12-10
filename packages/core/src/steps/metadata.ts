import * as path from 'node:path';
import { existsSync, readFileSync } from 'node:fs';
import { readZipEntry } from '../util/zip.js';

export interface PropertyDeprecation { name: string; replacement?: string; level: string; reason?: string }

/** Deprecated configuration keys declared by Boot jars of a version, read from the local Maven repository. */
export function bootPropertyDeprecations(localRepo: string, version: string): { found: boolean; deprecations: PropertyDeprecation[]; jars: string[] } {
  const jars = ['spring-boot', 'spring-boot-autoconfigure', 'spring-boot-actuator-autoconfigure'].map((a) => path.join(localRepo, 'org/springframework/boot', a, version, `${a}-${version}.jar`));
  const out = new Map<string, PropertyDeprecation>();
  const used: string[] = [];
  for (const jar of jars) {
    if (!existsSync(jar)) continue;
    used.push(jar);
    const buf = readFileSync(jar);
    for (const entry of ['META-INF/spring-configuration-metadata.json', 'META-INF/additional-spring-configuration-metadata.json']) {
      const data = readZipEntry(buf, entry);
      if (!data) continue;
      const json = JSON.parse(data.toString('utf8')) as { properties?: { name: string; deprecated?: boolean; deprecation?: { replacement?: string; level?: string; reason?: string } }[] };
      for (const p of json.properties ?? []) {
        if (!p.deprecated && !p.deprecation) continue;
        out.set(p.name, { name: p.name, replacement: p.deprecation?.replacement, level: p.deprecation?.level ?? 'warning', reason: p.deprecation?.reason });
      }
    }
  }
  return { found: used.length > 0, deprecations: [...out.values()].sort((a, b) => a.name.localeCompare(b.name)), jars: used };
}

/** Flatten property keys of application*.properties / *.yml (simple YAML indentation model). */
export function propertyKeys(text: string, yaml: boolean): { key: string; line: number }[] {
  const out: { key: string; line: number }[] = [];
  const lines = text.split(/\r?\n/);
  if (!yaml) {
    lines.forEach((l, i) => { const m = /^\s*([A-Za-z0-9_.\-[\]]+)\s*[=:]/.exec(l); if (m && !l.trim().startsWith('#') && !l.trim().startsWith('!')) out.push({ key: m[1]!, line: i + 1 }); });
    return out;
  }
  const stack: { indent: number; key: string }[] = [];
  lines.forEach((l, i) => {
    if (!l.trim() || l.trim().startsWith('#') || l.trim() === '---') { if (l.trim() === '---') stack.length = 0; return; }
    const m = /^(\s*)([A-Za-z0-9_.\-]+)\s*:(.*)$/.exec(l);
    if (!m) return;
    const indent = m[1]!.length;
    while (stack.length && stack[stack.length - 1]!.indent >= indent) stack.pop();
    stack.push({ indent, key: m[2]! });
    if (m[3]!.trim() && !m[3]!.trim().startsWith('#')) out.push({ key: stack.map((s) => s.key).join('.'), line: i + 1 });
  });
  return out;
}

/** Managed GAs and properties of a BOM POM from the local repository. */
export function bomManaged(localRepo: string, group: string, artifact: string, version: string): { found: boolean; managed: Set<string>; properties: Record<string, string> } {
  const p = path.join(localRepo, group.replace(/\./g, '/'), artifact, version, `${artifact}-${version}.pom`);
  if (!existsSync(p)) return { found: false, managed: new Set(), properties: {} };
  const text = readFileSync(p, 'utf8');
  const managed = new Set<string>();
  const re = /<dependency>\s*<groupId>([^<]+)<\/groupId>\s*<artifactId>([^<]+)<\/artifactId>/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) managed.add(`${m[1]!.trim()}:${m[2]!.trim()}`);
  const properties: Record<string, string> = {};
  const props = /<properties>([\s\S]*?)<\/properties>/.exec(text)?.[1] ?? '';
  for (const pm of props.matchAll(/<([\w.-]+)>([^<]*)<\/\1>/g)) properties[pm[1]!] = pm[2]!.trim();
  return { found: true, managed, properties };
}
