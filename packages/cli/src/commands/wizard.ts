import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import {
  artifactoryConfig, ARTIFACTORY_ENV, buildReport, cacheManifest, CancelledError, collectRepoFiles, confluenceConfig, CONFLUENCE_ENV, deriveJumps,
  EXIT_CODES, GATE_CONTRACT_VERSION, ga, isPlaceholder, javaReleaseOf, loadPolicyFile, locatePolicy, ModelSelection, neededPolicyPaths, NodeFileSystem,
  parseJavaRelease, PATHS, resolveEffectiveBoot, selectabilityGaps, suggestPolicyValues, suggestNewTargets, suggestEnterpriseParent, suggestEntLibPins, applyPolicySuggestions, upsertKnowledgeBlock, BRIDGE_ENV, bridgeProvider, openAiProvider, preferredModel, draftPrechecks, draftSlot, planExclusions, applyExclusions, PomFile, DRAFTABLE_SLOTS, stopsBetween, jumpKey, minorOf, scanInventory, CONFLUENCE_CACHE, type ResolvedInputs, documentedVersions, documentedCloudVersions, KNOWN_CLOUD_TRAINS, type DocumentedVersion, type DocumentedCloudVersion, upsertEntLibPinsBlock, parsePolicy, type PolicySuggestion, previewConfluence, readUserInputs, SbuError, SLOT_IDS, unresolvedPaths, validateUserInputs, writeReport,
  type Approval, type Composed, type Credentials, type KnowledgeView, type LoadedPolicy, type LocalStart, type ProjectFacts, type RunResult,
  type TargetOption, type UpgradeReport, type UserInputs, type UserInputsPatch,
} from '@spring-upgrade/core';
import { describeModels, openEngine, type ComposeOptions } from '@spring-upgrade/core/node';
import { table } from '../io.js';
import { NonInteractivePrompter, TerminalPrompter, type Choice, type Prompter } from '../prompt.js';
import type { CliContext } from '../runtime.js';
import { prepareKnowledge } from './knowledge.js';
import { executeRun, printBlockers } from './run.js';
import { decide } from './info.js';
import { inspectProject, loadTargets } from './setup.js';

/**
 * `sbu wizard`: a numbered-choice orchestration layer over the existing core.
 * It never manufactures policy values, approves on the user's behalf, skips phases or infers gate results.
 * Nothing durable is written before the final confirmation.
 */
export async function cmdWizard(ctx: CliContext): Promise<number> {
  const interactive = ctx.io.interactive;
  const p: Prompter = ctx.deps.prompter ?? (interactive ? new TerminalPrompter(process.stdin, process.stdout, ctx.signal) : new NonInteractivePrompter());
  try {
    return await new Wizard(ctx, p, interactive).run();
  } catch (e) {
    if (e instanceof CancelledError) { ctx.io.err('\nwizard cancelled'); return 130; }
    throw e;
  } finally {
    p.close();
  }
}

type ModelChoice = { kind: 'configured' } | { kind: 'model'; small: string; default: string } | { kind: 'none'; reason: string };

interface Plan {
  root: string;
  policy: LoadedPolicy;
  confluence: { override?: { baseUrl?: string; cql?: string }; credentials?: Credentials | null; status: string };
  artifactory: { override?: { baseUrl?: string; repository?: string }; credentials?: Credentials | null; status: string };
  patch: UserInputsPatch;
  target?: TargetOption;
  model: ModelChoice;
  modelLabel: string;
  knowledge: string;
  documented?: DocumentedVersion[];
  documentedCloud?: DocumentedCloudVersion[];
}

class Wizard {
  constructor(private readonly ctx: CliContext, private readonly p: Prompter, private readonly interactive: boolean) {}

  private say(t = ''): void { this.ctx.print(t); }
  private head(n: number, t: string): void { this.say(`\n[${n}/9] ${t}`); }

