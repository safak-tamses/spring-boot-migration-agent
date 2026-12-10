# Guided Terminal Upgrade Wizard
 
## Goal and architecture decision
 
Add a short, numbered-choice terminal experience to the existing Spring Upgrade Agent. It must orchestrate the agent that already lives in `spring-boot-migration-agent/`; it must not copy, fork, or replace its migration engine.
 
**Implementation location:** add a `wizard` command to the existing `packages/cli/` package, invoked as `sbu wizard [global options]`. Keep the existing `sbu` commands available and keep the current VS Code extension unchanged. Reuse the monorepo workspace and its existing dependency on `@spring-upgrade/core`; do not create a second package manifest, a second engine, or a duplicate implementation under `terminal-chatbot/`.
 
The CLI wizard is a presentation/orchestration layer only. Policy and the existing core remain authoritative for project inspection, exact version pins, required jumps, knowledge, plan compilation, approvals, execution, evidence, gates, report schema, token usage, and cost estimation. The wizard cannot skip phases, manufacture policy values, infer gate success, or approve work for the user.
 
See [mevcut-uygulama-detayli-analizi.md](./mevcut-uygulama-detayli-analizi.md) for the phase-by-phase source analysis and the current gate implementation/test discrepancies.
 
## Current application surfaces to reuse
 
| Existing surface | Wizard integration |
|---|---|
| `packages/core` | Use its POM/Maven discovery, policy loading/validation, target selection, Confluence/Artifactory clients, knowledge sync, model allowlist and selection, engine, gate handling, report generation, and cost/token accounting. |
| `packages/core/node` | Compose a project using the normal `ComposeOptions`, including in-memory service credentials and the caller’s `AbortSignal`; use `openCatalog`, `syncKnowledge`, and `openEngine`. |
| `packages/cli/src/runtime.ts` | Reuse existing option parsing, context, service composition and report helpers where practical. Do not fork CLI input, policy, report, or approval schemas. |
| `packages/cli/src/commands/setup.ts` | Reuse `detectCurrentBoot`, `targetOptions`, `describeTarget`, `loadTargets`, and `selectTarget` behavior rather than constructing target lists independently. |
| `packages/cli/src/commands/knowledge.ts` | Reuse the existing knowledge synchronization and progress behavior. Synced pages are not automatically approved knowledge. |
| `packages/cli/src/commands/run.ts` | Preserve engine run/resume, event progress, blocker and cancellation semantics. The wizard should call the same engine, not simulate phase execution. |
| `packages/cli/src/commands/info.ts` | Reuse report, model usage, pricing, approval and developer-action conventions. The existing engine report remains authoritative. |
| `packages/vscode` | No changes in this task. Its dashboard, commands, SecretStorage and read-only `@springup` participant remain as they are. |
 
The project is a Maven/Git workflow with nine phases, 61 registered steps and 37 gate criteria. F0 runs once, F1–F7 run for every policy jump, and F8 runs once. Applicability, evidence and gate state come from the compiled plan and engine; the wizard must not recreate this sequence.
 
## User experience and flow
 
