import type { ApprovalStore } from '../approvals.js';
import * as path from 'node:path';
import { BlockedError, CancelledError, SbuError, errorMessage } from '../errors.js';
import { GATE_EVALUATORS, type GateEvaluator } from '../gates/index.js';
import type { GateFacts, PomSnapshot, StepFact } from '../gates/facts.js';
import { readUserInputs } from '../inputs.js';
import { SLOT_SPECS } from '../knowledge/slots.js';
import { ENGINE_VERSION, planPhase, verifyPlanHash } from '../planner/compile.js';
import type { PlannedPhase, PlannedStep, ResolvedInputs, UpgradePlan } from '../planner/types.js';
import { bootRefOf, enterpriseParentsOf } from '../pom/boot.js';
import { ga } from '../pom/pom-file.js';
import { collectRepoFiles } from '../pom/reactor.js';
import { projectFacts } from '../registry/facts.js';
import { assertRegistry } from '../registry/index.js';
import { buildReport } from '../report/build.js';
import { writeReport } from '../report/reporter.js';
import type { PhaseId } from '../runbook/parse.js';
import { measureEnvironment } from '../steps/env.js';
import { ALL_EXECUTORS, executorMap } from '../steps/index.js';
import type { StepContext, StepExecutor, StepServices } from '../steps/context.js';
import { shortId } from '../util/hash.js';
import { commitMessage, IDENTITY_MISSING } from './git.js';
import { EMBEDDED_POLICY_SOURCE } from '../policy/embedded.js';
import { EvidenceStore } from './evidence.js';
import { LOCK_FILES, PATHS, POLICY_IGNORE, RUNTIME_DIR, RUNTIME_GITIGNORE, evidenceDir, phaseSequence } from './paths.js';
import { compareByContent } from '../steps/patch-content.js';
import { StateStore } from './state.js';
import type { DeveloperAction, EngineEvent, GateResult, PhaseState, RunResult, RunUntil, StepOutcome, StepResult } from './types.js';

export interface EngineOptions { executors?: StepExecutor[]; evaluators?: Record<string, GateEvaluator> }
export interface RunOptions { signal?: AbortSignal; onEvent?: (e: EngineEvent) => void }

const MANUAL_STEPS = new Set(['F5.4']);

/** Deterministic upgrade engine: runs the hashed plan phase by phase; never approves, pushes or skips. */
export class Engine {
  private running = false;
  private controller?: AbortController;
  private emitFn: (e: EngineEvent) => void = () => {};
  private localRepoPath?: string;
  readonly executors: Map<string, StepExecutor>;
  readonly evaluators: Map<string, GateEvaluator>;

  private constructor(readonly s: StepServices, readonly store: StateStore, opts: EngineOptions) {
    this.executors = executorMap(opts.executors ?? ALL_EXECUTORS);
    this.evaluators = new Map(Object.entries(opts.evaluators ?? GATE_EVALUATORS));
  }

  static async open(s: StepServices, opts: EngineOptions = {}): Promise<Engine> {
    const store = await StateStore.open(s.fs, s.now);
    const e = new Engine(s, store, opts);
    assertRegistry(s.runbook, s.registry, { executors: [...e.executors.keys()], evaluators: [...e.evaluators.keys()] });
    const plan = await e.plan();
    if (plan && !verifyPlanHash(plan)) throw new SbuError('PLAN_INVALID', 'upgrade-plan.lock.json hash does not match its content');
    return e;
  }

  get state() { return this.store.state; }
  get approvals(): ApprovalStore { return this.s.approvals; }

  async plan(): Promise<UpgradePlan | undefined> { return this.s.fs.readJson<UpgradePlan>(PATHS.planLock); }

  /**
   * Runs recorded before the content comparison existed compared dry-run and run by patch text only, which reports
   * differently aligned but identical edits as different. Re-check such an F3.4 result by content, from the
   * recorded dry-run patch and the F3.4 automation commit (nothing is re-run or changed in the project).
   */
  private async recompareRewrite(key: string): Promise<void> {
    const r = await this.s.evidence.result(key, 'F3.4');
    const d = r?.data as { patchEqual?: boolean; method?: string } | undefined;
    if (!r || r.status !== 'Passed' || !r.commit || !d || d.patchEqual !== false || d.method === 'content') return;
    const dry = await this.s.fs.readOptional(`${this.s.evidence.dir(key, 'F3.1')}/rewrite.patch`);
    if (dry === undefined) return;
    const names = await this.s.exec.run('git', ['diff', '--name-only', `${r.commit}^`, r.commit, '--', '.', `:(exclude,glob)${RUNTIME_DIR}/**`], { cwd: this.s.fs.root });
    if (names.code !== 0) return;
    const show = async (f: string) => { const x = await this.s.exec.run('git', ['show', `${r.commit}:${f}`], { cwd: this.s.fs.root }); return x.code === 0 ? x.stdout : undefined; };
    const cmp = await compareByContent(this.s.exec, this.s.fs.root, dry, `${r.commit}^`, show, names.stdout.split(/\r?\n/).filter(Boolean), this.s.policy.policy.gateContract?.normalizeLineEndings !== false);
    const data = { ...d, ...cmp, patchEqual: cmp.equal, recomparedAt: this.s.now().toISOString() };
    await this.s.evidence.writeResult({ ...r, data, summary: `recipe applied; dry-run ${cmp.equal ? 'matches' : 'DIFFERS FROM'} run (content comparison)` });
    await this.s.evidence.writeArtifact(key, 'F3.4', 'rewrite-run.json', data);
  }

  /** Agent commit message with the developer's work item (COMPASS-1234) first, as company hooks require. */
  private async msg(...args: Parameters<typeof commitMessage>): Promise<string> {
    const ui = await readUserInputs(this.s.fs);
    return commitMessage(args[0], args[1], args[2], args[3], args[4] ?? {}, ui.workItem);
  }

