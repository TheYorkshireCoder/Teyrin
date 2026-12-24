import { createHash } from "node:crypto";

import type { BuildKindV1, BuildPlatformV1 } from "./shared.js";
import {
  assertExactKeys,
  assertIdentifier,
  assertNonNegativeInteger,
  assertOneOf,
  assertSha256,
  assertText,
  assertTimestamp,
  requireRecord,
} from "./validation.js";

/*
 * An immutable release manifest.
 *
 * Every consequential fact about a release is captured here and hashed into
 * the owner's approval. The mutable release profile is referenced by id and
 * revision, never trusted at upload time: if the profile, artifact, commit,
 * destination, track, rollout or credential reference changes after approval,
 * the digest no longer matches and the operation must be approved again.
 */

export const RELEASE_MANIFEST_V1_CONTRACT_VERSION = "2026-12-07" as const;

export type ReleaseApprovalScopeV1 = "halt_rollout" | "publish" | "upload";

export type ReleasePublicationBehaviourV1 =
  | "draft_only"
  | "halt_rollout"
  | "publish_completed"
  | "publish_staged"
  | "testing_track";

export interface ReleaseManifestV1 {
  readonly approvalScope: ReleaseApprovalScopeV1;
  readonly applicationId: string;
  readonly artifactFileName: string;
  readonly artifactId: string;
  readonly artifactSha256: string;
  readonly artifactSizeBytes: number;
  readonly attempt?: number;
  readonly buildKind: BuildKindV1;
  readonly buildNumber: string;
  readonly commitSha: string;
  readonly contractVersion: typeof RELEASE_MANIFEST_V1_CONTRACT_VERSION;
  readonly createdAt: string;
  readonly credentialFingerprint?: string;
  readonly credentialReference: string;
  readonly destinationId: string;
  readonly destinationKind: string;
  readonly expenditureLimits: {
    readonly monthlyUsdCents: number;
    readonly perBuildUsdCents: number;
    readonly perReleaseUsdCents: number;
  };
  readonly manifestId: string;
  readonly platform: BuildPlatformV1;
  readonly profileId: string;
  readonly profileRevision: number;
  readonly projectId: string;
  readonly publicationBehaviour: ReleasePublicationBehaviourV1;
  readonly releaseNotes: string;
  readonly rolloutPercentage: number;
  readonly storeAccount: string;
  readonly storeApplicationId: string;
  /** Exact store build identity once the store has accepted an upload. */
  readonly storeBuildId?: string;
  /** Exact App Store version resource id, when one exists. */
  readonly storeVersionId?: string;
  readonly track: string;
  readonly version: string;
  readonly workspaceId: string;
}

const MAX_NOTES = 8_000;

export function createReleaseManifestV1(
  input: Omit<
    ReleaseManifestV1,
    "contractVersion" | "manifestId" | "createdAt"
  > & { readonly createdAt: string },
): ReleaseManifestV1 {
  assertText(input.projectId, "Manifest project id", 128);
  assertText(input.workspaceId, "Manifest workspace id", 128);
  assertText(input.commitSha, "Manifest commit", 64);
  assertIdentifier(input.artifactId, "Manifest artifact id");
  assertText(input.applicationId, "Manifest application id", 255);
  assertText(input.storeApplicationId, "Manifest store application id", 255);
  assertText(input.storeAccount, "Manifest store account", 255);
  assertText(input.credentialReference, "Manifest credential reference", 200);
  assertText(input.version, "Manifest version", 64);
  assertText(input.buildNumber, "Manifest build number", 64);
  assertText(input.track, "Manifest track", 64);
  assertNonNegativeInteger(input.rolloutPercentage, "Manifest rollout percentage");
  if (input.rolloutPercentage > 100) {
    throw new TypeError("Manifest rollout percentage must be 0-100.");
  }
  const manifestId = `manifest_${createHash("sha256")
    .update(
      JSON.stringify({
        artifactId: input.artifactId,
        artifactSha256: input.artifactSha256,
        destinationId: input.destinationId,
        projectId: input.projectId,
        purpose: input.approvalScope,
        version: input.version,
      }),
    )
    .digest("hex")
    .slice(0, 32)}`;
  const manifest: ReleaseManifestV1 = {
    ...input,
    contractVersion: RELEASE_MANIFEST_V1_CONTRACT_VERSION,
    manifestId,
  };
  assertReleaseManifestV1(manifest);
  return manifest;
}

/** The exact digest the owner approves, covering every consequential field. */
export function releaseManifestDigest(
  manifest: ReleaseManifestV1,
  purpose: ReleaseApprovalScopeV1,
): string {
  assertReleaseManifestV1(manifest);
  return createHash("sha256")
    .update(canonicalJson({ ...manifest, approvalScope: purpose }))
    .digest("hex");
}

/** True only when every field except volatile timestamps still matches. */
export function releaseManifestsMatch(
  left: ReleaseManifestV1,
  right: ReleaseManifestV1,
): boolean {
  return (
    canonicalJson({ ...left, createdAt: null, manifestId: null }) ===
    canonicalJson({ ...right, createdAt: null, manifestId: null })
  );
}

