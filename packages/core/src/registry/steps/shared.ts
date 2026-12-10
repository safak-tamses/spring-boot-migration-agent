import { SbuError } from '../../errors.js';
import type { JumpFacts, PlanContext } from '../../planner/types.js';

export function jumpOf(j: JumpFacts | undefined): JumpFacts {
  if (!j) throw new SbuError('INTERNAL', 'step requires jump context');
  return j;
}

export function lifecycle(goals: string[], jdk: number | undefined, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { goals, jdk, ...extra };
}

export function startupArgs(ctx: PlanContext, jdk: number | undefined): Record<string, unknown> {
  const ls = ctx.inputs?.localStart;
  const st = ctx.policy.policy.build?.startup;
  return { jdk, profile: ls?.profile, module: ls?.module, healthUrl: ls?.healthUrl ?? st?.healthUrl ?? 'http://localhost:8080/actuator/health', timeoutSeconds: st?.timeoutSeconds ?? 120, jvmArgs: st?.jvmArgs ?? [] };
}

export function rewriteArtifacts(j: JumpFacts): string[] { return j.recipeArtifacts; }

export function currentJava(ctx: PlanContext): number | undefined { return ctx.inputs?.java.current; }
