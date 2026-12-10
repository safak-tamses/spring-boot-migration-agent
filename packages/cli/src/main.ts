import { CancelledError, SbuError, ENGINE_VERSION } from '@spring-upgrade/core';
import { optionHelp, parseArgs, type OptSpec } from './args.js';
import type { CliIo } from './io.js';
import { createContext, GLOBAL_OPTIONS, type CliContext, type CliDeps } from './runtime.js';
import { cmdInit, cmdInputs, cmdTarget, cmdTargets } from './commands/setup.js';
import { cmdKnowledge } from './commands/knowledge.js';
import { cmdRecover, cmdReopen, cmdStartOver, cmdRestart, cmdRun, cmdStatus } from './commands/run.js';
import { cmdActions, cmdApprovals, cmdApprove, cmdCost, cmdExplain, cmdGuide, cmdModels, cmdReport, cmdTodo, cmdVerifyRegistry, cmdVersions } from './commands/info.js';
import { cmdWizard } from './commands/wizard.js';

export interface Command { name: string; usage: string; summary: string; options: OptSpec[]; run(ctx: CliContext): Promise<number> }

const s = (name: string, description: string, valueName?: string): OptSpec => ({ name, type: 'string', description, valueName });
const b = (name: string, description: string): OptSpec => ({ name, type: 'boolean', description });

export const COMMANDS: Command[] = [
  { name: 'wizard', usage: 'sbu wizard [--choose-model] [global options]', summary: 'guided, numbered-choice terminal flow over the full upgrade workflow', options: [{ name: 'choose-model', type: 'boolean', description: 'offer the model choice (Copilot / local LLM / none) even when the policy already configures one' }], run: cmdWizard },
  { name: 'init', usage: 'sbu init', summary: 'write an example policy (placeholders are not approved pins) if none exists', options: [], run: cmdInit },
  { name: 'targets', usage: 'sbu targets [--refresh]', summary: 'list policy targets, pins, required jumps and catalog availability', options: [b('refresh', 'refresh the Artifactory catalog')], run: cmdTargets },
  { name: 'target', usage: 'sbu target <minor>', summary: 'record a selectable policy target in user-inputs.json', options: [], run: cmdTarget },
  { name: 'inputs', usage: 'sbu inputs [--base-branch b] [--cr id] [--local-start yes|no [--profile p] [--module m] [--health-url u]] [--ceiling env]', summary: 'show or record user inputs (IN-01/09/11/12)', options: [s('base-branch', 'base branch', 'branch'), s('cr', 'change request id', 'id'), s('local-start', 'local startup possible', 'yes|no'), s('profile', 'Spring profile', 'name'), s('module', 'module to start', 'dir'), s('health-url', 'health URL', 'url'), s('ceiling', 'intermediate deployment ceiling', 'env'), s('declared-current', 'declare the current Boot version', 'x.y.z')], run: cmdInputs },
  { name: 'knowledge', usage: 'sbu knowledge <sync|refresh|propose|status|lock|info|clear>', summary: 'Confluence sync and knowledge proposal/approval/lock', options: [], run: cmdKnowledge },
  { name: 'run', usage: 'sbu run [--next | --until F#|J#/F#] [--no-sync]', summary: 'run or resume the engine', options: [b('next', 'stop after one step'), s('until', 'stop after a phase', 'F#|J#/F#'), b('sync', 'sync Confluence knowledge first (default on)')], run: cmdRun },
  { name: 'status', usage: 'sbu status', summary: 'engine state, plan hash, next step, approvals and model usage', options: [], run: cmdStatus },
  { name: 'todo', usage: 'sbu todo', summary: 'work list by phase', options: [], run: cmdTodo },
  { name: 'actions', usage: 'sbu actions', summary: 'developer actions from the report', options: [], run: cmdActions },
  { name: 'guide', usage: 'sbu guide [action-id]', summary: 'step-by-step guidance for a developer action', options: [], run: cmdGuide },
  { name: 'approvals', usage: 'sbu approvals [--all]', summary: 'list pending (or all) approvals', options: [b('all', 'include decided approvals')], run: cmdApprovals },
  { name: 'approve', usage: 'sbu approve <id> [--reject --note "<why>"] [--field name=value]', summary: 'record a human decision', options: [b('reject', 'reject instead of approve'), s('note', 'decision note', 'text'), { name: 'field', type: 'list', valueName: 'name=value', description: 'required approval field' }], run: cmdApprove },
  { name: 'explain', usage: 'sbu explain [question]', summary: 'explain the current state from the report', options: [], run: cmdExplain },
  { name: 'report', usage: 'sbu report [--format md|json|pr] [--write]', summary: 'show (and write) the upgrade report', options: [s('format', 'md, json or pr', 'fmt'), b('write', 'write report files')], run: cmdReport },
  { name: 'versions', usage: 'sbu versions [--refresh]', summary: 'policy pins vs. catalog versions (informational)', options: [b('refresh', 'refresh the catalog')], run: cmdVersions },
  { name: 'models', usage: 'sbu models', summary: 'LLM mode, provider, tiers and allowlist', options: [], run: cmdModels },
  { name: 'cost', usage: 'sbu cost', summary: 'model token usage and estimated cost', options: [], run: cmdCost },
  { name: 'restart', usage: 'sbu restart <J#/F#> --reason "<why>"', summary: 'reopen a Failed (STOPped) phase', options: [s('reason', 'restart reason', 'text')], run: cmdRestart },
  { name: 'recover', usage: 'sbu recover [--yes]', summary: 'discard uncommitted changes of an interrupted step (confirmation required)', options: [], run: cmdRecover },
  { name: 'reopen', usage: 'sbu reopen <approval-id>', summary: 'ask a rejected approval again (rejection kept in history); then sbu run', options: [], run: cmdReopen },
  { name: 'start-over', usage: 'sbu start-over --reason "<why>" [--yes]', summary: 'start the upgrade again from F0 (work branch kept as -abandoned-N, evidence archived; knowledge and policy stay)', options: [], run: cmdStartOver },
  { name: 'verify-registry', usage: 'sbu verify-registry', summary: 'check runbook/registry/executor/evaluator parity', options: [], run: cmdVerifyRegistry },
];

