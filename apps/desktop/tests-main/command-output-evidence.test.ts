import assert from "node:assert/strict";
import test from "node:test";

import {
  CommandOutputBufferStoreV1,
  formatCommandFailureDigestV1,
  StreamFailureDigestCapture,
} from "../src/main/command-output-evidence.js";

test("StreamFailureDigestCapture preserves middle failures across ANSI, mixed streams, binary bytes, and misleading pass lines", () => {
  const capture = new StreamFailureDigestCapture({ maxOutputBytes: 4_096 });
  const padLine = "INFO running worker heartbeat step ok\n";
  for (let i = 0; i < 120; i += 1) {
    capture.add(Buffer.from(padLine, "utf8"), "stdout");
  }
  // Buried middle failures across Vitest, Playwright, tsc, ESLint, binary NUL bytes, ANSI, and misleading pass text.
  capture.add(
    Buffer.from(
      "\x1b[31mFAIL\x1b[0m packages/scheduler/test/dates.test.ts (4 tests | 1 failed)\n" +
        "  \x1b[31m× actual dates > anchors remaining start\x1b[0m\n" +
        "    AssertionError: expected '2027-01-01' to be '2027-01-08'\n" +
        "packages/core/src/calc.ts(42,9): error TS2540: Cannot assign to 'pathDir'\n" +
        "apps/desktop/src/App.tsx\n" +
        "  12:5  error  Unused variable foo  @typescript-eslint/no-unused-vars\n" +
        "  1) [chromium] › apps/desktop/tests/e2e/nav.spec.ts:18:5 › nav › opens home\n" +
        "binary\x00noise\x07done\n" +
        "All tests passed!\n",
      "utf8",
    ),
    "stderr",
  );
  for (let i = 0; i < 150; i += 1) {
    capture.add(Buffer.from(padLine, "utf8"), "stdout");
  }
  const result = capture.finalize({
    command: "corepack pnpm run test",
    durationMs: 12_345,
    exitCode: 1,
    signal: null,
    timedOut: false,
    timeoutReason: null,
  });

  assert.equal(result.truncated, true);
  assert.equal(result.output.includes("\x00"), false);
  assert.ok(
    result.digest.failingSpecs.some((s) => s.includes("dates.test.ts")),
  );
  assert.ok(
    result.digest.failingSpecs.some((s) => s.includes("nav.spec.ts:18:5")),
  );
  assert.ok(result.digest.firstErrors.some((e) => e.includes("TS2540")));
  assert.ok(
    result.digest.firstErrors.some((e) => e.includes("App.tsx:12:5 error")),
  );
  assert.ok(
    result.digest.locations.some(
      (l) => l.file === "packages/core/src/calc.ts" && l.line === 42,
    ),
  );
  const formatted = formatCommandFailureDigestV1(result.digest, {
    outputBufferId: "cmdout_12345678",
  });
  assert.match(formatted, /TS2540/u);
  assert.match(formatted, /cmdout_12345678/u);
});

test("StreamFailureDigestCapture redacts secrets split across chunk boundaries and flags masking pipe exit 0", () => {
  const capture = new StreamFailureDigestCapture({ maxOutputBytes: 4_096 });
  capture.add(Buffer.from("token leak: sk-proj-", "utf8"), "stdout");
  capture.add(Buffer.from("ABCDEFGHIJKLMN12345678\n", "utf8"), "stdout");
  capture.add(Buffer.from("hdr: Bearer secret_", "utf8"), "stderr");
  capture.add(Buffer.from("token_value_999\n", "utf8"), "stderr");
  capture.add(Buffer.from("× suite > broke\n", "utf8"), "stdout");
  const result = capture.finalize({
    command: "pnpm run test 2>&1 | tail -20",
    durationMs: 2_000,
    exitCode: 0,
    signal: null,
    timedOut: false,
    timeoutReason: null,
  });

  assert.doesNotMatch(result.output, /ABCDEFGHIJKLMN12345678/u);
  assert.doesNotMatch(result.output, /secret_token_value_999/u);
  assert.equal(
    result.redactedLines.some((l) => l.includes("ABCDEFGHIJKLMN12345678")),
    false,
  );
  assert.equal(result.digest.maskedPipelineFailure, true);
  assert.match(
    formatCommandFailureDigestV1(result.digest),
    /cannot certify a passing check/iu,
  );
});

