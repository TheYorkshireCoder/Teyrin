import type {
  TrustedChatToolResultV1,
  TrustedChatToolV1,
} from "@teyrin/chat-runtime" with { "resolution-mode": "import" };
import type { DataClassification, JsonObject } from "@teyrin/contracts" with {
  "resolution-mode": "import",
};

import type { BuildReleaseService } from "./build-release-runtime.js";
import {
  writeResult,
  type ApprovalFieldV1,
  type ToolWriteGateV1,
  type ToolWriteRequestV1,
} from "./connector-tools.js";
import {
  formatArtifactSize,
  type BuildEnvironmentV1,
} from "@teyrin/release-fabric";

/*
 * Chat tools for building and releasing the owner's projects.
 *
 * Reads (discovering a project, planning a build, listing artifacts, polling a
 * store) are automatic. Anything that runs a build or sends a binary to a store
 * is a write with a clear approval card naming the project, version, commit,
 * artifact checksum, track and expected expenditure. Credentials never appear
 * in a card or a result.
 */

const CLASSIFICATION: DataClassification = "internal";
const ALL_CLASSIFICATIONS: readonly DataClassification[] = [
  "public",
  "internal",
  "confidential",
  "restricted",
];
const ACTION_KIND = "mcp.tool.call";

export interface BuildReleaseToolContextV1 {
  readonly gate: ToolWriteGateV1;
  readonly maxResultBytes: number;
  readonly service: BuildReleaseService;
}

type Properties = Record<string, JsonObject>;

