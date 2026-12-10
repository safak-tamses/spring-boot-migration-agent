import { INVENTORY_RULES, projectFiles, scanFiles } from '../inventory/scan.js';
import { CLOUD_BOM } from '../pom/boot.js';
import { planChecklistRules } from './checklist-rules.js';
import { sha256 } from '../util/hash.js';
import type { StepExecutor } from './context.js';
import { awaitApproval, failed, lifecycleOutcome, needJump, passed, repo, runLifecycle, savePom } from './common.js';
import { analyzePatch, patchesEqual } from './patch.js';
import { PATCH, rewriteDryRun, rewriteRun } from './rewrite.js';
import { setBootVersion } from './f1.js';

const rw = (a: Record<string, unknown>) => ({ plugin: String(a.plugin), recipe: String(a.recipe), artifacts: a.artifacts as string[], jdk: a.jdk as number });

const F3_1: StepExecutor = {
  id: 'F3.1', async run(ctx) {
    const res = await rewriteDryRun(ctx, rw(ctx.args));
    if (!res.ok) return failed(`OpenRewrite dry-run of ${ctx.args.recipe} failed`, { log: res.log });
    await ctx.artifact('rewrite.patch', res.patch);
    await ctx.artifact('rewrite-dryrun.json', { recipe: ctx.args.recipe, patchHash: sha256(res.patch), empty: !res.patch.trim() });
    return passed(`dry-run of ${ctx.args.recipe}: ${res.patch.trim() ? `${res.patch.split('\ndiff --git').length} file(s) would change` : 'no changes'}`, { patchHash: sha256(res.patch) });
  },
};

async function dryRunPatch(ctx: Parameters<StepExecutor['run']>[0]): Promise<string> {
  return (await ctx.fs.readOptional(`${ctx.evidence.dir(ctx.key, 'F3.1')}/rewrite.patch`)) ?? '';
}

const F3_2: StepExecutor = {
  id: 'F3.2', async run(ctx) {
    const a = analyzePatch(await dryRunPatch(ctx));
    await ctx.artifact('rewrite-summary.json', a);
    return passed(`patch: ${a.totals.files} file(s), +${a.totals.added}/-${a.totals.removed}; ${a.risks.length} risk(s)`, { ...a.totals, risks: a.risks });
  },
};

const F3_3: StepExecutor = {
  id: 'F3.3', async run(ctx) {
    const patch = await dryRunPatch(ctx);
    if (!patch.trim()) return passed('empty dry-run patch: nothing to review', { empty: true });
    const summary = await ctx.stepData<{ files: number; risks: string[] }>('F3.2');
    const tooling = ctx.knowledge.get<{ approvedBy: string; reference?: string }>('TOOLING_APPROVAL');
    if (!tooling) return { status: 'Blocked', summary: 'TOOLING_APPROVAL knowledge slot is not bound', actions: [{ title: 'Bind TOOLING_APPROVAL', reason: 'OpenRewrite plugin/recipe licence and security approval is required before applying recipes', owner: 'developer', instruction: 'Add an approved TOOLING_APPROVAL knowledge block and lock it', verification: 'sbu knowledge status', blocking: true }] };
    const { outcome, approval } = await awaitApproval(ctx, { kind: 'patch', ref: `${ctx.key}/F3.3`, fingerprint: sha256(patch), title: `Review OpenRewrite patch for ${needJump(ctx).key} (${summary?.files ?? '?'} files${summary?.risks?.length ? `, risks: ${summary.risks.join('; ')}` : ''}); evidence: ${ctx.evidence.dir(ctx.key, 'F3.1')}/rewrite.patch` });
    if (outcome) return outcome;
    await ctx.artifact('rewrite-approval.json', { approvalId: approval.id, decidedBy: approval.decidedBy, patchHash: sha256(patch), tooling });
    return passed(`rewrite patch approved by ${approval.decidedBy}`, { approvalId: approval.id });
  },
};

const F3_4: StepExecutor = {
  id: 'F3.4', async run(ctx) {
    const dry = await dryRunPatch(ctx);
    const res = await rewriteRun(ctx, rw(ctx.args));
    if (!res.ok) return failed(`OpenRewrite run of ${ctx.args.recipe} failed`, { log: res.log });
    await ctx.fs.remove(PATCH);
    const cmp = patchesEqual(dry, res.diff, ctx.policy.policy.gateContract?.normalizeLineEndings !== false);
    await ctx.artifact('run.patch', res.diff);
    await ctx.artifact('rewrite-run.json', { recipe: ctx.args.recipe, patchEqual: cmp.equal, ...cmp });
    return passed(`recipe applied; dry-run ${cmp.equal ? 'matches' : 'DIFFERS FROM'} run`, { patchEqual: cmp.equal, ...cmp }, { commitKind: 'automation' });
  },
};

const F3_5: StepExecutor = {
  id: 'F3.5', async run(ctx) {
    const changes = await setBootVersion(ctx, String(ctx.args.boot));
    const cloud = ctx.args.cloud as string | undefined;
    const cloudChanges: string[] = [];
    if (cloud) {
      for (const pom of (await repo(ctx)).poms) {
        const d = pom.findDependency('org.springframework.cloud', 'spring-cloud-dependencies', 'dependencyManagement');
        if (d && d.version !== cloud) { await savePom(ctx, pom.setDependencyVersion(d, cloud)); cloudChanges.push(pom.path); }
      }
    }
    await ctx.artifact('version-pins.json', { boot: ctx.args.boot, cloud, changes, cloudChanges, bom: CLOUD_BOM });
    return passed(`Boot pinned to ${ctx.args.boot}${cloud ? `, Cloud ${cloud}` : ''}`, { changes, cloudChanges }, { commitKind: 'automation' });
  },
};

const F3_6: StepExecutor = {
  id: 'F3.6', async run(ctx) {
    const d = await runLifecycle(ctx, ['clean', 'test-compile'], { jdk: ctx.args.jdk as number });
    await ctx.artifact('compile-errors-F3.json', { success: d.success, errors: d.compileErrors });
    const out = lifecycleOutcome(d, 'test-compile after rewrite (failures recorded, not fatal)', { success: d.success, compileErrors: d.compileErrors.length });
    return out;
  },
};

const F3_7: StepExecutor = {
  id: 'F3.7', async run(ctx) {
    const rules = planChecklistRules(ctx);
    const findings = await scanFiles(ctx.fs, await projectFiles(ctx.fs), INVENTORY_RULES.filter((r) => rules.includes(r.id)));
    await ctx.artifact('residual-F3.json', { rules, findings });
    return passed(`${findings.length} residual finding(s) for ${needJump(ctx).key}`, { residual: findings.length });
  },
};

export const F3_EXECUTORS: StepExecutor[] = [F3_1, F3_2, F3_3, F3_4, F3_5, F3_6, F3_7];
