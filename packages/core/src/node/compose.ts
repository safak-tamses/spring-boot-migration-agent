import { existsSync, readFileSync } from 'node:fs';
import * as path from 'node:path';
import { ApprovalStore } from '../approvals.js';
import { Engine, type EngineOptions } from '../engine/engine.js';
import { EvidenceStore } from '../engine/evidence.js';
import { GitOps } from '../engine/git.js';
import { SbuError } from '../errors.js';
import { Exec, NodeProcessRunner, type ProcessRunner } from '../exec.js';
import { fetchHttp, type HttpClient } from '../http.js';
import { DEFAULT_KNOWLEDGE_DIRS, KNOWLEDGE_LOCK, KnowledgeSession, type KnowledgeLock } from '../knowledge/session.js';
import { KnowledgeView } from '../knowledge/view.js';
import { PATHS } from '../engine/paths.js';
import type { ResolvedInputs } from '../planner/types.js';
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
  /** An in-memory policy (the VS Code extension's embedded one); wins over policyPath and the project files. */
  policy?: LoadedPolicy;
  runbookPath?: string;
  knowledgeDirs?: string[];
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
  knowledgeSession: KnowledgeSession;
  knowledgeDirs: string[];
  warnings: string[];
  options: ComposeOptions;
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

/** Compose the core runtime for one repository. Credentials passed here live only in memory. */
export async function composeServices(opts: ComposeOptions = {}): Promise<Composed> {
  const env = opts.env ?? process.env;
  const cwd = opts.cwd ?? process.cwd();
  const root = path.resolve(cwd, opts.repoRoot ?? '.');
  if (!existsSync(root)) throw new SbuError('NOT_FOUND', `project directory not found: ${root}`);
  const warnings: string[] = [];
  const fs = new NodeFileSystem(root);
  const policy = opts.policy ?? loadPolicyFile(locatePolicy(root, opts.policyPath));
  const registry = defaultRegistry();
  const http = opts.http ?? fetchHttp;
  const runbook = selectRunbook(opts, root, registry, warnings);
  const runner = opts.processRunner ?? new NodeProcessRunner();
  const exec = new Exec(runner, root);
  const git = new GitOps(exec, root);
  const maven = new Maven(exec, fs, policy, fs.exists('mvnw') || fs.exists('mvnw.cmd'));
  const approvals = await ApprovalStore.open(fs, opts.now);
  const knowledgeDirs = opts.knowledgeDirs ?? DEFAULT_KNOWLEDGE_DIRS;
  const knowledgeSession = new KnowledgeSession(fs, approvals, knowledgeDirs, opts.now);
  const lock = await fs.readJson<KnowledgeLock>(KNOWLEDGE_LOCK);
  const knowledge = new KnowledgeView(lock, await knowledgeSession.sources(), KnowledgeView.policyBindings(policy.policy.knowledge));
  // Company parent pins F0.2 derived from the project (no external source) stay bound in later runs.
  const resolved = await fs.readJson<ResolvedInputs>(PATHS.inputs).catch(() => undefined);
  if (resolved?.enterprise?.derived) knowledge.derive('ENT_LIB_PINS', resolved.enterprise.derived);
  const evidence = new EvidenceStore(fs);
  for (const w of warnings) opts.logger?.(w);
  return {
    root, policy, fs, exec, git, maven, app: opts.appRunner ?? new NodeAppRunner(), evidence, approvals, knowledge, http, runbook, registry,
    decider: opts.decider ?? env.SBU_DECIDER ?? env.USER ?? env.USERNAME ?? 'developer', env, now: opts.now ?? (() => new Date()),
    knowledgeSession, knowledgeDirs, warnings, options: opts,
  };
}

export function openKnowledgeSession(c: Composed): KnowledgeSession { return c.knowledgeSession; }

export async function openEngine(c: Composed, opts: EngineOptions = {}): Promise<Engine> { return Engine.open(c, opts); }
