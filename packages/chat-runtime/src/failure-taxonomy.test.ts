import assert from "node:assert/strict";
import test from "node:test";

import {
  classifyExecutionFailureV1,
  fallbackFailureCode,
} from "./chat-loop-helpers.js";
import { ChatLoopFailureError } from "./chat-loop-types.js";

test("classifies all 10 Phase 1.9 execution failure categories accurately", () => {
  // 1. insufficient_api_credit — zero retries even WITHOUT HTTP 402
  for (const err of [
    new Error("out of usage credits for this billing period"),
    new Error("insufficient_balance: account balance exhausted"),
    Object.assign(new Error("payment required"), { status: 402 }),
    new Error("credit balance is too low"),
  ]) {
    const classified = classifyExecutionFailureV1(err);
    assert.equal(classified.category, "insufficient_api_credit");
    assert.equal(classified.retryable, false);
    assert.equal(classified.failFast, true);
    assert.equal(classified.maxRetriesSameModel, 0);
    assert.equal(classified.penaliseModelScorecard, false);
    // `fallbackFailureCode` signals `"rate_limited"` so Auto can immediately
    // switch to another funded provider with zero same-provider retries/sleeps.
    assert.equal(fallbackFailureCode(err), "rate_limited");
  }

  // 2. temporary_network_failure
  const netErr = Object.assign(new Error("terminated"), {
    cause: Object.assign(new Error("socket reset"), { code: "ECONNRESET" }),
  });
  assert.equal(
    classifyExecutionFailureV1(netErr).category,
    "temporary_network_failure",
  );
  assert.equal(
    classifyExecutionFailureV1(netErr).preferSameModelToPreserveCache,
    true,
  );

  // 3. provider_outage
  const outageErr = Object.assign(new Error("bad gateway"), { status: 502 });
  assert.equal(
    classifyExecutionFailureV1(outageErr).category,
    "provider_outage",
  );

  // 4. rate_limiting
  const rateErr = Object.assign(new Error("too many requests"), {
    status: 429,
  });
  assert.equal(classifyExecutionFailureV1(rateErr).category, "rate_limiting");
  assert.equal(fallbackFailureCode(rateErr), "rate_limited");

  // 5. context_exhaustion
  const ctxErr = new Error("prompt exceeded provider context limit");
  assert.equal(
    classifyExecutionFailureV1(ctxErr).category,
    "context_exhaustion",
  );
  assert.equal(
    classifyExecutionFailureV1(ctxErr).preferSameModelToPreserveCache,
    true,
  );

  // 6. unsupported_capability
  const capErr = Object.assign(new Error("image input not supported"), {
    status: 400,
  });
  assert.equal(
    classifyExecutionFailureV1(capErr).category,
    "unsupported_capability",
  );

  // 7. invalid_tool_call
  const toolErr = new ChatLoopFailureError(
    "provider_tool_stream_invalid",
    "Provider emitted an incomplete tool-call start.",
    true,
  );
  assert.equal(
    classifyExecutionFailureV1(toolErr).category,
    "invalid_tool_call",
  );
  assert.equal(
    classifyExecutionFailureV1(toolErr).preferSameModelToPreserveCache,
    true,
  );

  // 8. environment_failure — MUST NOT penalise model scorecard
  const envErr = new Error("spawn git ENOENT: command not found");
  const envClassified = classifyExecutionFailureV1(envErr);
  assert.equal(envClassified.category, "environment_failure");
  assert.equal(envClassified.penaliseModelScorecard, false);
  assert.equal(envClassified.shouldEscalateAfterRetries, false);

  // 9. verification_failure — keep same model to repair first
  const verErr = new Error("AssertionError: test failed in billing.test.ts");
  const verClassified = classifyExecutionFailureV1(verErr);
  assert.equal(verClassified.category, "verification_failure");
  assert.equal(verClassified.preferSameModelToPreserveCache, true);
  assert.equal(verClassified.penaliseModelScorecard, false);

  // 10. reasoning_failure
  const reasonErr = new Error("model returned contradictory final answer");
  assert.equal(
    classifyExecutionFailureV1(reasonErr).category,
    "reasoning_failure",
  );
});
