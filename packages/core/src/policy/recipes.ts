/** Helpers for policy recipe values. */

/** The recipes of a policy recipe value (one name or a comma-separated list). */
export function splitRecipes(recipe: string): string[] {
  return recipe.split(',').map((r) => r.trim()).filter(Boolean);
}

/**
 * Replacement for a recipe that `rewrite:discover` did not list, built only from recipes that it did list:
 * UpgradeSpringBoot_X_Y if present, else the newest UpgradeSpringBoot_X_* below Y plus the SpringBootProperties
 * recipes of the minors up to Y.
 */
export function recipeAlternative(discoverOutput: string, to: string): string | undefined {
  const [maj, minS] = to.split('.');
  const min = Number(minS);
  if (!maj || Number.isNaN(min)) return undefined;
  const ns = `org.openrewrite.java.spring.boot${maj}`;
  const found = new Set(discoverOutput.match(new RegExp(`${ns.replace(/\./g, '\\.')}\\.(?:UpgradeSpringBoot|SpringBootProperties)_${maj}_\\d+`, 'g')) ?? []);
  const upgrade = (m: number) => `${ns}.UpgradeSpringBoot_${maj}_${m}`;
  const props = (m: number) => `${ns}.SpringBootProperties_${maj}_${m}`;
  if (found.has(upgrade(min))) return upgrade(min);
  for (let m = min - 1; m >= 0; m--) {
    if (!found.has(upgrade(m))) continue;
    const extra: string[] = [];
    for (let k = m + 1; k <= min; k++) if (found.has(props(k))) extra.push(props(k));
    return [upgrade(m), ...extra].join(',');
  }
  return undefined;
}
