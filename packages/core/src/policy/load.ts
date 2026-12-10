import { parse as parseYaml } from 'yaml';
import { SbuError } from '../errors.js';
import { hashOf, sha256 } from '../util/hash.js';
import { isExactVersion, minorOf } from '../util/version.js';
import type { LoadedPolicy, Policy } from './types.js';

export const PLACEHOLDER_RE = /^<[^>]*>$|CHANGE_?ME|^TODO\b|^REPLACE[_ ]/i;

export function isPlaceholder(v: unknown): boolean {
  return typeof v === 'string' && PLACEHOLDER_RE.test(v.trim());
}

function collectPlaceholders(value: unknown, prefix: string, out: string[]): void {
  if (isPlaceholder(value)) { out.push(prefix); return; }
  if (Array.isArray(value)) value.forEach((v, i) => collectPlaceholders(v, `${prefix}[${i}]`, out));
  else if (value && typeof value === 'object') for (const [k, v] of Object.entries(value)) collectPlaceholders(v, prefix ? `${prefix}.${k}` : k, out);
}

type Issue = string;

function obj(v: unknown): v is Record<string, unknown> { return !!v && typeof v === 'object' && !Array.isArray(v); }
function strArr(v: unknown): v is string[] { return Array.isArray(v) && v.every((x) => typeof x === 'string'); }

/** POLICY_SCHEMA: structural validation plus version/pin/URL rules. Placeholders pass here; planning rejects needed ones. */
export function validatePolicy(raw: unknown): { policy: Policy; issues: Issue[] } {
  const issues: Issue[] = [];
  if (!obj(raw)) return { policy: raw as Policy, issues: ['policy must be a YAML mapping'] };
  const p = raw as Record<string, unknown>;
  if (p.version !== 1) issues.push('version must be 1');
  const chain = p.chain;
  if (!obj(chain) || !strArr(chain.stops) || !strArr(chain.allowedTargets)) issues.push('chain.stops and chain.allowedTargets must be string lists');
  else {
    for (const s of chain.stops) if (!/^\d+\.\d+$/.test(s)) issues.push(`chain.stops: "${s}" is not a minor version (x.y)`);
    for (const t of chain.allowedTargets) if (!chain.stops.includes(t)) issues.push(`chain.allowedTargets: "${t}" is not a chain stop`);
  }
  if (!obj(p.boot) || !obj((p.boot as Record<string, unknown>).pins)) issues.push('boot.pins must be a mapping minor -> exact version');
  else for (const [minor, v] of Object.entries((p.boot as { pins: Record<string, unknown> }).pins)) {
    if (typeof v !== 'string') { issues.push(`boot.pins.${minor} must be a string`); continue; }
    if (!isPlaceholder(v) && (!isExactVersion(v) || minorOf(v) !== minor)) issues.push(`boot.pins.${minor}: "${v}" must be an exact ${minor}.x version`);
  }
  if (!obj(p.java) || !obj((p.java as Record<string, unknown>).required) || !obj((p.java as Record<string, unknown>).jdkHomes)) issues.push('java.required and java.jdkHomes must be mappings');
  else {
    for (const [minor, v] of Object.entries((p.java as { required: Record<string, unknown> }).required)) if (typeof v !== 'number') issues.push(`java.required.${minor} must be a number`);
  }
  const tools = p.tools as Record<string, unknown> | undefined;
  if (!obj(tools) || !obj(tools.rewrite) || typeof (tools.rewrite as Record<string, unknown>).plugin !== 'string' || !obj((tools.rewrite as Record<string, unknown>).recipes)) issues.push('tools.rewrite.plugin and tools.rewrite.recipes are required');
  else {
    const rw = tools.rewrite as { plugin: string; recipes: Record<string, unknown> };
    if (!isPlaceholder(rw.plugin) && !isExactVersion(rw.plugin)) issues.push(`tools.rewrite.plugin: "${rw.plugin}" must be exact`);
    for (const [key, r] of Object.entries(rw.recipes)) {
      if (!/^\d+\.\d+->\d+\.\d+$/.test(key)) issues.push(`tools.rewrite.recipes: key "${key}" must look like 3.4->3.5`);
      if (!obj(r) || typeof r.recipe !== 'string' || !strArr(r.artifacts)) { issues.push(`tools.rewrite.recipes.${key} needs recipe and artifacts`); continue; }
      for (const a of r.artifacts as string[]) {
        const parts = a.split(':');
        if (!isPlaceholder(a) && (parts.length !== 3 || !isExactVersion(parts[2]!))) issues.push(`tools.rewrite.recipes.${key}: artifact "${a}" must be g:a:exactVersion`);
      }
    }
  }
  const cloud = p.cloud as { trains?: Record<string, Record<string, unknown>> } | undefined;
  for (const [minor, t] of Object.entries(cloud?.trains ?? {})) {
    if (!obj(t) || typeof t.train !== 'string' || typeof t.version !== 'string') issues.push(`cloud.trains.${minor} needs train and version`);
    else if (!isPlaceholder(t.version) && !isExactVersion(t.version)) issues.push(`cloud.trains.${minor}.version "${t.version}" must be exact`);
  }
  const llm = p.llm as Record<string, unknown> | undefined;
  if (llm) {
    if (llm.mode !== undefined && !['off', 'suggest', 'bounded'].includes(String(llm.mode))) issues.push('llm.mode must be off|suggest|bounded');
    if (llm.provider !== undefined && !['copilot', 'local', 'anthropic', 'openai', 'none'].includes(String(llm.provider))) issues.push('llm.provider must be copilot|local|anthropic|openai|none');
    if (llm.provider === 'local' && (typeof llm.baseUrl !== 'string' || !llm.baseUrl)) issues.push('llm.baseUrl is required for provider local (e.g. http://localhost:11434/v1)');
    if (llm.allowedModels !== undefined && !strArr(llm.allowedModels)) issues.push('llm.allowedModels must be a string list');
  }
  for (const key of ['confluence', 'artifactory'] as const) {
    const s = p[key] as Record<string, unknown> | undefined;
    const url = s?.baseUrl;
    if (typeof url === 'string' && !isPlaceholder(url)) {
      try { const u = new URL(url); if (u.protocol !== 'https:' && u.hostname !== 'localhost' && u.hostname !== '127.0.0.1') issues.push(`${key}.baseUrl must use https`); }
      catch { issues.push(`${key}.baseUrl is not a valid URL`); }
    }
  }
  if (obj(p.deployment)) {
    const d = p.deployment as { environments?: unknown; ceiling?: unknown };
    if (d.environments !== undefined && !strArr(d.environments)) issues.push('deployment.environments must be a list');
    if (typeof d.ceiling === 'string' && strArr(d.environments) && !d.environments.includes(d.ceiling)) issues.push('deployment.ceiling must be one of deployment.environments');
  }
  const cr = p.changeRequest as { pattern?: unknown } | undefined;
  if (typeof cr?.pattern === 'string') { try { new RegExp(cr.pattern); } catch { issues.push('changeRequest.pattern is not a valid regular expression'); } }
  return { policy: raw as unknown as Policy, issues };
}

