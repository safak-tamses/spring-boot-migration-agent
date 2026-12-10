/** Example policy written by `sbu init`. Placeholders are deliberate: they are not approved pins. */
export const EXAMPLE_POLICY = `# Spring Upgrade Agent policy (example)
# Every <...> value is a placeholder. Fill it ONLY with values approved by your platform team.
# Planning refuses to run while a value the plan needs is still a placeholder.
version: 1

chain:
  # Policy stops: the agent never skips an intermediate stop (R1).
  stops: ["2.7", "3.0", "3.1", "3.2", "3.3", "3.4", "3.5", "4.0"]
  allowedTargets: ["3.5", "4.0"]

boot:
  pins:
    "2.7": "<approved 2.7.x>"
    "3.0": "<approved 3.0.x>"
    "3.1": "<approved 3.1.x>"
    "3.2": "<approved 3.2.x>"
    "3.3": "<approved 3.3.x>"
    "3.4": "<approved 3.4.x>"
    "3.5": "<approved 3.5.x>"
    "4.0": "<approved 4.0.x>"

java:
  # Minimum Java per Boot minor (keys apply from that minor upwards).
  required: { "2.7": 8, "3.0": 17 }
  jdkHomes:
    "17": "<path to JDK 17>"
    "21": "<path to JDK 21>"
  migration:
    enabled: false

tools:
  rewrite:
    plugin: "<rewrite-maven-plugin version>"
    recipes:
      "2.7->3.0": { recipe: "org.openrewrite.java.spring.boot3.UpgradeSpringBoot_3_0", artifacts: ["<org.openrewrite.recipe:rewrite-spring:version>"] }
      "3.4->3.5": { recipe: "org.openrewrite.java.spring.boot3.UpgradeSpringBoot_3_5", artifacts: ["<org.openrewrite.recipe:rewrite-spring:version>"] }

cloud:
  trains: {}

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
  pattern: "^CR-[0-9]+$"

# confluence: { baseUrl: "https://confluence.example.com", cql: "space = UPG and label = spring-upgrade" }
# artifactory: { baseUrl: "https://artifactory.example.com/artifactory", repository: "maven-remote" }

llm:
  mode: bounded        # off | suggest (suggestions only) | bounded (applied, measured, approved by you)
  provider: copilot    # copilot (VS Code / GitHub Copilot, default) | local (OpenAI-compatible endpoint) | anthropic | openai | none
  # small: "gpt-4.1"   # empty: the recommended model the provider offers
  # default: "gpt-4.1"
  # Local LLM example:
  #   provider: local
  #   baseUrl: "http://localhost:11434/v1"   # Ollama; LM Studio: http://localhost:1234/v1; or a corporate gateway
  #   small: "qwen2.5-coder:14b"
  #   apiKeyEnv: "MY_GATEWAY_KEY"            # only if the endpoint needs a key (name of an environment variable)
  allowedModels: ["*"]
  budget: { maxCallsPerPhase: 10, maxTokensPerRun: 200000 }
  pricing: {}

gateContract:
  normalizeLineEndings: true
  intermediateEnterpriseTolerance: false
`;

export const EXAMPLE_KNOWLEDGE = `# Upgrade knowledge (example)

Each block below is a knowledge *source*. It becomes usable only after
\`sbu knowledge propose\`, a human \`sbu approve <id>\` and \`sbu knowledge lock\`.

## Prechecks
<!-- slot: PRECHECKS -->
\`\`\`json
{ "items": [ { "id": "owner", "text": "Service owner informed about the upgrade" } ] }
\`\`\`

## Tooling approval
<!-- slot: TOOLING_APPROVAL -->
\`\`\`json
{ "approvedBy": "<security team>", "reference": "<ticket>" }
\`\`\`

## Smoke suite
<!-- slot: SMOKE_SUITE -->
\`\`\`json
{ "tests": ["*SmokeTest", "*ApplicationTests"] }
\`\`\`

## Environment order
<!-- slot: ENV_ORDER -->
\`\`\`json
{ "environments": ["dev", "test", "prod"], "changeWindow": "<window>", "rollbackPlan": "<link>" }
\`\`\`

## Docs
<!-- slot: DOCS -->
\`\`\`json
{ "tasks": [ { "id": "release-notes", "text": "Update service release notes" } ] }
\`\`\`
`;
