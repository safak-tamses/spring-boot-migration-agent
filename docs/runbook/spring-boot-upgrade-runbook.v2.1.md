# Spring Boot Upgrade Runbook v2.1

<!-- runbook-version: 2.1 -->

This document is the executable contract of the Spring Upgrade Agent. The parser in
`packages/core/src/runbook/parse.ts` turns it into a structured model; the registry must
match every step, gate and checklist identifier below (`sbu verify-registry`).
61 steps, 37 gate criteria, 14 rules, 6 dependency rules, 13 inputs, 38 checklist items, 11 slots.

## Rules

| ID | Rule |
|---|---|
| R1 | Apply policy intermediate jumps in order; never skip an intermediate minor. |
| R2 | F0, then F1–F7 for every jump, then F8, in fixed order; NotApplicable is recorded explicitly. |
| R3 | Commit per phase; automation and manual changes are committed separately. |
| R4 | Deterministic recipe/codemod first, manual work last; no AI model is used. |
| R5 | Exact policy or approved knowledge pins only; no LATEST/RELEASE/range/SNAPSHOT. |
| R6 | Every step produces machine-readable evidence. |
| R7 | Gate attempts: fix and continue after the first failure; STOP and roll back to the phase boundary after the second. |
| R8 | No test deletion/weakening, warning hiding, test disabling, failure hiding with exclusions or downgrades. |
| R9 | Phases, versions, dependencies, gates, build files and commands come only from the policy and the runbook. |
| R10 | The agent makes no AI model or external service call; every result is reproducible from the policy and the project. |
| R11 | JDK/Maven/OS/settings fingerprint is locked at baseline; drift blocks. |
| R12 | Clean working tree at phase boundaries; no automatic stash, push or PR. |
| R13 | Unsupported or blocked work becomes a developer action with reason, owner, location, instruction and verification. |
| R14 | Deterministic rules only; knowledge comes from the policy and is never refreshed from external sources. |

## Dependency rules

| ID | Rule |
|---|---|
| D1 | Spring Boot artifacts equal the jump target Boot pin. |
| D2 | Spring Framework artifacts are consistent with the target Boot BOM. |
| D3 | Spring Cloud artifacts are consistent with the selected compatible train BOM. |
| D4 | No policy-banned dependency remains; javax moved to Jakarta is not confused with javax that stays in the JDK. |
| D5 | Spring and corporate group coordinates resolve to a single version. |
| D6 | No dynamic version, LATEST, RELEASE, range or SNAPSHOT (unless a documented, approved exception exists). |

## Inputs

| ID | Input |
|---|---|
| IN-01 | Repository and base branch |
| IN-02 | Build tool (Maven; Gradle unsupported) |
| IN-03 | Boot version source (parent, BOM import, enterprise parent) |
| IN-04 | Current Boot version (effective POM wins; reactor must agree) |
| IN-05 | Target Boot minor (policy allowedTargets and stops only) |
| IN-06 | Current/target Java |
| IN-07 | Current/target Spring Cloud |
| IN-08 | Enterprise parent and library pins (ENT_LIB_PINS) |
| IN-09 | Change request |
| IN-10 | Tool versions (Maven/OpenRewrite) |
| IN-11 | Local startup capability, profile and module |
| IN-12 | Intermediate deployment environment ceiling |
| IN-13 | Automation mode (deterministic only) |

## Knowledge slots

| Slot | Used by | Requirement | Content |
|---|---|---|---|
| PRECHECKS | F0.7 | F0 | Preconditions and approvals |
| CHANGE_REQUEST | IN-09 | optional | CR format and validation pattern |
| ENT_LIB_PINS | IN-08, F4.2 | enterprise | Enterprise parent and library exact pins |
| TOOLING_APPROVAL | F3 | F3 | OpenRewrite plugin/recipe licence and security approval |
| TRACING_STACK | F4.5 | conditional | Brave or OTel exporter and propagation |
| LOG_FORMAT | F6 | optional | Log format decision |
| SMOKE_SUITE | F6.9 | F6 | Profile, tags or test patterns |
| PERF | F6.11 | optional | Startup/performance/memory thresholds |
| CONFIG_SERVER | F7.3 | conditional | Repository and owners |
| ENV_ORDER | IN-12, F7.5 | F7 | Environment order, change window, approvals and rollback plan |
| DOCS | F8.4 | F8 | Documentation, notification and approval tasks |