  /** The embedded policy (VS Code, or sbu init/wizard) commits only with a work item: company hooks refuse others. */
  private workItemRequired(): boolean {
    const p = this.s.policy.path.replace(/\\/g, '/');
    return p === EMBEDDED_POLICY_SOURCE || p.endsWith('.spring-upgrade/policy/policy.yaml');
  }

  /** Reasons the locked plan no longer matches its inputs (runbook/policy/knowledge/engine). */
  async staleness(plan: UpgradePlan): Promise<string[]> {
    const out: string[] = [];
    if (plan.engineVersion !== ENGINE_VERSION) out.push(`engine version ${plan.engineVersion} != ${ENGINE_VERSION}`);
    if (plan.hashes.runbook !== this.s.runbook.hash) out.push('runbook changed');
    // Plans locked before planHash existed recorded the full file hash.
    if (plan.hashes.policy !== this.s.policy.planHash && plan.hashes.policy !== this.s.policy.hash) out.push('policy changed');
    // Knowledge locked with the plan must not change; slots bound later (required before F3/F6/F7/F8) are additions, not changes.
    const parse = (h: string): string[] => { try { const v = JSON.parse(h); return Array.isArray(v) ? v : []; } catch { return []; } };
    const now = new Set(parse(this.s.knowledge.hash));
    if (parse(plan.hashes.knowledge).some((h) => !now.has(h))) out.push('approved knowledge changed');
    out.push(...this.s.knowledge.stale().map((x) => `knowledge stale: ${x}`));
    return out;
  }

  private async inputs(): Promise<ResolvedInputs | undefined> { return this.s.fs.readJson<ResolvedInputs>(PATHS.inputs); }

  /** F0 is planned from the registry until F0.8 locks the plan (re-planned as inputs get resolved). */
  async phases(): Promise<PlannedPhase[]> {
    const plan = await this.plan();
    if (plan) return plan.phases;
    const inputs = await this.inputs();
    const ui = await readUserInputs(this.s.fs);
    const pseudo = inputs ?? ({ java: {}, localStart: ui.localStart ?? { possible: true } } as unknown as ResolvedInputs);
    const ctx = { policy: this.s.policy, inputs: pseudo, knowledge: this.s.knowledge, facts: projectFacts(this.s.policy, inputs, undefined) };
    return [planPhase(ctx, this.s.runbook, this.s.registry, 'J0', 'F0')];
  }

  async sequence(): Promise<string[]> {
    const plan = await this.plan();
    return plan ? phaseSequence(plan.jumps.map((j) => j.id)) : ['J0/F0'];
  }

  /** Next pending applicable step, for status displays. */
  async next(): Promise<{ key: string; step?: PlannedStep; status: string } | undefined> {
    for (const p of await this.phases()) {
      const ps = this.state.phases[p.key];
      if (ps && ['Passed', 'NotApplicable'].includes(ps.status)) continue;
      if (!p.applicable) continue;
      const step = p.steps.find((st) => st.applicable && !['Passed', 'NotApplicable'].includes(ps?.steps[st.id]?.status ?? 'Pending'));
      return { key: p.key, step, status: ps?.status ?? 'Pending' };
    }
    return undefined;
  }

  cancel(): void { this.controller?.abort(); }

  async run(until: RunUntil = { kind: 'end' }, opts: RunOptions = {}): Promise<RunResult> {
    if (this.running) throw new SbuError('BUSY', 'a mutating run is already active in this process');
    this.running = true;
    this.controller = new AbortController();
    const onAbort = () => this.controller?.abort();
    opts.signal?.addEventListener('abort', onAbort, { once: true });
    if (opts.signal?.aborted) this.controller.abort();
    this.emitFn = opts.onEvent ?? (() => {});
    try {
      const r = await this.runLoop(until);
      this.state.outcome = r.outcome;
      await this.store.save();
      return r;
    } catch (e) {
      if (e instanceof CancelledError || this.controller.signal.aborted) return { outcome: 'cancelled', message: 'cancelled', actions: [] };
      throw e;
    } finally {
      opts.signal?.removeEventListener('abort', onAbort);
      this.running = false;
      this.controller = undefined;
    }
  }

  private emit(e: EngineEvent): void { try { this.emitFn(e); } catch { /* listener errors never break the run */ } }

  private async runLoop(until: RunUntil): Promise<RunResult> {
    const signal = this.controller!.signal;
    if (!(await this.s.git.isRepo())) throw new SbuError('GIT', `${this.s.fs.root} is not a Git repository; the engine needs Git and a clean tree`);
    let plan = await this.plan();
    if (plan) {
      const stale = await this.staleness(plan);
      if (stale.length) {
        // A plan locked by another agent version or policy cannot be continued: its steps and gates no longer match.
        // Starting over is the only way on, so it happens without a question; nothing is lost (the work branch is kept
        // as <work>-abandoned-N, the evidence is archived). Local changes must be committed or discarded first.
        const dirty = await this.s.git.dirty();
        if (dirty.length) return this.blocked('J0/F0', undefined, `the upgrade was planned by an older agent (${stale.join('; ')}) and must start over, but the working tree has changes`, [{ title: 'Start the upgrade over', reason: stale.join('; '), owner: 'developer', location: dirty.slice(0, 5).join(', '), instruction: 'Commit or discard the local changes, then run again: the agent starts over by itself (the old work branch is kept as -abandoned-N)', verification: 'the run starts at F0', blocking: true }]);
        const r = await this.startOver(`plan made by an older agent or policy: ${stale.join('; ')}`, 'agent');
        this.emit({ type: 'warning', message: `The upgrade was planned by an older agent (${stale.join('; ')}); started over from F0${r.abandonedBranch ? `, old work branch kept as ${r.abandonedBranch}` : ''}.` });
      }
    }
    for (let guard = 0; guard < 500; guard++) {
      plan = await this.plan();
      const phases = await this.phases();
      const seq = plan ? phaseSequence(plan.jumps.map((j) => j.id)) : ['J0/F0'];
      const key = seq.find((k) => !['Passed', 'NotApplicable'].includes(this.state.phases[k]?.status ?? 'Pending'));
      if (!key) return { outcome: 'complete', message: 'all phases complete', actions: [] };
      const planned = phases.find((p) => p.key === key)!;
      const ps = this.store.phase(planned);
      this.state.current = key;
      if (ps.status === 'Failed') return { outcome: 'failed', key, message: `${key} is STOPPED (${ps.blocker ?? 'gate failed twice'}); run sbu restart ${key} --reason "<why>"`, actions: [] };
      if (!planned.applicable) {
        ps.status = 'NotApplicable';
        for (const st of planned.steps) ps.steps[st.id] = { id: st.id, status: 'NotApplicable', attempts: 0, reason: st.reason };
        await this.s.evidence.writeArtifact(key, '_phase', 'not-applicable.json', { reason: planned.reason });
        await this.store.save();
        this.emit({ type: 'phase-end', key, status: 'NotApplicable' });
        continue;
      }
      const pre = ps.status === 'Pending' ? await this.startFresh(planned, ps) : await this.resumeExisting(planned, ps);
      if (pre) return pre;
      if (plan) {
        const missing = plan.slots.required.filter((r) => r.phase === planned.phase && !this.s.knowledge.bound(r.slot as never));
        if (missing.length) return this.blocked(key, undefined, `knowledge slot(s) required before ${planned.phase}: ${missing.map((m) => m.slot).join(', ')}`, missing.map((m) => ({ title: `Bind ${m.slot}`, reason: `required before ${planned.phase}`, owner: 'developer', instruction: 'Add the slot to knowledge/*.md, sbu knowledge propose, approve it, sbu knowledge lock', verification: 'sbu knowledge status', blocking: true })), ps);
      }
      const stop = await this.runSteps(key, ps, until, signal);
      if (stop) return stop;
      const gate = await this.finishPhase(key, ps);
      if (gate) return gate;
      if (until.kind === 'phase' && until.key === key) return { outcome: 'paused', key, message: `stopped after ${key} as requested`, actions: [] };
    }
    throw new SbuError('INTERNAL', 'engine loop guard exceeded');
  }

