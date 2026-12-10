import { buildReport, SbuError, type Composed, type UpgradeReport } from '@spring-upgrade/core';
import { composeServices, type ComposeOptions } from '@spring-upgrade/core/node';
import type { OptSpec } from './args.js';
import type { CliIo } from './io.js';
import type { Prompter } from './prompt.js';

/** Global options. Credentials are never accepted as arguments: use environment variables or the wizard's masked prompt. */
export const GLOBAL_OPTIONS: OptSpec[] = [
  { name: 'repo', type: 'string', alias: 'C', valueName: 'dir', description: 'project directory (default: current directory)' },
  { name: 'policy', type: 'string', valueName: 'file', description: 'policy file (default: policy.yaml, .spring-upgrade/policy.yaml)' },
  { name: 'runbook', type: 'string', valueName: 'file', description: 'runbook override (must match the registry)' },
  { name: 'knowledge', type: 'list', valueName: 'dir', description: 'knowledge directory (repeatable)' },
  { name: 'llm-settings', type: 'string', valueName: 'file', description: 'LLM settings JSON (provider/model names only, no secrets)' },
  { name: 'model-small', type: 'string', valueName: 'model', description: 'small model (must be allowed by policy)' },
  { name: 'model-default', type: 'string', valueName: 'model', description: 'default model (must be allowed by policy)' },
  { name: 'confluence-url', type: 'string', valueName: 'url', description: 'session-only Confluence base URL override' },
  { name: 'confluence-cql', type: 'string', valueName: 'cql', description: 'session-only Confluence CQL scope override' },
  { name: 'json', type: 'boolean', description: 'machine-readable output' },
  { name: 'yes', type: 'boolean', alias: 'y', description: 'confirm destructive prompts (never approvals)' },
  { name: 'by', type: 'string', valueName: 'name', description: 'decider identity for approvals (default: $SBU_DECIDER or $USER)' },
  { name: 'help', type: 'boolean', alias: 'h', description: 'show help' },
];

export type Opts = Record<string, string | boolean | string[] | undefined>;

export interface CliDeps {
  compose?: (opts: ComposeOptions) => Promise<Composed>;
  prompter?: Prompter;
  signal?: AbortSignal;
}

export interface CliContext {
  io: CliIo;
  opts: Opts;
  args: string[];
  deps: CliDeps;
  signal: AbortSignal;
  composeOptions(extra?: Partial<ComposeOptions>): ComposeOptions;
  /** Lazily composed and cached core runtime. */
  core(extra?: Partial<ComposeOptions>): Promise<Composed>;
  json: boolean;
  print(text: string): void;
  decider(): string;
}

export function composeOptionsOf(io: CliIo, opts: Opts, signal?: AbortSignal): ComposeOptions {
  const s = (k: string) => (typeof opts[k] === 'string' ? (opts[k] as string) : undefined);
  return {
    cwd: io.cwd, repoRoot: s('repo'), env: io.env, policyPath: s('policy'), runbookPath: s('runbook'),
    knowledgeDirs: Array.isArray(opts.knowledge) && opts.knowledge.length ? (opts.knowledge as string[]) : undefined,
    llmSettingsPath: s('llm-settings'), modelSmall: s('model-small'), modelDefault: s('model-default'),
    confluence: s('confluence-url') || s('confluence-cql') ? { baseUrl: s('confluence-url'), cql: s('confluence-cql') } : undefined,
    decider: s('by'), signal, logger: (m) => io.err(`warning: ${m}`),
  };
}

export function createContext(io: CliIo, opts: Opts, args: string[], deps: CliDeps, signal: AbortSignal): CliContext {
  let cached: Promise<Composed> | undefined;
  const ctx: CliContext = {
    io, opts, args, deps, signal, json: !!opts.json,
    composeOptions: (extra = {}) => ({ ...composeOptionsOf(io, opts, signal), ...extra }),
    core: (extra) => {
      if (extra) return (deps.compose ?? composeServices)(ctx.composeOptions(extra));
      cached ??= (deps.compose ?? composeServices)(ctx.composeOptions());
      return cached;
    },
    print: (t) => io.out(t),
    decider: () => (typeof opts.by === 'string' && opts.by) || io.env.SBU_DECIDER || io.env.USER || io.env.USERNAME || 'developer',
  };
  return ctx;
}

export async function currentReport(c: Composed): Promise<UpgradeReport> {
  return buildReport({ fs: c.fs, evidence: c.evidence, approvals: c.approvals, policy: c.policy, runbook: c.runbook, now: c.now });
}

/** Exact id, or a unique prefix of at least 4 characters. */
export function matchId<T>(items: T[], id: string, idOf: (t: T) => string, what: string): T {
  const exact = items.find((x) => idOf(x) === id);
  if (exact) return exact;
  if (id.length < 4) throw new SbuError('USAGE', `${what} id prefix "${id}" is too short (min 4 characters)`);
  const matches = items.filter((x) => idOf(x).startsWith(id));
  if (matches.length === 1) return matches[0]!;
  throw new SbuError('NOT_FOUND', matches.length ? `${what} prefix "${id}" is ambiguous (${matches.length} matches)` : `${what} "${id}" not found`);
}
