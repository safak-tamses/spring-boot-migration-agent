# Spring Upgrade Agent for VS Code

Deterministic Spring Boot upgrades from a policy embedded in the extension and OpenRewrite — no Confluence, no
Artifactory, no model, and no views: everything runs from the command palette (Ctrl+Shift+P / Cmd+Shift+P →
*Spring Upgrade: …*), progress goes to the *Spring Upgrade* output channel.

- **First start:** asks for the Maven installation directory and a JDK 17+ directory once per machine and keeps them in
  the user settings `sbu.mavenHome` / `sbu.javaHome`. The policy stays inside the extension: nothing is written to the
  project. Then it lists the standard versions above the project's version (2.7.11, 3.1.5, 3.2.5, 3.3.2, 3.4.5, 3.5.8,
  3.5.16, 4.1.1). Pick the base branch and the version, then enter the work item (`COMPASS-1234`; every commit message
  starts with it) and the branch name (proposed `upgrade/spring-boot-<version>-<work item>`); the upgrade runs.
  Commits are made as you (your `git config user.name` / `user.email`); without them the run stops before committing.
- **Spring Upgrade: Start upgrade…** — the same flow later; an upgrade already started simply continues.
- **Spring Upgrade: Show status** — source/target, phases, next step and anything you must do, in the output channel.
- **Run / resume, Run next step, Pause / cancel, Select target version…, Set Maven and JDK paths…, Approve…/Reject…
  (only real choices), Open report/todo, Show embedded policy, Restart failed phase…, Recover interrupted step…**

The Spring Boot version may be declared in the project or come from a company parent POM whose version follows Boot
(`3.4.5-SNAPSHOT` → `3.5.8-SNAPSHOT`); the agent then moves the parent and checks that it exists and brings the target.

The same upgrade runs from a terminal with the `sbu` CLI (`sbu wizard`, or `sbu init`, `sbu target`, `sbu run`).

Requires a trusted workspace with a root `pom.xml`, Git, Maven and a JDK 17+. Push, PR creation, CI and deployment stay
with the developer.