export function buildReleaseTools(
  context: BuildReleaseToolContextV1,
): readonly TrustedChatToolV1[] {
  const { gate, maxResultBytes, service } = context;
  const read = readTool(maxResultBytes);
  const write = writeTool(gate, maxResultBytes);
  const frozen = new Map<
    string,
    {
      readonly digest: string;
      readonly runId: string;
      readonly userFraction?: number;
    }
  >();
  const frozenBuilds = new Map<
    string,
    {
      readonly applicationId?: string;
      readonly buildNumber?: string;
      readonly commands: readonly string[];
      readonly commitSha: string;
      readonly configDigest: string;
      readonly destinationId?: string;
      readonly environment: BuildEnvironmentV1;
      readonly kind: "debug" | "preview" | "production" | "release" | "test";
      readonly maxAuthorisedCostUsdCents: number;
      readonly planId: string;
      readonly platform:
        "android" | "ios" | "linux" | "macos" | "web" | "windows";
      readonly profileId: string;
      readonly profileRevision: number;
      readonly requestVersion?: string;
      readonly track?: string;
      readonly version?: string;
      readonly workspaceId: string;
    }
  >();

  return [
    read({
      description:
        "Inspect a project's technology stack, package manager, build and test commands, target platforms, versioning, signing configuration, store identifiers and existing release automation. Read-only.",
      label: "Inspecting the project…",
      name: "build.discover",
      properties: { workspace: workspaceProperty() },
      required: [],
      async run(args) {
        const discovery = service.discover(requiredString(args, "workspace"));
        const toolchain = discovery.toolchain;
        return [
          `${discovery.projectName} (${toolchain.framework})`,
          `Package manager: ${toolchain.packageManager}`,
          `Platforms: ${toolchain.targetPlatforms.join(", ") || "unknown"}`,
          `Versioning: ${toolchain.versioningStrategy}`,
          `Build commands: ${toolchain.buildScripts.map((script) => `${script.name} = ${script.command}`).join("; ") || "none detected"}`,
          `Tests: ${toolchain.testScripts.map((script) => script.command).join("; ") || "none detected"}`,
          `Release automation: ${toolchain.releaseAutomation.join(", ") || "none"}`,
          `Store ids: Android ${toolchain.storeIdentifiers.androidApplicationId ?? "—"}, iOS ${toolchain.storeIdentifiers.iosBundleIdentifier ?? "—"}`,
          `Signing: ${toolchain.signingConfigurations.map((signing) => `${signing.kind} (${signing.reference})`).join("; ")}`,
          ...(toolchain.warnings.length
            ? [
                "",
                "Warnings:",
                ...toolchain.warnings.map((warning) => `- ${warning}`),
              ]
            : []),
          ...(discovery.guidance.length
            ? [
                "",
                "Setup guidance:",
                ...discovery.guidance.map(
                  (item) =>
                    `- [${item.severity}] ${item.action} ${item.detail}`,
                ),
              ]
            : []),
        ].join("\n");
      },
    }),
    read({
      description:
        "List the saved release profiles for the owner's projects. A profile records build commands, platforms, destinations and limits; it never contains a secret.",
      label: "Reading release profiles…",
      name: "build.list_profiles",
      properties: {},
      required: [],
      async run() {
        const profiles = service.listProfiles();
        if (profiles.length === 0) {
          return "No release profiles are saved yet. Open Automations → Builds & Releases and create one for a project folder.";
        }
        return profiles
          .map(
            (profile) =>
              `${profile.projectName} (${profile.profileId})\n  Platforms: ${profile.platforms.join(", ")}\n  Destinations: ${profile.destinations.map((destination) => `${destination.displayName}${destination.defaultTrack ? ` (${destination.defaultTrack})` : ""}`).join(", ") || "none"}\n  Builds: ${profile.buildProfiles.map((build) => `${build.platform}/${build.kind} → ${build.steps.join(" && ") || "no command"}`).join("; ")}`,
          )
          .join("\n\n");
      },
    }),
    read({
      description:
        "Plan a build without running it: which environment (local, EAS, CI), the exact commands, artifact location, expected cost and any blocker that must be fixed first.",
      label: "Planning the build…",
      name: "build.plan",
      properties: {
        kind: {
          enum: ["debug", "preview", "release", "production", "test"],
          type: "string",
        },
        platform: {
          enum: ["android", "ios", "linux", "macos", "web", "windows"],
          type: "string",
        },
        profile: profileProperty(),
        workspace: workspaceProperty(),
      },
      required: ["profile", "workspace", "platform", "kind"],
      async run(args) {
        const plan = service.plan({
          profileId: requiredString(args, "profile"),
          request: {
            kind: buildKind(args),
            platform: platform(args),
          },
          workspaceId: requiredString(args, "workspace"),
        });
        return [
          `Plan ${plan.planId}: ${plan.platform} ${plan.kind} via ${plan.environment}`,
          `Commands: ${plan.steps.map((step) => step.command).join(" && ") || "none"}`,
          `Artifacts: ${plan.artifactPatterns.join(", ")}`,
          `Network: ${plan.requiresNetwork ? "yes" : "no"}; expected cost: $${(plan.estimatedCostUsdCents / 100).toFixed(2)}`,
          ...(plan.rationale.length
            ? ["Why:", ...plan.rationale.map((line) => `- ${line}`)]
            : []),
          ...(plan.blockers.length
            ? [
                "Blockers:",
                ...plan.blockers.map((blocker) => `- ${blocker.detail}`),
              ]
            : []),
        ].join("\n");
      },
    }),
    write({
      description:
        "Build a project with its own build command. Shows the commands, environment and expected expenditure for approval first. A build only counts when a checksummed artifact is produced.",
      label: "Building the project…",
      name: "build.run",
      properties: {
        build_number: { maxLength: 64, type: "string" },
        destination: {
          description:
            "Release destination id, for example google-play. Leave out to build without preparing a release.",
          maxLength: 64,
          type: "string",
        },
        kind: {
          enum: ["debug", "preview", "release", "production", "test"],
          type: "string",
        },
        platform: {
          enum: ["android", "ios", "linux", "macos", "web", "windows"],
          type: "string",
        },
        profile: profileProperty(),
        track: { maxLength: 64, type: "string" },
        version: { maxLength: 64, type: "string" },
        workspace: workspaceProperty(),
      },
      required: ["profile", "workspace", "platform", "kind"],
      async request(args, toolCallId) {
        const profileId = requiredString(args, "profile");
        const workspaceId = requiredString(args, "workspace");
        const targetPlatform = platform(args);
        const targetKind = buildKind(args);
        const requestedVersion = args["version"]
          ? requiredString(args, "version")
          : undefined;
        const requestedBuildNumber = args["build_number"]
          ? requiredString(args, "build_number")
          : undefined;
        const requestedDestination = args["destination"]
          ? requiredString(args, "destination")
          : undefined;
        const requestedTrack = args["track"]
          ? requiredString(args, "track")
          : undefined;
        const preview = await service.inspectBuildTarget({
          ...(requestedBuildNumber
            ? { buildNumber: requestedBuildNumber }
            : {}),
          ...(requestedDestination
            ? { destinationId: requestedDestination }
            : {}),
          profileId,
          request: {
            kind: targetKind,
            platform: targetPlatform,
            ...(requestedVersion ? { version: requestedVersion } : {}),
          },
          ...(requestedTrack ? { track: requestedTrack } : {}),
          ...(requestedVersion ? { version: requestedVersion } : {}),
          workspaceId,
        });
        const { plan, profile } = preview;
        frozenBuilds.set(toolCallId, {
          ...(preview.applicationId
            ? { applicationId: preview.applicationId }
            : {}),
          buildNumber: preview.buildNumber,
          commands: preview.commands,
          commitSha: preview.commitSha,
          configDigest: preview.configDigest,
          ...(requestedDestination
            ? { destinationId: requestedDestination }
            : {}),
          environment: preview.environment,
          kind: targetKind,
          maxAuthorisedCostUsdCents: preview.maxAuthorisedCostUsdCents,
          planId: plan.planId,
          platform: targetPlatform,
          profileId,
          profileRevision: profile.revision,
          ...(requestedVersion ? { requestVersion: requestedVersion } : {}),
          ...(requestedTrack ? { track: requestedTrack } : {}),
          version: preview.version,
          workspaceId,
        });
        return {
          destination: `Build · ${profile.projectName}`,
          fields: [
            { label: "Project", value: profile.projectName },
            { label: "Workspace", value: workspaceId },
            ...(preview.applicationId
              ? [{ label: "Application id", value: preview.applicationId }]
              : []),
            { label: "Platform", value: plan.platform },
            { label: "Build type", value: plan.kind },
            {
              label: "Version",
              value: `${preview.version} (${preview.buildNumber})`,
            },
            { label: "Commit", value: preview.commitSha },
            { label: "Environment", value: plan.environment },
            {
              label: "Commands",
              value: preview.commands.join("\n") || "none",
            },
            {
              label: "Expected cost",
              value: `$${(plan.estimatedCostUsdCents / 100).toFixed(2)}`,
            },
            {
              label: "Max authorised cost",
              value: `$${(preview.maxAuthorisedCostUsdCents / 100).toFixed(2)}`,
            },
            ...(requestedDestination
              ? [{ label: "Destination", value: requestedDestination }]
              : []),
            ...(requestedTrack
              ? [{ label: "Track", value: requestedTrack }]
              : []),
            { label: "Profile revision", value: String(profile.revision) },
            { label: "Network", value: plan.requiresNetwork ? "yes" : "no" },
            ...(plan.blockers.length
              ? [
                  {
                    label: "Blockers",
                    value: plan.blockers
                      .map((blocker) => blocker.detail)
                      .join("\n"),
                  },
                ]
              : []),
          ],
          kind: ACTION_KIND,
          payload: {
            commitSha: preview.commitSha,
            configDigest: preview.configDigest,
            planId: plan.planId,
            platform: plan.platform,
            profileId: plan.profileId,
            profileRevision: profile.revision,
            projectId: plan.projectId,
            workspaceId,
          },
          question: "Run this build?",
          toolCallId,
          toolName: "build.run",
        };
      },
      async act(_args, _signal, toolCallId) {
        const frozenBuild = frozenBuilds.get(toolCallId);
        if (!frozenBuild) {
          throw new Error("The approved build plan is no longer available.");
        }
        const result = await service.startBuild({
          ...(frozenBuild.applicationId
            ? { expectedApplicationId: frozenBuild.applicationId }
            : {}),
          expectedCommands: frozenBuild.commands,
          expectedCommitSha: frozenBuild.commitSha,
          expectedConfigDigest: frozenBuild.configDigest,
          expectedEnvironment: frozenBuild.environment,
          expectedMaxCostUsdCents: frozenBuild.maxAuthorisedCostUsdCents,
          expectedPlanId: frozenBuild.planId,
          expectedProfileRevision: frozenBuild.profileRevision,
          ...(frozenBuild.buildNumber
            ? { buildNumber: frozenBuild.buildNumber }
            : {}),
          ...(frozenBuild.destinationId
            ? { destinationId: frozenBuild.destinationId }
            : {}),
          profileId: frozenBuild.profileId,
          request: {
            kind: frozenBuild.kind,
            platform: frozenBuild.platform,
            ...(frozenBuild.requestVersion
              ? { version: frozenBuild.requestVersion }
              : {}),
          },
          ...(frozenBuild.track ? { track: frozenBuild.track } : {}),
          ...(frozenBuild.version ? { version: frozenBuild.version } : {}),
          workspaceId: frozenBuild.workspaceId,
        });
        return {
          message: [
            result.detail,
            `Build ${result.buildId} · ${result.version} (${result.buildNumber}) · commit ${result.commitSha}`,
            ...result.artifacts.map(
              (stored) =>
                `- ${stored.artifact.fileName}: ${formatArtifactSize(stored.artifact.sizeBytes)}, SHA-256 ${stored.artifact.sha256}, signing ${stored.artifact.signingStatus}, artifact ${stored.artifact.artifactId}`,
            ),
            result.run
              ? `Release ${result.run.runId} is ${result.run.stage}.`
              : "",
            "Artifacts are downloadable from Automations → Builds & Releases and the Android companion.",
          ]
            .filter(Boolean)
            .join("\n"),
        };
      },
      cleanup: (toolCallId) => frozenBuilds.delete(toolCallId),
    }),
    read({
      description:
        "List built artifacts with project, version, platform, build type, size, source commit, SHA-256 checksum, signing state and verification.",
      label: "Listing build artifacts…",
      name: "build.list_artifacts",
      properties: {},
      required: [],
      async run() {
        const builds = service.listBuilds();
        if (builds.length === 0) return "No build artifacts are stored yet.";
        return builds
          .map(
            (stored) =>
              `${stored.artifact.projectName} ${stored.artifact.version} (${stored.artifact.buildNumber}) · ${stored.artifact.platform} ${stored.artifact.buildKind}\n  ${stored.downloadName} · ${formatArtifactSize(stored.artifact.sizeBytes)} · commit ${stored.artifact.commitSha}\n  SHA-256 ${stored.artifact.sha256} · signing ${stored.artifact.signingStatus} · ${stored.artifact.verification.status}\n  artifact ${stored.artifact.artifactId}`,
          )
          .join("\n\n");
      },
    }),
    write({
      description:
        "Prepare a release for owner approval: choose an artifact and destination, create the release run and show the exact approval summary. Nothing is uploaded by this step.",
      label: "Preparing the release…",
      name: "release.prepare",
      properties: {
        artifact: { maxLength: 128, type: "string" },
        destination: { maxLength: 64, type: "string" },
        profile: profileProperty(),
        track: { maxLength: 64, type: "string" },
      },
      required: ["artifact", "profile", "destination"],
      async request(args, toolCallId) {
        const artifactId = requiredString(args, "artifact");
        const profileId = requiredString(args, "profile");
        const destinationId = requiredString(args, "destination");
        const track = args["track"] ? requiredString(args, "track") : undefined;
        return {
          destination: "Release preparation",
          fields: [
            { label: "Artifact", value: artifactId },
            { label: "Profile", value: profileId },
            { label: "Destination", value: destinationId },
            ...(track ? [{ label: "Track", value: track }] : []),
            {
              label: "Store effect",
              value:
                "None — creates a local release run ready for upload approval.",
            },
          ],
          kind: ACTION_KIND,
          payload: {
            artifactId,
            destinationId,
            profileId,
            ...(track ? { track } : {}),
          },
          question: "Create this release run for review?",
          toolCallId,
          toolName: "release.prepare",
        };
      },
      async act(args) {
        const run = service.createRelease({
          artifactId: requiredString(args, "artifact"),
          destinationId: requiredString(args, "destination"),
          profileId: requiredString(args, "profile"),
          ...(args["track"] ? { track: requiredString(args, "track") } : {}),
        });
        const approval = await service.prepareApproval(run.runId);
        return {
          message: [
            `Release ${run.runId} is ready for approval.`,
            ...approval.fields.map((field) => `${field.label}: ${field.value}`),
            `Approval digest: ${approval.approvalDigest}`,
            "Nothing has been sent to a store. Use release.upload with this run id, or approve it in Automations.",
          ].join("\n"),
        };
      },
    }),
    write({
      description:
        "Upload a prepared release to its store after owner approval. Distinguishes uploading from submitting and publishing: a testing-track upload is not a production release.",
      label: "Uploading the release…",
      name: "release.upload",
      properties: { run: { maxLength: 128, type: "string" } },
      required: ["run"],
      async request(args, toolCallId) {
        const runId = requiredString(args, "run");
        const approval = await service.prepareApproval(runId);
        frozen.set(toolCallId, { digest: approval.approvalDigest, runId });
        return approvalRequest({
          approval,
          question: "Upload this build to the store?",
          toolCallId,
          toolName: "release.upload",
        });
      },
      async act(_args, _signal, toolCallId) {
        const entry = frozen.get(toolCallId);
        if (!entry)
          throw new Error("The approved release is no longer available.");
        const run = await service.approveAndUpload({
          approvalId: `approval_${toolCallId}`,
          digest: entry.digest,
          runId: entry.runId,
        });
        return {
          message: `${service.describeRun(run.runId)}\nRelease ${run.runId} is ${run.stage}.`,
        };
      },
      cleanup: (toolCallId) => frozen.delete(toolCallId),
    }),
    write({
      description:
        "Submit a prepared release for store review or start the production rollout. This is a second approval, separate from uploading. Nothing is claimed live until the store confirms it.",
      label: "Submitting the release…",
      name: "release.publish",
      properties: {
        run: { maxLength: 128, type: "string" },
        user_fraction: {
          description:
            "Staged rollout fraction between 0 and 1, for Google Play production.",
          maximum: 0.99,
          minimum: 0.01,
          type: "number",
        },
      },
      required: ["run"],
      async request(args, toolCallId) {
        const runId = requiredString(args, "run");
        const fraction =
          typeof args["user_fraction"] === "number"
            ? args["user_fraction"]
            : undefined;
        const approval = await service.prepareApproval(runId, "publish", {
          ...(fraction !== undefined
            ? { rolloutPercentage: Math.round(fraction * 100) }
            : {}),
        });
        frozen.set(toolCallId, {
          digest: approval.approvalDigest,
          runId,
          ...(fraction !== undefined ? { userFraction: fraction } : {}),
        });
        return approvalRequest({
          approval,
          question: "Submit this release to the store?",
          toolCallId,
          toolName: "release.publish",
        });
      },
      async act(_args, _signal, toolCallId) {
        const entry = frozen.get(toolCallId);
        if (!entry)
          throw new Error("The approved release is no longer available.");
        const run = await service.publishRelease({
          approvalId: `approval_publish_${toolCallId}`,
          digest: entry.digest,
          runId: entry.runId,
          ...(entry.userFraction !== undefined
            ? { userFraction: entry.userFraction }
            : {}),
        });
        return {
          message: `${service.describeRun(run.runId)}\nRelease ${run.runId} is ${run.stage}.`,
        };
      },
      cleanup: (toolCallId) => frozen.delete(toolCallId),
    }),
    write({
      description:
        "Halt an active Google Play rollout after a fresh owner approval. This does not delete the release.",
      label: "Halting the rollout…",
      name: "release.halt",
      properties: { run: { maxLength: 128, type: "string" } },
      required: ["run"],
      async request(args, toolCallId) {
        const runId = requiredString(args, "run");
        const approval = await service.prepareApproval(runId, "halt_rollout");
        frozen.set(toolCallId, { digest: approval.approvalDigest, runId });
        return approvalRequest({
          approval,
          question: "Halt this Google Play rollout?",
          toolCallId,
          toolName: "release.halt",
        });
      },
      async act(_args, _signal, toolCallId) {
        const entry = frozen.get(toolCallId);
        if (!entry)
          throw new Error("The approved release is no longer available.");
        const run = await service.haltGoogleRollout({
          approvalId: `approval_halt_${toolCallId}`,
          digest: entry.digest,
          runId: entry.runId,
        });
        return {
          message: `${service.describeRun(run.runId)}\nRelease ${run.runId} is ${run.stage}.`,
        };
      },
      cleanup: (toolCallId) => frozen.delete(toolCallId),
    }),
    read({
      description:
        "Ask the store for the current status of a release and record its answer. Only the store can report review, approval or a live production release.",
      label: "Checking the store…",
      name: "release.status",
      properties: { run: { maxLength: 128, type: "string" } },
      required: ["run"],
      async run(args) {
        const run = await service.pollRelease(requiredString(args, "run"));
        return `${run.runId} is ${run.stage}.\n${service.describeRun(run.runId)}\nLast event: ${run.history.at(-1)?.evidence.detail ?? "none"}`;
      },
    }),
    write({
      description:
        "Cancel a release run. Nothing further is sent to the store.",
      label: "Cancelling the release…",
      name: "release.cancel",
      properties: { run: { maxLength: 128, type: "string" } },
      required: ["run"],
      async request(args, toolCallId) {
        return {
          destination: "Release",
          fields: [{ label: "Run", value: requiredString(args, "run") }],
          kind: ACTION_KIND,
          payload: { runId: requiredString(args, "run") },
          question: "Cancel this release?",
          toolCallId,
          toolName: "release.cancel",
        };
      },
      async act(args) {
        const run = service.cancelRelease(requiredString(args, "run"));
        return { message: `Release ${run.runId} is ${run.stage}.` };
      },
    }),
  ];
}