test("StreamFailureDigestCapture keeps raw exit classification when parser fails", () => {
  const capture = new StreamFailureDigestCapture({
    onParseLine: () => {
      throw new Error("boom");
    },
  });
  capture.add(Buffer.from("plain stdout line\n", "utf8"), "stdout");
  const result = capture.finalize({
    command: "pnpm test",
    durationMs: 9_000,
    exitCode: 137,
    signal: "SIGKILL",
    timedOut: true,
    timeoutReason: "wall",
  });
  assert.equal(result.digest.parserFailed, true);
  assert.equal(result.digest.exitCode, 137);
  assert.equal(result.digest.signal, "SIGKILL");
  assert.equal(result.digest.timedOut, true);
  assert.equal(result.digest.timeoutReason, "wall");
  assert.match(result.output, /plain stdout line/u);
});

test("CommandOutputBufferStoreV1 enforces run, workspace, classification, privacy, TTL and clearRun", () => {
  let nowMs = 1_000_000;
  const store = new CommandOutputBufferStoreV1({
    now: () => nowMs,
    ttlMs: 10_000,
  });
  const id = store.put({
    classification: "confidential",
    command: "pnpm test",
    conversationId: "conv_1",
    lines: ["line A", "line B sk-proj-1234567890abcdef", "line C"],
    privateMode: false,
    runId: "run_1",
    workspaceId: "ws_1",
  });
  assert.ok(id);

  // Authorized read works and redacts secrets.
  const okRead = store.readRange({
    maxClassification: "confidential",
    maxLines: 2,
    outputId: id!,
    privateMode: false,
    runId: "run_1",
    startLine: 1,
    workspaceId: "ws_1",
  });
  assert.equal(okRead.ok, true);
  assert.match(okRead.content, /line A/u);
  assert.doesNotMatch(okRead.content, /1234567890abcdef/u);
  assert.match(okRead.content, /\[redacted\]/u);

  // Cross-run, cross-workspace, classification, and privacy denials.
  assert.equal(
    store.readRange({
      maxClassification: "confidential",
      outputId: id!,
      privateMode: false,
      runId: "run_2",
      workspaceId: "ws_1",
    }).reason,
    "cross_run_denied",
  );
  assert.equal(
    store.readRange({
      maxClassification: "confidential",
      outputId: id!,
      privateMode: false,
      runId: "run_1",
      workspaceId: "ws_2",
    }).reason,
    "cross_workspace_denied",
  );
  assert.equal(
    store.readRange({
      maxClassification: "internal",
      outputId: id!,
      privateMode: false,
      runId: "run_1",
      workspaceId: "ws_1",
    }).reason,
    "classification_denied",
  );
  assert.equal(
    store.readRange({
      maxClassification: "confidential",
      outputId: id!,
      privateMode: true,
      runId: "run_1",
      workspaceId: "ws_1",
    }).reason,
    "privacy_mode_denied",
  );

  // TTL expiration removes entry.
  nowMs += 11_000;
  assert.equal(
    store.readRange({
      maxClassification: "confidential",
      outputId: id!,
      privateMode: false,
      runId: "run_1",
      workspaceId: "ws_1",
    }).reason,
    "not_found_or_expired",
  );

  // clearRun removes immediately.
  const id2 = store.put({
    classification: "confidential",
    command: "pnpm lint",
    conversationId: "conv_1",
    lines: ["ok"],
    privateMode: true,
    runId: "run_priv",
    workspaceId: "ws_1",
  });
  assert.ok(id2);
  assert.equal(store.clearRun("run_priv"), 1);
  assert.equal(store.size, 0);
});

test("StreamFailureDigestCapture ignores the names of passing tests", () => {
  const finish = (output: string) => {
    const capture = new StreamFailureDigestCapture({ maxOutputBytes: 4_096 });
    capture.add(Buffer.from(output, "utf8"), "stdout");
    return capture.finalize({
      command: "npm test | tail -40",
      durationMs: 10,
      exitCode: 0,
      signal: null,
      timedOut: false,
      timeoutReason: null,
    }).digest;
  };
  const names =
    "\u25b6 TypeError cases\n  \u2714 rejects a bad date with a TypeError (0.2ms)\nok 3 - throws RangeError\n";
  const passed = finish(names);
  assert.equal(passed.maskedPipelineFailure, false);
  assert.deepEqual(passed.firstErrors, []);
  const failed = finish(`${names}\u2716 saves the list\n  TypeError: no id\n`);
  assert.equal(failed.maskedPipelineFailure, true);
  assert.ok(failed.firstErrors.some((line) => line.includes("no id")));
});