  private async blocked(key: string, step: string | undefined, message: string, actions: Omit<DeveloperAction, 'id' | 'phaseKey'>[], ps?: PhaseState): Promise<RunResult> {
    const full = actions.map((a) => ({ ...a, id: shortId(key, step ?? '', a.title), phaseKey: key, stepId: step }));
    if (ps) { ps.status = 'Blocked'; ps.blocker = message; await this.store.save(); }
    this.emit({ type: 'blocked', key, step, message });
    return { outcome: 'blocked', key, step, message, actions: full };
  }

  private async ensureRuntimeIgnore(): Promise<void> {
    const text = await this.s.fs.readOptional(PATHS.gitignore);
    if (text === undefined) await this.s.fs.write(PATHS.gitignore, RUNTIME_GITIGNORE);
    else if (!text.split(/\r?\n/).includes(POLICY_IGNORE)) await this.s.fs.write(PATHS.gitignore, `${text.replace(/\s*$/, '\n')}${POLICY_IGNORE}\n`);
  }

  private async pomSnapshot(): Promise<PomSnapshot> {
    const repo = await collectRepoFiles(this.s.fs);
    const flags = new Set<string>();
    for (const p of repo.poms) for (const m of p.text.matchAll(/--add-(?:opens|exports)[ =]([\w./=-]+)/g)) flags.add(m[1]!);
    const jvm = await this.s.fs.readOptional('.mvn/jvm.config');
    for (const m of (jvm ?? '').matchAll(/--add-(?:opens|exports)[ =]([\w./=-]+)/g)) flags.add(m[1]!);
    return {
      refs: repo.poms.map((p) => bootRefOf(p, enterpriseParentsOf(repo.poms, this.s.policy.policy.enterprise?.parents))).filter((r) => r.kind !== 'none').map((r) => ({ pom: r.pom, kind: r.kind, version: r.version, coordinate: r.coordinate, parentVersion: r.parentVersion })),
      deps: Object.fromEntries(repo.poms.map((p) => [p.path, p.dependencies().map((d) => `${ga(d)}|${d.scope ?? 'compile'}|${d.version ?? ''}`).sort()])),
      flags: [...flags].sort(),
      parents: Object.fromEntries(repo.poms.map((p) => [p.path, p.parent()?.version])),
    };
  }

