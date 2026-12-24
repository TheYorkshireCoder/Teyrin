import { createHash } from "node:crypto";

import {
  BUILD_ENVIRONMENTS_V1,
  BUILD_KINDS_V1,
  type BuildBlockerV1,
  type BuildEnvironmentV1,
  type BuildKindV1,
  type BuildPlatformV1,
} from "./shared.js";
import type {
  ProjectToolchainV1,
} from "./project-discovery-v1.js";
import type {
  ReleaseBuildProfileV1,
  ReleaseProfileV1,
} from "./release-profile-v1.js";
import {
  assertExactKeys,
  assertIdentifier,
  assertNonNegativeInteger,
  assertOneOf,
  assertText,
  assertTimestamp,
  requireRecord,
} from "./validation.js";

/*
 * Build planning.
 *
 * Teyrin does not invent a compiler. A plan chooses the project's own build
 * profile (or its detected script), decides whether that runs locally or on a
 * remote service, and records every reason it cannot start yet: a missing
 * command, an incompatible host, a signing reference or an unauthorised
 * expenditure. Nothing is executed here, so planning is safe to run whenever
 * the owner opens the project.
 */

export const BUILD_PLAN_V1_CONTRACT_VERSION = "2026-12-06" as const;

export interface BuildPlanStepV1 {
  readonly command: string;
  readonly label: string;
}

export interface BuildRequestV1 {
  readonly buildNumber?: string;
  readonly environment?: BuildEnvironmentV1;
  readonly kind: BuildKindV1;
  readonly platform: BuildPlatformV1;
  readonly profileId?: string;
  readonly version?: string;
}

export interface BuildPlanV1 {
  readonly artifactPatterns: readonly string[];
  readonly blockers: readonly BuildBlockerV1[];
  readonly contractVersion: typeof BUILD_PLAN_V1_CONTRACT_VERSION;
  readonly createdAt: string;
  readonly environment: BuildEnvironmentV1;
  readonly estimatedCostUsdCents: number;
  readonly kind: BuildKindV1;
  readonly planId: string;
  readonly platform: BuildPlatformV1;
  readonly profileId: string;
  readonly projectId: string;
  readonly rationale: readonly string[];
  readonly requiresExpenditureApproval: boolean;
  readonly requiresNetwork: boolean;
  readonly steps: readonly BuildPlanStepV1[];
  readonly toolchainFramework?: string;
}

export interface PlanBuildInputV1 {
  readonly buildNumber?: string;
  readonly createdAt: string;
  readonly hostPlatform: "darwin" | "linux" | "win32";
  readonly profile: ReleaseProfileV1;
  readonly request: BuildRequestV1;
  readonly toolchain?: ProjectToolchainV1;
  readonly version?: string;
}

const MAX_STEPS = 12;

