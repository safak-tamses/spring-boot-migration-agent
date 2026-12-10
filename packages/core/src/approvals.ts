import { SbuError } from './errors.js';
import type { NodeFileSystem } from './util/fs.js';
import { shortId } from './util/hash.js';
import { redact } from './util/redact.js';

export type ApprovalKind = 'inputs' | 'plan' | 'knowledge' | 'patch' | 'model-patch' | 'manual' | 'evidence' | 'review' | 'followup' | 'docs' | 'prechecks' | 'jdk' | 'flags' | 'exception';
export type ApprovalStatus = 'pending' | 'approved' | 'rejected';
export interface RequiredField { name: string; description: string; pattern?: string }
export interface Approval {
  id: string;
  kind: ApprovalKind;
  ref: string;
  title: string;
  details?: string;
  required?: RequiredField[];
  fingerprint: string;
  status: ApprovalStatus;
  requestedAt: string;
  decidedAt?: string;
  decidedBy?: string;
  note?: string;
  data?: Record<string, string>;
  /** Earlier decisions of a request that was reopened (audit trail). */
  history?: { status: ApprovalStatus; decidedAt?: string; decidedBy?: string; note?: string; reopenedAt: string; reopenedBy: string }[];
}
export interface ApprovalRequest { kind: ApprovalKind; ref: string; title: string; details?: string; required?: RequiredField[]; fingerprint?: string }

export const APPROVALS_FILE = '.spring-upgrade/approvals.json';

/** Human decisions. Nothing in the engine, CLI or wizard approves on the user's behalf. */
export class ApprovalStore {
  private items: Approval[] = [];
  private constructor(private readonly fs: NodeFileSystem, private readonly now: () => Date) {}

  static async open(fs: NodeFileSystem, now: () => Date = () => new Date()): Promise<ApprovalStore> {
    const s = new ApprovalStore(fs, now);
    s.items = (await fs.readJson<{ approvals: Approval[] }>(APPROVALS_FILE))?.approvals ?? [];
    return s;
  }

  async reload(): Promise<void> { this.items = (await this.fs.readJson<{ approvals: Approval[] }>(APPROVALS_FILE))?.approvals ?? []; }

  list(filter: { status?: ApprovalStatus; kind?: ApprovalKind; refPrefix?: string } = {}): Approval[] {
    return this.items.filter((a) => (!filter.status || a.status === filter.status) && (!filter.kind || a.kind === filter.kind) && (!filter.refPrefix || a.ref.startsWith(filter.refPrefix)));
  }

  get(id: string): Approval | undefined { return this.items.find((a) => a.id === id); }

  find(ref: string, fingerprint = ''): Approval | undefined { return this.items.find((a) => a.id === shortId(ref, fingerprint)); }

  /** Idempotent: the same ref+fingerprint returns the existing record (pending or decided). */
  async request(req: ApprovalRequest): Promise<Approval> {
    const fingerprint = req.fingerprint ?? '';
    const id = shortId(req.ref, fingerprint);
    const existing = this.get(id);
    if (existing) return existing;
    const a: Approval = { id, kind: req.kind, ref: req.ref, title: redact(req.title), details: req.details === undefined ? undefined : redact(req.details), required: req.required, fingerprint, status: 'pending', requestedAt: this.now().toISOString() };
    this.items.push(a);
    await this.save();
    return a;
  }

  async decide(id: string, decision: 'approved' | 'rejected', opts: { by: string; note?: string; data?: Record<string, string> }): Promise<Approval> {
    const a = this.get(id);
    if (!a) throw new SbuError('NOT_FOUND', `approval ${id} not found`);
    if (!opts.by.trim()) throw new SbuError('INPUT_INVALID', 'a decider identity is required');
    if (decision === 'approved') {
      for (const f of a.required ?? []) {
        const v = opts.data?.[f.name];
        if (!v || !v.trim()) throw new SbuError('INPUT_INVALID', `approval ${id} requires field "${f.name}": ${f.description}`);
        if (f.pattern && !new RegExp(f.pattern).test(v)) throw new SbuError('INPUT_INVALID', `field "${f.name}" does not match ${f.pattern}`);
      }
    }
    if (decision === 'rejected' && !opts.note?.trim()) throw new SbuError('INPUT_INVALID', 'a rejection needs a note explaining why');
    a.status = decision;
    a.decidedAt = this.now().toISOString();
    a.decidedBy = opts.by;
    a.note = opts.note === undefined ? undefined : redact(opts.note);
    a.data = opts.data ? Object.fromEntries(Object.entries(opts.data).map(([k, v]) => [k, redact(v)])) : undefined;
    await this.save();
    return a;
  }

  /** Ask a rejected request again (the rejection stays in its history); the step that needs it re-runs. */
  async reopen(id: string, by: string): Promise<Approval> {
    const a = this.get(id);
    if (!a) throw new SbuError('NOT_FOUND', `approval ${id} not found`);
    if (a.status !== 'rejected') throw new SbuError('STATE', `only a rejected request can be reopened (${id} is ${a.status})`);
    if (!by.trim()) throw new SbuError('INPUT_INVALID', 'a decider identity is required');
    a.history = [...(a.history ?? []), { status: a.status, decidedAt: a.decidedAt, decidedBy: a.decidedBy, note: a.note, reopenedAt: this.now().toISOString(), reopenedBy: by }];
    a.status = 'pending';
    a.decidedAt = undefined; a.decidedBy = undefined; a.note = undefined; a.data = undefined;
    await this.save();
    return a;
  }

  /** Remove pending/decided approvals under a ref prefix (phase restart). */
  async archive(refPrefix: string): Promise<void> {
    this.items = this.items.filter((a) => !a.ref.startsWith(refPrefix));
    await this.save();
  }

  private async save(): Promise<void> { await this.fs.writeJson(APPROVALS_FILE, { approvals: this.items }); }
}
