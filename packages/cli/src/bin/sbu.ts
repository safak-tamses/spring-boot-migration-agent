#!/usr/bin/env node
import { main } from '../main.js';
import { processIo } from '../io.js';

const controller = new AbortController();
let interrupts = 0;
process.on('SIGINT', () => {
  interrupts++;
  if (interrupts === 1) {
    process.stderr.write('\ncancelling… (press Ctrl+C again to exit immediately)\n');
    controller.abort();
  } else process.exit(130);
});

/** In a terminal opened by the VS Code extension the tab would close on exit; keep it open so errors stay readable. */
async function pauseIfRequested(code: number): Promise<void> {
  if (!process.env.SBU_PAUSE_ON_EXIT || !process.stdin.isTTY) return;
  process.stdout.write(`\n[sbu exited with code ${code}] Press Enter to close this terminal.`);
  await new Promise<void>((resolve) => {
    process.stdin.setRawMode?.(false);
    process.stdin.resume();
    process.stdin.once('data', () => resolve());
  });
  process.stdin.pause();
}

main(process.argv.slice(2), processIo(), { signal: controller.signal }).then(
  (code) => code,
  (e) => { process.stderr.write(`fatal: ${(e as Error).stack ?? e}\n`); return 1; },
).then(async (code) => {
  process.exitCode = code;
  await pauseIfRequested(code);
});