  private async startFresh(planned: PlannedPhase, ps: PhaseState): Promise<RunResult | undefined> {
    const git = this.s.git;
    const key = planned.key;
    const branch = await git.currentBranch();
    if (!branch) return this.blocked(key, undefined, 'detached HEAD: check out the base branch', [{ title: 'Detached HEAD', reason: 'the engine needs a branch', owner: 'developer', instruction: 'git checkout <base-branch>', verification: 'sbu run', blocking: true }]);
    if (!(await git.identity())) return this.blocked(key, undefined, IDENTITY_MISSING, [{ title: 'Set your git identity', reason: 'agent commits carry your name and email as author and committer; servers that accept only your own commits refuse any other', owner: 'developer', instruction: 'git config --global user.name "Your Name" && git config --global user.email you@company.com', verification: 'sbu run', blocking: true }]);
    if (planned.phase === 'F0') {
      const dirty = await git.dirty();
      if (dirty.length) return this.blocked(key, undefined, `working tree is not clean (${dirty.slice(0, 5).join(', ')})`, [{ title: 'Commit or discard local changes', reason: 'the baseline must be measured on a clean tree (R12: no automatic stash)', owner: 'developer', location: dirty[0], instruction: 'Commit or discard your changes yourself, then sbu run', verification: 'git status is clean', blocking: true }]);
      this.state.baseBranch ??= branch;
      this.state.baseSha ??= await git.head();
    } else {
      const inputs = await this.inputs();
      const plan = (await this.plan())!;
      const drift = await measureEnvironment(this.s.exec, this.s.maven, this.s.policy, plan.javaReleases, this.controller!.signal);
      this.s.exec.drain();
      if (this.state.envHash && drift.envHash !== this.state.envHash) return this.blocked(key, undefined, 'environment drift since F0.1 (JDK/Maven/OS/settings changed)', [{ title: 'Environment drift', reason: `env hash ${drift.envHash.slice(0, 12)} != locked ${this.state.envHash.slice(0, 12)}`, owner: 'platform', instruction: 'Restore the locked JDK/Maven/settings environment (R11)', verification: 'sbu run', blocking: true }]);
      if (this.workItemRequired() && !(await readUserInputs(this.s.fs)).workItem) return this.blocked(key, undefined, 'no work item for the commit messages (e.g. COMPASS-1234)', [{ title: 'Set the work item', reason: 'every agent commit starts with the work item; company hooks refuse commits without it', owner: 'developer', instruction: 'Spring Upgrade: Start upgrade… asks for it, or run: sbu inputs --work-item TEAM-1234', verification: 'sbu run', blocking: true }]);
      if (!this.state.workBranch) {
        // The developer's branch name wins until the branch exists (it may be set after F0.2 resolved the inputs).
        const work = (await readUserInputs(this.s.fs)).workBranch ?? inputs?.repo.workBranch ?? `upgrade/spring-boot-${plan.target.minor}`;
        const dirty = await git.dirty();
        if (dirty.length) return this.blocked(key, undefined, `working tree is not clean (${dirty.slice(0, 5).join(', ')})`, [{ title: 'Clean the working tree', reason: 'R12', owner: 'developer', instruction: 'Commit or discard changes yourself', verification: 'git status clean', blocking: true }]);
        if (await git.branchExists(work)) return this.blocked(key, undefined, `work branch ${work} already exists`, [{ title: `Branch ${work} exists`, reason: 'the engine never reuses or overwrites an unknown branch', owner: 'developer', instruction: `Delete or rename ${work} yourself, or set another base/CR`, verification: 'sbu run', blocking: true }]);
        await git.createBranch(work, this.state.baseSha ?? 'HEAD');
        this.state.workBranch = work;
        await this.ensureRuntimeIgnore();
        await this.store.save();
        const sha = await git.commit([...LOCK_FILES.filter((f) => this.s.fs.exists(f)), RUNTIME_DIR], await this.msg('J0/F0', undefined, 'lock', `baseline locks and F0 evidence (plan ${plan.planHash.slice(0, 12)})`));
        if (sha) this.emit({ type: 'commit', key: 'J0/F0', sha, kind: 'lock', message: 'baseline locks and evidence' });
      }
      if ((await git.currentBranch()) !== this.state.workBranch) {
        if ((await git.dirty()).length) return this.blocked(key, undefined, `not on work branch ${this.state.workBranch} and the tree is dirty`, [{ title: `Switch to ${this.state.workBranch}`, reason: 'no automatic branch switch with a dirty tree', owner: 'developer', instruction: `Clean the tree and git checkout ${this.state.workBranch}`, verification: 'sbu run', blocking: true }]);
        await git.checkout(this.state.workBranch);
      }
      const dirty = await git.dirty();
      if (dirty.length) return this.blocked(key, undefined, `working tree must be clean at the ${key} boundary (${dirty.slice(0, 5).join(', ')})`, [{ title: 'Clean tree at phase boundary', reason: 'R12', owner: 'developer', instruction: 'Commit or discard changes yourself, then sbu run', verification: 'git status clean', blocking: true }]);
    }
    ps.startSha = await git.head();
    ps.pomSnapshot = (await this.pomSnapshot()) as unknown as Record<string, unknown>;
    ps.status = 'Running';
    ps.startedAt = this.s.now().toISOString();
    await this.store.save();
    this.emit({ type: 'phase-start', key, title: planned.title });
    return undefined;
  }

  private async resumeExisting(planned: PlannedPhase, ps: PhaseState): Promise<RunResult | undefined> {
    const git = this.s.git;
    const key = planned.key;
    if (this.state.workBranch && planned.phase !== 'F0' && (await git.currentBranch()) !== this.state.workBranch) {
      if ((await git.dirty()).length) return this.blocked(key, undefined, `not on work branch ${this.state.workBranch}`, [{ title: `Switch to ${this.state.workBranch}`, reason: 'resume needs the work branch', owner: 'developer', instruction: `git checkout ${this.state.workBranch}`, verification: 'sbu run', blocking: true }]);
      await git.checkout(this.state.workBranch);
    }
    for (const st of planned.steps) {
      const s = ps.steps[st.id];
      const pending = s?.commitPending;
      if (!s || !pending) continue;
      try {
        const sha = await git.commit('all', pending.message);
        if (sha) this.emit({ type: 'commit', key, sha, kind: pending.kind as never, message: `${st.id} (commit retried)` });
        const prev = await this.s.evidence.result(key, st.id);
        if (prev) await this.s.evidence.writeResult({ ...prev, status: 'Passed', commit: sha, summary: prev.summary.replace(/ — changes kept, but the git commit failed: .*$/, '') });
        s.status = 'Passed';
        s.summary = prev?.summary.replace(/ — changes kept, but the git commit failed: .*$/, '') ?? s.summary;
        s.commitPending = undefined;
        await this.store.save();
      } catch (e) {
        s.commitPending = { ...pending, error: errorMessage(e) };
        await this.store.save();
        return this.blocked(key, st.id, `the commit of ${st.id} still fails: ${errorMessage(e)}`, [{ title: `Commit of ${st.id} failed`, reason: errorMessage(e), owner: 'developer', instruction: 'Fix the git problem named above, then sbu run (only the commit is retried)', verification: 'sbu run', blocking: true }]);
      }
    }
    const dirty = await git.dirty();
    const interrupted = Object.values(ps.steps).filter((s) => s.status === 'Running' || s.status === 'Cancelled');
    if (ps.status === 'Fixing') {
      await this.recompareRewrite(key);
      if (dirty.length) {
        const sha = await git.commit('all', await this.msg(key, undefined, 'manual', `developer fix after gate failure (${dirty.length} file(s))`));
        if (sha) this.emit({ type: 'commit', key, sha, kind: 'manual', message: 'developer fix after gate failure' });
      }
      for (const st of planned.steps) {
        const s = ps.steps[st.id]!;
        if (st.remeasure && st.applicable && s.status === 'Passed') { s.status = 'Pending'; await this.s.evidence.clearStep(key, st.id); }
      }
    } else if (dirty.length) {
      const blockedStep = planned.steps.find((st) => ps.steps[st.id]?.status === 'Blocked');
      const allowed = blockedStep && MANUAL_STEPS.has(blockedStep.id);
      if (!allowed) {
        const mut = interrupted.find((s) => planned.steps.find((p) => p.id === s.id)?.mutating);
        return this.blocked(key, mut?.id, mut ? `step ${mut.id} was interrupted and left uncommitted changes` : `unexpected uncommitted changes: ${dirty.slice(0, 5).join(', ')}`, [{ title: mut ? `Interrupted ${mut.id}` : 'Uncommitted changes', reason: 'partial work is never treated as successful', owner: 'developer', location: dirty[0], instruction: 'Review the changes; run sbu recover to discard them (asks for confirmation), or discard them yourself', verification: 'git status clean, then sbu run', blocking: true }]);
      }
    }
    for (const s of interrupted) s.status = 'Pending';
    ps.status = 'Running';
    ps.blocker = undefined;
    await this.store.save();
    this.emit({ type: 'phase-start', key, title: `${planned.title} (resumed)` });
    return undefined;
  }