## Phase F0 — Baseline and plan (once)

### Steps

| Step | Tool | Mutating | Evidence | Description |
|---|---|---|---|---|
| F0.1 | env | no | env.json | Measure Java/Maven/OS/settings for every required JDK and lock the environment hash. |
| F0.2 | inputs | no | inputs.json | Resolve reactor POMs and effective POMs, merge IN-01…IN-13 with user inputs and request input approval. |
| F0.3 | mvn:dep-tree | no | deps-before.json | Baseline dependency tree for every module. |
| F0.4 | scan:inventory | no | inventory.json | Deterministic inventory of sources, tests, build config, properties, technologies and infrastructure files. |
| F0.5 | mvn:lifecycle | no | build-baseline.json, tests-baseline.json | Baseline clean verify with the current Java. |
| F0.6 | app | no | startup-baseline.json | Start the baseline application, wait for health and normalise WARN/ERROR signatures. |
| F0.7 | conf:PRECHECKS | no | prechecks.json | Bind approved PRECHECKS items and collect their approvals. |
| F0.8 | plan | no | upgrade-plan.json | Compile the jump plan, discover recipes, resolve pins and request plan approval; write locks. |

### Gates

| Gate | Criterion |
|---|---|
| G0.1 | Inputs resolved, complete and conflict free; F0 slots bound; PRECHECKS passed. |
| G0.2 | Baseline clean verify exit code 0. |
| G0.3 | Baseline test failures plus errors equal 0. |
| G0.4 | Working tree clean and env.json present. |
| G0.5 | Plan lock present with a valid hash and a recorded human plan approval. |

## Phase F1 — Source version preparation (per jump)

### Steps

| Step | Tool | Mutating | Evidence | Description |
|---|---|---|---|---|
| F1.1 | pom-edit:boot-version | yes | source-pin.json | Move the source minor to the exact policy patch pin, preserving the version source kind. |
| F1.2 | mvn:lifecycle | no | deprecations.json | Compile with deprecation diagnostics and produce an ordered report. |
| F1.3 | pom-edit:add-migrator | yes | migrator.json | Add spring-boot-properties-migrator as a temporary runtime dependency. |
| F1.4 | properties-report | no | properties-report.json | Collect property migration warnings at startup or from target metadata. |
| F1.5 | mvn:dep-analyze | no | unused-candidates.json | List unused dependency candidates for human review. |
| F1.6 | mvn:lifecycle | no | tests-F1.json | Clean verify with the source Java after preparation. |

### Gates

| Gate | Criterion |
|---|---|
| G1.1 | Boot source minor is at the exact policy pin. |
| G1.2 | Clean verify succeeded with zero failures/errors and no fewer tests than baseline. |
| G1.3 | Deprecation and property reports exist, even when empty. |
| G1.4 | The only new dependency is the runtime-scoped temporary migrator. |

## Phase F2 — Java baseline (per jump, when Java increases)

### Steps

| Step | Tool | Mutating | Evidence | Description |
|---|---|---|---|---|
| F2.1 | pom-edit:java-release | yes | java-release.json | Move maven.compiler.release to the jump target Java. |
| F2.2 | pom-edit:minimum-versions | yes | java-minimums.json | Apply policy Java minimum versions to coordinates that exist in the project. |
| F2.3 | rewrite | yes | java-rewrite.json | Run the pinned Java migration recipe (dry-run, run, compare) when enabled. |
| F2.4 | scan:java-risks | no | java-risks.json | Scan for removed JDK APIs, JAXB, internal APIs, Nashorn and obsolete JVM options. |
| F2.5 | none:compile.fix | no | compile-fix-F2.json | Not automated (no AI model): compile errors go to manual work. |
| F2.6 | approval:ci-jdk | no | ci-jdk.json | Present Docker/CI/manifest JDK references for developer review and approval. |
| F2.7 | mvn:lifecycle | no | tests-F2.json | Clean verify with the target JDK. |

### Gates

