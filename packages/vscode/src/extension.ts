import * as vscode from 'vscode';
import { existsSync } from 'node:fs';
import * as path from 'node:path';
import { describeTarget, MANAGED_POLICY, PATHS, readUserInputs, writeUserInputs, type UserInputsPatch } from '@spring-upgrade/core';
import { checkJavaHome, checkMavenHome, chooseTarget, detectJavaHome, detectMavenHome, managedPolicyPaths, openEngine, upgradeChoices, writeManagedPolicy } from '@spring-upgrade/core/node';
import { Controller } from './controller.js';
import { ActionsProvider, ApprovalsProvider, WorkProvider } from './views.js';
import { Dashboard } from './dashboard.js';
import { registerChat } from './chat.js';

/** A Maven root is a workspace folder with its own root pom.xml (nested fixture POMs do not count). */
function findRepo(): string | undefined {
  return (vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath).find((p) => existsSync(path.join(p, 'pom.xml')));
}

/** sbu.policyPath overrides; otherwise the embedded policy generated at .spring-upgrade/policy/policy.yaml. */
function configuredPolicy(): string | undefined {
  return vscode.workspace.getConfiguration('sbu').get<string>('policyPath') || undefined;
}

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  const root = findRepo();
  const output = vscode.window.createOutputChannel('Spring Upgrade');
  context.subscriptions.push(output);
  output.appendLine(`Spring Upgrade Agent build ${(globalThis as { __SBU_BUILD__?: string }).__SBU_BUILD__ ?? 'dev'}`);
  if (!root) { output.appendLine('No Maven project (root pom.xml) in the workspace.'); return; }
  const controller = new Controller(root, configuredPolicy(), output);
  context.subscriptions.push(controller);

  const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 50);
  status.command = 'springUpgrade.dashboard.focus';
  context.subscriptions.push(status);
  controller.onDidChange(() => {
    const r = controller.snapshot.report;
    status.text = `$(arrow-up) Boot ${r?.source?.version ?? '?'}→${r?.target?.pin ?? r?.target?.minor ?? '?'} ${controller.snapshot.running ? '$(sync~spin)' : r?.result ?? ''}`;
    status.tooltip = controller.snapshot.error ?? controller.snapshot.next;
    status.show();
  });

  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider('springUpgrade.dashboard', new Dashboard(controller)),
    vscode.window.registerTreeDataProvider('springUpgrade.work', new WorkProvider(controller)),
    vscode.window.registerTreeDataProvider('springUpgrade.actions', new ActionsProvider(controller)),
    vscode.window.registerTreeDataProvider('springUpgrade.approvals', new ApprovalsProvider(controller)),
  );
  if (typeof (vscode as { chat?: unknown }).chat === 'object') context.subscriptions.push(registerChat(controller));

  const cmd = (id: string, fn: (...a: never[]) => unknown) => context.subscriptions.push(vscode.commands.registerCommand(id, async (...a: never[]) => {
    try { await fn(...a); } catch (e) { vscode.window.showErrorMessage(`Spring Upgrade: ${(e as Error).message}`); }
  }));

  /**
   * The only setup question: Maven and JDK paths, written into the embedded policy (git-ignored, never committed).
   * Returns false when the developer cancels.
   */
  const askPaths = async (force: boolean): Promise<boolean> => {
    if (configuredPolicy()) return true;
    const known = managedPolicyPaths(root);
    if (!force && known?.mavenHome && known.javaHome) return true;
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
    const file = writeManagedPolicy(root, { mavenHome, javaHome });
    output.appendLine(`Policy written to ${path.relative(root, file)} (Maven ${mavenHome}, JDK ${javaHome}); it is git-ignored.`);
    await controller.refresh();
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
    return true;
  };

  cmd('sbu.start', async () => {
    if (!(await askPaths(false))) return;
    controller.policyPath = configuredPolicy();
    const c = await controller.compose();
    // A started upgrade continues with its target; otherwise the developer picks the version first.
    const started = c.fs.exists(PATHS.planLock) || c.fs.exists(PATHS.state);
    if (!started && !(await pickTarget())) return;
    await controller.run({ kind: 'end' });
  });
  cmd('sbu.configurePaths', () => askPaths(true));
  cmd('sbu.selectTarget', async () => {
    if (!(await askPaths(false))) return;
    const c = await controller.compose();
    if (c.fs.exists(PATHS.planLock)) { vscode.window.showWarningMessage('Spring Upgrade: an upgrade is already planned; its target cannot change (restart J0/F0 before the work branch exists to choose again).'); return; }
    if (await pickTarget()) await controller.refresh();
  });
  cmd('sbu.run', () => controller.run({ kind: 'end' }));
  cmd('sbu.runNext', () => controller.run({ kind: 'next' }));
  cmd('sbu.cancel', () => controller.cancel());
  cmd('sbu.refresh', () => controller.refresh());
  cmd('sbu.openPolicy', async () => {
    const c = await controller.compose();
    await vscode.window.showTextDocument(vscode.Uri.file(c.policy.path));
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
    await controller.refresh();
  });
  const approvalById = (id: string) => controller.snapshot.approvals.find((a) => a.id === id);
  const pickApproval = async (arg?: unknown) => {
    const fromItem = arg && typeof arg === 'object' && 'command' in (arg as object) ? ((arg as { command?: { arguments?: string[] } }).command?.arguments?.[0]) : typeof arg === 'string' ? arg : undefined;
    if (fromItem) return approvalById(fromItem);
    const pending = controller.snapshot.approvals.filter((a) => a.status === 'pending');
    const p = await vscode.window.showQuickPick(pending.map((a) => ({ label: a.title, description: `${a.kind} · ${a.ref}`, a })), { title: 'Waiting for your decision' });
    return p?.a;
  };
  cmd('sbu.approve', async (arg?: never) => { const a = await pickApproval(arg); if (a) await controller.decide(a, 'approved'); });
  cmd('sbu.reject', async (arg?: never) => { const a = await pickApproval(arg); if (a) await controller.decide(a, 'rejected'); });
  cmd('sbu.showApproval', async (id: never) => {
    const a = approvalById(id);
    if (!a) return;
    const doc = await vscode.workspace.openTextDocument({ language: 'markdown', content: `# ${a.title}\n\n- id: \`${a.id}\`\n- kind: ${a.kind}\n- ref: ${a.ref}\n- status: ${a.status}${a.decidedBy ? ` by ${a.decidedBy}` : ''}\n${(a.required ?? []).map((f) => `- required: **${f.name}** — ${f.description}`).join('\n')}\n\n\`\`\`\n${a.details ?? ''}\n\`\`\`\n` });
    await vscode.window.showTextDocument(doc, { preview: true });
  });
  cmd('sbu.restartPhase', async () => {
    const failed = (controller.snapshot.report?.phases ?? []).filter((p) => p.status === 'Failed');
    if (!failed.length) { vscode.window.showInformationMessage('No failed (STOPped) phase.'); return; }
    const p = await vscode.window.showQuickPick(failed.map((x) => x.key), { title: 'Restart which phase?' });
    const reason = p && (await vscode.window.showInputBox({ prompt: `Reason for restarting ${p}`, validateInput: (v) => (v ? undefined : 'required') }));
    if (!p || !reason) return;
    await (await openEngine(await controller.compose())).restartPhase(p, reason, controller.decider);
    await controller.refresh();
  });
  cmd('sbu.recover', async () => {
    const ok = await vscode.window.showWarningMessage('Discard all uncommitted changes on the work branch?', { modal: true }, 'Discard');
    if (!ok) return;
    const d = await (await openEngine(await controller.compose())).recover();
    vscode.window.showInformationMessage(`Discarded ${d.length} path(s).`);
    await controller.refresh();
  });

  let timer: NodeJS.Timeout | undefined;
  const debounce = () => { if (timer) clearTimeout(timer); timer = setTimeout(() => void controller.refresh(), 400); };
  for (const glob of ['**/pom.xml', '.spring-upgrade/**/*.json', '.spring-upgrade/policy/*.yaml']) {
    const w = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(root, glob));
    w.onDidChange(debounce); w.onDidCreate(debounce); w.onDidDelete(debounce);
    context.subscriptions.push(w);
  }
  context.subscriptions.push(vscode.workspace.onDidChangeConfiguration((e) => { if (e.affectsConfiguration('sbu')) { controller.policyPath = configuredPolicy(); debounce(); } }));

  // First start in this project: the only setup question (Maven and JDK paths), then the target choice and the run.
  if (!configuredPolicy() && !existsSync(path.join(root, MANAGED_POLICY))) {
    output.appendLine('No policy yet: asking for the Maven and JDK paths.');
    void vscode.commands.executeCommand('sbu.start');
  } else await controller.refresh();
}

export function deactivate(): void { /* Controller.dispose cancels an active run */ }
