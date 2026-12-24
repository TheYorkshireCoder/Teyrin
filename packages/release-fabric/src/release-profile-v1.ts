import type { BuildPlatformV1 } from "./shared.js";
import type {
  ProjectToolchainV1,
  StoreIdentifiersV1,
} from "./project-discovery-v1.js";
import {
  assertBoolean,
  assertExactKeys,
  assertIdentifier,
  assertNonNegativeInteger,
  assertOneOf,
  assertRelativePath,
  assertStringArray,
  assertText,
  assertTimestamp,
  requireRecord,
  uniqueBy,
} from "./validation.js";
import { BUILD_ENVIRONMENTS_V1 } from "./shared.js";
import type {
  BuildEnvironmentV1,
  BuildKindV1,
} from "./shared.js";
import { BUILD_KINDS_V1 } from "./shared.js";

/*
 * Reusable project release profiles.
 *
 * A profile is the owner's one-time answer to "how does this project build and
 * ship?". It stores commands, application identifiers, destination choices,
 * approval requirements and expenditure limits. It never stores a secret:
 * credentials and signing material are referenced by an opaque key that the
 * secure credential store resolves inside the main process on demand.
 */

export const RELEASE_PROFILE_V1_CONTRACT_VERSION = "2026-12-06" as const;

export type ReleaseDestinationKindV1 =
  | "app_store_connect"
  | "custom"
  | "github_release"
  | "google_play"
  | "testflight"
  | "web";

export const RELEASE_DESTINATION_KINDS_V1 = [
  "app_store_connect",
  "custom",
  "github_release",
  "google_play",
  "testflight",
  "web",
] as const satisfies readonly ReleaseDestinationKindV1[];

export type CredentialReferenceKindV1 =
  | "android_signing"
  | "ios_signing"
  | "macos_signing"
  | "store_api"
  | "windows_signing";

export const CREDENTIAL_REFERENCE_KINDS_V1 = [
  "android_signing",
  "ios_signing",
  "macos_signing",
  "store_api",
  "windows_signing",
] as const satisfies readonly CredentialReferenceKindV1[];

export interface CredentialReferenceV1 {
  readonly description: string;
  readonly kind: CredentialReferenceKindV1;
  /** The provider, for example "google_play" or "app_store_connect". */
  readonly provider: string;
  /** An opaque key in Teyrin's secure credential store, never a secret. */
  readonly reference: string;
}

export interface ReleaseBuildProfileV1 {
  readonly artifactPatterns: readonly string[];
  readonly environment: BuildEnvironmentV1;
  /** What the owner expects this build to cost, in US cents. */
  readonly estimatedCostUsdCents: number;
  readonly id: string;
  readonly kind: BuildKindV1;
  readonly label: string;
  readonly platform: BuildPlatformV1;
  /** The project's own build steps, run in order. */
  readonly steps: readonly string[];
  readonly timeoutMs: number;
}

export interface ReleaseDestinationV1 {
  readonly defaultTrack?: string;
  readonly displayName: string;
  readonly id: string;
  readonly identifier?: string;
  readonly kind: ReleaseDestinationKindV1;
  readonly platform: BuildPlatformV1;
}

export interface ReleaseVersioningRulesV1 {
  readonly allowAutoIncrement: boolean;
  /** "store" reads the authoritative number from the store where supported. */
  readonly buildNumberSource: "git_count" | "manual" | "store";
  readonly strategy:
    | "expo-app-config"
    | "gradle"
    | "semver-npm"
    | "xcode-project"
    | "unknown";
  readonly versionSource: "app_config" | "git_tag" | "gradle" | "manual" | "package_json";
}

export interface ReleaseApprovalRequirementsV1 {
  /** Every action that changes a store always needs a clear owner approval. */
  readonly production: true;
  readonly submit: true;
  readonly upload: true;
}

export interface ReleaseExpenditureLimitsV1 {
  readonly monthlyUsdCents: number;
  readonly perBuildUsdCents: number;
  readonly perReleaseUsdCents: number;
}

