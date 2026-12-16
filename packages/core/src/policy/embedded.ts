/**
 * The policy shipped inside the agent. Every version, recipe and decision is fixed here, so an upgrade is fully
 * deterministic and needs no Confluence, Artifactory or model. The only machine-specific values are the Maven and
 * JDK paths, filled in when the policy file is created (and that file is git-ignored: it is never committed).
 *
 * Versions were checked against Maven Central; the OpenRewrite set (rewrite-maven-plugin 6.46.1, rewrite-spring
 * 6.37.1, rewrite-migrate-java 3.42.0) was checked with `rewrite:discover`, which lists every recipe used below.
 */

/** Spring Boot versions a project can be upgraded to (never below its current version). */
export const STANDARD_BOOT_VERSIONS = ['2.7.11', '3.1.5', '3.2.5', '3.3.2', '3.4.5', '3.5.8', '3.5.16', '4.1.1'] as const;

export const REWRITE_PLUGIN_VERSION = '6.46.1';
export const REWRITE_SPRING = 'org.openrewrite.recipe:rewrite-spring:6.37.1';
export const REWRITE_MIGRATE_JAVA = 'org.openrewrite.recipe:rewrite-migrate-java:3.42.0';

const B2 = 'org.openrewrite.java.spring.boot2';
const B3 = 'org.openrewrite.java.spring.boot3';
const B4 = 'org.openrewrite.java.spring.boot4';

/**
 * OpenRewrite recipe per jump (source minor -> next stop). Each UpgradeSpringBoot_X_Y composite chains every earlier
 * one, so a jump over a minor that is not a stop (2.7 -> 3.1 includes 3.0) stays complete. rewrite-spring has no
 * UpgradeSpringBoot_4_1 composite: 4.1 is UpgradeSpringBoot_4_0 plus SpringBootProperties_4_1. A same-minor key
 * (3.5->3.5) is the patch upgrade inside a minor (3.5.8 -> 3.5.16). The composites move versions to the newest
 * patch of their minor; step F3.5 then pins the exact policy version, so the result never depends on "latest".
 */
export const EMBEDDED_RECIPES: Record<string, string> = {
  ...Object.fromEntries(['1.5', '2.0', '2.1', '2.2', '2.3', '2.4', '2.5', '2.6', '2.7'].map((m) => [`${m}->2.7`, `${B2}.UpgradeSpringBoot_2_7`])),
  '2.7->3.1': `${B3}.UpgradeSpringBoot_3_1`,
  '3.0->3.1': `${B3}.UpgradeSpringBoot_3_1`,
  '3.1->3.1': `${B3}.UpgradeSpringBoot_3_1`,
  '3.1->3.2': `${B3}.UpgradeSpringBoot_3_2`,
  '3.2->3.2': `${B3}.UpgradeSpringBoot_3_2`,
  '3.2->3.3': `${B3}.UpgradeSpringBoot_3_3`,
  '3.3->3.3': `${B3}.UpgradeSpringBoot_3_3`,
  '3.3->3.4': `${B3}.UpgradeSpringBoot_3_4`,
  '3.4->3.4': `${B3}.UpgradeSpringBoot_3_4`,
  '3.4->3.5': `${B3}.UpgradeSpringBoot_3_5`,
  '3.5->3.5': `${B3}.UpgradeSpringBoot_3_5`,
  '3.5->4.1': `${B4}.UpgradeSpringBoot_4_0,${B4}.SpringBootProperties_4_1`,
  '4.0->4.1': `${B4}.UpgradeSpringBoot_4_0,${B4}.SpringBootProperties_4_1`,
  '4.1->4.1': `${B4}.UpgradeSpringBoot_4_0,${B4}.SpringBootProperties_4_1`,
};

export interface EmbeddedPolicyPaths { mavenHome?: string; javaHome?: string }

/** YAML double-quoted scalar (JSON strings are valid YAML; Windows backslashes stay intact). */
const q = (s: string) => JSON.stringify(s);

/** The policy file text with the user's Maven and JDK paths (unset paths stay placeholders). */
/** Source label of a policy that lives only in memory (no file in the project). */
export const EMBEDDED_POLICY_SOURCE = 'embedded policy (Spring Upgrade extension)';

