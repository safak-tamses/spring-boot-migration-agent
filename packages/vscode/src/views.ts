import * as vscode from 'vscode';
import type { Controller } from './controller.js';

class Item extends vscode.TreeItem {
  constructor(label: string, opts: { description?: string; tooltip?: string; icon?: string; context?: string; command?: vscode.Command; children?: Item[] } = {}) {
    super(label, opts.children?.length ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.None);
    this.description = opts.description;
    this.tooltip = opts.tooltip;
    if (opts.icon) this.iconPath = new vscode.ThemeIcon(opts.icon);
    this.contextValue = opts.context;
    this.command = opts.command;
    this.children = opts.children;
  }
  children?: Item[];
}

const ICON: Record<string, string> = { Passed: 'pass', NotApplicable: 'circle-slash', Pending: 'circle-outline', Running: 'sync~spin', Blocked: 'error', Fixing: 'tools', Failed: 'close', Cancelled: 'debug-pause' };

abstract class Provider implements vscode.TreeDataProvider<Item> {
  private readonly emitter = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this.emitter.event;
  constructor(protected readonly c: Controller) { c.onDidChange(() => this.emitter.fire()); }
  getTreeItem(i: Item): Item { return i; }
  getChildren(i?: Item): Item[] { return i ? i.children ?? [] : this.roots(); }
  abstract roots(): Item[];
}

export class WorkProvider extends Provider {
  roots(): Item[] {
    const r = this.c.snapshot.report;
    if (!r) return [new Item(this.c.snapshot.error ?? 'Loading…', { icon: 'info' })];
    return r.phases.map((p) => new Item(`${p.key} ${p.title}`, {
      description: p.status, icon: ICON[p.status], tooltip: p.reason,
      children: [...p.steps.map((s) => new Item(`${s.id} ${s.title}`, { description: s.status, icon: ICON[s.status], tooltip: s.summary ?? s.reason })), ...p.gates.map((g) => new Item(g.id, { description: g.status, icon: g.status === 'Pass' ? 'pass-filled' : g.status === 'Fail' ? 'error' : 'circle-outline', tooltip: g.rationale }))],
    }));
  }
}

export class ActionsProvider extends Provider {
  roots(): Item[] {
    const a = this.c.snapshot.report?.developerActions ?? [];
    if (!a.length) return [new Item('No open developer actions', { icon: 'check' })];
    return a.map((x) => new Item(x.title, { description: `${x.phaseKey}${x.blocking ? ' · blocking' : ''}`, icon: x.blocking ? 'error' : 'info', tooltip: `${x.reason}\n\n${x.instruction}\n\nVerify: ${x.verification}`, command: x.location ? { title: 'Open', command: 'vscode.open', arguments: [this.c.file(x.location.split(':')[0]!)] } : undefined }));
  }
}

export class ApprovalsProvider extends Provider {
  roots(): Item[] {
    const pending = this.c.snapshot.approvals.filter((a) => a.status === 'pending');
    const decided = this.c.snapshot.approvals.filter((a) => a.status !== 'pending');
    const item = (a: (typeof pending)[number]) => new Item(a.title, { description: `${a.kind} · ${a.status}${a.decidedBy ? ` · ${a.decidedBy}` : ''}`, context: a.status, icon: a.status === 'pending' ? 'question' : a.status === 'approved' ? 'pass' : 'close', tooltip: `${a.id} · ${a.ref}${a.details ? `\n\n${a.details.slice(0, 1500)}` : ''}`, command: { title: 'Show', command: 'sbu.showApproval', arguments: [a.id] } });
    const items = pending.map(item);
    if (decided.length) items.push(new Item(`Decided (${decided.length})`, { icon: 'history', children: decided.map(item) }));
    return items.length ? items : [new Item('No approvals', { icon: 'check' })];
  }
}

export class KnowledgeProvider extends Provider {
  roots(): Item[] {
    const k = this.c.snapshot.knowledge;
    if (!k.length) return [new Item('No knowledge sources (knowledge/*.md or Confluence)', { icon: 'info' })];
    return k.map((s) => new Item(`${s.slot}${s.scope ? ` (${s.scope})` : ''}`, { description: s.state, icon: s.state === 'approved' ? 'pass' : s.state === 'invalid' ? 'warning' : 'book', tooltip: s.source, command: { title: 'Open', command: 'vscode.open', arguments: [this.c.file(s.source.split(':')[0]!)] } }));
  }
}
