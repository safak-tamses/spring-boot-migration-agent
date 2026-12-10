import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { CancelledError } from '@spring-upgrade/core';
import { NonInteractivePrompter, TerminalPrompter } from '../src/prompt.js';

function tty() {
  const input = new PassThrough() as PassThrough & { isTTY: boolean; isRaw: boolean; setRawMode(v: boolean): void; modes: boolean[] };
  input.isTTY = true;
  input.isRaw = false;
  input.modes = [];
  input.setRawMode = (v: boolean) => { input.isRaw = v; input.modes.push(v); };
  const output = new PassThrough();
  let written = '';
  output.on('data', (d) => { written += d.toString(); });
  return { input, output, written: () => written };
}

test('secret input is masked (never echoed) and raw mode is restored', async () => {
  const t = tty();
  const p = new TerminalPrompter(t.input as never, t.output as never);
  const pending = p.secret('Token');
  t.input.write('s3cr');
  t.input.write('x\u007fet\r');
  assert.equal(await pending, 's3cret');
  assert.ok(!t.written().includes('s3cr'), 'no echo');
  assert.deepEqual(t.input.modes, [true, false]);
  assert.equal(t.input.isRaw, false);
  p.close();
});

test('secret input stays masked after earlier readline prompts (no echo through the line editor)', async () => {
  const t = tty();
  const p = new TerminalPrompter(t.input as never, t.output as never);
  const first = p.text('Project');
  t.input.write('demo\r');
  assert.equal(await first, 'demo');
  const pending = p.secret('Token');
  t.input.write('tok-SECRET-123\r');
  assert.equal(await pending, 'tok-SECRET-123');
  assert.ok(!t.written().includes('SECRET'), `secret echoed: ${JSON.stringify(t.written())}`);
  const after = p.text('Next');
  t.input.write('ok\r');
  assert.equal(await after, 'ok');
  p.close();
});

test('Ctrl+C during a secret prompt cancels and restores the terminal', async () => {
  const t = tty();
  const p = new TerminalPrompter(t.input as never, t.output as never);
  const pending = p.secret('Token');
  t.input.write('abc\u0003');
  await assert.rejects(pending, CancelledError);
  assert.equal(t.input.isRaw, false);
  p.close();
});

test('abort signal cancels a pending prompt', async () => {
  const t = tty();
  const ac = new AbortController();
  const p = new TerminalPrompter(t.input as never, t.output as never, ac.signal);
  const pending = p.secret('Token');
  ac.abort();
  await assert.rejects(pending, CancelledError);
  assert.equal(t.input.isRaw, false);
  p.close();
});

test('masked input refuses a non-TTY instead of echoing; non-interactive prompter never asks', async () => {
  const input = new PassThrough();
  await assert.rejects(new TerminalPrompter(input as never, new PassThrough() as never).secret('Token'), /requires a TTY/);
  await assert.rejects(new NonInteractivePrompter().secret('Token'), /non-interactive/);
});
