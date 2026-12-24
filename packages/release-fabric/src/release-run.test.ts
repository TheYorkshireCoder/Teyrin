import assert from "node:assert/strict";
import test from "node:test";

import type { BuildArtifactV1 } from "./build-artifact-v1.js";
import { createBuildArtifact } from "./build-artifact-v1.js";
import {
  applyReleaseEvent,
  assertReleaseRunV1,
  createReleaseRun,
  describeReleaseStatus,
  releaseIdempotencyKey,
  releaseStageEvent,
  retryReleaseRun,
} from "./release-run-v1.js";

const COMMIT = "a".repeat(40);

function run() {
  return createReleaseRun({
    buildId: "build_1",
    buildNumber: "42",
    commitSha: COMMIT,
    createdAt: "2026-12-06T10:00:00.000Z",
    destinationId: "google-play",
    platform: "android",
    profileId: "profile_1",
    projectId: "project_1",
    runId: "run_1",
    track: "internal",
    version: "2.4.0",
  });
}

function artifact(): BuildArtifactV1 {
  return createBuildArtifact({
    artifactId: "build_1.1",
    buildId: "build_1",
    buildKind: "release",
    buildNumber: "42",
    commitSha: COMMIT,
    createdAt: "2026-12-06T10:01:00.000Z",
    environment: "local",
    fileName: "app-release.aab",
    mediaType: "application/octet-stream",
    platform: "android",
    projectId: "project_1",
    projectName: "FieldRadar",
    sha256: "b".repeat(64),
    signingStatus: "signed",
    sizeBytes: 24_000_000,
    status: "ready",
    verification: { checks: [{ code: "signing_verified", status: "passed" }], status: "passed" },
    version: "2.4.0",
  });
}

test("a new release starts at created with an honest first event", () => {
  const created = run();
  assertReleaseRunV1(created);
  assert.equal(created.stage, "created");
  assert.equal(created.idempotencyKey, releaseIdempotencyKey(created));
  assert.match(created.history[0]!.evidence.detail, /Nothing has been sent/iu);
});

test("local execution cannot claim review, approval or publication", () => {
  const created = run();
  assert.throws(
    () =>
      applyReleaseEvent(
        { ...created, stage: "in_review" },
        releaseStageEvent("approved", {
          at: "2026-12-06T11:00:00.000Z",
          detail: "we think it is approved",
          source: "local",
        }),
      ),
    /store/iu,
  );
  assert.throws(
    () =>
      applyReleaseEvent(
        created,
        releaseStageEvent("approved", {
          at: "2026-12-06T11:00:00.000Z",
          detail: "approved",
          source: "store",
          storeStatus: "APPROVED",
        }),
      ),
    /cannot move/iu,
  );
});

test("a published stage requires the store to say it is live", () => {
  const publishing = { ...run(), stage: "publishing" as const };
  assert.throws(
    () =>
      applyReleaseEvent(
        publishing,
        releaseStageEvent("published", {
          at: "2026-12-06T11:00:00.000Z",
          detail: "done",
          source: "store",
          storeStatus: "pending",
        }),
      ),
    /only published/iu,
  );
  const published = applyReleaseEvent(
    publishing,
    releaseStageEvent("published", {
      at: "2026-12-06T11:00:00.000Z",
      detail: "Google Play reports the release is available.",
      source: "store",
      storeStatus: "available",
    }),
  );
  assert.equal(published.stage, "published");
});

test("a retry keeps the idempotency key so nothing is submitted twice", () => {
  const failed = { ...run(), stage: "failed" as const };
  const retried = retryReleaseRun(failed, "2026-12-06T11:00:00.000Z");
  assert.equal(retried.idempotencyKey, failed.idempotencyKey);
  assert.equal(retried.attempt, 2);
  assert.equal(retried.stage, "awaiting_owner_approval");
});

test("repeating the current stage does not duplicate history", () => {
  const created = run();
  const again = applyReleaseEvent(
    created,
    releaseStageEvent("created", {
      at: "2026-12-06T10:05:00.000Z",
      detail: "poll",
      source: "local",
    }),
  );
  assert.equal(again.history.length, created.history.length);
  assert.equal(again.updatedAt, "2026-12-06T10:05:00.000Z");
});

test("status text never overstates the stage", () => {
  assert.match(describeReleaseStatus("uploaded"), /not submitted/iu);
  assert.match(describeReleaseStatus("in_review"), /not live/iu);
  assert.match(describeReleaseStatus("approved"), /not live/iu);
  assert.match(describeReleaseStatus("published"), /live/iu);
});

test("a run without a matching last event is refused", () => {
  const created = run();
  assert.throws(
    () => assertReleaseRunV1({ ...created, stage: "published" }),
    /match/iu,
  );
});

test("build artifact requires a checksum to be ready", () => {
  assert.throws(
    () =>
      createBuildArtifact({
        artifactId: "x",
        buildId: "b",
        buildKind: "release",
        buildNumber: "1",
        commitSha: COMMIT,
        createdAt: "2026-12-06T10:00:00.000Z",
        environment: "local",
        fileName: "x.apk",
        mediaType: "application/vnd.android.package-archive",
        platform: "android",
        projectId: "p",
        projectName: "P",
        signingStatus: "signed",
        sizeBytes: 10,
        status: "ready",
        verification: { checks: [], status: "passed" },
        version: "1.0.0",
      }),
    /checksum/iu,
  );
  assert.equal(artifact().sha256, "b".repeat(64));
});

test("submitted and in_review runs can transition to publishing before published", () => {
  const submitted = { ...run(), stage: "submitted" as const };
  const publishing = applyReleaseEvent(
    submitted,
    releaseStageEvent("publishing", {
      at: "2026-12-20T10:00:00.000Z",
      detail: "Google Play staged rollout in progress.",
      source: "store",
      storeStatus: "inProgress",
    }),
  );
  assert.equal(publishing.stage, "publishing");
  const published = applyReleaseEvent(
    publishing,
    releaseStageEvent("published", {
      at: "2026-12-20T11:00:00.000Z",
      detail: "Google Play rollout completed.",
      source: "store",
      storeStatus: "completed",
    }),
  );
  assert.equal(published.stage, "published");
});

test("uploaded run can transition directly to halted or publishing on store poll", () => {
  const uploaded = { ...run(), stage: "uploaded" as const };
  const halted = applyReleaseEvent(
    uploaded,
    releaseStageEvent("halted", {
      at: "2026-12-20T10:05:00.000Z",
      detail: "Google Play halted rollout.",
      source: "store",
      storeStatus: "halted",
    }),
  );
  assert.equal(halted.stage, "halted");
  const publishing = applyReleaseEvent(
    uploaded,
    releaseStageEvent("publishing", {
      at: "2026-12-20T10:10:00.000Z",
      detail: "Google Play rollout in progress.",
      source: "store",
      storeStatus: "inProgress",
    }),
  );
  assert.equal(publishing.stage, "publishing");
});
