import type { NodeFileSystem } from '../util/fs.js';
import { redact } from '../util/redact.js';
import { evidenceDir, PATHS } from './paths.js';
import type { StepResult } from './types.js';

/** Machine-readable evidence per step (R6). Raw logs go to .spring-upgrade/logs (not committed by default). */
export class EvidenceStore {
  constructor(private readonly fs: NodeFileSystem) {}

  dir(key: string, step?: string): string { return evidenceDir(key, step); }

  async writeArtifact(key: string, step: string, name: string, value: unknown): Promise<string> {
    const rel = `${evidenceDir(key, step)}/${name}`;
    if (typeof value === 'string') await this.fs.write(rel, redact(value));
    else await this.fs.write(rel, redact(JSON.stringify(value, null, 2)) + '\n');
    return rel;
  }

  async writeLog(key: string, step: string, name: string, text: string): Promise<string> {
    const rel = `${PATHS.logs}/${key}/${step}-${name}`;
    await this.fs.write(rel, redact(text));
    return rel;
  }

  async clearStep(key: string, step: string): Promise<void> { await this.fs.remove(evidenceDir(key, step)); }

  async writeResult(r: StepResult): Promise<void> { await this.writeArtifact(r.phaseKey, r.id, 'result.json', r); }

  async result(key: string, step: string): Promise<StepResult | undefined> {
    return this.fs.readJson<StepResult>(`${evidenceDir(key, step)}/result.json`);
  }

  async artifact<T>(key: string, step: string, name: string): Promise<T | undefined> {
    return this.fs.readJson<T>(`${evidenceDir(key, step)}/${name}`);
  }

  async artifacts(key: string, step: string): Promise<string[]> {
    return (await this.fs.list(evidenceDir(key, step))).filter((f) => f !== 'result.json');
  }

  async latestGate(key: string): Promise<{ attempt: number; results: unknown } | undefined> {
    const files = (await this.fs.list(evidenceDir(key))).filter((f) => /^gate-\d+\.json$/.test(f)).sort((a, b) => Number(a.slice(5, -5)) - Number(b.slice(5, -5)));
    const last = files[files.length - 1];
    return last ? this.fs.readJson(`${evidenceDir(key)}/${last}`) : undefined;
  }

  async archive(key: string, label: string): Promise<void> {
    const src = evidenceDir(key);
    if (!this.fs.exists(src)) return;
    const { promises } = await import('node:fs');
    await promises.mkdir(this.fs.abs(PATHS.archive), { recursive: true });
    // Never reuse an archive folder (an earlier attempt or start-over may have produced the same label).
    const base = `${PATHS.archive}/${key.replace('/', '-')}-${label}`;
    let rel = base;
    for (let n = 2; this.fs.exists(rel); n++) rel = `${base}-${n}`;
    const from = this.fs.abs(src);
    const dest = this.fs.abs(rel);
    // Windows: rename fails with EPERM/EBUSY while a scanner or editor holds a handle; retry, then copy + remove.
    for (let i = 0; i < 5; i++) {
      try { await promises.rename(from, dest); return; } catch (e) {
        const code = (e as NodeJS.ErrnoException).code;
        if (!['EPERM', 'EBUSY', 'EACCES', 'ENOTEMPTY', 'EEXIST'].includes(code ?? '')) throw e;
        await new Promise((r) => setTimeout(r, 200 * (i + 1)));
      }
    }
    await promises.cp(from, dest, { recursive: true });
    try { await promises.rm(from, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* copy is the archive; leftovers are overwritten by the next attempt */ }
  }
}
