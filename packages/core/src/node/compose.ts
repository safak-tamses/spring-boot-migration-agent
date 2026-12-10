import { existsSync, readFileSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { ApprovalStore } from '../approvals.js';
import { artifactoryConfig, VersionCatalog, type ArtifactoryConfig } from '../artifactory/catalog.js';
import { confluenceConfig, type ConfluenceConfig } from '../confluence/config.js';
import { fetchSpecialPage, syncConfluence, type SyncMode, type SyncResult } from '../confluence/sync.js';
import { Engine, type EngineOptions } from '../engine/engine.js';
import { EvidenceStore } from '../engine/evidence.js';
import { GitOps } from '../engine/git.js';
import { SbuError, errorMessage } from '../errors.js';
import { Exec, NodeProcessRunner, type ProcessRunner } from '../exec.js';
import { fetchHttp, type Credentials, type HttpClient } from '../http.js';
import { DEFAULT_KNOWLEDGE_DIRS, KNOWLEDGE_LOCK, KnowledgeSession, type KnowledgeLock } from '../knowledge/session.js';
import { KnowledgeView } from '../knowledge/view.js';
import { ModelSelection } from '../llm/models.js';
import { anthropicProvider, BRIDGE_ENV, bridgeProvider, LLM_ENV, openAiProvider, preferredModel, type LlmProvider } from '../llm/provider.js';
import { LlmRecordStore } from '../llm/records.js';
import { SlotRunner } from '../llm/slot-runner.js';
import { loadPolicyFile, locatePolicy } from '../policy/locate.js';
import type { LoadedPolicy } from '../policy/types.js';
import { defaultRegistry, checkRegistry, type Registry } from '../registry/index.js';
import { EMBEDDED_RUNBOOK, EMBEDDED_RUNBOOK_SOURCE } from '../runbook/embedded.js';
import { parseRunbook, type Runbook } from '../runbook/parse.js';
import { Maven } from '../steps/maven.js';
import type { StepServices } from '../steps/context.js';
import { NodeFileSystem } from '../util/fs.js';
import { NodeAppRunner, type AppRunner } from './app.js';

export interface ComposeOptions {
  repoRoot?: string;
  cwd?: string;
  env?: Record<string, string | undefined>;
  policyPath?: string;
  runbookPath?: string;
  knowledgeDirs?: string[];
  /** JSON file with provider/model names only; secrets are rejected. */
  llmSettingsPath?: string;
  modelSmall?: string;
  modelDefault?: string;
  confluence?: { baseUrl?: string; cql?: string };
  artifactory?: { baseUrl?: string; repository?: string };
  /** undefined: read env; object: this session only (never persisted); null: disabled. */
  confluenceCredentials?: Credentials | null;
  artifactoryCredentials?: Credentials | null;
  llmProvider?: LlmProvider;
  /** VS Code language models when composed inside the extension (policy provider copilot). */
  copilotProvider?: LlmProvider;
  /** Continue without a model for this session (slots are skipped); never overrides llm.mode. */
  llmDisabled?: boolean;
  http?: HttpClient;
  processRunner?: ProcessRunner;
  appRunner?: AppRunner;
  now?: () => Date;
  decider?: string;
  signal?: AbortSignal;
  logger?: (message: string) => void;
}

export interface Composed extends StepServices {
  root: string;
  confluence?: ConfluenceConfig;
  artifactory?: ArtifactoryConfig;
  knowledgeSession: KnowledgeSession;
  knowledgeDirs: string[];
  provider?: LlmProvider;
  warnings: string[];
  options: ComposeOptions;
}

export interface LlmSettingsFile { provider?: 'copilot' | 'local' | 'anthropic' | 'openai' | 'none'; small?: string; default?: string; baseUrl?: string }

export function readLlmSettings(file: string | undefined): LlmSettingsFile {
  if (!file) return {};
  if (!existsSync(file)) throw new SbuError('NOT_FOUND', `LLM settings file not found: ${file}`);
  const json = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
  const secretKeys = Object.keys(json).filter((k) => /key|token|secret|password|credential/i.test(k));
  if (secretKeys.length) throw new SbuError('CREDENTIALS', `${file} must not contain secrets (${secretKeys.join(', ')}); use environment variables`);
  return json as LlmSettingsFile;
}

function selectRunbook(opts: ComposeOptions, root: string, registry: Registry, warnings: string[]): Runbook {
  if (opts.runbookPath) {
    const p = path.resolve(root, opts.runbookPath);
    const rb = parseRunbook(readFileSync(p, 'utf8'), p);
    const parity = checkRegistry(rb, registry);
    if (!parity.ok) throw new SbuError('REGISTRY_MISMATCH', `runbook ${p} does not match the registry:\n  - ${parity.problems.join('\n  - ')}`);
    return rb;
  }
  void warnings;
  return parseRunbook(EMBEDDED_RUNBOOK, EMBEDDED_RUNBOOK_SOURCE);
}

export function buildProvider(policy: LoadedPolicy, settings: LlmSettingsFile, env: Record<string, string | undefined>, http: HttpClient, warnings: string[], copilot?: LlmProvider): LlmProvider | undefined {
  const llm = policy.policy.llm ?? {};
  const name = settings.provider ?? llm.provider ?? 'none';
  if (llm.mode === 'off' || name === 'none') return undefined;
  const baseUrl = settings.baseUrl ?? llm.baseUrl;
  const keyFrom = (...names: (string | undefined)[]) => names.map((n) => (n ? env[n] : undefined)).find(Boolean);
  if (name === 'copilot') {
    if (copilot) return copilot;
    const url = env[BRIDGE_ENV.url];
    const token = env[BRIDGE_ENV.token];
    if (!url || !token) { warnings.push('LLM provider copilot needs VS Code: start the wizard from the Spring Upgrade extension (or use provider local); model slots are skipped'); return undefined; }
    return bridgeProvider(http, url, token);
  }
  if (name === 'local') {
    if (!baseUrl) { warnings.push('LLM provider local needs llm.baseUrl; model slots are skipped'); return undefined; }
    return openAiProvider(http, keyFrom(llm.apiKeyEnv, LLM_ENV.generic), baseUrl, 'local');
  }
  if (name === 'anthropic') {
    const key = keyFrom(llm.apiKeyEnv, LLM_ENV.anthropic, LLM_ENV.generic);
    if (!key) { warnings.push(`LLM provider anthropic configured but ${llm.apiKeyEnv ?? LLM_ENV.anthropic} is not set; model slots are skipped`); return undefined; }
    return anthropicProvider(http, key, baseUrl);
  }
  const key = keyFrom(llm.apiKeyEnv, LLM_ENV.openai, LLM_ENV.generic);
  if (!key) { warnings.push(`LLM provider openai configured but ${llm.apiKeyEnv ?? LLM_ENV.openai} is not set; model slots are skipped`); return undefined; }
  return openAiProvider(http, key, baseUrl);
}

/** Compose the core runtime for one repository. Credentials passed here live only in memory. */
export async function composeServices(opts: ComposeOptions = {}): Promise<Composed> {
  const env = opts.env ?? process.env;
  const cwd = opts.cwd ?? process.cwd();
  const root = path.resolve(cwd, opts.repoRoot ?? '.');
  if (!existsSync(root)) throw new SbuError('NOT_FOUND', `project directory not found: ${root}`);
  const warnings: string[] = [];
  const fs = new NodeFileSystem(root);
  const policy = loadPolicyFile(locatePolicy(root, opts.policyPath));
  const registry = defaultRegistry();
  const http = opts.http ?? fetchHttp;
  let runbook = selectRunbook(opts, root, registry, warnings);
  const runner = opts.processRunner ?? new NodeProcessRunner();
  const exec = new Exec(runner, root);
  const git = new GitOps(exec, root);
  const maven = new Maven(exec, fs, policy, fs.exists('mvnw') || fs.exists('mvnw.cmd'));
  const approvals = await ApprovalStore.open(fs, opts.now);
  const knowledgeDirs = opts.knowledgeDirs ?? DEFAULT_KNOWLEDGE_DIRS;
  const knowledgeSession = new KnowledgeSession(fs, approvals, knowledgeDirs, opts.now);
  const lock = await fs.readJson<KnowledgeLock>(KNOWLEDGE_LOCK);
  const knowledge = new KnowledgeView(lock, await knowledgeSession.sources());
  const settings = readLlmSettings(opts.llmSettingsPath ?? env.SBU_LLM_SETTINGS);
  let models = ModelSelection.fromPolicy(policy.policy, { small: opts.modelSmall ?? env.SBU_MODEL_SMALL ?? settings.small, default: opts.modelDefault ?? env.SBU_MODEL_DEFAULT ?? settings.default });
  const provider = opts.llmDisabled ? undefined : opts.llmProvider ?? buildProvider(policy, settings, env, http, warnings, opts.copilotProvider);
  // No model named (typical for Copilot/local): use the preferred allowed model the provider offers.
  if (provider?.catalogue && !models.model('small') && policy.policy.llm?.mode !== 'off') {
    try {
      const allowed = policy.policy.llm?.allowedModels ?? [];
      const pick = preferredModel((await provider.catalogue()).filter((m) => ModelSelection.isAllowed(m, allowed)));
      if (pick) models = new ModelSelection(pick, pick, allowed);
      else warnings.push(`no model offered by ${provider.name} is allowed by llm.allowedModels`);
    } catch (e) { warnings.push(`model list from ${provider.name} unavailable: ${(e as Error).message}`); }
  }
  const records = new LlmRecordStore(fs);
  const llm = new SlotRunner(policy.policy.llm?.mode ?? 'off', provider, models, records, { replayOnly: policy.policy.llm?.replayOnly, maxCallsPerPhase: policy.policy.llm?.budget?.maxCallsPerPhase, maxTokensPerRun: policy.policy.llm?.budget?.maxTokensPerRun, now: opts.now });
  const confluence = confluenceConfig(policy.policy, env, opts.confluence, opts.confluenceCredentials);
  const settingsXmlPath = path.join(os.homedir(), '.m2', 'settings.xml');
  const artifactory = artifactoryConfig(policy.policy, env, opts.artifactory, opts.artifactoryCredentials, existsSync(settingsXmlPath) ? readFileSync(settingsXmlPath, 'utf8') : undefined);
  if (!opts.runbookPath && confluence?.runbookPageId && confluence.credentials) {
    try {
      const rb = parseRunbook(await fetchSpecialPage(http, confluence, confluence.runbookPageId, opts.signal), `confluence:${confluence.runbookPageId}`);
      const parity = checkRegistry(rb, registry);
      if (parity.ok) runbook = rb; else warnings.push(`Confluence runbook ignored: registry mismatch (${parity.problems.length} problem(s))`);
    } catch (e) { warnings.push(`Confluence runbook unavailable, using embedded runbook: ${errorMessage(e)}`); }
  }
  const catalog = await VersionCatalog.open(fs, http, artifactory);
  const evidence = new EvidenceStore(fs);
  for (const w of warnings) opts.logger?.(w);
  return {
    root, policy, fs, exec, git, maven, app: opts.appRunner ?? new NodeAppRunner(), evidence, approvals, llm, records, knowledge, http, catalog, runbook, registry,
    decider: opts.decider ?? env.SBU_DECIDER ?? env.USER ?? env.USERNAME ?? 'developer', env, now: opts.now ?? (() => new Date()),
    confluence, artifactory, knowledgeSession, knowledgeDirs, provider, warnings, options: opts,
  };
}

export async function openCatalog(c: Composed): Promise<VersionCatalog> { return VersionCatalog.open(c.fs, c.http, c.artifactory); }

/** Durable Confluence sync (writes the cache). Never approves knowledge. */
export async function syncKnowledge(c: Composed, mode: SyncMode, opts: { signal?: AbortSignal; progress?: (m: string) => void } = {}): Promise<SyncResult> {
  return syncConfluence(c.fs, c.http, c.confluence, mode, opts);
}

export function openKnowledgeSession(c: Composed): KnowledgeSession { return c.knowledgeSession; }

export async function openEngine(c: Composed, opts: EngineOptions = {}): Promise<Engine> { return Engine.open(c, opts); }

/** Small/default tiers and an optional provider catalogue; never invents a model list. */
export async function describeModels(c: Composed): Promise<{ mode: string; provider: string; small?: string; default?: string; allowed: string[]; catalogue?: string[]; replayOnly: boolean }> {
  const d = c.llm.describe();
  let catalogue: string[] | undefined;
  if (c.provider?.catalogue) { try { catalogue = (await c.provider.catalogue()).filter((m) => ModelSelection.isAllowed(m, c.policy.policy.llm?.allowedModels ?? [])); } catch { catalogue = undefined; } }
  return { ...d, allowed: c.policy.policy.llm?.allowedModels ?? [], catalogue };
}
