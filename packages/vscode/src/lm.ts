import * as vscode from 'vscode';
import type { LlmProvider, LlmRequest, LlmResponse } from '@spring-upgrade/core';

/** VS Code language models as an LlmProvider. The policy allowlist and slot runner still decide what may run. */
export function vscodeProvider(): LlmProvider {
  const pick = async (id: string) => (await vscode.lm.selectChatModels({ id }))[0] ?? (await vscode.lm.selectChatModels({ family: id }))[0];
  return {
    name: 'vscode',
    async complete(req: LlmRequest): Promise<LlmResponse> {
      const model = await pick(req.model);
      if (!model) throw new Error(`VS Code language model ${req.model} is not available`);
      const cts = new vscode.CancellationTokenSource();
      req.signal?.addEventListener('abort', () => cts.cancel(), { once: true });
      const messages = [vscode.LanguageModelChatMessage.User(`${req.system}\n\n${req.prompt}`)];
      const res = await model.sendRequest(messages, { justification: 'Spring Upgrade Agent bounded slot (policy-allowed model)' }, cts.token);
      let text = '';
      for await (const chunk of res.text) text += chunk;
      const [inputTokens, outputTokens] = await Promise.all([model.countTokens(messages[0]!, cts.token), model.countTokens(text, cts.token)]);
      return { text, inputTokens, outputTokens };
    },
    async catalogue() { return (await vscode.lm.selectChatModels()).map((m) => m.id); },
  };
}
