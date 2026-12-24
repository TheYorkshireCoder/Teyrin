import { createHash } from "node:crypto";

import type { BuildPlatformV1 } from "./shared.js";
import {
  assertReleaseManifestV1,
  type ReleaseManifestV1,
} from "./release-manifest-v1.js";
import {
  assertExactKeys,
  assertGitCommit,
  assertIdentifier,
  assertOneOf,
  assertSha256,
  assertText,
  assertTimestamp,
  requireRecord,
} from "./validation.js";

/*
 * Release runs and their honest state machine.
 *
 * The central rule: uploading a binary, submitting it for review, the store
 * approving it and the release being live in production are four different
 * facts. A run only reaches "published" from a store-reported confirmation, and
 * only reaches "approved" from a store-reported review decision. The local
 * runner can never promote itself.
 */

export const RELEASE_RUN_V1_CONTRACT_VERSION = "2026-12-06" as const;

export type ReleaseStageV1 =
  | "approved"
  | "awaiting_owner_approval"
  | "built"
  | "cancelled"
  | "created"
  | "failed"
  | "halted"
  | "in_review"
  | "processing"
  | "published"
  | "publishing"
  | "ready_for_submission"
  | "rejected"
  | "submitted"
  | "uploaded"
  | "uploading"
  | "verified";

export const RELEASE_STAGES_V1 = [
  "approved",
  "awaiting_owner_approval",
  "built",
  "cancelled",
  "created",
  "failed",
  "halted",
  "in_review",
  "processing",
  "published",
  "publishing",
  "ready_for_submission",
  "rejected",
  "submitted",
  "uploaded",
  "uploading",
  "verified",
] as const satisfies readonly ReleaseStageV1[];

export type ReleaseEvidenceSourceV1 = "local" | "store";

export interface ReleaseEvidenceV1 {
  /** The store's own status word, when the evidence came from a store. */
  readonly storeStatus?: string;
  readonly detail: string;
  readonly source: ReleaseEvidenceSourceV1;
}

export interface ReleaseStageEventV1 {
  readonly at: string;
  readonly evidence: ReleaseEvidenceV1;
  readonly stage: ReleaseStageV1;
}

export interface ReleaseRunV1 {
  readonly attempt: number;
  readonly buildId?: string;
  readonly buildNumber: string;
  readonly commitSha: string;
  readonly contractVersion: typeof RELEASE_RUN_V1_CONTRACT_VERSION;
  readonly createdAt: string;
  readonly destinationId: string;
  readonly history: readonly ReleaseStageEventV1[];
  readonly idempotencyKey: string;
  readonly manifest?: ReleaseManifestV1;
  readonly platform: BuildPlatformV1;
  readonly profileId: string;
  readonly projectId: string;
  readonly runId: string;
  readonly stage: ReleaseStageV1;
  readonly storeSubmissionId?: string;
  readonly track?: string;
  readonly updatedAt: string;
  readonly usedApprovalDigests?: readonly string[];
  readonly version: string;
}

export interface CreateReleaseRunInputV1 {
  readonly buildId?: string;
  readonly manifest?: ReleaseManifestV1;
  readonly buildNumber: string;
  readonly commitSha: string;
  readonly createdAt: string;
  readonly destinationId: string;
  readonly platform: BuildPlatformV1;
  readonly profileId: string;
  readonly projectId: string;
  readonly runId: string;
  readonly track?: string;
  readonly version: string;
}

/** The local stages a runner may advance without a store's word. */
const LOCAL_TRANSITIONS: Readonly<
  Record<ReleaseStageV1, readonly ReleaseStageV1[]>