| Gate | Criterion |
|---|---|
| G2.1 | Boot POM references equal the phase start snapshot. |
| G2.2 | Target-JDK verify succeeded with zero failures/errors and no fewer tests than baseline. |
| G2.3 | New add-opens/add-exports flags are allowlisted and approved with a rationale. |

## Phase F3 — OpenRewrite migration (per jump)

### Steps

| Step | Tool | Mutating | Evidence | Description |
|---|---|---|---|---|
| F3.1 | rewrite:dryRun | no | rewrite-dryrun.json | Run the pinned migration recipe in dry-run mode and keep the patch. |
| F3.2 | patch-analyze | no | rewrite-summary.json | Analyse patch paths, file types, changed lines and dependency edits. |
| F3.3 | approval:rewrite-patch | no | rewrite-approval.json | Human review and approval of the dry-run patch. |
| F3.4 | rewrite:run | yes | rewrite-run.json | Apply the same recipe and compare with the dry-run patch. |
| F3.5 | pom-edit:pin-versions | yes | version-pins.json | Normalise Boot/Cloud POM versions to the exact target pins. |
| F3.6 | mvn:lifecycle | no | compile-errors-F3.json | Clean test-compile; failures are recorded, not fatal. |
| F3.7 | scan:residual | no | residual-F3.json | Re-scan residual migration findings for the target Boot. |

### Gates

| Gate | Criterion |
|---|---|
| G3.1 | Dry-run patch equals the real run (line endings normalised). |
| G3.2 | Target Boot exact pin is present. |
| G3.3 | Compile error and residual artefacts are recorded. |
| G3.4 | Clean tree and automation commits for F3.4/F3.5 exist. |

## Phase F4 — Platform and dependency alignment (per jump)

### Steps

| Step | Tool | Mutating | Evidence | Description |
|---|---|---|---|---|
| F4.1 | pom-edit:cloud-bom | yes | cloud-bom.json | Apply the policy Spring Cloud train for the target Boot minor. |
| F4.2 | conf:ENT_LIB_PINS | yes | ent-lib-pins.json | Apply approved corporate parent and shared library pins. |
| F4.3 | pom-edit:managed-versions | yes | managed-versions.json | Remove explicit overrides of BOM-managed versions, keeping minimums and approved pins. |
| F4.4 | pom-edit:coordinate-swaps | yes | coordinate-swaps.json | Apply policy coordinate swaps for this transition. |
| F4.5 | pom-edit:tracing | yes | tracing.json | Replace Sleuth with Micrometer Tracing per TRACING_STACK (2.7→3.0 only). |
| F4.6 | mvn:dep-tree | no | dep-rules.json | Dependency tree with the target Java and D1–D6 measurements. |

### Gates

| Gate | Criterion |
|---|---|
| G4.1 | D1–D6 have zero violations (narrow tolerance only as defined in the gate contract). |
| G4.2 | Applicable corporate parent/library versions equal the knowledge lock. |
| G4.3 | Boot POM target pin is present. |

## Phase F5 — Remaining code migration (per jump)

### Steps

| Step | Tool | Mutating | Evidence | Description |
|---|---|---|---|---|
| F5.1 | codemod | yes | codemods-F5.json | Deterministic property/package codemods and approved rename sets. |
| F5.2 | mvn:lifecycle | no | clusters-F5.json | Clean test-compile and cluster compile errors by root cause. |
| F5.3 | none:compile.fix | no | compile-fix-F5.json | Not automated (no AI model): clusters go to manual work in F5.4. |
| F5.4 | approval:manual-clusters | no | manual-clusters-F5.json | Remaining clusters handed to the developer; compile re-measured after manual fixes. |
| F5.5 | checklist-status | no | checklist-F5.json | Record status, evidence and approvals of applicable checklist items. |

### Gates

| Gate | Criterion |
|---|---|
| G5.1 | Main and test compilation succeed. |
| G5.2 | No blocking checklist item is pending. |
| G5.3 | No model patch exists: the agent uses no AI model. |
| G5.4 | Manual changes are traceable separately from automation commits. |

## Phase F6 — Test and runtime validation (per jump)

### Steps

