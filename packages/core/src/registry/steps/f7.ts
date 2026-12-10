import { ok, skip, type StepDef } from '../types.js';
import { jumpOf } from './shared.js';

export const F7_STEPS: StepDef[] = [
  { id: 'F7.1', tool: 'infra-findings', plan: (_c, j) => ok({ jump: jumpOf(j).key }) },
  { id: 'F7.2', tool: 'scan:infra-risks', plan: (_c, j) => ok({ jump: jumpOf(j).key }) },
  { id: 'F7.3', tool: 'conf:CONFIG_SERVER', plan: (ctx) => ctx.facts.configServer || ctx.facts.configClient ? ok({ slot: 'CONFIG_SERVER' }) : skip('Config Server is not used') },
  { id: 'F7.4', tool: 'observability', plan: (_c, j) => ok({ jump: jumpOf(j).key }) },
  { id: 'F7.5', tool: 'conf:ENV_ORDER', plan: (ctx, j) => ok({ slot: 'ENV_ORDER', final: jumpOf(j).final, ceiling: jumpOf(j).final ? undefined : jumpOf(j).deploymentCeiling ?? ctx.policy.policy.deployment?.ceiling }) },
];
