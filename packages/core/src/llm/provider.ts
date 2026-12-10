import { SbuError } from '../errors.js';
import type { HttpClient } from '../http.js';
import { registerSecret } from '../util/redact.js';

export interface LlmRequest { model: string; system: string; prompt: string; maxTokens: number; signal?: AbortSignal }
export interface LlmResponse { text: string; inputTokens: number; outputTokens: number }
export interface LlmProvider {
  readonly name: string;
  complete(req: LlmRequest): Promise<LlmResponse>;
  /** Optional model catalogue; when absent only configured tier names are shown. */
  catalogue?(): Promise<string[]>;
}

export const LLM_ENV = { anthropic: 'ANTHROPIC_API_KEY', openai: 'OPENAI_API_KEY', generic: 'SBU_LLM_API_KEY' } as const;

export function anthropicProvider(http: HttpClient, apiKey: string, baseUrl = 'https://api.anthropic.com'): LlmProvider {
  registerSecret(apiKey);
  return {
    name: 'anthropic',
    async complete(req) {
      const res = await http(`${baseUrl.replace(/\/+$/, '')}/v1/messages`, {
        method: 'POST', signal: req.signal, timeoutMs: 180000,
        headers: { 'content-type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
        body: JSON.stringify({ model: req.model, max_tokens: req.maxTokens, system: req.system, messages: [{ role: 'user', content: req.prompt }] }),
      });
      if (res.status !== 200) throw new SbuError('LLM', `anthropic HTTP ${res.status}`);
      const j = JSON.parse(res.text) as { content: { type: string; text?: string }[]; usage: { input_tokens: number; output_tokens: number } };
      return { text: j.content.filter((c) => c.type === 'text').map((c) => c.text).join(''), inputTokens: j.usage.input_tokens, outputTokens: j.usage.output_tokens };
    },
  };
}

/** OpenAI chat-completions API; also any compatible endpoint (Ollama, LM Studio, vLLM, gateways). The key is optional for local endpoints. */
export function openAiProvider(http: HttpClient, apiKey: string | undefined, baseUrl = 'https://api.openai.com/v1', name = 'openai'): LlmProvider {
  if (apiKey) registerSecret(apiKey);
  const base = baseUrl.replace(/\/+$/, '');
  const auth: Record<string, string> = apiKey ? { authorization: `Bearer ${apiKey}` } : {};
  return {
    name,
    async catalogue() {
      const res = await http(`${base}/models`, { headers: auth, timeoutMs: 15000 });
      if (res.status !== 200) return [];
      return ((JSON.parse(res.text) as { data?: { id: string }[] }).data ?? []).map((m) => m.id);
    },
    async complete(req) {
      const res = await http(`${base}/chat/completions`, {
        method: 'POST', signal: req.signal, timeoutMs: 600000,
        headers: { 'content-type': 'application/json', ...auth },
        body: JSON.stringify({ model: req.model, max_tokens: req.maxTokens, messages: [{ role: 'system', content: req.system }, { role: 'user', content: req.prompt }] }),
      });
      if (res.status !== 200) throw new SbuError('LLM', `openai-compatible HTTP ${res.status}`);
      const j = JSON.parse(res.text) as { choices: { message: { content: string } }[]; usage?: { prompt_tokens: number; completion_tokens: number } };
      return { text: j.choices[0]?.message.content ?? '', inputTokens: j.usage?.prompt_tokens ?? 0, outputTokens: j.usage?.completion_tokens ?? 0 };
    },
  };
}

/**
 * VS Code language models (GitHub Copilot) reached through the Spring Upgrade extension: the extension opens a
 * loopback bridge for the terminal wizard and passes its URL and a one-time bearer token in the environment.
 */
export const BRIDGE_ENV = { url: 'SBU_BRIDGE_URL', token: 'SBU_BRIDGE_TOKEN' } as const;

export function bridgeProvider(http: HttpClient, url: string, token: string): LlmProvider {
  registerSecret(token);
  const base = url.replace(/\/+$/, '');
  const headers = { 'content-type': 'application/json', authorization: `Bearer ${token}` };
  return {
    name: 'copilot',
    async catalogue() {
      const res = await http(`${base}/lm/models`, { headers, timeoutMs: 30000 });
      if (res.status !== 200) throw new SbuError('LLM', `VS Code model bridge HTTP ${res.status}`);
      return (JSON.parse(res.text) as { models: string[] }).models;
    },
    async complete(req) {
      const res = await http(`${base}/lm/complete`, { method: 'POST', headers, signal: req.signal, timeoutMs: 600000, body: JSON.stringify({ model: req.model, system: req.system, prompt: req.prompt, maxTokens: req.maxTokens }) });
      if (res.status !== 200) throw new SbuError('LLM', `VS Code model bridge HTTP ${res.status}: ${res.text.slice(0, 200)}`);
      return JSON.parse(res.text) as LlmResponse;
    },
  };
}

/** Preferred default among Copilot models when the policy names none. */
export function preferredModel(models: string[]): string | undefined {
  const order = [/gpt-4\.1/i, /claude.*sonnet/i, /gpt-4o(?!-mini)/i, /gpt-5/i, /gemini.*pro/i, /./];
  for (const re of order) { const m = models.find((x) => re.test(x)); if (m) return m; }
  return undefined;
}
