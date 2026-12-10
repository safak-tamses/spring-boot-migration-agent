import type { DeveloperAction, GateStatus } from '../engine/types.js';
import type { CostSummary } from '../llm/records.js';

export type ReportResult = 'not-started' | 'in-progress' | 'blocked' | 'failed' | 'complete';
export interface ReportStep { id: string; title: string; status: string; summary?: string; reason?: string }
export interface ReportGate { id: string; status: GateStatus | 'Pending'; rationale?: string; tolerated?: string[] }
export interface ReportPhase { key: string; title: string; status: string; applicable: boolean; reason?: string; attempts: number; steps: ReportStep[]; gates: ReportGate[] }
export interface UpgradeReport {
  schemaVersion: 1;
  generatedAt: string;
  project: { root: string; baseBranch?: string; workBranch?: string; changeRequest?: string };
  source?: { version?: string; minor?: string; kind?: string };
  target?: { minor: string; pin?: string };
  planHash?: string;
  result: ReportResult;
  jumps: { id: string; key: string; toPin: string; java: string; cloud?: string }[];
  phases: ReportPhase[];
  developerActions: DeveloperAction[];
  approvals: { pending: number; approved: number; rejected: number; items: { id: string; kind: string; title: string; status: string; decidedBy?: string }[] };
  validation: { baselineTests?: Record<string, number>; latestTests?: Record<string, number>; failedGates: string[] };
  models: CostSummary & { pricingConfigured: boolean };
  risks: string[];
  narrative?: string;
}

export function validateReport(r: UpgradeReport): string[] {
  const issues: string[] = [];
  if (r.schemaVersion !== 1) issues.push('schemaVersion must be 1');
  if (!r.generatedAt || Number.isNaN(Date.parse(r.generatedAt))) issues.push('generatedAt must be an ISO date');
  if (!['not-started', 'in-progress', 'blocked', 'failed', 'complete'].includes(r.result)) issues.push('result invalid');
  if (!Array.isArray(r.phases)) issues.push('phases must be an array');
  for (const p of r.phases ?? []) {
    if (!/^J\d+\/F\d$/.test(p.key)) issues.push(`phase key ${p.key} invalid`);
    for (const s of p.steps) if (!/^F\d\.\d+$/.test(s.id)) issues.push(`step id ${s.id} invalid`);
    for (const g of p.gates) if (!/^G\d\.\d+$/.test(g.id) || !['Pass', 'Fail', 'NotApplicable', 'Pending'].includes(g.status)) issues.push(`gate ${g.id} invalid`);
  }
  for (const a of r.developerActions ?? []) if (!a.id || !a.title || !a.instruction || !a.verification || !a.owner || !a.reason) issues.push(`developer action ${a.id ?? '?'} lacks reason/owner/instruction/verification (R13)`);
  if (typeof r.models?.calls !== 'number') issues.push('models usage missing');
  if (r.result === 'complete' && r.developerActions.some((a) => a.blocking)) issues.push('a complete report cannot contain blocking developer actions');
  return issues;
}
