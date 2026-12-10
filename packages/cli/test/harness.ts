import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { CancelledError, NodeProcessRunner, type HttpClient, type ProcessRunner } from '@spring-upgrade/core';
import { composeServices, type ComposeOptions } from '@spring-upgrade/core/node';
import type { CliIo } from '../src/io.js';
import type { Choice, Prompter } from '../src/prompt.js';

export function fakeJdk(root: string, release: number): string {
  const home = path.join(root, `jdk${release}`);
  mkdirSync(path.join(home, 'bin'), { recursive: true });
  writeFileSync(path.join(home, 'bin', 'java'), '#!/bin/sh\n');
  chmodSync(path.join(home, 'bin', 'java'), 0o755);
  return home;
}

export const POM = (boot = '3.3.2') => `<?xml version="1.0"?>
<project>
    <modelVersion>4.0.0</modelVersion>
    <parent>
        <groupId>org.springframework.boot</groupId>
        <artifactId>spring-boot-starter-parent</artifactId>
        <version>${boot}</version>
    </parent>
    <groupId>com.example</groupId>
    <artifactId>demo</artifactId>
    <version>1.0</version>
    <properties>
        <java.version>17</java.version>
    </properties>
    <dependencies>
        <dependency>
            <groupId>org.springframework.boot</groupId>
            <artifactId>spring-boot-starter-web</artifactId>
        </dependency>
    </dependencies>
</project>
`;

export function policyYaml(jdk17: string, extra = ''): string {
  return `version: 1
chain: { stops: ["3.3", "3.4", "3.5"], allowedTargets: ["3.4", "3.5"] }
boot: { pins: { "3.3": "3.3.13", "3.4": "3.4.13", "3.5": "3.5.16" } }
java: { required: { "3.0": 17 }, jdkHomes: { "17": "${jdk17}" } }
tools:
  rewrite:
    plugin: "6.46.1"
    recipes:
      "3.3->3.4": { recipe: "R34", artifacts: ["org.openrewrite.recipe:rewrite-spring:6.37.1"] }
      "3.4->3.5": { recipe: "R35", artifacts: ["org.openrewrite.recipe:rewrite-spring:6.37.1"] }
deployment: { environments: ["dev", "test"], ceiling: "test" }
${/^llm:/m.test(extra) ? '' : 'llm: { mode: off, provider: none, prompt: false }\n'}${extra}`;
}

export const ENTERPRISE_POM = `<?xml version="1.0"?>
<project>
    <modelVersion>4.0.0</modelVersion>
    <parent>
        <groupId>com.corp.pom</groupId>
        <artifactId>root-pom-spring-boot</artifactId>
        <version>3.3.2-SNAPSHOT</version>
    </parent>
    <groupId>com.example</groupId>
    <artifactId>demo</artifactId>
    <version>1.0</version>
    <properties>
        <java.version>17</java.version>
    </properties>
</project>
`;

export const effectivePomFor = (boot: string) => `<?xml version="1.0"?>
<project><artifactId>demo</artifactId><properties><java.version>17</java.version></properties>
<dependencyManagement><dependencies>
<dependency><groupId>org.springframework.boot</groupId><artifactId>spring-boot</artifactId><version>${boot}</version></dependency>
</dependencies></dependencyManagement></project>
`;

export function project(opts: { boot?: string; pom?: string; policy?: (jdk: string) => string; gradle?: boolean } = {}): string {
  const root = mkdtempSync(path.join(tmpdir(), 'sbu-cli-'));
  const jdk = fakeJdk(root + '-jdk', 17);
  if (opts.gradle) writeFileSync(path.join(root, 'build.gradle'), 'plugins {}\n');
  else writeFileSync(path.join(root, 'pom.xml'), opts.pom ?? POM(opts.boot));
  if (opts.policy !== undefined || !opts.gradle) writeFileSync(path.join(root, 'policy.yaml'), (opts.policy ?? ((j) => policyYaml(j)))(jdk));
  writeFileSync(path.join(root, '.gitignore'), 'target/\n');
  const git = (...a: string[]) => execFileSync('git', a, { cwd: root, stdio: 'ignore' });
  git('init', '-q', '-b', 'main');
  git('add', '-A');
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'init');
  return root;
}