export interface ReleaseProfileV1 {
  readonly applicationPath?: string;
  readonly appIdentifiers: StoreIdentifiersV1;
  readonly approvalRequirements: ReleaseApprovalRequirementsV1;
  readonly buildProfiles: readonly ReleaseBuildProfileV1[];
  readonly contractVersion: typeof RELEASE_PROFILE_V1_CONTRACT_VERSION;
  readonly createdAt: string;
  readonly credentialReferences: readonly CredentialReferenceV1[];
  readonly destinations: readonly ReleaseDestinationV1[];
  readonly expenditureLimits: ReleaseExpenditureLimitsV1;
  readonly framework?: string;
  readonly platforms: readonly BuildPlatformV1[];
  readonly preferredTracks: Readonly<Record<string, string>>;
  readonly profileId: string;
  readonly projectId: string;
  readonly projectName: string;
  readonly revision: number;
  readonly signingReferences: readonly CredentialReferenceV1[];
  readonly testCommands: readonly string[];
  readonly updatedAt: string;
  readonly versioningRules: ReleaseVersioningRulesV1;
}

export interface CreateReleaseProfileInputV1 {
  readonly applicationPath?: string;
  readonly createdAt: string;
  readonly framework?: string;
  readonly profileId: string;
  readonly projectId: string;
  readonly projectName: string;
  readonly toolchain?: ProjectToolchainV1;
}

const MAX_BUILD_PROFILES = 24;
const MAX_STEPS = 12;
const MAX_COMMAND_LENGTH = 2_000;

/** Builds a usable starting profile from a discovered toolchain. */
export function createReleaseProfile(
  input: CreateReleaseProfileInputV1,
): ReleaseProfileV1 {
  assertIdentifier(input.profileId, "Release profile id");
  assertIdentifier(input.projectId, "Release project id");
  assertText(input.projectName, "Release project name", 200);
  assertTimestamp(input.createdAt, "Release profile createdAt");
  const toolchain = input.toolchain;
  const platforms = toolchain
    ? [...toolchain.targetPlatforms]
    : ([] as BuildPlatformV1[]);
  const buildProfiles: ReleaseBuildProfileV1[] = [];
  const destinations: ReleaseDestinationV1[] = [];
  const platformSteps = (platform: BuildPlatformV1): string[] => {
    const scripts = toolchain?.buildScripts ?? [];
    const preferred = scripts.find((script) =>
      platform === "android"
        ? /android|apk|aab/iu.test(script.name)
        : platform === "ios"
          ? /ios|ipa/iu.test(script.name)
          : /build|release|package/iu.test(script.name),
    );
    if (preferred) return [preferred.command];
    if (scripts[0]) return [scripts[0].command];
    return [];
  };
  for (const platform of platforms) {
    const isMobile = platform === "android" || platform === "ios";
    const environment: BuildEnvironmentV1 =
      platform === "ios"
        ? toolchain?.releaseAutomation.includes("eas")
          ? "remote_eas"
          : "local"
        : "local";
    buildProfiles.push({
      artifactPatterns: defaultArtifactPatterns(platform),
      environment,
      estimatedCostUsdCents: 0,
      id: `${platform}-release`,
      kind: "release",
      label: `${platform} release`,
      platform,
      steps: platformSteps(platform),
      timeoutMs: isMobile ? 45 * 60_000 : 20 * 60_000,
    });
  }
  const androidId = toolchain?.storeIdentifiers.androidApplicationId;
  const iosId = toolchain?.storeIdentifiers.iosBundleIdentifier;
  if (androidId) {
    destinations.push({
      defaultTrack: "internal",
      displayName: "Google Play",
      id: "google-play",
      identifier: androidId,
      kind: "google_play",
      platform: "android",
    });
  }
  if (iosId) {
    destinations.push({
      defaultTrack: "testflight",
      displayName: "TestFlight",
      id: "testflight",
      identifier: iosId,
      kind: "testflight",
      platform: "ios",
    });
  }
  if (platforms.includes("web")) {
    destinations.push({
      displayName: "Web deployment",
      id: "web",
      kind: "web",
      platform: "web",
    });
  }
  const versioning = toolchain?.versioningStrategy ?? "unknown";
  return {
    ...(input.applicationPath ? { applicationPath: input.applicationPath } : {}),
    appIdentifiers: toolchain?.storeIdentifiers ?? {},
    approvalRequirements: { production: true, submit: true, upload: true },
    buildProfiles,
    contractVersion: RELEASE_PROFILE_V1_CONTRACT_VERSION,
    createdAt: input.createdAt,
    credentialReferences: [],
    destinations,
    expenditureLimits: {
      monthlyUsdCents: 0,
      perBuildUsdCents: 0,
      perReleaseUsdCents: 0,
    },
    ...(input.framework ?? toolchain?.framework
      ? { framework: input.framework ?? toolchain!.framework }
      : {}),
    platforms,
    preferredTracks: Object.fromEntries(
      destinations
        .filter((destination) => destination.defaultTrack)
        .map((destination) => [destination.id, destination.defaultTrack!]),
    ),
    profileId: input.profileId,
    projectId: input.projectId,
    projectName: input.projectName,
    revision: 1,
    signingReferences: [],
    testCommands: toolchain?.testScripts.map((script) => script.command) ?? [],
    updatedAt: input.createdAt,
    versioningRules: {
      allowAutoIncrement: true,
      buildNumberSource: "git_count",
      strategy: versioning,
      versionSource: versioning === "semver-npm" ? "package_json" : "manual",
    },
  };
}

