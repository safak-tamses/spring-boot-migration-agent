import * as vscode from 'vscode';
import { existsSync } from 'node:fs';
import * as path from 'node:path';
import { describeTarget, EMBEDDED_POLICY_SOURCE, parsePolicy, PATHS, readUserInputs, renderEmbeddedPolicy, writeUserInputs, type EmbeddedPolicyPaths, type LoadedPolicy, type UserInputsPatch } from '@spring-upgrade/core';
import { baseBranchChoices, chooseWorkBranch, chooseWorkItem, defaultWorkBranch, workBranchProblem, workItemProblem, checkJavaHome, checkMavenHome, chooseBaseBranch, chooseTarget, detectJavaHome, detectMavenHome, managedPolicyPaths, openEngine, upgradeChoices } from '@spring-upgrade/core/node';
import { Controller } from './controller.js';

/** A Maven root is a workspace folder with its own root pom.xml (nested fixture POMs do not count). */
function findRepo(): string | undefined {
  return (vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath).find((p) => existsSync(path.join(p, 'pom.xml')));
}

/**
 * The policy lives in the extension: the embedded template plus the Maven and JDK paths, which are kept in the
 * machine-scoped settings sbu.mavenHome / sbu.javaHome (asked once per machine). Nothing is written to the project.
 */
function storedPaths(): EmbeddedPolicyPaths {
  const cfg = vscode.workspace.getConfiguration('sbu');
  return { mavenHome: cfg.get<string>('mavenHome') || undefined, javaHome: cfg.get<string>('javaHome') || undefined };
}

