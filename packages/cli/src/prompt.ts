import { createInterface, type Interface } from 'node:readline';
import { CancelledError } from '@spring-upgrade/core';

export interface Choice<T> { label: string; value: T; hint?: string; disabled?: string }

/** Injectable prompt boundary: tests use a scripted implementation; no live TTY needed. */
export interface Prompter {
  text(question: string, opts?: { default?: string; validate?: (v: string) => string | undefined }): Promise<string>;
  select<T>(question: string, choices: Choice<T>[], opts?: { default?: number }): Promise<T>;
  /** Masked input; never echoed, never logged. */
  secret(question: string): Promise<string>;
  confirm(question: string, opts?: { default?: boolean }): Promise<boolean>;
  close(): void;
}

const MAX_TRIES = 5;

/** Terminal prompter using Node's readline; restores raw mode on success, error and cancellation. */
export class TerminalPrompter implements Prompter {
  private rl?: Interface;
  constructor(private readonly input: NodeJS.ReadStream = process.stdin, private readonly output: NodeJS.WriteStream = process.stdout, private readonly signal?: AbortSignal) {}

  private iface(): Interface {
    if (!this.rl) this.rl = createInterface({ input: this.input, output: this.output, terminal: true });
    return this.rl;
  }

  private ask(q: string): Promise<string> {
    return new Promise((resolve, reject) => {
      if (this.signal?.aborted) return reject(new CancelledError());
      const rl = this.iface();
      const onAbort = () => { cleanup(); reject(new CancelledError()); };
      const onClose = () => { cleanup(); reject(new CancelledError('input closed')); };
      const onSigint = () => { cleanup(); reject(new CancelledError()); };
      const cleanup = () => { this.signal?.removeEventListener('abort', onAbort); rl.off('close', onClose); rl.off('SIGINT', onSigint); };
      this.signal?.addEventListener('abort', onAbort, { once: true });
      rl.once('close', onClose);
      rl.once('SIGINT', onSigint);
      rl.question(q, (answer) => { cleanup(); resolve(answer); });
    });
  }

  async text(question: string, opts: { default?: string; validate?: (v: string) => string | undefined } = {}): Promise<string> {
    for (let i = 0; i < MAX_TRIES; i++) {
      const raw = (await this.ask(`${question}${opts.default ? ` [${opts.default}]` : ''}: `)).trim();
      const v = raw || opts.default || '';
      const problem = opts.validate?.(v);
      if (!problem) return v;
      this.output.write(`  ✗ ${problem}\n`);
    }
    throw new CancelledError('too many invalid answers');
  }

  async select<T>(question: string, choices: Choice<T>[], opts: { default?: number } = {}): Promise<T> {
    this.output.write(`${question}\n`);
    choices.forEach((c, i) => this.output.write(`  ${i + 1}) ${c.label}${c.hint ? `  — ${c.hint}` : ''}${c.disabled ? `  [unavailable: ${c.disabled}]` : ''}\n`));
    for (let i = 0; i < MAX_TRIES; i++) {
      const raw = (await this.ask(`Choose 1-${choices.length}${opts.default !== undefined ? ` [${opts.default + 1}]` : ''}: `)).trim();
      const n = raw === '' && opts.default !== undefined ? opts.default + 1 : Number(raw);
      const c = Number.isInteger(n) ? choices[n - 1] : undefined;
      if (c && !c.disabled) return c.value;
      this.output.write(`  ✗ ${c?.disabled ? `not selectable: ${c.disabled}` : 'enter one of the listed numbers'}\n`);
    }
    throw new CancelledError('too many invalid answers');
  }

  secret(question: string): Promise<string> {
    const input = this.input;
    if (!input.isTTY || typeof input.setRawMode !== 'function') return Promise.reject(new Error('masked input requires a TTY'));
    // The readline line editor keeps echoing keypresses while it exists (even paused): close it for the masked read;
    // the next normal prompt creates a fresh one.
    if (this.rl) { const rl = this.rl; this.rl = undefined; rl.close(); }
    input.removeAllListeners('keypress');
    return new Promise((resolve, reject) => {
      const wasRaw = input.isRaw;
      let value = '';
      this.output.write(`${question}: `);
      const restore = () => {
        input.off('data', onData);
        this.signal?.removeEventListener('abort', onAbort);
        try { input.setRawMode(wasRaw); } catch { /* closed */ }
        input.pause();
        this.output.write('\n');
      };
      const onAbort = () => { restore(); reject(new CancelledError()); };
      const onData = (buf: Buffer) => {
        for (const ch of buf.toString('utf8')) {
          if (ch === '\u0003') { restore(); return reject(new CancelledError()); }
          if (ch === '\r' || ch === '\n' || ch === '\u0004') { restore(); return resolve(value); }
          if (ch === '\u007f' || ch === '\b') { value = value.slice(0, -1); continue; }
          if (ch >= ' ') value += ch;
        }
      };
      this.signal?.addEventListener('abort', onAbort, { once: true });
      try { input.setRawMode(true); } catch (e) { reject(e as Error); return; }
      input.resume();
      input.on('data', onData);
    });
  }

  async confirm(question: string, opts: { default?: boolean } = {}): Promise<boolean> {
    const d = opts.default ?? false;
    const raw = (await this.ask(`${question} ${d ? '[Y/n]' : '[y/N]'} `)).trim();
    return raw ? /^y(es)?$/i.test(raw) : d;
  }

  close(): void { this.rl?.close(); this.rl = undefined; }
}

/** Fails any prompt: used when stdin/stdout are not TTYs so nothing is ever asked or echoed. */
export class NonInteractivePrompter implements Prompter {
  private fail(q: string): Promise<never> { return Promise.reject(new Error(`non-interactive session: cannot ask "${q}"`)); }
  text(q: string): Promise<string> { return this.fail(q); }
  select<T>(q: string): Promise<T> { return this.fail(q); }
  secret(q: string): Promise<string> { return this.fail(q); }
  confirm(q: string): Promise<boolean> { return this.fail(q); }
  close(): void {}
}
