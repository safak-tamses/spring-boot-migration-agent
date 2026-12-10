import type { JumpFacts, PlanContext, PlannedChecklistItem } from '../planner/types.js';
import type { RunbookChecklistItem } from '../runbook/parse.js';
import { compareMinors } from '../util/version.js';

interface Detector { rules?: string[]; tech?: string[]; always?: boolean; manualEvidence?: boolean; note?: string }

/** Detector per checklist item: inventory rule ids and/or technologies. `always` items need manual/runtime evidence. */
export const CHECKLIST_DETECTORS: Record<string, Detector> = {
  'M30-01': { rules: ['javax-ee'] }, 'M30-02': { rules: ['security-legacy'], tech: ['security'] }, 'M30-03': { rules: ['spring-factories-autoconfig'], manualEvidence: true },
  'M30-04': { rules: ['property-renames-30'] }, 'M30-05': { rules: ['hibernate'], tech: ['hibernate'], manualEvidence: true }, 'M30-06': { rules: ['trailing-slash'], tech: ['web', 'webflux'], manualEvidence: true },
  'M30-07': { rules: ['constructor-binding'] }, 'M30-08': { rules: ['sleuth'], tech: ['sleuth'] }, 'M30-09': { rules: ['httpclient4'], tech: ['httpclient4'] },
  'M30-10': { tech: ['feign'] }, 'M30-11': { always: true, manualEvidence: true, note: 'log consumers must be checked at runtime' }, 'M30-12': { rules: ['handler-interceptor-adapter'] },
  'M30-13': { rules: ['httptrace'] }, 'M30-14': { tech: ['security'], manualEvidence: true },
  'M35-01': { rules: ['mockbean'] }, 'M35-02': { always: true, rules: ['parameter-name-discoverer'], manualEvidence: true, note: 'BOM-only build and -parameters need a clean build' },
  'M35-03': { rules: ['boot-loader'] }, 'M35-04': { rules: ['graceful-shutdown'], always: true, manualEvidence: true }, 'M35-05': { always: true, note: 'properties migrator report covers accumulated renames' },
  'M35-06': { tech: ['testcontainers'] },
  'M40-01': { rules: ['undertow'], tech: ['undertow'], always: true }, 'M40-02': { always: true, note: 'modular starters' }, 'M40-03': { always: true, note: 'package moves' },
  'M40-04': { rules: ['jackson'] }, 'M40-05': { rules: ['test-slices', 'mockbean'] }, 'M40-06': { rules: ['spring-batch'], tech: ['batch'], manualEvidence: true },
  'M40-07': { rules: ['spring-retry'], tech: ['retry'] }, 'M40-08': { rules: ['message-converters'] }, 'M40-09': { tech: ['hibernate'] },
  'M40-10': { rules: ['nullability'], tech: ['kotlin'] }, 'M40-11': { rules: ['persistence-props'] }, 'M40-12': { rules: ['elasticsearch-restclient'], tech: ['elasticsearch'] },
  'M40-13': { rules: ['launch-script'] }, 'M40-14': { tech: ['__enterprise'] }, 'M40-15': { always: true },
  'M41-01': { always: true }, 'M41-02': { rules: ['layertools'] }, 'M41-03': { tech: ['spring-cloud'] },
};

/** Does checklist range "3.0->3.5" cover jump "3.3->3.4"? */
export function checklistCovers(range: string, jump: JumpFacts): boolean {
  const [a, b] = range.split('->');
  if (!a || !b) return false;
  return compareMinors(jump.from, a) >= 0 && compareMinors(jump.to, b) <= 0 && compareMinors(jump.from, b) < 0;
}

export function planChecklist(ctx: PlanContext, jump: JumpFacts, items: RunbookChecklistItem[]): PlannedChecklistItem[] {
  const tech = new Set(ctx.facts.technologies);
  if (ctx.facts.enterpriseParent) tech.add('__enterprise');
  return items.filter((i) => checklistCovers(i.jump, jump)).map((i) => {
    const d = CHECKLIST_DETECTORS[i.id] ?? {};
    const count = (d.rules ?? []).reduce((s, r) => s + (ctx.facts.findings[r] ?? 0), 0);
    const techHit = (d.tech ?? []).some((t) => tech.has(t));
    const applicable = !!d.always || count > 0 || techHit;
    const reason = applicable ? (count === 0 && (d.always || techHit) ? `initial findings: 0; ${d.note ?? 'manual smoke/runtime evidence required'}` : undefined) : `no ${[...(d.rules ?? []), ...(d.tech ?? [])].join('/') || 'matching'} usage detected`;
    return { id: i.id, severity: i.severity, topic: i.topic, applicable, reason, initialFindings: count, rules: d.rules ?? [], manualEvidence: !!d.manualEvidence || (applicable && count === 0) };
  });
}
