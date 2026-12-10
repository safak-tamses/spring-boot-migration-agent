# Spring Upgrade Agent

Deterministic, evidence-backed Spring Boot upgrades for Maven projects — one core, three surfaces:

| Package | What it is |
|---|---|
| `packages/core` (`@spring-upgrade/core`) | Policy, POM/reactor inspection, target selection, planner (policy jumps J1…Jn), registry (61 steps, 37 gates, 38 checklist items), executors, engine (Git, evidence, approvals, gate attempts, rollback), Confluence/Artifactory clients, bounded LLM slots, report. |
| `packages/cli` (`sbu`) | Command-line interface, including **`sbu wizard`**, the guided numbered-choice terminal flow. |
| `packages/vscode` | VS Code extension: dashboard, work list, developer actions, approvals, knowledge, read-only `@springup` chat, and a command that opens the wizard in the integrated terminal. |

The workflow follows `docs/runbook/spring-boot-upgrade-runbook.v2.1.md`: F0 (baseline and plan) once, F1–F7 for every policy jump, F8 (closure) once. Intermediate policy stops are never skipped; human approvals are required for inputs, the plan, rewrite patches, model patches, manual fixes, evidence and the final review. Push, PR creation, CI and deployment stay with the developer.

## Install and verify

Requires Node.js ≥ 20.12 (22 or 24 LTS recommended), Git, Maven (or `mvnw`) and the JDKs named in the policy.

```sh
npm ci            # or npm install
npm run build     # embeds the runbook, compiles core/cli/vscode, bundles the extension
npm test          # 84 unit/integration tests (core gates, planner, engine R7, CLI, wizard, TTY prompts)
npm run verify    # tests + runbook/registry/executor/evaluator parity
npm link -w packages/cli   # optional: puts `sbu` on PATH
npm run package:vscode     # builds packages/vscode/spring-upgrade-agent-1.0.0.vsix
```

## Quick start

```sh
cd my-maven-service
sbu init                 # example policy.yaml + knowledge/upgrade-knowledge.md (placeholders are NOT approved pins)
# fill the policy with approved pins, recipes, JDK homes; describe prechecks/smoke/env/docs knowledge
sbu wizard               # guided flow (recommended)
```

or step by step:

```sh
sbu targets                         # policy targets, exact pins, required jumps, availability
sbu target 3.5                      # record a selectable target (user-inputs.json)
sbu inputs --local-start yes --health-url http://localhost:8080/actuator/health
sbu knowledge propose && sbu approvals && sbu approve <id> && sbu knowledge lock
sbu run                             # runs until the next human decision (exit 2 = blocked)
sbu approvals / sbu approve <id> [--field name=value] / sbu run   # repeat
sbu report --format md|json|pr      # authoritative report
sbu status | todo | actions | guide | explain | versions | models | cost
sbu restart <J#/F#> --reason "..."  # reopen a STOPped phase
sbu recover                         # discard an interrupted step's changes (asks for confirmation)
```

Exit codes: `0` complete/paused, `2` blocked, `3` failed/STOP, `130` cancelled, `1` error.

## `sbu wizard`

`sbu wizard [global options]` orchestrates the existing core; it does not copy or replace it.

1. **Project** — current directory or `--repo`; in a TTY you can type another path. Maven only (Gradle is rejected).
2. **Policy** — same lookup as every command (`--policy`, `policy.yaml`, `.spring-upgrade/policy.yaml`, `.spring-upgrade/policy/policy.yaml`). Invalid policies stop with the validation errors.
3. **Services** — shows the policy's Confluence scope and Artifactory repository. Credentials come from `SBU_CONFLUENCE_TOKEN` / `SBU_ARTIFACTORY_TOKEN` (plus optional `SBU_*_USER`) or Maven `settings.xml`; in a TTY a **masked** prompt is offered when they are missing. Session overrides are offered only when the policy declares a service but leaves it incomplete. Credentials are never accepted as arguments and never written to files, reports, logs or model prompts.
4. **Inspection and inputs** — POM/module count, Boot source/version, Java, Spring Cloud, Git branch; when the POM text does not state the Boot version (enterprise parent such as `com.corp:root-pom-spring-boot`, foreign BOM) it runs the read-only `mvn help:effective-pom` (output in a temp directory, nothing written to the project) and uses the resolved version; it asks only for what still cannot be determined (base branch when detached or conflicting, change request when required, local startup IN-11, current version only if Maven cannot resolve the effective POM). A declared version that contradicts the POM is an error.
5. **Preview (read-only)** — Confluence pages in scope (no cache write), target list computed by the core from policy stops/allowedTargets/exact pins with catalog availability; non-selectable targets are shown disabled with the reason. Missing policy values are **looked up, never invented**: before the target list, exact Boot pins (versions named in the in-scope Confluence page titles, else the latest `x.y.*` release of `spring-boot-dependencies` in Artifactory), OpenRewrite recipe names (rewrite-spring naming convention) and Spring Cloud versions (named on the Confluence page of that Boot version, else pinned by the enterprise parent POM of that minor in Artifactory, else the latest release of the train in the Artifactory metadata, else the wizard asks you and checks the version exists); after target selection, the `rewrite-maven-plugin` and `rewrite-spring` versions; for an enterprise parent, `enterprise.parents/groups/allowSnapshots` and an `ENT_LIB_PINS` knowledge block (parent and enterprise BOM versions per minor). Each value is shown with its source and written only after you approve it (all at once or one by one); the policy file records value, source, approver and date in its header comment, and `ENT_LIB_PINS` still goes through knowledge approval and lock. JDK paths and anything without a lookup source are never filled; if a needed value is still missing, the wizard stops.
6. **Model** — only models configured for the provider and accepted by `llm.allowedModels`, plus “continue without a model”. `llm.mode: off`, replay-only, slot rules and budgets are never overridden.
7. **Final summary and confirmation** — declining writes nothing (no `user-inputs.json`, no cache, no engine run).
8. **Run** — writes `user-inputs.json` through the existing schema, saves the catalog cache, syncs Confluence knowledge, runs the engine and renders its events. On a knowledge blocker it can draft every missing slot for your approval: `PRECHECKS` (prerequisite sections and known-issue pages of the target version in the synced Confluence pages, else generated from the project inspection), `TOOLING_APPROVAL` (you as approver, the target Confluence page as reference, the policy rewrite versions), `SMOKE_SUITE` (smoke/context/integration test classes), `ENV_ORDER` (policy environments or those named on the target pages) and `DOCS` (README/CHANGELOG/deploy files, wiki note, PR text), open knowledge approval requests, lock approved knowledge, or walk you through pending approvals — each one an explicit Approve/Reject/Skip decision recorded with your identity (`--by`, `$SBU_DECIDER` or `$USER`).
9. **Report** — writes the engine's `UpgradeReport` (JSON/Markdown/todo/actions/PR draft) and summarises result, open actions, validation and model usage; money is shown only when pricing covers every recorded model.

