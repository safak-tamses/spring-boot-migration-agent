// Bundles the extension (CommonJS for the extension host).
import { build } from 'esbuild';
import { execSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
let rev = `v${JSON.parse(readFileSync('package.json', 'utf8')).version}`;
try { rev = execSync('git rev-parse --short HEAD', { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim(); } catch { /* zip download */ }
const stamp = `${rev} ${new Date().toISOString().slice(0, 16).replace('T', ' ')}`;
const common = { bundle: true, platform: 'node', target: 'node20', sourcemap: true, logLevel: 'warning', define: { 'globalThis.__SBU_BUILD__': JSON.stringify(stamp) } };
await build({ ...common, entryPoints: ['dist/extension.js'], outfile: 'out/extension.js', format: 'cjs', external: ['vscode'] });
console.log(`bundled out/extension.js (build ${stamp})`);