/** Increments the revision and refreshes the timestamp on an existing profile. */
export function reviseReleaseProfile(
  profile: ReleaseProfileV1,
  updatedAt: string,
): ReleaseProfileV1 {
  assertTimestamp(updatedAt, "Release profile updatedAt");
  return { ...profile, revision: profile.revision + 1, updatedAt };
}

export function assertReleaseProfileV1(
  value: unknown,
): asserts value is ReleaseProfileV1 {
  const record = requireRecord(value, "Release profile");
  assertExactKeys(
    record,
    [
      "applicationPath",
      "appIdentifiers",
      "approvalRequirements",
      "buildProfiles",
      "contractVersion",
      "createdAt",
      "credentialReferences",
      "destinations",
      "expenditureLimits",
      "framework",
      "platforms",
      "preferredTracks",
      "profileId",
      "projectId",
      "projectName",
      "revision",
      "signingReferences",
      "testCommands",
      "updatedAt",
      "versioningRules",
    ],
    "Release profile",
  );
  if (record["contractVersion"] !== RELEASE_PROFILE_V1_CONTRACT_VERSION) {
    throw new TypeError("Unsupported release-profile contract.");
  }
  assertIdentifier(record["profileId"], "Release profile id");
  assertIdentifier(record["projectId"], "Release project id");
  if (record["applicationPath"] !== undefined) {
    assertRelativePath(record["applicationPath"], "Release application path");
  }
  assertText(record["projectName"], "Release project name", 200);
  if (record["framework"] !== undefined)
    assertText(record["framework"], "Release framework", 64);
  assertTimestamp(record["createdAt"], "Release profile createdAt");
  assertTimestamp(record["updatedAt"], "Release profile updatedAt");
  if (
    typeof record["revision"] !== "number" ||
    !Number.isSafeInteger(record["revision"]) ||
    record["revision"] < 1
  ) {
    throw new TypeError("Release profile revision is invalid.");
  }
  assertPlatforms(record["platforms"], "Release profile platforms");
  assertStringArray(record["testCommands"], "Test commands", 50, MAX_COMMAND_LENGTH);

  if (!Array.isArray(record["buildProfiles"])) {
    throw new TypeError("Release build profiles are required.");
  }
  if (record["buildProfiles"].length > MAX_BUILD_PROFILES) {
    throw new TypeError("A release profile has too many build profiles.");
  }
  for (const entry of record["buildProfiles"]) assertBuildProfile(entry);
  uniqueBy(
    record["buildProfiles"] as readonly ReleaseBuildProfileV1[],
    (entry) => entry.id,
    "Build profile ids",
  );

  if (!Array.isArray(record["destinations"])) {
    throw new TypeError("Release destinations are required.");
  }
  for (const entry of record["destinations"]) assertDestination(entry);
  uniqueBy(
    record["destinations"] as readonly ReleaseDestinationV1[],
    (entry) => entry.id,
    "Release destination ids",
  );

  assertCredentialReferences(record["credentialReferences"], "Credential references");
  assertCredentialReferences(record["signingReferences"], "Signing references");

  const approval = requireRecord(
    record["approvalRequirements"],
    "Release approval requirements",
  );
  assertExactKeys(
    approval,
    ["production", "submit", "upload"],
    "Release approval requirements",
  );
  for (const key of ["production", "submit", "upload"] as const) {
    if (approval[key] !== true) {
      throw new TypeError(
        "Every store upload, submission and production release requires owner approval.",
      );
    }
  }

  const limits = requireRecord(
    record["expenditureLimits"],
    "Release expenditure limits",
  );
  assertExactKeys(
    limits,
    ["monthlyUsdCents", "perBuildUsdCents", "perReleaseUsdCents"],
    "Release expenditure limits",
  );
  assertNonNegativeInteger(limits["monthlyUsdCents"], "Monthly expenditure limit");
  assertNonNegativeInteger(limits["perBuildUsdCents"], "Per-build expenditure limit");
  assertNonNegativeInteger(limits["perReleaseUsdCents"], "Per-release expenditure limit");

  assertVersioning(record["versioningRules"]);
  assertIdentifiers(record["appIdentifiers"]);

  if (typeof record["preferredTracks"] !== "object" || record["preferredTracks"] === null || Array.isArray(record["preferredTracks"])) {
    throw new TypeError("Preferred release tracks are invalid.");
  }
  for (const [key, track] of Object.entries(
    record["preferredTracks"] as Record<string, unknown>,
  )) {
    assertIdentifier(key, "Preferred track destination id");
    assertText(track, "Preferred track", 64);
  }
}