> = {
  created: ["built", "cancelled", "failed"],
  built: ["verified", "cancelled", "failed"],
  verified: ["awaiting_owner_approval", "cancelled", "failed"],
  awaiting_owner_approval: ["uploading", "cancelled", "failed"],
  uploading: ["uploaded", "cancelled", "failed"],
  uploaded: [
    "processing",
    "ready_for_submission",
    "submitted",
    "in_review",
    "approved",
    "publishing",
    "published",
    "halted",
    "cancelled",
    "failed",
  ],
  processing: [
    "ready_for_submission",
    "submitted",
    "in_review",
    "cancelled",
    "failed",
  ],
  ready_for_submission: ["awaiting_owner_approval", "submitted", "cancelled", "failed"],
  submitted: [
    "in_review",
    "approved",
    "rejected",
    "publishing",
    "published",
    "halted",
    "cancelled",
    "failed",
  ],
  in_review: [
    "approved",
    "rejected",
    "publishing",
    "published",
    "halted",
    "cancelled",
    "failed",
  ],
  approved: ["publishing", "published", "halted", "cancelled", "failed"],
  publishing: ["published", "halted", "failed"],
  published: ["halted"],
  halted: ["awaiting_owner_approval", "publishing", "published", "cancelled"],
  rejected: ["failed", "awaiting_owner_approval", "cancelled"],
  failed: ["awaiting_owner_approval", "cancelled"],
  cancelled: [],
};

/** Stages whose truth only a store can report. */
const STORE_ONLY_STAGES = new Set<ReleaseStageV1>([
  "approved",
  "halted",
  "in_review",
  "published",
  "rejected",
  "submitted",
]);

export function createReleaseRun(input: CreateReleaseRunInputV1): ReleaseRunV1 {
  assertIdentifier(input.runId, "Release run id");
  assertIdentifier(input.projectId, "Release project id");
  assertIdentifier(input.profileId, "Release profile id");
  assertIdentifier(input.destinationId, "Release destination id");
  assertTimestamp(input.createdAt, "Release run createdAt");
  assertGitCommit(input.commitSha, "Release commit");
  assertText(input.version, "Release version", 64);
  assertText(input.buildNumber, "Release build number", 64);
  assertOneOf(input.platform, ["android", "ios", "linux", "macos", "web", "windows"], "Release platform");
  if (input.track !== undefined) assertText(input.track, "Release track", 64);
  const run: ReleaseRunV1 = {
    attempt: 1,
    ...(input.buildId ? { buildId: input.buildId } : {}),
    buildNumber: input.buildNumber,
    commitSha: input.commitSha,
    contractVersion: RELEASE_RUN_V1_CONTRACT_VERSION,
    createdAt: input.createdAt,
    destinationId: input.destinationId,
    history: [
      {
        at: input.createdAt,
        evidence: {
          detail: "Release run created. Nothing has been sent to a store yet.",
          source: "local",
        },
        stage: "created",
      },
    ],
    idempotencyKey: releaseIdempotencyKey(input),
    ...(input.manifest ? { manifest: input.manifest } : {}),
    platform: input.platform,
    profileId: input.profileId,
    projectId: input.projectId,
    runId: input.runId,
    stage: "created",
    ...(input.track ? { track: input.track } : {}),
    updatedAt: input.createdAt,
    version: input.version,
  };
  return run;
}

/**
 * Applies one stage event, enforcing the honest transitions. Throws (rather
 * than silently ignoring) a claim the evidence does not support, for example a
 * local "published".
 */
export function applyReleaseEvent(
  run: ReleaseRunV1,
  event: ReleaseStageEventV1,
): ReleaseRunV1 {
  assertReleaseStageEventV1(event);
  if (run.stage === event.stage) {
    // A repeated poll or reconnect must not duplicate history or fail.
    return { ...run, updatedAt: event.at };
  }
  const allowed = LOCAL_TRANSITIONS[run.stage] ?? [];
  if (!allowed.includes(event.stage)) {
    throw new TypeError(
      `A release cannot move from ${run.stage} to ${event.stage}.`,
    );
  }
  if (STORE_ONLY_STAGES.has(event.stage) && event.evidence.source !== "store") {
    throw new TypeError(
      `${event.stage} can only be recorded from the store's own confirmation, not from local execution.`,
    );
  }
  if (event.stage === "published") {
    const status = event.evidence.storeStatus?.toLowerCase() ?? "";
    if (!["available", "completed", "ready_for_sale"].includes(status)) {
      throw new TypeError(
        "A release is only published when the store reports it is live.",
      );
    }
  }
  return {
    ...run,
    history: [...run.history, event].slice(-100),
    stage: event.stage,
    updatedAt: event.at,
  };
}

