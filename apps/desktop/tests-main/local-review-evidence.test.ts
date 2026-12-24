import assert from "node:assert/strict";
import test from "node:test";
import { MODEL_CONTRACT_VERSION, type ModelRequest } from "@teyrin/contracts";
import { fitModelRequestToPromptTokenLimit } from "../src/main/founder-runtime-routing-helpers.js";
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