function approvalRequest(input: {
  readonly approval: Awaited<
    ReturnType<BuildReleaseService["prepareApproval"]>
  >;
  readonly question: string;
  readonly toolCallId: string;
  readonly toolName: string;
}): ToolWriteRequestV1 {
  const behaviourDescription =
    input.approval.manifest.approvalScope === "publish"
      ? input.approval.manifest.publicationBehaviour === "publish_staged"
        ? `This approves starting a ${input.approval.manifest.rolloutPercentage}% staged rollout on ${input.approval.manifest.track}.`
        : `This approves submitting or publishing this release on ${input.approval.manifest.track}.`
      : input.approval.manifest.approvalScope === "halt_rollout"
        ? `This approves halting the active rollout on ${input.approval.manifest.track}.`
        : "This approves one upload. Submitting for review or publishing to production needs its own approval.";
  const fields: ApprovalFieldV1[] = [
    ...input.approval.fields,
    { label: "Approval digest", value: input.approval.approvalDigest },
    {
      label: "Publishing behaviour",
      value: behaviourDescription,
    },
  ];
  return {
    destination: "Store release",
    fields,
    kind: ACTION_KIND,
    payload: {
      approvalDigest: input.approval.approvalDigest,
      destinationId: input.approval.run.destinationId,
      runId: input.approval.run.runId,
    },
    question: input.question,
    toolCallId: input.toolCallId,
    toolName: input.toolName,
  };
}

