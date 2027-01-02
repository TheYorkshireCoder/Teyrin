import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  HeadlessRunnerService,
  isWithinHeadlessQuietHoursV1,
} from "../src/main/headless-runner.js";
import {
  buildProjectContinuityContextV1,
  prioritiseProjectRecallHitsV1,
} from "../src/main/project-continuity.js";

test("Project Continuity Context gives a fresh chat inside a project immediate awareness of prior project reviews and boosts same-project recall", () => {
  const secretLike = ["sk", "1234567890abcdefghijklmnop"].join("-");
  const ctxMsg = buildProjectContinuityContextV1({
    currentConversationId: "chat-new",
    maxClassification: "internal",
    projectId: "proj-teyrin",
    projectName: "Teyrin",
    prompt: "Update your review",
    recentArtifacts: [
      {
        artifactId: "art-1",
        classification: "internal",
        kind: "pdf",
        title: "Teyrin Self-Review Report",
        updatedAt: "2027-01-01T18:00:00.000Z",
      },
      {
        artifactId: "art-unknown",
        kind: "pdf",
        title: "Unknown sensitivity doc",
        updatedAt: "2027-01-01T18:30:00.000Z",
      },
      {
        artifactId: "art-restricted",
        classification: "restricted",
        kind: "pdf",
        title: "Restricted payroll report",
        updatedAt: "2027-01-01T19:00:00.000Z",
      },
    ],
    recentChats: [
      {
        classification: "internal",
        conversationId: "chat-new",
        projectId: "proj-teyrin",
        title: "Update your review",
        updatedAt: "2027-01-02T08:30:00.000Z",
      },
      {
        classification: "internal",
        conversationId: "chat-review",
        preview: `Deep self-review findings with accidental ${secretLike} redacted`,
        projectId: "proj-teyrin",
        title: "Deep review of Teyrin codebase",
        updatedAt: "2027-01-01T17:45:00.000Z",
      },
      {
        conversationId: "chat-unknown-sensitivity",
        projectId: "proj-teyrin",
        title: "Unknown sensitivity chat title",
        updatedAt: "2027-01-01T18:15:00.000Z",
      },
      {
        classification: "confidential",
        conversationId: "chat-secret",
        projectId: "proj-teyrin",
        title: "Confidential payroll details",
        updatedAt: "2027-01-01T19:00:00.000Z",
      },
      {
        classification: "internal",
        conversationId: "chat-other-project",
        projectId: "proj-garden",
        title: "Garden room review",
        updatedAt: "2027-01-02T08:00:00.000Z",
      },
      {
        archived: true,
        classification: "internal",
        conversationId: "chat-archived",
        projectId: "proj-teyrin",
        title: "Old archived review",
        updatedAt: "2026-12-01T10:00:00.000Z",
      },
    ],
  });

  assert.ok(ctxMsg);
  assert.equal(ctxMsg.classification, "internal");
  const text = ctxMsg.message.content
    .map((b) => (b.type === "text" ? b.text : ""))
    .join("\n");

  assert.match(text, /Deep review of Teyrin codebase/u);
  assert.match(text, /Teyrin Self-Review Report/u);
  assert.match(text, /\[redacted\]/u);
  assert.doesNotMatch(text, /Unknown sensitivity chat title/u);
  assert.doesNotMatch(text, /Unknown sensitivity doc/u);
  assert.doesNotMatch(text, /Restricted payroll report/u);
  assert.doesNotMatch(text, /Confidential payroll details/u);
  assert.doesNotMatch(text, /Garden room review/u);
  assert.doesNotMatch(text, /Old archived review/u);
  assert.doesNotMatch(text, new RegExp(secretLike));

  // Unrelated everyday prompts stay completely clean and unpolluted
  const unrelatedMsg = buildProjectContinuityContextV1({
    currentConversationId: "chat-ordinary",
    maxClassification: "internal",
    projectId: "proj-teyrin",
    projectName: "Teyrin",
    prompt: "Compare two lightweight laptops for photo editing",
    recentArtifacts: [],
    recentChats: [
      {
        conversationId: "chat-code",
        projectId: "proj-teyrin",
        title: "Fix src/index.ts build failure",
        updatedAt: "2027-01-01T17:45:00.000Z",
      },
    ],
  });
  assert.equal(unrelatedMsg, undefined);

  // Same-project recall hits sort ahead of unrelated projects
  const ordered = prioritiseProjectRecallHitsV1(
    [
      {
        content: "Garden room review notes",
        conversationId: "chat-other-project",
      },
      { content: "Teyrin self-review findings", conversationId: "chat-review" },
      { content: "Current turn", conversationId: "chat-new" },
    ],
    {
      activeProjectId: "proj-teyrin",
      conversationProjectById: new Map([
        ["chat-other-project", "proj-garden"],
        ["chat-review", "proj-teyrin"],
        ["chat-new", "proj-teyrin"],
      ]),
      currentConversationId: "chat-new",
    },
  );
  assert.deepEqual(
    ordered.map((h) => h.conversationId),
    ["chat-new", "chat-review", "chat-other-project"],
  );
});