export function renderEmbeddedPolicy(paths: EmbeddedPolicyPaths = {}): string {
  const recipes = Object.entries(EMBEDDED_RECIPES).map(([k, r]) => `      ${q(k)}: { recipe: ${q(r)}, artifacts: [${q(REWRITE_SPRING)}] }`).join('\n');
  return `# Spring Upgrade Agent policy (embedded in the agent).
# Generated on this machine and git-ignored: it is never committed.
# Only the two paths below are yours to set; every other value is fixed by the agent so that the
# upgrade is deterministic (no Confluence, no Artifactory, no model).
version: 1

tools:
  maven:
    home: ${q(paths.mavenHome || '<path to the Maven installation>')}
  rewrite:
    plugin: ${q(REWRITE_PLUGIN_VERSION)}
    recipes:
${recipes}

java:
  # One JDK for every build (JDK 17 or newer; it also compiles Java 8/11 projects).
  home: ${q(paths.javaHome || '<path to a JDK 17+ installation>')}
  # Minimum Java per Boot minor (keys apply from that minor upwards).
  required: { "2.7": 8, "3.1": 17 }
  migration:
    enabled: true
    recipes: { "17": "org.openrewrite.java.migrate.UpgradeToJava17" }
    artifacts: [${q(REWRITE_MIGRATE_JAVA)}]

chain:
  # Never skips a stop: 3.4.x -> 4.1.1 runs 3.4 -> 3.5 (3.5.16) -> 4.1.
  stops: ["2.7", "3.1", "3.2", "3.3", "3.4", "3.5", "4.1"]
  allowedTargets: ["2.7", "3.1", "3.2", "3.3", "3.4", "3.5", "4.1"]

boot:
  # Upgrade targets offered to the developer (only versions above the project's current version).
  standardVersions: [${STANDARD_BOOT_VERSIONS.map(q).join(', ')}]
  # Exact version used when a stop is passed on the way to a higher target.
  pins:
    "2.7": "2.7.11"
    "3.1": "3.1.5"
    "3.2": "3.2.5"
    "3.3": "3.3.2"
    "3.4": "3.4.5"
    "3.5": "3.5.16"
    "4.1": "4.1.1"

cloud:
  # Applied only when the project uses Spring Cloud.
  trains:
    "2.7": { train: "2021.0", version: "2021.0.9" }
    "3.1": { train: "2022.0", version: "2022.0.5" }
    "3.2": { train: "2023.0", version: "2023.0.6" }
    "3.3": { train: "2023.0", version: "2023.0.6" }
    "3.4": { train: "2024.0", version: "2024.0.3" }
    "3.5": { train: "2025.0", version: "2025.0.3" }
    "4.1": { train: "2025.1", version: "2025.1.5", minimum: "2025.1.2" }

dependencies:
  banned: []
  allowedJvmFlags: []

build:
  mavenArgs: []
  timeoutMinutes: 60
  rerunFailingTestsCount: 1
  startup:
    healthUrl: "http://localhost:8080/actuator/health"
    timeoutSeconds: 180

deployment:
  environments: ["dev", "test", "prod"]
  ceiling: "test"

changeRequest:
  required: false

# Fully deterministic: OpenRewrite and the policy do the work, no model is used.
llm:
  mode: "off"
  provider: "none"

# Steps record their approval from this policy; only the kinds listed under human wait for the developer.
approvals:
  auto: true
  human: ["model-patch"]

# Knowledge the runbook needs, fixed by the policy (no external pages).
knowledge:
  PRECHECKS: { items: [] }
  TOOLING_APPROVAL: { approvedBy: "embedded policy", reference: ${q(`rewrite-maven-plugin ${REWRITE_PLUGIN_VERSION}, ${REWRITE_SPRING}, ${REWRITE_MIGRATE_JAVA}`)} }
  SMOKE_SUITE: { tests: [] }
  ENV_ORDER: { environments: ["dev", "test", "prod"] }
  DOCS: { tasks: [] }

gateContract:
  normalizeLineEndings: true
  intermediateEnterpriseTolerance: false
`;
}
