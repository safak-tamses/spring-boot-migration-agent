import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { parsePolicy } from '../src/policy/load.js';

export const tmp = (prefix = 'sbu-') => mkdtempSync(path.join(tmpdir(), prefix));

export const POLICY_YAML = `version: 1
chain: { stops: ["2.7", "3.0", "3.3", "3.4", "3.5"], allowedTargets: ["3.4", "3.5"] }
boot: { pins: { "2.7": "2.7.18", "3.0": "3.0.13", "3.3": "3.3.13", "3.4": "3.4.13", "3.5": "3.5.16" } }
java: { required: { "2.7": 8, "3.0": 17 }, jdkHomes: { "17": "/jdk17", "21": "/jdk21" } }
tools:
  rewrite:
    plugin: "6.46.1"
    recipes:
      "3.3->3.4": { recipe: "R34", artifacts: ["org.openrewrite.recipe:rewrite-spring:6.37.1"] }
      "3.4->3.5": { recipe: "R35", artifacts: ["org.openrewrite.recipe:rewrite-spring:6.37.1"] }
      "2.7->3.0": { recipe: "R30", artifacts: ["<rewrite-spring version>"] }
cloud: { trains: { "3.5": { train: "2025.0", version: "2025.0.0" } } }
deployment: { environments: ["dev", "test", "prod"], ceiling: "test" }
changeRequest: { required: false, pattern: "^CR-[0-9]+$" }
llm: { mode: off, allowedModels: ["claude-*"] }
`;
export const policy = (text = POLICY_YAML) => parsePolicy(text, 'policy.yaml');
