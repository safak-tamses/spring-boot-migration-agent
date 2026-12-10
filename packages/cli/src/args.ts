export type OptType = 'string' | 'boolean' | 'list';
export interface OptSpec { name: string; type: OptType; alias?: string; description: string; valueName?: string }
export interface ParsedArgs { options: Record<string, string | boolean | string[] | undefined>; positionals: string[]; errors: string[] }

/** --x value, --x=value, --no-x, repeated list options, -a aliases and positionals. */
export function parseArgs(argv: string[], specs: OptSpec[]): ParsedArgs {
  const options: ParsedArgs['options'] = {};
  const positionals: string[] = [];
  const errors: string[] = [];
  const byName = new Map(specs.map((s) => [s.name, s]));
  const byAlias = new Map(specs.filter((s) => s.alias).map((s) => [s.alias!, s]));
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === '--') { positionals.push(...argv.slice(i + 1)); break; }
    if (a.startsWith('--')) {
      let name = a.slice(2);
      let inline: string | undefined;
      const eq = name.indexOf('=');
      if (eq >= 0) { inline = name.slice(eq + 1); name = name.slice(0, eq); }
      let spec = byName.get(name);
      if (!spec && name.startsWith('no-') && byName.get(name.slice(3))?.type === 'boolean') { options[name.slice(3)] = false; continue; }
      if (!spec) { errors.push(`unknown option --${name}`); continue; }
      if (spec.type === 'boolean') { options[spec.name] = inline === undefined ? true : !/^(false|0|no)$/i.test(inline); continue; }
      const value = inline ?? argv[++i];
      if (value === undefined) { errors.push(`--${name} needs a value`); continue; }
      if (spec.type === 'list') options[spec.name] = [...((options[spec.name] as string[]) ?? []), value];
      else options[spec.name] = value;
      spec = undefined;
    } else if (a.startsWith('-') && a.length === 2) {
      const spec = byAlias.get(a.slice(1));
      if (!spec) { errors.push(`unknown option ${a}`); continue; }
      if (spec.type === 'boolean') options[spec.name] = true;
      else { const v = argv[++i]; if (v === undefined) errors.push(`${a} needs a value`); else options[spec.name] = spec.type === 'list' ? [...((options[spec.name] as string[]) ?? []), v] : v; }
    } else positionals.push(a);
  }
  return { options, positionals, errors };
}

export function optionHelp(specs: OptSpec[]): string {
  return specs.map((s) => `  ${s.alias ? `-${s.alias}, ` : '    '}--${s.name}${s.type === 'boolean' ? '' : ` <${s.valueName ?? 'value'}>`}`.padEnd(34) + s.description).join('\n');
}
