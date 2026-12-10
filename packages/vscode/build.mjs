// Bundles the extension (CommonJS for the extension host) and the sbu CLI (for the terminal wizard).
import { build } from 'esbuild';
import { execSync } from 'node:child_process';
let rev = 'unknown';
try { rev = execSync('git rev-parse --short HEAD', { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim(); } catch { /* zip download */ }
const stamp = `${rev} ${new Date().toISOString().slice(0, 16).replace('T', ' ')}`;
const common = { bundle: true, platform: 'node', target: 'node20', sourcemap: true, logLevel: 'warning', define: { 'globalThis.__SBU_BUILD__': JSON.stringify(stamp) } };
await build({ ...common, entryPoints: ['dist/extension.js'], outfile: 'out/extension.js', format: 'cjs', external: ['vscode'] });
await build({ ...common, entryPoints: ['../cli/dist/src/bin/sbu.js'], outfile: 'out/sbu.mjs', format: 'esm', banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" } });
console.log(`bundled out/extension.js and out/sbu.mjs (build ${stamp})`);
