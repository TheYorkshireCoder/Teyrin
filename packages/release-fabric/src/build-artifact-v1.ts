import type { BuildEnvironmentV1, BuildKindV1, BuildPlatformV1 } from "./shared.js";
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
 * A build artifact as Teyrin presents it: the file the owner can download,
 * with everything needed to judge it — project, version, platform, build type,
 * size, source commit, checksum, signing state and verification result.
 */

export const BUILD_ARTIFACT_V1_CONTRACT_VERSION = "2026-12-06" as const;

/** Large application builds are supported; individual files stay bounded. */
export const MAX_BUILD_ARTIFACT_BYTES = 8 * 1024 * 1024 * 1024;

export type BuildArtifactStatusV1 = "building" | "failed" | "ready";

export type SigningStatusV1 =
  | "not_required"
  | "signed"
  | "unknown"
  | "unsigned";

export interface BuildVerificationV1 {
  readonly checks: readonly {
    readonly code: string;
    readonly status: "failed" | "passed" | "warning";
    readonly detail?: string;
  }[];
  /** Separate honest states, rather than one optimistic "verified" flag. */
  readonly stages?: {
    readonly artifactCollected: boolean;
    readonly buildCompleted: boolean;
    readonly integrityVerified: boolean;
    readonly metadataVerified: boolean;
    readonly releaseEligible: boolean;
    readonly signingVerified: boolean;
  };
  readonly status: "failed" | "passed" | "warning";
}

export interface BuildArtifactMetadataV1 {
  readonly applicationId?: string;
  readonly architecture?: string;
  readonly signingCertificateSha256?: string;
  readonly versionCode?: string;
  readonly versionName?: string;
}

export interface BuildArtifactV1 {
  readonly artifactId: string;
  readonly buildId: string;
  readonly buildKind: BuildKindV1;
  readonly buildNumber: string;
  readonly commitSha: string;
  readonly contractVersion: typeof BUILD_ARTIFACT_V1_CONTRACT_VERSION;
  readonly createdAt: string;
  readonly environment: BuildEnvironmentV1;
  readonly fileName: string;
  readonly mediaType: string;
  readonly metadata?: BuildArtifactMetadataV1;
  readonly platform: BuildPlatformV1;
  readonly profileId?: string;
  readonly projectId: string;
  readonly projectName: string;
  readonly sha256?: string;
  readonly signingStatus: SigningStatusV1;
  readonly sizeBytes: number;
  readonly status: BuildArtifactStatusV1;
  readonly verification: BuildVerificationV1;
  readonly version: string;
}

export interface CreateBuildArtifactInputV1 {
  readonly artifactId: string;
  readonly buildId: string;
  readonly buildKind: BuildKindV1;
  readonly buildNumber: string;
  readonly commitSha: string;
  readonly createdAt: string;
  readonly environment: BuildEnvironmentV1;
  readonly fileName: string;
  readonly mediaType: string;
  readonly metadata?: BuildArtifactMetadataV1;
  readonly platform: BuildPlatformV1;
  readonly profileId?: string;
  readonly projectId: string;
  readonly projectName: string;
  readonly sha256?: string;
  readonly signingStatus: SigningStatusV1;
  readonly sizeBytes: number;
  readonly status: BuildArtifactStatusV1;
  readonly verification: BuildVerificationV1;
  readonly version: string;
}

export function createBuildArtifact(
  input: CreateBuildArtifactInputV1,
): BuildArtifactV1 {
  const artifact: BuildArtifactV1 = {
    ...input,
    contractVersion: BUILD_ARTIFACT_V1_CONTRACT_VERSION,
  };
  assertBuildArtifactV1(artifact);
  return artifact;
}

