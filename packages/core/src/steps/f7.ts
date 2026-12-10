import { INFRA_RISK_RULES, INVENTORY_RULES, projectFiles, scanFiles } from '../inventory/scan.js';
import { hashOf } from '../util/hash.js';
import type { StepExecutor } from './context.js';
import { awaitApproval, needJump, passed } from './common.js';

const F7_1: StepExecutor = {
  id: 'F7.1', async run(ctx) {
    const files = await projectFiles(ctx.fs);
    const infra = files.filter((f) => /(Dockerfile|docker-compose|helm|k8s|kubernetes|Chart\.yaml|values.*\.ya?ml|Jenkinsfile|\.gitlab-ci|\.github\/workflows|azure-pipelines|manifest\.ya?ml)/i.test(f));
    const findings = await scanFiles(ctx.fs, infra, INVENTORY_RULES.filter((r) => ['boot-loader', 'layertools', 'graceful-shutdown', 'launch-script'].includes(r.id)));
    await ctx.artifact('infra-findings.json', { files: infra, findings });
    if (!infra.length) return passed('no deployment/CI files in the repository', { files: 0 });
    const { outcome } = await awaitApproval(ctx, { kind: 'evidence', ref: `${ctx.key}/F7.1`, fingerprint: hashOf({ infra, findings }), title: `Review ${infra.length} deployment/CI file(s) for ${needJump(ctx).key} (${findings.length} finding(s))`, details: findings.map((f) => `${f.file}:${f.line}: ${f.text}`).join('\n') });
    return outcome ?? passed(`${infra.length} infra file(s) reviewed`, { files: infra.length, findings: findings.length });
  },
};

const F7_2: StepExecutor = {
  id: 'F7.2', async run(ctx) {
    const risks = await scanFiles(ctx.fs, await projectFiles(ctx.fs), INFRA_RISK_RULES);
    const byRule = risks.reduce<Record<string, number>>((a, r) => { a[r.rule] = (a[r.rule] ?? 0) + 1; return a; }, {});
    await ctx.artifact('infra-risks.json', { risks, byRule });
    if (!risks.length) return passed('no infrastructure risks found', { risks: 0, resolved: true });
    const { outcome, approval } = await awaitApproval(ctx, { kind: 'evidence', ref: `${ctx.key}/F7.2`, fingerprint: hashOf(risks), title: `Resolve ${risks.length} infrastructure risk(s): ${Object.entries(byRule).map(([k, v]) => `${k}=${v}`).join(', ')}`, details: risks.map((r) => `${r.rule} ${r.file}:${r.line}: ${r.text}`).join('\n'), required: [{ name: 'resolution', description: 'done/N-A with justification for each risk' }] });
    return outcome ?? passed(`${risks.length} infrastructure risk(s) resolved/justified`, { risks: risks.length, resolved: true, approvalId: approval.id });
  },
};

const F7_3: StepExecutor = {
  id: 'F7.3', async run(ctx) {
    const slot = ctx.knowledge.get<{ repository: string; owners?: string[] }>('CONFIG_SERVER');
    if (!slot) return { status: 'Blocked', summary: 'CONFIG_SERVER knowledge slot is not bound', actions: [{ title: 'Bind CONFIG_SERVER', reason: 'Config Server/client is used', owner: 'developer', instruction: 'Approve a CONFIG_SERVER block with repository and owners, then lock it', verification: 'sbu knowledge status', blocking: true }] };
    const props = (await ctx.evidence.artifact<{ items?: { key: string; replacement?: string }[]; findings?: { key: string; replacement?: string }[] }>(`${ctx.jumpId}/F1`, 'F1.4', 'properties-report.json')) ?? {};
    const renames = [...(props.items ?? []), ...(props.findings ?? [])].map((r) => ({ key: r.key, replacement: r.replacement }));
    await ctx.artifact('external-renames.json', { repository: slot.repository, owners: slot.owners ?? [], renames });
    const { outcome } = await awaitApproval(ctx, { kind: 'evidence', ref: `${ctx.key}/F7.3`, fingerprint: hashOf(renames), title: `External config renames (${renames.length}) in ${slot.repository} owned by ${(slot.owners ?? []).join(', ') || 'unknown'}`, required: [{ name: 'reference', description: 'change/PR reference in the config repository' }] });
    return outcome ?? passed(`${renames.length} external config rename(s) handed to owners`, { renames: renames.length });
  },
};

const F7_4: StepExecutor = {
  id: 'F7.4', async run(ctx) {
    const files = await projectFiles(ctx.fs);
    const obs = await scanFiles(ctx.fs, files, [{ id: 'metrics', files: /\.(java|kt|properties|ya?ml)$/, pattern: /management\.metrics|MeterRegistry|@Timed|management\.tracing|spring\.sleuth|micrometer/ }, ...INVENTORY_RULES.filter((r) => r.id === 'sleuth' || r.id === 'httptrace')]);
    await ctx.artifact('observability.json', { findings: obs });
    if (!obs.length) return passed('no tracing/metrics customisation found', { findings: 0 });
    const { outcome } = await awaitApproval(ctx, { kind: 'evidence', ref: `${ctx.key}/F7.4`, fingerprint: hashOf(obs), title: `Confirm tracing/metric/dashboard/alert impact (${obs.length} finding(s))`, required: [{ name: 'reference', description: 'dashboard/alert review reference' }] });
    return outcome ?? passed(`${obs.length} observability finding(s) reviewed`, { findings: obs.length });
  },
};

const F7_5: StepExecutor = {
  id: 'F7.5', async run(ctx) {
    const slot = ctx.knowledge.get<{ environments: string[]; changeWindow?: string; rollbackPlan?: string }>('ENV_ORDER', { from: ctx.jump?.from, to: ctx.jump?.to });
    if (!slot) return { status: 'Blocked', summary: 'ENV_ORDER knowledge slot is not bound', actions: [{ title: 'Bind ENV_ORDER', reason: 'F7.5 needs the approved environment order and rollback plan', owner: 'developer', instruction: 'Approve and lock an ENV_ORDER block', verification: 'sbu knowledge status', blocking: true }] };
    const final = !!ctx.args.final;
    const ceiling = ctx.args.ceiling as string | undefined;
    const envs = final || !ceiling ? slot.environments : slot.environments.slice(0, slot.environments.indexOf(ceiling) + 1);
    if (!envs.length) return { status: 'Failed', summary: `deployment ceiling ${ceiling} is not in ENV_ORDER` };
    const last = envs[envs.length - 1]!;
    const { outcome, approval } = await awaitApproval(ctx, { kind: 'evidence', ref: `${ctx.key}/F7.5`, title: `Deployment evidence for ${needJump(ctx).key} up to ${last} (${envs.join(' → ')}); the agent does not deploy`, required: [{ name: 'smokeEvidence', description: `smoke approval ticket/link in ${last}` }, { name: 'rollbackEvidence', description: 'rollback rehearsal evidence reference' }] });
    if (outcome) return outcome;
    await ctx.artifact('env-evidence.json', { environments: envs, lastAllowed: last, final, changeWindow: slot.changeWindow, rollbackPlan: slot.rollbackPlan, smokeEvidence: approval.data?.smokeEvidence, rollbackEvidence: approval.data?.rollbackEvidence, approvalId: approval.id });
    return passed(`deployment evidence recorded up to ${last}`, { lastAllowed: last, smokeEvidence: approval.data?.smokeEvidence, rollbackEvidence: approval.data?.rollbackEvidence, approvalId: approval.id });
  },
};

export const F7_EXECUTORS: StepExecutor[] = [F7_1, F7_2, F7_3, F7_4, F7_5];
