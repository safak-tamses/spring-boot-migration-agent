import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import type { Exec } from '../exec.js';
import { parsePatch } from './patch.js';

/**
 * Content comparison of an OpenRewrite dry-run patch with the applied run.
 *
 * Two diff tools can describe the same edit with different +/- lines (OpenRewrite's diff and git's diff align
 * repeated lines such as `<dependency>` differently), so comparing patch text gives false differences. The
 * authoritative check is: base file + dry-run patch == file after the run, for every file either side touched.
 */
export interface ContentComparison { equal: boolean; onlyInDryRun: string[]; onlyInRun: string[]; differing: string[]; unappliable: string[]; method: 'content' }

const norm = (s: string, eol: boolean) => (eol ? s.replace(/\r\n/g, '\n').replace(/\r/g, '\n') : s);

async function gitShow(exec: Exec, root: string, ref: string, file: string): Promise<string | undefined> {
  const r = await exec.run('git', ['show', `${ref}:${file}`], { cwd: root, timeoutMs: 60000 });
  return r.code === 0 ? r.stdout : undefined;
}

/**
 * @param base   git ref of the tree before the run (e.g. HEAD before rewrite:run, or <commit>^)
 * @param after  reads a file after the run (working tree, or a commit); undefined = file absent
 * @param changed files the run changed (git diff --name-only base..after)
 */
export async function compareByContent(exec: Exec, root: string, dryPatch: string, base: string, after: (file: string) => Promise<string | undefined>, changed: string[], normalizeLineEndings: boolean): Promise<ContentComparison> {
  const files = parsePatch(dryPatch, normalizeLineEndings);
  const inDry = new Set(files.map((f) => f.path));
  const out: ContentComparison = { equal: true, onlyInDryRun: [], onlyInRun: changed.filter((f) => !inDry.has(f)).sort(), differing: [], unappliable: [], method: 'content' };
  if (!files.length) { out.equal = !out.onlyInRun.length; return out; }
  const dir = mkdtempSync(path.join(tmpdir(), 'sbu-patch-'));
  try {
    for (const f of files) {
      const b = await gitShow(exec, root, base, f.path);
      if (b !== undefined) { mkdirSync(path.dirname(path.join(dir, f.path)), { recursive: true }); writeFileSync(path.join(dir, f.path), norm(b, normalizeLineEndings)); }
    }
    // OpenRewrite's "@@ … @@ <recipe name>" hunk suffixes are harmless for git apply; line endings are normalised.
    writeFileSync(path.join(dir, '.dry-run.patch'), norm(dryPatch, normalizeLineEndings));
    // A throwaway repository so that git apply works relative to this directory (never the project).
    // autocrlf/eol settings (Windows Git defaults to core.autocrlf=true) must not convert what git apply writes.
    const plain = ['-c', 'core.autocrlf=false', '-c', 'core.eol=lf', '-c', 'core.safecrlf=false', '-c', 'apply.whitespace=nowarn'];
    await exec.run('git', [...plain, 'init', '-q'], { cwd: dir, timeoutMs: 60000 });
    // --reject applies what it can and leaves <file>.rej for hunks that do not fit the base file.
    const applied = await exec.run('git', [...plain, 'apply', '-p1', '--whitespace=nowarn', '--reject', '.dry-run.patch'], { cwd: dir, timeoutMs: 60000 });
    for (const f of files) { try { readFileSync(path.join(dir, `${f.path}.rej`)); out.unappliable.push(f.path); } catch { /* applied cleanly */ } }
    // A patch git cannot parse at all leaves no .rej files: every file counts as not reproducible.
    if (applied.code !== 0 && !out.unappliable.length) out.unappliable.push(...files.map((f) => f.path));
    for (const f of files) {
      let expected: string | undefined;
      try { expected = f.deleted ? undefined : norm(readFileSync(path.join(dir, f.path), 'utf8'), normalizeLineEndings); } catch { expected = undefined; }
      const actual = await after(f.path);
      if (actual === undefined && expected === undefined) continue;
      if (actual === undefined) { out.onlyInDryRun.push(f.path); continue; }
      if (expected === undefined || norm(actual, normalizeLineEndings) !== expected) out.differing.push(f.path);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  out.differing = [...new Set([...out.differing, ...out.unappliable])].sort();
  out.equal = !out.onlyInDryRun.length && !out.onlyInRun.length && !out.differing.length;
  return out;
}