export function assertReleaseManifestV1(
  value: unknown,
): asserts value is ReleaseManifestV1 {
  const record = requireRecord(value, "Release manifest");
  assertExactKeys(
    record,
    [
      "approvalScope",
      "applicationId",
      "artifactFileName",
      "artifactId",
      "artifactSha256",
      "artifactSizeBytes",
      "attempt",
      "buildKind",
      "buildNumber",
      "commitSha",
      "contractVersion",
      "createdAt",
      "credentialFingerprint",
      "credentialReference",
      "destinationId",
      "destinationKind",
      "expenditureLimits",
      "manifestId",
      "platform",
      "profileId",
      "profileRevision",
      "projectId",
      "publicationBehaviour",
      "releaseNotes",
      "rolloutPercentage",
      "storeAccount",
      "storeApplicationId",
      "storeBuildId",
      "storeVersionId",
      "track",
      "version",
      "workspaceId",
    ],
    "Release manifest",
  );
  if (record["contractVersion"] !== RELEASE_MANIFEST_V1_CONTRACT_VERSION) {
    throw new TypeError("Unsupported release-manifest contract.");
  }
  for (const key of [
    "artifactId",
    "manifestId",
    "profileId",
    "projectId",
    "workspaceId",
  ] as const) {
    assertIdentifier(record[key], `Release manifest ${key}`);
  }
  assertSha256(record["artifactSha256"], "Manifest artifact SHA-256");
  assertNonNegativeInteger(
    record["artifactSizeBytes"],
    "Manifest artifact size",
  );
  if (
    typeof record["artifactSizeBytes"] !== "number" ||
    record["artifactSizeBytes"] < 1
  ) {
    throw new TypeError("A release artifact cannot be empty.");
  }
  assertText(record["artifactFileName"], "Manifest artifact file name", 255);
  assertText(record["applicationId"], "Manifest application id", 255);
  assertText(record["storeApplicationId"], "Manifest store application id", 255);
  assertText(record["storeAccount"], "Manifest store account", 255);
  assertText(record["credentialReference"], "Manifest credential reference", 200);
  assertText(record["version"], "Manifest version", 64);
  assertText(record["buildNumber"], "Manifest build number", 64);
  assertText(record["track"], "Manifest track", 64);
  assertText(record["releaseNotes"], "Manifest release notes", MAX_NOTES, true);
  assertText(record["destinationId"], "Manifest destination id", 128);
  assertText(record["destinationKind"], "Manifest destination kind", 64);
  if (record["storeBuildId"] !== undefined) {
    assertText(record["storeBuildId"], "Manifest store build id", 200);
  }
  if (record["storeVersionId"] !== undefined) {
    assertText(record["storeVersionId"], "Manifest store version id", 200);
  }
  if (record["credentialFingerprint"] !== undefined) {
    assertText(
      record["credentialFingerprint"],
      "Manifest credential fingerprint",
      128,
    );
  }
  if (
    record["attempt"] !== undefined &&
    (typeof record["attempt"] !== "number" ||
      !Number.isSafeInteger(record["attempt"]) ||
      record["attempt"] < 1)
  ) {
    throw new TypeError("Manifest attempt is invalid.");
  }
  if (
    typeof record["commitSha"] !== "string" ||
    !/^[a-f0-9]{7,40}$/u.test(record["commitSha"])
  ) {
    throw new TypeError("Manifest commit must be a Git SHA.");
  }
  assertTimestamp(record["createdAt"], "Manifest createdAt");
  assertOneOf(record["platform"], ["android", "ios", "linux", "macos", "web", "windows"], "Manifest platform");
  assertOneOf(record["buildKind"], ["debug", "preview", "release", "production", "test"], "Manifest build kind");
  assertOneOf(
    record["approvalScope"],
    ["halt_rollout", "publish", "upload"],
    "Manifest approval scope",
  );
  assertOneOf(
    record["publicationBehaviour"],
    [
      "draft_only",
      "halt_rollout",
      "publish_completed",
      "publish_staged",
      "testing_track",
    ],
    "Manifest publication behaviour",
  );
  const rollout = record["rolloutPercentage"];
  if (
    typeof rollout !== "number" ||
    !Number.isInteger(rollout) ||
    rollout < 0 ||
    rollout > 100
  ) {
    throw new TypeError("Manifest rollout percentage must be an integer 0-100.");
  }
  if (
    typeof record["profileRevision"] !== "number" ||
    !Number.isSafeInteger(record["profileRevision"]) ||
    record["profileRevision"] < 1
  ) {
    throw new TypeError("Manifest profile revision is invalid.");
  }
  const limits = requireRecord(
    record["expenditureLimits"],
    "Manifest expenditure limits",
  );
  assertExactKeys(
    limits,
    ["monthlyUsdCents", "perBuildUsdCents", "perReleaseUsdCents"],
    "Manifest expenditure limits",
  );
  for (const key of [
    "monthlyUsdCents",
    "perBuildUsdCents",
    "perReleaseUsdCents",
  ] as const) {
    assertNonNegativeInteger(limits[key], `Manifest ${key}`);
  }
  if (
    record["publicationBehaviour"] === "publish_staged" &&
    (rollout < 1 || rollout >= 100)
  ) {
    throw new TypeError("A staged rollout must be between 1% and 99%.");
  }
  if (
    record["publicationBehaviour"] === "publish_completed" &&
    rollout !== 100
  ) {
    throw new TypeError("A completed rollout must be 100%.");
  }
}

/** Stable JSON: recursively sorted object keys, so digests are reproducible. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortValue(value));
}

function sortValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortValue);
  if (value === null || typeof value !== "object") return value;
  const record = value as Record<string, unknown>;
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(record).sort()) {
    if (record[key] !== undefined) sorted[key] = sortValue(record[key]);
  }
  return sorted;
}