export function releaseStageEvent(
  stage: ReleaseStageV1,
  input: {
    readonly at: string;
    readonly detail: string;
    readonly source: ReleaseEvidenceSourceV1;
    readonly storeStatus?: string;
  },
): ReleaseStageEventV1 {
  return {
    at: input.at,
    evidence: {
      detail: input.detail,
      source: input.source,
      ...(input.storeStatus ? { storeStatus: input.storeStatus } : {}),
    },
    stage,
  };
}

/**
 * Retrying reuses the same idempotency key so a reconnected run cannot create a
 * second store submission. Only the local attempt counter moves.
 */
export function retryReleaseRun(
  run: ReleaseRunV1,
  at: string,
): ReleaseRunV1 {
  assertTimestamp(at, "Release retry timestamp");
  return {
    ...run,
    attempt: run.attempt + 1,
    history: [
      ...run.history,
      releaseStageEvent("awaiting_owner_approval", {
        at,
        detail: `Attempt ${run.attempt + 1} prepared with the same submission key; no duplicate submission will be sent.`,
        source: "local",
      }),
    ].slice(-100),
    stage: "awaiting_owner_approval",
    updatedAt: at,
  };
}

export function releaseIdempotencyKey(input: {
  readonly buildNumber?: string;
  readonly commitSha: string;
  readonly destinationId: string;
  readonly platform: string;
  readonly projectId: string;
  readonly track?: string;
  readonly version: string;
}): string {
  const digest = createHash("sha256")
    .update(
      [
        input.projectId,
        input.destinationId,
        input.platform,
        input.version,
        input.commitSha,
        ...(input.track ? [input.track] : []),
        ...(input.buildNumber ? [input.buildNumber] : []),
      ].join("\u0000"),
    )
    .digest("hex");
  return `rel_${digest.slice(0, 40)}`;
}

/** Plain English that does not overstate what has happened. */
export function describeReleaseStatus(stage: ReleaseStageV1): string {
  switch (stage) {
    case "created":
      return "Release created. No build has been attached yet.";
    case "built":
      return "Build finished; verification has not run yet.";
    case "verified":
      return "Build verified locally. Nothing has been uploaded.";
    case "awaiting_owner_approval":
      return "Waiting for your approval before anything is sent to a store.";
    case "uploading":
      return "Uploading the build to the store.";
    case "uploaded":
      return "The binary is uploaded and the store is processing it. It is not submitted for review yet.";
    case "processing":
      return "The store is still processing the uploaded binary.";
    case "ready_for_submission":
      return "The build is ready to submit. It has not been submitted for review.";
    case "submitted":
      return "Submitted to the store. It is not live.";
    case "in_review":
      return "The store is reviewing the release. It is not live.";
    case "approved":
      return "The store approved the release. It is not live until it is published.";
    case "publishing":
      return "Published to the store; waiting for the store to confirm it is live.";
    case "published":
      return "The store confirms the release is live.";
    case "halted":
      return "The store accepted a rollout halt. It is no longer rolling out to new users.";
    case "rejected":
      return "The store rejected the release. Read the store's reason before changing anything.";
    case "failed":
      return "The release failed. Nothing after the last recorded stage happened.";
    case "cancelled":
      return "The release was cancelled.";
  }
}

