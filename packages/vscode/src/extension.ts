import * as vscode from 'vscode';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import * as path from 'node:path';
import { POLICY_CANDIDATES, readUserInputs, writeUserInputs, targetOptions, describeTarget, selectTarget, collectRepoFiles, detectCurrentBoot, ModelSelection, resolveEffectiveBoot, isPlaceholder, javaReleaseOf, parseJavaRelease, type UserInputsPatch } from '@spring-upgrade/core';
import { openEngine, describeModels, syncKnowledge } from '@spring-upgrade/core/node';
import { EXAMPLE_POLICY } from '@spring-upgrade/cli/example-policy';
import { Controller } from './controller.js';
import { Secrets } from './secrets.js';
import { ActionsProvider, ApprovalsProvider, KnowledgeProvider, WorkProvider } from './views.js';
import { Dashboard } from './dashboard.js';
import { Bridge } from './bridge.js';
import { registerChat } from './chat.js';

const MANAGED_POLICY = '.spring-upgrade/policy/policy.yaml';

/** A Maven root is a workspace folder with its own root pom.xml (nested fixture POMs do not count). */
function findRepo(): string | undefined {
  return (vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath).find((p) => existsSync(path.join(p, 'pom.xml')));
}

function policyFor(root: string): string | undefined {
  const cfg = vscode.workspace.getConfiguration('sbu').get<string>('policyPath');
  if (cfg) return cfg;
  return POLICY_CANDIDATES.some((c) => existsSync(path.join(root, c))) ? undefined : existsSync(path.join(root, MANAGED_POLICY)) ? MANAGED_POLICY : undefined;
}

/**
 * The wizard needs a console Node.js. VS Code's own binary (ELECTRON_RUN_AS_NODE) works on macOS/Linux,
 * but on Windows Code.exe is a GUI-subsystem program and writes nothing to the terminal, so a real
 * `node` is preferred everywhere: sbu.nodePath, then PATH; the VS Code binary is a non-Windows fallback.
 */