  private async runSteps(key: string, ps: PhaseState, until: RunUntil, signal: AbortSignal): Promise<RunResult | undefined> {
    const count = (await this.phases()).find((p) => p.key === key)!.steps.length;
    for (let i = 0; i < count; i++) {
      // re-plan each step: F0 args depend on inputs resolved by F0.2
      const planned = (await this.phases()).find((p) => p.key === key)!;
      const step = planned.steps[i]!;
      const st = ps.steps[step.id] ?? (ps.steps[step.id] = { id: step.id, status: 'Pending', attempts: 0 });
      if (st.status === 'Passed' || st.status === 'NotApplicable') continue;
      if (!step.applicable) {
        st.status = 'NotApplicable';
        st.reason = step.reason;
        await this.s.evidence.writeResult({ id: step.id, phaseKey: key, status: 'NotApplicable', summary: step.reason ?? 'not applicable', actions: [], artifacts: [], commands: [], startedAt: this.s.now().toISOString(), finishedAt: this.s.now().toISOString(), durationMs: 0, attempt: 0 });
        await this.store.save();
        this.emit({ type: 'step-end', key, step: step.id, status: 'NotApplicable', summary: step.reason ?? '' });
        continue;
      }
      if (signal.aborted) throw new CancelledError();
      const r = await this.executeStep(planned, step, ps, signal);
      if (r.status === 'Cancelled') { ps.status = 'Running'; await this.store.save(); return { outcome: 'cancelled', key, step: step.id, message: `cancelled during ${step.id}`, actions: [] }; }
      if (r.status === 'Blocked') { ps.status = 'Blocked'; ps.blocker = `${step.id}: ${r.summary}`; await this.store.save(); this.emit({ type: 'blocked', key, step: step.id, message: r.summary }); return { outcome: 'blocked', key, step: step.id, message: `${step.id}: ${r.summary}`, actions: r.actions }; }
      if (r.status === 'Failed') { ps.status = 'Blocked'; ps.blocker = `${step.id} failed: ${r.summary}`; await this.store.save(); return { outcome: 'failed', key, step: step.id, message: `${step.id} failed: ${r.summary}`, actions: r.actions.length ? r.actions : [{ id: shortId(key, step.id, 'failed'), phaseKey: key, stepId: step.id, title: `${step.id} failed`, reason: r.summary, owner: 'developer', instruction: 'Inspect the step evidence/log, fix the cause and run sbu run (the step re-executes)', verification: `${step.id} passes`, blocking: true }] }; }
      if (until.kind === 'next') return { outcome: 'paused', key, step: step.id, message: `paused after ${step.id}`, actions: [] };
    }
    return undefined;
  }

  async localRepo(): Promise<string> {
    if (this.localRepoPath) return this.localRepoPath;
    const r = await this.s.maven.run(['help:evaluate', '-Dexpression=settings.localRepository', '-q', '-DforceStdout'], { timeoutMs: 300000 });
    const out = r.stdout.trim().split('\n').pop()?.trim();
    const { homedir } = await import('node:os');
    this.localRepoPath = r.code === 0 && out && !out.startsWith('[') ? out : `${homedir()}/.m2/repository`;
    return this.localRepoPath;
  }

