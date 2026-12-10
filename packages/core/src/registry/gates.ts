import type { GateCriterionDef } from './types.js';

const always = (id: string): GateCriterionDef => ({ id, applicable: () => true });

export const GATE_DEFS: GateCriterionDef[] = [
  always('G0.1'), always('G0.2'), always('G0.3'), always('G0.4'), always('G0.5'),
  { id: 'G1.1', applicable: (ctx, j) => (ctx.facts.enterpriseParent && !ctx.knowledge.get<{ parent?: { pins?: Record<string, string> } }>('ENT_LIB_PINS', { to: j?.from })?.parent?.pins?.[j?.from ?? '']) ? 'enterprise parent without an approved source pin' : true },
  always('G1.2'), always('G1.3'), always('G1.4'),
  always('G2.1'), always('G2.2'), always('G2.3'),
  always('G3.1'),
  { id: 'G3.2', applicable: (ctx) => ctx.facts.enterpriseParent ? 'enterprise parent: Boot pin is checked by G4.3' : true },
  always('G3.3'), always('G3.4'),
  always('G4.1'),
  { id: 'G4.2', applicable: (ctx, j) => {
    const pins = ctx.knowledge.get<{ parent?: { pins?: Record<string, string> }; libraries?: Record<string, Record<string, string>> }>('ENT_LIB_PINS', { from: j?.from, to: j?.to });
    const to = j?.to ?? '';
    const any = !!pins?.parent?.pins?.[to] || Object.entries(pins?.libraries ?? {}).some(([gaKey, v]) => !!v[to] && ctx.facts.dependencies.includes(gaKey));
    return any ? true : 'no corporate parent/library pin applies';
  } },
  always('G4.3'),
  always('G5.1'), always('G5.2'), always('G5.3'), always('G5.4'),
  always('G6.1'), always('G6.2'),
  { id: 'G6.3', applicable: (ctx) => ctx.facts.localStart ? true : 'IN-11: no local startup (manual startup evidence is checked by F6.6)' },
  always('G6.4'), always('G6.5'), always('G6.6'),
  always('G7.1'), always('G7.2'), always('G7.3'),
  always('G8.1'), always('G8.2'), always('G8.3'), always('G8.4'), always('G8.5'),
];
