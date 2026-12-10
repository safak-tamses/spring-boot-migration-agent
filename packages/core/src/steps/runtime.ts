import type { StepContext } from './context.js';
import type { AppStartResult } from '../node/app.js';

export async function startApp(ctx: StepContext, args: Record<string, unknown>, label: string): Promise<AppStartResult> {
  const jdk = args.jdk as number | undefined;
  const res = await ctx.app.start({
    root: ctx.fs.root, module: args.module as string | undefined, profile: args.profile as string | undefined,
    javaHome: ctx.maven.javaHome(jdk), mavenCmd: ctx.maven.command(), mavenArgs: ctx.policy.policy.build?.mavenArgs ?? [],
    healthUrl: String(args.healthUrl ?? 'http://localhost:8080/actuator/health'), timeoutSeconds: Number(args.timeoutSeconds ?? 120), jvmArgs: (args.jvmArgs as string[]) ?? [], signal: ctx.signal,
  });
  await ctx.log(`startup-${label}.log`, res.log);
  return res;
}

/** Property-migrator report lines from a startup log. */
export function migratorReport(log: string): { key: string; replacement?: string; source?: string }[] {
  const out: { key: string; replacement?: string; source?: string }[] = [];
  const lines = log.split(/\r?\n/);
  let source: string | undefined;
  for (let i = 0; i < lines.length; i++) {
    const ps = /Property source '([^']+)'/.exec(lines[i]!);
    if (ps) source = ps[1];
    const k = /^\s*Key:\s*(\S+)/.exec(lines[i]!);
    if (k) {
      let replacement: string | undefined;
      for (let j = i + 1; j < Math.min(i + 4, lines.length); j++) { const r = /Replacement:\s*(\S+)/.exec(lines[j]!); if (r) replacement = r[1]; }
      out.push({ key: k[1]!, replacement, source });
    }
  }
  return out;
}
