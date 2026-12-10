import { PomFile, ga } from './pom-file.js';

/**
 * Exclusions for unwanted transitive artifacts (e.g. javax EE APIs on a Jakarta platform, D4): find the direct
 * dependencies whose resolved subtree contains the artifact and add an <exclusion> to their declaration.
 */
interface TreeNode { groupId?: string; artifactId?: string; children?: TreeNode[] }

export interface ExclusionPlan { add: { direct: string; exclude: string }[]; notFixable: { ga: string; reason: string }[] }

const gaOf = (n: TreeNode) => `${n.groupId}:${n.artifactId}`;
const contains = (n: TreeNode, target: string): boolean => (n.children ?? []).some((c) => gaOf(c) === target || contains(c, target));

export function planExclusions(pom: PomFile, tree: TreeNode, targets: string[]): ExclusionPlan {
  const out: ExclusionPlan = { add: [], notFixable: [] };
  const declared = new Set(pom.dependencies('dependencies').map(ga));
  for (const t of [...new Set(targets)]) {
    const direct = (tree.children ?? []).filter((d) => gaOf(d) !== t && contains(d, t)).map(gaOf);
    if ((tree.children ?? []).some((d) => gaOf(d) === t)) { out.notFixable.push({ ga: t, reason: 'declared directly in the POM (remove or replace it instead of excluding)' }); continue; }
    if (!direct.length) { out.notFixable.push({ ga: t, reason: 'not found in the dependency tree' }); continue; }
    for (const d of direct) {
      if (!declared.has(d)) { out.notFixable.push({ ga: t, reason: `comes through ${d}, which is inherited (not declared in this POM)` }); continue; }
      out.add.push({ direct: d, exclude: t });
    }
  }
  return out;
}

export function applyExclusions(pom: PomFile, add: { direct: string; exclude: string }[]): PomFile {
  let cur = pom;
  for (const a of add) {
    const [g, art] = a.direct.split(':') as [string, string];
    const [xg, xa] = a.exclude.split(':') as [string, string];
    const dep = cur.findDependency(g, art, 'dependencies');
    if (!dep) continue;
    const exclusions = dep.el.children.find((c) => c.name === 'exclusions');
    if (exclusions?.children.some((x) => x.children.find((c) => c.name === 'groupId')?.text === xg && x.children.find((c) => c.name === 'artifactId')?.text === xa)) continue;
    const one = `<exclusion>\n    <groupId>${xg}</groupId>\n    <artifactId>${xa}</artifactId>\n</exclusion>`;
    cur = exclusions ? cur.appendChild(exclusions, one) : cur.appendChild(dep.el, `<exclusions>\n    ${one.split('\n').join('\n    ')}\n</exclusions>`);
  }
  return cur;
}
