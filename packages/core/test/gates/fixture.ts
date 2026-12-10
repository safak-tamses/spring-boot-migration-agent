import type { GateFacts } from '../../src/gates/facts.js';
import type { JumpFacts } from '../../src/planner/types.js';

export const JUMP: JumpFacts = {
  id: 'J1', index: 1, key: '3.4->3.5', final: false, from: '3.4', to: '3.5', fromVersion: '3.4.1', sourcePin: '3.4.13', toPin: '3.5.16',
  recipe: 'r', recipeArtifacts: ['g:a:1'], java: { before: 17, after: 17, rewriteJdk: 17 }, banned: [], swaps: [],
};

export function facts(over: Partial<GateFacts> = {}): GateFacts {
  return {
    key: 'J1/F1', phase: 'F1', jumpId: 'J1', jump: JUMP,
    planPhase: { key: 'J1/F1', jump: 'J1', phase: 'F1', title: 't', applicable: true, steps: [], gates: [], checklist: [] },
    steps: {},
    expect: { allowedFlags: [], localStart: true, enterprise: false, final: false, intermediateEnterpriseTolerance: false, corporateGroups: ['com.corp'], slotsRequiredAtF0: ['PRECHECKS'] },
    baseline: { build: { success: true, exitCode: 0 }, tests: { total: 10, failures: 0, errors: 0, skipped: 0 } },
    tree: { clean: true, dirty: [] }, commits: [],
    pom: { now: { refs: [{ pom: 'pom.xml', kind: 'parent', version: '3.4.13' }], deps: { 'pom.xml': [] }, flags: [], parents: {} } },
    planLock: { exists: true, hashValid: true, hash: 'h' }, envJson: true, approvals: [], slotsBound: ['PRECHECKS'], llmRecords: [],
    ...over,
  };
}

export const verify = (data: Record<string, unknown>) => ({ status: 'Passed', data, files: {} });
export const green = { success: true, exitCode: 0, timedOut: false, tests: { total: 10, failures: 0, errors: 0, skipped: 0 } };
