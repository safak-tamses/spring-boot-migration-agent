import { SbuError } from '../errors.js';
import { PATHS } from '../engine/paths.js';
import type { NodeFileSystem } from '../util/fs.js';
import { validateReport, type UpgradeReport } from './schema.js';

const icon: Record<string, string> = { Passed: '✅', Pass: '✅', NotApplicable: '➖', Pending: '⏳', Running: '🔄', Blocked: '⛔', Fixing: '🛠', Failed: '❌', Fail: '❌', Cancelled: '⏹' };

export function renderMarkdown(r: UpgradeReport): string {
  const L: string[] = [];
  L.push(`# Spring Boot upgrade report`, '');
  L.push(`- **Result:** ${r.result}`, `- **Source:** ${r.source?.version ?? 'unknown'} (${r.source?.kind ?? '?'})`, `- **Target:** ${r.target ? `${r.target.minor} (${r.target.pin ?? 'pin?'})` : 'not selected'}`);
  if (r.jumps.length) L.push(`- **Jumps:** ${r.jumps.map((j) => `${j.id} ${j.key} → ${j.toPin} (Java ${j.java}${j.cloud ? `, Cloud ${j.cloud}` : ''})`).join('; ')}`);
  L.push(`- **Branches:** base ${r.project.baseBranch ?? '?'}, work ${r.project.workBranch ?? '?'}${r.project.changeRequest ? `, CR ${r.project.changeRequest}` : ''}`);
  if (r.planHash) L.push(`- **Plan hash:** \`${r.planHash.slice(0, 16)}\``);
  L.push(`- **Generated:** ${r.generatedAt}`, '');
  if (r.narrative) L.push('## Summary', '', r.narrative, '');
  L.push('## Phases', '', '| Phase | Status | Gate attempts | Gates |', '|---|---|---|---|');
  for (const p of r.phases) L.push(`| ${p.key} ${p.title} | ${icon[p.status] ?? ''} ${p.status}${p.reason ? ` (${p.reason})` : ''} | ${p.attempts} | ${p.gates.map((g) => `${g.id} ${icon[g.status] ?? g.status}`).join(' ')} |`);
  L.push('', '## Validation', '', `- Baseline tests: ${fmtTests(r.validation.baselineTests)}`, `- Latest tests: ${fmtTests(r.validation.latestTests)}`, `- Failed gates: ${r.validation.failedGates.join(', ') || 'none'}`, '');
  L.push('## Developer actions', '');
  if (!r.developerActions.length) L.push('None.');
  for (const a of r.developerActions) L.push(`- ${a.blocking ? '⛔' : '•'} **${a.title}** (${a.phaseKey}${a.stepId ? ` ${a.stepId}` : ''}) — ${a.reason}. ${a.location ? `Location: \`${a.location}\`. ` : ''}${a.instruction} _Verify: ${a.verification}_`);
  L.push('', '## Approvals', '', `${r.approvals.approved} approved, ${r.approvals.pending} pending, ${r.approvals.rejected} rejected.`, '');
  if (r.risks.length) L.push('## Risks', '', ...r.risks.map((x) => `- ${x}`), '');
  L.push('## Model usage', '', `${r.models.calls} call(s), ${r.models.inputTokens} input / ${r.models.outputTokens} output tokens.`, r.models.cost !== undefined ? `Estimated cost: $${r.models.cost.toFixed(4)}.` : r.models.calls ? `Cost unavailable (no pricing for: ${r.models.unpricedModels.join(', ') || 'configured models'}).` : '', '');
  for (const p of r.phases) {
    L.push(`### ${p.key} — ${p.title}`, '');
    for (const s of p.steps) L.push(`- ${icon[s.status] ?? ''} ${s.id} ${s.title}${s.summary ? ` — ${s.summary}` : s.reason ? ` — ${s.reason}` : ''}`);
    for (const g of p.gates) L.push(`- ${icon[g.status] ?? ''} ${g.id}${g.rationale ? ` — ${g.rationale}` : ''}`);
    L.push('');
  }
  return L.join('\n');
}

const fmtTests = (t?: Record<string, number>) => t ? `${t.total} total, ${t.failures} failures, ${t.errors} errors, ${t.skipped} skipped${t.flaky ? `, ${t.flaky} flaky` : ''}` : 'n/a';