  private async executeStep(planned: PlannedPhase, step: PlannedStep, ps: PhaseState, signal: AbortSignal): Promise<StepResult> {
    const key = planned.key;
    const st = ps.steps[step.id]!;
    const exec = this.executors.get(step.id);
    if (!exec) throw new SbuError('REGISTRY_MISMATCH', `no executor for ${step.id}`);
    st.status = 'Running';
    st.attempts++;
    st.startedAt = this.s.now().toISOString();
    await this.store.save();
    await this.s.evidence.clearStep(key, step.id);
    this.emit({ type: 'step-start', key, step: step.id, title: step.title });
    this.s.exec.drain();
    const started = Date.now();
    const before = (await this.s.git.dirty()).sort().join('\n');
    const artifacts: string[] = [];
    const plan = await this.plan();
    const jump = plan?.jumps.find((j) => j.id === planned.jump);
    const repo = await collectRepoFiles(this.s.fs).catch(() => undefined);
    const ctx: StepContext = {
      ...this.s, key, jumpId: planned.jump, phase: planned.phase as PhaseId, step, args: step.args, plan, jump,
      userInputs: await readUserInputs(this.s.fs), inputs: await this.inputs(), state: this.state, phaseState: ps, modules: repo?.modules ?? [''],
      signal, emit: (e) => this.emit(e),
      artifact: async (name, value) => { const p = await this.s.evidence.writeArtifact(key, step.id, name, value); artifacts.push(p); return p; },
      log: (name, text) => this.s.evidence.writeLog(key, step.id, name, text),
      stepData: async (id, k = key) => { const r = await this.s.evidence.result(k, id); return r?.status === 'Passed' ? (r.data as never) : undefined; },
      localRepo: () => this.localRepo(),
    };
    let outcome: StepOutcome;
    let cancelled = false;
    try {
      outcome = await exec.run(ctx);
    } catch (e) {
      if (e instanceof CancelledError || signal.aborted) { cancelled = true; outcome = { status: 'Failed', summary: 'cancelled' }; }
      else if (e instanceof BlockedError) outcome = { status: 'Blocked', summary: e.message, actions: e.actions.map((a) => ({ title: a, reason: e.message, owner: 'developer', instruction: a, verification: 'sbu run', blocking: true })) };
      else outcome = { status: 'Failed', summary: errorMessage(e) };
    }
    let commit: string | undefined;
    if (!cancelled && outcome.status === 'Passed') {
      const missing = step.expected.filter((f) => !this.s.fs.exists(`${evidenceDir(key, step.id)}/${f}`));
      if (missing.length) outcome = { status: 'Failed', summary: `expected evidence missing (R6): ${missing.join(', ')}`, data: outcome.data };
    }
    const after = (await this.s.git.dirty()).sort().join('\n');
    if (!cancelled && !step.mutating && after !== before && outcome.status === 'Passed') outcome = { status: 'Failed', summary: 'read-only step changed the working tree', data: outcome.data };
    if (!cancelled && outcome.status === 'Passed' && after && (step.mutating || outcome.commitKind)) {
      const kind = outcome.commitKind ?? 'automation';
      const message = await this.msg(key, step.id, kind, outcome.summary.slice(0, 80));
      try {
        commit = await this.s.git.commit('all', message);
        if (commit) this.emit({ type: 'commit', key, sha: commit, kind, message: outcome.summary });
      } catch (e) {
        // The step's work is done and kept on disk; only the checkpoint is missing. Resume retries the commit.
        const error = errorMessage(e);
        st.commitPending = { kind, message, error };
        outcome = { ...outcome, status: 'Blocked', summary: `${outcome.summary} — changes kept, but the git commit failed: ${error}`, actions: [{ title: `Commit of ${step.id} failed`, reason: error, owner: 'developer', instruction: 'Fix the git problem named above (or nothing, if it was transient); sbu run retries only the commit', verification: 'sbu run', blocking: true }] };
      }
    }
    const actions: DeveloperAction[] = (outcome.actions ?? []).map((a) => ({ ...a, id: shortId(key, step.id, a.title), phaseKey: key, stepId: step.id }));
    const result: StepResult = {
      id: step.id, phaseKey: key, status: cancelled ? 'Cancelled' : outcome.status, summary: outcome.summary, data: outcome.data, actions,
      artifacts, commands: this.s.exec.drain().map((c) => ({ command: c.command, args: c.args, code: c.code, timedOut: c.timedOut, durationMs: c.durationMs })),
      startedAt: st.startedAt!, finishedAt: this.s.now().toISOString(), durationMs: Date.now() - started, commit, attempt: st.attempts,
    };
    await this.s.evidence.writeResult(result);
    st.status = result.status;
    st.summary = outcome.summary;
    st.finishedAt = result.finishedAt;
    await this.store.save();
    this.emit({ type: 'step-end', key, step: step.id, status: result.status, summary: outcome.summary });
    return result;
  }

  async gateFacts(key: string, ps: PhaseState): Promise<GateFacts> {
    const planned = (await this.phases()).find((p) => p.key === key)!;
    const plan = await this.plan();
    const steps: Record<string, StepFact> = {};
    for (const st of planned.steps) {
      const r = await this.s.evidence.result(key, st.id);
      const files: Record<string, unknown> = {};
      for (const f of await this.s.evidence.artifacts(key, st.id)) {
        if (!f.endsWith('.json')) { files[f] = true; continue; }
        try { files[f] = await this.s.fs.readJson(`${evidenceDir(key, st.id)}/${f}`); } catch { files[f] = true; }
      }
      steps[st.id] = { status: r?.status ?? (st.applicable ? 'Pending' : 'NotApplicable'), data: r?.data, files, commit: r?.commit };
    }
    const baselineBuild = await this.s.evidence.result('J0/F0', 'F0.5');
    const jump = plan?.jumps.find((j) => j.id === planned.jump);
    const ent = this.s.knowledge.get<{ parent?: { ga: string; pins?: Record<string, string> }; libraries?: Record<string, Record<string, string>>; groups?: string[] }>('ENT_LIB_PINS', { from: jump?.from, to: jump?.to });
    const inputs = await this.inputs();
    await this.s.approvals.reload();
    const dirty = await this.s.git.dirty();
    const planLockText = await this.s.fs.readOptional(PATHS.planLock);
    const locked = planLockText ? (JSON.parse(planLockText) as UpgradePlan) : undefined;
    return {
      key, phase: planned.phase, jumpId: planned.jump, jump, planPhase: planned, plan, steps,
      expect: {
        allowedFlags: this.s.policy.policy.dependencies?.allowedJvmFlags ?? [], localStart: !!inputs?.localStart.possible, enterprise: inputs?.boot.source === 'enterprise-parent', final: !!jump?.final,
        intermediateEnterpriseTolerance: !!this.s.policy.policy.gateContract?.intermediateEnterpriseTolerance, corporateGroups: [...new Set([...(this.s.policy.policy.enterprise?.groups ?? []), ...(ent?.groups ?? [])])],
        corporate: ent ? { parent: ent.parent?.ga, parentPin: jump ? ent.parent?.pins?.[jump.to] : undefined, sourceParentPin: jump ? ent.parent?.pins?.[jump.from] : undefined, libraries: Object.fromEntries(Object.entries(ent.libraries ?? {}).filter(([, v]) => jump && v[jump.to]).map(([k, v]) => [k, v[jump!.to]!])) } : undefined,
        slotsRequiredAtF0: SLOT_SPECS.filter((s) => s.requirement.kind === 'phase' && s.requirement.phase === 'F0').map((s) => s.id).concat(inputs?.boot.source === 'enterprise-parent' ? ['ENT_LIB_PINS'] : []),
      },
      baseline: { build: baselineBuild?.data?.build as never, tests: baselineBuild?.data?.tests as never },
      tree: { clean: dirty.length === 0, dirty },
      commits: ps.startSha ? await this.s.git.commitsSince(ps.startSha) : [],
      pom: { start: ps.pomSnapshot as unknown as PomSnapshot | undefined, now: await this.pomSnapshot() },
      planLock: { exists: !!locked, hashValid: !!locked && verifyPlanHash(locked), hash: locked?.planHash },
      envJson: this.s.fs.exists(`${evidenceDir('J0/F0', 'F0.1')}/env.json`),
      approvals: this.s.approvals.list(),
      slotsBound: SLOT_SPECS.filter((s) => this.s.knowledge.bound(s.id)).map((s) => s.id),
      treeHash: await this.s.git.treeHash().catch(() => undefined),
    };
  }

