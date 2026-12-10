import type { GateResult } from '../engine/types.js';
import { stepData, type GateFacts } from './facts.js';
import { approved, buildProblem, stepProblem, testProblem, verdict, verifyVerdict } from './util.js';

type Ev = (f: GateFacts) => GateResult;

export const G0: Record<string, Ev> = {
  'G0.1': (f) => {
    const p: string[] = [];
    const inputs = stepData<{ inputs?: { conflicts: string[]; missing: string[] } }>(f, 'F0.2')?.inputs;
    if (!inputs) p.push(stepProblem(f, 'F0.2') ?? 'F0.2 inputs missing');
    else p.push(...inputs.conflicts.map((c) => `conflict: ${c}`), ...inputs.missing.map((m) => `missing: ${m}`));
    for (const s of f.expect.slotsRequiredAtF0) if (!f.slotsBound.includes(s)) p.push(`F0 slot ${s} not bound`);
    const pc = stepProblem(f, 'F0.7');
    if (pc) p.push(pc);
    return verdict('G0.1', p, 'inputs complete and approved; F0 slots bound; prechecks approved');
  },
  'G0.2': (f) => { const d = stepData<{ build?: { success: boolean; exitCode: number | null; timedOut?: boolean } }>(f, 'F0.5'); return verdict('G0.2', d ? buildProblem({ ...d.build, timedOut: d.build?.timedOut }, 'baseline') : [stepProblem(f, 'F0.5')!], 'baseline clean verify exit 0'); },
  'G0.3': (f) => { const d = stepData<{ tests?: { total: number; failures: number; errors: number; skipped: number } }>(f, 'F0.5'); return verdict('G0.3', d ? testProblem(d.tests, 'baseline') : [stepProblem(f, 'F0.5')!], `baseline tests green (${d?.tests?.total ?? 0})`, { tests: d?.tests }); },
  'G0.4': (f) => verdict('G0.4', [...(f.tree.clean ? [] : [`working tree dirty: ${f.tree.dirty.slice(0, 5).join(', ')}`]), ...(f.envJson ? [] : ['env.json missing'])], 'clean tree and env.json present'),
  'G0.5': (f) => {
    const p: string[] = [];
    if (!f.planLock.exists) p.push('upgrade-plan.lock.json missing');
    else if (!f.planLock.hashValid) p.push('plan lock hash invalid');
    else if (!approved(f, (a) => a.kind === 'plan' && a.fingerprint === f.planLock.hash)) p.push('no recorded human plan approval for this plan hash');
    return verdict('G0.5', p, 'plan locked and approved');
  },
};

export const G1: Record<string, Ev> = {
  'G1.1': (f) => {
    const j = f.jump!;
    const p: string[] = [];
    const sp = stepProblem(f, 'F1.1', true);
    if (sp) p.push(sp);
    if (f.expect.enterprise) {
      const want = f.expect.corporate?.sourceParentPin;
      for (const r of f.pom.now.refs.filter((x) => x.kind === 'enterprise-parent')) if (r.parentVersion !== want) p.push(`${r.pom}: enterprise parent ${r.parentVersion} != pin ${want}`);
    } else {
      if (!j.sourcePin) p.push(`no policy pin for ${j.from}`);
      for (const r of f.pom.now.refs) if (r.version !== j.sourcePin) p.push(`${r.pom}: Boot ${r.version} != source pin ${j.sourcePin}`);
    }
    return verdict('G1.1', p, f.expect.enterprise ? `enterprise parent at exact pin ${f.expect.corporate?.sourceParentPin}` : `source at exact pin ${j.sourcePin}`);
  },
  'G1.2': (f) => verifyVerdict(f, 'G1.2', 'F1.6', 'source-Java verify'),
  'G1.3': (f) => {
    const p: string[] = [];
    for (const [s, file] of [['F1.2', 'deprecations.json'], ['F1.4', 'properties-report.json']] as const) {
      const sp = stepProblem(f, s);
      if (sp) p.push(sp); else if (!(file in f.steps[s]!.files)) p.push(`${file} missing`);
    }
    return verdict('G1.3', p, 'deprecation and property reports present');
  },
  'G1.4': (f) => {
    const gs = (l: string[]) => new Set(l.map((d) => d.split('|').slice(0, 2).join('|')));
    const added: string[] = [];
    for (const [pom, deps] of Object.entries(f.pom.now.deps)) { const before = gs(f.pom.start?.deps[pom] ?? []); for (const d of gs(deps)) if (!before.has(d)) added.push(`${pom}: ${d}`); }
    const bad = added.filter((a) => !/org\.springframework\.boot:spring-boot-properties-migrator\|runtime$/.test(a));
    return verdict('G1.4', bad.map((b) => `unexpected new dependency ${b}`), `only the runtime migrator was added (${added.length})`, { added });
  },
};

const fmtRefs = (refs: GateFacts['pom']['now']['refs']) => refs.map((r) => `${r.pom}:${r.kind}:${r.version ?? r.parentVersion}`).sort().join(',');

export const G2: Record<string, Ev> = {
  'G2.1': (f) => verdict('G2.1', f.pom.start && fmtRefs(f.pom.start.refs) !== fmtRefs(f.pom.now.refs) ? [`Boot references changed during F2: ${fmtRefs(f.pom.start.refs)} -> ${fmtRefs(f.pom.now.refs)}`] : [], 'Boot references unchanged'),
  'G2.2': (f) => verifyVerdict(f, 'G2.2', 'F2.7', 'target-JDK verify'),
  'G2.3': (f) => {
    const before = new Set(f.pom.start?.flags ?? []);
    const added = f.pom.now.flags.filter((x) => !before.has(x));
    const p: string[] = [];
    for (const fl of added) {
      if (!f.expect.allowedFlags.includes(fl)) p.push(`${fl} is not in dependencies.allowedJvmFlags`);
      else if (!approved(f, (a) => a.kind === 'flags' && a.ref.endsWith(`/flags/${fl}`))) p.push(`${fl} has no approved rationale`);
    }
    return verdict('G2.3', p, added.length ? `${added.length} allowlisted, approved flag(s)` : 'no new add-opens/add-exports flags', { added });
  },
};
