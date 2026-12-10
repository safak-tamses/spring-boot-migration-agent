import { child, childrenNamed, encodeText, parseXml, path, textOf, type XmlElement } from './xml.js';

export interface Coordinate { groupId: string; artifactId: string; version?: string }
export interface PomDependency extends Coordinate {
  scope?: string; type?: string; classifier?: string; optional?: boolean;
  /** 'dependencies' or 'dependencyManagement' */
  section: 'dependencies' | 'dependencyManagement';
  /** Raw (unresolved) version text, e.g. ${spring-cloud.version}. */
  rawVersion?: string;
  el: XmlElement;
}

export const ga = (c: { groupId: string; artifactId: string }): string => `${c.groupId}:${c.artifactId}`;

/** Immutable POM: every edit returns a new PomFile with the original formatting preserved. */
export class PomFile {
  readonly root: XmlElement;
  constructor(readonly path: string, readonly text: string) {
    this.root = parseXml(text);
    if (this.root.name !== 'project') throw new Error(`${path}: root element is <${this.root.name}>, expected <project>`);
  }

  get groupId(): string | undefined { return textOf(this.root, 'groupId') ?? textOf(child(this.root, 'parent'), 'groupId'); }
  get artifactId(): string | undefined { return textOf(this.root, 'artifactId'); }
  get version(): string | undefined { return textOf(this.root, 'version') ?? textOf(child(this.root, 'parent'), 'version'); }
  get packaging(): string { return textOf(this.root, 'packaging') ?? 'jar'; }

  parent(): (Coordinate & { relativePath?: string }) | undefined {
    const p = child(this.root, 'parent');
    if (!p) return undefined;
    return { groupId: textOf(p, 'groupId') ?? '', artifactId: textOf(p, 'artifactId') ?? '', version: textOf(p, 'version'), relativePath: textOf(p, 'relativePath') };
  }

  modules(): string[] { return childrenNamed(child(this.root, 'modules'), 'module').map((m) => m.text); }

  properties(): Record<string, string> {
    const out: Record<string, string> = {};
    for (const c of child(this.root, 'properties')?.children ?? []) out[c.name] = c.text;
    return out;
  }

