import assert from "node:assert/strict";
import test from "node:test";

import {
  type TASK_CATEGORIES_V1,
  classifyNaturalLanguageTaskV1,
} from "../src/main/task-classifier.js";

test("classifies all 17 Phase 1.1 task categories deterministically", () => {
  const cases: readonly [
    string,
    (typeof TASK_CATEGORIES_V1)[number],
    Partial<{
      attachmentExtensions: readonly string[];
      codingSessionActive: boolean;
      explicitMode: "ask" | "auto" | "build" | "orchestrate" | "plan";
      hasProjectFolder: boolean;
    }>,
  ][] = [
    ["Hello there!", "casual_conversation", {}],
    ["What is the capital of Scotland?", "simple_question", {}],
    ["Web search the latest Node.js LTS version", "web_search", {}],
    [
      "Research and compare cloud hosting providers with cited sources",
      "research",
      {},
    ],
    [
      "Generate a formal PDF progress report for the client",
      "document_generation",
      {},
    ],
    [
      "Create an Excel spreadsheet cost comparison with formulas",
      "spreadsheet_creation",
      {},
    ],
    [
      "Create a PowerPoint presentation slide deck for the steering group",
      "presentation_creation",
      {},
    ],
    [
      "Investigate the repository to find all usages of UsageLog",
      "repository_investigation",
      { hasProjectFolder: true },
    ],
    [
      "Explain how this function works without editing anything",
      "read_only_code_question",
      { hasProjectFolder: true },
    ],
    [
      "Create an implementation plan for the new authentication layer",
      "planning",
      { hasProjectFolder: true },
    ],
    [
      "Fix a small typo in the button label in ChatView",
      "small_code_change",
      { hasProjectFolder: true },
    ],
    [
      "Refactor the state machine across multiple packages for concurrency",
      "complex_engineering",
      { hasProjectFolder: true },
    ],
    [
      "Debug this TypeError stack trace crashing on startup",
      "debugging",
      { hasProjectFolder: true },
    ],
    [
      "Write regression unit tests and run vitest for the billing module",
      "testing",
      { hasProjectFolder: true },
    ],
    [
      "Orchestrate parallel workers and an architect to deliver these three modules",
      "multi_agent_orchestration",
      { hasProjectFolder: true },
    ],
    [
      "Build the macOS and Android apps and prepare the release",
      "build_and_deployment",
      { hasProjectFolder: true },
    ],
    [
      "Autonomously complete this comprehensive remediation programme end-to-end",
      "long_running_objective",
      { hasProjectFolder: true },
    ],
  ];

  const seen = new Set<string>();
  for (const [prompt, expected, extra] of cases) {
    const result = classifyNaturalLanguageTaskV1({ prompt, ...extra });
    assert.equal(result.category, expected, `Prompt failed: ${prompt}`);
    seen.add(result.category);
  }
  assert.equal(seen.size, 17);
});

test("preserves explicit read-only constraints and localOnly role mapping", () => {
  const ro = classifyNaturalLanguageTaskV1({
    explicitMode: "ask",
    hasProjectFolder: true,
    prompt: "Refactor the auth layer across all packages",
  });
  assert.equal(ro.readOnly, true);
  assert.equal(ro.requiresTools, false);

  const local = classifyNaturalLanguageTaskV1({
    localOnly: true,
    prompt: "Summarise this note",
  });
  assert.equal(local.recommendedRole, "local_offline_assistant");
});