function definition(spec: {
  readonly description: string;
  readonly name: string;
  readonly properties: Properties;
  readonly required: readonly string[];
}) {
  return {
    description: spec.description,
    inputSchema: {
      additionalProperties: false,
      properties: spec.properties,
      ...(spec.required.length ? { required: [...spec.required] } : {}),
      type: "object",
    },
    name: spec.name,
  };
}

function failure(error: unknown): TrustedChatToolResultV1 {
  const message =
    error instanceof Error && error.message
      ? error.message
      : "The build or release action failed.";
  return {
    classification: CLASSIFICATION,
    content: message.slice(0, 2_000),
    status: "error",
  };
}

function readTool(maxResultBytes: number) {
  return (spec: {
    readonly description: string;
    readonly label: string;
    readonly name: string;
    readonly properties: Properties;
    readonly required: readonly string[];
    run(args: JsonObject, signal: AbortSignal | undefined): Promise<string>;
  }): TrustedChatToolV1 => ({
    applicableClassifications: ALL_CLASSIFICATIONS,
    cancellation: "abort_signal",
    definition: definition(spec),
    deriveResultClassification: (record) =>
      record.classification ?? CLASSIFICATION,
    effectClass: "read",
    isEligible: () => true,
    label: spec.label,
    maxResultBytes,
    name: spec.name,
    async execute(args, signal) {
      try {
        const text = await spec.run(args, signal);
        return {
          classification: CLASSIFICATION,
          content: text.slice(0, maxResultBytes - 64),
          status: "success" as const,
        };
      } catch (error) {
        return failure(error);
      }
    },
  });
}

