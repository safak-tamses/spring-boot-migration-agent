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

main(process.argv.slice(2), processIo(), { signal: controller.signal }).then(
  (code) => { process.exitCode = code; },
  (e) => { process.stderr.write(`fatal: ${(e as Error).stack ?? e}\n`); process.exitCode = 1; },
);
