import { SbuError } from '../errors.js';
import type { Exec } from '../exec.js';
import { RUNTIME_DIR } from './paths.js';

export const IDENTITY_MISSING = 'git user.name and user.email are not set: the agent commits as you';

export interface CommitInfo { sha: string; subject: string; kind?: string; step?: string }

/** Git boundary. No push, no stash, no PR: those stay with the developer (R12). */
export class GitOps {
  constructor(private readonly exec: Exec, private readonly root: string) {}

  private async gitRaw(args: string[], allowFail = false): Promise<string> {
    const r = await this.exec.run('git', args, { cwd: this.root, timeoutMs: 120000 });
    if (r.code !== 0 && !allowFail) throw new SbuError('GIT', `git ${args[0]} failed: ${(r.stderr || r.stdout).trim().split('\n').slice(-3).join(' ')}`);
    return r.stdout;
  }

  private async git(args: string[], allowFail = false): Promise<string> { return (await this.gitRaw(args, allowFail)).trim(); }

  async isRepo(): Promise<boolean> {
    const r = await this.exec.run('git', ['rev-parse', '--is-inside-work-tree'], { cwd: this.root });
    return r.code === 0 && r.stdout.trim() === 'true';
  }

  async currentBranch(): Promise<string | undefined> {
    const b = await this.git(['rev-parse', '--abbrev-ref', 'HEAD'], true);
    return b && b !== 'HEAD' ? b : undefined;
  }

  async head(): Promise<string> { return this.git(['rev-parse', 'HEAD']); }

  /** The developer's git identity (user.name and user.email from the repository or global config), if both are set. */
  async identity(): Promise<{ name: string; email: string } | undefined> {
    const name = await this.git(['config', '--get', 'user.name'], true);
    const email = await this.git(['config', '--get', 'user.email'], true);
    return name && email ? { name, email } : undefined;
  }

  /** Local branch names, sorted. */
  async localBranches(): Promise<string[]> {
    const out = await this.git(['for-each-ref', '--format=%(refname:short)', 'refs/heads'], true);
    return (out ?? '').split('\n').map((l) => l.trim()).filter(Boolean).sort();
  }

  async branchExists(name: string): Promise<boolean> {
    const r = await this.exec.run('git', ['show-ref', '--verify', '--quiet', `refs/heads/${name}`], { cwd: this.root });
    return r.code === 0;
  }