  /** Resolve ${prop} references using this POM's properties and project coordinates (no inheritance). */
  resolve(value: string | undefined, extra: Record<string, string> = {}): string | undefined {
    if (value === undefined) return undefined;
    const props: Record<string, string> = { ...extra, ...this.properties(), 'project.version': this.version ?? '', 'project.groupId': this.groupId ?? '', 'project.parent.version': this.parent()?.version ?? '' };
    let out = value;
    for (let n = 0; n < 5 && out.includes('${'); n++) out = out.replace(/\$\{([^}]+)\}/g, (m, k: string) => props[k] ?? m);
    return out;
  }

  dependencies(section: 'dependencies' | 'dependencyManagement' = 'dependencies'): PomDependency[] {
    const container = section === 'dependencies' ? child(this.root, 'dependencies') : path(this.root, 'dependencyManagement', 'dependencies');
    return childrenNamed(container, 'dependency').map((d) => ({
      groupId: textOf(d, 'groupId') ?? '', artifactId: textOf(d, 'artifactId') ?? '',
      rawVersion: textOf(d, 'version'), version: this.resolve(textOf(d, 'version')),
      scope: textOf(d, 'scope'), type: textOf(d, 'type'), classifier: textOf(d, 'classifier'),
      optional: textOf(d, 'optional') === 'true', section, el: d,
    }));
  }

  allDependencies(): PomDependency[] { return [...this.dependencies('dependencies'), ...this.dependencies('dependencyManagement')]; }

  plugins(): (Coordinate & { el: XmlElement })[] {
    const lists = [path(this.root, 'build', 'plugins'), path(this.root, 'build', 'pluginManagement', 'plugins')];
    return lists.flatMap((l) => childrenNamed(l, 'plugin').map((p) => ({ groupId: textOf(p, 'groupId') ?? 'org.apache.maven.plugins', artifactId: textOf(p, 'artifactId') ?? '', version: this.resolve(textOf(p, 'version')), el: p })));
  }

  // ---------- edits ----------

  private replaceRange(start: number, end: number, value: string): PomFile {
    return new PomFile(this.path, this.text.slice(0, start) + value + this.text.slice(end));
  }

  setElementText(el: XmlElement, value: string): PomFile {
    if (el.selfClosing) return this.replaceRange(el.start, el.end, `<${el.name}>${encodeText(value)}</${el.name}>`);
    return this.replaceRange(el.innerStart, el.innerEnd, encodeText(value));
  }

  indentOf(el: XmlElement): string {
    const lineStart = this.text.lastIndexOf('\n', el.start - 1) + 1;
    const m = /^[ \t]*/.exec(this.text.slice(lineStart, el.start));
    return m ? m[0] : '';
  }

  private unit(): string {
    const first = this.root.children[0];
    const ind = first ? this.indentOf(first) : '    ';
    return ind || '    ';
  }

  /** Insert a child element (XML snippet) at the end of `parent`, matching indentation. */
  appendChild(parent: XmlElement, snippet: string): PomFile {
    const base = parent === this.root ? '' : this.indentOf(parent);
    const unit = this.unit();
    const ind = base + unit;
    const body = snippet.trim().split('\n').map((l) => ind + l.replace(/^\s{0,}/, (s) => s.replace(/ {4}|\t/g, unit))).join('\n');
    if (parent.selfClosing) {
      return this.replaceRange(parent.start, parent.end, `<${parent.name}>\n${body}\n${base}</${parent.name}>`);
    }
    const before = this.text.slice(parent.innerStart, parent.innerEnd);
    const trimmedEnd = before.replace(/\s*$/, '');
    return this.replaceRange(parent.innerStart, parent.innerEnd, `${trimmedEnd}\n${body}\n${base}`);
  }

  removeElement(el: XmlElement): PomFile {
    const lineStart = this.text.lastIndexOf('\n', el.start - 1) + 1;
    const onlyWs = /^\s*$/.test(this.text.slice(lineStart, el.start));
    const nl = this.text.indexOf('\n', el.end);
    const restWs = nl >= 0 && /^\s*$/.test(this.text.slice(el.end, nl));
    if (onlyWs && restWs) return this.replaceRange(lineStart, nl + 1, '');
    return this.replaceRange(el.start, el.end, '');
  }

  /** Ensure a top-level child exists (e.g. properties, dependencies), creating it if needed. */
  ensure(name: string, under: XmlElement = this.root): { pom: PomFile; el: XmlElement } {
    const existing = child(under, name);
    if (existing) return { pom: this, el: existing };
    const next = this.appendChild(under, `<${name}>\n</${name}>`);
    const parentPath = pathTo(this.root, under);
    const newUnder = parentPath.length ? path(next.root, ...parentPath)! : next.root;
    return { pom: next, el: child(newUnder, name)! };
  }

  setProperty(name: string, value: string): PomFile {
    const props = child(this.root, 'properties');
    const existing = child(props, name);
    if (existing) return existing.text === value ? this : this.setElementText(existing, value);
    const { pom, el } = this.ensure('properties');
    return pom.appendChild(el, `<${name}>${encodeText(value)}</${name}>`);
  }

  removeProperty(name: string): PomFile {
    const el = child(child(this.root, 'properties'), name);
    return el ? this.removeElement(el) : this;
  }

  setParentVersion(version: string): PomFile {
    const v = path(this.root, 'parent', 'version');
    if (!v) throw new Error(`${this.path}: parent has no <version>`);
    return this.setElementText(v, version);
  }

  /** Set a dependency version; if the version is a ${property} defined in this POM, update the property instead. */
  setDependencyVersion(dep: PomDependency, version: string): PomFile {
    const fresh = this.findDependency(dep.groupId, dep.artifactId, dep.section);
    if (!fresh) return this;
    const raw = fresh.rawVersion;
    const prop = raw ? /^\$\{([^}]+)\}$/.exec(raw) : null;
    if (prop && this.properties()[prop[1]!] !== undefined) return this.setProperty(prop[1]!, version);
    const vEl = child(fresh.el, 'version');
    if (vEl) return this.setElementText(vEl, version);
    return this.appendChild(fresh.el, `<version>${encodeText(version)}</version>`);
  }

  removeDependencyVersion(dep: PomDependency): PomFile {
    const fresh = this.findDependency(dep.groupId, dep.artifactId, dep.section);
    const vEl = fresh ? child(fresh.el, 'version') : undefined;
    return vEl ? this.removeElement(vEl) : this;
  }

  findDependency(groupId: string, artifactId: string, section: 'dependencies' | 'dependencyManagement' = 'dependencies'): PomDependency | undefined {
    return this.dependencies(section).find((d) => d.groupId === groupId && d.artifactId === artifactId);
  }

  addDependency(dep: Coordinate & { scope?: string; type?: string; classifier?: string }, section: 'dependencies' | 'dependencyManagement' = 'dependencies'): PomFile {
    let pom: PomFile = this;
    let container: XmlElement;
    if (section === 'dependencies') ({ pom, el: container } = pom.ensure('dependencies'));
    else {
      const dm = pom.ensure('dependencyManagement');
      pom = dm.pom;
      ({ pom, el: container } = pom.ensure('dependencies', dm.el));
      container = path(pom.root, 'dependencyManagement', 'dependencies')!;
    }
    const lines = [`<groupId>${dep.groupId}</groupId>`, `<artifactId>${dep.artifactId}</artifactId>`];
    if (dep.version) lines.push(`<version>${dep.version}</version>`);
    if (dep.type) lines.push(`<type>${dep.type}</type>`);
    if (dep.classifier) lines.push(`<classifier>${dep.classifier}</classifier>`);
    if (dep.scope) lines.push(`<scope>${dep.scope}</scope>`);
    return pom.appendChild(container, `<dependency>\n${lines.map((l) => '    ' + l).join('\n')}\n</dependency>`);
  }

  removeDependency(dep: { groupId: string; artifactId: string }, section: 'dependencies' | 'dependencyManagement' = 'dependencies'): PomFile {
    const d = this.findDependency(dep.groupId, dep.artifactId, section);
    return d ? this.removeElement(d.el) : this;
  }

  setCoordinate(dep: PomDependency, to: Coordinate): PomFile {
    let pom: PomFile = this;
    const find = () => pom.findDependency(dep.groupId, dep.artifactId, dep.section)!;
    if (to.groupId !== dep.groupId) pom = pom.setElementText(child(find().el, 'groupId')!, to.groupId);
    const after = () => pom.findDependency(to.groupId, dep.artifactId, dep.section)!;
    if (to.artifactId !== dep.artifactId) pom = pom.setElementText(child(after().el, 'artifactId')!, to.artifactId);
    if (to.version) pom = pom.setDependencyVersion(pom.findDependency(to.groupId, to.artifactId, dep.section)!, to.version);
    return pom;
  }
}

function pathTo(root: XmlElement, target: XmlElement): string[] {
  if (root === target) return [];
  for (const c of root.children) {
    const sub = pathTo(c, target);
    if (c === target) return [c.name];
    if (sub.length) return [c.name, ...sub];
  }
  return [];
}

export async function loadPom(read: (rel: string) => Promise<string>, rel: string): Promise<PomFile> {
  return new PomFile(rel, await read(rel));
}
