import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { createBuildArtifact } from "./build-artifact-v1.js";
import {
  createReleaseManifestV1,
  releaseManifestDigest,
} from "./release-manifest-v1.js";
import { ReleaseCoordinator } from "./release-coordinator.js";
import { ReleaseRunStore } from "./stores.js";

const NOW = () => new Date("2026-12-06T12:00:00.000Z");

function artifact() {
  return createBuildArtifact({
    artifactId: "build_1.1",
    buildId: "build_1",
    buildKind: "release",
    buildNumber: "42",
    commitSha: "a".repeat(40),
    createdAt: "2026-12-06T10:00:00.000Z",
    environment: "local",
    fileName: "app-release.aab",
    mediaType: "application/octet-stream",
    platform: "android",
    projectId: "project_1",
    projectName: "FieldRadar",
    sha256: "b".repeat(64),
    signingStatus: "signed",
    sizeBytes: 20_000,
    status: "ready",
    verification: { checks: [], status: "passed" },
    version: "2.4.0",
  });
}

function setup() {
  const store = new ReleaseRunStore(mkdtempSync(join(tmpdir(), "teyrin-run-")), NOW);
  const coordinator = new ReleaseCoordinator({ now: NOW, runs: store });
  const created = store.create({
    buildId: "build_1",
    buildNumber: "42",
    commitSha: "a".repeat(40),
    createdAt: "2026-12-06T10:00:00.000Z",
    destinationId: "google-play",
    platform: "android",
    profileId: "profile_1",
    projectId: "project_1",
    runId: "run_1",
    track: "internal",
    version: "2.4.0",
  });
  return { coordinator, created, store };
}

test("the full path stops for approval and only the store can publish", () => {
  const { coordinator, created, store } = setup();
  coordinator.recordBuild(created.runId, {
    buildId: "build_1",
    detail: "Built app-release.aab (20 KB).",
  });
  coordinator.recordVerification(created.runId, {
    detail: "Checksum and package metadata verified.",
    passed: true,
  });
  const waiting = coordinator.requestApproval(created.runId);
  assert.equal(waiting.stage, "awaiting_owner_approval");
  const digest = coordinator.approvalDigest({ artifact: artifact(), run: waiting });
  const uploading = coordinator.approve({
    approvalId: "approval_1",
    at: "2026-12-06T12:01:00.000Z",
    digest,
    expectedDigest: digest,
    runId: created.runId,
  });
  assert.equal(uploading.stage, "uploading");
  const uploaded = coordinator.recordUpload(created.runId, {
    detail:
      "Google Play accepted version code 431 on the internal track. It has not been submitted for review.",
  });
  assert.equal(uploaded.stage, "uploaded");
  assert.match(uploaded.history.at(-1)!.evidence.detail, /not been submitted/iu);
  const inReview = coordinator.recordStoreStatus(created.runId, {
    detail: "Google Play reports the release is in review.",
    stage: "in_review",
    storeStatus: "inReview",
  });
  assert.equal(inReview.stage, "in_review");
  const approved = coordinator.recordStoreStatus(created.runId, {
    detail: "Google Play approved the release.",
    stage: "approved",
    storeStatus: "approved",
  });
  assert.equal(approved.stage, "approved");
  const publishing = coordinator.recordStoreStatus(created.runId, {
    detail: "Publishing to production.",
    stage: "publishing",
    storeStatus: "publishing",
  });
  assert.equal(publishing.stage, "publishing");
  assert.throws(
    () =>
      coordinator.recordStoreStatus(created.runId, {
        detail: "Looks done to us.",
        stage: "published",
        storeStatus: "pending",
      }),
    /only published/iu,
  );
  const published = coordinator.recordStoreStatus(created.runId, {
    detail: "Google Play reports the release is available.",
    stage: "published",
    storeStatus: "available",
  });
  assert.equal(published.stage, "published");
  assert.equal(store.get("run_1")?.history.length, published.history.length);
});

test("an approval for a different artifact is refused", () => {
  const { coordinator, created } = setup();
  coordinator.recordBuild(created.runId, { buildId: "build_1", detail: "built" });
  coordinator.recordVerification(created.runId, { detail: "verified", passed: true });
  coordinator.requestApproval(created.runId);
  const digest = coordinator.approvalDigest({ artifact: artifact(), run: { ...created, stage: "awaiting_owner_approval" } });
  assert.throws(
    () =>
      coordinator.approve({
        approvalId: "approval_wrong",
        at: "2026-12-06T12:01:00.000Z",
        digest,
        expectedDigest: "c".repeat(64),
        runId: created.runId,
      }),
    /does not match/iu,
  );
});