  private async finishPhase(key: string, ps: PhaseState): Promise<RunResult | undefined> {
    const planned = (await this.phases()).find((p) => p.key === key)!;
    const facts = await this.gateFacts(key, ps);
    const attempt = ps.gateAttempts.length + 1;
    const results: GateResult[] = planned.gates.map((g) => {
      if (!g.applicable) return { id: g.id, status: 'NotApplicable', rationale: g.reason ?? 'not applicable' };
      const ev = this.evaluators.get(g.id);
      if (!ev) return { id: g.id, status: 'Fail', rationale: 'no evaluator registered' };
      try { return ev(facts); } catch (e) { return { id: g.id, status: 'Fail', rationale: `evaluator error: ${errorMessage(e)}` }; }
    });
    await this.s.fs.writeJson(`${evidenceDir(key)}/facts-${attempt}.json`, facts);
    await this.s.fs.writeJson(`${evidenceDir(key)}/gate-${attempt}.json`, { attempt, results });
    const passed = results.every((r) => r.status !== 'Fail');
    ps.gateAttempts.push({ attempt, at: this.s.now().toISOString(), passed, results });
    for (const r of results) this.emit({ type: 'gate', key, result: r, attempt });
    const failedGates = results.filter((r) => r.status === 'Fail');
    if (passed) {
      ps.status = 'Passed';
      ps.finishedAt = this.s.now().toISOString();
      ps.blocker = undefined;
      await this.store.save();
      await this.refreshReport();
      if (this.state.workBranch && (await this.s.git.currentBranch()) === this.state.workBranch) {
        await this.ensureRuntimeIgnore();
        const sha = await this.s.git.commit([RUNTIME_DIR], await this.msg(key, undefined, 'evidence', `phase evidence (gates passed, attempt ${attempt})`));
        if (sha) this.emit({ type: 'commit', key, sha, kind: 'evidence', message: 'phase evidence' });
      }
      this.emit({ type: 'phase-end', key, status: 'Passed' });
      return undefined;
    }
    const actions = failedGates.map((g) => ({ id: shortId(key, g.id, String(attempt)), phaseKey: key, title: `Gate ${g.id} failed`, reason: g.rationale, owner: 'developer', instruction: attempt === 1 && planned.phase !== 'F0' ? 'Fix the cause in the working tree (leave it uncommitted) and run sbu run; a second failure STOPs and rolls the phase back' : `Investigate, then sbu restart ${key} --reason "<why>"`, verification: `${g.id} passes`, blocking: true }));
    if (planned.phase === 'F0') {
      ps.status = 'Failed';
      ps.blocker = `baseline STOP: ${failedGates.map((g) => g.id).join(', ')}`;
      await this.store.save();
      await this.refreshReport();
      this.emit({ type: 'phase-end', key, status: 'Failed' });
      return { outcome: 'failed', key, message: `baseline gate failure (STOP): ${failedGates.map((g) => `${g.id}: ${g.rationale}`).join('; ')}`, actions };
    }
    if (attempt === 1) {
      ps.status = 'Fixing';
      ps.blocker = `gate failure: ${failedGates.map((g) => g.id).join(', ')}`;
      await this.store.save();
      await this.refreshReport();
      this.emit({ type: 'phase-end', key, status: 'Fixing' });
      return { outcome: 'blocked', key, message: `gates failed (attempt 1, phase is Fixing): ${failedGates.map((g) => `${g.id}: ${g.rationale}`).join('; ')}`, actions };
    }
    // second failure: STOP, keep attempted changes on a failed branch, roll back to the phase boundary
    const failedBranch = `${this.state.workBranch}-failed-${key.replace('/', '-')}-${attempt}`;
    const head = await this.s.git.head();
    await this.s.git.branchAt(failedBranch, head);
    await this.s.evidence.archive(key, `failed-${attempt}`);
    const approvalsSnapshot = this.s.approvals.list();
    await this.s.git.resetHard(ps.startSha!);
    await this.s.fs.writeJson(PATHS.approvals, { approvals: approvalsSnapshot });
    await this.s.approvals.reload();
    ps.status = 'Failed';
    ps.failedBranch = failedBranch;
    ps.blocker = `STOP after ${attempt} gate failures: ${failedGates.map((g) => g.id).join(', ')}`;
    await this.store.save();
    await this.refreshReport();
    this.emit({ type: 'phase-end', key, status: 'Failed' });
    return { outcome: 'failed', key, message: `STOP: gates failed twice; work branch rolled back to ${ps.startSha!.slice(0, 8)}, attempted changes kept on ${failedBranch}`, actions };
  }

  async refreshReport(): Promise<void> {
    try {
      const r = await buildReport({ fs: this.s.fs, evidence: this.s.evidence, approvals: this.s.approvals, policy: this.s.policy, runbook: this.s.runbook, now: this.s.now });
      await writeReport(this.s.fs, r);
    } catch (e) { this.emit({ type: 'warning', message: `report not refreshed: ${errorMessage(e)}` }); }
  }

