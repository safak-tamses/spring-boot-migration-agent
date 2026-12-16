/** Smoke-suite selection (SMOKE_SUITE slot): test names for -Dtest, kept within a safe command-line length. */

/** Longest -Dtest/-Dit.test value kept as a list of names; Windows cmd.exe refuses command lines over 8191 chars. */
export const SMOKE_ARG_LIMIT = 2500;

/** Surefire pattern that covers a smoke test class by its suffix (`*IntegrationTest`, `*IT`), else the name itself. */
export function smokePattern(name: string): string {
  const m = /(Smoke|Health|ContextLoads|Sanity|Application|Integration)(Tests?|IT|ITCase)$/.exec(name) ?? /(ITCase|IT)$/.exec(name);
  return m ? `*${m[0]}` : name;
}

/**
 * Test selection for the smoke run. A short list is passed as is; a long one is widened to suffix patterns
 * (a superset: more tests run, never fewer); if that is still too long, the whole suite runs.
 */
export function smokeSelection(tests: string[] | undefined): { tests?: string[]; mode: 'list' | 'patterns' | 'all' } {
  if (!tests?.length) return { mode: 'all' };
  if (tests.join(',').length <= SMOKE_ARG_LIMIT) return { tests, mode: 'list' };
  const patterns = [...new Set(tests.map(smokePattern))].sort();
  return patterns.join(',').length <= SMOKE_ARG_LIMIT ? { tests: patterns, mode: 'patterns' } : { mode: 'all' };
}
