import { SbuError } from './errors.js';

export interface HttpResponse { status: number; text: string }
export type HttpClient = (url: string, init: { headers?: Record<string, string>; method?: string; body?: string; signal?: AbortSignal; timeoutMs?: number }) => Promise<HttpResponse>;

export const fetchHttp: HttpClient = async (url, init) => {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), init.timeoutMs ?? 30000);
  const onAbort = () => ctrl.abort();
  init.signal?.addEventListener('abort', onAbort, { once: true });
  try {
    const res = await fetch(url, { method: init.method ?? 'GET', headers: init.headers, body: init.body, signal: ctrl.signal });
    return { status: res.status, text: await res.text() };
  } catch (e) {
    if (init.signal?.aborted) throw new SbuError('CANCELLED', 'cancelled');
    throw new SbuError('SERVICE', `request to ${new URL(url).host} failed: ${(e as Error).message}`);
  } finally {
    clearTimeout(timer);
    init.signal?.removeEventListener('abort', onAbort);
  }
};

export interface Credentials { token?: string; username?: string; password?: string }

export function authHeader(c: Credentials | undefined): Record<string, string> {
  if (!c) return {};
  if (c.username && (c.password || c.token)) return { Authorization: `Basic ${Buffer.from(`${c.username}:${c.password ?? c.token}`).toString('base64')}` };
  if (c.token) return { Authorization: `Bearer ${c.token}` };
  return {};
}
