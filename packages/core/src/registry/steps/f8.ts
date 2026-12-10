import { ok, type StepDef } from '../types.js';

export const F8_STEPS: StepDef[] = [
  { id: 'F8.1', tool: 'report', plan: () => ok() },
  { id: 'F8.2', tool: 'llm:report.narrative', plan: (ctx) => ok({ template: ctx.facts.llmMode === 'off' || !ctx.facts.llmAvailable }) },
  { id: 'F8.3', tool: 'followups', plan: () => ok() },
  { id: 'F8.4', tool: 'conf:DOCS', plan: () => ok({ slot: 'DOCS' }) },
  { id: 'F8.5', tool: 'review', plan: (ctx) => ok({ jdk: ctx.inputs?.java.target }) },
  { id: 'F8.6', tool: 'complete', plan: () => ok() },
];