  async run(): Promise<number> {
    const build = (globalThis as { __SBU_BUILD__?: string }).__SBU_BUILD__ ?? 'dev';
    this.say(`Spring Upgrade Agent build ${build}`);
    this.say('Spring Boot upgrade wizard — guided front-end for the sbu engine. Ctrl+C cancels; nothing is written before your final confirmation, except policy/knowledge values you approve one by one.');
    if (GATE_CONTRACT_VERSION < 2) throw new SbuError('STATE', 'core gate contract is older than v2 (known G1.2/G2.2/G3.1/G4.1/G6.1 discrepancies); the wizard refuses to run');
    const plan = { confluence: { status: '' }, artifactory: { status: '' }, patch: {}, model: { kind: 'none', reason: '' }, modelLabel: '', knowledge: '' } as unknown as Plan;

    // 1. project
    this.head(1, 'Maven project');
    plan.root = await this.projectPath();
    const fs = new NodeFileSystem(plan.root);
    const repo = await collectRepoFiles(fs);
    this.say(`  ${plan.root}: ${repo.poms.length} POM(s), ${repo.modules.length} module(s)${repo.wrapper ? ', Maven wrapper' : ''}`);

    // 2. policy
    this.head(2, 'Approved policy');
    plan.policy = loadPolicyFile(locatePolicy(plan.root, this.ctx.opts.policy as string | undefined));
    this.say(`  ${path.relative(plan.root, plan.policy.path) || plan.policy.path} (sha256 ${plan.policy.hash.slice(0, 12)}), llm.mode ${plan.policy.policy.llm?.mode}`);
    if (plan.policy.placeholders.length) this.say(`  note: ${plan.policy.placeholders.length} placeholder value(s); only those the plan needs must be filled (checked after target selection)`);

    // 3. services
    this.head(3, 'Read-only services (credentials stay in memory for this process only)');
    await this.services(plan);
    let c = await this.compose(plan);

    // 4. inspect + inputs
    this.head(4, 'Project inspection and required inputs');
    const ui = await readUserInputs(c.fs);
    let inspected = await inspectProject(c);
    const rootJava = parseJavaRelease(javaReleaseOf(repo.poms[0]!));
    const branch = await c.git.currentBranch();
    this.say(table([
      ['Boot', `${inspected.current.version ?? 'unresolved'} (${inspected.current.source})`],
      ['Boot source', inspected.current.refs.map((r) => `${r.pom}:${r.kind}`).join(', ') || '-'],
      ['Java (static)', rootJava ? String(rootJava) : 'unresolved'],
      ['Spring Cloud', inspected.usesCloud ? 'used' : 'not used'],
      ['Git branch', branch ?? 'detached HEAD'],
    ].map((r) => ['  ' + r[0], r[1]])));
    // An upgrade in progress: the work branch already carries intermediate versions, so the POM is not the
    // source version any more; the locked F0 inputs are.
    const engineState = await c.fs.readJson<{ workBranch?: string; baseBranch?: string }>(PATHS.state);
    const locked = engineState?.workBranch ? await c.fs.readJson<ResolvedInputs>(PATHS.inputs) : undefined;
    const inProgress = locked?.boot.version ? locked.boot.version : undefined;
    if (inProgress) this.say(`  upgrade in progress on ${engineState!.workBranch}: source Boot ${inProgress} from the locked F0 inputs (the work branch POM is not re-inspected)`);
    else if (inspected.current.reason) this.say(`  ${inspected.current.reason}`);
    if (!inProgress && ui.declaredCurrentBoot && inspected.current.version && !inspected.current.version.startsWith(ui.declaredCurrentBoot)) {
      throw new SbuError('INPUT_INVALID', `user-inputs.json declares current Boot ${ui.declaredCurrentBoot} but the POM says ${inspected.current.version}; the wizard does not change the source project — fix the declaration with sbu inputs --declared-current`);
    }
    let effectiveBoot: string | undefined;
    if (inProgress) {
      if (ui.declaredCurrentBoot && ui.declaredCurrentBoot !== inProgress && !inProgress.startsWith(ui.declaredCurrentBoot)) plan.patch.declaredCurrentBoot = inProgress;
      inspected = { ...inspected, current: { ...inspected.current, version: inProgress, minor: minorOf(inProgress), reason: undefined } };
    } else if (!inspected.current.version && inspected.current.source !== 'mixed') {
      effectiveBoot = await this.effectiveBoot(c, rootJava, repo.poms[0]!, inspected.current.refs.some((r) => r.kind === 'enterprise-parent'));
      if (effectiveBoot && ui.declaredCurrentBoot && !effectiveBoot.startsWith(ui.declaredCurrentBoot)) {
        throw new SbuError('INPUT_INVALID', `user-inputs.json declares current Boot ${ui.declaredCurrentBoot} but the effective POM resolves ${effectiveBoot}; fix the declaration with sbu inputs --declared-current`);
      }
      if (effectiveBoot && ui.declaredCurrentBoot !== effectiveBoot) plan.patch.declaredCurrentBoot = effectiveBoot;
    }
    if (!inspected.current.version && !effectiveBoot && !ui.declaredCurrentBoot) {
      if (inspected.current.source === 'mixed') throw new SbuError('INPUT_INVALID', `reactor modules declare different Boot versions (${inspected.current.reason}); align them first`);
      const v = await this.ask('Current Spring Boot version (verified against the effective POM in F0.2)', { validate: (x) => /^\d+\.\d+(\.\d+)?$/.test(x) ? undefined : 'use x.y or x.y.z' });
      plan.patch.declaredCurrentBoot = v;
    }
    await this.requiredInputs(plan, ui, branch, repo.modules, engineState?.workBranch ? engineState : undefined);

    // 5. preview guidance and versions
    this.head(5, 'Guidance and version preview (read-only)');
    await this.previewConfluence(plan, c);
    const merged: UserInputs = { ...ui, ...plan.patch, version: 1 };
    let t = await loadTargets(c, { refresh: !!c.catalog.configured, save: false, signal: this.ctx.signal, declaredCurrent: merged.declaredCurrentBoot, currentOverride: inProgress });
    for (const w of t.warnings) this.say(`  ! ${w}`);
    this.say(`  Artifactory: ${t.catalog.configured ? `${c.artifactory!.baseUrl}/${c.artifactory!.repository}` : 'not configured — availability unknown'}`);
    const currentBoot = inspected.current.version ?? merged.declaredCurrentBoot;
    if (currentBoot && this.interactive && plan.documented?.length) {
      // Targets the approved Confluence pages name but the policy chain does not offer (e.g. 4.1.1).
      for (const o of suggestNewTargets(plan.policy.policy, currentBoot, plan.documented)) {
        this.say(`  Confluence names Spring Boot ${o.pin} (${o.source}), but the policy does not offer ${o.minor} as a target.`);
        const choices: Choice<'keep' | 'skip' | 'no'>[] = [];
        if (o.undocumentedStops.length) {
          choices.push({ label: `Add ${o.minor} (pin ${o.pin}) and go directly: drop stop(s) ${o.undocumentedStops.join(', ')} (no approved pin or Confluence page)`, value: 'skip' });
          choices.push({ label: `Add ${o.minor} (pin ${o.pin}) and keep stop(s) ${o.undocumentedStops.join(', ')} (their exact pins must be approved first)`, value: 'keep' });
        } else choices.push({ label: `Add ${o.minor} as a target (pin ${o.pin})`, value: 'keep' });
        choices.push({ label: 'Do not change the policy', value: 'no' });
        const pickT = await this.p.select(`  Add Spring Boot ${o.minor} to the policy targets?`, choices, { default: 0 });
        if (pickT === 'no') continue;
        await this.writePolicy(plan, pickT === 'skip' ? o.skipUndocumented : o.keep);
        c = await this.compose(plan);
        t = await loadTargets(c, { refresh: false, save: false, signal: this.ctx.signal, declaredCurrent: merged.declaredCurrentBoot, currentOverride: inProgress });
      }
    }
    if (currentBoot) {
      // Policy values the target list needs (enterprise parent, exact pins): looked up, then approved by a human.
      const pre = suggestEnterpriseParent(plan.policy.policy, repo.poms[0]!, !!effectiveBoot);
      const gaps = selectabilityGaps(plan.policy.policy, currentBoot, inspected.usesCloud);
      const found = gaps.target && gaps.missing.length ? await suggestPolicyValues(plan.policy.policy, currentBoot, gaps.target, gaps.missing, { catalog: t.catalog, signal: this.ctx.signal, documented: plan.documented, documentedCloud: plan.documentedCloud, ...this.parentLookup(plan, repo.poms[0]!) }) : { suggestions: [], unresolved: [] };
      const asked = await this.askCloudVersions(plan, found.unresolved, t.catalog);
      const approved = await this.approveSuggestions(`Policy values the target list needs (stops up to ${gaps.target ?? '-'})`, [...pre, ...found.suggestions, ...asked.suggestions], asked.unresolved);
      if (approved.length) {
        await this.writePolicy(plan, approved);
        c = await this.compose(plan);
        inspected = await inspectProject(c);
        t = await loadTargets(c, { refresh: false, save: false, signal: this.ctx.signal, declaredCurrent: merged.declaredCurrentBoot, currentOverride: inProgress });
      }
    }
    plan.target = await this.chooseTarget(t.options, merged.targetBoot);
    plan.patch.targetBoot = plan.target.minor;
    this.say(table(plan.target.jumps.map((j) => ['  ' + j.id, j.key, j.pin ?? '-', `Java ${j.java ?? '?'}`, j.cloud ? `Cloud ${j.cloud}` : '', j.recipe ?? '-']), ['  jump', 'path', 'exact pin', 'java', 'cloud', 'recipe']));
    if (currentBoot) {
      const gaps = this.policyGaps(plan, inspected, rootJava, repo);
      if (gaps.missing.length) {
        const sug = await suggestPolicyValues(plan.policy.policy, currentBoot, plan.target.minor, gaps.missing, { catalog: t.catalog, signal: this.ctx.signal, documented: plan.documented, documentedCloud: plan.documentedCloud, ...this.parentLookup(plan, repo.poms[0]!) });
        const asked = await this.askCloudVersions(plan, sug.unresolved, t.catalog);
        const approved = await this.approveSuggestions(`Policy values ${currentBoot} → ${plan.target.minor} still needs`, [...sug.suggestions, ...asked.suggestions], asked.unresolved);
        if (approved.length) {
          await this.writePolicy(plan, approved);
          c = await this.compose(plan);
          t = await loadTargets(c, { refresh: false, save: false, signal: this.ctx.signal, declaredCurrent: merged.declaredCurrentBoot, currentOverride: inProgress });
          plan.target = t.options.find((o) => o.minor === plan.target!.minor) ?? plan.target;
        }
      }
      if (inspected.current.refs.some((r) => r.kind === 'enterprise-parent')) await this.entLibPins(plan, c, repo.poms[0]!, currentBoot, t.catalog);
    }
    this.checkPolicyNeeds(plan, inspected, rootJava, repo);

    // 6. model
    this.head(6, 'Model (optional)');
    await this.chooseModel(plan, c);
    c = await this.compose(plan);

    // 7. summary + confirmation
    this.head(7, 'Final summary');
    plan.knowledge = this.knowledgeStatus(c.knowledge, plan);
    const finalInputs: UserInputs = { ...ui, ...plan.patch, version: 1 };
    const issues = validateUserInputs(plan.policy.policy, finalInputs);
    if (issues.length) throw new SbuError('INPUT_INVALID', `inputs invalid:\n  - ${issues.join('\n  - ')}`);
    this.summary(plan, inspected.current.version ?? effectiveBoot ?? plan.patch.declaredCurrentBoot ?? ui.declaredCurrentBoot ?? '?', finalInputs);
    const go = this.interactive ? await this.p.confirm('Write these inputs, sync knowledge and start the upgrade workflow?', { default: false }) : !!this.ctx.opts.yes;
    if (!go) {
      this.say(this.interactive ? '\nNot confirmed. Nothing was written: project inputs, knowledge cache and project files are unchanged.' : '\nNon-interactive session without --yes: summary only. Nothing was written.');
      return 0;
    }

    // 8. run
    this.head(8, 'Running the upgrade workflow');
    const { writeUserInputs } = await import('@spring-upgrade/core');
    await writeUserInputs(c.fs, plan.policy.policy, { ...plan.patch, decidedBy: this.ctx.decider() });
    await t.catalog.save();
    if (c.confluence) await prepareKnowledge(this.ctx, c, 'auto');
    const result = await this.runLoop(plan);

    // 9. report
    this.head(9, 'Report and usage');
    c = await this.compose(plan);
    const report = await buildReport({ fs: c.fs, evidence: c.evidence, approvals: c.approvals, policy: c.policy, runbook: c.runbook, now: c.now });
    try { await writeReport(c.fs, report); } catch (e) { this.say(`  ! report not written: ${(e as Error).message}`); }
    this.finalSummary(report, c);
    return EXIT_CODES[result.outcome];
  }

  /** Boot version from Maven's effective POM when the POM text does not state it (enterprise parent, foreign BOM). Read-only. */
  private async effectiveBoot(c: Composed, java: number | undefined, rootPom: PomFile, enterpriseKnown: boolean): Promise<string | undefined> {
    const jdk = java !== undefined && c.policy.policy.java.jdkHomes[String(java)] && !isPlaceholder(c.policy.policy.java.jdkHomes[String(java)]) ? java : undefined;
    this.say(`  resolving the effective POM with Maven (help:effective-pom${jdk ? `, JDK ${jdk}` : ''}); this can take a minute on the first run…`);
    const r = await resolveEffectiveBoot(c.maven, { jdk, signal: this.ctx.signal });
    if (r.error || !r.version) {
      this.say(`  ! effective POM: ${r.error ?? 'no Boot version'}`);
      return undefined;
    }
    this.say(`  Boot (effective POM)  ${r.version}`);
    const parent = rootPom.parent();
    if (parent && !enterpriseKnown && ga(parent) !== 'org.springframework.boot:spring-boot-starter-parent') {
      this.say(`  note: Boot comes through parent ${ga(parent)}:${parent.version}. Add it to policy enterprise.parents (and approve ENT_LIB_PINS knowledge) so upgrades bump the parent version.`);
    }
    return r.version;
  }

  private async ask(q: string, opts: { default?: string; validate?: (v: string) => string | undefined } = {}): Promise<string> {
    if (!this.interactive) throw new SbuError('INPUT_INVALID', `missing input "${q}" and no TTY to ask; set it with sbu inputs/sbu target and rerun`);
    return this.p.text(q, opts);
  }

  private async projectPath(): Promise<string> {
    const given = this.ctx.opts.repo as string | undefined;
    const validate = (v: string) => {
      const abs = path.resolve(this.ctx.io.cwd, v);
      if (!existsSync(abs) || !statSync(abs).isDirectory()) return `${abs} is not a directory`;
      if (!existsSync(path.join(abs, 'pom.xml'))) return existsSync(path.join(abs, 'build.gradle')) || existsSync(path.join(abs, 'build.gradle.kts')) ? 'Gradle builds are not supported; choose a Maven project' : 'no pom.xml in this directory';
      return undefined;
    };
    const v = given ?? (this.interactive ? await this.p.text('Maven project directory', { default: this.ctx.io.cwd, validate }) : this.ctx.io.cwd);
    const problem = validate(v);
    if (problem) throw new SbuError(/Gradle/.test(problem) ? 'UNSUPPORTED' : 'NOT_FOUND', problem);
    return path.resolve(this.ctx.io.cwd, v);
  }

