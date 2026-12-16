import * as path from 'node:path';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { SbuError } from '../errors.js';
import type { Exec, RunResult } from '../exec.js';
import { jdkHomeFor } from '../policy/chain.js';
import { isPlaceholder } from '../policy/load.js';
import type { LoadedPolicy } from '../policy/types.js';
import { parseXml, childrenNamed } from '../pom/xml.js';
import type { NodeFileSystem } from '../util/fs.js';

export interface CompileError { file: string; line: number; column: number; message: string; code: string; symbol?: string; location?: string }
export type TestOutcome = 'passed' | 'failed' | 'error' | 'skipped' | 'flaky';
export interface TestCase { id: string; outcome: TestOutcome; message?: string; stack?: string; reruns: number }
export interface TestTotals { total: number; passed: number; failures: number; errors: number; skipped: number; flaky: number }
export interface LifecycleData {
  goals: string[]; jdk?: number; exitCode: number | null; success: boolean; timedOut: boolean; durationMs: number;
  compileErrors: CompileError[]; warnings: { file: string; line: number; message: string }[];
  tests: { totals: TestTotals; cases: TestCase[] }; log: string; error?: string;
}

/** Normalised compile error code, used for clustering and "no new error code" checks. */
export function errorCode(message: string): string {
  return message.replace(/'[^']*'/g, "'_'").replace(/\b(class|symbol|method|variable|package)\s+[\w.$<>]+/g, '$1 _').replace(/\d+/g, 'N').split(/\r?\n/)[0]!.slice(0, 120);
}

/** Maven executable for a configured path: an mvn/mvn.cmd file itself, or <home>/bin/mvn(.cmd). */
export function mavenExecutable(home: string): string {
  const name = process.platform === 'win32' ? 'mvn.cmd' : 'mvn';
  try { if (statSync(home).isFile()) return home; } catch { /* not there yet: F0.1 reports it */ }
  return path.join(home, 'bin', name);
}

export class Maven {
  constructor(private readonly exec: Exec, private readonly fs: NodeFileSystem, private readonly policy: LoadedPolicy, private readonly wrapper: boolean) {}

  /** The policy's Maven (tools.maven.home) first, then the project wrapper, then mvn from PATH. */
  command(): string {
    const home = this.policy.policy.tools.maven?.home;
    if (home && !isPlaceholder(home)) return mavenExecutable(home);
    return this.wrapper ? this.fs.abs(process.platform === 'win32' ? 'mvnw.cmd' : 'mvnw') : process.platform === 'win32' ? 'mvn.cmd' : 'mvn';
  }

  javaHome(jdk: number | undefined): string | undefined {
    if (jdk === undefined) {
      // No release requested: keep an inherited JAVA_HOME; otherwise use the lowest configured JDK that exists,
      // because mvn/mvn.cmd refuses to start without JAVA_HOME or java on PATH.
      const single = this.policy.policy.java.home;
      if (single && !isPlaceholder(single)) return single;
      if (process.env.JAVA_HOME) return undefined;
      const homes = Object.entries(this.policy.policy.java.jdkHomes ?? {}).sort((a, b) => Number(a[0]) - Number(b[0])).map(([, h]) => h);
      return homes.find((h) => existsSync(path.join(h, 'bin', process.platform === 'win32' ? 'java.exe' : 'java')));
    }
    const home = jdkHomeFor(this.policy.policy, jdk);
    if (!home || isPlaceholder(home)) throw new SbuError('INPUT_INVALID', `no JDK configured for Java ${jdk} (policy java.home)`);
    return home;
  }

  async run(args: string[], opts: { jdk?: number; timeoutMs?: number; signal?: AbortSignal; cwd?: string; quietArgs?: boolean } = {}): Promise<RunResult> {
    const home = this.javaHome(opts.jdk);
    const base = ['-B', '-ntp', ...(this.policy.policy.build?.mavenArgs ?? [])];
    const timeoutMs = opts.timeoutMs ?? (this.policy.policy.build?.timeoutMinutes ?? 60) * 60000;
    return this.exec.run(this.command(), [...base, ...args], { cwd: opts.cwd ?? this.fs.root, timeoutMs, signal: opts.signal, env: home ? { JAVA_HOME: home, PATH: `${path.join(home, 'bin')}${path.delimiter}${process.env.PATH ?? process.env.Path ?? ''}` } : undefined });
  }

  async lifecycle(goals: string[], opts: { jdk?: number; extra?: string[]; signal?: AbortSignal; modules?: string[] } = {}): Promise<LifecycleData> {
    const started = Date.now();
    const res = await this.run([...goals, ...(opts.extra ?? [])], opts);
    const log = `${res.stdout}\n${res.stderr}`;
    // Only reports written by this run count: a run that fails before testing (or without `clean`) must not
    // report the totals of an earlier run that are still in target/.
    const tests = goals.some((g) => ['test', 'verify', 'install', 'package'].includes(g)) ? readTestReports(this.fs.root, opts.modules ?? [''], started) : { totals: emptyTotals(), cases: [] };
    return {
      goals, jdk: opts.jdk, exitCode: res.code, success: res.code === 0 && !res.timedOut && /BUILD SUCCESS/.test(log), timedOut: res.timedOut, durationMs: res.durationMs,
      compileErrors: parseCompileErrors(log, this.fs.root), warnings: parseWarnings(log, this.fs.root), tests, log, error: res.error,
    };
  }
}

export function emptyTotals(): TestTotals { return { total: 0, passed: 0, failures: 0, errors: 0, skipped: 0, flaky: 0 }; }