| Step | Tool | Mutating | Evidence | Description |
|---|---|---|---|---|
| F6.1 | mvn:lifecycle | no | tests-F6.json | Clean verify with rerun measurement for flakiness. |
| F6.2 | classify | no | failure-classes.json | Deterministic failure classification. |
| F6.3 | none:test.triage | no | test-triage.json | Not automated (no AI model): unclassified failures are reported as-is. |
| F6.4 | none:test.fix | no | test-fix.json | Not automated (no AI model): failing tests go to manual work. |
| F6.5 | tests-diff | no | tests-diff.json | Compare baseline and current test identities. |
| F6.6 | app | no | startup-jump.json | Start the application with the target JDK and wait for health. |
| F6.7 | log-diff | no | log-diff.json | Diff normalised WARN/ERROR signatures against baseline. |
| F6.8 | migrator-cleanup | yes | migrator-cleanup.json | Verify the migrator report is empty and remove the migrator. |
| F6.9 | conf:SMOKE_SUITE | no | smoke.json | Run the approved smoke/contract suite. |
| F6.10 | mvn:dep-tree | no | deps-diff.json | Final dependency tree and diff against baseline. |
| F6.11 | conf:PERF | no | perf.json | Measure PERF thresholds when the slot is bound. |

### Gates

| Gate | Criterion |
|---|---|
| G6.1 | Clean verify succeeded with zero failures/errors; reruns are visible. |
| G6.2 | Test count not below baseline; missing/newly skipped tests explained and approved. |
| G6.3 | Startup health UP and new log signatures approved (when startup is possible). |
| G6.4 | Migrator report empty and dependency removed. |
| G6.5 | Smoke suite passed and PERF within thresholds when bound. |
| G6.6 | Dependency diff exists and flaky tests are visible as risks. |

## Phase F7 — Platform and deployment evidence (per jump)

### Steps

| Step | Tool | Mutating | Evidence | Description |
|---|---|---|---|---|
| F7.1 | infra-findings | no | infra-findings.json | Docker/Helm/Kubernetes/CI findings for developer review. |
| F7.2 | scan:infra-risks | no | infra-risks.json | Loader, launch script, jar mode, shutdown and probe risks. |
| F7.3 | conf:CONFIG_SERVER | no | external-renames.json | External config renames and owner actions when Config Server is used. |
| F7.4 | observability | no | observability.json | Tracing, metric and alert impact review. |
| F7.5 | conf:ENV_ORDER | no | env-evidence.json | Environment order, smoke/deploy references and rollback evidence up to the ceiling. |

### Gates

| Gate | Criterion |
|---|---|
| G7.1 | Smoke approval with ticket/evidence link in the last allowed environment. |
| G7.2 | Approved rollback rehearsal with evidence reference. |
| G7.3 | All infrastructure risks done or justified NotApplicable. |

## Phase F8 — Closure and report (once)

### Steps

| Step | Tool | Mutating | Evidence | Description |
|---|---|---|---|---|
| F8.1 | report | no | report.json | Schema-validated JSON/Markdown report, todo, developer actions and PR description. |
| F8.2 | report:narrative | no | narrative.json | Deterministic narrative from the report template. |
| F8.3 | followups | no | followups.json | Follow-up drafts and human ticket references for open manual items. |
| F8.4 | conf:DOCS | no | docs.json | DOCS tasks and completion evidence. |
| F8.5 | review | no | review.json | Review package fingerprint, re-verify and hash-bound review approval. |
| F8.6 | complete | no | completion.json | Completion checks and PR description. |

### Gates

| Gate | Criterion |
|---|---|
| G8.1 | Report is schema valid. |
| G8.2 | Every open manual item has a follow-up. |
| G8.3 | DOCS tasks complete. |
| G8.4 | Current review approval and a clean final verify. |
| G8.5 | Clean tree, F0–F7 complete, valid report, no blocker outside F8 and no change after review. |

## Checklist

