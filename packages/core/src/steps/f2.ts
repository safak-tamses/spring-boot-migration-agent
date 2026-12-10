import { JAVA_RISK_RULES, scanFiles, projectFiles, INFRA_RISK_RULES } from '../inventory/scan.js';
import { compareVersions } from '../util/version.js';
import type { StepExecutor } from './context.js';
import { awaitApproval, awaitApprovals, lifecycleOutcome, passed, repo, runLifecycle, savePom } from './common.js';
import { rewriteDryRunAndRun } from './rewrite.js';
import { modelFix } from './llm-fix.js';
import { hashOf } from '../util/hash.js';
import { ga } from '../pom/pom-file.js';

const JAVA_PROPS = ['maven.compiler.release', 'java.version', 'maven.compiler.source', 'maven.compiler.target'];

const F2_1: StepExecutor = {
  id: 'F2.1', async run(ctx) {
    const release = String(ctx.args.release);
    const r = await repo(ctx);
    const changes: { pom: string; property: string; from: string }[] = [];
    for (const pom of r.poms) {
      let next = pom;
      for (const p of JAVA_PROPS) {
        const cur = next.properties()[p];
        if (cur !== undefined && !cur.includes('${') && cur !== release) { changes.push({ pom: pom.path, property: p, from: cur }); next = next.setProperty(p, release); }
      }
      if (next !== pom) await savePom(ctx, next);
    }
    if (!changes.length) {
      const root = r.poms[0]!;
      const prop = root.parent()?.artifactId === 'spring-boot-starter-parent' ? 'java.version' : 'maven.compiler.release';
      if (root.properties()[prop] !== release) { await savePom(ctx, root.setProperty(prop, release)); changes.push({ pom: root.path, property: prop, from: root.properties()[prop] ?? '(unset)' }); }
    }
    await ctx.artifact('java-release.json', { release, changes });
    return passed(`Java release set to ${release} (${changes.length} change(s))`, { release, changes }, { commitKind: 'automation' });
  },
};

const F2_2: StepExecutor = {
  id: 'F2.2', async run(ctx) {
    const mins = ctx.args.minimums as Record<string, string>;
    const r = await repo(ctx);
    const changes: { pom: string; ga: string; from?: string; to: string }[] = [];
    for (const pom of r.poms) {
      let next = pom;
      for (const d of pom.allDependencies()) {
        const min = mins[ga(d)];
        if (!min || !d.version || d.version.includes('${')) continue;
        if (compareVersions(d.version, min) < 0) { next = next.setDependencyVersion(d, min); changes.push({ pom: pom.path, ga: ga(d), from: d.version, to: min }); }
      }
      if (next !== pom) await savePom(ctx, next);
    }
    await ctx.artifact('java-minimums.json', { minimums: mins, changes });
    return passed(`${changes.length} Java minimum version(s) applied`, { changes }, { commitKind: 'automation' });
  },
};

const F2_3: StepExecutor = { id: 'F2.3', run: (ctx) => rewriteDryRunAndRun(ctx, { plugin: String(ctx.args.plugin), recipe: String(ctx.args.recipe), artifacts: ctx.args.artifacts as string[], jdk: ctx.args.jdk as number }, 'java-rewrite') };

const F2_4: StepExecutor = {
  id: 'F2.4', async run(ctx) {
    const findings = await scanFiles(ctx.fs, await projectFiles(ctx.fs), JAVA_RISK_RULES);
    const byRule = findings.reduce<Record<string, number>>((a, f) => { a[f.rule] = (a[f.rule] ?? 0) + 1; return a; }, {});
    await ctx.artifact('java-risks.json', { release: ctx.args.release, findings, byRule });
    const startFlags = new Set(((ctx.phaseState.pomSnapshot as { flags?: string[] } | undefined)?.flags) ?? []);
    const nowFlags = [...new Set(findings.filter((f) => f.rule === 'add-opens').flatMap((f) => [...f.text.matchAll(/--add-(?:opens|exports)[ =]([\w./=-]+)/g)].map((m) => m[1]!)))].filter((x) => !startFlags.has(x));
    const allowed = ctx.policy.policy.dependencies?.allowedJvmFlags ?? [];
    const flagReqs = nowFlags.filter((x) => allowed.includes(x)).map((x) => ({ kind: 'flags' as const, ref: `${ctx.key}/flags/${x}`, title: `Approve JVM flag --add-opens/exports ${x} for Java ${ctx.args.release}`, required: [{ name: 'rationale', description: 'why the flag is needed and when it can be removed' }] }));
    if (flagReqs.length) { const { outcome } = await awaitApprovals(ctx, flagReqs); if (outcome) return outcome; }
    return passed(`${findings.length} Java upgrade risk finding(s)`, { byRule, findings: findings.length, addOpens: findings.filter((f) => f.rule === 'add-opens').map((f) => f.text) }, { actions: findings.length ? [{ title: `${findings.length} Java ${ctx.args.release} risk finding(s)`, reason: Object.entries(byRule).map(([k, v]) => `${k}: ${v}`).join(', '), owner: 'developer', location: findings[0]!.file, instruction: 'Review java-risks.json; removed APIs must be replaced before F2.7', verification: 'F2.7 target-JDK verify', blocking: false }] : [] });
  },
};

const F2_5: StepExecutor = { id: 'F2.5', run: (ctx) => modelFix(ctx, 'compile', ctx.args.jdk as number, 'llm-compile-F2.json') };

const F2_6: StepExecutor = {
  id: 'F2.6', async run(ctx) {
    const files = await projectFiles(ctx.fs);
    const refs = (await scanFiles(ctx.fs, files, [...INFRA_RISK_RULES.filter((r) => r.id === 'java-base-image'), { id: 'jdk-version', files: /(Dockerfile[^/]*|\.ya?ml|Jenkinsfile|\.sh|manifest\.ya?ml|\.sdkmanrc|\.java-version|\.tool-versions)$/, pattern: /(JAVA_VERSION|java-version|jdk|JDK|temurin|corretto|openjdk)\D{0,12}\d{1,2}\b/ }]));
    await ctx.artifact('ci-jdk.json', { release: ctx.args.release, references: refs });
    if (!refs.length) return passed('no Docker/CI/manifest JDK references found', { references: 0 });
    const { outcome } = await awaitApproval(ctx, { kind: 'jdk', ref: `${ctx.key}/F2.6`, fingerprint: hashOf(refs), title: `Confirm CI/container JDK ${ctx.args.release} changes for ${refs.length} reference(s): ${[...new Set(refs.map((r) => r.file))].join(', ')}`, details: refs.map((r) => `${r.file}:${r.line}: ${r.text}`).join('\n'), required: [{ name: 'reference', description: 'PR/ticket for the CI/image JDK change' }] }, { references: refs.length });
    return outcome ?? passed(`${refs.length} CI/container JDK reference(s) reviewed`, { references: refs.length });
  },
};

const F2_7: StepExecutor = {
  id: 'F2.7', async run(ctx) {
    const d = await runLifecycle(ctx, ['clean', 'verify'], { jdk: ctx.args.jdk as number, output: 'tests-F2.json' });
    return lifecycleOutcome(d, `target-JDK ${ctx.args.jdk} clean verify`, { success: d.success, exitCode: d.exitCode, timedOut: d.timedOut, tests: d.tests.totals });
  },
};

export const F2_EXECUTORS: StepExecutor[] = [F2_1, F2_2, F2_3, F2_4, F2_5, F2_6, F2_7];
