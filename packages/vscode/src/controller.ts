import * as vscode from 'vscode';
import * as path from 'node:path';
import { buildReport, EXIT_CODES, type Approval, type Composed, type EngineEvent, type LoadedPolicy, type RunResult, type RunUntil, type UpgradeReport } from '@spring-upgrade/core';
import { composeServices, openEngine } from '@spring-upgrade/core/node';
import { vscodeProvider } from './lm.js';

export interface Snapshot { report?: UpgradeReport; approvals: Approval[]; error?: string; running: boolean; planHash?: string; next?: string; model: string }

/** No views: progress goes to the Spring Upgrade output channel, questions come from the command palette. */

/** Owns the core runtime for one repository; one mutating run at a time; never approves anything itself. */
export class Controller implements vscode.Disposable {
  private abort?: AbortController;
  snapshot: Snapshot = { approvals: [], running: false, model: 'off' };

  /** policy: the embedded policy built in memory from the stored Maven/JDK paths; undefined until they are set. */
  constructor(readonly root: string, private readonly policy: () => LoadedPolicy | undefined, readonly output: vscode.OutputChannel) {}

  dispose(): void { this.cancel(); }

  async compose(): Promise<Composed> {
    const cfg = vscode.workspace.getConfiguration('sbu');
    const knowledgeDirs = cfg.get<string[]>('knowledgeDirs') ?? [];
    const policy = this.policy();
    if (!policy) throw new Error('the Maven and JDK paths are not set: run "Spring Upgrade: Set Maven and JDK paths…"');
    return composeServices({
      repoRoot: this.root, cwd: this.root, policy,
      knowledgeDirs: knowledgeDirs.length ? knowledgeDirs : undefined,
      modelSmall: cfg.get<string>('modelSmall') || undefined, modelDefault: cfg.get<string>('modelDefault') || undefined,
      llmProvider: cfg.get<string>('modelSource') === 'vscode' ? vscodeProvider() : undefined,
      copilotProvider: vscodeProvider(),
      decider: cfg.get<string>('decider') || undefined,
      logger: (m) => this.output.appendLine(`warning: ${m}`),
    });
  }

  get decider(): string { return vscode.workspace.getConfiguration('sbu').get<string>('decider') || process.env.SBU_DECIDER || process.env.USER || process.env.USERNAME || 'developer'; }

  async refresh(): Promise<void> {
    try {
      const c = await this.compose();
      const engine = await openEngine(c);
      const report = await buildReport({ fs: c.fs, evidence: c.evidence, approvals: c.approvals, policy: c.policy, runbook: c.runbook });
      const next = await engine.next();
      const plan = await engine.plan();
      const llm = c.llm.describe();
      this.snapshot = {
        report, approvals: c.approvals.list(), running: !!this.abort, planHash: plan?.planHash,
        next: next ? `${next.key} ${next.step?.id ?? ''} ${next.step?.title ?? ''}` : undefined,
        model: llm.mode === 'off' ? 'off' : `${llm.mode} · ${llm.provider} · ${llm.small ?? '-'}`,
      };
    } catch (e) {
      this.snapshot = { ...this.snapshot, error: (e as Error).message, running: !!this.abort };
    }
  }

  async run(until: RunUntil): Promise<RunResult | undefined> {
    if (this.abort) { vscode.window.showWarningMessage('An upgrade run is already active in this window.'); return undefined; }
    this.abort = new AbortController();
    this.snapshot.running = true;
    this.output.show(true);
    try {
      const c = await this.compose();
      const engine = await openEngine(c);
      const r = await vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: 'Spring Upgrade' }, (progress) =>
        engine.run(until, { signal: this.abort!.signal, onEvent: (e) => { const l = line(e); if (l) { this.output.appendLine(l); if (e.type === 'step-start') progress.report({ message: `${e.key} ${e.step}` }); } } }));
      await engine.refreshReport();
      this.output.appendLine(`${r.outcome.toUpperCase()}: ${r.message}`);
      for (const a of r.actions) this.output.appendLine(`  ⛔ ${a.title} — ${a.instruction}`);
      const msg = `Spring Upgrade: ${r.outcome} — ${r.message}`;
      if (EXIT_CODES[r.outcome] === 0) vscode.window.showInformationMessage(msg, 'Open report').then((x) => { if (x) vscode.commands.executeCommand('sbu.openReport'); });
      else vscode.window.showWarningMessage(msg, 'Show output', 'Open todo').then((x) => { if (x === 'Show output') this.output.show(); else if (x) vscode.commands.executeCommand('sbu.openTodo'); });
      return r;
    } catch (e) {
      this.output.appendLine(`error: ${(e as Error).message}`);
      vscode.window.showErrorMessage(`Spring Upgrade: ${(e as Error).message}`);
      return undefined;
    } finally {
      this.abort = undefined;
      await this.refresh();
    }
  }

  cancel(): void { this.abort?.abort(); }

  async decide(a: Approval, decision: 'approved' | 'rejected'): Promise<void> {
    const data: Record<string, string> = {};
    if (decision === 'approved') for (const f of a.required ?? []) {
      const v = await vscode.window.showInputBox({ prompt: `${a.title}\n${f.name}: ${f.description}`, ignoreFocusOut: true, validateInput: (x) => (!x ? 'required' : f.pattern && !new RegExp(f.pattern).test(x) ? `must match ${f.pattern}` : undefined) });
      if (!v) return;
      data[f.name] = v;
    }
    const note = decision === 'rejected' ? await vscode.window.showInputBox({ prompt: `Why do you reject "${a.title}"?`, ignoreFocusOut: true, validateInput: (x) => (x ? undefined : 'a note is required') }) : undefined;
    if (decision === 'rejected' && !note) return;
    const c = await this.compose();
    await c.approvals.decide(a.id, decision, { by: this.decider, note, data });
    await this.refresh();
  }

  file(rel: string): vscode.Uri { return vscode.Uri.file(path.join(this.root, rel)); }
}

function line(e: EngineEvent): string | undefined {
  switch (e.type) {
    case 'phase-start': return `▶ ${e.key} ${e.title}`;
    case 'phase-end': return `■ ${e.key} ${e.status}`;
    case 'step-start': return `  … ${e.step} ${e.title}`;
    case 'step-end': return `  ${e.status === 'Passed' ? '✓' : e.status === 'NotApplicable' ? '–' : '⛔'} ${e.step} ${e.summary}`;
    case 'gate': return `  ${e.result.status === 'Pass' ? '✓' : e.result.status === 'Fail' ? '✗' : '–'} ${e.result.id} ${e.result.rationale}`;
    case 'commit': return `  ⎇ ${e.kind} ${e.sha.slice(0, 8)}`;
    case 'warning': return `  ! ${e.message}`;
    default: return undefined;
  }
}