function embeddedPolicy(): LoadedPolicy | undefined {
  const p = storedPaths();
  return p.mavenHome && p.javaHome ? parsePolicy(renderEmbeddedPolicy(p), EMBEDDED_POLICY_SOURCE) : undefined;
}

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  const root = findRepo();
  const output = vscode.window.createOutputChannel('Spring Upgrade');
  context.subscriptions.push(output);
  output.appendLine(`Spring Upgrade Agent build ${(globalThis as { __SBU_BUILD__?: string }).__SBU_BUILD__ ?? 'dev'}`);
  if (!root) { output.appendLine('No Maven project (root pom.xml) in the workspace.'); return; }
  const controller = new Controller(root, embeddedPolicy, output);
  context.subscriptions.push(controller);

  const cmd = (id: string, fn: (...a: never[]) => unknown) => context.subscriptions.push(vscode.commands.registerCommand(id, async (...a: never[]) => {
    try { await fn(...a); } catch (e) { vscode.window.showErrorMessage(`Spring Upgrade: ${(e as Error).message}`); }
  }));

  /**
   * The only setup question: Maven and JDK paths, stored in the VS Code user settings of this machine (never in the
   * project). Returns false when the developer cancels.
   */
  const askPaths = async (force: boolean): Promise<boolean> => {
    const stored = storedPaths();
    if (!force && stored.mavenHome && stored.javaHome) return true;
    // Earlier versions kept the paths in .spring-upgrade/policy/policy.yaml: offer them as defaults.
    const legacy = managedPolicyPaths(root);
    const known = { mavenHome: stored.mavenHome ?? legacy?.mavenHome, javaHome: stored.javaHome ?? legacy?.javaHome };
    const mavenHome = await vscode.window.showInputBox({
      title: 'Spring Upgrade (1/2): Maven', prompt: 'Maven installation directory (the folder that contains bin/mvn)',
      value: known?.mavenHome ?? detectMavenHome() ?? '', ignoreFocusOut: true, validateInput: (v) => checkMavenHome(v),
    });
    if (!mavenHome) return false;
    const javaHome = await vscode.window.showInputBox({
      title: 'Spring Upgrade (2/2): Java', prompt: 'JDK installation directory, JDK 17 or newer (the folder that contains bin/java)',
      value: known?.javaHome ?? detectJavaHome() ?? '', ignoreFocusOut: true, validateInput: (v) => checkJavaHome(v),
    });
    if (!javaHome) return false;
    const cfg = vscode.workspace.getConfiguration('sbu');
    await cfg.update('mavenHome', mavenHome.trim(), vscode.ConfigurationTarget.Global);
    await cfg.update('javaHome', javaHome.trim(), vscode.ConfigurationTarget.Global);
    output.appendLine(`Maven ${mavenHome.trim()} and JDK ${javaHome.trim()} saved in the VS Code settings of this machine; the policy stays inside the extension.`);
    return true;
  };

  /**
   * The upgrade branch is never opened on its own: the developer picks the branch it starts from (the checked-out one
   * is first). Another branch is checked out now, with a clean tree only. False when cancelled.
   */
  const pickBase = async (): Promise<boolean> => {
    const c = await controller.compose();
    const { current, branches } = await baseBranchChoices(c);
    if (!branches.length) throw new Error('no local Git branch: check out the branch to upgrade first');
    const pick = await vscode.window.showQuickPick(
      branches.map((b) => ({ label: b, description: b === current ? 'current branch' : undefined })),
      { title: 'Create the upgrade branch from which branch?', placeHolder: 'upgrade/spring-boot-<version> is created from the branch you pick', ignoreFocusOut: true },
    );
    if (!pick) return false;
    await chooseBaseBranch(c, pick.label, controller.decider);
    output.appendLine(`Base branch: ${pick.label}${pick.label !== current ? ` (checked out; was ${current ?? 'detached'})` : ''}.`);
    return true;
  };

  /** Show the standard versions above the project's version; the chosen one is recorded. False when cancelled. */
  const pickTarget = async (): Promise<boolean> => {
    const c = await controller.compose();
    const choices = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'Spring Upgrade: reading the project version…', cancellable: true }, (_p, token) => {
      const ac = new AbortController();
      token.onCancellationRequested(() => ac.abort());
      return upgradeChoices(c, { signal: ac.signal, log: (m) => output.appendLine(m) });
    });
    if (choices.blocked) {
      output.appendLine(`Cannot upgrade this project: ${choices.blocked}.`);
      output.show(true);
      vscode.window.showErrorMessage(`Spring Upgrade: ${choices.blocked}.`);
      return false;
    }
    if (!choices.current) {
      const v = await vscode.window.showInputBox({ title: 'Current Spring Boot version', prompt: `The version could not be read from the POM (${choices.reason ?? 'unknown'}). Enter it; the baseline verifies it.`, ignoreFocusOut: true, validateInput: (x) => /^\d+\.\d+\.\d+$/.test(x) ? undefined : 'use x.y.z' });
      if (!v) return false;
      await writeUserInputs(c.fs, c.policy.policy, { declaredCurrentBoot: v });
      return pickTarget();
    }
    const selectable = choices.options.filter((o) => o.selectable);
    if (!selectable.length) {
      vscode.window.showInformationMessage(choices.options.length ? `Spring Upgrade: no selectable target (${choices.options.map((o) => `${o.target}: ${o.reason}`).join('; ')})` : `Spring Upgrade: Spring Boot ${choices.current} is already at or above the highest standard version.`);
      return false;
    }
    const pick = await vscode.window.showQuickPick(
      selectable.map((o) => ({ label: o.target, description: o.jumps.length > 1 ? `via ${o.jumps.slice(0, -1).map((j) => j.pin ?? j.to).join(' → ')}` : undefined, detail: describeTarget(o), target: o.target })).reverse(),
      { title: `Upgrade Spring Boot ${choices.current} to…`, placeHolder: 'Only standard versions above the current version are listed', ignoreFocusOut: true },
    );
    if (!pick) return false;
    await chooseTarget(c, choices.options, pick.target, controller.decider);
    output.appendLine(`Target ${pick.target} selected (current ${choices.current}).`);
    if (!(await askWorkItem())) return false;
    return pickWorkBranch(pick.target);
  };

  /** The work item every agent commit message starts with (COMPASS-1234); company hooks refuse commits without it. */
  const askWorkItem = async (): Promise<boolean> => {
    const c = await controller.compose();
    const v = await vscode.window.showInputBox({ title: 'Work item for the commit messages', prompt: 'Team name and work number; every commit of the upgrade starts with it', placeHolder: 'COMPASS-1234', value: (await readUserInputs(c.fs)).workItem, ignoreFocusOut: true, validateInput: workItemProblem });
    if (!v) return false;
    const ui = await chooseWorkItem(c, v, controller.decider);
    output.appendLine(`Commit messages start with ${ui.workItem}.`);
    return true;
  };

  /** Name of the upgrade branch created from the base branch (default upgrade/spring-boot-<target>-<work item>). */
  const pickWorkBranch = async (target: string): Promise<boolean> => {
    const c = await controller.compose();
    const existing = await c.git.localBranches();
    const v = await vscode.window.showInputBox({ title: 'Name of the upgrade branch', prompt: 'The agent creates this branch from the base branch you picked', value: defaultWorkBranch(target, (await readUserInputs(c.fs)).workItem), ignoreFocusOut: true, validateInput: (x) => workBranchProblem(x, existing) });
    if (!v) return false;
    await chooseWorkBranch(c, v, controller.decider);
    output.appendLine(`Upgrade branch: ${v.trim()}.`);
    return true;
  };

  cmd('sbu.start', async () => {
    if (!(await askPaths(false))) return;
    const c = await controller.compose();
    // A started upgrade continues with its target; otherwise the developer picks the version first.
    const started = c.fs.exists(PATHS.planLock) || c.fs.exists(PATHS.state);
    if (!started && (!(await pickBase()) || !(await pickTarget()))) return;
    // An upgrade started before the work item existed still needs it for its next commits.
    if (!(await readUserInputs(c.fs)).workItem && !(await askWorkItem())) return;
    await controller.run({ kind: 'end' });
  });
  cmd('sbu.configurePaths', () => askPaths(true));
  cmd('sbu.selectTarget', async () => {
    if (!(await askPaths(false))) return;
    const c = await controller.compose();
    if (c.fs.exists(PATHS.planLock)) { vscode.window.showWarningMessage('Spring Upgrade: an upgrade is already planned; its target cannot change (restart J0/F0 before the work branch exists to choose again).'); return; }
    if (await pickBase()) await pickTarget();
  });
  const ensureWorkItem = async () => !!(await readUserInputs((await controller.compose()).fs)).workItem || askWorkItem();
  cmd('sbu.run', async () => { if (await ensureWorkItem()) await controller.run({ kind: 'end' }); });
  cmd('sbu.runNext', async () => { if (await ensureWorkItem()) await controller.run({ kind: 'next' }); });
  cmd('sbu.setWorkItem', () => askWorkItem());
  cmd('sbu.cancel', () => controller.cancel());
  cmd('sbu.status', async () => {
    await controller.refresh();
    const { report: r, approvals, error, next } = controller.snapshot;
    const lines = [`── Spring Upgrade status (${new Date().toLocaleTimeString()}) ──`];
    if (error) lines.push(`error: ${error}`);
    if (r) {
      lines.push(`Boot ${r.source?.version ?? '?'} → ${r.target?.pin ?? r.target?.minor ?? '?'} · result: ${r.result}`);
      for (const ph of r.phases ?? []) lines.push(`  ${ph.status === 'Passed' ? '✓' : ph.status === 'Failed' ? '⛔' : ph.status === 'NotApplicable' ? '–' : '·'} ${ph.key} ${ph.status}`);
    } else lines.push('No upgrade yet: run "Spring Upgrade: Start upgrade…".');
    if (next) lines.push(`next: ${next}`);
    const pending = approvals.filter((a) => a.status === 'pending');
    for (const a of pending) lines.push(`waiting for you: ${a.title} (Spring Upgrade: Approve… / Reject…)`);
    for (const a of r?.developerActions ?? []) lines.push(`to do: ${a.title} — ${a.instruction}`);
    output.appendLine(lines.join('\n'));
    output.show(true);
  });
  cmd('sbu.openPolicy', async () => {
    // Read-only view of the embedded policy with this machine's paths; it is not a project file.
    const doc = await vscode.workspace.openTextDocument({ language: 'yaml', content: renderEmbeddedPolicy(storedPaths()) });
    await vscode.window.showTextDocument(doc, { preview: true });
  });
  cmd('sbu.openReport', () => vscode.commands.executeCommand('markdown.showPreview', controller.file('.spring-upgrade/upgrade-report.md')));
  cmd('sbu.openTodo', () => vscode.window.showTextDocument(controller.file('.spring-upgrade/todo.md')));
  cmd('sbu.setInputs', async () => {
    const c = await controller.compose();
    const ui = await readUserInputs(c.fs);
    const patch: UserInputsPatch = {};
    const ls = await vscode.window.showQuickPick([{ label: 'No', description: 'default: the application is not started locally', v: false }, { label: 'Yes', description: 'start locally and wait for health UP', v: true }], { title: 'Start the application locally during the upgrade (IN-11)?' });
    if (!ls) return;
    patch.localStart = { possible: ls.v };
    if (ls.v) patch.localStart.healthUrl = (await vscode.window.showInputBox({ prompt: 'Health URL', value: ui.localStart?.healthUrl ?? c.policy.policy.build?.startup?.healthUrl ?? 'http://localhost:8080/actuator/health' })) || undefined;
    await writeUserInputs(c.fs, c.policy.policy, { ...patch, decidedBy: controller.decider });
  });
  const approvalById = (id: string) => controller.snapshot.approvals.find((a) => a.id === id);
  const pickApproval = async (arg?: unknown) => {
    await controller.refresh();
    if (typeof arg === 'string') return approvalById(arg);
    const pending = controller.snapshot.approvals.filter((a) => a.status === 'pending');
    if (!pending.length) { vscode.window.showInformationMessage('Spring Upgrade: nothing is waiting for your decision.'); return undefined; }
    const p = await vscode.window.showQuickPick(pending.map((a) => ({ label: a.title, description: `${a.kind} · ${a.ref}`, detail: a.details?.split('\n')[0], a })), { title: 'Waiting for your decision' });
    return p?.a;
  };
  cmd('sbu.approve', async (arg?: never) => { const a = await pickApproval(arg); if (a) await controller.decide(a, 'approved'); });
  cmd('sbu.reject', async (arg?: never) => { const a = await pickApproval(arg); if (a) await controller.decide(a, 'rejected'); });
  cmd('sbu.restartPhase', async () => {
    await controller.refresh();
    const failed = (controller.snapshot.report?.phases ?? []).filter((p) => p.status === 'Failed');
    if (!failed.length) { vscode.window.showInformationMessage('No failed (STOPped) phase.'); return; }
    const p = await vscode.window.showQuickPick(failed.map((x) => x.key), { title: 'Restart which phase?' });
    const reason = p && (await vscode.window.showInputBox({ prompt: `Reason for restarting ${p}`, validateInput: (v) => (v ? undefined : 'required') }));
    if (!p || !reason) return;
    await (await openEngine(await controller.compose())).restartPhase(p, reason, controller.decider);
    output.appendLine(`${p} restarted: ${reason}`);
  });
  cmd('sbu.recover', async () => {
    const ok = await vscode.window.showWarningMessage('Discard all uncommitted changes on the work branch?', { modal: true }, 'Discard');
    if (!ok) return;
    const d = await (await openEngine(await controller.compose())).recover();
    vscode.window.showInformationMessage(`Discarded ${d.length} path(s).`);
  });

  // First start in this project: the only setup question (Maven and JDK paths), then the target choice and the run.
  if (!embeddedPolicy()) {
    output.appendLine('First start on this machine: asking for the Maven and JDK paths.');
    void vscode.commands.executeCommand('sbu.start');
  } else output.appendLine('Ctrl+Shift+P → "Spring Upgrade: Start upgrade…" to pick a target or continue the upgrade.');
}

export function deactivate(): void { /* Controller.dispose cancels an active run */ }
