import { hashOf } from '../util/hash.js';
import type { CompileError } from './maven.js';

/** Root cause = error code plus the missing symbol (all "cannot find symbol" errors are not one cause). */
export function clusterErrors(errors: CompileError[]): { id: string; code: string; files: string[]; errors: CompileError[] }[] {
  const map = new Map<string, CompileError[]>();
  for (const e of errors) { const k = e.symbol ? `${e.code}: ${e.symbol}` : e.code; map.set(k, [...(map.get(k) ?? []), e]); }
  return [...map.entries()].map(([code, errs]) => ({ id: hashOf(code).slice(0, 8), code, files: [...new Set(errs.map((e) => e.file))].sort(), errors: errs })).sort((a, b) => b.errors.length - a.errors.length || a.code.localeCompare(b.code));
}