test("Always-On Headless Runner enforces quiet hours, daily spend caps, circuit breaker, and atomic status persistence", async () => {
  const dir = mkdtempSync(join(tmpdir(), "teyrin-headless-runner-"));
  try {
    let clock = new Date("2027-01-02T23:30:00.000Z"); // 23:30 local/UTC -> inside 22:00-08:00 quiet hours
    // Verify quiet hours helper with explicit local-time Date objects
    assert.equal(
      isWithinHeadlessQuietHoursV1(
        new Date(2027, 0, 2, 23, 30),
        "22:00",
        "08:00",
      ),
      true,
    );
    assert.equal(
      isWithinHeadlessQuietHoursV1(
        new Date(2027, 0, 2, 10, 15),
        "22:00",
        "08:00",
      ),
      false,
    );

    let mode: "ok" | "fail" = "ok";
    const runner = new HeadlessRunnerService({
      config: {
        dataDirectory: dir,
        intervalMinutes: 15,
        maxConsecutiveErrors: 2,
        maxDailySpendUsdCents: 100,
        quietHoursEnabled: true,
        quietHoursEnd: "08:00",
        quietHoursStart: "22:00",
      },
      now: () => clock,
      onTick: async () => {
        if (mode === "fail") throw new Error("Upstream unreachable");
        return {
          note: "Found 1 due follow-up.",
          spendUsdCents: 60,
          stagedApprovals: 1,
          surfacedItems: 1,
        };
      },
    });

    // Daytime tick succeeds and persists atomic status file
    clock = new Date(2027, 0, 2, 10, 0);
    const first = await runner.tickNow();
    assert.equal(first.outcome, "surfaced");
    assert.equal(first.stagedApprovals, 1);

    const statusFile = JSON.parse(
      readFileSync(join(dir, "headless-runner-status.json"), "utf8"),
    ) as {
      schemaVersion: string;
      dailySpendUsdCents: number;
      surfacedItemsTotal: number;
    };
    assert.equal(statusFile.schemaVersion, "teyrin.headless-runner-status.v1");
    assert.equal(statusFile.dailySpendUsdCents, 60);
    assert.equal(statusFile.surfacedItemsTotal, 1);

    // Second tick pushes spend to 120 >= 100 cap -> third tick is skipped by budget cap
    await runner.tickNow();
    const capped = await runner.tickNow();
    assert.equal(capped.outcome, "skipped_budget_cap");

    // Same-day restart preserves daily spend cap (never resets allowance)
    const restartedSameDay = new HeadlessRunnerService({
      config: {
        dataDirectory: dir,
        intervalMinutes: 15,
        keepAlive: false,
        maxConsecutiveErrors: 2,
        maxDailySpendUsdCents: 100,
        quietHoursEnabled: true,
        quietHoursEnd: "08:00",
        quietHoursStart: "22:00",
      },
      now: () => clock,
      onTick: async () => ({ spendUsdCents: 50 }),
    });
    const cappedAfterRestart = await restartedSameDay.tickNow();
    assert.equal(cappedAfterRestart.outcome, "skipped_budget_cap");
    restartedSameDay.stop();

    // Quiet hours check skips overnight
    clock = new Date(2027, 0, 3, 23, 15);
    const quiet = await runner.tickNow();
    assert.equal(quiet.outcome, "skipped_quiet_hours");

    // Next morning resets daily spend cap; 2 consecutive errors trip the circuit breaker
    clock = new Date(2027, 0, 4, 9, 0);
    mode = "fail";
    await runner.tickNow();
    await runner.tickNow();
    assert.equal(runner.getStatus().circuitBreakerTripped, true);
    assert.equal(runner.getStatus().state, "paused");

    const blocked = await runner.tickNow();
    assert.equal(blocked.outcome, "skipped_circuit_breaker");

    // Resetting circuit breaker resumes cleanly
    mode = "ok";
    runner.resetCircuitBreaker();
    const resumed = await runner.tickNow();
    assert.equal(resumed.outcome, "surfaced");
    runner.stop();
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
});
