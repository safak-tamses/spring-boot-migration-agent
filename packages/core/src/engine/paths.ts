import type { PhaseId } from '../runbook/parse.js';

export const RUNTIME_DIR = '.spring-upgrade';
export const PATHS = {
  policyLock: `${RUNTIME_DIR}/policy.lock.json`,
  knowledgeLock: `${RUNTIME_DIR}/knowledge.lock.json`,
  inputs: `${RUNTIME_DIR}/inputs.json`,
  userInputs: `${RUNTIME_DIR}/user-inputs.json`,
  planLock: `${RUNTIME_DIR}/upgrade-plan.lock.json`,
  state: `${RUNTIME_DIR}/state.json`,
  approvals: `${RUNTIME_DIR}/approvals.json`,
  reportJson: `${RUNTIME_DIR}/upgrade-report.json`,
  reportMd: `${RUNTIME_DIR}/upgrade-report.md`,
  todo: `${RUNTIME_DIR}/todo.md`,
  actions: `${RUNTIME_DIR}/developer-actions.md`,
  pr: `${RUNTIME_DIR}/pr-description.md`,
  evidence: `${RUNTIME_DIR}/evidence`,
  llm: `${RUNTIME_DIR}/llm`,
  logs: `${RUNTIME_DIR}/logs`,
  cache: `${RUNTIME_DIR}/cache`,
  archive: `${RUNTIME_DIR}/archive`,
  gitignore: `${RUNTIME_DIR}/.gitignore`,
} as const;

/** Lock files committed when the work branch is opened. */
export const LOCK_FILES = [PATHS.policyLock, PATHS.knowledgeLock, PATHS.inputs, PATHS.userInputs, PATHS.planLock, PATHS.approvals];

export function phaseKey(jump: string, phase: PhaseId): string { return `${jump}/${phase}`; }

/** [J0/F0, J1/F1..F7, ..., Jn/F1..F7, J0/F8] */
export function phaseSequence(jumpIds: string[]): string[] {
  const seq = [phaseKey('J0', 'F0')];
  for (const j of jumpIds) for (const p of ['F1', 'F2', 'F3', 'F4', 'F5', 'F6', 'F7'] as PhaseId[]) seq.push(phaseKey(j, p));
  seq.push(phaseKey('J0', 'F8'));
  return seq;
}

export function evidenceDir(key: string, stepId?: string): string {
  return stepId ? `${PATHS.evidence}/${key}/${stepId}` : `${PATHS.evidence}/${key}`;
}
