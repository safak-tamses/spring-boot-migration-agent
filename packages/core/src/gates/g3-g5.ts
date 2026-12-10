import type { GateResult } from '../engine/types.js';
import { stepData, type GateFacts } from './facts.js';
import { approved, stepProblem, verdict } from './util.js';

type Ev = (f: GateFacts) => GateResult;

function automationCommitProblems(f: GateFacts, steps: string[]): string[] {
  const p: string[] = [];
  for (const s of steps) {
    const st = f.steps[s];
    if (!st || st.status !== 'Passed' || !st.commit) continue;
    const c = f.commits.find((x) => x.sha === st.commit);
    if (!c) p.push(`${s} commit ${st.commit.slice(0, 8)} not on the work branch`);
    else if (c.kind !== 'automation' || c.step !== s) p.push(`${s} commit is not an automation commit for ${s}`);
  }
  return p;
}

export const G3: Record<string, Ev> = {
  /** Contract v2: dry-run and run must be equal; only line endings are normalised (policy gateContract.normalizeLineEndings). */
  'G3.1': (f) => {
    const p = [stepProblem(f, 'F3.1'), stepProblem(f, 'F3.4')].filter(Boolean) as string[];
    const d = stepData<{ patchEqual?: boolean; onlyInDryRun?: string[]; onlyInRun?: string[]; differing?: string[]; details?: Record<string, { dryRunOnly: string[]; runOnly: string[] }> }>(f, 'F3.4');
    if (d && d.patchEqual !== true) {
      const sample = Object.entries(d.details ?? {}).slice(0, 2).map(([file, x]) => `${file}: dry-run ${JSON.stringify(x.dryRunOnly.slice(0, 3))} vs run ${JSON.stringify(x.runOnly.slice(0, 3))}`).join('; ');
      p.push(`dry-run and run differ (dry-run only: ${d.onlyInDryRun?.join(', ') || '-'}; run only: ${d.onlyInRun?.join(', ') || '-'}; differing: ${d.differing?.join(', ') || '-'})${sample ? ` — ${sample}` : ''}`);
    }
    return verdict('G3.1', p, 'dry-run patch equals the applied run', d);
  },
  'G3.2': (f) => {
    const pin = f.jump!.toPin;
    const bad = f.pom.now.refs.filter((r) => r.kind !== 'enterprise-parent' && r.version !== pin).map((r) => `${r.pom}: ${r.version} != ${pin}`);
    return verdict('G3.2', f.pom.now.refs.length ? bad : ['no Boot reference found'], `Boot pinned to ${pin}`);
  },
  'G3.3': (f) => {
    const p: string[] = [];
    for (const [s, file] of [['F3.6', 'compile-errors-F3.json'], ['F3.7', 'residual-F3.json']] as const) {
      const sp = stepProblem(f, s);
      if (sp) p.push(sp); else if (!(file in f.steps[s]!.files)) p.push(`${file} missing`);
    }
    return verdict('G3.3', p, 'compile error and residual artefacts recorded');
  },
  'G3.4': (f) => verdict('G3.4', [...(f.tree.clean ? [] : [`dirty tree: ${f.tree.dirty.slice(0, 5).join(', ')}`]), ...automationCommitProblems(f, ['F3.4', 'F3.5'])], 'clean tree; automation commits present'),
};

interface Violation { rule: string; ga: string; version: string; module: string; detail: string }

