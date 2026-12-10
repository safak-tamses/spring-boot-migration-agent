import * as vscode from 'vscode';
import type { Credentials } from '@spring-upgrade/core';

const KEYS = { confluence: 'sbu.confluence.token', artifactory: 'sbu.artifactory.token' } as const;

/** Tokens live in VS Code SecretStorage and are handed to the core only in memory. */
export class Secrets {
  constructor(private readonly storage: vscode.SecretStorage) {}
  async credentials(kind: keyof typeof KEYS): Promise<Credentials | undefined> {
    const token = await this.storage.get(KEYS[kind]);
    return token ? { token } : undefined;
  }
  async prompt(kind: keyof typeof KEYS): Promise<boolean> {
    const token = await vscode.window.showInputBox({ prompt: `${kind === 'confluence' ? 'Confluence' : 'Artifactory'} token (stored in VS Code SecretStorage)`, password: true, ignoreFocusOut: true });
    if (!token) return false;
    await this.storage.store(KEYS[kind], token);
    return true;
  }
  async store(kind: keyof typeof KEYS, token: string): Promise<void> { await this.storage.store(KEYS[kind], token); }
  async clear(): Promise<void> { for (const k of Object.values(KEYS)) await this.storage.delete(k); }
}
