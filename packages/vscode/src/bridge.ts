import * as http from 'node:http';
import { randomBytes } from 'node:crypto';
import * as vscode from 'vscode';
import type { Secrets } from './secrets.js';
import { vscodeProvider } from './lm.js';

/**
 * Loopback bridge for the terminal wizard: VS Code language models (GitHub Copilot) and VS Code SecretStorage are
 * only reachable from the extension host, so the extension serves them on 127.0.0.1 with a random bearer token
 * that is passed to the wizard's process environment only.
 */
export class Bridge implements vscode.Disposable {
  private server?: http.Server;
  private port?: number;
  readonly token = randomBytes(24).toString('hex');

  constructor(private readonly secrets: Secrets, private readonly output: vscode.OutputChannel) {}

  async start(): Promise<{ url: string; token: string }> {
    if (!this.server) {
      const provider = vscodeProvider();
      this.server = http.createServer((req, res) => void this.handle(req, res, provider));
      await new Promise<void>((resolve, reject) => { this.server!.once('error', reject); this.server!.listen(0, '127.0.0.1', () => resolve()); });
      this.port = (this.server.address() as { port: number }).port;
    }
    return { url: `http://127.0.0.1:${this.port}`, token: this.token };
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse, provider: ReturnType<typeof vscodeProvider>): Promise<void> {
    const send = (status: number, body: unknown) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (req.headers.authorization !== `Bearer ${this.token}`) return send(401, { error: 'unauthorized' });
    try {
      let raw = '';
      for await (const chunk of req) { raw += chunk; if (raw.length > 5_000_000) return send(413, { error: 'too large' }); }
      const body = raw ? JSON.parse(raw) as Record<string, unknown> : {};
      if (req.method === 'GET' && req.url === '/lm/models') return send(200, { models: await provider.catalogue!() });
      if (req.method === 'POST' && req.url === '/lm/complete') {
        const r = await provider.complete({ model: String(body.model), system: String(body.system ?? ''), prompt: String(body.prompt ?? ''), maxTokens: Number(body.maxTokens ?? 4096) });
        return send(200, r);
      }
      if (req.method === 'POST' && req.url === '/secrets') {
        const kind = body.kind === 'confluence' || body.kind === 'artifactory' ? body.kind : undefined;
        if (!kind || typeof body.token !== 'string' || !body.token) return send(400, { error: 'kind and token required' });
        await this.secrets.store(kind, body.token);
        this.output.appendLine(`${kind} token saved to VS Code SecretStorage by the wizard`);
        return send(200, { ok: true });
      }
      return send(404, { error: 'not found' });
    } catch (e) {
      return send(500, { error: (e as Error).message });
    }
  }

  dispose(): void { this.server?.close(); }
}
