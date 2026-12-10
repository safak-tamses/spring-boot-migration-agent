import { SbuError } from '../errors.js';
import { authHeader, type Credentials, type HttpClient } from '../http.js';
import { isPlaceholder } from '../policy/load.js';
import type { Policy } from '../policy/types.js';
import type { NodeFileSystem } from '../util/fs.js';
import { compareVersions, minorOf } from '../util/version.js';
import { registerSecret } from '../util/redact.js';

export const ARTIFACTORY_CACHE = '.spring-upgrade/cache/artifactory.json';
export const ARTIFACTORY_ENV = { token: 'SBU_ARTIFACTORY_TOKEN', username: 'SBU_ARTIFACTORY_USER' } as const;

export interface ArtifactoryConfig { baseUrl: string; repository: string; credentials?: Credentials; credentialSource: 'session' | 'env' | 'settings.xml' | 'none' | 'disabled' }
export interface CatalogEntry { versions: string[]; latest?: string; fetchedAt: string }
interface CacheFile { scope: string; entries: Record<string, CatalogEntry> }
export type Availability = 'available' | 'missing' | 'unknown';

/** Read Maven settings.xml server credentials matching the repository id (never logged). */
export function settingsCredentials(settingsXml: string | undefined, serverId: string): Credentials | undefined {
  if (!settingsXml) return undefined;
  const re = /<server>([\s\S]*?)<\/server>/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(settingsXml))) {
    const id = /<id>([^<]+)<\/id>/.exec(m[1]!)?.[1]?.trim();
    if (id !== serverId) continue;
    const username = /<username>([^<]+)<\/username>/.exec(m[1]!)?.[1]?.trim();
    const password = /<password>([^<]+)<\/password>/.exec(m[1]!)?.[1]?.trim();
    if (password && !password.startsWith('{')) return { username, password };
  }
  return undefined;
}

export function artifactoryConfig(policy: Policy, env: Record<string, string | undefined>, override: { baseUrl?: string; repository?: string } = {}, creds?: Credentials | null, settingsXml?: string): ArtifactoryConfig | undefined {
  const baseUrl = override.baseUrl ?? policy.artifactory?.baseUrl;
  const repository = override.repository ?? policy.artifactory?.repository;
  if (!baseUrl || !repository || isPlaceholder(baseUrl) || isPlaceholder(repository)) return undefined;
  new URL(baseUrl);
  const base = { baseUrl: baseUrl.replace(/\/+$/, ''), repository };
  if (creds === null) return { ...base, credentialSource: 'disabled' };
  let out: ArtifactoryConfig;
  if (creds) out = { ...base, credentials: creds, credentialSource: 'session' };
  else if (env[ARTIFACTORY_ENV.token]) out = { ...base, credentials: { token: env[ARTIFACTORY_ENV.token], username: env[ARTIFACTORY_ENV.username] }, credentialSource: 'env' };
  else {
    const s = settingsCredentials(settingsXml, repository);
    out = s ? { ...base, credentials: s, credentialSource: 'settings.xml' } : { ...base, credentialSource: 'none' };
  }
  registerSecret(out.credentials?.token);
  registerSecret(out.credentials?.password);
  return out;
}

/** Cached BOM version catalogue. Availability information only: it never changes a policy pin. */
export class VersionCatalog {
  private cache: CacheFile;
  private dirty = false;
  private constructor(private readonly fs: NodeFileSystem, private readonly http: HttpClient, readonly config: ArtifactoryConfig | undefined, cache: CacheFile | undefined) {
    const scope = config ? `${config.baseUrl}/${config.repository}` : 'none';
    this.cache = cache && cache.scope === scope ? cache : { scope, entries: {} };
  }

  static async open(fs: NodeFileSystem, http: HttpClient, config: ArtifactoryConfig | undefined): Promise<VersionCatalog> {
    return new VersionCatalog(fs, http, config, await fs.readJson<CacheFile>(ARTIFACTORY_CACHE));
  }

  get configured(): boolean { return !!this.config && this.config.credentialSource !== 'disabled'; }

  cached(gaKey: string): CatalogEntry | undefined { return this.cache.entries[gaKey]; }

