/** Gate contract version: 2 = strict verify/patch/dependency gates (docs/gate-contract.md). */
export const GATE_CONTRACT_VERSION = 2;

import type { GateResult } from '../engine/types.js';
import type { GateFacts } from './facts.js';

export function verdict(id: string, problems: string[], okText: string, measurements?: Record<string, unknown>, tolerated?: string[]): GateResult {
  return problems.length ? { id, status: 'Fail', rationale: problems.join('; '), measurements, tolerated } : { id, status: 'Pass', rationale: okText, measurements, tolerated: tolerated?.length ? tolerated : undefined };
}

/** Problem text when a step is missing or not Passed (NotApplicable accepted only when allowed). */
export function stepProblem(f: GateFacts, id: string, allowNA = false): string | undefined {
  const s = f.steps[id];
  if (!s) return `${id} has no result`;
  if (s.status === 'Passed') return undefined;
  if (allowNA && s.status === 'NotApplicable') return undefined;
  return `${id} is ${s.status}`;
}

interface Totals { total: number; failures: number; errors: number; skipped: number }
interface VerifyData { success?: boolean; exitCode?: number | null; timedOut?: boolean; tests?: Totals }

/** Baseline gates (G0.2/G0.3): strict build and test measurement. */
export function buildProblem(d: VerifyData | undefined, label: string): string[] {
  if (!d) return [`${label}: no build measurement`];
  const p: string[] = [];
  if (d.timedOut) p.push(`${label}: Maven timed out`);
  if (!d.success || d.exitCode !== 0) p.push(`${label}: build failed (exit ${d.exitCode})`);
  return p;
}

export function testProblem(t: Totals | undefined, label: string): string[] {
  if (!t) return [`${label}: no test measurement`];
  return t.failures + t.errors > 0 ? [`${label}: ${t.failures} failure(s) + ${t.errors} error(s)`] : [];
}

/**
 * Verify gates (G1.2, G2.2, G6.1) — gate contract v2 (docs/gate-contract.md):
 * timeout, non-zero exit, any failure/error and a test count below baseline all FAIL.
 * This replaces the earlier timeout-only "tolerated" behaviour noted in the system analysis §9.
 */
export function verifyVerdict(f: GateFacts, gateId: string, stepId: string, label: string): GateResult {
  const missing = stepProblem(f, stepId);
  if (missing) return verdict(gateId, [missing], '');
  const d = f.steps[stepId]!.data as VerifyData;
  const problems = [...buildProblem(d, label), ...testProblem(d.tests, label)];
  const base = f.baseline.tests;
  if (!base) problems.push('baseline test measurement (F0.5) missing');
  else if ((d.tests?.total ?? 0) < base.total) problems.push(`${label}: ${d.tests?.total ?? 0} tests < baseline ${base.total}`);
  return verdict(gateId, problems, `${label}: BUILD SUCCESS, ${d.tests?.total} tests (baseline ${base?.total}), 0 failures/errors`, { exitCode: d.exitCode, tests: d.tests, baseline: base });
}

export function approved(f: GateFacts, pred: (a: GateFacts['approvals'][number]) => boolean): boolean {
  return f.approvals.some((a) => a.status === 'approved' && pred(a));
}
