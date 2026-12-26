import assert from "node:assert/strict";
import test from "node:test";

import {
  assertReleaseManifestV1,
  createReleaseManifestV1,
  releaseManifestDigest,
  releaseManifestsMatch,
  type ReleaseManifestV1,
} from "./release-manifest-v1.js";

const BASE = {
  applicationId: "com.fieldradar.app",
  approvalScope: "upload" as const,
  artifactFileName: "app-release.aab",
  artifactId: "build_1.1",
  artifactSha256: "a".repeat(64),
  artifactSizeBytes: 24_000_000,
  buildKind: "release" as const,
  buildNumber: "42",
  commitSha: "b".repeat(40),
  createdAt: "2026-12-07T10:00:00.000Z",
  credentialReference: "google-play-production",
  destinationId: "google-play",
  destinationKind: "google_play",
  expenditureLimits: {
    monthlyUsdCents: 0,
    perBuildUsdCents: 0,
    perReleaseUsdCents: 0,
  },
  platform: "android" as const,
  profileId: "profile_1",
  profileRevision: 4,
  projectId: "project_1",
  publicationBehaviour: "testing_track" as const,
  releaseNotes: "Fixed the map crash.",
  rolloutPercentage: 100,
  storeAccount: "google_play_account",
  storeApplicationId: "com.fieldradar.app",
  track: "internal",
  version: "2.4.0",
  workspaceId: "ws_1",
};

function manifest(
  patch: Partial<Omit<ReleaseManifestV1, "contractVersion" | "manifestId">> = {},
): ReleaseManifestV1 {
  return createReleaseManifestV1({ ...BASE, ...patch });
}

test("the digest covers every consequential release field", () => {
  const base = releaseManifestDigest(manifest(), "upload");
  assert.equal(base.length, 64);
  for (const patch of [
    { track: "production" },
    { rolloutPercentage: 50, publicationBehaviour: "publish_staged" as const },
    { credentialReference: "another-key" },
    { storeApplicationId: "com.other.app" },
    { profileRevision: 5 },
    { artifactSha256: "c".repeat(64) },
    { version: "2.4.1" },
    { buildNumber: "43" },
    { releaseNotes: "Different notes" },
    { destinationId: "other-track" },
  ]) {
    assert.notEqual(
      releaseManifestDigest(manifest(patch), "upload"),
      base,
      JSON.stringify(patch),
    );
  }
});

test("upload and publish digests are distinct", () => {
  const upload = manifest({ approvalScope: "upload" });
  assert.notEqual(
    releaseManifestDigest(upload, "upload"),
    releaseManifestDigest(upload, "publish"),
  );
});

test("immutable comparison ignores only volatile identity fields", () => {
  const first = manifest();
  const regenerated = createReleaseManifestV1({
    ...BASE,
    createdAt: "2026-12-07T11:00:00.000Z",
  });
  assert.equal(releaseManifestsMatch(first, regenerated), true);
  assert.equal(
    releaseManifestsMatch(first, manifest({ track: "beta" })),
    false,
  );
});

test("staged and completed rollout manifests are validated honestly", () => {
  assert.throws(
    () =>
      manifest({
        publicationBehaviour: "publish_staged",
        rolloutPercentage: 100,
      }),
    /staged rollout/iu,
  );
  assert.throws(
    () =>
      manifest({
        publicationBehaviour: "publish_completed",
        rolloutPercentage: 99,
      }),
    /completed rollout/iu,
  );
  assertReleaseManifestV1(
    manifest({
      approvalScope: "publish",
      publicationBehaviour: "publish_staged",
      rolloutPercentage: 25,
    }),
  );
});

test("a manifest cannot be empty or point at a missing artifact", () => {
  assert.throws(() => manifest({ artifactSizeBytes: 0 }), /cannot be empty/iu);
  assert.throws(
    () => manifest({ artifactSha256: "not-a-hash" }),
    /SHA-256/iu,
  );
});
