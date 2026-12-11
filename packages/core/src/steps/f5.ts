import { INVENTORY_RULES, projectFiles, scanFiles } from '../inventory/scan.js';
import { hashOf } from '../util/hash.js';
import type { StepExecutor } from './context.js';
import { awaitApprovals, lifecycleOutcome, needJump, needPlan, passed, runLifecycle } from './common.js';
import { clusterErrors, modelFix } from './llm-fix.js';
import { bootPropertyDeprecations } from './metadata.js';
import { ensureBootJars } from './f1.js';

const F5_1: StepExecutor = {
  id: 'F5.1', async run(ctx) {
    const jump = needJump(ctx);
    await ensureBootJars(ctx, jump.toPin, jump.java.after);
    const meta = bootPropertyDeprecations(await ctx.localRepo(), jump.toPin);
    const renames: Record<string, string> = {};
    for (const d of meta.deprecations) if (d.replacement && !d.replacement.includes(' ')) renames[d.name] = d.replacement;
    Object.assign(renames, ctx.args.properties as Record<string, string>);
    const packages = ctx.args.packages as Record<string, string>;
    const changes: { file: string; line: number; from: string; to: string }[] = [];
    const manual: { file: string; key: string }[] = [];
    const files = await ctx.fs.walk((f) => /(^|\/)src\/(main|test)\/resources\/(application|bootstrap)[^/]*\.(properties|ya?ml)$/.test(f));
    for (const f of files) {
      const yaml = /\.ya?ml$/.test(f);
      const lines = (await ctx.fs.read(f)).split('\n');
      let changed = false;
      lines.forEach((l, i) => {
        const m = yaml ? /^([A-Za-z0-9_.-]+)(\s*:.*)$/.exec(l) : /^(\s*[A-Za-z0-9_.\-[\]]+)(\s*[=:].*)$/.exec(l);
        if (!m) return;
        const key = m[1]!.trim();
        const to = renames[key];
        if (to && (!yaml || key.includes('.'))) { lines[i] = l.replace(key, to); changes.push({ file: f, line: i + 1, from: key, to }); changed = true; }
      });
      if (changed) await ctx.fs.write(f, lines.join('\n'));
      if (yaml) {
        const { propertyKeys } = await import('./metadata.js');
        for (const k of propertyKeys(lines.join('\n'), true)) if (renames[k.key]) manual.push({ file: f, key: k.key });
      }
    }
    const java = Object.keys(packages).length ? await ctx.fs.walk((f) => /\.(java|kt)$/.test(f)) : [];
    for (const f of java) {
      let text = await ctx.fs.read(f);
      const before = text;
      for (const [from, to] of Object.entries(packages)) text = text.replace(new RegExp(`(^\\s*import\\s+(?:static\\s+)?)${from.replace(/\./g, '\\.')}\\.`, 'gm'), `$1${to}.`);
      if (text !== before) { await ctx.fs.write(f, text); changes.push({ file: f, line: 0, from: 'imports', to: 'renamed packages' }); }
    }
    await ctx.artifact('codemods-F5.json', { renamesAvailable: Object.keys(renames).length, changes, manual });
    return passed(`${changes.length} deterministic codemod change(s)${manual.length ? `, ${manual.length} nested YAML key(s) for manual rename` : ''}`, { changes: changes.length, manual: manual.length }, { commitKind: 'automation', actions: manual.map((m) => ({ title: `Rename ${m.key} -> ${renames[m.key]}`, reason: 'nested YAML key', owner: 'developer', location: m.file, instruction: `Rename ${m.key} to ${renames[m.key]}`, verification: 'F6.8 migrator report empty', blocking: false })) });
  },
};

const F5_2: StepExecutor = {
  id: 'F5.2', async run(ctx) {
    const d = await runLifecycle(ctx, ['clean', 'test-compile'], { jdk: ctx.args.jdk as number });
    const clusters = clusterErrors(d.compileErrors);
    await ctx.artifact('compile-errors-F5.json', { success: d.success, errors: d.compileErrors });
    await ctx.artifact('clusters-F5.json', { clusters: clusters.map((c) => ({ id: c.id, code: c.code, files: c.files, count: c.errors.length })) });
    return lifecycleOutcome(d, `test-compile: ${clusters.length} error cluster(s)`, { success: d.success, compileErrors: d.compileErrors.length, clusters: clusters.length });
  },
};

const F5_3: StepExecutor = { id: 'F5.3', run: (ctx) => modelFix(ctx, 'compile', ctx.args.jdk as number, 'llm-compile-F5.json') };