export function helpText(command?: string): string {
  const cmd = command ? COMMANDS.find((c) => c.name === command) : undefined;
  if (cmd) return `${cmd.usage}\n\n${cmd.summary}\n${cmd.options.length ? `\nOptions:\n${optionHelp(cmd.options)}\n` : ''}\nGlobal options:\n${optionHelp(GLOBAL_OPTIONS)}\n`;
  return [
    `sbu ${ENGINE_VERSION} — deterministic Spring Boot upgrade agent`, '', 'Usage: sbu <command> [options]', '', 'Commands:',
    ...COMMANDS.map((c) => `  ${c.name.padEnd(16)}${c.summary}`), `  ${'help'.padEnd(16)}show help (sbu help <command>)`, `  ${'version'.padEnd(16)}show version`, '',
    'Global options:', optionHelp(GLOBAL_OPTIONS), '',
    'Credentials come from environment variables (SBU_CONFLUENCE_TOKEN, SBU_ARTIFACTORY_TOKEN, ANTHROPIC_API_KEY/OPENAI_API_KEY)',
    'or from the wizard\'s masked prompt; they are never accepted as arguments or written to files.',
    'Exit codes: 0 complete/paused, 2 blocked, 3 failed/STOP, 130 cancelled, 1 error.', '',
  ].join('\n');
}

export async function main(argv: string[], io: CliIo, deps: CliDeps = {}): Promise<number> {
  const [first, ...rest] = argv;
  if (!first || first === 'help' || first === '--help' || first === '-h') { io.out(helpText(first === 'help' ? rest[0] : undefined)); return 0; }
  if (first === 'version' || first === '--version') { io.out(ENGINE_VERSION); return 0; }
  const cmd = COMMANDS.find((c) => c.name === first);
  if (!cmd) { io.err(`unknown command "${first}"\n\n${helpText()}`); return 1; }
  const parsed = parseArgs(rest, [...GLOBAL_OPTIONS, ...cmd.options]);
  if (parsed.options.help) { io.out(helpText(cmd.name)); return 0; }
  if (parsed.errors.length) { io.err(`${parsed.errors.join('\n')}\n\nusage: ${cmd.usage}`); return 1; }
  const signal = deps.signal ?? new AbortController().signal;
  const ctx = createContext(io, parsed.options, parsed.positionals, deps, signal);
  try {
    return await cmd.run(ctx);
  } catch (e) {
    if (e instanceof CancelledError || (e instanceof SbuError && e.code === 'CANCELLED')) { io.err('cancelled'); return 130; }
    if (e instanceof SbuError) { io.err(`error [${e.code}]: ${e.message}`); return 1; }
    io.err(`error: ${(e as Error).stack ?? String(e)}`);
    return 1;
  }
}