/**
 * Project-relative path of a file named by a Maven log. On Windows javac/maven-compiler print `/D:/dir/File.java`
 * (URL style) or `D:\\dir\\File.java`; drive letters and separators are compared case-insensitively there.
 */
export function relPath(root: string, p: string): string {
  const drive = /^\/?([A-Za-z]):[\\/]/;
  if (drive.test(p) || drive.test(root)) {
    const norm = (x: string) => x.replace(/^\/(?=[A-Za-z]:)/, '').replace(/\\/g, '/').replace(/\/+$/, '');
    const r = norm(root);
    const f = norm(p);
    if (drive.test(f) && f.toLowerCase().startsWith(`${r.toLowerCase()}/`)) return f.slice(r.length + 1);
    if (!drive.test(f)) return path.posix.normalize(f).replace(/^\.\//, '');
    return f;
  }
  const abs = path.isAbsolute(p) ? p : path.join(root, p);
  return path.relative(root, abs).split(path.sep).join('/');
}

export function parseCompileErrors(log: string, root: string): CompileError[] {
  const out: CompileError[] = [];
  const re = /^\[ERROR\]\s+(\S.*?\.(?:java|kt)):\[(\d+),(\d+)\]\s+(.*)$/gm;
  let m: RegExpExecArray | null;
  const seen = new Set<string>();
  while ((m = re.exec(log))) {
    // javac continuation lines ("  symbol:   class WebMvcTest", "  location: ...") say what is missing
    const after = log.slice(re.lastIndex, re.lastIndex + 600).split(/\r?\n/).slice(1, 4);
    const symbol = after.map((l) => /^(?:\[ERROR\])?\s+symbol:\s+(.+?)\s*$/.exec(l)?.[1]).find(Boolean);
    const location = after.map((l) => /^(?:\[ERROR\])?\s+location:\s+(.+?)\s*$/.exec(l)?.[1]).find(Boolean);
    const e: CompileError = { file: relPath(root, m[1]!), line: Number(m[2]), column: Number(m[3]), message: m[4]!.trim(), code: errorCode(m[4]!), ...(symbol ? { symbol } : {}), ...(location ? { location } : {}) };
    const k = `${e.file}:${e.line}:${e.column}:${e.message}`;
    if (!seen.has(k)) { seen.add(k); out.push(e); }
  }
  return out.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
}

export function parseWarnings(log: string, root: string): { file: string; line: number; message: string }[] {
  const out: { file: string; line: number; message: string }[] = [];
  const re = /^\[WARNING\]\s+(\S.*?\.(?:java|kt)):\[(\d+),\d+\]\s+(.*)$/gm;
  let m: RegExpExecArray | null;
  while ((m = re.exec(log))) out.push({ file: relPath(root, m[1]!), line: Number(m[2]), message: m[3]!.trim() });
  return out.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.message.localeCompare(b.message));
}

/** Test cases of the surefire/failsafe reports; with `since`, only report files written at or after that time (ms). */
export function readTestReports(root: string, modules: string[], since?: number): { totals: TestTotals; cases: TestCase[] } {
  const cases = new Map<string, TestCase>();
  for (const mod of modules) {
    for (const dir of ['surefire-reports', 'failsafe-reports']) {
      const d = path.join(root, mod, 'target', dir);
      if (!existsSync(d)) continue;
      for (const f of readdirSync(d).filter((x) => /^TEST-.*\.xml$/.test(x)).sort()) {
        // 2 s of slack for coarse file-system timestamps
        if (since !== undefined) { try { if (statSync(path.join(d, f)).mtimeMs < since - 2000) continue; } catch { continue; } }
        let suite;
        try { suite = parseXml(readFileSync(path.join(d, f), 'utf8')); } catch { continue; }
        const suites = suite.name === 'testsuites' ? childrenNamed(suite, 'testsuite') : [suite];
        for (const s of suites) for (const tc of childrenNamed(s, 'testcase')) {
          const id = `${tc.attrs.classname ?? s.attrs.name}#${tc.attrs.name}`;
          const has = (n: string) => tc.children.filter((c) => c.name === n);
          let outcome: TestOutcome = 'passed';
          let message: string | undefined;
          let stack: string | undefined;
          const reruns = has('rerunFailure').length + has('rerunError').length + has('flakyFailure').length + has('flakyError').length;
          const fail = has('failure')[0] ?? has('error')[0];
          if (has('skipped').length) outcome = 'skipped';
          else if (fail) { outcome = has('failure').length ? 'failed' : 'error'; message = fail.attrs.message ?? fail.attrs.type; stack = fail.text.slice(0, 4000); }
          else if (has('flakyFailure').length || has('flakyError').length) outcome = 'flaky';
          cases.set(id, { id, outcome, message, stack, reruns });
        }
      }
    }
  }
  const list = [...cases.values()].sort((a, b) => a.id.localeCompare(b.id));
  const t = emptyTotals();
  for (const c of list) {
    t.total++;
    if (c.outcome === 'passed') t.passed++;
    else if (c.outcome === 'failed') t.failures++;
    else if (c.outcome === 'error') t.errors++;
    else if (c.outcome === 'skipped') t.skipped++;
    else { t.flaky++; t.passed++; }
  }
  return { totals: t, cases: list };
}

/** Summarised lifecycle evidence (log content is written separately). */
export function lifecycleEvidence(d: LifecycleData, logPath: string): Record<string, unknown> {
  return { goals: d.goals, jdk: d.jdk, exitCode: d.exitCode, success: d.success, timedOut: d.timedOut, durationMs: d.durationMs, compileErrors: d.compileErrors, tests: { totals: d.tests.totals, cases: d.tests.cases }, log: logPath, error: d.error };
}