function assertBuildProfile(value: unknown): void {
  const record = requireRecord(value, "Release build profile");
  assertExactKeys(
    record,
    [
      "artifactPatterns",
      "environment",
      "estimatedCostUsdCents",
      "id",
      "kind",
      "label",
      "platform",
      "steps",
      "timeoutMs",
    ],
    "Release build profile",
  );
  assertIdentifier(record["id"], "Build profile id");
  assertText(record["label"], "Build profile label", 200);
  assertOneOf(record["platform"], ["android", "ios", "linux", "macos", "web", "windows"], "Build profile platform");
  assertOneOf(record["kind"], BUILD_KINDS_V1, "Build profile kind");
  assertOneOf(record["environment"], BUILD_ENVIRONMENTS_V1, "Build profile environment");
  assertNonNegativeInteger(record["estimatedCostUsdCents"], "Build cost estimate");
  const timeout = record["timeoutMs"];
  if (
    typeof timeout !== "number" ||
    !Number.isSafeInteger(timeout) ||
    timeout < 10_000 ||
    timeout > 4 * 60 * 60_000
  ) {
    throw new TypeError("Build profile timeout is invalid.");
  }
  if (!Array.isArray(record["steps"]) || record["steps"].length > MAX_STEPS) {
    throw new TypeError("Build profile steps are invalid.");
  }
  for (const step of record["steps"]) {
    assertText(step, "Build step", MAX_COMMAND_LENGTH);
  }
  for (const pattern of assertStringArray(
    record["artifactPatterns"],
    "Artifact patterns",
    20,
    500,
  )) {
    assertRelativePath(pattern, "Artifact pattern");
  }
}

function assertDestination(value: unknown): void {
  const record = requireRecord(value, "Release destination");
  assertExactKeys(
    record,
    ["defaultTrack", "displayName", "id", "identifier", "kind", "platform"],
    "Release destination",
  );
  assertIdentifier(record["id"], "Release destination id");
  assertText(record["displayName"], "Release destination name", 200);
  assertOneOf(record["kind"], RELEASE_DESTINATION_KINDS_V1, "Release destination kind");
  assertOneOf(record["platform"], ["android", "ios", "linux", "macos", "web", "windows"], "Release destination platform");
  if (record["identifier"] !== undefined) {
    assertText(record["identifier"], "Release destination identifier", 255);
  }
  if (record["defaultTrack"] !== undefined) {
    assertText(record["defaultTrack"], "Release default track", 64);
  }
}