function writeTool(gate: ToolWriteGateV1, maxResultBytes: number) {
  return (spec: {
    readonly description: string;
    readonly label: string;
    readonly name: string;
    readonly properties: Properties;
    readonly required: readonly string[];
    request(
      args: JsonObject,
      toolCallId: string,
      signal: AbortSignal | undefined,
    ): Promise<ToolWriteRequestV1>;
    act(
      args: JsonObject,
      signal: AbortSignal | undefined,
      toolCallId: string,
    ): Promise<{ readonly message: string; readonly url?: string }>;
    cleanup?: (toolCallId: string) => void;
  }): TrustedChatToolV1 => ({
    applicableClassifications: ALL_CLASSIFICATIONS,
    cancellation: "abort_signal",
    definition: definition(spec),
    deriveResultClassification: (record) =>
      record.classification ?? CLASSIFICATION,
    effectClass: "write",
    isEligible: () => true,
    label: spec.label,
    maxResultBytes,
    name: spec.name,
    async execute(args, signal, metadata) {
      const toolCallId = metadata?.toolCallId;
      if (!toolCallId) {
        return failure(new Error("The approval gate needs a tool call id."));
      }
      let request: ToolWriteRequestV1;
      try {
        request = await spec.request(args, toolCallId, signal);
      } catch (error) {
        return failure(error);
      }
      try {
        return writeResult(
          await gate.run(
            request,
            async () => {
              const result = await spec.act(args, signal, toolCallId);
              return { message: result.message.slice(0, maxResultBytes - 64) };
            },
            signal,
          ),
        );
      } catch (error) {
        return failure(error);
      } finally {
        spec.cleanup?.(toolCallId);
      }
    },
  });
}