export function renderTodo(r: UpgradeReport): string {
  const L = ['# Upgrade todo', ''];
  const sections: [string, (p: UpgradeReport['phases'][number]) => boolean][] = [['Analysis', (p) => p.key.endsWith('/F0')], ['Operations', (p) => /\/F[1-6]$/.test(p.key)], ['Review', (p) => p.key.endsWith('/F7')], ['Completion', (p) => p.key.endsWith('/F8')]];
  for (const [name, f] of sections) {
    L.push(`## ${name}`, '');
    for (const p of r.phases.filter(f)) for (const s of p.steps) L.push(`- [${s.status === 'Passed' || s.status === 'NotApplicable' ? 'x' : ' '}] ${p.key} ${s.id} ${s.title}${s.status === 'Blocked' ? ' ⛔' : ''}`);
    L.push('');
  }
  return L.join('\n');
}

export function renderActions(r: UpgradeReport): string {
  const L = ['# Developer actions', ''];
  if (!r.developerActions.length) L.push('No open developer actions.');
  for (const a of r.developerActions) L.push(`## ${a.blocking ? '⛔ ' : ''}${a.title}`, '', `- Phase: ${a.phaseKey}${a.stepId ? ` / ${a.stepId}` : ''}`, `- Reason: ${a.reason}`, `- Owner: ${a.owner}`, ...(a.location ? [`- Location: \`${a.location}\``] : []), `- Instruction: ${a.instruction}`, `- Verification: ${a.verification}`, ...(a.approvalId ? [`- Approval: \`${a.approvalId}\``] : []), '');
  return L.join('\n');
}

export function renderPr(r: UpgradeReport): string {
  return [
    `# Upgrade Spring Boot ${r.source?.version ?? ''} → ${r.target?.pin ?? r.target?.minor ?? ''}`, '',
    r.narrative ?? `Automated, evidence-backed Spring Boot upgrade through ${r.jumps.map((j) => j.key).join(', ') || 'the policy chain'}.`, '',
    '## Jumps', ...r.jumps.map((j) => `- ${j.id} ${j.key}: Boot ${j.toPin}, Java ${j.java}${j.cloud ? `, Cloud ${j.cloud}` : ''}`), '',
    '## Validation', `- Baseline tests: ${fmtTests(r.validation.baselineTests)}`, `- Final tests: ${fmtTests(r.validation.latestTests)}`, '',
    '## Open items', ...(r.developerActions.length ? r.developerActions.map((a) => `- ${a.blocking ? '[blocking] ' : ''}${a.title}`) : ['- none']), '',
    `Change request: ${r.project.changeRequest ?? 'n/a'} · Plan hash: ${r.planHash?.slice(0, 16) ?? 'n/a'} · Report: .spring-upgrade/upgrade-report.md`, '',
    '_Push, PR creation, CI and deployment remain developer actions._', '',
  ].join('\n');
}

export type ReportFormat = 'json' | 'md' | 'pr';
export function formatReport(r: UpgradeReport, f: ReportFormat): string { return f === 'json' ? JSON.stringify(r, null, 2) : f === 'pr' ? renderPr(r) : renderMarkdown(r); }

/** Validate, then write JSON/Markdown/todo/actions/PR. An invalid report writes nothing. */
export async function writeReport(fs: NodeFileSystem, r: UpgradeReport): Promise<string[]> {
  const issues = validateReport(r);
  if (issues.length) throw new SbuError('REPORT_INVALID', `report failed schema validation:\n  - ${issues.join('\n  - ')}`, issues);
  const previous = await fs.readJson<UpgradeReport>(PATHS.reportJson).catch(() => undefined);
  if (previous && JSON.stringify({ ...previous, generatedAt: '' }) === JSON.stringify({ ...r, generatedAt: '' })) return [];
  await fs.writeJson(PATHS.reportJson, r);
  await fs.write(PATHS.reportMd, renderMarkdown(r));
  await fs.write(PATHS.todo, renderTodo(r));
  await fs.write(PATHS.actions, renderActions(r));
  await fs.write(PATHS.pr, renderPr(r));
  return [PATHS.reportJson, PATHS.reportMd, PATHS.todo, PATHS.actions, PATHS.pr];
}