export function assertBuildArtifactV1(
  value: unknown,
): asserts value is BuildArtifactV1 {
  const record = requireRecord(value, "Build artifact");
  assertExactKeys(
    record,
    [
      "artifactId",
      "buildId",
      "buildKind",
      "buildNumber",
      "commitSha",
      "contractVersion",
      "createdAt",
      "environment",
      "fileName",
      "mediaType",
      "metadata",
      "platform",
      "profileId",
      "projectId",
      "projectName",
      "sha256",
      "signingStatus",
      "sizeBytes",
      "status",
      "verification",
      "version",
    ],
    "Build artifact",
  );
  if (record["contractVersion"] !== BUILD_ARTIFACT_V1_CONTRACT_VERSION) {
    throw new TypeError("Unsupported build-artifact contract.");
  }
  assertIdentifier(record["artifactId"], "Build artifact id");
  assertIdentifier(record["buildId"], "Build id");
  assertIdentifier(record["projectId"], "Build project id");
  if (record["profileId"] !== undefined) {
    assertIdentifier(record["profileId"], "Build profile id");
  }
  assertText(record["projectName"], "Build project name", 200);
  assertText(record["version"], "Build version", 64);
  assertText(record["buildNumber"], "Build number", 64);
  assertText(record["fileName"], "Build file name", 255);
  assertText(record["mediaType"], "Build media type", 200);
  if (
    typeof record["commitSha"] !== "string" ||
    !/^[a-f0-9]{7,40}$/u.test(record["commitSha"])
  ) {
    throw new TypeError("Build commit must be a Git SHA.");
  }
  assertTimestamp(record["createdAt"], "Build createdAt");
  assertOneOf(record["platform"], ["android", "ios", "linux", "macos", "web", "windows"], "Build platform");
  assertOneOf(record["buildKind"], ["debug", "preview", "production", "release", "test"], "Build kind");
  assertOneOf(record["environment"], ["github_actions", "local", "remote_eas", "store_ci"], "Build environment");
  assertOneOf(record["status"], ["building", "failed", "ready"], "Build status");
  assertOneOf(
    record["signingStatus"],
    ["not_required", "signed", "unknown", "unsigned"],
    "Build signing status",
  );
  const sizeBytes = assertNonNegativeInteger(
    record["sizeBytes"],
    "Build artifact size",
  );
  if (sizeBytes > MAX_BUILD_ARTIFACT_BYTES) {
    throw new TypeError("Build artifact exceeds the 8 GiB limit.");
  }
  if (record["sha256"] !== undefined) {
    assertSha256(record["sha256"], "Build artifact checksum");
  }
  if (record["status"] === "ready" && record["sha256"] === undefined) {
    throw new TypeError("A ready build artifact requires a checksum.");
  }
  if (record["status"] === "ready" && sizeBytes < 1) {
    throw new TypeError("A ready build artifact cannot be empty.");
  }
  if (record["metadata"] !== undefined) {
    const metadata = requireRecord(record["metadata"], "Build metadata");
    assertExactKeys(
      metadata,
      [
        "applicationId",
        "architecture",
        "signingCertificateSha256",
        "versionCode",
        "versionName",
      ],
      "Build metadata",
    );
    for (const key of [
      "applicationId",
      "architecture",
      "versionCode",
      "versionName",
    ] as const) {
      if (metadata[key] !== undefined) {
        assertText(metadata[key], `Build metadata ${key}`, 200);
      }
    }
    if (metadata["signingCertificateSha256"] !== undefined) {
      assertSha256(
        metadata["signingCertificateSha256"],
        "Build signing certificate",
      );
    }
  }
  const verification = requireRecord(record["verification"], "Build verification");
  assertExactKeys(
    verification,
    ["checks", "stages", "status"],
    "Build verification",
  );
  if (verification["stages"] !== undefined) {
    const stages = requireRecord(verification["stages"], "Build stages");
    assertExactKeys(
      stages,
      [
        "artifactCollected",
        "buildCompleted",
        "integrityVerified",
        "metadataVerified",
        "releaseEligible",
        "signingVerified",
      ],
      "Build stages",
    );
    for (const key of [
      "artifactCollected",
      "buildCompleted",
      "integrityVerified",
      "metadataVerified",
      "releaseEligible",
      "signingVerified",
    ] as const) {
      if (typeof stages[key] !== "boolean") {
        throw new TypeError(`Build stage ${key} must be true or false.`);
      }
    }
    if (stages["releaseEligible"] === true) {
      for (const key of [
        "buildCompleted",
        "artifactCollected",
        "integrityVerified",
        "metadataVerified",
        "signingVerified",
      ] as const) {
        if (stages[key] !== true) {
          throw new TypeError(
            "An artifact cannot be release eligible before every verification stage passed.",
          );
        }
      }
    }
  }
  assertOneOf(
    verification["status"],
    ["failed", "passed", "warning"],
    "Build verification status",
  );
  if (!Array.isArray(verification["checks"])) {
    throw new TypeError("Build verification checks are required.");
  }
  for (const check of verification["checks"]) {
    const item = requireRecord(check, "Build verification check");
    assertExactKeys(item, ["code", "detail", "status"], "Build verification check");
    assertIdentifier(item["code"], "Build verification check code");
    assertOneOf(
      item["status"],
      ["failed", "passed", "warning"],
      "Build verification check status",
    );
    if (item["detail"] !== undefined) {
      assertText(item["detail"], "Build verification detail", 1_000);
    }
  }
  if (
    (verification["status"] === "passed" || verification["status"] === "warning") &&
    (verification["checks"] as readonly { status: string }[]).some(
      (check) => check.status === "failed",
    )
  ) {
    throw new TypeError("A passing build verification cannot contain a failed check.");
  }
}