1. **Start in a Maven project.** `sbu wizard` uses the current directory by default and offers a project-path prompt in an interactive terminal. Validate that the selected directory exists and let the existing core detect Maven POMs/reactor modules. Do not accept Gradle as a supported migration.
2. **Load the approved policy.** Use the same policy lookup and validation as the rest of the CLI. Accept existing global `--repo` and `--policy` options. If the policy is absent, invalid, or contains unresolved required placeholders, stop with the existing actionable error. Never fill pins, recipes, JDK paths, or other policy values using model output.
3. **Configure read-only service access.** Show the policy’s Confluence scope and Artifactory repository, allow validated in-memory overrides only if required, and obtain credentials from the existing environment variables first. For an interactive session, offer a masked prompt when credentials are absent. Do not put credentials in command-line arguments, files, shell history, reports, logs, or model context. In non-interactive mode, do not prompt; report which supported environment variable is missing.
4. **Inspect the project and resolve required inputs.** Show the POM/module count, statically detected Boot source/version and Java/build facts. Ask only for required values the existing input resolver cannot determine (for example target, base branch, change request, local-start capability/profile). Validate answers with the existing core policy and `user-inputs.json` schema. Detect and explain conflicts; never silently replace a detected value with a contradictory user answer.
5. **Preview guidance and versions without applying changes.** Preview the configured Confluence scope/cache and Artifactory pin catalog. Use only `targetOptions` and the policy’s allowed targets, exact pins, Java/Cloud requirements and `stopsBetween` path. Show unavailable/unknown catalog results honestly. The model cannot add a target, choose a patch, or remove an intermediate jump. Keep network/cache writes and knowledge synchronization until after final confirmation.
6. **Choose a configured model, or continue without one.** Offer only models already configured for the selected provider/tier and accepted by `policy.llm.allowedModels`; where the CLI provider does not expose a model catalogue, show its configured small/default tier names rather than inventing a list. Model selection does not override `llm.mode: off`, `replayOnly`, slot rules, or budgets. Include a no-model option where supported.
7. **Show a final change summary.** Include project path, source and target Boot versions, exact pin, all required policy jumps, Java/Cloud train, base branch/CR, local startup choice, knowledge source status, repository/pin availability, selected model and the fact that human approvals remain required. Do not write project inputs, synchronize/write cache, or start the engine before the user explicitly confirms.
8. **Run the existing workflow.** After confirmation, record answers through the existing `writeUserInputs` path, synchronize knowledge through the existing flow, compose services with session-only credentials, and call `openEngine(...).run(...)`. Render existing engine events concisely. Keep phase order, approval requirements, evidence, retries, STOP/rollback, developer actions, `--next`/pause and cancellation behavior intact. A blocker is shown as a blocker; it is never auto-approved or hidden.
9. **Show the authoritative report and usage.** Reuse the engine’s `UpgradeReport`, `writeReport`/existing report command, developer actions, and `summarizeCost` data. Summarize source/target, result, completed work, unresolved blockers/actions, validation outcomes and model/token usage. Show monetary cost only when the existing pricing configuration covers the recorded models. Do not introduce a second report schema or write a parallel report file unless separately approved.
 
Declining the final confirmation must leave project inputs, knowledge cache and engine/project files untouched. Read-only preflight requests may reach the configured services; credentials remain only in memory for that process.
 
## Implementation plan
 
### 1. Validate existing contracts before wiring the wizard
 
- Inspect the current workspace/worktree and preserve all pre-existing changes; do not clean, reset, or alter unrelated files.
- Run the existing targeted core gate tests and compare the results with the runbook and evaluator implementations.
- Treat the following known differences as a blocking integration risk: G1.2 and G2.2 do not enforce the build/test counts expected by the tests/runbook; G3.1 does not fail on a dry-run/run patch mismatch; G4.1 reports nonzero dependency violations but passes; G6.1 tolerates failures the tests/runbook expect to reject.
- Before a wizard can advertise these gates as enforced, reconcile each discrepancy in the existing core, its tests and the runbook under one explicit contract. Add regression cases for the accepted behavior. Do not work around the mismatch in wizard code or claim stronger guarantees than the core provides.
 
### 2. Add the CLI command and injectable prompt boundary
 
- Register `wizard` in `packages/cli/src/main.ts` and describe it in `helpText`; retain current global CLI options and existing commands.
- Add the implementation under `packages/cli/src/commands/` and prompt/input helpers under `packages/cli/src/` following existing naming and TypeScript conventions.
- Keep prompts injectable (text, numbered selection, masked secret, yes/no confirmation) so tests do not require a live TTY.
- Use Node’s built-in terminal APIs; add no runtime dependency unless an existing API proves insufficient.
- In a TTY, mask secret input and restore terminal mode for success, error and cancellation paths. In a non-TTY process, fail with clear environment-variable guidance rather than echoing a secret or silently using an empty credential.
- Wire Ctrl+C to the existing `AbortSignal`/engine cancellation convention. Return the existing CLI exit code meaning for complete/paused, blocked, failed and cancelled outcomes.
 
### 3. Reuse inspection, policy, targets and inputs
 