| ID | Jump | Severity | Topic |
|---|---|---|---|
| M30-01 | 2.7->3.0 | Blocking | Jakarta EE import migration; keep JDK javax and JSR-305. |
| M30-02 | 2.7->3.0 | Blocking | Spring Security 6 SecurityFilterChain, authorizeHttpRequests, requestMatchers, EnableMethodSecurity. |
| M30-03 | 2.7->3.0 | Blocking | spring.factories auto-configuration moved to AutoConfiguration.imports. |
| M30-04 | 2.7->3.0 | Advisory | Redis/metrics/HTTP header property renames and external config. |
| M30-05 | 2.7->3.0 | Blocking | Hibernate 6 coordinates, annotations, dialect, HQL and sequences. |
| M30-06 | 2.7->3.0 | Advisory | Trailing slash matching change; endpoint smoke test. |
| M30-07 | 2.7->3.0 | Advisory | ConstructorBinding annotation location/package. |
| M30-08 | 2.7->3.0 | Blocking | Sleuth to Micrometer Tracing; propagation compatibility. |
| M30-09 | 2.7->3.0 | Advisory | Apache HttpClient 4 to 5 for RestTemplate. |
| M30-10 | 2.7->3.0 | Advisory | Feign/Cloud train/HTTP client compatibility. |
| M30-11 | 2.7->3.0 | Advisory | ISO-8601 logging format and log consumers. |
| M30-12 | 2.7->3.0 | Advisory | HandlerInterceptorAdapter to HandlerInterceptor. |
| M30-13 | 2.7->3.0 | Advisory | Actuator httptrace to httpexchanges. |
| M30-14 | 2.7->3.0 | Blocking | Dispatcher/error Security authorization. |
| M35-01 | 3.0->3.5 | Advisory | MockBean/SpyBean to MockitoBean/MockitoSpyBean. |
| M35-02 | 3.0->3.5 | Blocking | -parameters, corporate parent and BOM-only build verification. |
| M35-03 | 3.0->3.5 | Advisory | Boot loader package change for scripts/containers. |
| M35-04 | 3.0->3.5 | Advisory | Graceful shutdown default and deployment timeout. |
| M35-05 | 3.0->3.5 | Advisory | Accumulated Boot 3.1–3.5 deprecations/property changes. |
| M35-06 | 3.0->3.5 | Advisory | Docker Compose/Testcontainers service connections. |
| M40-01 | 3.5->4.0 | Blocking | Jakarta EE 11, Servlet 6.1 and Undertow removal. |
| M40-02 | 3.5->4.0 | Blocking | Modular production/test starters; temporary migration starters. |
| M40-03 | 3.5->4.0 | Blocking | Boot package moves; imports, auto-config exclusions and extension points. |
| M40-04 | 3.5->4.0 | Blocking | Jackson 3 packages and JsonMapper customisation. |
| M40-05 | 3.5->4.0 | Advisory | Test annotations/clients, mock initialisation and test slices. |
| M40-06 | 3.5->4.0 | Advisory | Spring Batch metadata/JDBC persistence semantics. |
| M40-07 | 3.5->4.0 | Blocking | Spring Retry no longer managed; exact pin or reviewed migration. |
| M40-08 | 3.5->4.0 | Advisory | HTTP message converter customisation/serialisation. |
| M40-09 | 3.5->4.0 | Advisory | Hibernate 7 and hibernate-processor. |
| M40-10 | 3.5->4.0 | Advisory | JSpecify nullability; Kotlin and static analysis. |
| M40-11 | 3.5->4.0 | Advisory | Persistence, MongoDB and session property changes. |
| M40-12 | 3.5->4.0 | Advisory | Elasticsearch RestClient to Rest5Client. |
| M40-13 | 3.5->4.0 | Advisory | Optional dependencies, classic loader and launch-script packaging. |
| M40-14 | 3.5->4.0 | Blocking | Corporate library supports the new platform with an approved pin. |
| M40-15 | 3.5->4.0 | Advisory | Spring project majors: Framework, Security, Data, Batch, Kafka, AMQP, Integration, Session. |
| M41-01 | 4.0->4.1 | Advisory | Review deprecations removed after Boot 4.0. |
| M41-02 | 4.0->4.1 | Advisory | layertools jar mode replaced by tools in deployment scripts. |
| M41-03 | 4.0->4.1 | Blocking | Spring Cloud 2025.1 train (minimum 2025.1.2) for Boot 4.1. |
