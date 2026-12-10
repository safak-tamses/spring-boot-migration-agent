import type { Credentials } from '../http.js';
import { isPlaceholder } from '../policy/load.js';
import type { Policy } from '../policy/types.js';
import { registerSecret } from '../util/redact.js';

export const CONFLUENCE_ENV = { token: 'SBU_CONFLUENCE_TOKEN', username: 'SBU_CONFLUENCE_USER' } as const;

export interface ConfluenceConfig { baseUrl: string; cql: string; runbookPageId?: string; promptsPageId?: string; credentials?: Credentials; credentialSource: 'session' | 'env' | 'none' | 'disabled' }

/** undefined = read env, object = use for this session only, null = disabled. Never persisted. */
export function confluenceConfig(policy: Policy, env: Record<string, string | undefined>, override: { baseUrl?: string; cql?: string } = {}, creds?: Credentials | null): ConfluenceConfig | undefined {
  const baseUrl = override.baseUrl ?? policy.confluence?.baseUrl;
  const cql = override.cql ?? policy.confluence?.cql;
  if (!baseUrl || !cql || isPlaceholder(baseUrl) || isPlaceholder(cql)) return undefined;
  new URL(baseUrl);
  if (creds === null) return { baseUrl, cql, credentialSource: 'disabled' };
  let credentials: Credentials | undefined;
  let credentialSource: ConfluenceConfig['credentialSource'] = 'none';
  if (creds) { credentials = creds; credentialSource = 'session'; }
  else if (env[CONFLUENCE_ENV.token]) { credentials = { token: env[CONFLUENCE_ENV.token], username: env[CONFLUENCE_ENV.username] }; credentialSource = 'env'; }
  registerSecret(credentials?.token);
  registerSecret(credentials?.password);
  return { baseUrl: baseUrl.replace(/\/+$/, ''), cql, runbookPageId: policy.confluence?.runbookPageId, promptsPageId: policy.confluence?.promptsPageId, credentials, credentialSource };
}
