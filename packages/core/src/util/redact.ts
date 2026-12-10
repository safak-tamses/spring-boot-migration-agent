/** Redaction applied before anything is recorded, logged or sent to a model. */
const PATTERNS: RegExp[] = [
  /(authorization\s*[:=]\s*)(bearer|basic)?\s*[A-Za-z0-9._~+/=-]{8,}/gi,
  /((?:api[_-]?key|token|secret|password|passwd|pwd)["']?\s*[:=]\s*["']?)[^\s"',;]{4,}/gi,
  /(<password>)[^<]+(<\/password>)/gi,
  /\b(sk-[A-Za-z0-9_-]{16,})\b/g,
  /\b(AKIA[0-9A-Z]{16})\b/g,
  /\b(ghp_[A-Za-z0-9]{20,})\b/g,
  /\b(eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})\b/g,
];

const known = new Set<string>();

/** Register in-memory secret values (tokens from prompts/env) so they are always masked. */
export function registerSecret(value: string | undefined | null): void {
  if (value && value.length >= 4) known.add(value);
}

export function redact(text: string): string {
  let out = text;
  for (const secret of known) out = out.split(secret).join('***');
  out = out.replace(PATTERNS[0]!, '$1***');
  out = out.replace(PATTERNS[1]!, '$1***');
  out = out.replace(PATTERNS[2]!, '$1***$2');
  for (const p of PATTERNS.slice(3)) out = out.replace(p, '***');
  return out;
}

export function redactDeep<T>(value: T): T {
  if (typeof value === 'string') return redact(value) as T;
  if (Array.isArray(value)) return value.map(redactDeep) as T;
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = /password|token|secret|apikey|api_key|credential/i.test(k) && typeof v === 'string' ? '***' : redactDeep(v);
    }
    return out as T;
  }
  return value;
}
