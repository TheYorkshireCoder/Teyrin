import assert from "node:assert/strict";
import test from "node:test";

import {
  fallbackFailureCode,
  isContextLengthError,
} from "./chat-loop-helpers.js";

test("fallbackFailureCode classifies nested ECONNRESET inside TypeError terminated cause safely", () => {
  const socketErr = Object.assign(new Error("read ECONNRESET"), {
    code: "ECONNRESET",
  });
  const terminated = new TypeError("terminated", { cause: socketErr });
  assert.equal(fallbackFailureCode(terminated), "network");

  // Bare terminated without transport cause must NOT be treated as transient
  assert.equal(fallbackFailureCode(new TypeError("terminated")), undefined);
  assert.equal(
    fallbackFailureCode(new Error("Session terminated by policy")),
    undefined,
  );

  // Cyclic cause chains must terminate cleanly without throwing
  const cyclic: { cause?: unknown; message: string } = {
    message: "terminated",
  };
  cyclic.cause = cyclic;
  assert.equal(
    fallbackFailureCode(
      Object.assign(new TypeError("terminated"), { cause: cyclic }),
    ),
    undefined,
  );

  // AbortError is user cancellation and must never retry
  const abortErr = new Error("The operation was aborted.");
  abortErr.name = "AbortError";
  assert.equal(fallbackFailureCode(abortErr), undefined);
  assert.equal(
    fallbackFailureCode(new TypeError("terminated", { cause: abortErr })),
    undefined,
  );

  // Structured network codes across depth <= 5
  for (const code of [
    "ECONNRESET",
    "EPIPE",
    "ETIMEDOUT",
    "UND_ERR_SOCKET",
    "ERR_STREAM_PREMATURE_CLOSE",
  ]) {
    const wrapped = new TypeError("terminated", {
      cause: { cause: { code, message: "stream dropped" }, message: "inner" },
    });
    assert.equal(fallbackFailureCode(wrapped), "network", code);
  }

  // Deep chain beyond maxDepth (5) stops safely
  let deep: Record<string, unknown> = {
    code: "ECONNRESET",
    message: "read ECONNRESET",
  };
  for (let i = 0; i < 8; i += 1) {
    deep = { cause: deep, message: `wrap-${i}` };
  }
  assert.equal(
    fallbackFailureCode(Object.assign(new TypeError("terminated"), deep)),
    undefined,
  );

  // Context length error helper unaffected
  assert.equal(
    isContextLengthError(
      Object.assign(new Error("prompt is too long"), { status: 400 }),
    ),
    true,
  );
});

test("fallbackFailureCode handles nested HTTP 402/429/503 without treating 402 as network", () => {
  const err402 = new Error("wrapped billing error", {
    cause: Object.assign(new Error("Insufficient Balance"), { status: 402 }),
  });
  assert.equal(fallbackFailureCode(err402), "rate_limited");

  const err503 = new Error("wrapped upstream error", {
    cause: Object.assign(new Error("Service Unavailable"), { status: 503 }),
  });
  assert.equal(fallbackFailureCode(err503), "unavailable");
});
