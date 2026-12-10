// Runs compiled tests on Node 20+ (node --test globs need Node 21+).
import { readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import * as path from 'node:path';

const dirs = ['packages/core/dist/test', 'packages/cli/dist/test'];
const files = dirs.flatMap((d) => readdirSync(d, { recursive: true }).map(String).filter((f) => f.endsWith('.test.js')).map((f) => path.join(d, f))).sort();
const r = spawnSync(process.execPath, ['--test', ...files], { stdio: 'inherit' });
process.exit(r.status ?? 1);