  /**
   * Tokens are asked once: saved in VS Code SecretStorage through the extension bridge (the extension passes them to
   * later wizard runs). They are never written to the policy or any project file.
   */
  private async offerSaveToken(kind: 'confluence' | 'artifactory', token: string): Promise<void> {
    const env = this.ctx.io.env;
    const url = env[BRIDGE_ENV.url];
    const bt = env[BRIDGE_ENV.token];
    if (!url || !bt) { this.say(`  tip: to avoid this question, set ${kind === 'confluence' ? CONFLUENCE_ENV.token : ARTIFACTORY_ENV.token} or start the wizard from VS Code (Spring Upgrade: Open guided wizard) and save the token there`); return; }
    if (!(await this.p.confirm(`  Save this ${kind} token in VS Code secure storage so the wizard does not ask again? (never written to the policy or files)`, { default: true }))) return;
    try {
      const res = await fetch(`${url}/secrets`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${bt}` }, body: JSON.stringify({ kind, token }) });
      this.say(res.ok ? `  ${kind} token saved in VS Code secure storage` : `  ! could not save the token (HTTP ${res.status}); it is used for this session only`);
    } catch (e) { this.say(`  ! could not save the token (${(e as Error).message}); it is used for this session only`); }
  }

  /** Non-secret settings entered in the wizard can be written to the policy once (with the usual audit header). */
  private async offerSaveToPolicy(plan: Plan, values: PolicySuggestion[], what: string): Promise<void> {
    if (!this.interactive || !(await this.p.confirm(`  Save these ${what} to the policy so they are not asked again?`, { default: true }))) return;
    await this.writePolicy(plan, values);
  }

  private async services(plan: Plan): Promise<void> {
    const pol = plan.policy.policy;
    const env = this.ctx.io.env;
    // Confluence scope
    let cbase = pol.confluence?.baseUrl;
    let cql = pol.confluence?.cql;
    if ((!cbase || isPlaceholder(cbase) || !cql || isPlaceholder(cql)) && (this.ctx.opts['confluence-url'] || this.ctx.opts['confluence-cql'])) {
      plan.confluence.override = { baseUrl: this.ctx.opts['confluence-url'] as string, cql: this.ctx.opts['confluence-cql'] as string };
      cbase = plan.confluence.override.baseUrl; cql = plan.confluence.override.cql;
    } else if (pol.confluence && (!cbase || isPlaceholder(cbase) || !cql || isPlaceholder(cql)) && this.interactive && await this.p.confirm('Policy declares Confluence but its scope is incomplete. Provide it now?', { default: true })) {
      cbase = await this.p.text('Confluence base URL', { validate: urlProblem });
      cql = await this.p.text('Confluence CQL scope', { validate: (v) => (v ? undefined : 'CQL is required') });
      plan.confluence.override = { baseUrl: cbase, cql };
      await this.offerSaveToPolicy(plan, [{ path: 'confluence.baseUrl', keys: ['confluence', 'baseUrl'], value: cbase, source: 'entered in the wizard' }, { path: 'confluence.cql', keys: ['confluence', 'cql'], value: cql, source: 'entered in the wizard' }], 'Confluence settings');
    }
    if (cbase && cql && !isPlaceholder(cbase)) {
      this.say(`  Confluence: ${cbase} · CQL: ${cql}`);
      if (env[CONFLUENCE_ENV.token]) { plan.confluence.status = `token from ${CONFLUENCE_ENV.token}`; plan.confluence.credentials = undefined; }
      else if (this.interactive) {
        const how = await this.p.select('  Confluence token is not in the environment:', [
          { label: 'Enter a token now (masked, kept in memory only)', value: 'prompt' as const },
          { label: 'Continue without Confluence (cached knowledge only)', value: 'skip' as const },
        ], { default: 1 });
        if (how === 'prompt') { const tok = await this.p.secret('  Confluence token'); plan.confluence.credentials = tok ? { token: tok, username: env[CONFLUENCE_ENV.username] } : null; plan.confluence.status = tok ? 'token entered for this session' : 'disabled'; if (tok) await this.offerSaveToken('confluence', tok); }
        else { plan.confluence.credentials = null; plan.confluence.status = 'disabled for this session'; }
      } else { plan.confluence.status = `token missing: set ${CONFLUENCE_ENV.token}`; this.say(`  ! ${plan.confluence.status} (non-interactive: no prompt)`); }
    } else plan.confluence.status = 'not configured';
    // Artifactory
    let abase = pol.artifactory?.baseUrl;
    let repo = pol.artifactory?.repository;
    if (pol.artifactory && (!abase || isPlaceholder(abase) || !repo || isPlaceholder(repo)) && this.interactive && await this.p.confirm('Policy declares Artifactory but its repository is incomplete. Provide it now?', { default: true })) {
      abase = await this.p.text('Artifactory base URL (…/artifactory)', { validate: urlProblem });
      repo = await this.p.text('Repository key', { validate: (v) => (/^[\w.-]+$/.test(v) ? undefined : 'invalid repository key') });
      plan.artifactory.override = { baseUrl: abase, repository: repo };
      await this.offerSaveToPolicy(plan, [{ path: 'artifactory.baseUrl', keys: ['artifactory', 'baseUrl'], value: abase, source: 'entered in the wizard' }, { path: 'artifactory.repository', keys: ['artifactory', 'repository'], value: repo, source: 'entered in the wizard' }], 'Artifactory settings');
    }
    if (abase && repo && !isPlaceholder(abase)) {
      this.say(`  Artifactory: ${abase} · repository ${repo}`);
      const preview = artifactoryConfig(pol, env, plan.artifactory.override, undefined, await readSettingsXml());
      if (preview?.credentials) { plan.artifactory.status = `credentials from ${preview.credentialSource}`; }
      else if (this.interactive) {
        const how = await this.p.select('  Artifactory credentials are not available:', [
          { label: 'Enter a token now (masked, kept in memory only)', value: 'prompt' as const },
          { label: 'Try anonymous read access', value: 'anon' as const },
          { label: 'Continue without Artifactory (availability unknown)', value: 'skip' as const },
        ], { default: 1 });
        if (how === 'prompt') { const tok = await this.p.secret('  Artifactory token'); plan.artifactory.credentials = tok ? { token: tok, username: env[ARTIFACTORY_ENV.username] } : undefined; plan.artifactory.status = 'token entered for this session'; if (tok) await this.offerSaveToken('artifactory', tok); }
        else if (how === 'skip') { plan.artifactory.credentials = null; plan.artifactory.status = 'disabled for this session'; }
        else plan.artifactory.status = 'anonymous';
      } else { plan.artifactory.status = `no credentials (${ARTIFACTORY_ENV.token} not set; anonymous read)`; this.say(`  ! ${plan.artifactory.status}`); }
    } else plan.artifactory.status = 'not configured';
    void confluenceConfig;
  }

  private composeOptions(plan: Plan): Partial<ComposeOptions> {
    const m = plan.model;
    return {
      repoRoot: plan.root, cwd: this.ctx.io.cwd,
      confluence: plan.confluence.override, confluenceCredentials: plan.confluence.credentials,
      artifactory: plan.artifactory.override, artifactoryCredentials: plan.artifactory.credentials,
      ...(m.kind === 'model' ? { modelSmall: m.small, modelDefault: m.default } : {}),
      llmDisabled: m.kind === 'none' && m.reason === 'user',
    };
  }

  private compose(plan: Plan): Promise<Composed> { return this.ctx.core(this.composeOptions(plan)); }

  private async requiredInputs(plan: Plan, ui: UserInputs, branch: string | undefined, modules: string[], running?: { workBranch?: string; baseBranch?: string }): Promise<void> {
    const pol = plan.policy.policy;
    // IN-01 base branch — fixed once the engine has created its work branch (resuming on it is expected).
    if (running) {
      this.say(`  upgrade in progress on ${running.workBranch} (base ${running.baseBranch ?? ui.baseBranch ?? '?'})${branch && branch !== running.workBranch ? `; currently on ${branch}` : ''}`);
      if (running.baseBranch && ui.baseBranch !== running.baseBranch) plan.patch.baseBranch = running.baseBranch;
    } else if (ui.baseBranch && branch && ui.baseBranch !== branch) {
      this.say(`  conflict: user-inputs.json base branch is ${ui.baseBranch}, but ${branch} is checked out`);
      const pick = this.interactive ? await this.p.select('  Which base branch should the upgrade start from?', [
        { label: `${branch} (currently checked out)`, value: branch },
        { label: `${ui.baseBranch} (recorded; you must check it out yourself before running)`, value: ui.baseBranch },
      ]) : ui.baseBranch;
      if (pick !== ui.baseBranch) plan.patch.baseBranch = pick;
    } else if (!ui.baseBranch) {
      if (branch) plan.patch.baseBranch = branch;
      else plan.patch.baseBranch = await this.ask('Base branch (HEAD is detached)', { validate: (v) => (/^[\w./-]+$/.test(v) ? undefined : 'invalid branch name') });
    }
    // IN-09 change request
    if (pol.changeRequest?.required && !ui.changeRequest) {
      const re = pol.changeRequest.pattern ? new RegExp(pol.changeRequest.pattern) : undefined;
      plan.patch.changeRequest = await this.ask(`Change request id${re ? ` (pattern ${pol.changeRequest.pattern})` : ''}`, { validate: (v) => (!v ? 'required by policy' : re && !re.test(v) ? `must match ${pol.changeRequest!.pattern}` : undefined) });
    }
    // IN-11 local startup
    if (!ui.localStart) {
      if (!this.interactive) throw new SbuError('INPUT_INVALID', 'IN-11 local startup is not declared; run sbu inputs --local-start yes|no (non-interactive session)');
      const possible = await this.p.select('Can the application be started locally for health checks (IN-11)?', [
        { label: 'Yes — start it with spring-boot:run and wait for health UP', value: true },
        { label: 'No — I will provide manual startup evidence', value: false },
      ]);
      const ls: LocalStart = { possible };
      if (possible) {
        const runnable = modules.filter(Boolean);
        if (runnable.length) ls.module = await this.p.select('Module to start', [{ label: '(root project)', value: undefined as string | undefined }, ...runnable.map((m) => ({ label: m, value: m as string | undefined }))]);
        ls.profile = (await this.p.text('Spring profile for local startup (empty for none)', { default: '' })) || undefined;
        ls.healthUrl = await this.p.text('Health URL', { default: pol.build?.startup?.healthUrl ?? 'http://localhost:8080/actuator/health', validate: urlProblem });
      }
      plan.patch.localStart = ls;
    }
    const issues = validateUserInputs(pol, { ...ui, ...plan.patch, version: 1 });
    if (issues.length) throw new SbuError('INPUT_INVALID', issues.join('; '));
  }

  private async previewConfluence(plan: Plan, c: Composed): Promise<void> {
    const manifest = await cacheManifest(c.fs);
    const cache = manifest ? `cache ${manifest.pages.length} page(s) from ${manifest.syncedAt}` : 'no cache';
    if (!c.confluence) { plan.knowledge = `Confluence not configured; ${cache}`; this.say(`  Confluence: not configured (${cache})`); return; }
    if (!c.confluence.credentials) { this.say(`  Confluence: no token (${cache}); synchronisation would report needs-token`); plan.confluence.status += `; ${cache}`; return; }
    try {
      const pages = await previewConfluence(c.http, c.confluence, this.ctx.signal, { withText: true });
      plan.documented = documentedVersions(pages.map((x) => x.title));
      plan.documentedCloud = documentedCloudVersions(pages);
      this.say(`  Confluence: ${pages.length} page(s) in scope${pages.length ? `: ${pages.slice(0, 5).map((x) => x.title).join(', ')}${pages.length > 5 ? ', …' : ''}` : ''} (${cache})`);
      plan.confluence.status += `; ${pages.length} page(s) in scope`;
    } catch (e) {
      this.say(`  Confluence preview failed: ${(e as Error).message} (${cache})`);
      plan.confluence.status += '; preview failed';
    }
    this.say('  Fetched pages are knowledge sources only: they need proposal, human approval and a lock before the plan can use them.');
  }

  private async chooseTarget(options: TargetOption[], recorded?: string): Promise<TargetOption> {
    if (!options.length) throw new SbuError('TARGET_INVALID', 'no policy stop above the current version');
    this.say(table(options.map((o) => ['  ' + o.minor + (o.recommended ? ' *' : ''), o.pin ?? '-', o.jumps.map((j) => j.to).join('→'), o.java ?? '-', o.cloudTrain ?? '', o.availability, o.selectable ? 'yes' : `no: ${o.reason}`]), ['  target', 'exact pin', 'required path', 'java', 'cloud', 'artifact', 'selectable']));
    const selectable = options.filter((o) => o.selectable);
    if (!selectable.length) throw new SbuError('TARGET_INVALID', 'no selectable target: complete the approved policy values listed above (the wizard never fills pins or recipes)');
    const recIdx = options.findIndex((o) => (recorded ? o.minor === recorded && o.selectable : o.recommended));
    if (!this.interactive) {
      const o = options.find((x) => x.minor === recorded);
      if (!o) throw new SbuError('INPUT_INVALID', 'IN-05 target not recorded; run sbu target <minor> (non-interactive session)');
      if (!o.selectable) throw new SbuError('TARGET_INVALID', `${o.minor} is not selectable: ${o.reason}`);
      return o;
    }
    const choices: Choice<TargetOption>[] = options.map((o) => ({ label: `Spring Boot ${o.minor} → ${o.pin ?? '?'}`, hint: `${o.jumps.length} jump(s): ${o.jumps.map((j) => j.key).join(', ')}${o.recommended ? ' (recommended)' : ''}`, value: o, disabled: o.selectable ? undefined : o.reason }));
    const picked = await this.p.select('Target Spring Boot version (policy targets only; intermediate stops are never skipped; to add another version, add it to policy chain.stops/allowedTargets/boot.pins):', choices, { default: recIdx >= 0 ? recIdx : undefined });
    if (recorded && recorded !== picked.minor) this.say(`  note: replaces the previously recorded target ${recorded} (your explicit choice)`);
    return picked;
  }

  private policyGaps(plan: Plan, inspected: Awaited<ReturnType<typeof inspectProject>>, java: number | undefined, repo: Awaited<ReturnType<typeof collectRepoFiles>>): { problems: string[]; missing: string[]; checked: number } {
    const current = inspected.current.version ?? plan.patch.declaredCurrentBoot;
    if (!current || !plan.target) return { problems: [], missing: [], checked: 0 };
    const facts: ProjectFacts = {
      usesCloud: inspected.usesCloud, configServer: false, configClient: false, sleuth: false, springfox: false,
      enterpriseParent: inspected.current.refs.some((r) => r.kind === 'enterprise-parent'), localStart: !!plan.patch.localStart?.possible,
      llmMode: plan.policy.policy.llm?.mode ?? 'off', llmAvailable: false, technologies: [],
      dependencies: [...new Set(repo.poms.flatMap((p) => p.allDependencies().map(ga)))], jdkMentions: [], findings: {},
    };
    const pctx = { policy: plan.policy, inputs: { java: { current: java } } as never, knowledge: { get: () => undefined, bound: () => false, stale: () => [], hash: '' } as unknown as KnowledgeView, facts };
    const { jumps, problems } = deriveJumps(pctx, current, plan.target.minor);
    const needed = neededPolicyPaths(pctx, jumps);
    return { problems, missing: unresolvedPaths(pctx, needed), checked: needed.length };
  }

  private checkPolicyNeeds(plan: Plan, inspected: Awaited<ReturnType<typeof inspectProject>>, java: number | undefined, repo: Awaited<ReturnType<typeof collectRepoFiles>>): void {
    const current = inspected.current.version ?? plan.patch.declaredCurrentBoot;
    if (!current || !plan.target) return;
    const { problems, missing, checked } = this.policyGaps(plan, inspected, java, repo);
    const all = [...problems, ...missing.map((m) => `policy ${m} is missing or a placeholder`)];
    if (all.length) throw new SbuError('POLICY_INVALID', `the approved policy cannot support ${current} → ${plan.target.minor} yet:\n  - ${all.join('\n  - ')}\nFill these with approved values in ${plan.policy.path} (or approve the looked-up suggestions); the wizard never writes a value you did not approve.`);
    this.say(`  policy covers every value this path needs (${checked} checked)`);
  }

  /** Spring Cloud versions found neither in Confluence nor in Artifactory: ask the developer (empty answer = leave it open). */
  private parentLookup(plan: Plan, rootPom: PomFile): { enterpriseParent?: string; allowSnapshots?: boolean } {
    const parent = rootPom.parent();
    if (!parent || ga(parent) === 'org.springframework.boot:spring-boot-starter-parent') return {};
    return { enterpriseParent: ga(parent), allowSnapshots: !!plan.policy.policy.enterprise?.allowSnapshots || /SNAPSHOT/i.test(parent.version ?? '') };
  }

  private async askCloudVersions(plan: Plan, unresolved: { path: string; reason: string }[], catalog: Awaited<ReturnType<typeof loadTargets>>['catalog']): Promise<{ suggestions: PolicySuggestion[]; unresolved: { path: string; reason: string }[] }> {
    const suggestions: PolicySuggestion[] = [];
    const rest: { path: string; reason: string }[] = [];
    for (const u of unresolved) {
      const m = /^cloud\.trains\.(.+)\.version$/.exec(u.path);
      if (!m || !this.interactive) { rest.push(u); continue; }
      const minor = m[1]!;
      const declared = plan.policy.policy.cloud?.trains?.[minor]?.train;
      const train = declared && !isPlaceholder(declared) ? declared : KNOWN_CLOUD_TRAINS[minor];
      this.say(`  ? ${u.path}: ${u.reason}`);
      const v = await this.p.text(`  Spring Cloud version for Boot ${minor}${train ? ` (train ${train}.x)` : ''} — empty to leave it open`, {
        validate: (x) => !x ? undefined : !/^20\d\d\.\d+\.\d+$/.test(x) ? 'use a release like 2025.0.1' : train && !x.startsWith(`${train}.`) ? `Boot ${minor} uses the ${train}.x train` : undefined,
      });
      if (!v) { rest.push(u); continue; }
      const exists = await catalog.exists('org.springframework.cloud:spring-cloud-dependencies', v, { signal: this.ctx.signal });
      if (exists === 'missing') this.say(`  ! spring-cloud-dependencies ${v} was NOT found in Artifactory; the build will fail to resolve it unless it is published.`);
      const minimum = plan.policy.policy.cloud?.trains?.[minor]?.minimum;
      suggestions.push({ path: `cloud.trains.${minor}`, keys: ['cloud', 'trains', minor], value: { ...(minimum ? { minimum } : {}), train: train ?? v.split('.').slice(0, 2).join('.'), version: v }, source: `entered by ${this.ctx.decider()}${exists === 'available' ? ', available in Artifactory' : ''}` });
    }
    return { suggestions, unresolved: rest };
  }

  /** Show looked-up values with their source; only values a human approves are returned. */
  private async approveSuggestions(title: string, list: PolicySuggestion[], unresolved: { path: string; reason: string }[]): Promise<PolicySuggestion[]> {
    if (!list.length && !unresolved.length) return [];
    const fmt = (v: unknown) => typeof v === 'string' ? v : JSON.stringify(v);
    this.say(`  ${title}:`);
    if (list.length) this.say(table(list.map((x) => ['  ' + x.path, fmt(x.value), x.source + (x.note ? ` — ${x.note}` : '')]), ['  policy path', 'suggested value', 'source']));
    for (const u of unresolved) this.say(`  ? ${u.path}: ${u.reason}`);
    if (!list.length) return [];
    if (!this.interactive) { this.say('  suggestions are not applied without a human decision (run the wizard in a terminal or edit the policy).'); return []; }
    const mode = await this.p.select('Write suggested values to the policy? Each written value is recorded with your name.', [
      { label: 'Review each value', value: 'each' as const },
      { label: 'Approve all listed values', value: 'all' as const },
      { label: 'Skip — I will edit the policy myself', value: 'none' as const },
    ]);
    if (mode === 'none') return [];
    if (mode === 'all') return list;
    const out: PolicySuggestion[] = [];
    for (const x of list) {
      const ok = await this.p.select(`${x.path} = ${fmt(x.value)}  (${x.source})`, [{ label: 'Approve', value: true }, { label: 'Reject', value: false }]);
      if (ok) out.push(x);
    }
    return out;
  }

  private async writePolicy(plan: Plan, approved: PolicySuggestion[]): Promise<void> {
    const file = plan.policy.path;
    const next = applyPolicySuggestions(readFileSync(file, 'utf8'), approved, `approved by ${this.ctx.decider()} on ${new Date().toISOString().slice(0, 10)} (sbu wizard)`);
    parsePolicy(next, file); // validates; throws before anything is written
    writeFileSync(file, next);
    plan.policy = loadPolicyFile(file);
    this.say(`  policy updated: ${approved.length} approved value(s) written to ${path.relative(plan.root, file) || file} (sha256 ${plan.policy.hash.slice(0, 12)})`);
  }

  /** ENT_LIB_PINS proposal from Artifactory; written as a knowledge source, used only after propose → approve → lock. */
  private async entLibPins(plan: Plan, c: Composed, rootPom: PomFile, current: string, catalog: Awaited<ReturnType<typeof loadTargets>>['catalog']): Promise<void> {
    if (c.knowledge.bound('ENT_LIB_PINS')) return;
    const items = (await c.knowledgeSession.items()).filter((i) => i.slot === 'ENT_LIB_PINS');
    const complete = items.find((i) => !i.issues.length && !/"(<[^"]*>|\?)"/.test(JSON.stringify(i.content)));
    if (complete) return;
    const sug = await suggestEntLibPins(plan.policy.policy, rootPom, current, plan.target!.minor, { catalog, signal: this.ctx.signal });
    if (!sug) return;
    this.say('  ENT_LIB_PINS (enterprise parent and library versions per Boot minor) — suggested from Artifactory:');
    this.say(JSON.stringify(sug.content, null, 2).split('\n').map((l) => '    ' + l).join('\n'));
    for (const u of sug.unresolved) this.say(`  ? ${u}`);
    if (!this.interactive) return;
    const ok = await this.p.select('Write this ENT_LIB_PINS block to the knowledge file? It still needs knowledge approval and lock before the run uses it.', [{ label: 'Write it', value: true }, { label: 'Skip', value: false }]);
    if (!ok) return;
    const rel = await this.writeKnowledgeBlock(plan.root, c, 'ENT_LIB_PINS', sug.content, 'suggested from Artifactory');
    this.say(`  ENT_LIB_PINS written to ${rel}; the wizard asks for its approval and lock before the run.`);
  }

  /** Write one slot block into the project's knowledge file (never into the Confluence cache). Returns the relative path. */
  private async writeKnowledgeBlock(root: string, c: Composed, slot: string, content: unknown, origin: string): Promise<string> {
    const items = await c.knowledgeSession.items();
    const local = (src: string) => !src.startsWith('.spring-upgrade/cache/') && c.fs.exists(src);
    const existing = items.filter((i) => i.slot === slot).map((i) => i.source).find(local) ?? items.map((i) => i.source).find(local);
    // Prefer the runtime directory: changes there do not make the working tree dirty.
    const rel = existing ?? (c.fs.exists('.spring-upgrade/knowledge') || !c.fs.exists('knowledge') ? '.spring-upgrade/knowledge/upgrade-knowledge.md' : 'knowledge/upgrade-knowledge.md');
    const abs = path.join(root, rel);
    mkdirSync(path.dirname(abs), { recursive: true });
    const before = existsSync(abs) ? readFileSync(abs, 'utf8') : '# Upgrade knowledge\n';
    writeFileSync(abs, upsertKnowledgeBlock(before, slot, content, `${origin}, written by ${this.ctx.decider()} on ${new Date().toISOString().slice(0, 10)} (sbu wizard)`));
    return rel;
  }

  /**
   * Drafts for missing knowledge slots: PRECHECKS from the target's Confluence pages (else generated), TOOLING_APPROVAL,
   * SMOKE_SUITE, ENV_ORDER and DOCS from Confluence, policy and project. Written as knowledge sources and proposed;
   * nothing is used before a human approves and locks it.
   */
  private async draftKnowledge(plan: Plan, c: Composed, slots: string[]): Promise<boolean> {
    const pages: { title: string; text: string }[] = [];
    for (const f of await c.fs.list(`${CONFLUENCE_CACHE}/pages`)) {
      if (!f.endsWith('.md')) continue;
      const text = await c.fs.read(`${CONFLUENCE_CACHE}/pages/${f}`);
      pages.push({ title: (/^#\s+(.*)$/m.exec(text)?.[1] ?? f).trim(), text });
    }
    const inputs = await c.fs.readJson<ResolvedInputs>(PATHS.inputs);
    const repo = await collectRepoFiles(c.fs);
    const inv = await scanInventory(c.fs, repo.poms, repo.modules);
    const target = plan.target?.minor ?? inputs?.target.minor;
    if (!target) { this.say('  ! no target selected; cannot draft knowledge'); return false; }
    const pin = plan.target?.pin ?? inputs?.target.pin;
    const policy = plan.policy.policy;
    const drafts: { slot: string; content: unknown; lines: string[] }[] = [];
    for (const slot of slots) {
      if (slot === 'PRECHECKS') {
        const counts = new Map<string, number>();
        for (const fd of inv.findings) counts.set(fd.rule, (counts.get(fd.rule) ?? 0) + 1);
        const ent = c.knowledge.get<{ libraries?: Record<string, unknown> }>('ENT_LIB_PINS');
        const d = draftPrechecks(pages, {
          target: pin ?? target, current: inputs?.boot.version, baseBranch: inputs?.repo.baseBranch,
          technologies: inv.technologies, enterpriseParent: inputs?.enterprise.parent, enterpriseLibraries: Object.keys(ent?.libraries ?? {}),
          cloud: inputs?.cloud, localStart: inputs?.localStart.possible, findings: [...counts].map(([rule, count]) => ({ rule, count })),
        }, pin);
        const origin = { confluence: 'extracted from Confluence', generated: 'generated from the project (no prerequisite section on the target pages)', 'confluence+generated': 'from Confluence, completed from the project' }[d.origin];
        drafts.push({ slot, content: { items: d.items }, lines: [`PRECHECKS — ${origin}`, ...d.items.map((i) => `  ${i.id}  ${i.text}${d.origin !== 'generated' ? `  (${i.source})` : ''}`)] });
        continue;
      }
      const current = inputs?.boot.version;
      const stops = current ? stopsBetween(policy, current, target) : [target];
      let from = current ? minorOf(current) : target;
      const recipes: string[] = []; const artifacts: string[] = [];
      for (const to of stops) { const r = policy.tools.rewrite.recipes[jumpKey(from, to)]; if (r) { recipes.push(r.recipe); artifacts.push(...r.artifacts); } from = to; }
      const d = draftSlot(slot, {
        target: pin ?? target, pin, decider: this.ctx.decider(), pages,
        rewrite: { plugin: policy.tools.rewrite.plugin, recipe: recipes.join(', '), artifacts: [...new Set(artifacts)] },
        environments: policy.deployment?.environments, ceiling: policy.deployment?.ceiling,
        testFiles: inv.files.tests, repoFiles: await c.fs.walk(() => true),
      });
      if (d) drafts.push({ slot, content: d.content, lines: [`${slot} — ${d.sources.join('; ')}`, ...JSON.stringify(d.content, null, 2).split('\n').map((l) => `  ${l}`)] });
    }
    if (!drafts.length) return false;
    this.say('');
    for (const d of drafts) this.say(d.lines.map((l) => `  ${l}`).join('\n') + '\n');
    const mode = await this.p.select(`Write these ${drafts.length} knowledge draft(s) and open their approval requests? (you still approve each one, then lock)`, [
      { label: 'Write all and open the approval requests', value: 'all' as const },
      { label: 'Choose per slot', value: 'each' as const },
      { label: 'Skip — I will write them myself', value: 'none' as const },
    ]);
    if (mode === 'none') return false;
    let written = 0;
    let rel = '';
    for (const d of drafts) {
      if (mode === 'each' && !(await this.p.select(`Write ${d.slot}?`, [{ label: 'Write it', value: true }, { label: 'Skip', value: false }]))) continue;
      rel = await this.writeKnowledgeBlock(plan.root, c, d.slot, d.content, 'drafted by the wizard');
      written++;
    }
    if (!written) return false;
    const ids = await c.knowledgeSession.propose();
    this.say(`  ${written} block(s) written to ${rel}; ${ids.length} approval request(s) opened — review and approve them, then lock.`);
    return true;
  }



  /**
   * Model choice: Copilot (VS Code language models, the default) or a local/OpenAI-compatible LLM, both configured in
   * the policy's llm section. Switching provider or model can be saved to the policy; budgets and slot rules apply.
   */
  private async chooseModel(plan: Plan, c: Composed): Promise<void> {
    const llm = plan.policy.policy.llm ?? {};
    const env = this.ctx.io.env;
    const bridge = env[BRIDGE_ENV.url] && env[BRIDGE_ENV.token] ? bridgeProvider(c.http, env[BRIDGE_ENV.url]!, env[BRIDGE_ENV.token]!) : undefined;
    const allowed = llm.allowedModels?.length ? llm.allowedModels : ['*'];
    const copilotModels = async () => { try { return bridge ? (await bridge.catalogue!()).filter((m) => ModelSelection.isAllowed(m, allowed)) : []; } catch { return []; } };
    const localModels = async (baseUrl?: string) => { if (!baseUrl) return []; try { return await openAiProvider(c.http, llm.apiKeyEnv ? env[llm.apiKeyEnv] : undefined, baseUrl, 'local').catalogue!(); } catch { return []; } };
    const configured = llm.mode !== 'off' && !!c.provider;
    type Pick = { provider: 'copilot' | 'local' | 'keep' | 'none'; model?: string; baseUrl?: string };
    const choices: Choice<Pick>[] = [];
    const cm = await copilotModels();
    const recommended = preferredModel(cm);
    if (bridge) {
      for (const m of cm.slice(0, 12)) choices.push({ label: `Copilot (VS Code): ${m}${m === recommended ? '  (recommended)' : ''}`, value: { provider: 'copilot', model: m } });
      if (!cm.length) choices.push({ label: 'Copilot (VS Code): no model available — sign in to GitHub Copilot in VS Code', value: { provider: 'copilot' }, disabled: 'no Copilot model available' });
    } else this.say('  Copilot models are available when the wizard is started from VS Code (Spring Upgrade: Open guided wizard).');
    if (llm.provider === 'local' && llm.baseUrl) {
      const lm = await localModels(llm.baseUrl);
      for (const m of (lm.length ? lm : [llm.small ?? llm.default].filter(Boolean) as string[]).slice(0, 12)) choices.push({ label: `Local LLM ${llm.baseUrl}: ${m}`, value: { provider: 'local', model: m, baseUrl: llm.baseUrl } });
    }
    choices.push({ label: 'Local LLM (OpenAI-compatible endpoint: Ollama, LM Studio, gateway)…', value: { provider: 'local' } });
    if (llm.mode !== 'off' && llm.provider !== 'none' && c.provider) choices.push({ label: `Keep the policy setting (${llm.provider}${llm.small ? `: ${llm.small}` : ''})`, value: { provider: 'keep' } });
    choices.push({ label: 'No model (model slots are skipped; manual work instead)', value: { provider: 'none' } });
    if (!configured) choices.push({ label: 'No model, and do not ask again (saves llm.prompt: false in the policy)', value: { provider: 'none', model: 'never' } });
    this.say(`  policy: llm.mode ${llm.mode ?? 'off'}, provider ${llm.provider ?? 'none'}${llm.small ? `, model ${llm.small}` : ''}`);
    const ask = this.interactive && (this.ctx.opts['choose-model'] === true || (!configured && llm.prompt !== false));
    if (!ask) {
      if (llm.mode === 'off' || !c.provider) { plan.model = { kind: 'none', reason: 'policy' }; plan.modelLabel = `none (${llm.mode === 'off' ? 'llm.mode off' : c.warnings.find((w) => /LLM|model/.test(w)) ?? 'provider unavailable'})`; }
      else { plan.model = { kind: 'configured' }; plan.modelLabel = `${c.provider.name}: ${(await describeModels(c)).small ?? 'auto'}`; }
      this.say(`  ${plan.modelLabel}${this.interactive ? '  (change: edit llm in the policy or run the wizard with --choose-model)' : ''}`);
      return;
    }
    const def = Math.max(0, choices.findIndex((x) => !x.disabled && (llm.mode !== 'off' && llm.provider === 'copilot' ? x.value.model === (llm.small ?? recommended) : llm.mode !== 'off' && llm.provider === 'local' ? x.value.provider === 'local' && !!x.value.model : x.value.provider === 'copilot' && x.value.model === recommended)));
    const pick = await this.p.select('Model for the model-assisted steps (compile/test fixes, triage, report text):', choices, { default: def });
    if (pick.provider === 'none') {
      if (pick.model === 'never') await this.writePolicy(plan, [{ path: 'llm.prompt', keys: ['llm', 'prompt'], value: false, source: 'model choice in the wizard' }, ...(llm.mode && llm.mode !== 'off' ? [] : [{ path: 'llm.mode', keys: ['llm', 'mode'], value: 'off', source: 'model choice in the wizard' }])]);
      plan.model = { kind: 'none', reason: 'user' }; plan.modelLabel = pick.model === 'never' ? 'none (saved in the policy)' : 'none (chosen for this session)'; return;
    }
    if (pick.provider === 'keep') { plan.model = { kind: 'configured' }; plan.modelLabel = `${llm.provider}: ${(await describeModels(c)).small ?? 'auto'}`; return; }
    if (pick.provider === 'local' && !pick.model) {
      pick.baseUrl = await this.p.text('  Local LLM base URL (OpenAI-compatible, e.g. http://localhost:11434/v1)', { default: llm.baseUrl, validate: urlProblem });
      const lm = await localModels(pick.baseUrl);
      if (lm.length) pick.model = await this.p.select('  Local model:', lm.slice(0, 20).map((m) => ({ label: m, value: m })));
      else pick.model = await this.p.text('  Model name (the endpoint did not list models)', { validate: (v) => (v ? undefined : 'required') });
    }
    const changes: PolicySuggestion[] = [];
    const set = (key: string, value: unknown) => { if ((llm as Record<string, unknown>)[key] !== value) changes.push({ path: `llm.${key}`, keys: ['llm', key], value, source: 'model choice in the wizard' }); };
    if (llm.mode === 'off' || !llm.mode) set('mode', 'bounded');
    set('provider', pick.provider);
    if (pick.provider === 'local') set('baseUrl', pick.baseUrl);
    set('small', pick.model);
    set('default', pick.model);
    if (!ModelSelection.isAllowed(pick.model!, llm.allowedModels ?? [])) set('allowedModels', [...(llm.allowedModels ?? []), pick.model]);
    const providerChanges = changes.some((x) => ['mode', 'provider', 'baseUrl', 'allowedModels'].some((k) => x.path === `llm.${k}`));
    const save = changes.length ? await this.p.confirm(`  Save this model choice to the policy as the default (${changes.map((x) => x.path).join(', ')})?${providerChanges ? ' Required to use it.' : ''}`, { default: true }) : false;
    if (save) await this.writePolicy(plan, changes);
    else if (providerChanges) { plan.model = { kind: 'none', reason: 'user' }; plan.modelLabel = 'none (provider change not saved)'; return; }
    plan.model = { kind: 'model', small: pick.model!, default: pick.model! };
    plan.modelLabel = `${pick.provider}: ${pick.model}`;
  }


  private knowledgeStatus(k: KnowledgeView, plan: Plan): string {
    const bound = SLOT_IDS.filter((s) => k.bound(s));
    return `Confluence: ${plan.confluence.status || "not configured"}; locked slots: ${bound.join(', ') || 'none'}${k.stale().length ? `; STALE: ${k.stale().join(', ')}` : ''}`;
  }

  private summary(plan: Plan, current: string, inputs: UserInputs): void {
    const t = plan.target!;
    const java = t.jumps.length ? `${t.jumps[0]!.java ?? '?'} → ${t.jumps[t.jumps.length - 1]!.java ?? '?'}` : '-';
    this.say(table([
      ['project', plan.root],
      ['policy', `${path.relative(plan.root, plan.policy.path) || plan.policy.path} (${plan.policy.hash.slice(0, 12)})`],
      ['Spring Boot', `${current} → ${t.minor} (exact pin ${t.pin})`],
      ['policy jumps', t.jumps.map((j) => `${j.id} ${j.key}→${j.pin}`).join(', ')],
      ['Java (required)', java],
      ['Spring Cloud', t.cloudTrain ?? 'not used / no train'],
      ['base branch', inputs.baseBranch ?? '?'],
      ['change request', inputs.changeRequest ?? '-'],
      ['local startup', inputs.localStart ? (inputs.localStart.possible ? `yes${inputs.localStart.module ? ` module ${inputs.localStart.module}` : ''}${inputs.localStart.profile ? ` profile ${inputs.localStart.profile}` : ''} ${inputs.localStart.healthUrl ?? ''}` : 'no (manual evidence)') : '?'],
      ['knowledge', plan.knowledge],
      ['artifact availability', `${t.availability} (${plan.artifactory.status})`],
      ['model', plan.modelLabel],
      ['gate contract', `v${GATE_CONTRACT_VERSION} (strict verify/patch/D1–D6)`],
      ['approvals', 'human approvals remain required: inputs, plan, patches, evidence, review'],
    ].map((r) => ['  ' + r[0], r[1]])));
    this.say('  On confirmation: user-inputs.json is written, the Confluence cache may be refreshed, and the engine starts on a new work branch after F0.');
  }

  /** Run the engine; on a blocker, offer to review pending approvals one by one (explicit human decisions). */
  private async runLoop(plan: Plan): Promise<RunResult> {
    let result: RunResult | undefined;
    // runEngine=false shows the menu again without running: used when a re-run would only repeat a failed gate
    // (a second failure in Fixing STOPs the phase).
    let runEngine = true;
    for (let round = 0; round < 50; round++) {
      const c = await this.compose(plan);
      if (runEngine || !result) {
        result = await executeRun(this.ctx, c, { kind: 'end' }, { sync: false });
        this.say(`\n${result.outcome.toUpperCase()}: ${result.message}`);
      }
      runEngine = true;
      if (result.outcome === 'failed' && this.interactive && result.key && /STOP/.test(result.message)) {
        printBlockers(this.ctx, result);
        const again = await this.p.select<boolean | 'over'>(`\n${result.key} was stopped and rolled back (the attempt is kept on its -failed- branch). What next?`, [
          { label: `Restart ${result.key} now (you give the reason; evidence of the stopped attempt is archived)`, value: true },
          { label: 'Start the whole upgrade over from F0 instead (after correcting policy/knowledge)', value: 'over' as const },
          { label: 'Stop here (investigate first; later: sbu restart <phase> --reason "…")', value: false },
        ], { default: 2 });
        if (!again) break;
        if (again === 'over') {
          const why = await this.p.text('  Reason for starting over (recorded)', { validate: (v) => (v.trim().length >= 5 ? undefined : 'a short reason is required') });
          const r = await (await openEngine(c)).startOver(why, this.ctx.decider());
          this.say(`  started over${r.abandonedBranch ? `; previous attempt kept on ${r.abandonedBranch}` : ''}`);
          continue;
        }
        const reason = await this.p.text('  Reason for the restart (recorded in the report)', { validate: (v) => (v.trim().length >= 5 ? undefined : 'a short reason is required') });
        await (await openEngine(c)).restartPhase(result.key, reason, this.ctx.decider());
        this.say(`  ${result.key} reopened by ${this.ctx.decider()}`);
        continue;
      }
      const rejected = result.outcome === 'failed' && /rejected:/.test(result.message) ? (await c.approvals.reload(), c.approvals.list({ status: 'rejected', refPrefix: result.key ?? 'J' })) : [];
      if (rejected.length && this.interactive) {
        printBlockers(this.ctx, result);
        const what = await this.p.select(`\n${rejected.length} request(s) of ${result.key} were rejected. What next?`, [
          { label: 'Re-open the rejected request(s) and decide again (the rejection stays in the audit history)', value: 'reopen' as const },
          { label: 'Stop here (the run waits; later: sbu reopen <id> and sbu run)', value: 'stop' as const },
        ], { default: 1 });
        if (what === 'stop') break;
        for (const a of rejected) await c.approvals.reopen(a.id, this.ctx.decider());
        this.say(`  reopened ${rejected.map((a) => a.id).join(', ')}`);
        continue;
      }
      if (result.outcome !== 'blocked' || !this.interactive) { printBlockers(this.ctx, result); break; }
      await c.approvals.reload();
      const pending = c.approvals.list({ status: 'pending' });
      const unproposed = (await c.knowledgeSession.status()).filter((s) => s.state === 'unproposed');
      const approvedUnlocked = (await c.knowledgeSession.status()).filter((s) => s.state === 'approved' && !c.knowledge.bindings(s.slot).some((b) => b.itemId === s.id));
      const choices: Choice<string>[] = [];
      if (pending.length) choices.push({ label: `Review ${pending.length} pending approval(s) now (each needs your explicit decision)`, value: 'review' });
      if (unproposed.length) choices.push({ label: `Open approval requests for ${unproposed.length} knowledge item(s) (sbu knowledge propose)`, value: 'propose' });
      const allItems = await c.knowledgeSession.items();
      const localSlots = new Set(allItems.filter((i) => !i.source.startsWith('.spring-upgrade/cache/')).map((i) => i.slot as string));
      const blockedText = `${result.message} ${JSON.stringify(result.actions ?? [])}`;
      const missingSlots = DRAFTABLE_SLOTS.filter((sl) => !c.knowledge.bound(sl) && !localSlots.has(sl) && (sl !== 'PRECHECKS' || /PRECHECKS/.test(blockedText)));
      const needDrafts = /knowledge slot|slot is not bound|Bind [A-Z_]+/.test(blockedText) && missingSlots.length > 0;
      if (needDrafts) choices.push({ label: `Draft the missing knowledge (${missingSlots.join(', ')}) from Confluence/policy/project for your approval`, value: 'drafts' });
      const interruptedStep = /step (F\d\.\d+) was interrupted and left uncommitted changes/.exec(result.message)?.[1];
      if (interruptedStep) choices.push({ label: `Discard the unfinished changes of ${interruptedStep} and run it again (sbu recover; shows the files first)`, value: 'recover' });
      const d4 = /G4\.1[^]*\bD4=\d+/.test(result.message) && result.key ? result.key : undefined;
      if (d4) choices.push({ label: 'Fix D4: exclude the javax artifacts under the dependencies that bring them (checked with Maven before re-running)', value: 'd4fix' });
      const parentMismatch = /enterprise parent (\S+):(\S+) \(ENT_LIB_PINS ([\d.]+)\) brings Spring Boot ([\w.-]+), but the policy pin for [\d.]+ is ([\w.-]+)/.exec(result.message);
      if (parentMismatch) {
        const [, , pv, minor, brings, pin] = parentMismatch;
        choices.push({ label: `Re-draft ENT_LIB_PINS from Artifactory: pick the ${minor} parent that brings Spring Boot ${pin} (currently ${pv} → ${brings})`, value: 'entfix' });
        choices.push({ label: `Keep the parent and target Spring Boot ${brings} instead (policy boot.pins.${minor} = ${brings})`, value: 'pinfix' });
      }
      const recipeFix = [...blockedText.matchAll(/recipe (\S+) not discoverable with (\S+) \((\d+\.\d+->\d+\.\d+)\); available instead: ([\w.,]+)/g)].map((m) => ({ missing: m[1]!, artifacts: m[2]!, key: m[3]!, alt: m[4]! }));
      const uniqRecipeFix = recipeFix.filter((r, i) => recipeFix.findIndex((x) => x.key === r.key) === i);
      for (const r of uniqRecipeFix) choices.push({ label: `Use ${r.alt} for ${r.key} (listed by rewrite:discover in ${r.artifacts}; policy tools.rewrite.recipes.${r.key}.recipe)`, value: `recipefix:${r.key}` });
      if (approvedUnlocked.length) choices.push({ label: `Lock ${approvedUnlocked.length} approved knowledge item(s) (sbu knowledge lock)${c.fs.exists(PATHS.planLock) ? ' (new slots are fine; changing knowledge the plan was locked with makes it stale)' : ''}`, value: 'lock' });
      const st = c.fs.exists(PATHS.planLock) ? (await openEngine(c)).state : undefined;
      if (st?.workBranch) choices.push({ label: 'Start the whole upgrade over from F0 (after correcting policy/knowledge; this work branch is kept as -abandoned-)', value: 'startover' });
      choices.push({ label: 'I fixed something outside the wizard — run again', value: 'rerun' });
      choices.push({ label: 'Stop here (resume later with sbu run or sbu wizard)', value: 'stop' });
      printBlockers(this.ctx, result);
      const action = await this.p.select('\nWhat next?', choices, { default: choices.length - 1 });
      if (action === 'stop') break;
      if (action === 'rerun' && /phase is Fixing/.test(result.message) && !(await c.git.dirty()).length) {
        const sure = await this.p.confirm('  No change in the working tree: running again will fail the same gates a second time and STOP the phase (rollback). Run anyway?', { default: false });
        if (!sure) { runEngine = false; continue; }
      }
      if (action.startsWith('recipefix:')) {
        const r = uniqRecipeFix.find((x) => `recipefix:${x.key}` === action)!;
        await this.writePolicy(plan, [{ path: `tools.rewrite.recipes.${r.key}.recipe`, keys: ['tools', 'rewrite', 'recipes', r.key, 'recipe'], value: r.alt, source: `rewrite:discover with ${r.artifacts} (${r.missing} is not in this version)` }]);
        this.say('  The OpenRewrite patch is still reviewed by you in F3.3 before anything is applied. If TOOLING_APPROVAL names the old recipe, update its text when convenient.');
        continue;
      }
      if (action === 'd4fix') {
        if (!(await this.fixJavaxExclusions(plan, c, d4!))) runEngine = false;
        continue;
      }
      if (action === 'entfix' || action === 'pinfix') {
        const [, , , minor, brings] = parentMismatch!;
        if (action === 'pinfix') {
          await this.writePolicy(plan, [{ path: `boot.pins.${minor}`, keys: ['boot', 'pins', minor!], value: brings, source: `Spring Boot version brought by the approved enterprise parent (ENT_LIB_PINS ${minor})` }]);
          continue;
        }
        const inputs = await c.fs.readJson<ResolvedInputs>(PATHS.inputs);
        const repoFiles = await collectRepoFiles(c.fs);
        const target = plan.target?.minor ?? inputs?.target.minor;
        if (!inputs?.boot.version || !target) { this.say('  ! inputs not resolved yet'); continue; }
        const sug = await suggestEntLibPins(plan.policy.policy, repoFiles.poms[0]!, inputs.boot.version, target, { catalog: c.catalog, signal: this.ctx.signal });
        if (!sug) { this.say('  ! no enterprise parent in the root POM'); continue; }
        for (const [m, list] of Object.entries(sug.parentBoot)) this.say(`  ${m}: ${list.map((x) => `${x.version} → Boot ${x.boot ?? '?'}`).join(', ') || 'no candidates'}`);
        this.say(JSON.stringify(sug.content, null, 2).split('\n').map((l) => '    ' + l).join('\n'));
        for (const u of sug.unresolved) this.say(`  ? ${u}`);
        if (sug.unresolved.some((u) => u.startsWith('no '))) { this.say('  No parent version matches the policy pin; choose the other option or ask the platform team for that parent.'); continue; }
        if (!(await this.p.confirm('  Write this ENT_LIB_PINS block and open its approval request?', { default: true }))) continue;
        const rel = await this.writeKnowledgeBlock(plan.root, c, 'ENT_LIB_PINS', sug.content, 'parent chosen by the Spring Boot version it brings (Artifactory)');
        const ids = await c.knowledgeSession.propose();
        this.say(`  ENT_LIB_PINS written to ${rel}; ${ids.length} approval request(s) opened — approve and lock it next.`);
        continue;
      }
      if (action === 'startover') {
        const reason = await this.p.text('  Reason for starting over (recorded)', { validate: (v) => (v.trim().length >= 5 ? undefined : 'a short reason is required') });
        if (!(await this.p.confirm('  Start over from F0 now? Nothing is deleted: the work branch and evidence are archived.', { default: false }))) continue;
        const r = await (await openEngine(c)).startOver(reason, this.ctx.decider());
        this.say(`  started over${r.abandonedBranch ? `; previous attempt kept on ${r.abandonedBranch}` : ''}; evidence in ${r.archive}`);
        continue;
      }
      if (action === 'recover') {
        const dirty = await c.git.dirty();
        this.say(`  files with unfinished changes:\n${dirty.map((f) => `    ${f}`).join('\n') || '    (none)'}`);
        if (await this.p.confirm('  Discard these changes? The step runs again from a clean state.', { default: false })) {
          const engine = await openEngine(c);
          const gone = await engine.recover();
          this.say(`  discarded ${gone.length} path(s)`);
        }
        continue;
      }
      if (action === 'drafts') { await this.draftKnowledge(plan, c, [...missingSlots]); continue; }
      if (action === 'propose') { const ids = await c.knowledgeSession.propose(); this.say(`  ${ids.length} approval request(s) opened`); continue; }
      if (action === 'lock') { const lock = await c.knowledgeSession.lock(); this.say(`  locked ${lock.bindings.length} binding(s)`); continue; }
      if (action === 'review') { const decided = await this.reviewApprovals(c, pending); if (!decided) continue; }
    }
    return result!;
  }

  /** D4 developer fix: add <exclusion>s for javax artifacts, verify with a dependency tree, leave the change uncommitted. */
  private async fixJavaxExclusions(plan: Plan, c: Composed, key: string): Promise<boolean> {
    const rules = await c.evidence.artifact<{ violations: { rule: string; ga: string; version: string }[] }>(key, 'F4.6', 'dep-rules.json');
    const targets = [...new Set((rules?.violations ?? []).filter((v) => v.rule === 'D4').map((v) => v.ga))];
    if (!targets.length) { this.say('  ! no D4 violation recorded in F4.6'); return false; }
    const inputs = await c.fs.readJson<ResolvedInputs>(PATHS.inputs);
    const treeArgs = ['org.apache.maven.plugins:maven-dependency-plugin:3.8.1:tree', '-DoutputType=json', '-DoutputFile=target/sbu-dep-tree.json', '-DappendOutput=false'];
    const jdk = inputs?.java.target ?? inputs?.java.current;
    const readTree = async () => { const t = await c.fs.readOptional('target/sbu-dep-tree.json'); return t ? JSON.parse(t) : undefined; };
    let tree = await readTree();
    if (!tree) { await c.maven.run(treeArgs, { jdk, signal: this.ctx.signal, timeoutMs: 900000 }); tree = await readTree(); }
    if (!tree) { this.say('  ! dependency tree could not be produced'); return false; }
    const pomText = await c.fs.read('pom.xml');
    const pom = new PomFile('pom.xml', pomText);
    const ex = planExclusions(pom, tree, targets);
    for (const a of ex.add) this.say(`  + exclude ${a.exclude} from ${a.direct}`);
    for (const n of ex.notFixable) this.say(`  ? ${n.ga}: ${n.reason}`);
    if (!ex.add.length) return false;
    if (!(await this.p.confirm('  Write these exclusions to pom.xml? (left uncommitted; the engine commits it as your manual fix)', { default: true }))) return false;
    await c.fs.write('pom.xml', applyExclusions(pom, ex.add).text);
    this.say('  checking the dependency tree with Maven…');
    const r = await c.maven.run(treeArgs, { jdk, signal: this.ctx.signal, timeoutMs: 900000 });
    const after = r.code === 0 ? await readTree() : undefined;
    type N = { groupId?: string; artifactId?: string; children?: N[] };
    const has = (n: N, t: string): boolean => (n.children ?? []).some((x) => `${x.groupId}:${x.artifactId}` === t || has(x, t));
    const still = after ? targets.filter((t) => has(after as N, t)) : targets;
    if (still.length) {
      this.say(`  ! still resolved after the change: ${still.join(', ')}${r.code !== 0 ? ' (dependency:tree failed)' : ''}. Not re-running (a second gate failure would STOP the phase); fix it further, then choose "run again".`);
      return false;
    }
    this.say('  verified: the javax artifacts are gone from the dependency tree; re-running the phase.');
    return true;
  }

  private async reviewApprovals(c: Composed, pending: Approval[]): Promise<number> {
    let decided = 0;
    for (const a of pending) {
      this.say(`\n  ${a.id} [${a.kind}] ${a.ref}\n  ${a.title}`);
      if (a.details) this.say(a.details.split('\n').slice(0, 25).map((l) => `    ${l}`).join('\n') + (a.details.split('\n').length > 25 ? '\n    … (full text: sbu approvals --json)' : ''));
      const d = await this.p.select('  Your decision:', [
        { label: 'Approve', value: 'approved' as const },
        { label: 'Reject (with a note)', value: 'rejected' as const },
        { label: 'Skip for now', value: 'skip' as const },
      ], { default: 2 });
      if (d === 'skip') continue;
      const data: Record<string, string> = {};
      if (d === 'approved') for (const f of a.required ?? []) data[f.name] = await this.p.text(`  ${f.name} — ${f.description}`, { validate: (v) => (!v ? 'required' : f.pattern && !new RegExp(f.pattern).test(v) ? `must match ${f.pattern}` : undefined) });
      const note = d === 'rejected' ? await this.p.text('  Rejection note', { validate: (v) => (v ? undefined : 'a note is required') }) : undefined;
      await decide(c, a, d, this.ctx.decider(), note, data);
      decided++;
      this.say(`  recorded: ${d} by ${this.ctx.decider()}`);
    }
    return decided;
  }

  private finalSummary(r: UpgradeReport, _c: Composed): void {
    const done = r.phases.filter((p) => p.status === 'Passed' || p.status === 'NotApplicable').length;
    const t = (x?: Record<string, number>) => (x ? `${x.total} tests, ${x.failures} failures, ${x.errors} errors` : 'n/a');
    this.say(table([
      ['result', r.result],
      ['upgrade', `${r.source?.version ?? '?'} → ${r.target?.pin ?? r.target?.minor ?? '?'}`],
      ['phases complete', `${done}/${r.phases.length}`],
      ['open actions', `${r.developerActions.length} (${r.developerActions.filter((a) => a.blocking).length} blocking)`],
      ['approvals', `${r.approvals.approved} approved, ${r.approvals.pending} pending, ${r.approvals.rejected} rejected`],
      ['baseline tests', t(r.validation.baselineTests)],
      ['latest tests', t(r.validation.latestTests)],
      ['failed gates', r.validation.failedGates.join(', ') || 'none'],
      ['model usage', `${r.models.calls} call(s), ${r.models.inputTokens} in / ${r.models.outputTokens} out tokens`],
      ['estimated cost', r.models.cost !== undefined ? `$${r.models.cost.toFixed(4)}` : r.models.calls ? `unavailable (no pricing for ${r.models.unpricedModels.join(', ')})` : '-'],
    ].map((x) => ['  ' + x[0], x[1]])));
    for (const a of r.developerActions.filter((x) => x.blocking).slice(0, 10)) this.say(`  ⛔ ${a.title}: ${a.instruction}`);
    this.say(`\n  Report: ${PATHS.reportMd} · actions: ${PATHS.actions} · PR draft: ${PATHS.pr}`);
    this.say('  Push, PR creation, CI and deployment remain your decisions.');
  }
}

function urlProblem(v: string): string | undefined {
  try { const u = new URL(v); return u.protocol === 'https:' || u.hostname === 'localhost' || u.hostname === '127.0.0.1' ? undefined : 'https is required'; } catch { return 'not a valid URL'; }
}

async function readSettingsXml(): Promise<string | undefined> {
  const { homedir } = await import('node:os');
  const { readFile } = await import('node:fs/promises');
  try { return await readFile(path.join(homedir(), '.m2', 'settings.xml'), 'utf8'); } catch { return undefined; }
}
