# Spring Upgrade Agent for VS Code

Runs the deterministic Spring Boot upgrade engine (policy jumps F0–F8, 61 steps, 37 gates, human approvals) inside VS Code.

- **Dashboard** (Activity Bar → Spring Upgrade): source/target, jumps, next step, plan hash, approvals, model usage; Run / Next step / Pause; **Guided wizard** opens `sbu wizard` in an integrated terminal.
- **Views:** work list (phases, steps, gates), developer actions, approvals (approve/reject inline — always your explicit decision, recorded with your identity), knowledge sources.
- **@springup** chat participant: read-only (`/status`, `/todo`, `/actions`, `/whyBlocked`, `/explain`, `/guide`, `/cost`, `/versions`). It never runs phases or approves.
- **Tokens:** `Spring Upgrade: Set Confluence token` / `Set Artifactory token` store them in VS Code SecretStorage; they are passed to the core in memory only.
- **Models:** `sbu.modelSource = vscode` uses VS Code language models, still filtered by the policy `llm.allowedModels`, mode and budgets.

Requires a trusted workspace with a root `pom.xml`, Git, Maven and the JDKs named in the policy. Push, PR creation, CI and deployment stay with the developer.