function workspaceProperty(): JsonObject {
  return {
    description: "Workspace id from code.workspaces.",
    maxLength: 64,
    minLength: 1,
    type: "string",
  };
}

function profileProperty(): JsonObject {
  return {
    description: "Release profile id. Use build.list_profiles to find it.",
    maxLength: 64,
    minLength: 1,
    type: "string",
  };
}

function requiredString(args: JsonObject, key: string): string {
  const value = args[key];
  if (typeof value !== "string" || !value.trim()) {
    throw new TypeError(`Tool argument ${key} is required.`);
  }
  return value.trim();
}

function platform(
  args: JsonObject,
): "android" | "ios" | "linux" | "macos" | "web" | "windows" {
  const value = args["platform"];
  if (
    !["android", "ios", "linux", "macos", "web", "windows"].includes(
      String(value),
    )
  ) {
    throw new TypeError("Tool argument platform is invalid.");
  }
  return value as "android" | "ios" | "linux" | "macos" | "web" | "windows";
}

function buildKind(
  args: JsonObject,
): "debug" | "preview" | "release" | "production" | "test" {
  const value = args["kind"];
  if (
    !["debug", "preview", "release", "production", "test"].includes(
      String(value),
    )
  ) {
    throw new TypeError("Tool argument kind is invalid.");
  }
  return value as "debug" | "preview" | "release" | "production" | "test";
}
