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
    const dest = this.fs.abs(`${PATHS.archive}/${key.replace('/', '-')}-${label}`);
    await promises.mkdir(this.fs.abs(PATHS.archive), { recursive: true });
    await promises.rename(this.fs.abs(src), dest);
  }
}
