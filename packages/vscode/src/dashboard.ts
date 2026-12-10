import * as vscode from 'vscode';
import type { Controller } from './controller.js';

const esc = (s: unknown) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);

export class Dashboard implements vscode.WebviewViewProvider {
  private view?: vscode.WebviewView;
  constructor(private readonly c: Controller) { c.onDidChange(() => this.render()); }

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    view.webview.options = { enableScripts: true };
    view.webview.onDidReceiveMessage((m: { command: string }) => {
      const allowed = ['sbu.wizard', 'sbu.run', 'sbu.runNext', 'sbu.cancel', 'sbu.selectTarget', 'sbu.setInputs', 'sbu.openPolicy', 'sbu.openReport', 'sbu.selectModel', 'sbu.knowledgePropose', 'sbu.knowledgeLock'];
      if (allowed.includes(m.command)) vscode.commands.executeCommand(m.command);
    });
    this.render();
  }

  private render(): void {
    if (!this.view) return;
    const s = this.c.snapshot;
    const r = s.report;
    const nonce = Math.random().toString(36).slice(2);
    const phases = (r?.phases ?? []).map((p) => `<div class="ph ${esc(p.status)}" title="${esc(p.reason ?? '')}"><b>${esc(p.key)}</b> ${esc(p.title)}<span>${esc(p.status)}</span></div>`).join('');
    const btn = (cmd: string, label: string, disabled = false) => `<button ${disabled ? 'disabled' : ''} data-cmd="${cmd}">${label}</button>`;
    this.view.webview.html = `<!DOCTYPE html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';">
<style>body{font-family:var(--vscode-font-family);font-size:12px;color:var(--vscode-foreground);padding:6px}
h3{margin:8px 0 4px}.kv{display:grid;grid-template-columns:auto 1fr;gap:2px 8px}.kv b{color:var(--vscode-descriptionForeground);font-weight:normal}
.ph{display:flex;gap:6px;padding:2px 4px;border-left:3px solid var(--vscode-editorWidget-border)}.ph span{margin-left:auto}
.Passed{border-color:var(--vscode-testing-iconPassed)}.Blocked,.Failed{border-color:var(--vscode-testing-iconFailed)}.Fixing{border-color:var(--vscode-editorWarning-foreground)}.NotApplicable{opacity:.6}
button{margin:2px;padding:3px 8px;background:var(--vscode-button-background);color:var(--vscode-button-foreground);border:0;cursor:pointer}button[disabled]{opacity:.5}
.err{color:var(--vscode-errorForeground)}</style></head><body>
${s.error ? `<p class="err">${esc(s.error)}</p>` : ''}
<div>${btn('sbu.run', s.running ? 'Running…' : 'Run / resume', s.running)}${btn('sbu.runNext', 'Next step', s.running)}${btn('sbu.cancel', 'Pause', !s.running)}${btn('sbu.wizard', 'Guided wizard')}</div>
<div class="kv"><b>Result</b><span>${esc(r?.result ?? '-')}</span><b>Source</b><span>${esc(r?.source?.version ?? '-')}</span><b>Target</b><span>${esc(r?.target ? `${r.target.minor} (${r.target.pin ?? '?'})` : 'not selected')}</span>
<b>Jumps</b><span>${esc((r?.jumps ?? []).map((j) => j.key).join(', ') || '-')}</span><b>Next</b><span>${esc(s.next ?? '-')}</span><b>Plan</b><span>${esc(s.planHash?.slice(0, 12) ?? 'not locked')}</span>
<b>Approvals</b><span>${r ? `${r.approvals.pending} pending` : '-'}</span><b>Model</b><span>${esc(s.model)} · ${esc(this.c.usage())}</span></div>
<div>${btn('sbu.selectTarget', 'Target…')}${btn('sbu.setInputs', 'Inputs…')}${btn('sbu.openPolicy', 'Policy')}${btn('sbu.openReport', 'Report')}${btn('sbu.selectModel', 'Model…')}${btn('sbu.knowledgePropose', 'Propose knowledge')}${btn('sbu.knowledgeLock', 'Lock knowledge')}</div>
<h3>Phases</h3>${phases || '<i>No plan yet — run to start the baseline (F0).</i>'}
<script nonce="${nonce}">const vs=acquireVsCodeApi();document.querySelectorAll('button[data-cmd]').forEach(b=>b.addEventListener('click',()=>vs.postMessage({command:b.dataset.cmd})));</script>
</body></html>`;
  }
}
