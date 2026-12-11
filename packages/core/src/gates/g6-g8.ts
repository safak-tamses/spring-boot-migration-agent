import type { GateResult } from '../engine/types.js';
import { stepData, type GateFacts } from './facts.js';
import { stepProblem, verdict, verifyVerdict } from './util.js';

type Ev = (f: GateFacts) => GateResult;

export const G6: Record<string, Ev> = {
  /** Contract v2: strict verify; flaky (passed on rerun) tests are allowed but surfaced as tolerated risks. */
  'G6.1': (f) => {
    const r = verifyVerdict(f, 'G6.1', 'F6.1', 'jump verify');
    const flaky = stepData<{ flaky?: string[] }>(f, 'F6.1')?.flaky ?? [];
    return flaky.length ? { ...r, tolerated: flaky.map((t) => `flaky: ${t}`) } : r;
  },
  'G6.2': (f) => {
    const sp = stepProblem(f, 'F6.5');
    if (sp) return verdict('G6.2', [sp], '');
    const d = stepData<{ baseline: number; current: number; missing: string[]; newlySkipped: string[]; approvalId?: string }>(f, 'F6.5')!;
    const p: string[] = [];
    const unexplained = d.missing.length + d.newlySkipped.length > 0 && !d.approvalId;
    if (unexplained) p.push(`${d.missing.length} missing / ${d.newlySkipped.length} newly skipped test(s) without approved explanation`);
    if (d.current < d.baseline && !d.approvalId) p.push(`test count ${d.current} < baseline ${d.baseline}`);
    return verdict('G6.2', p, `tests ${d.baseline} -> ${d.current}`, d);
  },
  'G6.3': (f) => {
    const p: string[] = [];
    const s = stepData<{ healthy?: boolean }>(f, 'F6.6');
    if (!s) p.push(stepProblem(f, 'F6.6')!); else if (!s.healthy) p.push('application health is not UP');
    const lp = stepProblem(f, 'F6.7', true);
    if (lp) p.push(lp);
    return verdict('G6.3', p, 'health UP; new log signatures approved');
  },
  'G6.4': (f) => {
    const d = stepData<{ reportEmpty?: boolean }>(f, 'F6.8');
    const p = !d ? [stepProblem(f, 'F6.8')!] : d.reportEmpty ? [] : ['migrator report not empty'];
    for (const [pom, deps] of Object.entries(f.pom.now.deps)) if (deps.some((x) => x.startsWith('org.springframework.boot:spring-boot-properties-migrator|'))) p.push(`${pom} still declares the migrator`);
    return verdict('G6.4', p, 'migrator report empty and dependency removed');
  },
  'G6.5': (f) => {
    const p: string[] = [];
    const s = stepData<{ success?: boolean; tests?: { failures: number; errors: number }; executed?: number; reason?: string }>(f, 'F6.9');
    if (!s) p.push(stepProblem(f, 'F6.9')!);
    else {
      if (!s.success || (s.tests?.failures ?? 0) + (s.tests?.errors ?? 0) > 0) p.push(`smoke suite failed${(s.tests?.failures ?? 0) + (s.tests?.errors ?? 0) > 0 ? ` (${(s.tests?.failures ?? 0) + (s.tests?.errors ?? 0)} failing test(s))` : s.reason ? ` (Maven: ${s.reason})` : ''}`);
      if (!s.executed) p.push('smoke suite selected no tests');
    }
    const perfStep = f.steps['F6.11'];
    if (perfStep && perfStep.status !== 'NotApplicable') {
      const perf = stepData<{ withinThresholds?: boolean; breaches?: string[] }>(f, 'F6.11');
      if (!perf) p.push(stepProblem(f, 'F6.11')!); else if (!perf.withinThresholds) p.push(`PERF: ${perf.breaches?.join('; ')}`);
    }
    return verdict('G6.5', p, 'smoke suite passed; PERF within thresholds or not bound');
  },
  'G6.6': (f) => {
    const d = stepData<{ flakyTests?: string[] }>(f, 'F6.10');
    return verdict('G6.6', d ? [] : [stepProblem(f, 'F6.10')!], 'dependency diff recorded', undefined, (d?.flakyTests ?? []).map((t) => `flaky test risk: ${t}`));
  },
};

export const G7: Record<string, Ev> = {
  'G7.1': (f) => { const d = stepData<{ smokeEvidence?: string; lastAllowed?: string }>(f, 'F7.5'); return verdict('G7.1', !d ? [stepProblem(f, 'F7.5')!] : d.smokeEvidence ? [] : ['no smoke evidence'], `smoke approved in ${d?.lastAllowed}: ${d?.smokeEvidence}`); },
  'G7.2': (f) => { const d = stepData<{ rollbackEvidence?: string }>(f, 'F7.5'); return verdict('G7.2', !d ? [stepProblem(f, 'F7.5')!] : d.rollbackEvidence ? [] : ['no rollback evidence'], `rollback evidence: ${d?.rollbackEvidence}`); },
  'G7.3': (f) => { const d = stepData<{ resolved?: boolean }>(f, 'F7.2'); return verdict('G7.3', !d ? [stepProblem(f, 'F7.2')!] : d.resolved ? [] : ['infrastructure risks unresolved'], 'infrastructure risks done or justified'); },
};

export const G8: Record<string, Ev> = {
  'G8.1': (f) => { const d = stepData<{ valid?: boolean }>(f, 'F8.1'); return verdict('G8.1', d?.valid ? [] : [stepProblem(f, 'F8.1') ?? 'report invalid'], 'report schema valid'); },
  'G8.2': (f) => verdict('G8.2', [stepProblem(f, 'F8.3')].filter(Boolean) as string[], 'open manual items have follow-ups'),
  'G8.3': (f) => verdict('G8.3', [stepProblem(f, 'F8.4')].filter(Boolean) as string[], 'DOCS tasks complete'),
  'G8.4': (f) => { const d = stepData<{ approvalId?: string; verify?: { success: boolean } }>(f, 'F8.5'); return verdict('G8.4', !d ? [stepProblem(f, 'F8.5')!] : [...(d.approvalId ? [] : ['no review approval']), ...(d.verify?.success ? [] : ['final verify not green'])], 'review approved; final verify green'); },
  'G8.5': (f) => {
    const d = stepData<{ checks?: Record<string, boolean> }>(f, 'F8.6');
    const p = !d ? [stepProblem(f, 'F8.6')!] : Object.entries(d.checks ?? {}).filter(([, v]) => !v).map(([k]) => `completion check ${k} failed`);
    if (!f.tree.clean) p.push('working tree dirty');
    return verdict('G8.5', p, 'completion checks passed');
  },
};