Without a TTY the wizard never prompts: missing inputs are reported with the `sbu` command that sets them, missing tokens with the environment variable name, and it only starts work with `--yes` (which confirms the run, never an approval). Ctrl+C cancels prompts (terminal mode is restored) and the running engine; a second Ctrl+C exits with 130.

## Configuration

| Variable | Purpose |
|---|---|
| `SBU_CONFLUENCE_TOKEN`, `SBU_CONFLUENCE_USER` | Confluence read access (Bearer, or Basic with user) |
| `SBU_ARTIFACTORY_TOKEN`, `SBU_ARTIFACTORY_USER` | Artifactory read access (else `settings.xml` server with the repository id, else anonymous) |
| `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `SBU_LLM_API_KEY` | Model provider keys (`llm.provider` in policy; `llm.apiKeyEnv` names another variable) |
| `SBU_MODEL_SMALL`, `SBU_MODEL_DEFAULT`, `SBU_LLM_SETTINGS` | Model tiers / settings file (names only — files with secrets are rejected) |
| `SBU_DECIDER` | Identity recorded for approvals |

Policy (`policy.yaml`): `chain.stops/allowedTargets`, `boot.pins` (exact), `java.required/jdkHomes/migration`, `tools.rewrite.plugin/recipes`, `cloud.trains`, `enterprise.parents/groups`, `dependencies.banned/minimums/swaps/allowedJvmFlags/propertyRenames/packageRenames`, `build`, `deployment`, `changeRequest`, `confluence`, `artifactory`, `llm` (mode, provider, allowedModels, budget, pricing, limits), `gateContract` (see `docs/gate-contract.md`).

Knowledge: Markdown blocks `<!-- slot: SLOT -->` (optional `<!-- scope: 3.5 -->`) followed by a JSON fence, in `knowledge/`, `.spring-upgrade/knowledge/` or the Confluence cache (Confluence code macros titled `slot: X`). Fetched content is a *source*: it becomes usable only after `propose` → human approval → `lock`.

Artefacts live in `.spring-upgrade/` (locks, `user-inputs.json`, `state.json`, `approvals.json`, `evidence/`, `llm/`, report files). Raw Maven/app logs (`logs/`) and caches are git-ignored.

## Models (Copilot by default, or a local LLM)

`llm.provider: copilot` (default when the policy has no `llm` section) uses the VS Code language models (GitHub Copilot). The terminal wizard reaches them through a loopback bridge the extension opens for that process (`SBU_BRIDGE_URL`/`SBU_BRIDGE_TOKEN`, never stored); the panel uses them directly. `llm.provider: local` with `llm.baseUrl` uses any OpenAI-compatible endpoint (Ollama, LM Studio, vLLM, a gateway), with an optional key from `llm.apiKeyEnv`. Without `small`/`default` the recommended allowed model of the provider is used. The wizard asks for the model only when none is usable (or with `--choose-model`) and saves the choice in the policy; "do not ask again" saves `llm.prompt: false`. Model, Confluence and Artifactory settings are not part of the plan hash, so changing them never makes a locked plan stale.

Tokens entered in the wizard are offered to be saved in VS Code SecretStorage through the same bridge, so they are asked once; they are never written to the policy or project files.

## VS Code extension

Install `packages/vscode/spring-upgrade-agent-1.0.0.vsix` (Extensions → … → Install from VSIX). In a trusted workspace with a root `pom.xml`, open **Spring Upgrade** in the Activity Bar. `Spring Upgrade: Open guided wizard (terminal)` runs the bundled `sbu wizard` in the integrated terminal with Node.js ≥ 20.12 from `PATH` or the `sbu.nodePath` setting (required on Windows, where VS Code's own binary cannot write to a terminal) (tokens saved with *Set Confluence/Artifactory token* are passed to that process's environment only). `sbu.modelSource = vscode` uses VS Code language models, still restricted by the policy allowlist.

## Limitations

- Maven only; no Gradle. One mutating process per repository (no cross-process lock).
- The agent never pushes, opens PRs, deploys or creates tickets; F7/F8 collect human evidence references.
- Model patches are validated textually and by re-measurement; human review remains the boundary. Model call counters per phase are in memory; token budgets are computed from records.
- Real corporate services, credentials, deployment environments, databases and live CI are not covered by the test suite. The repository was validated end to end on a real Spring Boot 3.3.2 service (3.3 → 3.4 → 3.5 with real Maven, OpenRewrite 6.46.1 and local startup), and the extension was smoke-tested in a VS Code 1.150 extension host.