/** Git runs for real; java/mvn return canned output and are recorded. */
export class FakeRunner implements ProcessRunner {
  calls: { command: string; args: string[] }[] = [];
  private real = new NodeProcessRunner();
  /** Effective POM written for help:effective-pom (-Doutput=...); undefined makes the goal fail. */
  effectivePom?: string;
  async run(command: string, args: string[], opts: Parameters<ProcessRunner['run']>[2]) {
    const base = command.split('/').pop()!;
    if (base === 'git') return this.real.run(command, args, opts);
    this.calls.push({ command: base, args });
    const res = (stdout: string, stderr = '', code = 0) => ({ command, args, cwd: opts.cwd, code, stdout, stderr, timedOut: false, durationMs: 1 });
    if (base === 'java') return res('', 'openjdk version "17.0.9" 2023-10-17');
    if (args.includes('-v')) return res('Apache Maven 3.9.9');
    if (args.includes('help:effective-pom')) {
      const out = args.find((a) => a.startsWith('-Doutput='))!.slice('-Doutput='.length);
      if (this.effectivePom === undefined) return res('[ERROR] Non-resolvable parent POM', '', 1);
      writeFileSync(path.isAbsolute(out) ? out : path.join(opts.cwd ?? '.', out), this.effectivePom);
      return res('[INFO] BUILD SUCCESS');
    }
    return res('[INFO] BUILD SUCCESS');
  }
  get mavenGoals(): string[] { return this.calls.filter((c) => c.command === 'mvn').flatMap((c) => c.args.filter((a) => !a.startsWith('-'))); }
}

export interface Captured { io: CliIo; out: string[]; err: string[]; text(): string }
export function captureIo(cwd: string, env: Record<string, string | undefined> = {}, interactive = true): Captured {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, text: () => [...out, ...err].join('\n'), io: { out: (t) => out.push(t), err: (t) => err.push(t), env: { USER: 'tester', ...env }, cwd, interactive } };
}

type Answer = { text?: string; select?: RegExp | number; secret?: string; confirm?: boolean; cancel?: boolean };

/** Scripted prompter: every prompt must be expected; questions are recorded. */
export class ScriptedPrompter implements Prompter {
  asked: { kind: string; question: string; choices?: string[] }[] = [];
  constructor(private readonly answers: Answer[]) {}
  private next(kind: keyof Answer, question: string, choices?: string[]): Answer {
    this.asked.push({ kind, question, choices });
    const a = this.answers.shift();
    if (!a) throw new Error(`unexpected ${kind} prompt: ${question}`);
    if (a.cancel) throw new CancelledError();
    if (!(kind in a)) throw new Error(`expected ${Object.keys(a)[0]} but got ${kind} prompt: ${question}`);
    return a;
  }
  async text(q: string, o: { default?: string; validate?: (v: string) => string | undefined } = {}) {
    const v = this.next('text', q).text ?? o.default ?? '';
    const p = o.validate?.(v);
    if (p) throw new Error(`invalid scripted answer for ${q}: ${p}`);
    return v;
  }
  async select<T>(q: string, choices: Choice<T>[]) {
    const a = this.next('select', q, choices.map((c) => `${c.label}${c.disabled ? ` [disabled: ${c.disabled}]` : ''}`));
    const c = typeof a.select === 'number' ? choices[a.select] : choices.find((x) => (a.select as RegExp).test(x.label));
    if (!c) throw new Error(`no choice matches ${a.select} in ${q}: ${choices.map((x) => x.label).join(' | ')}`);
    if (c.disabled) throw new Error(`choice is disabled: ${c.disabled}`);
    return c.value;
  }
  async secret(q: string) { return this.next('secret', q).secret!; }
  async confirm(q: string) { return this.next('confirm', q).confirm!; }
  close() {}
  get remaining() { return this.answers.length; }
}

export function composeWith(runner: FakeRunner, extra: Partial<ComposeOptions> = {}) {
  return (o: ComposeOptions) => composeServices({ ...o, processRunner: runner, appRunner: { start: async () => ({ healthy: true, startupMs: 1, log: '' }) }, ...extra });
}

export function fakeHttp(seen: { url: string; headers: Record<string, string> }[], pages = [{ id: '1', title: 'Upgrade guide' }]): HttpClient {
  return async (url, init) => {
    seen.push({ url, headers: init.headers ?? {} });
    if (url.includes('/rest/api/content/search')) return { status: 200, text: JSON.stringify({ results: pages.map((p) => ({ ...p, version: { number: 1 }, body: { storage: { value: '<p>guide</p>' } } })), size: pages.length }) };
    if (url.endsWith('maven-metadata.xml')) return { status: 200, text: '<metadata><versioning><release>3.5.16</release><versions><version>3.4.13</version><version>3.5.16</version></versions></versioning></metadata>' };
    return { status: 404, text: '' };
  };
}
