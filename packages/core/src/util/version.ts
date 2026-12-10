/** Version helpers for Boot minors ("3.5") and exact versions ("3.5.4", "2025.0.0", "1.2.3-RC1"). */

export function minorOf(version: string): string {
  const m = /^(\d+)\.(\d+)/.exec(version.trim());
  return m ? `${m[1]}.${m[2]}` : version.trim();
}

export function isExactVersion(v: string): boolean {
  const s = v.trim();
  if (!s) return false;
  if (/^(LATEST|RELEASE)$/i.test(s)) return false;
  if (/[[\]()]/.test(s) || s.includes(',')) return false;
  if (/SNAPSHOT/i.test(s)) return false;
  if (s.includes('${')) return false;
  return /^\d+(\.\d+)*([.-][A-Za-z0-9]+)*$/.test(s);
}

export function isDynamicVersion(v: string): boolean {
  const s = v.trim();
  return /^(LATEST|RELEASE)$/i.test(s) || /[[\]()]/.test(s) || /SNAPSHOT/i.test(s);
}

function parts(v: string): (number | string)[] {
  return v.split(/[.-]/).map((p) => (/^\d+$/.test(p) ? Number(p) : p.toLowerCase()));
}

const QUALIFIER_RANK: Record<string, number> = { snapshot: 0, m: 1, milestone: 1, rc: 2, cr: 2, ga: 3, final: 3, release: 3 };

function qualifierRank(q: string): number {
  const name = q.replace(/\d+$/, '');
  return QUALIFIER_RANK[name] ?? 3;
}

export function compareVersions(a: string, b: string): number {
  const pa = parts(a);
  const pb = parts(b);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const x = pa[i];
    const y = pb[i];
    if (x === undefined && y === undefined) return 0;
    if (x === undefined) return typeof y === 'string' ? qualifierRank(y) >= 3 ? 0 : 1 : -1;
    if (y === undefined) return typeof x === 'string' ? qualifierRank(x) >= 3 ? 0 : -1 : 1;
    if (typeof x === 'number' && typeof y === 'number') {
      if (x !== y) return x < y ? -1 : 1;
      continue;
    }
    if (typeof x === 'number') return 1;
    if (typeof y === 'number') return -1;
    const rx = qualifierRank(x);
    const ry = qualifierRank(y);
    if (rx !== ry) return rx < ry ? -1 : 1;
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

export function compareMinors(a: string, b: string): number {
  return compareVersions(minorOf(a), minorOf(b));
}

export function jumpKey(from: string, to: string): string {
  return `${minorOf(from)}->${minorOf(to)}`;
}
