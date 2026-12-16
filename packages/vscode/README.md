# Spring Upgrade Agent for VS Code

Deterministic Spring Boot upgrades from a policy embedded in the extension and OpenRewrite — no Confluence, no
Artifactory, no model.

- **First start:** asks for the Maven installation directory and a JDK 17+ directory, writes them into the embedded
  policy at `.spring-upgrade/policy/policy.yaml` (git-ignored, never committed), then lists the standard versions above
  the project's version (2.7.11, 3.1.5, 3.2.5, 3.3.2, 3.4.5, 3.5.8, 3.5.16, 4.1.1). Pick one and the upgrade runs.
- **Dashboard** (Activity Bar → Spring Upgrade): source/target, jumps, next step, plan hash; Start / Next step / Pause;
  *Target…*, *Maven / JDK paths…*, policy and report.
- **Views:** work list (phases, steps, gates), developer actions (what you must fix by hand), and the decisions that
  wait for you (only real choices; everything else is recorded by the policy).
- **@springup** chat participant: read-only (`/status`, `/todo`, `/actions`, `/whyBlocked`, `/explain`, `/guide`, `/versions`).

Requires a trusted workspace with a root `pom.xml`, Git, Maven and a JDK 17+. Push, PR creation, CI and deployment stay
with the developer.