export function parsePolicy(text: string, path: string): LoadedPolicy {
  let raw: unknown;
  try { raw = parseYaml(text); } catch (e) { throw new SbuError('POLICY_INVALID', `${path}: YAML parse error: ${(e as Error).message}`); }
  const { policy, issues } = validatePolicy(raw);
  if (issues.length) throw new SbuError('POLICY_INVALID', `${path} is invalid:\n  - ${issues.join('\n  - ')}`, issues);
  const placeholders: string[] = [];
  collectPlaceholders(policy, '', placeholders);
  // Default when the policy has no llm section: Copilot (VS Code language models), bounded and approval-gated.
  policy.llm = policy.llm ? { mode: 'off', provider: 'none', allowedModels: [], ...policy.llm } : { mode: 'bounded', provider: 'copilot', allowedModels: ['*'] };
  policy.gateContract = { normalizeLineEndings: true, intermediateEnterpriseTolerance: false, ...policy.gateContract };
  const { llm: _l, confluence: _c, artifactory: _a, ...planRelevant } = policy;
  return { path, text, hash: sha256(text), planHash: hashOf(planRelevant), policy, placeholders };
}

/** Get a dotted policy path value, e.g. "boot.pins.3.5" (minor keys containing dots are supported). */
export function policyValue(policy: Policy, dotted: string): unknown {
  let cur: unknown = policy;
  const segs = dotted.split('.');
  for (let i = 0; i < segs.length && cur !== undefined; i++) {
    if (!obj(cur)) return undefined;
    let key = segs[i]!;
    // join numeric minor keys like "3" + "5" -> "3.5"
    while (!(key in cur) && i + 1 < segs.length) key = `${key}.${segs[++i]}`;
    cur = cur[key];
  }
  return cur;
}
