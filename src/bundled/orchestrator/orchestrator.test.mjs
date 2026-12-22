// Orchestrator moved out of Self-hosted Agents into its own plugin: the core
// plugin has no Orchestrator UI, and Orchestrator registers an agent-settings tab without an in-chat worker card or worker picker, while
// the core Settings tab keeps Parallel conversations.
import { test } from "vitest";
import assert from "node:assert/strict";
import { pluginSource } from "../self-hosted-agents/test-helpers.mjs";

const core = pluginSource("self-hosted-agents");
const orchestrator = pluginSource("orchestrator");

test("Self-hosted Agents has no Orchestrator UI and keeps Parallel conversations", () => {
  assert.doesNotMatch(
    core,
    /OrchestratorSettings|orchestrator\.(tasks|set|cancel)/,
  );
  assert.match(core, /label:\s*"Parallel conversations"/);
  assert.doesNotMatch(core, /createOrchestrator|OrchestratorTab/);
});

test("Orchestrator keeps per-agent opt-in, and has no tab, in-chat card or worker picker", () => {
  assert.doesNotMatch(orchestrator, /registerTab\(/);
  assert.match(
    orchestrator,
    /"orchestrator\.set",\s*\{\s*pubkey,\s*enabled\s*\}/,
  );
  assert.match(
    orchestrator,
    /"orchestrator\.cancel",\s*\{\s*pubkey,\s*taskId\s*\}/,
  );
  assert.match(orchestrator, /"orchestrator\.tasks",\s*\{\s*pubkey\s*\}/);
  assert.doesNotMatch(orchestrator, /function OrchestratorCard/);
  assert.doesNotMatch(orchestrator, /function eligibleWorkerAgents/);
  assert.doesNotMatch(orchestrator, /title:\s*"Worker agent"/);
});
