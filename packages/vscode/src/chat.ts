import * as vscode from 'vscode';
import { summarizeCost } from '@spring-upgrade/core';
import type { Controller } from './controller.js';

/** @springup: read-only. It never runs phases, changes files or approves anything. */
export function registerChat(c: Controller): vscode.Disposable {
  const handler: vscode.ChatRequestHandler = async (req, _ctx, stream, token) => {
    await c.refresh();
    const r = c.snapshot.report;
    if (!r) { stream.markdown(c.snapshot.error ?? 'No upgrade state yet.'); return; }
    const cmd = req.command ?? 'status';
    if (cmd === 'status') {
      stream.markdown(`**Result:** ${r.result}  \n**Upgrade:** ${r.source?.version ?? '?'} → ${r.target?.pin ?? r.target?.minor ?? '?'}  \n**Next:** ${c.snapshot.next ?? 'nothing'}  \n**Pending approvals:** ${r.approvals.pending}\n\n`);
      stream.markdown(r.phases.map((p) => `- ${p.key} ${p.title}: ${p.status}`).join('\n'));
    } else if (cmd === 'todo') {
      stream.markdown(r.phases.flatMap((p) => p.steps.filter((s) => !['Passed', 'NotApplicable'].includes(s.status)).map((s) => `- [ ] ${p.key} ${s.id} ${s.title} (${s.status})`)).join('\n') || 'Nothing left.');
    } else if (cmd === 'actions' || cmd === 'guide') {
      stream.markdown(r.developerActions.map((a) => `- ${a.blocking ? '⛔ ' : ''}**${a.title}** (${a.phaseKey}) — ${a.instruction} _Verify: ${a.verification}_`).join('\n') || 'No open developer actions.');
    } else if (cmd === 'whyBlocked' || cmd === 'explain') {
      const blocked = r.phases.filter((p) => ['Blocked', 'Fixing', 'Failed'].includes(p.status));
      stream.markdown(blocked.length ? blocked.map((p) => `**${p.key}** is ${p.status}: ${p.steps.filter((s) => ['Blocked', 'Failed'].includes(s.status)).map((s) => `${s.id} ${s.summary ?? ''}`).join('; ') || p.gates.filter((g) => g.status === 'Fail').map((g) => `${g.id} ${g.rationale}`).join('; ')}`).join('\n\n') : `Not blocked (result: ${r.result}).`);
      if (r.validation.failedGates.length) stream.markdown(`\n\nFailed gates: ${r.validation.failedGates.join(', ')}`);
    } else if (cmd === 'cost') {
      const m = r.models;
      stream.markdown(`${m.calls} model call(s), ${m.inputTokens} input / ${m.outputTokens} output tokens. ${m.cost !== undefined ? `Estimated cost $${m.cost.toFixed(4)}.` : 'Cost unavailable without complete pricing.'}`);
      void summarizeCost;
    } else if (cmd === 'versions') {
      stream.markdown(r.jumps.map((j) => `- ${j.id} ${j.key}: Boot ${j.toPin}, Java ${j.java}${j.cloud ? `, Cloud ${j.cloud}` : ''}`).join('\n') || 'No plan yet. Use **Start upgrade** on the dashboard to choose a target version.');
    }
    if (token.isCancellationRequested) return;
    stream.button({ command: 'springUpgrade.dashboard.focus', title: 'Open dashboard' });
  };
  const p = vscode.chat.createChatParticipant('spring-upgrade.springup', handler);
  p.iconPath = new vscode.ThemeIcon('arrow-up');
  return p;
}
