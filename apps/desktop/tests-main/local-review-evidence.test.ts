import assert from "node:assert/strict";
import test from "node:test";
import { MODEL_CONTRACT_VERSION, type ModelRequest } from "@teyrin/contracts";
import {
  estimateModelRequestTokens,
  fitModelRequestToPromptTokenLimit,
} from "../src/main/founder-runtime-routing-helpers.js";
import { loadLocalReviewEvidence } from "../src/main/local-review-evidence.js";

test("local reviews load the roadmap and named workspace files", async () => {
  const paths: string[] = [];
  const evidence = await loadLocalReviewEvidence(
    "Review the roadmap and `src/trials.py`. Also see ../outside.py and /tmp/private.py.",
    async (path) => {
      paths.push(path);
      return `${path} (1 lines)\n     1  evidence from ${path}\n`;
    },
  );
  assert.deepEqual(paths, ["ROADMAP.md", "src/trials.py"]);
  assert.match(evidence ?? "", /evidence from ROADMAP\.md/u);
  assert.match(evidence ?? "", /evidence from src\/trials\.py/u);
});

test("local review evidence distinguishes missing files from excerpts", async () => {
  assert.equal(
    await loadLocalReviewEvidence(
      "Review docs/ROADMAP.md and src/trials.py",
      async (path) => {
        if (path === "src/trials.py") throw new Error("Read refused");
        return `No such file: ${path}`;
      },
    ),
    "docs/ROADMAP.md: no file excerpt available\n\nsrc/trials.py: no file excerpt available",
  );
});

test("local context fitting keeps current review evidence before background", () => {
  const request: ModelRequest = {
    contractVersion: MODEL_CONTRACT_VERSION,
    id: "review",
    model: "local",
    requirements: {
      dataClassifications: ["confidential"],
      effectiveDataClassification: "confidential",
      minContextTokens: 1,
    },
    role: "reasoner",
    taskId: "review",
    messages: [
      {
        id: "project_decisions",
        role: "user",
        sourceTrust: "external",
        content: [{ type: "text", text: "Earlier decision ".repeat(800) }],
      },
      {
        id: "workspace_review_current",
        role: "user",
        sourceTrust: "external",
        content: [
          {
            type: "text",
            text: "ROADMAP.md line 44: cumulative trial tracking",
          },
        ],
      },
      {
        id: "current_prompt",
        role: "user",
        sourceTrust: "user",
        content: [{ type: "text", text: "Review the roadmap." }],
      },
    ],
  };
  assert.deepEqual(
    fitModelRequestToPromptTokenLimit(request, 512).messages.map(
      ({ id }) => id,
    ),
    ["workspace_review_current", "current_prompt"],
  );
});

test("a long web page never pushes out what Teyrin knows about the owner", () => {
  const text = (id: string, value: string, trust: "external" | "user") => ({
    content: [{ text: value, type: "text" as const }],
    id,
    role: "user" as const,
    sourceTrust: trust,
  });
  const facts = "Your dog is called Mylo. Your daughter is Maeve.";
  const request = (webChars: number): ModelRequest => ({
    contractVersion: MODEL_CONTRACT_VERSION,
    id: "outing",
    messages: [
      {
        content: [{ text: "Core rules. ".repeat(650), type: "text" }],
        id: "policy_core",
        role: "system",
        sourceTrust: "system",
      },
      text(
        "memory_profile_1",
        `${facts}\n${"Other. ".repeat(200)}`,
        "external",
      ),
      text("memory_loose", "You like tea.", "external"),
      text(
        "prefetched_public_web_1",
        `Only assistance dogs may go in.\n${"More. ".repeat(webChars / 6)}`,
        "external",
      ),
      text("history_now", "Can dogs go to the castle?", "user"),
    ],
    model: "local",
    requirements: {
      dataClassifications: ["internal"],
      effectiveDataClassification: "internal",
      minContextTokens: 1,
    },
    role: "reasoner",
    taskId: "outing",
  });
  // 4K is what a computer short of memory allows a local model.
  for (const [webChars, limit] of [
    [8_000, 4_096],
    [30_000, 4_096],
    [60_000, 8_192],
    [8_000, 3_000],
  ] as const) {
    const fitted = fitModelRequestToPromptTokenLimit(request(webChars), limit);
    const sent = JSON.stringify(fitted.messages);
    const label = `${webChars} characters of web text in ${limit} tokens`;
    assert.match(sent, /Mylo.*Maeve/u, label);
    assert.match(sent, /Only assistance dogs may go in/u, label);
    assert.match(sent, /Can dogs go to the castle/u, label);
    assert.ok(estimateModelRequestTokens(fitted) <= limit, label);
  }
});
