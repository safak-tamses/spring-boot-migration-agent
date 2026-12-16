import { neededJavaReleases } from '../../planner/needed.js';
import { ok, type StepDef } from '../types.js';
import { currentJava, lifecycle, startupArgs } from './shared.js';

export const F0_STEPS: StepDef[] = [
  { id: 'F0.1', tool: 'env', plan: (ctx) => ok({ jdks: ctx.policy.policy.java.home ? ['home'] : Object.keys(ctx.policy.policy.java.jdkHomes ?? {}).sort(), javaReleases: neededJavaReleases(ctx) }) },
  { id: 'F0.2', tool: 'inputs', plan: () => ok() },
  { id: 'F0.3', tool: 'mvn:dep-tree', plan: (ctx) => ok({ jdk: currentJava(ctx), output: 'deps-before.json' }) },
  { id: 'F0.4', tool: 'scan:inventory', plan: () => ok() },
  { id: 'F0.5', tool: 'mvn:lifecycle', plan: (ctx) => ok(lifecycle(['clean', 'verify'], currentJava(ctx), { baseline: true })) },
  { id: 'F0.6', tool: 'app', plan: (ctx) => ctx.inputs && !ctx.inputs.localStart.possible ? { applicable: false, reason: 'IN-11: local startup declared not possible' } : ok({ ...startupArgs(ctx, currentJava(ctx)), output: 'startup-baseline.json' }) },
  { id: 'F0.7', tool: 'conf:PRECHECKS', plan: () => ok({ slot: 'PRECHECKS' }) },
  { id: 'F0.8', tool: 'plan', plan: () => ok() },
];
