import type { StepContext } from './context.js';

/** Inventory rule ids referenced by the applicable checklist items of this jump. */
export function planChecklistRules(ctx: StepContext): string[] {
  const phase = ctx.plan?.phases.find((p) => p.jump === ctx.jumpId && p.phase === 'F5');
  return [...new Set((phase?.checklist ?? []).filter((c) => c.applicable).flatMap((c) => c.rules))].sort();
}
