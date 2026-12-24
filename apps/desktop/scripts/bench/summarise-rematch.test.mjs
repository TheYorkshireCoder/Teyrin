import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  loadAttemptsFile,
  summariseRematch,
  validateAttempts,
} from "./summarise-rematch.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "../../../..");

function makeRow(overrides = {}) {
  return {
    attempt_id: "t1-teyrin-r1",
    rep: 1,
    task_id: "T1",
    baseline_sha: "abc1234",
    arm: "teyrin-pinned",
    engine: "teyrin",
    mode: "pinned",
    configured_model: "deepseek/deepseek-flash",
    resolved_models: "DeepSeek/deepseek-flash",
    status: "completed",
    ok: "true",
    hit_402: "false",
    elapsed_s: "100.0",
    first_edit_s: "10.0",
    round_trips: "20",
    tool_shell: "5",
    cache_hit_pct: "95.00",
    uncached_prompt_tokens: "1000",
    completion_tokens: "500",
    cost_usd: "0.10",
    all_five_pass: "true",
    accepted_strict_harness: "true",
    accepted_audited_clean: "true",
    accepted_audited_with_notes: "true",
    blind_score_20: "19",
    ...overrides,
  };
}

test("reproduces exact 18 December rematch checkpoints from CSV", () => {
  const rows = loadAttemptsFile(
    path.join(repoRoot, "docs/reboot/REMATCH_DEC18_ATTEMPTS.csv"),
  );
  const s = summariseRematch(rows);

  assert.equal(s.counts.executedAttempts, 16);
  assert.equal(s.counts.unstartedPlaceholders, 11);
  assert.equal(s.counts.distinctExecutedTasks, 7);
  assert.equal(s.counts.matchedNonBillingTaskCount, 6);
  assert.equal(s.counts.matchedPassTaskCount, 5);
  assert.equal(s.counts.matchedTelemetryTaskCount, 4);

  assert.equal(s.pinnedAllStarted.teyrinPinned.allFivePassCount, 6);
  assert.equal(s.pinnedAllStarted.opencode.allFivePassCount, 6);

  assert.equal(s.pinnedMatchedNonBilling.teyrinPinned.strictAccepted, 2);
  assert.equal(s.pinnedMatchedNonBilling.opencode.strictAccepted, 4);
  assert.equal(s.pinnedMatchedNonBilling.teyrinPinned.auditedCleanAccepted, 3);
  assert.equal(s.pinnedMatchedNonBilling.opencode.auditedCleanAccepted, 5);
  assert.equal(
    s.pinnedMatchedNonBilling.teyrinPinned.auditedScreenshotExceptionAccepted,
    4,
  );
  assert.equal(
    s.pinnedMatchedNonBilling.opencode.auditedScreenshotExceptionAccepted,
    5,
  );
  assert.equal(s.pinnedMatchedNonBilling.teyrinPinned.totalElapsedS, 4378.5);
  assert.equal(s.pinnedMatchedNonBilling.opencode.totalElapsedS, 3916);
  assert.equal(
    s.pinnedMatchedNonBilling.teyrinPinned.costPerAuditedCleanUsd,
    0.41,
  );
  assert.equal(
    s.pinnedMatchedNonBilling.opencode.costPerAuditedCleanUsd,
    0.1847,
  );

  assert.equal(s.pinnedActivity.teyrinPinned.medianWallTimeS, 838.1);
  assert.equal(s.pinnedActivity.opencode.medianWallTimeS, 629.7);
  assert.equal(s.pinnedActivity.teyrinPinned.medianCostUsd, 0.243098);
  assert.equal(s.pinnedActivity.opencode.medianCostUsd, 0.151369);
  assert.equal(s.pinnedActivity.teyrinPinned.medianCacheHitPct, 91.12);
  assert.equal(s.pinnedActivity.opencode.medianCacheHitPct, 98.68);
  assert.equal(s.pinnedActivity.teyrinPinned.totalUncachedInputTokens, 3906665);
  assert.equal(s.pinnedActivity.opencode.totalUncachedInputTokens, 949187);
  assert.equal(s.pinnedActivity.teyrinPinned.totalCompletionTokens, 623323);
  assert.equal(s.pinnedActivity.opencode.totalCompletionTokens, 386670);
  assert.equal(s.pinnedActivity.teyrinPinned.medianFirstEditS, 83.3);
  assert.equal(s.pinnedActivity.opencode.medianFirstEditS, 125);
  assert.equal(s.pinnedActivity.teyrinPinned.medianRoundTrips, 118.5);
  assert.equal(s.pinnedActivity.opencode.medianRoundTrips, 60.5);
  assert.equal(s.pinnedActivity.teyrinPinned.medianShellCalls, 19.5);
  assert.equal(s.pinnedActivity.opencode.medianShellCalls, 70.5);

  assert.deepEqual(s.pinnedMatchedNonBilling.blindPreference, {
    teyrinWins: 1,
    opencodeWins: 4,
    ties: 1,
  });

  // Auto stays strictly separate and unknown costs stay null (not 0)
  assert.equal(s.autoSeparate.attempts, 2);
  assert.equal(s.autoSeparate.auditedCleanAccepted, 0);
  assert.equal(s.autoSeparate.unknownCostCount, 2);
  assert.equal(s.autoSeparate.totalKnownCostUsd, null);
  assert.equal(s.autoSeparate.costPerAuditedCleanUsd, null);
  assert.equal(s.autoSeparate.timePerAuditedCleanS, null);
});

