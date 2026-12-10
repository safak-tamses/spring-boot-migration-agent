import { SbuError } from '../errors.js';
import { sha256 } from '../util/hash.js';

export type PhaseId = 'F0' | 'F1' | 'F2' | 'F3' | 'F4' | 'F5' | 'F6' | 'F7' | 'F8';
export const PHASES: PhaseId[] = ['F0', 'F1', 'F2', 'F3', 'F4', 'F5', 'F6', 'F7', 'F8'];
export const ONCE_PHASES: PhaseId[] = ['F0', 'F8'];

export interface RunbookStep { id: string; phase: PhaseId; tool: string; mutating: boolean; evidence: string[]; title: string }
export interface RunbookGate { id: string; phase: PhaseId; text: string }
export interface RunbookChecklistItem { id: string; jump: string; severity: 'Blocking' | 'Advisory'; topic: string }
export interface RunbookPhase { id: PhaseId; title: string; once: boolean }
export interface Runbook {
  version: string;
  hash: string;
  source: string;
  phases: RunbookPhase[];
  steps: RunbookStep[];
  gates: RunbookGate[];
  checklist: RunbookChecklistItem[];
  rules: { id: string; text: string }[];
  dependencyRules: { id: string; text: string }[];
  inputs: { id: string; text: string }[];
  slots: { id: string; usedBy: string; requirement: string; content: string }[];
}

function cells(line: string): string[] {
  return line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());
}

export function parseRunbook(text: string, source = 'runbook'): Runbook {
  const rb: Runbook = { version: '', hash: sha256(text.replace(/\r\n/g, '\n')), source, phases: [], steps: [], gates: [], checklist: [], rules: [], dependencyRules: [], inputs: [], slots: [] };
  const v = /<!--\s*runbook-version:\s*([\w.]+)\s*-->/.exec(text);
  rb.version = v?.[1] ?? '';
  let section = '';
  let phase: PhaseId | undefined;
  let sub = '';
  for (const line of text.split(/\r?\n/)) {
    const h2 = /^##\s+(.*)$/.exec(line);
    if (h2) {
      const title = h2[1]!.trim();
      const ph = /^Phase\s+(F\d)\s+[—-]\s+(.*)$/.exec(title);
      if (ph) {
        phase = ph[1] as PhaseId;
        section = 'phase';
        rb.phases.push({ id: phase, title: ph[2]!.replace(/\s*\(.*\)\s*$/, ''), once: /\(once\)/.test(ph[2]!) });
      } else { section = title.toLowerCase(); phase = undefined; }
      sub = '';
      continue;
    }
    const h3 = /^###\s+(.*)$/.exec(line);
    if (h3) { sub = h3[1]!.trim().toLowerCase(); continue; }
    if (!line.trim().startsWith('|') || /^\|\s*-/.test(line.trim())) continue;
    const c = cells(line);
    const id = c[0] ?? '';
    if (section === 'rules' && /^R\d+$/.test(id)) rb.rules.push({ id, text: c[1] ?? '' });
    else if (section === 'dependency rules' && /^D\d$/.test(id)) rb.dependencyRules.push({ id, text: c[1] ?? '' });
    else if (section === 'inputs' && /^IN-\d\d$/.test(id)) rb.inputs.push({ id, text: c[1] ?? '' });
    else if (section === 'knowledge slots' && /^[A-Z_]+$/.test(id) && id !== 'Slot') rb.slots.push({ id, usedBy: c[1] ?? '', requirement: c[2] ?? '', content: c[3] ?? '' });
    else if (section === 'checklist' && /^M\d\d-\d\d$/.test(id)) {
      const sev = c[2] === 'Blocking' ? 'Blocking' : 'Advisory';
      rb.checklist.push({ id, jump: c[1] ?? '', severity: sev, topic: c[3] ?? '' });
    } else if (section === 'phase' && phase && sub === 'steps' && /^F\d\.\d+$/.test(id)) {
      if (!id.startsWith(phase + '.')) throw new SbuError('RUNBOOK_INVALID', `step ${id} listed under ${phase}`);
      rb.steps.push({ id, phase, tool: c[1] ?? '', mutating: c[2] === 'yes', evidence: (c[3] ?? '').split(',').map((s) => s.trim()).filter(Boolean), title: c[4] ?? '' });
    } else if (section === 'phase' && phase && sub === 'gates' && /^G\d\.\d+$/.test(id)) {
      if (id[1] !== phase[1]) throw new SbuError('RUNBOOK_INVALID', `gate ${id} listed under ${phase}`);
      rb.gates.push({ id, phase, text: c[1] ?? '' });
    }
  }
  const dup = (ids: string[]) => ids.filter((x, i) => ids.indexOf(x) !== i);
  const d = [...dup(rb.steps.map((s) => s.id)), ...dup(rb.gates.map((g) => g.id)), ...dup(rb.checklist.map((x) => x.id))];
  if (d.length) throw new SbuError('RUNBOOK_INVALID', `duplicate runbook ids: ${d.join(', ')}`);
  if (!rb.version || rb.phases.length !== 9) throw new SbuError('RUNBOOK_INVALID', `${source}: expected version marker and 9 phases, found ${rb.phases.length}`);
  return rb;
}
