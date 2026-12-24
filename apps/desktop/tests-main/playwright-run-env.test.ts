import assert from "node:assert/strict";
import { createServer } from "node:http";
import test from "node:test";

import { CodingPerformanceTelemetryTrackerV1 } from "../src/main/coding-performance-telemetry.js";
import { buildPlaywrightFailureAppendix } from "../src/main/playwright-failure-summary.js";
import {
  OwnedServerRegistryV1,
  allocateIsolatedLoopbackPort,
  buildIsolatedPlaywrightEnv,
  buildPlaywrightReplayCommand,
  canonicaliseVerificationRetryKey,
  detectForeignPortKillCommand,
  detectLogRedirectCommand,
  waitForHttpReady,
} from "../src/main/playwright-run-env.js";

test("allocateIsolatedLoopbackPort + waitForHttpReady verify readiness and respect cancellation", async () => {
  const port = await allocateIsolatedLoopbackPort();
  assert.ok(Number.isInteger(port) && port > 0 && port < 65_536);
  const server = createServer((_req, res) => {
    res.writeHead(200);
    res.end("ok");
  });
  await new Promise<void>((resolve) =>
    server.listen(port, "127.0.0.1", resolve),
  );
  try {
    const ready = await waitForHttpReady({
      timeoutMs: 2_000,
      url: `http://127.0.0.1:${port}/`,
    });
    assert.equal(ready.ready, true);
    assert.equal(ready.statusCode, 200);

    const ac = new AbortController();
    ac.abort();
    const cancelled = await waitForHttpReady({
      signal: ac.signal,
      timeoutMs: 2_000,
      url: `http://127.0.0.1:${port}/`,
    });
    assert.equal(cancelled.ready, false);
    assert.equal(cancelled.error, "aborted");
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("OwnedServerRegistryV1 cleans up ONLY owned PIDs and never disturbs an unrelated listener", async () => {
  const foreignServer = createServer((_req, res) => {
    res.writeHead(200);
    res.end("foreign");
  });
  await new Promise<void>((resolve) =>
    foreignServer.listen(0, "127.0.0.1", resolve),
  );
  const foreignPort = (foreignServer.address() as { port: number }).port;
  try {
    const killed: number[] = [];
    const registry = new OwnedServerRegistryV1({
      signalFn: (pid) => {
        killed.push(pid);
      },
    });
    registry.register({
      command: "vite preview --port 51234",
      fingerprint: "sha256:fp1",
      pid: 424242,
      port: 51234,
      runId: "run_owned",
      startedAtMs: Date.now(),
      workspaceId: "ws_1",
    });
    const compat = registry.findCompatible({
      command: "vite  preview --port 51234",
      fingerprint: "sha256:fp1",
      runId: "run_owned",
      workspaceId: "ws_1",
    });
    assert.equal(compat?.pid, 424242);

    const cleaned = registry.cleanupRun("run_owned");
    assert.deepEqual(cleaned, [424242]);
    assert.deepEqual(killed, [424242]);
    assert.equal(registry.size, 0);

    // Unrelated foreign server MUST still be alive and responding 200!
    const foreignCheck = await fetch(`http://127.0.0.1:${foreignPort}/`);
    assert.equal(foreignCheck.status, 200);
    assert.equal(await foreignCheck.text(), "foreign");
  } finally {
    await new Promise<void>((resolve) => foreignServer.close(() => resolve()));
  }
});

test("detects foreign port-kill prefixes, log redirects, canonicalises equivalent Playwright retries, and builds safe replay commands", () => {
  assert.equal(
    detectForeignPortKillCommand(
      "lsof -nP -iTCP:4173 -sTCP:LISTEN -t | xargs -r kill; pnpm test:e2e",
    ),
    true,
  );
  assert.equal(detectForeignPortKillCommand("pnpm test:e2e"), false);
  assert.equal(
    detectLogRedirectCommand(
      "corepack pnpm exec playwright test --reporter=line > e2e.log 2>&1",
    ),
    true,
  );
  assert.equal(
    detectLogRedirectCommand(
      "corepack pnpm exec playwright test --reporter=line",
    ),
    false,
  );

  const k1 = canonicaliseVerificationRetryKey(
    "corepack pnpm exec playwright test tests/a.spec.ts --reporter=line",
  );
  const k2 = canonicaliseVerificationRetryKey(
    "lsof -nP -iTCP:4173 -sTCP:LISTEN -t | xargs -r kill; CI= corepack pnpm exec playwright test tests/a.spec.ts --reporter=list",
  );
  const k3 = canonicaliseVerificationRetryKey(
    "corepack pnpm exec playwright test tests/b.spec.ts --reporter=line",
  );
  assert.equal(k1, k2);
  assert.notEqual(k1, k3);

  assert.equal(
    buildPlaywrightReplayCommand({
      specFile: "tests/e2e/planner.spec.ts",
      testTitle: "opens simulator from planner",
    }),
    'playwright test tests/e2e/planner.spec.ts -g "opens simulator from planner" --reporter=line',
  );
  assert.equal(
    buildPlaywrightReplayCommand({ specFile: "../evil.spec.ts" }),
    undefined,
  );

  const env = buildIsolatedPlaywrightEnv({ PATH: "/usr/bin" }, 49123);
  assert.equal(env["PLAYWRIGHT_PORT"], "49123");
  assert.equal(env["PLAYWRIGHT_BASE_URL"], "http://127.0.0.1:49123");
  assert.equal(env["PLAYWRIGHT_HTML_OPEN"], "never");
});

test("buildPlaywrightFailureAppendix surfaces route, targeted replay, screenshot and trace paths", async () => {
  const appendix = await buildPlaywrightFailureAppendix({
    command: "pnpm exec playwright test tests/e2e/nav.spec.ts",
    output: [
      "1) [chromium] › tests/e2e/nav.spec.ts:44:5 › nav continuity › opens simulator ───",
      "TimeoutError: locator.click: Timeout 30000ms exceeded.",
      "Waiting for getByTestId('nav-simulator') at http://127.0.0.1:4173/planner",
      "attachment: test-results/nav-continuity/trace.zip",
      "attachment: test-results/nav-continuity/test-failed-1.png",
    ].join("\n"),
  });
  assert.match(appendix, /Route: \/planner/u);
  assert.match(
    appendix,
    /Targeted replay: playwright test tests\/e2e\/nav\.spec\.ts/u,
  );
  assert.match(
    appendix,
    /Screenshot: test-results\/nav-continuity\/test-failed-1\.png/u,
  );
  assert.match(appendix, /Trace: test-results\/nav-continuity\/trace\.zip/u);
});

test("CodingPerformanceTelemetryTrackerV1 captures phase timings, duplicate reads, retries, and tokens", () => {
  const t = new CodingPerformanceTelemetryTrackerV1(1_000);
  t.recordPhase("model", 5_000);
  t.recordToolCall({
    durationMs: 20,
    isRead: true,
    readKey: "src/a.ts",
    toolName: "code.read",
  });
  t.recordToolCall({
    durationMs: 25,
    isRead: true,
    readKey: "src/a.ts",
    toolName: "code.read",
  });
  t.recordFileMutation();
  t.recordToolCall({
    durationMs: 15,
    isRead: true,
    readKey: "src/a.ts",
    toolName: "code.read",
  });
  t.recordToolCall({
    durationMs: 1_200,
    isBrowser: true,
    isVerification: true,
    toolName: "code.verify",
  });
  t.recordFailedRetry(true);
  t.recordRecoveryAttempt();
  t.recordTokens({ completionTokens: 1_400, reasoningTokens: 350 });

  const snap = t.snapshot(10_000);
  assert.equal(snap.totalWallMs, 9_000);
  assert.equal(snap.totalFileReads, 3);
  assert.equal(snap.duplicateFileReads, 1);
  assert.equal(snap.verificationMs, 1_200);
  assert.equal(snap.phaseMs.browser, 1_200);
  assert.equal(snap.phaseMs.model, 5_000);
  assert.equal(snap.failedRetries, 1);
  assert.equal(snap.repeatedEquivalentCommands, 1);
  assert.equal(snap.recoveryAttempts, 1);
  assert.equal(snap.completionTokens, 1_400);
  assert.equal(snap.reasoningTokens, 350);
});