  /** Re-open a Failed phase with a reason; evidence is archived and phase approvals must be decided again. */
  async restartPhase(key: string, reason: string, by: string): Promise<void> {
    if (!reason.trim()) throw new SbuError('INPUT_INVALID', 'a restart reason is required');
    const ps = this.state.phases[key];
    if (!ps) throw new SbuError('NOT_FOUND', `phase ${key} has no state`);
    if (ps.status !== 'Failed') throw new SbuError('STATE', `only a Failed phase can be restarted (${key} is ${ps.status})`);
    if (key === 'J0/F0' && this.state.workBranch) throw new SbuError('STATE', 'F0 cannot be restarted after the work branch was opened');
    await this.s.evidence.archive(key, `restart-${ps.restarts.length + 1}`);
    await this.s.approvals.archive(`${key}/`);
    if (key === 'J0/F0') for (const f of [PATHS.planLock, PATHS.inputs, PATHS.policyLock]) await this.s.fs.remove(f);
    const restarts = [...ps.restarts, { at: this.s.now().toISOString(), reason, by }];
    delete this.state.phases[key];
    const planned = (await this.phases()).find((p) => p.key === key)!;
    const fresh = this.store.phase(planned);
    fresh.restarts = restarts;
    await this.store.save();
  }

  /**
   * Start the whole upgrade over from F0 (for example after correcting knowledge or policy the plan was locked with).
   * Nothing is deleted: the work branch is renamed to <work>-abandoned-N, run evidence, state, locks and run
   * approvals move to .spring-upgrade/archive/start-over-N; knowledge, its approvals, policy and inputs stay.
   */
  async startOver(reason: string, by: string): Promise<{ abandonedBranch?: string; archive: string }> {
    if (reason.trim().length < 5) throw new SbuError('INPUT_INVALID', 'a reason is required to start over');
    const git = this.s.git;
    const dirty = await git.dirty();
    if (dirty.length) throw new SbuError('STATE', `commit or discard local changes first (${dirty.slice(0, 5).join(', ')})`);
    const n = ((await this.s.fs.readJson<{ at: string }[]>(`${RUNTIME_DIR}/start-over.json`)) ?? []).length + 1;
    const archive = `${PATHS.archive}/start-over-${n}`;
    let abandonedBranch: string | undefined;
    const work = this.state.workBranch;
    if (work && (await git.branchExists(work))) {
      const base = this.state.baseBranch;
      if (!base || !(await git.branchExists(base))) throw new SbuError('STATE', `base branch ${base ?? '?'} not found; check it out yourself, then start over`);
      if ((await git.currentBranch()) === work) {
        // Runtime files committed on the work branch (locks, knowledge, approvals) disappear when the base branch is
        // checked out; keep a copy and put back whatever the checkout removed.
        const { promises: p } = await import('node:fs');
        const root = this.s.fs.abs(RUNTIME_DIR);
        const files = this.s.fs.exists(RUNTIME_DIR) ? (await p.readdir(root, { recursive: true, withFileTypes: true })).filter((d) => d.isFile()).map((d) => path.join(d.parentPath, d.name)) : [];
        const saved = new Map<string, Buffer>();
        for (const f of files) saved.set(f, await p.readFile(f));
        // Only runtime files can differ here (dirty() above excludes them and is empty); they were saved just now.
        await git.checkout(base, { force: true });
        for (const [f, buf] of saved) { try { await p.access(f); } catch { await p.mkdir(path.dirname(f), { recursive: true }); await p.writeFile(f, buf); } }
      }
      abandonedBranch = `${work}-abandoned-${n}`;
      await git.renameBranch(work, abandonedBranch);
    }
    const { promises } = await import('node:fs');
    await promises.mkdir(this.s.fs.abs(archive), { recursive: true });
    const move = async (rel: string) => {
      if (!this.s.fs.exists(rel)) return;
      const from = this.s.fs.abs(rel);
      const to = this.s.fs.abs(`${archive}/${rel.split('/').pop()}`);
      try { await promises.rename(from, to); } catch {
        // Windows file locks: copy, then remove what can be removed.
        await promises.cp(from, to, { recursive: true });
        await promises.rm(from, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => undefined);
      }
    };
    for (const rel of [`${RUNTIME_DIR}/evidence`, PATHS.state, PATHS.planLock, PATHS.inputs, PATHS.policyLock, PATHS.reportJson, PATHS.reportMd]) await move(rel);
    if (this.s.fs.exists(PATHS.approvals)) await promises.copyFile(this.s.fs.abs(PATHS.approvals), this.s.fs.abs(`${archive}/approvals.json`));
    await this.s.approvals.archive('J');
    const log = [...((await this.s.fs.readJson<unknown[]>(`${RUNTIME_DIR}/start-over.json`)) ?? []), { at: this.s.now().toISOString(), by, reason, abandonedBranch, archive }];
    await this.s.fs.writeJson(`${RUNTIME_DIR}/start-over.json`, log);
    this.store.state = { version: 1, phases: {}, updatedAt: this.s.now().toISOString() } as never;
    return { abandonedBranch, archive };
  }

  /** Discard uncommitted changes of an interrupted mutating step on the work branch (caller must confirm). */
  async recover(): Promise<string[]> {
    const key = this.state.current;
    if (!key || key === 'J0/F0') throw new SbuError('STATE', 'recover is not allowed during the read-only baseline (F0)');
    if (!this.state.workBranch || (await this.s.git.currentBranch()) !== this.state.workBranch) throw new SbuError('STATE', 'recover only works on the work branch');
    const dirty = await this.s.git.dirty();
    await this.s.git.resetHard('HEAD');
    await this.s.git.cleanUntracked(dirty.filter((d) => this.s.fs.exists(d)));
    const ps = this.state.phases[key];
    if (ps) for (const s of Object.values(ps.steps)) if (s.status === 'Running' || s.status === 'Cancelled') s.status = 'Pending';
    await this.store.save();
    return dirty;
  }
}

export const EXIT_CODES: Record<RunResult['outcome'], number> = { complete: 0, paused: 0, blocked: 2, failed: 3, cancelled: 130 };
