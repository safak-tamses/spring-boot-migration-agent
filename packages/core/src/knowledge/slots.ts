import type { PhaseId } from '../runbook/parse.js';

export type SlotId = 'PRECHECKS' | 'CHANGE_REQUEST' | 'ENT_LIB_PINS' | 'TOOLING_APPROVAL' | 'TRACING_STACK' | 'LOG_FORMAT' | 'SMOKE_SUITE' | 'PERF' | 'CONFIG_SERVER' | 'ENV_ORDER' | 'DOCS';
export type SlotRequirement = { kind: 'phase'; phase: PhaseId } | { kind: 'optional' } | { kind: 'conditional'; phase: PhaseId; when: 'enterprise' | 'tracing' | 'config-server' };

export interface SlotSpec { id: SlotId; usedBy: string; requirement: SlotRequirement; validate(content: unknown): string[] }

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const strList = (v: unknown) => Array.isArray(v) && v.every((x) => typeof x === 'string');

export const SLOT_SPECS: SlotSpec[] = [
  { id: 'PRECHECKS', usedBy: 'F0.7', requirement: { kind: 'phase', phase: 'F0' }, validate: (c) => isObj(c) && Array.isArray(c.items) && c.items.every((i) => isObj(i) && typeof i.id === 'string' && typeof i.text === 'string') ? [] : ['PRECHECKS needs {"items":[{"id","text"}]}'] },
  { id: 'CHANGE_REQUEST', usedBy: 'IN-09', requirement: { kind: 'optional' }, validate: (c) => isObj(c) && (c.pattern === undefined || typeof c.pattern === 'string') ? [] : ['CHANGE_REQUEST needs {"pattern"?, "value"?}'] },
  { id: 'ENT_LIB_PINS', usedBy: 'IN-08, F4.2', requirement: { kind: 'conditional', phase: 'F0', when: 'enterprise' }, validate: (c) => isObj(c) && (c.parent === undefined || isObj(c.parent)) && (c.libraries === undefined || isObj(c.libraries)) ? [] : ['ENT_LIB_PINS needs {"parent":{"ga","pins":{minor:version}},"libraries":{ga:{minor:version}}}'] },
  { id: 'TOOLING_APPROVAL', usedBy: 'F3', requirement: { kind: 'phase', phase: 'F3' }, validate: (c) => isObj(c) && typeof c.approvedBy === 'string' ? [] : ['TOOLING_APPROVAL needs {"approvedBy","reference"?}'] },
  { id: 'TRACING_STACK', usedBy: 'F4.5', requirement: { kind: 'conditional', phase: 'F4', when: 'tracing' }, validate: (c) => isObj(c) && (c.stack === 'brave' || c.stack === 'otel') ? [] : ['TRACING_STACK needs {"stack":"brave"|"otel","exporter"?,"propagation"?}'] },
  { id: 'LOG_FORMAT', usedBy: 'F6', requirement: { kind: 'optional' }, validate: (c) => isObj(c) ? [] : ['LOG_FORMAT must be an object'] },
  { id: 'SMOKE_SUITE', usedBy: 'F6.9', requirement: { kind: 'phase', phase: 'F6' }, validate: (c) => isObj(c) && (c.tests === undefined || strList(c.tests)) && (c.groups === undefined || strList(c.groups)) ? [] : ['SMOKE_SUITE needs {"tests"?:[pattern],"groups"?:[tag],"profile"?}'] },
  { id: 'PERF', usedBy: 'F6.11', requirement: { kind: 'optional' }, validate: (c) => isObj(c) ? [] : ['PERF must be an object with thresholds'] },
  { id: 'CONFIG_SERVER', usedBy: 'F7.3', requirement: { kind: 'conditional', phase: 'F7', when: 'config-server' }, validate: (c) => isObj(c) && typeof c.repository === 'string' ? [] : ['CONFIG_SERVER needs {"repository","owners":[]}'] },
  { id: 'ENV_ORDER', usedBy: 'IN-12, F7.5', requirement: { kind: 'phase', phase: 'F7' }, validate: (c) => isObj(c) && strList(c.environments) ? [] : ['ENV_ORDER needs {"environments":[...],"changeWindow"?,"rollbackPlan"?}'] },
  { id: 'DOCS', usedBy: 'F8.4', requirement: { kind: 'phase', phase: 'F8' }, validate: (c) => isObj(c) && Array.isArray(c.tasks) ? [] : ['DOCS needs {"tasks":[{"id","text"}]}'] },
];

export const SLOT_IDS = SLOT_SPECS.map((s) => s.id);
export function slotSpec(id: string): SlotSpec | undefined { return SLOT_SPECS.find((s) => s.id === id); }
