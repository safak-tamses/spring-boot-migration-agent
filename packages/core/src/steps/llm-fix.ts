import { hashOf } from '../util/hash.js';
import { awaitApproval, failed, notApplicable, passed, runLifecycle } from './common.js';
import type { StepContext } from './context.js';
import type { StepOutcome } from '../engine/types.js';
import type { CompileError } from './maven.js';

export interface Edit { file: string; search: string; replace: string }
interface FixResponse { edits: Edit[]; rationale: string }

export interface FixScope { kind: 'compile' | 'test'; allowedFiles: string[]; maxFiles: number; maxLines: number }

export function validateEdits(resp: unknown, scope: FixScope, read: (f: string) => string | undefined): string[] {
  const issues: string[] = [];
  const r = resp as FixResponse;
  if (!r || !Array.isArray(r.edits) || typeof r.rationale !== 'string') return ['response must be {"edits":[{"file","search","replace"}],"rationale"}'];
  const files = new Set(r.edits.map((e) => e.file));
  if (files.size > scope.maxFiles) issues.push(`touches ${files.size} files (max ${scope.maxFiles})`);
  let lines = 0;
  for (const e of r.edits) {
    if (typeof e.file !== 'string' || typeof e.search !== 'string' || typeof e.replace !== 'string') { issues.push('edit fields must be strings'); continue; }
    if (/pom\.xml$|\.gradle|\.(properties|ya?ml)$|^\.|\/\./.test(e.file)) issues.push(`${e.file}: build/config files may not be edited by a model (R9)`);
    if (!/\.(java|kt)$/.test(e.file)) issues.push(`${e.file}: only Java/Kotlin sources may be edited`);
    if (scope.kind === 'compile' && !scope.allowedFiles.includes(e.file)) issues.push(`${e.file}: not part of the compile-error cluster`);
    if (scope.kind === 'test' && !/(^|\/)src\/test\//.test(e.file)) issues.push(`${e.file}: test fixes may only touch src/test`);
    if (scope.kind === 'test' && (/^\s*@Test\b/m.test(e.search) && !/@Test\b/.test(e.replace))) issues.push(`${e.file}: removing @Test is not allowed (R8)`);
    if (/@(Disabled|Ignore)\b/.test(e.replace) && !/@(Disabled|Ignore)\b/.test(e.search)) issues.push(`${e.file}: disabling tests is not allowed (R8)`);
    if ((e.search.match(/assert/g)?.length ?? 0) > (e.replace.match(/assert/g)?.length ?? 0)) issues.push(`${e.file}: weakening assertions is not allowed (R8)`);
    const content = read(e.file);
    if (content === undefined) issues.push(`${e.file}: file does not exist`);
    else if (content.split(e.search).length !== 2) issues.push(`${e.file}: search text must occur exactly once`);
    lines += Math.max(e.search.split('\n').length, e.replace.split('\n').length);
  }
  if (lines > scope.maxLines) issues.push(`changes ${lines} lines (max ${scope.maxLines})`);
  return issues;
}

export function clusterErrors(errors: CompileError[]): { id: string; code: string; files: string[]; errors: CompileError[] }[] {
  // Root cause = error code plus the missing symbol (all "cannot find symbol" errors are not one cause).
  const map = new Map<string, CompileError[]>();
  for (const e of errors) { const k = e.symbol ? `${e.code}: ${e.symbol}` : e.code; map.set(k, [...(map.get(k) ?? []), e]); }
  return [...map.entries()].map(([code, errs]) => ({ id: hashOf(code).slice(0, 8), code, files: [...new Set(errs.map((e) => e.file))].sort(), errors: errs })).sort((a, b) => b.errors.length - a.errors.length || a.code.localeCompare(b.code));
}

async function applyEdits(ctx: StepContext, edits: Edit[]): Promise<Record<string, string>> {
  const originals: Record<string, string> = {};
  for (const e of edits) {
    const cur = originals[e.file] ?? (await ctx.fs.read(e.file));
    originals[e.file] ??= cur;
    await ctx.fs.write(e.file, (await ctx.fs.read(e.file)).replace(e.search, () => e.replace));
  }
  return originals;
}

async function revert(ctx: StepContext, originals: Record<string, string>): Promise<void> {
  for (const [f, text] of Object.entries(originals)) await ctx.fs.write(f, text);
}

/**
 * Bounded model fix loop (compile or test infrastructure). suggest: record suggestions only.
 * bounded: apply, re-measure, keep only if errors decrease without new error codes, then require approval
 * before the change is committed as a separate `model` commit.
 */
export async function modelFix(ctx: StepContext, kind: 'compile' | 'test', jdk: number | undefined, artifactName: string): Promise<StepOutcome> {
  const limits = ctx.policy.policy.llm?.limits ?? {};
  const scopeBase = { maxFiles: limits.maxFiles ?? 3, maxLines: limits.maxLines ?? 60 };
  const goals = kind === 'compile' ? ['test-compile'] : ['verify'];
  let measure = await runLifecycle(ctx, goals, { jdk });
  const errorsOf = (d: typeof measure) => kind === 'compile' ? d.compileErrors : d.tests.cases.filter((c) => c.outcome === 'failed' || c.outcome === 'error').map((c) => ({ file: c.id, line: 0, column: 0, message: c.message ?? '', code: (c.message ?? '').slice(0, 80) }));
  let errors = errorsOf(measure);
  if (!errors.length) return notApplicable(`no ${kind} errors to fix`);
  const clusters = clusterErrors(errors).slice(0, limits.maxAttempts ?? 3);
  const results: Record<string, unknown>[] = [];
  const readSync = (f: string) => { try { return ctx.fs.readSync(f); } catch { return undefined; } };
  for (const c of clusters) {
    const files = kind === 'compile' ? c.files : [];
    const sources = files.map((f) => `--- ${f}\n${readSync(f) ?? ''}`).join('\n\n').slice(0, 60000);
    const prompt = `Spring Boot upgrade ${ctx.jump?.key ?? ''}. Fix these ${kind} errors with minimal edits. Do not change build files, tests' intent or assertions.\nErrors:\n${c.errors.slice(0, 20).map((e) => `${e.file}:${e.line}: ${e.message}`).join('\n')}\n\nFiles:\n${sources}\n\nReply with JSON {"edits":[{"file":"<path>","search":"<exact unique text>","replace":"<new text>"}],"rationale":"<why>"}`;
    const res = await ctx.llm.run<FixResponse>({ slot: kind === 'compile' ? 'compile.fix' : 'test.fix', phaseKey: ctx.key, tier: 'small', system: 'You are a careful Java migration assistant. Output JSON only.', prompt, validate: (v) => validateEdits(v, { kind, allowedFiles: files, ...scopeBase }, readSync), signal: ctx.signal });
    if (!res.ok || !res.value) { results.push({ cluster: c.id, accepted: false, issues: res.issues }); continue; }
    if (ctx.llm.mode === 'suggest') { results.push({ cluster: c.id, suggestion: res.value, accepted: false, mode: 'suggest' }); continue; }
    const originals = await applyEdits(ctx, res.value.edits);
    const after = await runLifecycle(ctx, goals, { jdk });
    const afterErrors = errorsOf(after);
    const newCodes = [...new Set(afterErrors.map((e) => e.code))].filter((code) => !errors.some((e) => e.code === code));
    const improved = afterErrors.length < errors.length && newCodes.length === 0;
    if (!improved) { await revert(ctx, originals); results.push({ cluster: c.id, accepted: false, issues: [`errors ${errors.length} -> ${afterErrors.length}`, ...newCodes.map((n) => `new error: ${n}`)] }); await ctx.llm.markAccepted(res.record, undefined, false); continue; }
    const diff = await ctx.git.diff(undefined, Object.keys(originals));
    const fp = hashOf(diff);
    await ctx.artifact(`model-patch-${c.id}.patch`, diff);
    const { outcome, approval } = await awaitApproval(ctx, { kind: 'model-patch', ref: `${ctx.key}/${ctx.step.id}/${c.id}`, fingerprint: fp, title: `Model ${kind} fix for cluster ${c.id} (${c.code.slice(0, 60)}): ${res.value.rationale.slice(0, 120)}`, details: diff.slice(0, 20000) });
    if (outcome) {
      // keep the tree clean while waiting: the patch is stored in evidence and re-applied deterministically on resume (replay)
      await revert(ctx, originals);
      await ctx.llm.markAccepted(res.record, approval.id, false);
      return { ...outcome, data: { ...outcome.data, results } };
    }
    await ctx.llm.markAccepted(res.record, approval.id, true);
    results.push({ cluster: c.id, accepted: true, approvalId: approval.id, before: errors.length, after: afterErrors.length });
    errors = afterErrors;
    measure = after;
    // commit this accepted model change separately (R3)
    await ctx.git.commit(Object.keys(originals), `sbu(${ctx.key}): model ${ctx.step.id} cluster ${c.id}\n\nSbu-Kind: model\nSbu-Step: ${ctx.step.id}\nSbu-Phase: ${ctx.key}\nSbu-Approval: ${approval.id}\nSbu-Llm-Record: ${res.record.id}\n`);
  }
  await ctx.artifact(artifactName, { mode: ctx.llm.mode, results, remaining: errors.length });
  if (ctx.llm.mode === 'suggest') return passed(`${results.length} model suggestion(s) recorded for manual review`, { results }, { actions: results.filter((r) => r.suggestion).map((r) => ({ title: `Model suggestion for cluster ${r.cluster}`, reason: 'llm.mode suggest', owner: 'developer', instruction: 'Review the suggestion in evidence and apply manually if correct', verification: 'F5.4 re-measures compile', blocking: false })) });
  if (measure.timedOut) return failed('measurement timed out');
  return passed(`${results.filter((r) => r.accepted).length} accepted model fix(es); ${errors.length} ${kind} error(s) remain`, { results, remaining: errors.length });
}
