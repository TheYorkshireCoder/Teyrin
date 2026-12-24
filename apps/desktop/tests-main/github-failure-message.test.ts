import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { githubFailureMessage } from "../src/main/developer-runtime.js";

const REASONS = [
  "identity",
  "installation",
  "permission",
  "projection",
  "sync",
] as const;

describe("GitHub sync failures", () => {
  // The three causes behind a failed sync used to share one sentence -
  // "repair did not establish readable authority" - which named none of them
  // and suggested nothing. These messages are the only thing standing between
  // a person and guessing.
  it("says something different, and actionable, for each cause", () => {
    const messages = REASONS.map((reason) => githubFailureMessage(reason));
    assert.equal(
      new Set(messages).size,
      REASONS.length,
      "each cause must be distinguishable from the others",
    );
    for (const message of messages) {
      assert.ok(
        /Connectors|GitHub|repository/.test(message),
        `a repair must be named: ${message}`,
      );
      assert.ok(
        message.trim().endsWith("."),
        `a message must be a sentence: ${message}`,
      );
    }
  });

  it("explains rather than restates the code", () => {
    for (const reason of REASONS) {
      const message = githubFailureMessage(reason);
      // "permission" is the right English word for a permission problem, so
      // banning the term would be wrong. What must not happen is the code
      // standing in place of an explanation.
      assert.notEqual(message.trim().toLowerCase(), reason);
      assert.ok(
        message.split(" ").length >= 8,
        `a code is not an explanation: ${message}`,
      );
    }
  });
});