test("a failed verification never becomes a release candidate", () => {
  const { coordinator, created } = setup();
  coordinator.recordBuild(created.runId, { buildId: "build_1", detail: "built" });
  const failed = coordinator.recordVerification(created.runId, {
    detail: "Checksum mismatch.",
    passed: false,
  });
  assert.equal(failed.stage, "failed");
  assert.throws(() => coordinator.requestApproval(created.runId), /verified/iu);
});

test("retry reuses the submission key and prepares a new approval", () => {
  const { coordinator, created, store } = setup();
  coordinator.recordBuild(created.runId, { buildId: "build_1", detail: "built" });
  coordinator.recordVerification(created.runId, { detail: "verified", passed: true });
  coordinator.recordFailure(created.runId, "Network dropped during upload.");
  const retried = coordinator.retry(created.runId);
  assert.equal(retried.attempt, 2);
  assert.equal(retried.stage, "awaiting_owner_approval");
  assert.equal(retried.idempotencyKey, created.idempotencyKey);
  assert.equal(store.list().length, 1);
});

test("cancelling before publication is immediate and final", () => {
  const { coordinator, created } = setup();
  const cancelled = coordinator.cancel(created.runId);
  assert.equal(cancelled.stage, "cancelled");
  assert.throws(() => coordinator.retry(created.runId), /failed or rejected/iu);
});

test("upload and publish approvals are different digests", () => {
  const { coordinator, created } = setup();
  coordinator.recordBuild(created.runId, { buildId: "build_1", detail: "built" });
  coordinator.recordVerification(created.runId, { detail: "verified", passed: true });
  const waiting = coordinator.requestApproval(created.runId);
  const again = coordinator.requestApproval(created.runId);
  assert.equal(again.history.length, waiting.history.length);
  const uploadDigest = coordinator.approvalDigest({ artifact: artifact(), run: waiting });
  const publishDigest = coordinator.approvalDigest({
    artifact: artifact(),
    purpose: "publish",
    run: waiting,
  });
  assert.notEqual(uploadDigest, publishDigest);
});


function manifestFor(
  run: ReturnType<typeof setup>["created"],
  patch: Parameters<typeof createReleaseManifestV1>[0] extends infer T
    ? Partial<T>
    : never = {},
) {
  return createReleaseManifestV1({
    applicationId: "com.fieldradar.app",
    approvalScope: "upload",
    artifactFileName: "app-release.aab",
    artifactId: "build_1.1",
    artifactSha256: "b".repeat(64),
    artifactSizeBytes: 20_000,
    buildKind: "release",
    buildNumber: run.buildNumber,
    commitSha: run.commitSha,
    createdAt: "2026-12-06T10:00:00.000Z",
    credentialReference: "google-play",
    destinationId: run.destinationId,
    destinationKind: "google_play",
    expenditureLimits: {
      monthlyUsdCents: 0,
      perBuildUsdCents: 0,
      perReleaseUsdCents: 0,
    },
    platform: "android",
    profileId: run.profileId,
    profileRevision: 1,
    projectId: run.projectId,
    publicationBehaviour: "testing_track",
    releaseNotes: "",
    rolloutPercentage: 100,
    storeAccount: "google_play",
    storeApplicationId: "com.fieldradar.app",
    track: run.track ?? "internal",
    version: run.version,
    workspaceId: "ws_1",
    ...patch,
  });
}

test("a manifest approval cannot be replayed or changed", () => {
  const { coordinator, created, store } = setup();
  const manifest = manifestFor(created);
  store.save({ ...created, manifest });
  coordinator.recordBuild(created.runId, { buildId: "build_1", detail: "built" });
  coordinator.recordVerification(created.runId, {
    detail: "verified",
    passed: true,
  });
  coordinator.requestApproval(created.runId);
  const digest = releaseManifestDigest(manifest, "upload");
  const approved = coordinator.consumeApproval({
    approvalId: "approval_1",
    at: "2026-12-06T12:00:00.000Z",
    digest,
    manifest,
    purpose: "upload",
    runId: created.runId,
  });
  assert.ok(approved.usedApprovalDigests?.includes(digest));
  assert.throws(
    () =>
      coordinator.consumeApproval({
        approvalId: "approval_2",
        at: "2026-12-06T12:01:00.000Z",
        digest,
        manifest,
        purpose: "upload",
        runId: created.runId,
      }),
    /already been used/iu,
  );
  const changed = manifestFor(created, { track: "production" });
  assert.throws(
    () =>
      coordinator.consumeApproval({
        approvalId: "approval_3",
        at: "2026-12-06T12:02:00.000Z",
        digest: releaseManifestDigest(changed, "upload"),
        manifest: changed,
        purpose: "upload",
        runId: created.runId,
      }),
    /changed|does not match/iu,
  );
});
