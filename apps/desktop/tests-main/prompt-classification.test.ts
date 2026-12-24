import assert from "node:assert/strict";
import test from "node:test";

import { classifyUserPrompt } from "../src/main/prompt-classification.js";

test("main classifies explicit sensitive material before provider selection", () => {
  assert.deepEqual(
    classifyUserPrompt("Confidential settlement proposal for Project X"),
    {
      classification: "confidential",
      reasonCode: "explicit_confidential",
    },
  );
  assert.deepEqual(classifyUserPrompt("api_key=never-send-this-value"), {
    classification: "restricted",
    reasonCode: "explicit_restricted",
  });
});

test("renderer preference can raise but cannot lower the main decision", () => {
  assert.equal(
    classifyUserPrompt("Ordinary planning question", "confidential")
      .classification,
    "confidential",
  );
  assert.equal(
    classifyUserPrompt("password=never-send-this-value", "internal")
      .classification,
    "restricted",
  );
});

test("large pasted material is conservatively classified without brick-walling normal 10-50 line prompts", () => {
  // Normal 10-50 line markdown/code prompts remain internal (not falsely classified confidential).
  const fortyLineMarkdown = Array.from(
    { length: 40 },
    (_, i) => `- Step ${i + 1}: review normal markdown bullet`,
  ).join("\n");
  assert.deepEqual(classifyUserPrompt(fortyLineMarkdown), {
    classification: "internal",
    reasonCode: "main_default",
  });
  assert.equal(
    classifyUserPrompt("x".repeat(2_500)).classification,
    "internal",
  );

  // Genuine large pastes (120+ lines or 12,000+ chars) remain conservatively confidential.
  const oneHundredTwentyLines = Array.from(
    { length: 120 },
    (_, i) => `line ${i + 1}`,
  ).join("\n");
  assert.deepEqual(classifyUserPrompt(oneHundredTwentyLines), {
    classification: "confidential",
    reasonCode: "large_pasted_material",
  });
  assert.deepEqual(classifyUserPrompt("x".repeat(12_000)), {
    classification: "confidential",
    reasonCode: "large_pasted_material",
  });
  assert.equal(
    classifyUserPrompt("What is the weather?").classification,
    "internal",
  );
  // F01 non-downgrade still holds for large pasted material too.
  assert.equal(
    classifyUserPrompt("x".repeat(12_000), "internal").classification,
    "confidential",
  );
});
