import type { ApprovalStore } from '../approvals.js';
import { PATHS } from '../engine/paths.js';
import type { EvidenceStore } from '../engine/evidence.js';
import type { DeveloperAction, EngineState, GateAttempt } from '../engine/types.js';
import { LlmRecordStore, summarizeCost } from '../llm/records.js';
import type { ResolvedInputs, UpgradePlan } from '../planner/types.js';
import type { LoadedPolicy } from '../policy/types.js';
import type { Runbook } from '../runbook/parse.js';
import type { NodeFileSystem } from '../util/fs.js';
import { shortId } from '../util/hash.js';
import type { ReportPhase, UpgradeReport } from './schema.js';

export interface ReportSources { fs: NodeFileSystem; evidence: EvidenceStore; approvals: ApprovalStore; policy: LoadedPolicy; runbook: Runbook; now?: () => Date }

export async function buildReport(src: ReportSources): Promise<UpgradeReport> {
  const { fs, evidence, approvals } = src;
  await approvals.reload();
  const state = await fs.readJson<EngineState>(PATHS.state);
  const plan = await fs.readJson<UpgradePlan>(PATHS.planLock);
  const inputs = await fs.readJson<ResolvedInputs>(PATHS.inputs);
  const phases: ReportPhase[] = [];
  const actions: DeveloperAction[] = [];
  const keys = plan ? plan.phases.map((p) => p.key) : Object.keys(state?.phases ?? {}).length ? Object.keys(state!.phases) : [];
  for (const key of keys) {
    const pp = plan?.phases.find((p) => p.key === key);
    const ps = state?.phases[key];
    const phaseId = (pp?.phase ?? key.split('/')[1]) as string;
    const rbPhase = src.runbook.phases.find((p) => p.id === phaseId);
    const steps = (pp?.steps ?? src.runbook.steps.filter((s) => s.phase === phaseId).map((s) => ({ id: s.id, title: s.title, applicable: true, reason: undefined as string | undefined }))).map((s) => {
      const st = ps?.steps[s.id];
      return { id: s.id, title: s.title, status: !s.applicable ? 'NotApplicable' : st?.status ?? 'Pending', summary: st?.summary, reason: s.applicable ? st?.reason : s.reason };
    });
    for (const s of steps) {
      if (!['Blocked', 'Passed', 'Failed'].includes(s.status)) continue;
      const r = await evidence.result(key, s.id);
      for (const a of r?.actions ?? []) if (s.status !== 'Passed' || !a.blocking) actions.push(a);
    }
    const last: GateAttempt | undefined = ps?.gateAttempts[ps.gateAttempts.length - 1];
    const gates = (pp?.gates ?? src.runbook.gates.filter((g) => g.phase === phaseId).map((g) => ({ id: g.id, applicable: true, reason: undefined as string | undefined }))).map((g) => {
      if (!g.applicable) return { id: g.id, status: 'NotApplicable' as const, rationale: g.reason };
      const r = last?.results.find((x) => x.id === g.id);
      return r ? { id: g.id, status: r.status, rationale: r.rationale, tolerated: r.tolerated } : { id: g.id, status: 'Pending' as const };
    });
    if (ps?.status === 'Fixing' || ps?.status === 'Failed') {
      const failedGates = gates.filter((g) => g.status === 'Fail');
      for (const g of failedGates) actions.push({ id: shortId(key, g.id, String(ps.gateAttempts.length)), phaseKey: key, title: `Gate ${g.id} failed`, reason: g.rationale ?? 'gate failure', owner: 'developer', instruction: ps.status === 'Fixing' ? 'Fix the cause in the working tree and run sbu run (second failure rolls back the phase)' : `Phase STOPPED and rolled back${ps.failedBranch ? ` (changes kept on ${ps.failedBranch})` : ''}; investigate then sbu restart ${key} --reason "<why>"`, verification: `gate ${g.id} passes`, blocking: true });
    }
    phases.push({ key, title: pp?.title ?? rbPhase?.title ?? key, status: !pp || pp.applicable ? ps?.status ?? 'Pending' : 'NotApplicable', applicable: pp?.applicable ?? true, reason: pp?.reason, attempts: ps?.gateAttempts.length ?? 0, steps, gates });
  }
  const unique = new Map<string, DeveloperAction>();
  for (const a of actions) unique.set(a.id, a);
  const all = approvals.list();
  const records = await new LlmRecordStore(fs).all();
  const pricing = src.policy.policy.llm?.pricing ?? {};
  const baseline = await evidence.artifact<{ totals: Record<string, number> }>('J0/F0', 'F0.5', 'tests-baseline.json');
  let latest: Record<string, number> | undefined;
  for (const j of [...(plan?.jumps ?? [])].reverse()) {
    const t = await evidence.artifact<{ tests?: { totals: Record<string, number> } }>(`${j.id}/F6`, 'F6.1', 'tests-F6.json');
    if (t?.tests) { latest = t.tests.totals; break; }
  }
  const failedGates = phases.flatMap((p) => p.gates.filter((g) => g.status === 'Fail').map((g) => `${p.key} ${g.id}`));
  const openBlocking = [...unique.values()].filter((a) => a.blocking);
  const anyFailed = phases.some((p) => p.status === 'Failed');
  const complete = !!plan && phases.length > 0 && phases.every((p) => p.status === 'Passed' || p.status === 'NotApplicable');
  const started = phases.some((p) => p.status !== 'Pending');
  const result = anyFailed ? 'failed' : complete ? 'complete' : openBlocking.length || phases.some((p) => p.status === 'Blocked' || p.status === 'Fixing') ? 'blocked' : started ? 'in-progress' : 'not-started';
  const risks: string[] = [];
  for (const j of plan?.jumps ?? []) {
    const sum = await evidence.artifact<{ risks?: string[] }>(`${j.id}/F3`, 'F3.2', 'rewrite-summary.json');
    risks.push(...(sum?.risks ?? []).map((r) => `${j.id}: ${r}`));
    const deps = await evidence.artifact<{ flakyTests?: string[] }>(`${j.id}/F6`, 'F6.10', 'deps-diff.json');
    risks.push(...(deps?.flakyTests ?? []).map((t) => `${j.id}: flaky test ${t}`));
    for (const g of phases.filter((p) => p.key.startsWith(`${j.id}/`)).flatMap((p) => p.gates)) for (const t of g.tolerated ?? []) risks.push(`${j.id} ${g.id} tolerated: ${t}`);
  }
  const narrative = await fs.readJson<{ text?: string }>(`${evidence.dir('J0/F8', 'F8.2')}/narrative.json`);
  return {
    schemaVersion: 1, generatedAt: (src.now ?? (() => new Date()))().toISOString(),
    project: { root: '.', baseBranch: state?.baseBranch ?? inputs?.repo.baseBranch, workBranch: state?.workBranch ?? inputs?.repo.workBranch, changeRequest: inputs?.changeRequest },
    source: inputs ? { version: inputs.boot.version, minor: inputs.boot.minor, kind: inputs.boot.source } : undefined,
    target: plan ? { minor: plan.target.minor, pin: plan.target.pin } : inputs?.target.minor ? { minor: inputs.target.minor, pin: inputs.target.pin } : undefined,
    planHash: plan?.planHash, result,
    jumps: (plan?.jumps ?? []).map((j) => ({ id: j.id, key: j.key, toPin: j.toPin, java: `${j.java.before}->${j.java.after}`, cloud: j.cloud?.version })),
    phases, developerActions: [...unique.values()].sort((a, b) => Number(b.blocking) - Number(a.blocking) || a.phaseKey.localeCompare(b.phaseKey)),
    approvals: { pending: all.filter((a) => a.status === 'pending').length, approved: all.filter((a) => a.status === 'approved').length, rejected: all.filter((a) => a.status === 'rejected').length, items: all.map((a) => ({ id: a.id, kind: a.kind, title: a.title, status: a.status, decidedBy: a.decidedBy })) },
    validation: { baselineTests: baseline?.totals, latestTests: latest, failedGates },
    models: { ...summarizeCost(records, pricing), pricingConfigured: Object.keys(pricing).length > 0 },
    risks, narrative: narrative?.text,
  };
}
