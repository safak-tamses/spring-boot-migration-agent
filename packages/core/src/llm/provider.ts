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

export function openAiProvider(http: HttpClient, apiKey: string, baseUrl = 'https://api.openai.com/v1'): LlmProvider {
  registerSecret(apiKey);
  return {
    name: 'openai',
    async complete(req) {
      const res = await http(`${baseUrl.replace(/\/+$/, '')}/chat/completions`, {
        method: 'POST', signal: req.signal, timeoutMs: 180000,
        headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({ model: req.model, max_tokens: req.maxTokens, messages: [{ role: 'system', content: req.system }, { role: 'user', content: req.prompt }] }),
      });
      if (res.status !== 200) throw new SbuError('LLM', `openai-compatible HTTP ${res.status}`);
      const j = JSON.parse(res.text) as { choices: { message: { content: string } }[]; usage?: { prompt_tokens: number; completion_tokens: number } };
      return { text: j.choices[0]?.message.content ?? '', inputTokens: j.usage?.prompt_tokens ?? 0, outputTokens: j.usage?.completion_tokens ?? 0 };
    },
  };
}
