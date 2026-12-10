// Bundles the extension (CommonJS for the extension host) and the sbu CLI (for the terminal wizard).
import { build } from 'esbuild';
const common = { bundle: true, platform: 'node', target: 'node20', sourcemap: true, logLevel: 'warning' };
await build({ ...common, entryPoints: ['dist/extension.js'], outfile: 'out/extension.js', format: 'cjs', external: ['vscode'] });
await build({ ...common, entryPoints: ['../cli/dist/src/bin/sbu.js'], outfile: 'out/sbu.mjs', format: 'esm', banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" } });
console.log('bundled out/extension.js and out/sbu.mjs');