  /** Dirty paths, excluding build output (target/) and, optionally, the runtime directory. */
  async dirty(opts: { includeRuntime?: boolean } = {}): Promise<string[]> {
    const out = await this.gitRaw(['status', '--porcelain', '--untracked-files=all']);
    return out.split('\n').filter(Boolean).map((l) => l.slice(3).replace(/^"|"$/g, '').split(' -> ').pop()!)
      .filter((p) => !/(^|\/)target\//.test(p))
      .filter((p) => opts.includeRuntime || !(p === RUNTIME_DIR || p.startsWith(`${RUNTIME_DIR}/`)));
  }

  /** `force` drops local edits of tracked files: only for callers that checked that just agent runtime files changed. */
  async checkout(branch: string, opts: { force?: boolean } = {}): Promise<void> { await this.git(['checkout', '-q', ...(opts.force ? ['-f'] : []), branch]); }
  async renameBranch(from: string, to: string): Promise<void> { await this.git(['branch', '-m', from, to]); }
  async createBranch(name: string, from: string): Promise<void> { await this.git(['checkout', '-q', '-b', name, from]); }
  async branchAt(name: string, sha: string): Promise<void> { await this.git(['branch', '-f', name, sha]); }

  async commit(paths: string[] | 'all', message: string): Promise<string | undefined> {
    if (paths === 'all') await this.add(['.', ':(exclude,glob)**/target/**', `:(exclude,glob)${RUNTIME_DIR}/**`]);
    else {
      // Paths the repository ignores (e.g. a project .gitignore that lists .spring-upgrade/) are not forced in:
      // they stay local evidence and the commit covers the rest.
      const tracked: string[] = [];
      for (const p of paths) if (!(await this.ignored(p))) tracked.push(p);
      if (tracked.length) await this.add(tracked);
    }
    const staged = await this.git(['diff', '--cached', '--name-only']);
    if (!staged) return undefined;
    // The developer is author and committer (company servers accept only pushes of one's own commits);
    // no signing prompts or local hooks may block these checkpoints.
    if (!(await this.identity())) throw new SbuError('GIT', IDENTITY_MISSING);
    await this.git(['-c', 'commit.gpgsign=false', '-c', 'core.safecrlf=false', 'commit', '-q', '--no-verify', '--no-gpg-sign', '-m', message]);
    return this.head();
  }

  /**
   * git add -A for pathspecs. When a pathspec (even an exclude) names an ignored directory, git still stages
   * everything else but exits 1 with "paths are ignored by one of your .gitignore files"; that case is not an error.
   */
  private async add(pathspecs: string[]): Promise<void> {
    const r = await this.exec.run('git', ['-c', 'advice.addIgnoredFile=false', '-c', 'core.safecrlf=false', 'add', '-A', '--', ...pathspecs], { cwd: this.root, timeoutMs: 120000 });
    if (r.code === 0) return;
    const out = `${r.stderr}\n${r.stdout}`;
    if (/ignored by one of your \.gitignore files/i.test(out) && !/^(fatal|error):/im.test(out)) return;
    throw new SbuError('GIT', `git add failed: ${out.trim().split('\n').slice(-3).join(' ')}`);
  }

  /** True when git ignores the path and it has no tracked content (git add would refuse it). */
  async ignored(rel: string): Promise<boolean> {
    const r = await this.exec.run('git', ['check-ignore', '-q', '--', rel], { cwd: this.root });
    if (r.code !== 0) return false;
    const tracked = await this.gitRaw(['ls-files', '--', rel], true);
    return !tracked.trim();
  }

  async resetHard(sha: string): Promise<void> { await this.git(['reset', '-q', '--hard', sha]); }
  async cleanUntracked(paths: string[]): Promise<void> { if (paths.length) await this.git(['clean', '-fdq', '--', ...paths]); }
  async restore(paths: string[]): Promise<void> { if (paths.length) await this.git(['checkout', '-q', 'HEAD', '--', ...paths], true); }

  async diff(from?: string, paths: string[] = []): Promise<string> {
    return this.git(['diff', '--no-color', '--no-ext-diff', ...(from ? [from] : []), '--', ...(paths.length ? paths : ['.', ':(exclude).spring-upgrade/**'])]);
  }

  async commitsSince(sha: string): Promise<CommitInfo[]> {
    const out = await this.git(['log', '--format=%H%x1f%s%x1f%b%x1e', `${sha}..HEAD`], true);
    return out.split('\x1e').map((s) => s.trim()).filter(Boolean).map((rec) => {
      const [hash, subject, body] = rec.split('\x1f');
      return { sha: hash!, subject: subject ?? '', kind: /Sbu-Kind:\s*(\w+)/.exec(body ?? '')?.[1], step: /Sbu-Step:\s*([\w.]+)/.exec(body ?? '')?.[1] };
    }).reverse();
  }

  async treeHash(): Promise<string> { return this.git(['rev-parse', 'HEAD^{tree}']); }

  async changedFiles(from: string): Promise<string[]> {
    return (await this.git(['diff', '--name-only', from, 'HEAD', '--', '.', `:(exclude,glob)${RUNTIME_DIR}/**`])).split('\n').filter(Boolean);
  }
}

/** Commit message of an agent commit; `prefix` is the work item (COMPASS-1234) company hooks require first. */
export function commitMessage(key: string, step: string | undefined, kind: string, summary: string, extra: Record<string, string> = {}, prefix?: string): string {
  const trailers = [`Sbu-Kind: ${kind}`, ...(step ? [`Sbu-Step: ${step}`] : []), `Sbu-Phase: ${key}`, ...Object.entries(extra).map(([k, v]) => `${k}: ${v}`)];
  const subject = `${prefix ? `${prefix} ` : ''}sbu(${key}): ${kind}${step ? ` ${step}` : ''} ${summary}`;
  return subject.slice(0, 120) + `\n\n${trailers.join('\n')}\n`;
}