export function planBuild(input: PlanBuildInputV1): BuildPlanV1 {
  const { profile, request, toolchain, hostPlatform } = input;
  assertTimestamp(input.createdAt, "Build plan createdAt");
  assertOneOf(request.platform, ["android", "ios", "linux", "macos", "web", "windows"], "Build platform");
  assertOneOf(request.kind, BUILD_KINDS_V1, "Build kind");

  const matchedProfile = selectBuildProfile(profile, request);
  const blockers: BuildBlockerV1[] = [];
  const rationale: string[] = [];
  const environment = resolveEnvironment({
    profile,
    request,
    matchedProfile,
    toolchain,
    hostPlatform,
    rationale,
    blockers,
  });

  if (!profile.platforms.includes(request.platform)) {
    blockers.push({
      code: "host_incompatible",
      detail: `${profile.projectName} is not configured to ship a ${request.platform} build. Add the platform to its release profile first.`,
    });
  }

  const steps = resolveSteps(matchedProfile, toolchain, request, environment, blockers);
  const signingConfigured =
    profile.signingReferences.length > 0 ||
    (toolchain?.signingConfigurations.some(
      (configuration) => configuration.kind !== "none",
    ) ??
      false);

  if (request.kind === "production" || request.kind === "release") {
    if (!signingConfigured) {
      blockers.push({
        code: "signing_missing",
        detail:
          "A release build needs the project's signing configuration. Add a signing reference in the release profile.",
      });
    }
  }

  const estimatedCostUsdCents =
    matchedProfile?.estimatedCostUsdCents ?? 0;
  if (environment !== "local") {
    const perBuild = profile.expenditureLimits.perBuildUsdCents;
    const monthly = profile.expenditureLimits.monthlyUsdCents;
    const conservativeReserve = Math.max(estimatedCostUsdCents, perBuild);
    if (perBuild <= 0 || monthly <= 0) {
      blockers.push({
        code: "expenditure_not_authorised",
        detail:
          "This build runs on a paid remote service and requires positive per-build and monthly expenditure limits in the release profile, or build locally.",
      });
    } else if (estimatedCostUsdCents > perBuild) {
      blockers.push({
        code: "expenditure_not_authorised",
        detail: `The estimated build cost (${formatUsd(estimatedCostUsdCents)}) exceeds the per-build limit (${formatUsd(perBuild)}).`,
      });
    } else if (conservativeReserve > monthly) {
      blockers.push({
        code: "expenditure_not_authorised",
        detail: `The conservative build reservation (${formatUsd(conservativeReserve)}) exceeds the monthly limit (${formatUsd(monthly)}).`,
      });
    }
  }
  if (environment === "remote_eas") {
    for (const step of steps) {
      if (/[;&|`$<>()\n\r]/u.test(step.command)) {
        blockers.push({
          code: "command_missing",
          detail:
            "Remote EAS build steps cannot contain shell chaining or metacharacters. Use a single plain eas build command.",
        });
        break;
      }
    }
  }

  if (request.platform === "ios" && hostPlatform !== "darwin" && environment === "local") {
    blockers.push({
      code: "host_incompatible",
      detail:
        "iOS builds need macOS and Xcode. Choose EAS Build (remote) or run Teyrin on a Mac.",
    });
  }
  if (request.platform === "ios" && hostPlatform !== "darwin") {
    rationale.push(
      environment === "remote_eas"
        ? "iOS builds run remotely because this host is not macOS."
        : "iOS builds need macOS; this host is not macOS, so the plan is blocked until EAS or a Mac is available.",
    );
  }

  const artifactPatterns =
    matchedProfile?.artifactPatterns ??
    (toolchain ? defaultPatterns(request.platform) : []);
  if (artifactPatterns.length === 0) {
    blockers.push({
      code: "artifact_missing",
      detail:
        "No artifact location is recorded for this platform, so Teyrin could not prove the build produced anything. Add an artifact pattern to the release profile.",
    });
  }

  const requiresNetwork =
    environment !== "local" ||
    steps.some((step) =>
      /\b(?:eas|gradle|pod|npm|pnpm|yarn|bun|flutter|curl|wget)\b/iu.test(
        step.command,
      ),
    );
  const requiresExpenditureApproval = environment !== "local";

  const fingerprint = createHash("sha256")
    .update(
      JSON.stringify({
        applicationPath: profile.applicationPath ?? null,
        artifactPatterns,
        authorisedCostUsdCents: profile.expenditureLimits.perBuildUsdCents,
        buildNumber: input.buildNumber ?? null,
        environment,
        estimatedCostUsdCents,
        kind: request.kind,
        monthlyUsdCents: profile.expenditureLimits.monthlyUsdCents,
        platform: request.platform,
        profileId: profile.profileId,
        profileRevision: profile.revision,
        projectId: profile.projectId,
        requiresNetwork,
        steps: steps.map((step) => step.command),
        version: input.version ?? null,
      }),
    )
    .digest("hex");

  return {
    artifactPatterns,
    blockers,
    contractVersion: BUILD_PLAN_V1_CONTRACT_VERSION,
    createdAt: input.createdAt,
    environment,
    estimatedCostUsdCents,
    kind: request.kind,
    planId: `plan_${fingerprint.slice(0, 24)}`,
    platform: request.platform,
    profileId: profile.profileId,
    projectId: profile.projectId,
    rationale,
    requiresExpenditureApproval,
    requiresNetwork,
    steps,
    ...(toolchain ? { toolchainFramework: toolchain.framework } : {}),
  };
}

export function assertBuildPlanV1(value: unknown): asserts value is BuildPlanV1 {
  const record = requireRecord(value, "Build plan");
  assertExactKeys(
    record,
    [
      "artifactPatterns",
      "blockers",
      "contractVersion",
      "createdAt",
      "environment",
      "estimatedCostUsdCents",
      "kind",
      "planId",
      "platform",
      "profileId",
      "projectId",
      "rationale",
      "requiresExpenditureApproval",
      "requiresNetwork",
      "steps",
      "toolchainFramework",
    ],
    "Build plan",
  );
  if (record["contractVersion"] !== BUILD_PLAN_V1_CONTRACT_VERSION) {
    throw new TypeError("Unsupported build-plan contract.");
  }
  assertIdentifier(record["planId"], "Build plan id");
  assertIdentifier(record["profileId"], "Build profile id");
  assertIdentifier(record["projectId"], "Build project id");
  assertTimestamp(record["createdAt"], "Build plan createdAt");
  assertOneOf(record["platform"], ["android", "ios", "linux", "macos", "web", "windows"], "Build plan platform");
  assertOneOf(record["kind"], BUILD_KINDS_V1, "Build plan kind");
  assertOneOf(record["environment"], BUILD_ENVIRONMENTS_V1, "Build plan environment");
  assertNonNegativeInteger(record["estimatedCostUsdCents"], "Build plan cost estimate");
  if (!Array.isArray(record["steps"]) || record["steps"].length > MAX_STEPS) {
    throw new TypeError("Build plan steps are invalid.");
  }
  for (const step of record["steps"]) {
    const item = requireRecord(step, "Build plan step");
    assertExactKeys(item, ["command", "label"], "Build plan step");
    assertText(item["label"], "Build step label", 200);
    assertText(item["command"], "Build step command", 2_000);
  }
  if (!Array.isArray(record["blockers"])) {
    throw new TypeError("Build plan blockers are invalid.");
  }
  for (const blocker of record["blockers"]) {
    const item = requireRecord(blocker, "Build blocker");
    assertExactKeys(item, ["code", "detail"], "Build blocker");
    assertOneOf(
      item["code"],
      [
        "artifact_missing",
        "command_missing",
        "credential_missing",
        "expenditure_not_authorised",
        "host_incompatible",
        "network_not_authorised",
        "signing_missing",
      ],
      "Build blocker code",
    );
    assertText(item["detail"], "Build blocker detail", 1_000);
  }
  if (!Array.isArray(record["rationale"])) {
    throw new TypeError("Build plan rationale is invalid.");
  }
  for (const line of record["rationale"]) {
    assertText(line, "Build rationale", 500);
  }
  if (typeof record["requiresNetwork"] !== "boolean") {
    throw new TypeError("Build plan network requirement is invalid.");
  }
  if (typeof record["requiresExpenditureApproval"] !== "boolean") {
    throw new TypeError("Build plan expenditure flag is invalid.");
  }
}

export function selectBuildProfile(
  profile: ReleaseProfileV1,
  request: BuildRequestV1,
): ReleaseBuildProfileV1 | undefined {
  if (request.profileId) {
    const named = profile.buildProfiles.find(
      (candidate) => candidate.id === request.profileId,
    );
    if (!named) {
      throw new TypeError(
        `Release profile ${profile.profileId} has no build profile named ${request.profileId}.`,
      );
    }
    return named;
  }
  return (
    profile.buildProfiles.find(
      (candidate) =>
        candidate.platform === request.platform && candidate.kind === request.kind,
    ) ??
    profile.buildProfiles.find((candidate) => candidate.platform === request.platform)
  );
}

function resolveEnvironment(input: {
  readonly profile: ReleaseProfileV1;
  readonly request: BuildRequestV1;
  readonly matchedProfile?: ReleaseBuildProfileV1;
  readonly toolchain?: ProjectToolchainV1;
  readonly hostPlatform: "darwin" | "linux" | "win32";
  readonly rationale: string[];
  readonly blockers: BuildBlockerV1[];
}): BuildEnvironmentV1 {
  const easConfigured =
    input.toolchain?.releaseAutomation.includes("eas") ??
    input.profile.framework === "expo";
  const workflowsConfigured =
    (input.toolchain?.deploymentPipelines.length ?? 0) > 0;
  if (input.request.environment) {
    if (input.request.environment === "remote_eas" && !easConfigured) {
      input.blockers.push({
        code: "command_missing",
        detail:
          "This project has no EAS configuration, so a remote EAS build cannot be requested.",
      });
    }
    if (input.request.environment === "github_actions" && !workflowsConfigured) {
      input.blockers.push({
        code: "command_missing",
        detail:
          "This project has no GitHub Actions workflow, so a CI build cannot be requested.",
      });
    }
    input.rationale.push(
      `The owner chose the ${input.request.environment.replace("_", " ")} build environment.`,
    );
    return input.request.environment;
  }
  if (input.matchedProfile) {
    input.rationale.push(
      `Using the "${input.matchedProfile.label}" build profile from ${input.profile.projectName}.`,
    );
    return input.matchedProfile.environment;
  }
  if (input.request.platform === "ios" && input.hostPlatform !== "darwin") {
    input.rationale.push(
      easConfigured
        ? "iOS builds run remotely because this host is not macOS."
        : "iOS builds need macOS; no EAS configuration was found.",
    );
    return easConfigured ? "remote_eas" : "local";
  }
  input.rationale.push(
    "No matching build profile was recorded, so Teyrin used the project's detected build script.",
  );
  return "local";
}

function resolveSteps(
  matchedProfile: ReleaseBuildProfileV1 | undefined,
  toolchain: ProjectToolchainV1 | undefined,
  request: BuildRequestV1,
  environment: BuildEnvironmentV1,
  blockers: BuildBlockerV1[],
): readonly BuildPlanStepV1[] {
  if (matchedProfile?.steps.length) {
    return matchedProfile.steps.map((command) => ({
      command,
      label: describeStep(command),
    }));
  }
  const detected = toolchain?.buildScripts ?? [];
  if (detected.length > 0) {
    return detected.slice(0, MAX_STEPS).map((script) => ({
      command: script.command,
      label: script.name,
    }));
  }
  if (environment === "remote_eas" && toolchain?.releaseAutomation.includes("eas")) {
    return [
      {
        command: `eas build --platform ${request.platform} --profile ${request.kind === "production" ? "production" : "preview"} --non-interactive --no-wait --json`,
        label: "EAS Build",
      },
    ];
  }
  blockers.push({
    code: "command_missing",
    detail:
      "No build command was found. Record the project's own build command in its release profile.",
  });
  return [];
}

function describeStep(command: string): string {
  const first = command.trim().split(/\s+/u).slice(0, 3).join(" ");
  return first.length > 60 ? `${first.slice(0, 57)}…` : first;
}

function defaultPatterns(platform: BuildPlatformV1): readonly string[] {
  switch (platform) {
    case "android":
      return ["android/app/build/outputs/apk/**/*.apk"];
    case "ios":
      return ["build/**/*.ipa"];
    case "macos":
      return ["dist/**/*.dmg"];
    case "windows":
      return ["dist/**/*.exe"];
    case "linux":
      return ["dist/**/*.AppImage"];
    case "web":
      return ["dist/**/*"];
  }
}

function formatUsd(cents: number): string {
  return `$${(cents / 100).toFixed(2)}`;
}