- Reuse existing policy discovery/validation (`locatePolicy`/`composeServices`) and Maven inspection (`collectRepoFiles`, `detectCurrentBoot`, effective-POM resolution).
- Reuse `loadTargets`/`targetOptions`/`describeTarget`/`selectTarget`, or a thin wrapper over those functions. Do not duplicate pin parsing, version ordering, availability interpretation or target eligibility.
- Keep required answers in the existing `user-inputs.json` schema using `readUserInputs`/`writeUserInputs`; let F0.2 perform authoritative input resolution and approval.
- Gather only values that the core cannot discover. Preserve the existing `IN-01…IN-13` requirements, policy constraints and conflict reporting.
- A declared/current Boot mismatch with the POM is a validation error, not permission to change the source project automatically.
 
### 4. Reuse services, models, engine, approvals and report
 
- Create `ComposeOptions` from existing CLI options plus optional session-only `confluenceCredentials`/`artifactoryCredentials`; never serialize those credential objects.
- Preview Confluence with the configured CQL/cache and Artifactory with the existing catalog. Perform durable sync/cache writes only after final confirmation.
- Use the existing knowledge sync/proposal/lock rules. A fetched Confluence page or LLM suggestion is not an approval and is not an approved knowledge lock.
- Apply model choices through the existing `ModelSelection`; enforce the policy allowlist and provider configuration. Do not create a second model-selection, replay, token-budget, pricing or cost implementation.
- After final confirmation, use `openEngine` and the existing event/gate/approval flow. Keep engine execution cancellable and resumable; expose pending approval/developer actions as actionable blockers.
- Render/write the existing report and usage records. The wizard’s terminal summary must derive from engine report and `LlmRecordStore` data.
 
### 5. Add focused CLI wizard tests
 
Add tests in `packages/cli/test/` using injected prompt, IO and composed-service dependencies. Cover at minimum:
 
- project path, policy lookup, Maven/reactor detection, current-version detection, missing/invalid/conflicting inputs;
- target filtering by policy, exact pin display, intermediate jump display and unknown/unavailable catalog behavior;
- provider/model selection and allowlist rejection; disabled LLM and no-provider paths;
- environment-token precedence, masked-prompt behavior, no-token/non-TTY behavior, secret redaction, and proof that credentials are not persisted or printed;
- declining confirmation causes no input write, knowledge sync/cache write, or engine run;
- accepted confirmation writes only existing input formats and invokes the real engine boundary;
- cancellation at prompt and during engine execution, blocked approval/developer-action reporting, and pause/resume behavior;
- report/token summaries and priced/unpriced cost output.
 
Use the existing test runner/build configuration only. Run the smallest targeted commands covering the new CLI tests and any directly repaired core gate tests, then the existing CLI/core suite and workspace verification as needed. Run with the repository’s supported Node version (workspace requires Node >=22; its documented setup uses Node 24).
 
### 6. Document and verify
 
- Update the top-level README with the `sbu wizard` invocation, supported TTY behavior, existing policy/config requirements, environment variables, and limitations.
- Do not add a second in-folder plan document; this `plan.md` is the plan for the feature.
- Verify the new command appears in CLI help, the existing CLI commands and VS Code extension still build/test, the gate-contract discrepancies are resolved or explicitly block wizard execution, and no credentials occur in files/logs/reports.
- Review the final diff and confirm no unrelated or pre-existing user changes were modified.
 
## Scope and non-goals
 
- No standalone copied engine or replacement CLI under `terminal-chatbot/`.
- No changes to the VS Code extension/dashboard/chat in this task.
- No new policy defaults, generated version pins, synthetic Confluence guidance, or model-selected versions.
- No automatic approvals, test weakening, phase skipping, push, PR creation, deployment, or external ticket creation.
- No duplicate engine, approval, report or evidence schema.
- No secrets persisted to policy, settings, `user-inputs.json`, knowledge cache, evidence, model records, reports or logs.
 
## Worktree note
 
An isolated `terminal-chatbot/` prototype was started before the existing-application analysis request. It is not the implementation target under this revised plan. Do not continue developing in that copy, merge it into the existing workspace, or delete it as part of this plan without an explicit user decision. The intended implementation target is `spring-boot-migration-agent/packages/cli/`.
 