test("rejects duplicate IDs, unknown booleans, changed task bases, negative counts, mismatched routes and mixed reps", () => {
  assert.throws(
    () =>
      validateAttempts([
        makeRow({ attempt_id: "dup" }),
        makeRow({ attempt_id: "dup" }),
      ]),
    /Duplicate attempt_id/,
  );

  assert.throws(
    () => validateAttempts([makeRow({ ok: "maybe" })]),
    /Invalid boolean literal/,
  );

  assert.throws(
    () =>
      validateAttempts([
        makeRow({ attempt_id: "a1", task_id: "T1", baseline_sha: "aaa" }),
        makeRow({
          attempt_id: "a2",
          task_id: "T1",
          arm: "opencode",
          engine: "opencode",
          baseline_sha: "bbb",
        }),
      ]),
    /Changed task base/,
  );

  assert.throws(
    () => validateAttempts([makeRow({ tool_shell: "-1" })]),
    /Invalid non-negative number/,
  );

  assert.throws(
    () =>
      validateAttempts([
        makeRow({
          attempt_id: "m1",
          configured_model: "deepseek/deepseek-flash",
          resolved_models: "DeepSeek/deepseek-chat",
        }),
      ]),
    /Mismatched pinned route/,
  );

  assert.throws(
    () =>
      validateAttempts([
        makeRow({ attempt_id: "r1", rep: 1 }),
        makeRow({ attempt_id: "r2", rep: 2 }),
      ]),
    /Mixed repetitions/,
  );
});

test("parses literal false as false, keeps unknown distinct from zero, ignores unstarted placeholders, and avoids div-by-zero", () => {
  const s = summariseRematch([
    makeRow({
      attempt_id: "fail-1",
      ok: "false",
      all_five_pass: "false",
      accepted_strict_harness: "false",
      accepted_audited_clean: "false",
      accepted_audited_with_notes: "false",
      cost_usd: "unknown",
      elapsed_s: "200.0",
    }),
    makeRow({
      attempt_id: "unstarted-1",
      task_id: "T2",
      baseline_sha: "def5678",
      status: "unstarted_402",
      ok: "false",
      all_five_pass: "n/a",
      accepted_strict_harness: "n/a",
      accepted_audited_clean: "n/a",
      accepted_audited_with_notes: "n/a",
      cost_usd: "n/a",
      elapsed_s: "n/a",
    }),
  ]);

  assert.equal(s.counts.executedAttempts, 1);
  assert.equal(s.counts.unstartedPlaceholders, 1);
  assert.equal(s.pinnedAllStarted.teyrinPinned.strictAccepted, 0);
  assert.equal(s.pinnedAllStarted.teyrinPinned.unknownCostCount, 1);
  assert.equal(s.pinnedAllStarted.teyrinPinned.totalKnownCostUsd, null);
  assert.equal(s.pinnedAllStarted.teyrinPinned.costPerStrictAcceptedUsd, null);
  assert.equal(s.pinnedAllStarted.teyrinPinned.timePerStrictAcceptedS, null);
});
