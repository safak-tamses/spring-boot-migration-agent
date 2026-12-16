# Spring Upgrade Agent

Deterministic, evidence-backed Spring Boot upgrades for Maven projects. The agent works only from a policy that is
**embedded in the agent**: no Confluence, no Artifactory, no model. OpenRewrite does the migration, the policy fixes
every version; the developer picks the base branch, the version to upgrade to, the work item and the branch name.

| Package | What it is |
|---|---|
| `packages/core` (`@spring-upgrade/core`) | Embedded policy, POM/reactor inspection, target selection, planner (policy jumps J1…Jn), registry (61 steps, 37 gates, 38 checklist items), executors, engine (Git, evidence, approvals, gate attempts, rollback), report. |
| `packages/cli` (`sbu`) | Command-line interface, including **`sbu wizard`**. |
| `packages/vscode` | VS Code extension without views: everything runs from the command palette (Ctrl+Shift+P → *Spring Upgrade: …*); asks for the Maven and JDK paths once, shows the versions you can upgrade to and runs the upgrade, with progress in the *Spring Upgrade* output channel. |

The workflow follows `docs/runbook/spring-boot-upgrade-runbook.v2.1.md`: F0 (baseline and plan) once, F1–F7 for every policy jump, F8 (closure) once. Intermediate stops are never skipped. Push, PR creation, CI and deployment stay with the developer.

## Standard versions

A project can be upgraded to **2.7.11, 3.1.5, 3.2.5, 3.3.2, 3.4.5, 3.5.8, 3.5.16 or 4.1.1**, and only to a version
above its current one (never down). Stops on the way use their pin (2.7.11, 3.1.5, 3.2.5, 3.3.2, 3.4.5, 3.5.16, 4.1.1):
3.4.x → 4.1.1 runs 3.4 → 3.5 (3.5.16) → 4.1; 3.5.8 → 3.5.16 is a single patch jump.

| Jump | OpenRewrite recipe (rewrite-maven-plugin 6.46.1, rewrite-spring 6.37.1) |
|---|---|
| ≤2.6 → 2.7 | `org.openrewrite.java.spring.boot2.UpgradeSpringBoot_2_7` |
| 2.7/3.0 → 3.1 | `org.openrewrite.java.spring.boot3.UpgradeSpringBoot_3_1` (includes 3.0) |
| → 3.2 / 3.3 / 3.4 / 3.5 | `UpgradeSpringBoot_3_2` / `_3_3` / `_3_4` / `_3_5` |
| 3.5/4.0 → 4.1 | `org.openrewrite.java.spring.boot4.UpgradeSpringBoot_4_0` + `SpringBootProperties_4_1` |
| Java 8/11 → 17 | `org.openrewrite.java.migrate.UpgradeToJava17` (rewrite-migrate-java 3.42.0) |

The composites move versions to the newest patch of their minor; step F3.5 then pins the exact policy version.
Spring Cloud projects get the policy train per stop (2021.0.9, 2022.0.5, 2023.0.6, 2024.0.3, 2025.0.3, 2025.1.5).

## Where the Boot version comes from

The current version is checked two ways, and the upgrade changes it where it is declared:

1. **In the project:** `spring-boot-starter-parent`, a `spring-boot-dependencies` import or a `spring-boot.version`
   property. The agent moves that version (and OpenRewrite migrates the code).
2. **Through a company parent POM** (e.g. `root-pom-spring-boot:3.4.5-SNAPSHOT` with no Boot version in the project).
   The current version is read from Maven's effective POM. The parent's version must follow the Boot version it brings
   (3.4.5-SNAPSHOT brings 3.4.5), so the parent for the target is that version with the same suffix: 3.4.5-SNAPSHOT →
   3.5.8-SNAPSHOT. Before any branch is created, F0.8 resolves each such parent from your Maven repositories and checks
   that it brings exactly the policy Boot version; a missing parent stops the run there. Company libraries whose
   version follows Boot (e.g. `3.4.5-LIV-112`) cannot be derived and become a to-do for the developer. A company parent
   whose version does not follow Boot is refused before the target choice.

An upgrade planned by an older agent version cannot be continued (its steps and gates no longer match). The next run
starts it over by itself: the old work branch is kept as `upgrade/spring-boot-<v>-abandoned-N` and its evidence is
archived; only uncommitted changes of your own stop this (commit or discard them first).

## The policy

The policy is embedded in the agent; only the **Maven installation directory** and a **JDK 17+ directory** are yours.

- **VS Code:** the extension asks for the two paths once per machine and keeps them in the machine-scoped user
  settings `sbu.mavenHome` / `sbu.javaHome`. The policy is built in memory from the embedded template; no policy file
  is written to the project (*Spring Upgrade: Show embedded policy* shows it read-only). Older settings such as
  `sbu.policyPath` are ignored.
- **Terminal (`sbu`):** `sbu init --maven … --java …` (or the first `sbu wizard` run) writes the embedded policy with
  the paths to `.spring-upgrade/policy/policy.yaml`, listed in `.spring-upgrade/.gitignore` (`policy/`) so it is never
  committed; the root `.gitignore` is left untouched so the working tree stays clean for the baseline. `--policy`
  points to another file; `confluence:` and `artifactory:` sections are rejected.

