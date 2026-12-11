import { promises as fsp, existsSync, readFileSync } from 'node:fs';
import * as path from 'node:path';

const SKIP_DIRS = new Set(['.git', 'node_modules', 'target', '.spring-upgrade', '.idea', '.vscode', 'build', 'dist', '.mvn']);

/** Filesystem rooted at the project; every path is project-relative and may not escape the root. */
export class NodeFileSystem {
  readonly root: string;
  constructor(root: string) { this.root = path.resolve(root); }

  abs(rel: string): string {
    const p = path.resolve(this.root, rel);
    if (p !== this.root && !p.startsWith(this.root + path.sep)) throw new Error(`path escapes project root: ${rel}`);
    return p;
  }

  rel(abs: string): string { return path.relative(this.root, abs).split(path.sep).join('/'); }

  exists(rel: string): boolean { return existsSync(this.abs(rel)); }

  readSync(rel: string): string { return readFileSync(this.abs(rel), 'utf8'); }

  async read(rel: string): Promise<string> { return fsp.readFile(this.abs(rel), 'utf8'); }

  async readOptional(rel: string): Promise<string | undefined> {
    try { return await this.read(rel); } catch { return undefined; }
  }

  async readJson<T>(rel: string): Promise<T | undefined> {
    const text = await this.readOptional(rel);
    return text === undefined ? undefined : (JSON.parse(text) as T);
  }

  async write(rel: string, content: string): Promise<void> {
    const p = this.abs(rel);
    await fsp.mkdir(path.dirname(p), { recursive: true });
    const tmp = `${p}.${process.pid}.tmp`;
    await fsp.writeFile(tmp, content, 'utf8');
    // Windows: replacing a file another process has open (VS Code watcher, antivirus, indexer) fails with
    // EPERM/EACCES/EBUSY for a moment. Retry with backoff; as a last resort overwrite in place.
    for (let i = 0; ; i++) {
      try { await fsp.rename(tmp, p); return; } catch (e) {
        const code = (e as NodeJS.ErrnoException).code ?? '';
        if (!['EPERM', 'EACCES', 'EBUSY'].includes(code)) { await fsp.rm(tmp, { force: true }); throw e; }
        if (i >= 8) break;
        await new Promise((r) => setTimeout(r, 50 * 2 ** Math.min(i, 5)));
      }
    }
    try { await fsp.writeFile(p, content, 'utf8'); } finally { await fsp.rm(tmp, { force: true }).catch(() => undefined); }
  }

  async writeJson(rel: string, value: unknown): Promise<void> {
    await this.write(rel, JSON.stringify(value, null, 2) + '\n');
  }

  async remove(rel: string): Promise<void> { await fsp.rm(this.abs(rel), { recursive: true, force: true }); }

  async mkdir(rel: string): Promise<void> { await fsp.mkdir(this.abs(rel), { recursive: true }); }

  async list(rel: string): Promise<string[]> {
    try { return (await fsp.readdir(this.abs(rel))).sort(); } catch { return []; }
  }

  /** Walk project files (skipping build/VCS dirs), returning sorted relative paths. */
  async walk(filter: (rel: string) => boolean = () => true, opts: { includeTarget?: boolean } = {}): Promise<string[]> {
    const out: string[] = [];
    const visit = async (dir: string): Promise<void> => {
      let entries: import('node:fs').Dirent[];
      try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch { return; }
      for (const e of entries) {
        const full = path.join(dir, e.name);
        if (e.isDirectory()) {
          if (SKIP_DIRS.has(e.name) && !(opts.includeTarget && e.name === 'target')) continue;
          await visit(full);
        } else if (e.isFile()) {
          const rel = this.rel(full);
          if (filter(rel)) out.push(rel);
        }
      }
    };
    await visit(this.root);
    return out.sort();
  }
}