export const G4: Record<string, Ev> = {
  /**
   * Contract v2: any D1–D6 violation fails. The only tolerance is narrow and opt-in
   * (gateContract.intermediateEnterpriseTolerance): on a non-final jump of an enterprise-parent
   * project, D2/D5 violations of corporate-group coordinates are reported as tolerated.
   */
  'G4.1': (f) => {
    const sp = stepProblem(f, 'F4.6');
    if (sp) return verdict('G4.1', [sp], '');
    const v = ((f.steps['F4.6']!.files['dep-rules.json'] as { violations?: Violation[] })?.violations) ?? [];
    const tolerable = (x: Violation) => f.expect.intermediateEnterpriseTolerance && f.expect.enterprise && !f.expect.final && (x.rule === 'D2' || x.rule === 'D5') && f.expect.corporateGroups.some((g) => x.ga.startsWith(`${g}:`) || x.ga.startsWith(`${g}.`));
    const tolerated = v.filter(tolerable);
    const blocking = v.filter((x) => !tolerable(x));
    const byRule = blocking.reduce<Record<string, number>>((a, x) => { a[x.rule] = (a[x.rule] ?? 0) + 1; return a; }, {});
    return verdict('G4.1', blocking.length ? [`${blocking.length} D1–D6 violation(s): ${Object.entries(byRule).map(([k, n]) => `${k}=${n}`).join(', ')}; e.g. ${blocking.slice(0, 3).map((x) => `${x.rule} ${x.ga}:${x.version} (${x.detail})`).join('; ')}`] : [], 'D1–D6: zero violations', { byRule, total: v.length }, tolerated.map((x) => `${x.rule} ${x.ga}:${x.version}`));
  },
  'G4.2': (f) => {
    const c = f.expect.corporate;
    const p: string[] = [];
    if (c?.parentPin) for (const [pom, v] of Object.entries(f.pom.now.parents)) if (v !== undefined && f.pom.now.refs.some((r) => r.pom === pom && r.coordinate === c.parent) && v !== c.parentPin) p.push(`${pom}: parent ${v} != ${c.parentPin}`);
    const libs = (f.steps['F4.2']?.files['ent-lib-pins.json'] as { changes?: unknown[] } | undefined);
    if (stepProblem(f, 'F4.2')) p.push(stepProblem(f, 'F4.2')!);
    for (const [ga, pin] of Object.entries(c?.libraries ?? {})) for (const [pom, deps] of Object.entries(f.pom.now.deps)) for (const d of deps) if (d.startsWith(`${ga}|`) && d.split('|')[2] && d.split('|')[2] !== pin) p.push(`${pom}: ${ga} ${d.split('|')[2]} != ${pin}`);
    return verdict('G4.2', p, 'corporate versions equal the knowledge lock', { changes: libs?.changes?.length ?? 0 });
  },
  'G4.3': (f) => {
    const pin = f.jump!.toPin;
    if (f.expect.enterprise) {
      const v = ((f.steps['F4.6']?.files['dep-rules.json'] as { violations?: Violation[] })?.violations ?? []).filter((x) => x.rule === 'D1');
      return verdict('G4.3', stepProblem(f, 'F4.6') ? [stepProblem(f, 'F4.6')!] : v.map((x) => `resolved ${x.ga}:${x.version} != ${pin}`), `resolved Boot artifacts at ${pin}`);
    }
    const bad = f.pom.now.refs.filter((r) => r.version !== pin).map((r) => `${r.pom}: ${r.version} != ${pin}`);
    return verdict('G4.3', bad, `Boot POM pin ${pin}`);
  },
};

export const G5: Record<string, Ev> = {
  'G5.1': (f) => { const d = stepData<{ remaining?: number }>(f, 'F5.4'); return verdict('G5.1', !d ? [stepProblem(f, 'F5.4')!] : d.remaining ? [`${d.remaining} compile error(s) remain`] : [], 'main and test compilation succeed'); },
  'G5.2': (f) => {
    const sp = stepProblem(f, 'F5.5');
    if (sp) return verdict('G5.2', [sp], '');
    const items = (stepData<{ items?: { id: string; severity: string; status: string }[] }>(f, 'F5.5')?.items) ?? [];
    const pending = items.filter((i) => i.severity === 'Blocking' && i.status !== 'done');
    return verdict('G5.2', pending.map((i) => `${i.id} is ${i.status}`), `${items.length} checklist item(s); no blocking item pending`);
  },
  'G5.3': (f) => {
    const accepted = f.llmRecords.filter((r) => r.phaseKey === f.key && r.accepted);
    const p: string[] = [];
    for (const r of accepted) {
      if (!r.validation.ok) p.push(`model record ${r.id.slice(0, 8)} accepted without passing validation`);
      if (!r.approvalId || !approved(f, (a) => a.id === r.approvalId)) p.push(`model record ${r.id.slice(0, 8)} accepted without an approval`);
      if (!f.commits.some((c) => c.kind === 'model')) p.push(`model record ${r.id.slice(0, 8)} has no model commit`);
    }
    return verdict('G5.3', p, `${accepted.length} accepted model patch(es) fully recorded`);
  },
  'G5.4': (f) => {
    const p: string[] = [];
    const unknown = f.commits.filter((c) => !c.kind);
    if (unknown.length) p.push(`${unknown.length} commit(s) without Sbu-Kind trailer: ${unknown.map((c) => c.sha.slice(0, 8)).join(', ')}`);
    const manualFiles = stepData<{ files?: string[] }>(f, 'F5.4')?.files ?? [];
    if (manualFiles.length && !f.commits.some((c) => c.kind === 'manual')) p.push('manual fixes were approved but no manual commit exists');
    return verdict('G5.4', p, `commits by kind: ${['automation', 'model', 'manual'].map((k) => `${k}=${f.commits.filter((c) => c.kind === k).length}`).join(', ')}`);
  },
};