function resolveNode(): { exe: string; env: Record<string, string> } | { error: string } {
  const configured = vscode.workspace.getConfiguration('sbu').get<string>('nodePath')?.trim();
  const names = process.platform === 'win32' ? ['node.exe', 'node.cmd'] : ['node'];
  const candidates = configured ? [configured] : (process.env.PATH ?? process.env.Path ?? '').split(path.delimiter).filter(Boolean).flatMap((d) => names.map((n) => path.join(d, n)));
  for (const exe of candidates) {
    if (!existsSync(exe) || exe.endsWith('.cmd')) continue;
    try {
      const v = execFileSync(exe, ['--version'], { encoding: 'utf8', timeout: 5000, windowsHide: true }).trim();
      const [maj, min] = v.replace(/^v/, '').split('.').map(Number);
      if (maj > 20 || (maj === 20 && min >= 12)) return { exe, env: {} };
      if (configured) return { error: `sbu.nodePath points to Node ${v}; Node >= 20.12 is required.` };
    } catch { /* try the next candidate */ }
  }
  if (configured) return { error: `sbu.nodePath (${configured}) is not a working Node.js executable.` };
  if (process.platform !== 'win32') return { exe: process.execPath, env: { ELECTRON_RUN_AS_NODE: '1' } };
  return { error: 'Node.js >= 20.12 was not found on PATH. Install Node.js (22 LTS recommended) or set the sbu.nodePath setting to node.exe, then reload the window.' };
}

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  const root = findRepo();
  const output = vscode.window.createOutputChannel('Spring Upgrade');
  context.subscriptions.push(output);
  output.appendLine(`Spring Upgrade Agent build ${(globalThis as { __SBU_BUILD__?: string }).__SBU_BUILD__ ?? 'dev'}`);
  if (!root) { output.appendLine('No Maven project (root pom.xml) in the workspace.'); return; }
  const secrets = new Secrets(context.secrets);
  const controller = new Controller(root, policyFor(root), secrets, output);
  context.subscriptions.push(controller);

  const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 50);
  status.command = 'springUpgrade.dashboard.focus';
  context.subscriptions.push(status);
  controller.onDidChange(() => {
    const r = controller.snapshot.report;
    status.text = `$(arrow-up) Boot ${r?.source?.version ?? '?'}→${r?.target?.minor ?? '?'} ${controller.snapshot.running ? '$(sync~spin)' : r?.result ?? ''}`;
    status.tooltip = controller.snapshot.error ?? controller.snapshot.next;
    status.show();
  });

  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider('springUpgrade.dashboard', new Dashboard(controller)),
    vscode.window.registerTreeDataProvider('springUpgrade.work', new WorkProvider(controller)),
    vscode.window.registerTreeDataProvider('springUpgrade.actions', new ActionsProvider(controller)),
    vscode.window.registerTreeDataProvider('springUpgrade.approvals', new ApprovalsProvider(controller)),
    vscode.window.registerTreeDataProvider('springUpgrade.skills', new KnowledgeProvider(controller)),
  );
  if (typeof (vscode as { chat?: unknown }).chat === "object") context.subscriptions.push(registerChat(controller));

  const cmd = (id: string, fn: (...a: never[]) => unknown) => context.subscriptions.push(vscode.commands.registerCommand(id, async (...a: never[]) => {
    try { await fn(...a); } catch (e) { vscode.window.showErrorMessage(`Spring Upgrade: ${(e as Error).message}`); }
  }));

  // While the terminal wizard runs it owns .spring-upgrade; the panel does not re-read those files (Windows locks).
  let wizardRunning = 0;
  let bridgeInstance: Bridge | undefined;
  const bridgeOf = async () => {
    if (!bridgeInstance) { bridgeInstance = new Bridge(secrets, output); context.subscriptions.push(bridgeInstance); }
    return bridgeInstance.start();
  };
  cmd('sbu.wizard', async () => {
    const node = resolveNode();
    if ('error' in node) { vscode.window.showErrorMessage(`Spring Upgrade: ${node.error}`); return; }
    const bridge = await bridgeOf();
    const env: Record<string, string> = { ...node.env, SBU_PAUSE_ON_EXIT: '1', SBU_BRIDGE_URL: bridge.url, SBU_BRIDGE_TOKEN: bridge.token };
    const conf = await secrets.credentials('confluence');
    const art = await secrets.credentials('artifactory');
    if (conf?.token) env.SBU_CONFLUENCE_TOKEN = conf.token;
    if (art?.token) env.SBU_ARTIFACTORY_TOKEN = art.token;
    const args = [path.join(context.extensionPath, 'out', 'sbu.mjs'), 'wizard', '--repo', root];
    const policy = policyFor(root);
    if (policy) args.push('--policy', policy);
    const term = vscode.window.createTerminal({ name: 'Spring Upgrade wizard', shellPath: node.exe, shellArgs: args, cwd: root, env, isTransient: true });
    term.show();
    wizardRunning++;
    const sub = vscode.window.onDidCloseTerminal((t) => { if (t === term) { sub.dispose(); wizardRunning = Math.max(0, wizardRunning - 1); void controller.refresh(); } });
  });
  cmd('sbu.run', () => controller.run({ kind: 'end' }));
  cmd('sbu.runNext', () => controller.run({ kind: 'next' }));
  cmd('sbu.cancel', () => controller.cancel());
  cmd('sbu.refresh', () => controller.refresh());
  cmd('sbu.openPolicy', async () => {
    const c = await controller.compose();
    await vscode.window.showTextDocument(vscode.Uri.file(c.policy.path));
  });
  cmd('sbu.createPolicy', async () => {
    if (POLICY_CANDIDATES.some((c) => existsSync(path.join(root, c)))) { vscode.window.showInformationMessage('A policy already exists; it was not changed.'); return; }
    const ok = await vscode.window.showWarningMessage(`Create an example policy at ${MANAGED_POLICY}? Its placeholders are NOT approved pins.`, { modal: true }, 'Create');
    if (!ok) return;
    mkdirSync(path.join(root, path.dirname(MANAGED_POLICY)), { recursive: true });
    writeFileSync(path.join(root, MANAGED_POLICY), EXAMPLE_POLICY);
    await vscode.window.showTextDocument(vscode.Uri.file(path.join(root, MANAGED_POLICY)));
  });
  cmd('sbu.openReport', () => vscode.commands.executeCommand('markdown.showPreview', controller.file('.spring-upgrade/upgrade-report.md')));
  cmd('sbu.openTodo', () => vscode.window.showTextDocument(controller.file('.spring-upgrade/todo.md')));
  cmd('sbu.selectTarget', async () => {
    const c = await controller.compose();
    const repo = await collectRepoFiles(c.fs);
    const current = detectCurrentBoot(repo.poms, c.policy.policy.enterprise?.parents ?? []);
    const ui = await readUserInputs(c.fs);
    let currentVersion = current.version ?? ui.declaredCurrentBoot;
    if (!currentVersion && current.source !== 'mixed') {
      // Enterprise parent / foreign BOM: ask Maven for the effective POM (read-only, output outside the repo).
      const java = parseJavaRelease(javaReleaseOf(repo.poms[0]!));
      const jdk = java !== undefined && c.policy.policy.java.jdkHomes[String(java)] && !isPlaceholder(c.policy.policy.java.jdkHomes[String(java)]) ? java : undefined;
      const eff = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'Spring Upgrade: resolving the effective POM with Maven…', cancellable: true }, (_p, token) => {
        const ac = new AbortController();
        token.onCancellationRequested(() => ac.abort());
        return resolveEffectiveBoot(c.maven, { jdk, signal: ac.signal });
      });
      if (eff.version) {
        currentVersion = eff.version;
        await writeUserInputs(c.fs, c.policy.policy, { declaredCurrentBoot: eff.version });
        output.appendLine(`Current Boot ${eff.version} resolved from the effective POM.`);
      } else {
        output.appendLine(`Effective POM: ${eff.error ?? 'no Boot version'}\n${eff.log.slice(-4000)}`);
        const v = await vscode.window.showInputBox({ title: 'Current Spring Boot version', prompt: `Effective POM could not be resolved (${eff.error ?? 'no Boot version'}). Enter the current version; F0.2 verifies it.`, validateInput: (x) => /^\d+\.\d+(\.\d+)?$/.test(x) ? undefined : 'use x.y or x.y.z' });
        if (!v) return;
        currentVersion = v;
        await writeUserInputs(c.fs, c.policy.policy, { declaredCurrentBoot: v });
      }
    }
    const opts = await targetOptions(c.policy.policy, currentVersion, c.catalog);
    const pick = await vscode.window.showQuickPick(opts.map((o) => ({ label: o.minor, description: describeTarget(o), detail: o.selectable ? undefined : `not selectable: ${o.reason}`, o })), { title: `Target (current ${currentVersion ?? 'unresolved'}) — policy targets only` });
    if (!pick) return;
    await selectTarget(c.fs, c.policy.policy, opts, pick.o.minor);
    await controller.refresh();
  });
  cmd('sbu.setInputs', async () => {
    const c = await controller.compose();
    const ui = await readUserInputs(c.fs);
    const patch: UserInputsPatch = {};
    const base = await vscode.window.showInputBox({ prompt: 'Base branch (IN-01)', value: ui.baseBranch ?? (await c.git.currentBranch()) ?? '' });
    if (base === undefined) return;
    if (base) patch.baseBranch = base;
    const cr = await vscode.window.showInputBox({ prompt: `Change request (IN-09)${c.policy.policy.changeRequest?.required ? ' — required by policy' : ' — optional'}`, value: ui.changeRequest ?? '' });
    if (cr) patch.changeRequest = cr;
    const ls = await vscode.window.showQuickPick([{ label: 'Yes', description: 'start locally and wait for health UP', v: true }, { label: 'No', description: 'provide manual startup evidence', v: false }], { title: 'Local startup possible (IN-11)?' });
    if (ls) {
      patch.localStart = { possible: ls.v };
      if (ls.v) {
        patch.localStart.healthUrl = (await vscode.window.showInputBox({ prompt: 'Health URL', value: ui.localStart?.healthUrl ?? c.policy.policy.build?.startup?.healthUrl ?? 'http://localhost:8080/actuator/health' })) || undefined;
        patch.localStart.profile = (await vscode.window.showInputBox({ prompt: 'Spring profile (optional)', value: ui.localStart?.profile ?? '' })) || undefined;
      }
    }
    await writeUserInputs(c.fs, c.policy.policy, { ...patch, decidedBy: controller.decider });
    await controller.refresh();
  });
  const approvalById = (id: string) => controller.snapshot.approvals.find((a) => a.id === id);
  const pickApproval = async (arg?: unknown) => {
    const fromItem = arg && typeof arg === 'object' && 'command' in (arg as object) ? ((arg as { command?: { arguments?: string[] } }).command?.arguments?.[0]) : typeof arg === 'string' ? arg : undefined;
    if (fromItem) return approvalById(fromItem);
    const pending = controller.snapshot.approvals.filter((a) => a.status === 'pending');
    const p = await vscode.window.showQuickPick(pending.map((a) => ({ label: a.title, description: `${a.kind} · ${a.ref}`, a })), { title: 'Pending approvals' });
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
  cmd('sbu.knowledgeSync', async () => { const c = await controller.compose(); const r = await syncKnowledge(c, 'refresh'); vscode.window.showInformationMessage(`Confluence: ${r.status} (${r.pages} pages). Synced pages still need proposal, approval and lock.`); await controller.refresh(); });
  cmd('sbu.knowledgePropose', async () => { const c = await controller.compose(); const ids = await c.knowledgeSession.propose(); vscode.window.showInformationMessage(`${ids.length} knowledge approval request(s) opened.`); await controller.refresh(); });
  cmd('sbu.knowledgeLock', async () => {
    const c = await controller.compose();
    if (c.fs.exists('.spring-upgrade/upgrade-plan.lock.json') && !(await vscode.window.showWarningMessage('A plan is locked; changing approved knowledge makes it stale. Lock anyway?', { modal: true }, 'Lock'))) return;
    const lock = await c.knowledgeSession.lock();
    vscode.window.showInformationMessage(`Locked ${lock.bindings.length} approved binding(s).`);
    await controller.refresh();
  });
  cmd('sbu.setConfluenceToken', async () => { if (await secrets.prompt('confluence')) await controller.refresh(); });
  cmd('sbu.setArtifactoryToken', async () => { if (await secrets.prompt('artifactory')) await controller.refresh(); });
  cmd('sbu.clearTokens', async () => { await secrets.clear(); vscode.window.showInformationMessage('Stored tokens removed.'); });
  cmd('sbu.selectModel', async () => {
    const c = await controller.compose();
    const d = await describeModels(c);
    if (d.mode === 'off') { vscode.window.showInformationMessage('llm.mode is off in the policy; model selection does not override it.'); return; }
    const candidates = [...new Set([...(d.catalogue ?? []), ...d.allowed.filter((m) => !/[*?]/.test(m))])].filter((m) => ModelSelection.isAllowed(m, d.allowed));
    const pick = await vscode.window.showQuickPick(candidates, { title: `Small model tier (allowed: ${d.allowed.join(', ')})` });
    if (!pick) return;
    await vscode.workspace.getConfiguration('sbu').update('modelSmall', pick, vscode.ConfigurationTarget.Workspace);
    await controller.refresh();
  });

  let timer: NodeJS.Timeout | undefined;
  const debounce = () => { if (wizardRunning) return; if (timer) clearTimeout(timer); timer = setTimeout(() => void controller.refresh(), 400); };
  for (const glob of ['**/pom.xml', 'policy.yaml', '.spring-upgrade/**/*.json', '.spring-upgrade/policy/*.yaml', 'knowledge/**/*.md']) {
    const w = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(root, glob));
    w.onDidChange(debounce); w.onDidCreate(debounce); w.onDidDelete(debounce);
    context.subscriptions.push(w);
  }
  context.subscriptions.push(vscode.workspace.onDidChangeConfiguration((e) => { if (e.affectsConfiguration('sbu')) debounce(); }));
  await controller.refresh();
}

export function deactivate(): void { /* Controller.dispose cancels an active run */ }