## Decisions

Approvals that are not a real choice (inputs, plan, rewrite patch, evidence, review, …) are recorded by the policy
(`approvals.auto: true`, decider `policy (deterministic)`), so the run does not stop for them. The developer is asked
only for the paths (once), the base branch, the target version, the **work item** and the **branch name**:

- **Work item** (`TEAM-1234`, e.g. `COMPASS-1234`): every agent commit message starts with it
  (`COMPASS-1234 sbu(J1/F3): automation F3.4 …`), as company commit hooks require. Without it the run stops before
  the branch is created. Terminal: `sbu inputs --work-item COMPASS-1234`; VS Code: *Set work item for commits…*.
- **Branch name**: proposed as `upgrade/spring-boot-<target>-<work item>`; any valid name that does not exist yet
  (`sbu inputs --work-branch <name>`).
- **Commit identity**: agent commits are made as you (`git config user.name` / `user.email`, author and committer),
  so servers that accept only pushes of your own commits take them. Without an identity the run stops before any
  commit. Commits made by agents before 1.0.7 (`Spring Upgrade Agent <sbu@localhost>`) can be re-authored on the
  work branch with `git rebase -r <base-branch> --exec "git commit --amend --no-edit --no-verify --reset-author"`.

A run stops for the developer only when something must be done by
hand, e.g. compile errors OpenRewrite could not fix or failing tests. Optional: `sbu inputs --local-start yes` (or
*Local application start* in VS Code) lets the agent start the application and check health; the default is not to.

## Install and verify

Requires Node.js ≥ 20.12 (22 or 24 LTS recommended), Git, Maven and a JDK 17+.

```sh
npm ci            # or npm install
npm run build     # embeds the runbook, compiles core/cli/vscode, bundles the extension
npm test          # unit/integration tests (embedded policy, planner, gates, engine R7, CLI, wizard)
npm run verify    # tests + runbook/registry/executor/evaluator parity
npm link -w packages/cli   # optional: puts `sbu` on PATH
npm run package:vscode     # builds packages/vscode/spring-upgrade-agent-1.0.3.vsix
```

## Quick start

```sh
cd my-maven-service
sbu wizard        # first time: Maven and JDK paths; then pick the version; the upgrade runs
```

or step by step:

```sh
sbu init --maven /opt/maven --java /opt/jdk-21   # embedded policy with your paths (git-ignored)
sbu targets                         # standard versions above the current one, with their jumps
sbu target 3.5.16                   # record the target (user-inputs.json)
sbu run                             # runs to the end or to the next thing you must do (exit 2 = blocked)
sbu report --format md|json|pr      # authoritative report
sbu status | todo | actions | guide | explain | versions
sbu restart <J#/F#> --reason "..."  # reopen a STOPped phase
sbu recover                         # discard an interrupted step's changes (asks for confirmation)
```

Exit codes: `0` complete/paused, `2` blocked, `3` failed/STOP, `130` cancelled, `1` error.

## Configuration

| Variable | Purpose |
|---|---|
| `SBU_DECIDER` | Identity recorded for your decisions |
| `MAVEN_HOME`, `JAVA_HOME` | Only suggested as defaults for the two path questions |

Artefacts live in `.spring-upgrade/` (locks, `user-inputs.json`, `state.json`, `approvals.json`, `evidence/`, report files). Raw Maven/app logs (`logs/`), caches and the policy the CLI generates (`policy/`) are git-ignored.

## VS Code extension

Install `packages/vscode/spring-upgrade-agent-1.0.3.vsix` (Extensions → … → Install from VSIX). The extension has no
views or panels; it is used from the command palette (Ctrl+Shift+P / Cmd+Shift+P) and reports in the *Spring Upgrade*
output channel. Opening a trusted workspace with a root `pom.xml` the first time asks for the Maven and JDK paths, then
lists the standard versions above the project's version; pick one and the upgrade runs.

| Command | What it does |
|---|---|
| Spring Upgrade: Start upgrade… | Paths if missing, target choice, then the run (an upgrade already started continues) |
| Spring Upgrade: Show status | Source/target, phases, next step and what waits for you, in the output channel |
| Spring Upgrade: Run / resume · Run next step · Pause / cancel | Run control |
| Spring Upgrade: Select target version… · Set Maven and JDK paths… | Change the choice before the plan is locked / change the paths |
| Spring Upgrade: Approve… · Reject… | Only when a real decision is waiting |
| Spring Upgrade: Open report · Open todo · Open policy | Open the files |
| Spring Upgrade: Restart failed phase… · Recover interrupted step… | Recovery |

## Limitations

- Maven only; no Gradle. One mutating process per repository (no cross-process lock).
- The agent never pushes, opens PRs, deploys or creates tickets. With the embedded policy the F7/F8 evidence steps are recorded from the policy; real deployment evidence stays with your team.
- Compile errors that OpenRewrite cannot fix stop the run as developer actions (fix, then run again); nothing is guessed.
- Real corporate services, credentials, deployment environments, databases and live CI are not covered by the test suite. The repository was validated end to end on a real Spring Boot 3.3.2 service (3.3 → 3.4 → 3.5 with real Maven, OpenRewrite 6.46.1 and local startup), and the extension was smoke-tested in a VS Code 1.150 extension host.