  async get(gaKey: string, opts: { refresh?: boolean; signal?: AbortSignal } = {}): Promise<CatalogEntry | undefined> {
    const hit = this.cache.entries[gaKey];
    if (hit && !opts.refresh) return hit;
    if (!this.configured) return hit;
    const [g, a] = gaKey.split(':');
    const url = `${this.config!.baseUrl}/${this.config!.repository}/${g!.replace(/\./g, '/')}/${a}/maven-metadata.xml`;
    const res = await this.http(url, { headers: authHeader(this.config!.credentials), signal: opts.signal });
    if (res.status === 404) { const e = { versions: [], fetchedAt: new Date().toISOString() }; this.cache.entries[gaKey] = e; this.dirty = true; return e; }
    if (res.status === 401 || res.status === 403) throw new SbuError('CREDENTIALS', `Artifactory rejected the credentials (HTTP ${res.status})`);
    if (res.status !== 200) throw new SbuError('SERVICE', `Artifactory metadata for ${gaKey} unavailable (HTTP ${res.status})`);
    const versions = [...res.text.matchAll(/<version>([^<]+)<\/version>/g)].map((m) => m[1]!.trim()).sort(compareVersions);
    const latest = /<release>([^<]+)<\/release>/.exec(res.text)?.[1] ?? versions[versions.length - 1];
    const entry = { versions, latest, fetchedAt: new Date().toISOString() };
    this.cache.entries[gaKey] = entry;
    this.dirty = true;
    return entry;
  }

  private artifactUrl(gaKey: string, version: string, file: string): string {
    const [g, a] = gaKey.split(':');
    return `${this.config!.baseUrl}/${this.config!.repository}/${g!.replace(/\./g, '/')}/${a}/${version}/${file}`;
  }

  /**
   * The POM of one exact version, fetched directly (repository metadata of remote/virtual repositories often
   * lists only cached versions). SNAPSHOTs resolve their timestamped file through the version's metadata.
   */
  async pom(gaKey: string, version: string, opts: { signal?: AbortSignal } = {}): Promise<string | undefined> {
    if (!this.configured) return undefined;
    const a = gaKey.split(':')[1]!;
    const headers = authHeader(this.config!.credentials);
    let file = `${a}-${version}.pom`;
    if (/-SNAPSHOT$/i.test(version)) {
      const meta = await this.http(this.artifactUrl(gaKey, version, 'maven-metadata.xml'), { headers, signal: opts.signal });
      if (meta.status === 200) {
        const ts = /<timestamp>([^<]+)<\/timestamp>/.exec(meta.text)?.[1];
        const bn = /<buildNumber>([^<]+)<\/buildNumber>/.exec(meta.text)?.[1];
        if (ts && bn) file = `${a}-${version.replace(/-SNAPSHOT$/i, '')}-${ts}-${bn}.pom`;
      }
    }
    const res = await this.http(this.artifactUrl(gaKey, version, file), { headers, signal: opts.signal });
    if (res.status === 401 || res.status === 403) throw new SbuError('CREDENTIALS', `Artifactory rejected the credentials (HTTP ${res.status})`);
    return res.status === 200 ? res.text : undefined;
  }

  /** Whether an exact version exists (direct POM lookup); 'unknown' without Artifactory or on errors. */
  async exists(gaKey: string, version: string, opts: { signal?: AbortSignal } = {}): Promise<Availability> {
    if (!this.configured) return 'unknown';
    try { return (await this.pom(gaKey, version, opts)) !== undefined ? 'available' : 'missing'; } catch { return 'unknown'; }
  }

  async availability(gaKey: string, version: string, opts: { signal?: AbortSignal } = {}): Promise<Availability> {
    try {
      const e = await this.get(gaKey, opts);
      if (!e) return 'unknown';
      return e.versions.includes(version) ? 'available' : 'missing';
    } catch { return 'unknown'; }
  }

  patchesOf(gaKey: string, minor: string): string[] {
    return (this.cache.entries[gaKey]?.versions ?? []).filter((v) => minorOf(v) === minor && !/SNAPSHOT/i.test(v));
  }

  /** Persist only when dirty (callers decide when durable writes are allowed). */
  async save(): Promise<void> {
    if (!this.dirty) return;
    await this.fs.writeJson(ARTIFACTORY_CACHE, this.cache);
    this.dirty = false;
  }
}
