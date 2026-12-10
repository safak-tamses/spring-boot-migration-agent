export type ErrorCode =
  | 'USAGE' | 'NOT_FOUND' | 'POLICY_MISSING' | 'POLICY_INVALID' | 'PLAN_INVALID' | 'PLAN_STALE'
  | 'REGISTRY_MISMATCH' | 'RUNBOOK_INVALID' | 'INPUT_INVALID' | 'TARGET_INVALID' | 'GIT' | 'DIRTY_TREE'
  | 'ENV_DRIFT' | 'BLOCKED' | 'CANCELLED' | 'BUSY' | 'STATE' | 'SERVICE' | 'CREDENTIALS' | 'LLM'
  | 'BUDGET' | 'REPORT_INVALID' | 'UNSUPPORTED' | 'INTERNAL';

export class SbuError extends Error {
  constructor(public readonly code: ErrorCode, message: string, public readonly details?: unknown) {
    super(message);
    this.name = 'SbuError';
  }
}

export class CancelledError extends SbuError {
  constructor(message = 'cancelled') { super('CANCELLED', message); }
}

/** Raised by executors when a human decision or missing knowledge blocks progress. */
export class BlockedError extends SbuError {
  constructor(message: string, public readonly actions: string[] = []) { super('BLOCKED', message); }
}

export function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new CancelledError();
}

export function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