/** MIME type from the artifact extension, used for downloads. */
export function buildArtifactMediaType(fileName: string): string {
  const name = fileName.toLowerCase();
  if (name.endsWith(".apk")) return "application/vnd.android.package-archive";
  if (name.endsWith(".aab")) return "application/octet-stream";
  if (name.endsWith(".ipa")) return "application/octet-stream";
  if (name.endsWith(".dmg")) return "application/x-apple-diskimage";
  if (name.endsWith(".exe")) return "application/vnd.microsoft.portable-executable";
  if (name.endsWith(".msi")) return "application/x-msi";
  if (name.endsWith(".appimage")) return "application/octet-stream";
  if (name.endsWith(".deb")) return "application/vnd.debian.binary-package";
  if (name.endsWith(".zip")) return "application/zip";
  if (name.endsWith(".tar.gz") || name.endsWith(".tgz")) return "application/gzip";
  if (name.endsWith(".html")) return "text/html";
  return "application/octet-stream";
}

export function formatArtifactSize(bytes: number): string {
  if (bytes < 1_024) return `${bytes} B`;
  const units = ["KB", "MB", "GB"];
  let value = bytes / 1_024;
  let unit = 0;
  while (value >= 1_024 && unit < units.length - 1) {
    value /= 1_024;
    unit += 1;
  }
  return `${value.toFixed(value >= 100 ? 0 : 1)} ${units[unit]}`;
}

/** A share-safe download name: no path separators, guessing or control chars. */
export function safeDownloadName(projectName: string, artifact: Pick<BuildArtifactV1, "version" | "buildNumber" | "platform" | "fileName">): string {
  const extension = artifact.fileName.includes(".")
    ? artifact.fileName.slice(artifact.fileName.lastIndexOf("."))
    : "";
  const base = `${projectName}-${artifact.version}-${artifact.buildNumber}-${artifact.platform}`
    .replace(/[^\w.-]+/gu, "-")
    .replace(/-+/gu, "-")
    .slice(0, 120);
  const safeExtension = /^\.[A-Za-z0-9.]{1,16}$/u.test(extension) ? extension : "";
  return `${base}${safeExtension}`;
}