function assertCredentialReferences(value: unknown, label: string): void {
  if (!Array.isArray(value) || value.length > 32) {
    throw new TypeError(`${label} are invalid.`);
  }
  for (const entry of value) {
    const record = requireRecord(entry, label);
    assertExactKeys(record, ["description", "kind", "provider", "reference"], label);
    assertOneOf(record["kind"], CREDENTIAL_REFERENCE_KINDS_V1, `${label} kind`);
    assertIdentifier(record["provider"], `${label} provider`);
    assertSecureReference(record["reference"], label);
    assertText(record["description"], `${label} description`, 300);
  }
  uniqueBy(
    value as readonly CredentialReferenceV1[],
    (entry) => `${entry.kind}:${entry.provider}:${entry.reference}`,
    label,
  );
}

/**
 * A reference must be a key, not a secret. This rejects long base64 blobs,
 * private-key markers and anything with whitespace, which is how real tokens
 * look, so an owner cannot accidentally paste signing material into a profile
 * that is stored in plain JSON.
 */
function assertSecureReference(value: unknown, label: string): void {
  if (
    typeof value !== "string" ||
    value.length < 1 ||
    value.length > 200 ||
    /[\s]/u.test(value) ||
    /private\s*key|BEGIN [A-Z ]+PRIVATE/iu.test(value)
  ) {
    throw new TypeError(
      `${label} must name a secure credential store entry, not a secret value.`,
    );
  }
  if (value.length > 40 && /^[A-Za-z0-9+/=_-]+$/u.test(value)) {
    throw new TypeError(
      `${label} looks like secret material; store it in the secure credential store and reference the key.`,
    );
  }
}

function assertPlatforms(value: unknown, label: string): void {
  if (!Array.isArray(value)) throw new TypeError(`${label} are required.`);
  for (const platform of value) {
    assertOneOf(platform, ["android", "ios", "linux", "macos", "web", "windows"], label);
  }
}

function assertVersioning(value: unknown): void {
  const record = requireRecord(value, "Release versioning rules");
  assertExactKeys(
    record,
    ["allowAutoIncrement", "buildNumberSource", "strategy", "versionSource"],
    "Release versioning rules",
  );
  assertBoolean(record["allowAutoIncrement"], "Versioning auto-increment");
  assertOneOf(
    record["buildNumberSource"],
    ["git_count", "manual", "store"],
    "Build number source",
  );
  assertOneOf(
    record["versionSource"],
    ["app_config", "git_tag", "gradle", "manual", "package_json"],
    "Version source",
  );
  assertOneOf(
    record["strategy"],
    ["expo-app-config", "gradle", "semver-npm", "xcode-project", "unknown"],
    "Versioning strategy",
  );
}

function assertIdentifiers(value: unknown): void {
  const record = requireRecord(value, "Release app identifiers");
  assertExactKeys(
    record,
    [
      "androidApplicationId",
      "expoSlug",
      "iosBundleIdentifier",
      "macosBundleIdentifier",
      "windowsAppId",
    ],
    "Release app identifiers",
  );
  for (const identifier of Object.values(record)) {
    if (identifier !== undefined) assertText(identifier, "App identifier", 255);
  }
}

function defaultArtifactPatterns(platform: BuildPlatformV1): readonly string[] {
  switch (platform) {
    case "android":
      return [
        "android/app/build/outputs/apk/**/*.apk",
        "android/app/build/outputs/bundle/**/*.aab",
      ];
    case "ios":
      return ["build/**/*.ipa", "ios/build/**/*.ipa"];
    case "macos":
      return ["dist/**/*.dmg", "dist/**/*.zip"];
    case "windows":
      return ["dist/**/*.exe", "dist/**/*.msi"];
    case "linux":
      return ["dist/**/*.AppImage", "dist/**/*.deb"];
    case "web":
      return ["dist/**/*", "build/**/*", "out/**/*"];
  }
}
