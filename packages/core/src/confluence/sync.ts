import { SbuError } from '../errors.js';
import { authHeader, type HttpClient } from '../http.js';
import type { NodeFileSystem } from '../util/fs.js';
import { sha256 } from '../util/hash.js';
import type { ConfluenceConfig } from './config.js';

export const CONFLUENCE_CACHE = '.spring-upgrade/cache/confluence';
export type SyncMode = 'auto' | 'refresh';
export interface SyncResult { status: 'synced' | 'cached' | 'needs-token' | 'unconfigured' | 'disabled' | 'stale-cache'; pages: number; warnings: string[]; scopeHash?: string }
export interface PageSummary { id: string; title: string; version?: number }
interface Manifest { scopeHash: string; syncedAt: string; pages: { id: string; title: string; version?: number; file: string; hash: string }[] }

export const scopeHashOf = (c: ConfluenceConfig) => sha256(`${c.baseUrl}\n${c.cql}`);

/** Convert Confluence storage format to markdown; code macros titled "slot: X [scope: Y]" become knowledge blocks. */
export function storageToMarkdown(title: string, storage: string): string {
  const out: string[] = [`# ${title}`, ''];
  let rest = storage;
  const macro = /<ac:structured-macro[^>]*ac:name="code"[^>]*>([\s\S]*?)<\/ac:structured-macro>/g;
  rest = rest.replace(macro, (_m, inner: string) => {
    const t = /<ac:parameter ac:name="title">([^<]*)<\/ac:parameter>/.exec(inner)?.[1] ?? '';
    const body = /<!\[CDATA\[([\s\S]*?)\]\]>/.exec(inner)?.[1] ?? '';
    const slot = /slot:\s*([A-Z_]+)/.exec(t)?.[1];
    const scope = /scope:\s*([\d.>-]+)/.exec(t)?.[1];
    if (slot) return `\n<!-- slot: ${slot} -->\n${scope ? `<!-- scope: ${scope} -->\n` : ''}\`\`\`json\n${body.trim()}\n\`\`\`\n`;
    return `\n\`\`\`\n${body}\n\`\`\`\n`;
  });
  rest = rest.replace(/<h(\d)[^>]*>([\s\S]*?)<\/h\1>/g, (_m, n: string, t: string) => `\n${'#'.repeat(Number(n) + 1)} ${t.replace(/<[^>]+>/g, '')}\n`)
    .replace(/<li[^>]*>/g, '\n- ').replace(/<br\s*\/?>/g, '\n').replace(/<\/p>/g, '\n\n')
    .replace(/<(?!!--)[^>]+>/g, '').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"');
  out.push(rest.replace(/\n{3,}/g, '\n\n').trim(), '');
  return out.join('\n');
}

async function search(http: HttpClient, cfg: ConfluenceConfig, expand: boolean, signal?: AbortSignal): Promise<{ id: string; title: string; version?: { number: number }; body?: { storage?: { value: string } } }[]> {
  const results: { id: string; title: string; version?: { number: number }; body?: { storage?: { value: string } } }[] = [];
  let start = 0;
  for (let page = 0; page < 20; page++) {
    const url = `${cfg.baseUrl}/rest/api/content/search?cql=${encodeURIComponent(cfg.cql)}&limit=50&start=${start}${expand ? '&expand=body.storage,version' : '&expand=version'}`;
    const res = await http(url, { headers: { Accept: 'application/json', ...authHeader(cfg.credentials) }, signal });
    if (res.status === 401 || res.status === 403) throw new SbuError('CREDENTIALS', `Confluence rejected the credentials (HTTP ${res.status})`);
    if (res.status !== 200) throw new SbuError('SERVICE', `Confluence search failed (HTTP ${res.status})`);
    const json = JSON.parse(res.text) as { results: typeof results; size: number };
    results.push(...json.results);
    if (json.results.length < 50) break;
    start += 50;
  }
  return results;
}

/** Read-only preview: lists pages in scope without writing anything. */
export async function previewConfluence(http: HttpClient, cfg: ConfluenceConfig, signal?: AbortSignal, opts: { withText?: boolean } = {}): Promise<(PageSummary & { text?: string })[]> {
  if (!cfg.credentials) throw new SbuError('CREDENTIALS', 'Confluence token missing');
  // withText: page bodies as Markdown, in memory only (nothing is cached or written).
  return (await search(http, cfg, !!opts.withText, signal)).map((r) => ({ id: r.id, title: r.title, version: r.version?.number, ...(opts.withText ? { text: storageToMarkdown(r.title, r.body?.storage?.value ?? '') } : {}) }));
}

export async function cacheManifest(fs: NodeFileSystem): Promise<Manifest | undefined> {
  return fs.readJson<Manifest>(`${CONFLUENCE_CACHE}/manifest.json`);
}

/** Durable sync (writes the cache). Synced pages become knowledge *sources*, not approved knowledge. */
export async function syncConfluence(fs: NodeFileSystem, http: HttpClient, cfg: ConfluenceConfig | undefined, mode: SyncMode, opts: { signal?: AbortSignal; progress?: (m: string) => void } = {}): Promise<SyncResult> {
  if (!cfg) return { status: 'unconfigured', pages: 0, warnings: [] };
  if (cfg.credentialSource === 'disabled') return { status: 'disabled', pages: 0, warnings: [] };
  const scopeHash = scopeHashOf(cfg);
  const manifest = await cacheManifest(fs);
  const cacheValid = manifest?.scopeHash === scopeHash;
  if (mode === 'auto' && cacheValid) return { status: 'cached', pages: manifest!.pages.length, warnings: [], scopeHash };
  if (!cfg.credentials) {
    if (cacheValid) return { status: 'stale-cache', pages: manifest!.pages.length, warnings: ['Confluence token missing; using the existing cache'], scopeHash };
    return { status: 'needs-token', pages: 0, warnings: ['Confluence token missing (set SBU_CONFLUENCE_TOKEN)'], scopeHash };
  }
  const pages = await search(http, cfg, true, opts.signal);
  await fs.remove(`${CONFLUENCE_CACHE}/pages`);
  const entries: Manifest['pages'] = [];
  for (const p of pages) {
    const md = storageToMarkdown(p.title, p.body?.storage?.value ?? '');
    const file = `${CONFLUENCE_CACHE}/pages/${p.id}.md`;
    await fs.write(file, md);
    entries.push({ id: p.id, title: p.title, version: p.version?.number, file, hash: sha256(md) });
    opts.progress?.(`synced ${p.title}`);
  }
  await fs.writeJson(`${CONFLUENCE_CACHE}/manifest.json`, { scopeHash, syncedAt: new Date().toISOString(), pages: entries } satisfies Manifest);
  return { status: 'synced', pages: entries.length, warnings: [], scopeHash };
}

/** Fetch a special page (runbook/prompts) body as markdown. */
export async function fetchSpecialPage(http: HttpClient, cfg: ConfluenceConfig, pageId: string, signal?: AbortSignal): Promise<string> {
  const res = await http(`${cfg.baseUrl}/rest/api/content/${encodeURIComponent(pageId)}?expand=body.storage`, { headers: { Accept: 'application/json', ...authHeader(cfg.credentials) }, signal });
  if (res.status !== 200) throw new SbuError('SERVICE', `Confluence page ${pageId} unavailable (HTTP ${res.status})`);
  const json = JSON.parse(res.text) as { title: string; body: { storage: { value: string } } };
  const code = /<!\[CDATA\[([\s\S]*?)\]\]>/.exec(json.body.storage.value)?.[1];
  return code ?? storageToMarkdown(json.title, json.body.storage.value);
}
