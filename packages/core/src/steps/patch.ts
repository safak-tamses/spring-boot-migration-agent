export interface PatchFile { path: string; added: number; removed: number; newFile: boolean; deleted: boolean; hunks: string[] }

export function parsePatch(text: string, normalizeLineEndings = true): PatchFile[] {
  const t = normalizeLineEndings ? text.replace(/\r\n/g, '\n').replace(/\r$/gm, '') : text;
  const files: PatchFile[] = [];
  let cur: PatchFile | undefined;
  let hunk: string[] = [];
  const flush = () => { if (cur && hunk.length) { cur.hunks.push(hunk.join('\n')); hunk = []; } };
  for (const line of t.split('\n')) {
    if (line.startsWith('diff --git ')) {
      flush();
      const m = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
      cur = { path: m?.[2] ?? line, added: 0, removed: 0, newFile: false, deleted: false, hunks: [] };
      files.push(cur);
      continue;
    }
    if (!cur) continue;
    if (line.startsWith('new file mode')) cur.newFile = true;
    else if (line.startsWith('deleted file mode')) cur.deleted = true;
    else if (line.startsWith('@@')) { flush(); hunk = []; }
    else if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('index ') || line.startsWith('similarity') || line.startsWith('rename ')) continue;
    else if (line.startsWith('+')) { cur.added++; hunk.push(line); }
    else if (line.startsWith('-')) { cur.removed++; hunk.push(line); }
  }
  flush();
  return files.sort((a, b) => a.path.localeCompare(b.path));
}

/** Semantic equality of two patches: same files and the same +/- lines (hunk offsets ignored). */
export function patchesEqual(a: string, b: string, normalizeLineEndings: boolean): { equal: boolean; onlyInDryRun: string[]; onlyInRun: string[]; differing: string[]; details: Record<string, { dryRunOnly: string[]; runOnly: string[] }> } {
  const pa = parsePatch(a, normalizeLineEndings);
  const pb = parsePatch(b, normalizeLineEndings);
  const ma = new Map(pa.map((f) => [f.path, f.hunks.join('\n').trimEnd()]));
  const mb = new Map(pb.map((f) => [f.path, f.hunks.join('\n').trimEnd()]));
  const onlyInDryRun = [...ma.keys()].filter((k) => !mb.has(k));
  const onlyInRun = [...mb.keys()].filter((k) => !ma.has(k));
  const differing = [...ma.keys()].filter((k) => mb.has(k) && ma.get(k) !== mb.get(k));
  // For diagnosis: changed lines present on one side only (first few per file).
  const details: Record<string, { dryRunOnly: string[]; runOnly: string[] }> = {};
  for (const k of differing) {
    const la = ma.get(k)!.split('\n').map((l) => l.trimEnd());
    const lb = mb.get(k)!.split('\n').map((l) => l.trimEnd());
    const sb = new Set(lb);
    const sa = new Set(la);
    details[k] = { dryRunOnly: la.filter((l) => !sb.has(l)).slice(0, 6), runOnly: lb.filter((l) => !sa.has(l)).slice(0, 6) };
  }
  return { equal: !onlyInDryRun.length && !onlyInRun.length && !differing.length, onlyInDryRun, onlyInRun, differing, details };
}

export function analyzePatch(text: string) {
  const files = parsePatch(text);
  const kind = (p: string) => p.endsWith('pom.xml') ? 'pom' : /src\/test\//.test(p) ? 'test' : /\.(java|kt)$/.test(p) ? 'source' : /\.(properties|ya?ml)$/.test(p) ? 'config' : 'other';
  const testRemovals = files.filter((f) => kind(f.path) === 'test' && (f.deleted || f.hunks.some((h) => /^-\s*@Test\b/m.test(h) || /^-.*\bassert/m.test(h))));
  const disabling = files.filter((f) => f.hunks.some((h) => /^\+\s*@(Disabled|Ignore)\b/m.test(h)));
  const offTopic = files.filter((f) => kind(f.path) === 'other' && !/^(\.mvn\/|mvnw)/.test(f.path));
  const pomDependencyEdits = files.filter((f) => kind(f.path) === 'pom').map((f) => ({ path: f.path, lines: f.hunks.join('\n').split('\n').filter((l) => /<(groupId|artifactId|version)>/.test(l)).length }));
  return {
    files: files.map((f) => ({ path: f.path, kind: kind(f.path), added: f.added, removed: f.removed, newFile: f.newFile, deleted: f.deleted })),
    totals: { files: files.length, added: files.reduce((s, f) => s + f.added, 0), removed: files.reduce((s, f) => s + f.removed, 0) },
    byKind: files.reduce<Record<string, number>>((acc, f) => { acc[kind(f.path)] = (acc[kind(f.path)] ?? 0) + 1; return acc; }, {}),
    risks: [...testRemovals.map((f) => `test weakening/removal in ${f.path} (R8)`), ...disabling.map((f) => `test disabled in ${f.path} (R8)`), ...offTopic.map((f) => `off-topic change: ${f.path}`)],
    pomDependencyEdits,
  };
}