/** Accept manual developer fixes: re-measure, require approval of the manual diff, commit it as `manual`. */
const F5_4: StepExecutor = {
  id: 'F5.4', async run(ctx) {
    const d = await runLifecycle(ctx, ['clean', 'test-compile'], { jdk: ctx.args.jdk as number });
    const clusters = clusterErrors(d.compileErrors);
    await ctx.artifact('manual-clusters-F5.json', { remaining: clusters.map((c) => ({ id: c.id, code: c.code, errors: c.errors })), success: d.success });
    if (d.timedOut) return { status: 'Failed', summary: 'test-compile timed out' };
    if (clusters.length) {
      const model = await ctx.evidence.artifact<{ mode?: string; results?: { suggestion?: unknown }[] }>(ctx.key, 'F5.3', 'llm-compile-F5.json');
      const modelNote = model?.results?.some((r) => r.suggestion) ? `. Model suggestion (${model.mode}, not applied): ${ctx.evidence.dir(ctx.key, 'F5.3')}/llm-compile-F5.json` : '';
      return { status: 'Blocked', summary: `${d.compileErrors.length} compile error(s) in ${clusters.length} cluster(s) need manual fixes`, data: { clusters: clusters.length }, actions: clusters.map((c) => ({ title: `Fix compile cluster ${c.id}: ${c.code}`, reason: 'not fixed by recipes/codemods/model', owner: 'developer', location: `${c.errors[0]!.file}:${c.errors[0]!.line}`, instruction: `Fix ${c.errors.length} error(s) in ${c.files.join(', ')} (do not weaken tests), leave the changes uncommitted and run sbu run. First: ${c.errors.slice(0, 3).map((e) => `${e.file}:${e.line} ${e.message}${e.symbol ? ` (symbol: ${e.symbol})` : ''}`).join('; ')}. All errors: ${ctx.evidence.dir(ctx.key, 'F5.4')}/manual-clusters-F5.json${modelNote}`, verification: 'F5.4 re-measures test-compile', blocking: true })) };
    }
    const dirty = await ctx.git.dirty();
    if (!dirty.length) return passed('main and test compilation succeed; no manual changes', { remaining: 0 });
    const diff = await ctx.git.diff(undefined, dirty);
    await ctx.artifact('manual-changes.patch', diff);
    const { outcome, approvals } = await awaitApprovals(ctx, [{ kind: 'manual', ref: `${ctx.key}/F5.4`, fingerprint: hashOf(diff), title: `Approve manual compile fixes in ${dirty.length} file(s): ${dirty.slice(0, 5).join(', ')}` }]);
    if (outcome) return outcome;
    return passed(`manual fixes approved (${dirty.length} file(s)); compilation succeeds`, { remaining: 0, files: dirty, approvalId: approvals[0]!.id }, { commitKind: 'manual' });
  },
};

const F5_5: StepExecutor = {
  id: 'F5.5', async run(ctx) {
    const plan = needPlan(ctx);
    const phase = plan.phases.find((p) => p.key === ctx.key)!;
    const items = phase.checklist.filter((c) => c.applicable);
    const files = await projectFiles(ctx.fs);
    const findings = await scanFiles(ctx.fs, files, INVENTORY_RULES.filter((r) => items.some((i) => i.rules.includes(r.id))));
    const out: { id: string; severity: string; status: string; findings: number; approvalId?: string; topic: string }[] = [];
    const reqs = [];
    for (const it of items) {
      const count = findings.filter((f) => it.rules.includes(f.rule)).length;
      const generic = it.rules.length === 0 || ['trailing-slash', 'test-slices', 'jackson', 'persistence-props'].some((r) => it.rules.includes(r));
      if (count > 0 && !generic) { out.push({ id: it.id, severity: it.severity, status: 'open', findings: count, topic: it.topic }); continue; }
      if ((it.manualEvidence || generic) && it.severity === 'Blocking') {
        reqs.push({ kind: 'evidence' as const, ref: `${ctx.key}/F5.5/${it.id}`, title: `Checklist ${it.id} (${it.topic}): confirm with runtime/test evidence`, required: [{ name: 'evidence', description: 'test name, smoke result or link proving the item' }] });
        out.push({ id: it.id, severity: it.severity, status: 'needs-evidence', findings: count, topic: it.topic });
      } else out.push({ id: it.id, severity: it.severity, status: count ? 'review' : 'done', findings: count, topic: it.topic });
    }
    const { outcome, approvals } = await awaitApprovals(ctx, reqs);
    for (const o of out) { const a = approvals.find((x) => x.ref.endsWith(`/${o.id}`)); if (a) { o.approvalId = a.id; o.status = a.status === 'approved' ? 'done' : a.status === 'rejected' ? 'rejected' : 'pending'; } }
    await ctx.artifact('checklist-F5.json', { items: out });
    const openBlocking = out.filter((o) => o.severity === 'Blocking' && o.status === 'open');
    const advisory = out.filter((o) => o.severity !== 'Blocking' && o.status !== 'done');
    const actions = [
      ...openBlocking.map((o) => ({ title: `Checklist ${o.id}: ${o.findings} finding(s) remain`, reason: o.topic, owner: 'developer', instruction: `Migrate the remaining ${o.id} usages (see residual findings), then sbu run`, verification: 'F5.5 recount is zero', blocking: true })),
      ...advisory.map((o) => ({ title: `Checklist ${o.id} (advisory): ${o.topic}`, reason: o.findings ? `${o.findings} finding(s)` : 'manual verification suggested', owner: 'developer', instruction: 'Review during testing; tracked as a follow-up in F8.3', verification: 'follow-up reference', blocking: false })),
    ];
    if (openBlocking.length) return { status: 'Blocked', summary: `${openBlocking.length} blocking checklist item(s) still have findings`, data: { items: out }, actions };
    if (outcome) return { ...outcome, data: { ...outcome.data, items: out }, actions: [...(outcome.actions ?? []), ...actions] };
    return passed(`${out.length} checklist item(s): ${out.filter((o) => o.status === 'done').length} done, ${advisory.length} advisory open`, { items: out }, { actions });
  },
};

export const F5_EXECUTORS: StepExecutor[] = [F5_1, F5_2, F5_3, F5_4, F5_5];