export function assertReleaseRunV1(
  value: unknown,
): asserts value is ReleaseRunV1 {
  const record = requireRecord(value, "Release run");
  assertExactKeys(
    record,
    [
      "attempt",
      "buildId",
      "buildNumber",
      "commitSha",
      "contractVersion",
      "createdAt",
      "destinationId",
      "history",
      "idempotencyKey",
      "manifest",
      "platform",
      "profileId",
      "projectId",
      "runId",
      "stage",
      "storeSubmissionId",
      "track",
      "updatedAt",
      "usedApprovalDigests",
      "version",
    ],
    "Release run",
  );
  if (record["contractVersion"] !== RELEASE_RUN_V1_CONTRACT_VERSION) {
    throw new TypeError("Unsupported release-run contract.");
  }
  assertIdentifier(record["runId"], "Release run id");
  assertIdentifier(record["projectId"], "Release project id");
  assertIdentifier(record["profileId"], "Release profile id");
  assertIdentifier(record["destinationId"], "Release destination id");
  assertIdentifier(record["idempotencyKey"], "Release idempotency key");
  if (record["buildId"] !== undefined) assertIdentifier(record["buildId"], "Release build id");
  if (record["storeSubmissionId"] !== undefined) {
    assertText(record["storeSubmissionId"], "Store submission id", 200);
  }
  if (record["track"] !== undefined) assertText(record["track"], "Release track", 64);
  if (record["manifest"] !== undefined) {
    assertReleaseManifestV1(record["manifest"]);
  }
  if (record["usedApprovalDigests"] !== undefined) {
    if (!Array.isArray(record["usedApprovalDigests"])) {
      throw new TypeError("Release approval digests are invalid.");
    }
    for (const digest of record["usedApprovalDigests"]) {
      assertSha256(digest, "Release approval digest");
    }
  }
  assertTimestamp(record["createdAt"], "Release run createdAt");
  assertTimestamp(record["updatedAt"], "Release run updatedAt");
  assertGitCommit(record["commitSha"], "Release commit");
  assertText(record["version"], "Release version", 64);
  assertText(record["buildNumber"], "Release build number", 64);
  assertOneOf(record["platform"], ["android", "ios", "linux", "macos", "web", "windows"], "Release platform");
  assertOneOf(record["stage"], RELEASE_STAGES_V1, "Release stage");
  if (
    typeof record["attempt"] !== "number" ||
    !Number.isSafeInteger(record["attempt"]) ||
    record["attempt"] < 1
  ) {
    throw new TypeError("Release attempt is invalid.");
  }
  if (!Array.isArray(record["history"]) || record["history"].length === 0) {
    throw new TypeError("Release history is required.");
  }
  for (const event of record["history"]) assertReleaseStageEventV1(event);
  const last = record["history"][record["history"].length - 1] as ReleaseStageEventV1;
  if (last.stage !== record["stage"]) {
    throw new TypeError("Release stage must match the last recorded event.");
  }
}

export function assertReleaseStageEventV1(
  value: unknown,
): asserts value is ReleaseStageEventV1 {
  const record = requireRecord(value, "Release stage event");
  assertExactKeys(record, ["at", "evidence", "stage"], "Release stage event");
  assertOneOf(record["stage"], RELEASE_STAGES_V1, "Release stage");
  assertTimestamp(record["at"], "Release event time");
  const evidence = requireRecord(record["evidence"], "Release evidence");
  assertExactKeys(evidence, ["detail", "source", "storeStatus"], "Release evidence");
  assertText(evidence["detail"], "Release evidence detail", 2_000);
  assertOneOf(evidence["source"], ["local", "store"], "Release evidence source");
  if (evidence["storeStatus"] !== undefined) {
    assertText(evidence["storeStatus"], "Store status", 100);
  }
  if (STORE_ONLY_STAGES.has(record["stage"] as ReleaseStageV1) && evidence["source"] !== "store") {
    throw new TypeError(
      `${String(record["stage"])} requires store evidence.`,
    );
  }
}

/** Stable fingerprint used to refuse a duplicated upload after a retry. */
export function releaseBuildFingerprint(input: {
  readonly buildSha256: string;
  readonly destinationId: string;
  readonly version: string;
}): string {
  return createHash("sha256")
    .update(`${input.destinationId}\u0000${input.version}\u0000${input.buildSha256}`)
    .digest("hex");
}

export function assertReleaseBuildFingerprint(value: unknown): string {
  return assertSha256(value, "Release build fingerprint");
}
