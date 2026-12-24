import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createWriteStream } from "node:fs";
import { Readable } from "node:stream";
import type { ReadableStream as WebReadableStream } from "node:stream/web";
import { promisify } from "node:util";
import {
  closeSync,
  createReadStream,
  mkdirSync,
  mkdtempSync,
  rmSync,
  lstatSync,
  openAsBlob,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";

import {
  AppStoreConnectClient,
  BuildArtifactStore,
  BuildOperationStore,
  assertRelativePath,
  conservativeOperationCostUsdCents,
  createBuildOperation,
  isTerminalBuildOperation,
  updateBuildOperation,
  RegulatoryAnswersStore,
  ReleaseCoordinator,
  ReleaseProfileStore,
  ReleaseRunStore,
  appStoreUploadGuidance,
  assertReleaseProfileV1,
  buildSetupGuidance,
  buildArtifactMediaType,
  createAppStoreConnectJwt,
  createBuildArtifact,
  createGooglePlayAccessToken,
  createRegulatoryAnswers,
  createReleaseManifestV1,
  createReleaseProfile,
  discoverProject,
  easSubmitCommand,
  executeBuildPlan,
  missingRegulatoryRequirements,
  imageDimensions,
  planBuild,
  releaseManifestDigest,
  type BuildArtifactMetadataV1,
  type BuildArtifactV1,
  type BuildOperationV1,
  type BuildPlanV1,
  type BuildKindV1,
  type BuildPlatformV1,
  type BuildRequestV1,
  type CollectedArtifactFileV1,
  type CreateReleaseRunInputV1,
  type ProjectToolchainV1,
  type ReleaseApprovalScopeV1,
  type RegulatoryAnswersV1,
  type ReleaseManifestV1,
  type ReleaseMetadataV1,
  type ReleaseProfileV1,
  type ReleaseReadinessCheckV1,
  type ReleaseReadinessV1,
  type ScreenshotAssetV1,
  validateScreenshotDimensions,
  type ReleaseRunV1,
  type ReleaseStageV1,
  type StoredBuildArtifactV1,
  GooglePlayClient,
} from "@teyrin/release-fabric";

import {
  assertPublicHttpsUrlSync,
  createPinnedPublicHttpsFetch,
} from "./mcp-oauth.js";
import { inspectArtifactWithHostTools } from "./build-artifact-inspector.js";
import type { CodeWorkspaceV1, CodeWorkspaces } from "./code-workspaces.js";
import {
  redactReleaseErrorText,
  type ReleaseCredentials,
} from "./release-credentials.js";

const execFileAsync = promisify(execFile);

/*
 * Universal build and release management.
 *
 * This service is the only place that runs a build command, stores a build
 * artifact or talks to a store. It reuses the owner's existing code workspace,
 * its "Run on this computer" switch, the existing host command runner (through
 * `CodeWorkspaces.run`) and the existing approval gate (the caller provides it).
 *
 * Design rules:
 *  - a build runs the project's own command, never a proprietary compiler;
 *  - a build only counts when an artifact with a checksum can be shown;
 *  - nothing is sent to a store without an approval whose digest matches the
 *    exact project, version, commit, artifact and destination;
 *  - "uploaded", "submitted", "approved" and "published" stay distinct, and
 *    only a store poll can report the last three.
 */

const MAX_DISCOVERY_FILE_BYTES = 512 * 1024;
const MAX_COLLECTED_FILES = 25;
const MAX_WALK_ENTRIES = 20_000;
const WALK_DEPTH = 14;
const REQUIRED_HOST_MESSAGE =
  'Builds run in the project folder on this computer. Open the folder on the Code screen and switch it to "Run on this computer", then try again.';

export type { BuildOperationV1 } from "@teyrin/release-fabric";

export interface BuildReleaseDiscoveryV1 {
  readonly guidance: readonly {
    readonly action: string;
    readonly code: string;
    readonly detail: string;
    readonly severity: "blocking" | "warning";
  }[];
  readonly projectId?: string;
  readonly projectName: string;
  readonly toolchain: ProjectToolchainV1;
  readonly workspaceId: string;
  readonly workspaceName: string;
}

interface PreparedBuildV1 {
  readonly applicationId?: string;
  readonly buildId: string;
  readonly buildNumber: string;
  readonly commitSha: string;
  readonly configDigest: string;
  readonly discovery: BuildReleaseDiscoveryV1;
  readonly plan: BuildPlanV1;
  readonly profile: ReleaseProfileV1;
  readonly providerProjectId?: string;
  readonly root: string;
  readonly version: string;
  readonly workspace: CodeWorkspaceV1;
}

export interface BuildApprovalPreviewV1 {
  readonly applicationId?: string;
  readonly buildNumber: string;
  readonly commands: readonly string[];
  readonly commitSha: string;
  readonly configDigest: string;
  readonly environment: BuildPlanV1["environment"];
  readonly maxAuthorisedCostUsdCents: number;
  readonly plan: BuildPlanV1;
  readonly profile: ReleaseProfileV1;
  readonly version: string;
}

export interface BuildStartInputV1 {
  readonly buildNumber?: string;
  readonly expectedApplicationId?: string;
  readonly expectedCommands?: readonly string[];
  readonly expectedCommitSha?: string;
  readonly expectedConfigDigest?: string;
  readonly expectedEnvironment?: BuildPlanV1["environment"];
  readonly expectedMaxCostUsdCents?: number;
  readonly expectedPlanId?: string;
  readonly expectedProfileRevision?: number;
  readonly destinationId?: string;
  readonly profileId: string;
  readonly request: BuildRequestV1;
  readonly track?: string;
  readonly version?: string;
  readonly workspaceId: string;
}

export type BuildProgressEventV1 =
  | {
      readonly buildId: string;
      readonly kind: BuildKindV1;
      readonly planId: string;
      readonly platform: BuildPlatformV1;
      readonly steps: readonly string[];
      readonly type: "build.started";
    }
  | {
      readonly buildId: string;
      readonly command: string;
      readonly index: number;
      readonly label: string;
      readonly status:
        "cancelled" | "failed" | "passed" | "running" | "timed_out";
      readonly type: "build.step";
    }
  | {
      readonly artifactId: string;
      readonly buildId: string;
      readonly fileName: string;
      readonly sha256: string | undefined;
      readonly sizeBytes: number;
      readonly type: "build.artifact";
    }
  | {
      readonly buildId: string;
      readonly detail: string;
      readonly status: "cancelled" | "failed" | "succeeded";
      readonly type: "build.finished";
    };

export interface BuildStartOptionsV1 {
  readonly onProgress?: (event: BuildProgressEventV1) => void;
  /** Internal: the durable operation this execution belongs to. */
  readonly operationId?: string;
}

export interface BuildStartResultV1 {
  readonly artifacts: readonly StoredBuildArtifactV1[];
  readonly buildId: string;
  readonly commitSha: string;
  readonly plan: BuildPlanV1;
  readonly provenance?: {
    readonly cleanSource: boolean;
    readonly commitSha: string;
    readonly lockfile?: string;
    readonly lockfileHash?: string;
  };
  readonly run?: ReleaseRunV1;
  readonly status: "cancelled" | "failed" | "succeeded";
  readonly version: string;
  readonly buildNumber: string;
  readonly detail: string;
}

export interface ReleaseApprovalViewV1 {
  readonly approvalDigest: string;
  readonly artifact: BuildArtifactV1;
  readonly fields: readonly {
    readonly label: string;
    readonly value: string;
  }[];
  readonly manifest: ReleaseManifestV1;
  readonly run: ReleaseRunV1;
}

export interface BuildReleaseSnapshotV1 {
  readonly activeBuildIds: readonly string[];
  readonly builds: readonly StoredBuildArtifactV1[];
  readonly operations: readonly BuildOperationV1[];
  readonly credentials: ReturnType<ReleaseCredentials["status"]>;
  readonly profiles: readonly ReleaseProfileV1[];
  readonly runs: readonly ReleaseRunV1[];
  readonly workspaces: readonly {
    readonly id: string;
    readonly name: string;
    readonly projectId?: string;
    readonly hostCapable: boolean;
  }[];
}

export interface BuildReleaseServiceOptionsV1 {
  readonly altoolRunner?: (
    args: readonly string[],
    options: { readonly cwd: string; readonly env: NodeJS.ProcessEnv },
  ) => Promise<{ readonly exitCode: number; readonly output: string }>;
  readonly credentials: ReleaseCredentials;
  readonly artifactFetchImplementation?: typeof fetch;
  readonly fetchImplementation?: typeof fetch;
  readonly hostPlatform?: "darwin" | "linux" | "win32";
  readonly now?: () => number;
  readonly remotePollIntervalMs?: number;
  readonly rootDirectory: string;
  readonly secureDirectory?: string;
  readonly workspaces: CodeWorkspaces;
}

export class BuildReleaseService {
  readonly #activeBuilds = new Map<string, AbortController>();
  readonly #activeReleaseOps = new Set<string>();
  readonly #altoolRunner: NonNullable<
    BuildReleaseServiceOptionsV1["altoolRunner"]
  >;
  readonly #inFlightRemoteTargets = new Set<string>();
  readonly #operations: BuildOperationStore;
  readonly #operationListeners = new Set<
    (operation: BuildOperationV1) => void
  >();
  readonly #operationControllers = new Map<string, AbortController>();
  readonly #operationPromises = new Map<
    string,
    Promise<BuildStartResultV1 | undefined>
  >();
  #disposed = false;
  readonly #artifactFetch: typeof fetch;
  readonly #artifacts: BuildArtifactStore;
  readonly #coordinator: ReleaseCoordinator;
  readonly #credentials: ReleaseCredentials;
  readonly #fetch: typeof fetch;
  readonly #hostPlatform: "darwin" | "linux" | "win32";
  readonly #now: () => number;
  readonly #profiles: ReleaseProfileStore;
  readonly #regulatory: RegulatoryAnswersStore;
  readonly #rootDirectory: string;
  readonly #remotePollIntervalMs: number;
  readonly #runs: ReleaseRunStore;
  readonly #secureDirectory: string;
  readonly #workspaces: CodeWorkspaces;

  public constructor(options: BuildReleaseServiceOptionsV1) {
    this.#hostPlatform =
      options.hostPlatform ??
      (process.platform as "darwin" | "linux" | "win32");
    this.#now = options.now ?? (() => Date.now());
    this.#rootDirectory = options.rootDirectory;
    this.#secureDirectory =
      options.secureDirectory ?? join(options.rootDirectory, "secure");
    this.#altoolRunner =
      options.altoolRunner ??
      (async (args, execOptions) => {
        try {
          const result = await execFileAsync("/usr/bin/xcrun", [...args], {
            cwd: execOptions.cwd,
            env: execOptions.env,
            maxBuffer: 4 * 1024 * 1024,
            timeout: 45 * 60_000,
          });
          return {
            exitCode: 0,
            output: `${result.stdout ?? ""}\n${result.stderr ?? ""}`.trim(),
          };
        } catch (error) {
          const failed = error as {
            readonly code?: number | string;
            readonly message?: string;
            readonly stderr?: string;
            readonly stdout?: string;
          };
          return {
            exitCode: typeof failed.code === "number" ? failed.code : 1,
            output:
              `${failed.stdout ?? ""}\n${failed.stderr ?? ""}\n${failed.message ?? ""}`.trim(),
          };
        }
      });
    const directory = join(options.rootDirectory, "build-release");
    this.#artifacts = new BuildArtifactStore(join(directory, "artifacts"), {
      now: () => new Date(this.#now()),
    });
    this.#profiles = new ReleaseProfileStore(
      join(directory, "state"),
      () => new Date(this.#now()),
    );
    this.#runs = new ReleaseRunStore(
      join(directory, "state"),
      () => new Date(this.#now()),
    );
    this.#remotePollIntervalMs = options.remotePollIntervalMs ?? 15_000;
    this.#operations = new BuildOperationStore(
      join(directory, "state"),
      () => new Date(this.#now()),
    );
    this.#regulatory = new RegulatoryAnswersStore(
      join(directory, "state"),
      () => new Date(this.#now()),
    );
    const recovered = this.#operations.recoverInterrupted(
      new Date(this.#now()).toISOString(),
    );
    for (const operation of recovered) {
      if (operation.status === "reconnecting") {
        void this.#resumeRemoteOperation(operation);
      }
    }
    this.#coordinator = new ReleaseCoordinator({
      now: () => new Date(this.#now()),
      runs: this.#runs,
    });
    this.#credentials = options.credentials;
    this.#fetch = options.fetchImplementation ?? fetch;
    this.#artifactFetch =
      options.artifactFetchImplementation ??
      createPinnedPublicHttpsFetch({ allowRedirects: true });
    this.#workspaces = options.workspaces;
  }

  /* --------------------------------------------------------------------- */
  /* Discovery and profiles                                                */
  /* --------------------------------------------------------------------- */

  public discover(workspaceId: string): BuildReleaseDiscoveryV1 {
    const workspace = this.#workspace(workspaceId);
    const root = this.#hostRoot(workspace);
    const paths = walkProjectPaths(root);
    const contents: Record<string, string> = {};
    for (const path of nestedPackagePaths(root)) {
      if (contents[path] !== undefined) continue;
      try {
        const full = resolveContainedHostPath(root, path);
        if (!full) continue;
        const info = lstatSync(full);
        if (!info.isFile() || info.size > MAX_DISCOVERY_FILE_BYTES) continue;
        contents[path] = readFileSync(full, "utf8");
      } catch {
        // Optional nested manifests are skipped when unreadable.
      }
    }
    for (const path of CANDIDATE_CONFIG_FILES) {
      if (!paths.includes(path)) continue;
      const full = resolveContainedHostPath(root, path);
      if (!full) continue;
      try {
        const info = lstatSync(full);
        if (!info.isFile() || info.size > MAX_DISCOVERY_FILE_BYTES) continue;
        contents[path] = readFileSync(full, "utf8");
      } catch {
        // An unreadable optional file is not fatal; discovery reports it.
      }
    }
    const toolchain = discoverProject({
      contents,
      hostPlatform: this.#hostPlatform,
      nestedPackages: Object.entries(contents)
        .filter(([path]) =>
          /^(?:apps|services)\/[^/]+\/package\.json$/u.test(path),
        )
        .slice(0, 40)
        .map(([path, packageContents]) => ({
          contents: packageContents,
          path,
        })),
      paths,
    });
    const guidance = buildSetupGuidance(toolchain, {
      hostPlatform: this.#hostPlatform,
      platforms: toolchain.targetPlatforms,
    });
    return {
      guidance,
      ...(workspace.projectId ? { projectId: workspace.projectId } : {}),
      projectName: toolchain.projectName,
      toolchain,
      workspaceId: workspace.id,
      workspaceName: workspace.name,
    };
  }

  public createProfile(input: {
    readonly applicationPath?: string;
    readonly projectId: string;
    readonly projectName?: string;
    readonly workspaceId: string;
  }): ReleaseProfileV1 {
    const discovery = this.discover(input.workspaceId);
    const now = new Date(this.#now()).toISOString();
    const application = input.applicationPath
      ? discovery.toolchain.applications?.find(
          (candidate) => candidate.path === input.applicationPath,
        )
      : undefined;
    if (input.applicationPath && !application) {
      throw new TypeError(
        "That application was not found in this monorepo. Inspect the project and choose one of the listed applications.",
      );
    }
    const created = createReleaseProfile({
      ...(input.applicationPath
        ? { applicationPath: input.applicationPath }
        : {}),
      createdAt: now,
      profileId: `profile_${createHash("sha256")
        .update(`${input.projectId}${input.applicationPath ?? ""}`)
        .digest("hex")
        .slice(0, 20)}`,
      projectId: input.projectId,
      projectName:
        input.projectName?.trim() || application?.name || discovery.projectName,
      toolchain: discovery.toolchain,
    });
    const profile = application
      ? {
          ...created,
          buildProfiles: created.buildProfiles.map((build) => ({
            ...build,
            artifactPatterns: build.artifactPatterns.map(
              (pattern) => `${application.path}/${pattern}`,
            ),
            steps: build.steps.map((step) =>
              step.startsWith("cd ")
                ? step
                : `cd ${shellEscape(application.path)} && ${step}`,
            ),
          })),
          destinations: created.destinations.filter((destination) =>
            application.platforms.includes(destination.platform),
          ),
          platforms: application.platforms,
        }
      : created;
    assertReleaseProfileV1(profile);
    return this.#profiles.save(profile);
  }

  public saveProfile(input: unknown): ReleaseProfileV1 {
    assertReleaseProfileV1(input);
    return this.#profiles.save(input);
  }

  public removeProfile(profileId: string): boolean {
    return this.#profiles.remove(profileId);
  }

  public listProfiles(projectId?: string): readonly ReleaseProfileV1[] {
    const profiles = this.#profiles.list();
    return projectId
      ? profiles.filter((profile) => profile.projectId === projectId)
      : profiles;
  }

  /* --------------------------------------------------------------------- */
  /* Builds                                                                */
  /* --------------------------------------------------------------------- */

  public plan(input: {
    readonly profileId: string;
    readonly request: BuildRequestV1;
    readonly workspaceId: string;
  }): BuildPlanV1 {
    const profile = this.#requireProfile(input.profileId);
    const discovery = this.discover(input.workspaceId);
    return planBuild({
      createdAt: new Date(this.#now()).toISOString(),
      hostPlatform: this.#hostPlatform,
      profile,
      request: input.request,
      toolchain: discovery.toolchain,
      ...(input.request.version ? { version: input.request.version } : {}),
    });
  }

  /**
   * Computes an immutable pre-approval snapshot of every consequential build
   * parameter (plan, profile revision, source commit, config digest,
   * application identifier, commands and maximum authorised expenditure).
   */
  public async inspectBuildTarget(
    input: BuildStartInputV1,
  ): Promise<BuildApprovalPreviewV1> {
    const prepared = await this.#prepareBuild(input);
    return {
      ...(prepared.applicationId
        ? { applicationId: prepared.applicationId }
        : {}),
      buildNumber: prepared.buildNumber,
      commands: prepared.plan.steps.map((step) => step.command),
      commitSha: prepared.commitSha,
      configDigest: prepared.configDigest,
      environment: prepared.plan.environment,
      maxAuthorisedCostUsdCents:
        prepared.plan.environment === "local"
          ? 0
          : Math.max(
              prepared.plan.estimatedCostUsdCents,
              prepared.profile.expenditureLimits.perBuildUsdCents,
            ),
      plan: prepared.plan,
      profile: prepared.profile,
      version: prepared.version,
    };
  }

  async #prepareBuild(input: BuildStartInputV1): Promise<PreparedBuildV1> {
    const profile = this.#requireProfile(input.profileId);
    const workspace = this.#workspace(input.workspaceId);
    if (workspace.projectId !== profile.projectId) {
      throw new TypeError(
        "The selected workspace does not belong to the release profile's project.",
      );
    }
    const root = this.#hostRoot(workspace);
    const discovery = this.discover(input.workspaceId);
    const plan = planBuild({
      createdAt: new Date(this.#now()).toISOString(),
      hostPlatform: this.#hostPlatform,
      profile,
      request: input.request,
      toolchain: discovery.toolchain,
      ...(input.request.version ? { version: input.request.version } : {}),
    });
    if (plan.blockers.length > 0) {
      throw new TypeError(
        plan.blockers.map((blocker) => blocker.detail).join(" "),
      );
    }
    if (input.expectedPlanId && plan.planId !== input.expectedPlanId) {
      throw new TypeError(
        "The build plan changed after approval. Review the new plan before starting.",
      );
    }
    if (
      input.expectedProfileRevision !== undefined &&
      profile.revision !== input.expectedProfileRevision
    ) {
      throw new TypeError(
        "The release profile changed after approval. Review it before starting the build.",
      );
    }
    const commitSha = await this.#resolveCommit(workspace);
    if (input.expectedCommitSha && commitSha !== input.expectedCommitSha) {
      throw new TypeError(
        "The source commit changed after approval. Review and approve the build again.",
      );
    }
    const configDigest = computeBuildConfigDigest(
      root,
      discovery.toolchain.lockfile,
    );
    if (
      input.expectedConfigDigest &&
      configDigest !== input.expectedConfigDigest
    ) {
      throw new TypeError(
        "Project build configuration changed after approval. Review and approve the build again.",
      );
    }
    const applicationId = platformApplicationId(profile, plan.platform);
    if (
      input.expectedApplicationId &&
      applicationId !== input.expectedApplicationId
    ) {
      throw new TypeError(
        "The target application identifier changed after approval. Review and approve the build again.",
      );
    }
    if (
      input.expectedEnvironment &&
      plan.environment !== input.expectedEnvironment
    ) {
      throw new TypeError(
        "The build environment changed after approval. Review and approve the build again.",
      );
    }
    if (input.expectedCommands) {
      const actualCommands = plan.steps.map((step) => step.command);
      if (
        actualCommands.length !== input.expectedCommands.length ||
        actualCommands.some(
          (command, index) => command !== input.expectedCommands![index],
        )
      ) {
        throw new TypeError(
          "The build commands changed after approval. Review and approve the build again.",
        );
      }
    }
    const maxAuthorisedCost =
      plan.environment === "local"
        ? 0
        : Math.max(
            plan.estimatedCostUsdCents,
            profile.expenditureLimits.perBuildUsdCents,
          );
    if (
      input.expectedMaxCostUsdCents !== undefined &&
      maxAuthorisedCost > input.expectedMaxCostUsdCents
    ) {
      throw new TypeError(
        "The maximum authorised build expenditure increased after approval. Review and approve the build again.",
      );
    }
    const providerProjectId = resolveEasProjectId(root);
    const version =
      input.version ??
      input.request.version ??
      resolveProjectVersion(root) ??
      "0.0.0";
    const buildNumber =
      input.buildNumber ?? (await this.#resolveBuildNumber(workspace)) ?? "1";
    const buildId = `build_${randomUUID().replace(/-/gu, "").slice(0, 28)}`;
    return {
      ...(applicationId ? { applicationId } : {}),
      buildId,
      buildNumber,
      commitSha,
      configDigest,
      discovery,
      plan,
      profile,
      ...(providerProjectId ? { providerProjectId } : {}),
      root,
      version,
      workspace,
    };
  }

  public async startBuild(
    input: BuildStartInputV1,
    options: BuildStartOptionsV1 = {},
  ): Promise<BuildStartResultV1> {
    const prepared = await this.#prepareBuild(input);
    const {
      applicationId,
      buildId,
      buildNumber,
      commitSha,
      discovery,
      plan,
      profile,
      root,
      version,
      workspace,
    } = prepared;
    const controller = new AbortController();
    this.#activeBuilds.set(buildId, controller);
    if (options.operationId) {
      this.#operationControllers.set(options.operationId, controller);
    }
    const emit = (event: BuildProgressEventV1) => {
      try {
        options.onProgress?.(event);
      } catch {
        // A progress listener must never break a build.
      }
    };
    try {
      const sandboxed =
        workspace.mode === "sandbox" ||
        workspace.source.kind === "clone" ||
        workspace.execution === "sandbox";
      const beforeArtifacts = sandboxed
        ? await this.#collectSandboxArtifacts(
            workspace,
            plan.artifactPatterns,
            controller.signal,
          )
        : collectArtifactsFromDisk(
            root,
            plan.artifactPatterns,
            controller.signal,
          );
      let sandboxArtifacts: readonly CollectedArtifactFileV1[] = [];
      const lockfile = sandboxed ? undefined : discovery.toolchain.lockfile;
      const lockfilePath = lockfile
        ? resolveContainedHostPath(root, lockfile)
        : undefined;
      const lockfileHash = lockfilePath
        ? await sha256HostFile(lockfilePath)
        : undefined;
      emit({
        buildId,
        kind: plan.kind,
        planId: plan.planId,
        platform: plan.platform,
        steps: plan.steps.map((step) => step.label),
        type: "build.started",
      });
      if (plan.environment !== "local") {
        const operationId =
          options.operationId ??
          this.#createOperation(prepared, input).operationId;
        this.#operationControllers.set(operationId, controller);
        if (plan.environment === "remote_eas") {
          return await this.#runRemoteEasBuild(
            prepared,
            input,
            { ...options, operationId },
            emit,
            controller.signal,
          );
        }
        throw new TypeError(
          `Build environment ${plan.environment} is not supported for direct execution. Configure a local or EAS build profile instead.`,
        );
      }
      const result = await executeBuildPlan(
        plan,
        {
          buildId,
          buildNumber,
          commitSha,
          projectName: profile.projectName,
          signal: controller.signal,
          version,
        },
        {
          collectArtifacts: {
            collect: async ({ patterns }) => {
              if (sandboxed) {
                sandboxArtifacts = await this.#collectSandboxArtifacts(
                  workspace,
                  patterns,
                  controller.signal,
                );
                return sandboxArtifacts;
              }
              return collectArtifactsFromDisk(
                root,
                patterns,
                controller.signal,
              );
            },
          },
          now: () => new Date(this.#now()),
          runCommand: {
            run: async (command, runOptions) => {
              const ran = await this.#workspaces.run(
                workspace.id,
                command,
                Math.max(10_000, runOptions.timeoutMs),
                {
                  network: plan.requiresNetwork,
                  ...(runOptions.signal ? { signal: runOptions.signal } : {}),
                },
              );
              return {
                cancelled: Boolean(runOptions.signal?.aborted),
                exitCode: ran.exitCode,
                stderr: ran.output,
                stdout: "",
                timedOut: ran.timedOut,
              };
            },
          },
        },
        {
          onStep: (progress) =>
            emit({ ...progress, buildId, type: "build.step" }),
        },
      );

      if (result.status === "succeeded") {
        const postBuildHead = await this.#resolveHeadOnly(workspace);
        if (postBuildHead && postBuildHead !== commitSha) {
          throw new TypeError(
            "The Git HEAD commit changed during the build. Artifact provenance cannot be trusted.",
          );
        }
      }

      if (sandboxed && result.status === "succeeded") {
        if (sandboxArtifacts.length === 0) {
          throw new TypeError(
            "The sandboxed build produced no artifact matching the recorded locations.",
          );
        }
        await this.#workspaces.exportArtifacts(
          workspace.id,
          sandboxArtifacts.map((artifact) => artifact.path),
          { signal: controller.signal },
        );
      }

      if (lockfilePath && lockfileHash) {
        const afterHash = await sha256HostFile(lockfilePath);
        if (afterHash !== lockfileHash) {
          throw new TypeError(
            `${lockfile} changed during the build. Dependency state was not reproducible; the build is not releasable.`,
          );
        }
      }

      const stored: StoredBuildArtifactV1[] = [];
      for (const artifact of result.artifacts) {
        const sandboxPath = sandboxed
          ? sandboxArtifacts.find(
              (candidate) =>
                candidate.sha256 === artifact.sha256 &&
                candidate.fileName === artifact.fileName,
            )?.path
          : undefined;
        const file = sandboxPath
          ? resolveContainedHostPath(root, sandboxPath)
          : findArtifactFile(root, artifact.fileName, artifact.sha256);
        if (!file) continue;
        const stale = beforeArtifacts.some(
          (existing) =>
            existing.fileName === artifact.fileName &&
            existing.sha256 === artifact.sha256,
        );
        if (stale) continue;
        const expectedAppId =
          applicationId ??
          (artifact.platform === "android"
            ? discovery.toolchain.storeIdentifiers.androidApplicationId
            : artifact.platform === "ios"
              ? discovery.toolchain.storeIdentifiers.iosBundleIdentifier
              : undefined);
        const inspection = await inspectArtifactWithHostTools({
          ...(expectedAppId ? { expectedApplicationId: expectedAppId } : {}),
          ...(artifact.platform === "android"
            ? {
                expectedVersionCode: buildNumber,
                expectedVersionName: version,
              }
            : {}),
          fileName: artifact.fileName,
          path: file,
          platform: artifact.platform,
          run: async (command) => {
            const ran = await this.#workspaces.run(
              workspace.id,
              command,
              120_000,
              {},
            );
            return { exitCode: ran.exitCode, output: ran.output };
          },
        });
        if (inspection.available && !inspection.metadataVerified) {
          throw new TypeError(
            `Artifact inspection failed: ${inspection.detail}`,
          );
        }
        const metadata: BuildArtifactMetadataV1 | undefined =
          inspection.metadata;
        const stages = {
          artifactCollected: true,
          buildCompleted: true,
          integrityVerified: true,
          metadataVerified: inspection.metadataVerified,
          releaseEligible:
            inspection.metadataVerified && inspection.signingVerified,
          signingVerified: inspection.signingVerified,
        };
        const inspected: BuildArtifactV1 = {
          ...artifact,
          profileId: profile.profileId,
          signingStatus: inspection.signingVerified
            ? "signed"
            : artifact.signingStatus,
          ...(metadata ? { metadata } : {}),
          verification: {
            checks: [
              ...artifact.verification.checks,
              {
                code: "metadata_inspection",
                detail: inspection.detail,
                status: inspection.metadataVerified
                  ? ("passed" as const)
                  : inspection.available
                    ? ("failed" as const)
                    : ("warning" as const),
              },
              {
                code: "signing_inspection",
                status: inspection.signingVerified
                  ? ("passed" as const)
                  : ("warning" as const),
              },
            ],
            stages,
            status:
              inspection.metadataVerified && inspection.signingVerified
                ? artifact.verification.status
                : "warning",
          },
        };
        const ingested = await this.#artifacts.ingest({
          artifact: inspected,
          sourcePath: file,
        });
        stored.push(ingested);
        emit({
          artifactId: ingested.artifact.artifactId,
          buildId,
          fileName: ingested.artifact.fileName,
          sha256: ingested.artifact.sha256,
          sizeBytes: ingested.artifact.sizeBytes,
          type: "build.artifact",
        });
      }

      const effectiveStatus =
        result.status === "succeeded" && stored.length === 0
          ? ("failed" as const)
          : result.status;
      let run: ReleaseRunV1 | undefined;
      if (
        effectiveStatus === "succeeded" &&
        input.destinationId &&
        stored.length > 0
      ) {
        run = this.#createRun({
          artifact: preferStoreArtifact(stored, input.request.platform)
            .artifact,
          buildId,
          buildNumber,
          commitSha,
          destinationId: input.destinationId,
          platform: input.request.platform,
          profile,
          workspaceId: input.workspaceId,
          ...(input.track ? { track: input.track } : {}),
          version,
        });
        this.#coordinator.recordBuild(run.runId, {
          buildId,
          detail: `Built ${stored.length} artifact(s) at commit ${commitSha.slice(0, 12)}.`,
        });
        this.#coordinator.recordVerification(run.runId, {
          detail:
            "Local verification passed: the build command succeeded and every artifact has a recorded SHA-256 checksum.",
          passed: true,
        });
        run = this.#runs.get(run.runId);
      }

      const detail =
        effectiveStatus === "succeeded"
          ? `Build finished: ${stored.length} artifact(s), checksums recorded.`
          : stored.length === 0 && result.status === "succeeded"
            ? "The build command finished but produced no new artifact. Teyrin will not reuse a stale output."
            : (result.failureDetail ?? "The build failed.");
      emit({
        buildId,
        detail,
        status: effectiveStatus,
        type: "build.finished",
      });
      return {
        artifacts: stored,
        buildId,
        buildNumber,
        commitSha,
        detail,
        plan,
        provenance: {
          cleanSource: true,
          commitSha,
          ...(lockfile ? { lockfile } : {}),
          ...(lockfileHash ? { lockfileHash } : {}),
        },
        ...(run ? { run } : {}),
        status: effectiveStatus,
        version,
      };
    } catch (error) {
      emit({
        buildId,
        detail: error instanceof Error ? error.message : "The build failed.",
        status: "failed",
        type: "build.finished",
      });
      throw error;
    } finally {
      this.#activeBuilds.delete(buildId);
      if (options.operationId) {
        this.#operationControllers.delete(options.operationId);
      }
    }
  }

  public cancelBuild(buildId: string): boolean {
    const controller = this.#activeBuilds.get(buildId);
    if (!controller) return false;
    controller.abort();
    return true;
  }

  public dispose(): void {
    this.#disposed = true;
    for (const controller of this.#activeBuilds.values()) {
      controller.abort();
    }
    for (const controller of this.#operationControllers.values()) {
      controller.abort();
    }
    this.#activeBuilds.clear();
    this.#operationControllers.clear();
  }

  public listOperations(projectId?: string): readonly BuildOperationV1[] {
    const operations = this.#operations.list();
    return projectId
      ? operations.filter((operation) => operation.projectId === projectId)
      : operations;
  }

  public getOperation(operationId: string): BuildOperationV1 | undefined {
    return this.#operations.get(operationId);
  }

  public onOperationChanged(
    listener: (operation: BuildOperationV1) => void,
  ): () => void {
    this.#operationListeners.add(listener);
    return () => this.#operationListeners.delete(listener);
  }

  #createOperation(
    prepared: PreparedBuildV1,
    input: BuildStartInputV1,
  ): BuildOperationV1 {
    const profile = prepared.profile;
    if (
      prepared.plan.environment !== "local" &&
      profile.expenditureLimits.perBuildUsdCents <= 0
    ) {
      throw new TypeError(
        "This remote build has no authorised build expenditure limit. Set a per-build limit in the release profile before starting a cloud build.",
      );
    }
    if (prepared.plan.environment !== "local") {
      this.#assertCloudBudget(prepared);
    }
    if (prepared.workspace.projectId !== profile.projectId) {
      throw new TypeError(
        "The selected workspace belongs to a different project than the release profile.",
      );
    }
    const operationId = `op_${randomUUID().replace(/-/gu, "").slice(0, 28)}`;
    const applicationId =
      prepared.applicationId ??
      platformApplicationId(profile, prepared.plan.platform);
    const reservedCostUsdCents =
      prepared.plan.environment === "local"
        ? 0
        : Math.max(
            prepared.plan.estimatedCostUsdCents,
            profile.expenditureLimits.perBuildUsdCents,
          );
    const operation = createBuildOperation({
      ...(applicationId ? { applicationId } : {}),
      authorisedCostUsdCents: profile.expenditureLimits.perBuildUsdCents,
      ...(prepared.plan.environment === "remote_eas"
        ? {
            buildProfile: easProfileNameFromSteps(
              prepared.plan.steps.map((step) => step.command),
              prepared.plan.kind,
            ),
          }
        : {}),
      configDigest: prepared.configDigest,
      ...(input.destinationId ? { destinationId: input.destinationId } : {}),
      buildNumber: prepared.buildNumber,
      commitSha: prepared.commitSha,
      createdAt: new Date(this.#now()).toISOString(),
      environment: prepared.plan.environment,
      estimatedCostUsdCents: prepared.plan.estimatedCostUsdCents,
      kind: prepared.plan.kind,
      operationId,
      planFingerprint: prepared.plan.planId.replace(/^plan_/u, ""),
      planId: prepared.plan.planId,
      planSteps: prepared.plan.steps.map((step) => step.command),
      platform: prepared.plan.platform,
      profileId: profile.profileId,
      profileRevision: profile.revision,
      projectId: profile.projectId,
      ...(prepared.providerProjectId
        ? { providerProjectId: prepared.providerProjectId }
        : {}),
      reservedCostUsdCents,
      stepCount: prepared.plan.steps.length,
      ...(input.track ? { track: input.track } : {}),
      version: prepared.version,
      workspaceId: input.workspaceId,
    });
    this.#operations.create(operation);
    this.#emitOperation(operation);
    return operation;
  }

  /**
   * Reconciles provider-reported or final billed expenditure for a build
   * operation without silently undercounting unconfirmed charges.
   */
  public reconcileOperationCost(
    operationId: string,
    input: {
      readonly confirmedNoCharge?: boolean;
      readonly providerReportedCostUsdCents?: number;
      readonly reconciledActualCostUsdCents?: number;
    },
  ): BuildOperationV1 {
    const current = this.#operations.get(operationId);
    if (!current) {
      throw new TypeError("That build operation does not exist.");
    }
    const nowIso = new Date(this.#now()).toISOString();
    let next = current;
    if (input.confirmedNoCharge === true) {
      if (current.remoteBuildId) {
        throw new TypeError(
          "Cannot mark an operation with a remote build id as confirmed_no_charge without a reconciled zero invoice.",
        );
      }
      next = updateBuildOperation(current, {
        actualCostUsdCents: 0,
        costAccountingState: "released_confirmed_no_charge",
        reconciledActualCostUsdCents: 0,
        reservedCostUsdCents: 0,
        updatedAt: nowIso,
      });
    } else if (input.reconciledActualCostUsdCents !== undefined) {
      if (
        !Number.isSafeInteger(input.reconciledActualCostUsdCents) ||
        input.reconciledActualCostUsdCents < 0
      ) {
        throw new TypeError(
          "reconciledActualCostUsdCents must be a non-negative integer.",
        );
      }
      next = updateBuildOperation(current, {
        actualCostUsdCents: input.reconciledActualCostUsdCents,
        costAccountingState: "reconciled",
        ...(input.providerReportedCostUsdCents !== undefined
          ? { providerReportedCostUsdCents: input.providerReportedCostUsdCents }
          : {}),
        reconciledActualCostUsdCents: input.reconciledActualCostUsdCents,
        updatedAt: nowIso,
      });
    } else if (input.providerReportedCostUsdCents !== undefined) {
      if (
        !Number.isSafeInteger(input.providerReportedCostUsdCents) ||
        input.providerReportedCostUsdCents < 0
      ) {
        throw new TypeError(
          "providerReportedCostUsdCents must be a non-negative integer.",
        );
      }
      next = updateBuildOperation(current, {
        costAccountingState: "provider_reported",
        providerReportedCostUsdCents: input.providerReportedCostUsdCents,
        updatedAt: nowIso,
      });
    }
    this.#operations.save(next);
    this.#emitOperation(next);
    return next;
  }

  #assertCloudBudget(prepared: PreparedBuildV1): void {
    const monthPrefix = new Date(this.#now()).toISOString().slice(0, 7);
    const perBuild = prepared.profile.expenditureLimits.perBuildUsdCents;
    const monthly = prepared.profile.expenditureLimits.monthlyUsdCents;
    if (perBuild <= 0) {
      throw new TypeError(
        "This remote build has no authorised per-build expenditure limit. Set one in the release profile before starting a paid build.",
      );
    }
    if (monthly <= 0) {
      throw new TypeError(
        "This remote build has no monthly cloud-build limit. Set one in the release profile before starting a paid build.",
      );
    }
    const estimate = prepared.plan.estimatedCostUsdCents;
    if (estimate > perBuild) {
      throw new TypeError(
        "This cloud build estimate exceeds the authorised per-build limit.",
      );
    }
    const requestedReserve = Math.max(estimate, perBuild);
    let committed = 0;
    for (const operation of this.#operations.list()) {
      if (operation.environment === "local") continue;
      const inCurrentMonth = (
        operation.finishedAt ??
        operation.updatedAt ??
        operation.createdAt
      ).startsWith(monthPrefix);
      const stillOpenOrPending =
        !isTerminalBuildOperation(operation) ||
        operation.costAccountingState === "pending_reconciliation";
      if (!stillOpenOrPending && !inCurrentMonth) continue;
      committed += conservativeOperationCostUsdCents(operation);
    }
    if (committed + requestedReserve > monthly) {
      throw new TypeError(
        "This cloud build would exceed the monthly build budget with active reservations and conservative spend. Raise the monthly limit or reconcile finished builds first.",
      );
    }
  }

  /**
   * Starts a build durably: the operation is stored before any command runs,
   * progress is persisted, and a restart recovers remote builds.
   */
  public async startBuildOperation(
    input: BuildStartInputV1,
    options: BuildStartOptionsV1 = {},
  ): Promise<BuildOperationV1> {
    const prepared = await this.#prepareBuild(input);
    const operation = this.#createOperation(prepared, input);
    const operationId = operation.operationId;
    const frozenInput: BuildStartInputV1 = {
      ...input,
      expectedApplicationId:
        input.expectedApplicationId ?? prepared.applicationId,
      expectedCommands:
        input.expectedCommands ??
        prepared.plan.steps.map((step) => step.command),
      expectedCommitSha: input.expectedCommitSha ?? prepared.commitSha,
      expectedConfigDigest: input.expectedConfigDigest ?? prepared.configDigest,
      expectedEnvironment:
        input.expectedEnvironment ?? prepared.plan.environment,
      expectedMaxCostUsdCents:
        input.expectedMaxCostUsdCents ??
        (prepared.plan.environment === "local"
          ? 0
          : Math.max(
              prepared.plan.estimatedCostUsdCents,
              prepared.profile.expenditureLimits.perBuildUsdCents,
            )),
      expectedPlanId: input.expectedPlanId ?? prepared.plan.planId,
      expectedProfileRevision:
        input.expectedProfileRevision ?? prepared.profile.revision,
    };
    const promise = this.startBuild(frozenInput, {
      ...options,
      operationId,
      onProgress: (event) => {
        options.onProgress?.(event);
        this.#applyOperationProgress(operationId, event);
      },
    })
      .then((result) => {
        const terminal = this.#operations.get(operationId);
        if (
          !terminal ||
          isTerminalBuildOperation(terminal) ||
          terminal.status === "awaiting_reconciliation"
        ) {
          return result;
        }
        const stage =
          result.status === "succeeded"
            ? ("completed" as const)
            : result.status === "cancelled"
              ? ("cancelled" as const)
              : ("failed" as const);
        const stepLabel =
          result.status === "succeeded"
            ? "Completed"
            : result.status === "cancelled"
              ? "Cancelled"
              : "Failed";
        const next = updateBuildOperation(terminal, {
          ...(result.run?.buildId ? { buildId: result.run.buildId } : {}),
          artifactIds: result.artifacts.map(
            (artifact) => artifact.artifact.artifactId,
          ),
          detail: result.detail,
          finishedAt: new Date(this.#now()).toISOString(),
          stage,
          status: result.status,
          updatedAt: new Date(this.#now()).toISOString(),
          stepIndex: terminal.stepCount,
          stepLabel,
          ...(result.status === "succeeded"
            ? { buildId: result.buildId }
            : result.status === "failed"
              ? { error: result.detail }
              : {}),
        });
        this.#operations.save(next);
        this.#emitOperation(next);
        return result;
      })
      .catch((error: unknown) => {
        const current = this.#operations.get(operationId);
        if (
          current &&
          !isTerminalBuildOperation(current) &&
          current.status !== "awaiting_reconciliation"
        ) {
          const message = redactReleaseErrorText(
            error instanceof Error ? error.message : "The build failed.",
          );
          const preserveRemoteReservation =
            current.environment !== "local" &&
            (Boolean(current.remoteBuildId) ||
              current.status === "cancelling" ||
              current.costAccountingState === "pending_reconciliation");
          const next = preserveRemoteReservation
            ? updateBuildOperation(current, {
                costAccountingState: "pending_reconciliation",
                detail: `${message} Keeping remote budget reservation until reconciled.`,
                error: message,
                status: "awaiting_reconciliation",
                updatedAt: new Date(this.#now()).toISOString(),
              })
            : updateBuildOperation(current, {
                detail: message,
                error: message,
                finishedAt: new Date(this.#now()).toISOString(),
                stage: "failed",
                status: "failed",
                updatedAt: new Date(this.#now()).toISOString(),
              });
          this.#operations.save(next);
          this.#emitOperation(next);
        }
        return undefined;
      });
    this.#operationPromises.set(operationId, promise);
    void promise.finally(() => this.#operationPromises.delete(operationId));
    return operation;
  }

  public async cancelBuildOperation(
    operationId: string,
  ): Promise<BuildOperationV1> {
    const operation = this.#operations.get(operationId);
    if (!operation) throw new TypeError("That build operation does not exist.");
    if (isTerminalBuildOperation(operation)) return operation;
    if (operation.remoteBuildId && operation.createdByOperation === false) {
      throw new TypeError(
        "This operation attached to a pre-existing EAS build it did not create. Cancel that build directly in EAS rather than cancelling an unrelated provider build.",
      );
    }
    this.#updateOperation(operationId, {
      detail: "Cancellation requested; waiting for confirmation.",
      status: "cancelling",
      updatedAt: new Date(this.#now()).toISOString(),
    });
    const current = this.#operations.get(operationId) ?? operation;
    this.#operationControllers.get(operationId)?.abort();
    if (current.environment !== "remote_eas") {
      this.#updateOperation(operationId, {
        detail: "Build cancelled by the owner.",
        finishedAt: new Date(this.#now()).toISOString(),
        stage: "cancelled",
        status: "cancelled",
        updatedAt: new Date(this.#now()).toISOString(),
      });
      return this.#operations.get(operationId) ?? current;
    }
    if (!current.remoteBuildId) {
      this.#updateOperation(operationId, {
        costAccountingState: "pending_reconciliation",
        detail:
          "Cancellation was requested before EAS returned a build id. Holding the budget reservation until remote state is reconciled.",
        status: "awaiting_reconciliation",
        updatedAt: new Date(this.#now()).toISOString(),
      });
      return this.#operations.get(operationId) ?? current;
    }
    await this.#cancelRemoteBuild(current.workspaceId, current.remoteBuildId);
    for (let attempt = 0; attempt < 40; attempt += 1) {
      const workspace = this.#workspace(current.workspaceId);
      const viewed = await this.#workspaces.run(
        workspace.id,
        `eas build:view ${shellEscape(current.remoteBuildId)} --json`,
        60_000,
        { network: true },
      );
      if (viewed.exitCode !== 0) break;
      const view = parseEasBuild(viewed.output);
      if (view.id && view.id !== current.remoteBuildId) break;
      const status = (view.status ?? "").toUpperCase();
      if (status === "CANCELED") {
        this.#updateOperation(operationId, {
          detail: "EAS confirmed the build was cancelled.",
          finishedAt: new Date(this.#now()).toISOString(),
          stage: "cancelled",
          status: "cancelled",
          updatedAt: new Date(this.#now()).toISOString(),
        });
        return this.#operations.get(operationId) ?? current;
      }
      if (status === "ERRORED") {
        this.#updateOperation(operationId, {
          detail: "EAS reported the build failed while cancelling.",
          error: view.error ?? "Remote build failed.",
          finishedAt: new Date(this.#now()).toISOString(),
          stage: "failed",
          status: "failed",
          updatedAt: new Date(this.#now()).toISOString(),
        });
        return this.#operations.get(operationId) ?? current;
      }
      if (status === "FINISHED") {
        this.#updateOperation(operationId, {
          costAccountingState: "pending_reconciliation",
          detail:
            "EAS finished the build before cancellation could be confirmed. It is not reported as cancelled; retrieve and verify the artifact before retrying.",
          error: "Cancellation arrived too late; the remote build finished.",
          status: "awaiting_reconciliation",
          updatedAt: new Date(this.#now()).toISOString(),
        });
        return this.#operations.get(operationId) ?? current;
      }
      await sleep(3_000);
    }
    this.#updateOperation(operationId, {
      costAccountingState: "pending_reconciliation",
      detail:
        "EAS did not confirm cancellation in time. Holding the budget reservation until remote state is reconciled.",
      status: "awaiting_reconciliation",
      updatedAt: new Date(this.#now()).toISOString(),
    });
    return this.#operations.get(operationId) ?? current;
  }

  #emitOperation(operation: BuildOperationV1): void {
    for (const listener of this.#operationListeners) {
      try {
        listener(operation);
      } catch {
        // A UI listener must never break a build.
      }
    }
  }

  #applyOperationProgress(
    operationId: string,
    event: BuildProgressEventV1,
  ): void {
    const operation = this.#operations.get(operationId);
    if (
      !operation ||
      isTerminalBuildOperation(operation) ||
      operation.status === "awaiting_reconciliation"
    ) {
      return;
    }
    let next = operation;
    if (event.type === "build.started") {
      next = updateBuildOperation(operation, {
        detail: "Build started.",
        stage: "building",
        status: "running",
        stepCount: event.steps.length,
        stepIndex: 0,
        stepLabel: "Starting",
        updatedAt: new Date(this.#now()).toISOString(),
      });
    } else if (event.type === "build.step") {
      next = updateBuildOperation(operation, {
        detail: `${event.label}: ${event.status}`,
        stage: "building",
        status: "running",
        stepIndex: event.index + 1,
        stepLabel: event.label,
        updatedAt: new Date(this.#now()).toISOString(),
      });
    } else if (event.type === "build.artifact") {
      next = updateBuildOperation(operation, {
        artifactIds: operation.artifactIds.includes(event.artifactId)
          ? operation.artifactIds
          : [...operation.artifactIds, event.artifactId],
        detail: `Stored ${event.fileName}.`,
        updatedAt: new Date(this.#now()).toISOString(),
      });
    } else if (event.type === "build.finished") {
      if (
        operation.environment !== "local" &&
        event.status === "failed" &&
        (operation.remoteBuildId ||
          operation.costAccountingState === "pending_reconciliation")
      ) {
        return;
      }
      next = updateBuildOperation(operation, {
        detail: event.detail,
        finishedAt: new Date(this.#now()).toISOString(),
        stage:
          event.status === "succeeded"
            ? "completed"
            : event.status === "cancelled"
              ? "cancelled"
              : "failed",
        status: event.status,
        updatedAt: new Date(this.#now()).toISOString(),
        ...(event.status === "failed" ? { error: event.detail } : {}),
      });
    }
    this.#operations.save(next);
    this.#emitOperation(next);
  }

  async #resumeRemoteOperation(operation: BuildOperationV1): Promise<void> {
    try {
      await this.#pollRemoteEas(operation, undefined, undefined);
    } catch (error) {
      const current = this.#operations.get(operation.operationId);
      if (!current || isTerminalBuildOperation(current)) return;
      const message = redactReleaseErrorText(
        error instanceof Error ? error.message : "Remote reconnection failed.",
      );
      const next = updateBuildOperation(current, {
        costAccountingState: "pending_reconciliation",
        detail:
          "The remote build could not be reconnected. Teyrin kept its remote build id and budget reservation until reconciled.",
        error: message,
        status: "awaiting_reconciliation",
        updatedAt: new Date(this.#now()).toISOString(),
      });
      this.#operations.save(next);
      this.#emitOperation(next);
    }
  }

  public listBuilds(): readonly StoredBuildArtifactV1[] {
    return this.#artifacts.list();
  }

  public downloadArtifact(artifactId: string) {
    return this.#artifacts.download(artifactId);
  }

  public openArtifactStream(
    artifactId: string,
    range?: { readonly end: number; readonly start: number },
  ) {
    return this.#artifacts.openStream(artifactId, range);
  }

  public removeArtifact(artifactId: string): boolean {
    return this.#artifacts.remove(artifactId);
  }

  /* --------------------------------------------------------------------- */
  /* Releases                                                              */
  /* --------------------------------------------------------------------- */

  public createRelease(input: {
    readonly artifactId: string;
    readonly destinationId: string;
    readonly profileId: string;
    readonly track?: string;
    readonly version?: string;
  }): ReleaseRunV1 {
    const stored = this.#artifacts.get(input.artifactId);
    if (!stored) throw new TypeError("That build artifact does not exist.");
    const profile = this.#requireProfile(input.profileId);
    const artifact = stored.artifact;
    if (!artifact.buildId) throw new TypeError("The artifact has no build id.");
    if (artifact.projectId !== profile.projectId) {
      throw new TypeError(
        "The selected artifact belongs to a different project than the release profile.",
      );
    }
    const destination = profile.destinations.find(
      (candidate) => candidate.id === input.destinationId,
    );
    if (!destination) {
      throw new TypeError(
        `This release profile has no destination called ${input.destinationId}.`,
      );
    }
    if (artifact.platform !== destination.platform) {
      throw new TypeError(
        `Artifact platform (${artifact.platform}) does not match destination platform (${destination.platform}).`,
      );
    }
    if (
      (destination.kind === "google_play" ||
        destination.kind === "testflight" ||
        destination.kind === "app_store_connect") &&
      artifact.verification.status === "failed"
    ) {
      throw new TypeError(
        "This artifact failed verification and is not eligible for a store release.",
      );
    }
    const run = this.#createRun({
      artifact,
      buildId: artifact.buildId,
      buildNumber: artifact.buildNumber,
      commitSha: artifact.commitSha,
      destinationId: input.destinationId,
      platform: artifact.platform,
      profile,
      workspaceId:
        this.#workspaceForProject(profile.projectId)?.id ?? "project_workspace",
      ...(input.track ? { track: input.track } : {}),
      version: input.version ?? artifact.version,
    });
    this.#coordinator.recordBuild(run.runId, {
      buildId: artifact.buildId,
      detail: `Attached ${stored.downloadName} (${artifact.sizeBytes} bytes, SHA-256 ${artifact.sha256?.slice(0, 12)}…).`,
    });
    this.#coordinator.recordVerification(run.runId, {
      detail:
        "Artifact checksum matches the stored bytes; verification checks passed.",
      passed: artifact.verification.status !== "failed",
    });
    return this.#runs.get(run.runId) ?? run;
  }

  public async prepareApproval(
    runId: string,
    purpose: "halt_rollout" | "publish" | "upload" = "upload",
    options: {
      readonly readOnly?: boolean;
      readonly releaseNotes?: string;
      readonly rolloutPercentage?: number;
    } = {},
  ): Promise<ReleaseApprovalViewV1> {
    const artifact = this.#artifactForRun(runId);
    const original = this.#runs.get(runId);
    if (!original) throw new TypeError("That release run does not exist.");
    if (purpose === "publish" && original.stage !== "ready_for_submission") {
      throw new TypeError(
        `Only a release ready for submission can be published; this run is ${original.stage}.`,
      );
    }
    if (
      purpose === "halt_rollout" &&
      ![
        "uploaded",
        "ready_for_submission",
        "submitted",
        "in_review",
        "approved",
        "publishing",
        "published",
      ].includes(original.stage)
    ) {
      throw new TypeError(
        `Only an uploaded or rolling-out release can be halted; this run is ${original.stage}.`,
      );
    }
    const profile = this.#requireProfile(original.profileId);
    const destination = this.#destination(original);
    if (purpose === "halt_rollout" && destination.kind !== "google_play") {
      throw new TypeError(
        "Rollout halting is only supported for Google Play releases.",
      );
    }
    let waiting: ReleaseRunV1;
    let manifest: ReleaseManifestV1;
    let notes = options.releaseNotes ?? "";
    if (purpose === "upload") {
      waiting = options.readOnly
        ? original
        : this.#coordinator.requestApproval(runId);
      const existingManifest = waiting.manifest;
      const existingDigest = existingManifest
        ? releaseManifestDigest(existingManifest, "upload")
        : undefined;
      const canReuseExisting =
        Boolean(existingManifest) &&
        existingManifest!.approvalScope === "upload" &&
        existingManifest!.attempt === waiting.attempt &&
        existingDigest !== undefined &&
        !(waiting.usedApprovalDigests ?? []).includes(existingDigest);
      if (canReuseExisting && existingManifest) {
        if (existingManifest.profileRevision !== profile.revision) {
          throw new TypeError(
            "The release profile changed after this release was prepared. Review and approve it again.",
          );
        }
        manifest = existingManifest;
      } else {
        manifest = this.#buildManifest({
          artifact,
          destination,
          profile,
          purpose: "upload",
          releaseNotes: "",
          rolloutPercentage: uploadRolloutPercentage(
            destination.kind,
            waiting.track,
          ),
          run: waiting,
          workspaceId:
            this.#workspaceForProject(waiting.projectId)?.id ??
            "project_workspace",
        });
        if (!options.readOnly) {
          waiting = this.#runs.save({ ...waiting, manifest });
        }
      }
    } else if (purpose === "halt_rollout") {
      manifest = this.#buildManifest({
        artifact,
        destination,
        profile,
        purpose: "halt_rollout",
        releaseNotes: "",
        rolloutPercentage: 0,
        run: original,
        ...(original.storeSubmissionId
          ? { storeBuildId: original.storeSubmissionId }
          : {}),
        workspaceId:
          this.#workspaceForProject(original.projectId)?.id ??
          "project_workspace",
      });
      waiting = options.readOnly
        ? original
        : this.#runs.save({ ...original, manifest });
    } else {
      notes =
        options.releaseNotes ?? (await this.#releaseNotes(original.projectId));
      const rollout = clampRollout(options.rolloutPercentage ?? 100);
      let storeBuildId = original.storeSubmissionId;
      let storeVersionId = original.manifest?.storeVersionId;
      if (
        destination.kind === "app_store_connect" &&
        this.#credentials.status().appStoreConnect.configured
      ) {
        try {
          const appId = appleAppId(destination);
          const resolved = await this.#credentials.withAppStoreConnect(
            async (credential) => {
              const token = createAppStoreConnectJwt({
                issuerId: credential.issuerId,
                keyId: credential.keyId,
                now: () => new Date(this.#now()),
                privateKeyPem: credential.privateKeyPem,
              });
              const client = new AppStoreConnectClient({
                fetchImplementation: this.#fetch,
                token: async () => token,
              });
              const [build, version] = await Promise.all([
                client.findBuildByNumber(appId, original.buildNumber),
                client.findVersionByMarketingVersion(appId, original.version),
              ]);
              return { buildId: build?.id, versionId: version?.id };
            },
            { projectId: original.projectId },
          );
          if (resolved.buildId) storeBuildId = resolved.buildId;
          if (resolved.versionId) storeVersionId = resolved.versionId;
        } catch {
          // Publish will still enforce exact store build and version lookup.
        }
      }
      manifest = this.#buildManifest({
        artifact,
        destination,
        profile,
        purpose: "publish",
        releaseNotes: notes,
        rolloutPercentage: rollout,
        run: original,
        ...(storeBuildId ? { storeBuildId } : {}),
        ...(storeVersionId ? { storeVersionId } : {}),
        workspaceId:
          this.#workspaceForProject(original.projectId)?.id ??
          "project_workspace",
      });
      waiting = options.readOnly
        ? original
        : this.#runs.save({ ...original, manifest });
    }
    const approvalDigest = releaseManifestDigest(manifest, purpose);
    return {
      approvalDigest,
      artifact,
      fields: [
        {
          label: "Project",
          value: profile.projectName,
        },
        {
          label: "Application id",
          value: `${manifest.applicationId} → ${manifest.storeApplicationId}`,
        },
        {
          label: "Store account",
          value: `${manifest.storeAccount} · ${manifest.credentialReference}`,
        },
        {
          label: "Target",
          value: `${destination.displayName} · ${manifest.track}`,
        },
        {
          label: "Version",
          value: `${waiting.version} (build ${waiting.buildNumber})`,
        },
        { label: "Commit", value: waiting.commitSha },
        {
          label: "Artifact",
          value: `${artifact.fileName} (${manifest.artifactSizeBytes} bytes)`,
        },
        { label: "SHA-256", value: manifest.artifactSha256 },
        { label: "Signing", value: artifact.signingStatus },
        {
          label: "Publication",
          value: `${manifest.publicationBehaviour} · ${manifest.rolloutPercentage}% rollout`,
        },
        { label: "Profile revision", value: String(manifest.profileRevision) },
        {
          label: "Release notes",
          value: notes || "No release notes were proposed.",
        },
      ],
      manifest,
      run: waiting,
    };
  }

  public async approveAndUpload(input: {
    readonly approvalId: string;
    readonly digest: string;
    readonly runId: string;
  }): Promise<ReleaseRunV1> {
    if (this.#activeReleaseOps.has(input.runId)) {
      throw new TypeError(
        "Another release operation is already running for this release.",
      );
    }
    this.#activeReleaseOps.add(input.runId);
    try {
      const run = this.#runs.get(input.runId);
      if (!run) throw new TypeError("That release run does not exist.");
      const artifact = this.#artifactForRun(input.runId);
      const manifest = this.#assertManifestCurrent(run, artifact);
      if (manifest.approvalScope !== "upload") {
        throw new TypeError(
          "This release is prepared for submission, not upload. Prepare the upload approval again.",
        );
      }
      if (run.storeSubmissionId) {
        throw new TypeError(
          `This release already has store build/version identifier ${run.storeSubmissionId}. Reconcile store status instead of uploading a duplicate.`,
        );
      }
      await this.#verifyArtifactBytes(artifact);
      const expected = releaseManifestDigest(manifest, "upload");
      const uploading = this.#coordinator.approve({
        approvalId: input.approvalId,
        at: new Date(this.#now()).toISOString(),
        digest: input.digest,
        expectedDigest: expected,
        manifest,
        runId: input.runId,
      });
      const destination = this.#destination(uploading);
      try {
        if (destination.kind === "google_play") {
          return await this.#uploadToGooglePlay(uploading, artifact, manifest);
        }
        if (
          destination.kind === "testflight" ||
          destination.kind === "app_store_connect"
        ) {
          return await this.#uploadToApple(
            uploading,
            artifact,
            destination,
            manifest,
          );
        }
        throw new TypeError(
          `${destination.displayName} uploads are not implemented by Teyrin yet. The artifact and its checksum remain available for manual upload.`,
        );
      } catch (error) {
        const message = redactReleaseErrorText(
          error instanceof Error ? error.message : "The upload failed.",
        );
        this.#coordinator.recordFailure(input.runId, message);
        throw error instanceof Error
          ? new Error(message, { cause: error })
          : new Error(message);
      }
    } finally {
      this.#activeReleaseOps.delete(input.runId);
    }
  }

  /**
   * Submits a prepared release for store review or starts the production
   * rollout. This is a second, separate owner approval from the upload.
   */
  public async publishRelease(input: {
    readonly approvalId: string;
    readonly digest: string;
    readonly runId: string;
    readonly userFraction?: number;
  }): Promise<ReleaseRunV1> {
    if (this.#activeReleaseOps.has(input.runId)) {
      throw new TypeError(
        "Another release operation is already running for this release.",
      );
    }
    this.#activeReleaseOps.add(input.runId);
    try {
      const run = this.#runs.get(input.runId);
      if (!run) throw new TypeError("That release run does not exist.");
      const artifact = this.#artifactForRun(input.runId);
      const manifest = this.#assertManifestCurrent(run, artifact);
      if (manifest.approvalScope !== "publish") {
        throw new TypeError(
          "This release is prepared for upload, not submission. Prepare the submission approval first.",
        );
      }
      if (run.stage !== "ready_for_submission") {
        throw new TypeError(
          `Only a prepared release can be submitted; this run is ${run.stage}.`,
        );
      }
      if (
        input.userFraction !== undefined &&
        Math.round(input.userFraction * 100) !== manifest.rolloutPercentage
      ) {
        throw new TypeError(
          "The rollout percentage changed after approval. Prepare and approve the submission again.",
        );
      }
      await this.#verifyArtifactBytes(artifact);
      const expected = releaseManifestDigest(manifest, "publish");
      if (input.digest !== expected) {
        throw new TypeError(
          "The publish approval does not match the release currently prepared. Review it again.",
        );
      }
      if (
        manifest.destinationKind === "google_play" ||
        manifest.destinationKind === "app_store_connect"
      ) {
        const missing = missingRegulatoryRequirements(
          this.#regulatory.get(run.projectId),
        );
        if (missing.length > 0) {
          throw new TypeError(
            `Store submission is paused until the owner answers: ${missing.join(", ")}. Teyrin will not fabricate regulatory declarations.`,
          );
        }
      }
      this.#coordinator.consumeApproval({
        approvalId: input.approvalId,
        at: new Date(this.#now()).toISOString(),
        digest: input.digest,
        manifest,
        purpose: "publish",
        runId: input.runId,
      });
      if (manifest.destinationKind === "google_play") {
        const versionCode = Number(
          manifest.storeBuildId ?? run.storeSubmissionId ?? "",
        );
        if (!Number.isSafeInteger(versionCode) || versionCode < 1) {
          throw new TypeError(
            "The approved Google Play version code is missing. Upload again before submitting.",
          );
        }
        const status =
          manifest.publicationBehaviour === "publish_staged"
            ? "inProgress"
            : "completed";
        await this.#credentials.withGooglePlay(
          async (serviceAccount) => {
            const token = await createGooglePlayAccessToken({
              fetchImplementation: this.#fetch,
              now: () => new Date(this.#now()),
              serviceAccount,
            });
            const client = new GooglePlayClient({
              accessToken: async () => token.accessToken,
              fetchImplementation: this.#fetch,
              now: () => new Date(this.#now()),
            });
            const edit = await client.createEdit(manifest.storeApplicationId);
            try {
              await client.assignTrack({
                edit,
                releaseName: run.version,
                ...(manifest.releaseNotes
                  ? {
                      releaseNotes: [
                        { language: "en-US", text: manifest.releaseNotes },
                      ],
                    }
                  : {}),
                status,
                track: manifest.track,
                ...(status === "inProgress"
                  ? { userFraction: manifest.rolloutPercentage / 100 }
                  : {}),
                versionCode,
              });
              await client.commitEdit(edit);
            } catch (error) {
              await client.deleteEdit(edit).catch(() => undefined);
              throw error;
            }
          },
          { projectId: manifest.projectId },
        );
        return this.#coordinator.recordStoreStatus(run.runId, {
          detail:
            status === "inProgress"
              ? `Google Play accepted the approved staged rollout for version code ${versionCode} at ${manifest.rolloutPercentage}% on ${manifest.track}. It is not confirmed live yet.`
              : `Google Play accepted version code ${versionCode} for rollout on ${manifest.track}. Poll the store to confirm it is live.`,
          stage: "submitted",
          storeStatus: status,
        });
      }
      if (manifest.destinationKind === "app_store_connect") {
        const appId = appleAppIdFromManifest(manifest.storeApplicationId);
        const submission = await this.#credentials.withAppStoreConnect(
          async (credential) => {
            const token = createAppStoreConnectJwt({
              issuerId: credential.issuerId,
              keyId: credential.keyId,
              now: () => new Date(this.#now()),
              privateKeyPem: credential.privateKeyPem,
            });
            const client = new AppStoreConnectClient({
              fetchImplementation: this.#fetch,
              token: async () => token,
            });
            const exactBuild = await client.findBuildByNumber(
              appId,
              manifest.buildNumber,
            );
            if (!exactBuild) {
              throw new TypeError(
                `App Store Connect has no build ${manifest.buildNumber} for app ${appId}. Teyrin will not submit an unverified or different build.`,
              );
            }
            if (
              manifest.storeBuildId &&
              manifest.storeBuildId !== exactBuild.id
            ) {
              throw new TypeError(
                "The App Store build id changed after approval. Prepare and approve the submission again.",
              );
            }
            if (exactBuild.processingState !== "VALID") {
              throw new TypeError(
                `App Store Connect build ${exactBuild.version} is ${exactBuild.processingState}, not VALID. Wait for Apple processing to finish before submitting.`,
              );
            }
            const version = await client.findVersionByMarketingVersion(
              appId,
              manifest.version,
            );
            if (!version) {
              throw new TypeError(
                `App Store Connect has no version ${manifest.version}. Teyrin will not submit a different version.`,
              );
            }
            if (
              manifest.storeVersionId &&
              manifest.storeVersionId !== version.id
            ) {
              throw new TypeError(
                "The App Store version changed after approval. Prepare and approve the submission again.",
              );
            }
            if (version.attachedBuildId !== exactBuild.id) {
              await client.attachBuildToVersion(version.id, exactBuild.id);
            }
            return client.submitVersionForReview(
              appId,
              version.id,
              manifest.version,
              exactBuild.id,
            );
          },
          { projectId: manifest.projectId },
        );
        return this.#coordinator.recordStoreStatus(run.runId, {
          detail: `App Store Connect accepted version ${submission.versionString} for review (submission ${submission.submissionId}). It is not approved and not live.`,
          stage: "submitted",
          storeStatus: "WAITING_FOR_REVIEW",
        });
      }
      throw new TypeError(
        `${manifest.destinationKind} does not support submission from Teyrin yet.`,
      );
    } finally {
      this.#activeReleaseOps.delete(input.runId);
    }
  }

  /** Halts an active Google Play rollout after a fresh approval. */
  public async haltGoogleRollout(input: {
    readonly approvalId: string;
    readonly digest: string;
    readonly runId: string;
  }): Promise<ReleaseRunV1> {
    if (this.#activeReleaseOps.has(input.runId)) {
      throw new TypeError(
        "Another release operation is already running for this release.",
      );
    }
    this.#activeReleaseOps.add(input.runId);
    try {
      const run = this.#runs.get(input.runId);
      if (!run) throw new TypeError("That release run does not exist.");
      const artifact = this.#artifactForRun(input.runId);
      const manifest = this.#assertManifestCurrent(run, artifact);
      if (
        manifest.approvalScope !== "halt_rollout" ||
        manifest.destinationKind !== "google_play"
      ) {
        throw new TypeError(
          "This release is not prepared for a Google Play rollout halt.",
        );
      }
      const versionCode = Number(
        manifest.storeBuildId ?? run.storeSubmissionId ?? "",
      );
      if (!Number.isSafeInteger(versionCode) || versionCode < 1) {
        throw new TypeError(
          "The approved Google Play version code is missing; the rollout cannot be halted.",
        );
      }
      const expected = releaseManifestDigest(manifest, "halt_rollout");
      if (input.digest !== expected) {
        throw new TypeError(
          "The halt approval does not match the release currently prepared. Review it again.",
        );
      }
      this.#coordinator.consumeApproval({
        approvalId: input.approvalId,
        at: new Date(this.#now()).toISOString(),
        digest: input.digest,
        manifest,
        purpose: "halt_rollout",
        runId: input.runId,
      });
      await this.#credentials.withGooglePlay(
        async (serviceAccount) => {
          const token = await createGooglePlayAccessToken({
            fetchImplementation: this.#fetch,
            now: () => new Date(this.#now()),
            serviceAccount,
          });
          const client = new GooglePlayClient({
            accessToken: async () => token.accessToken,
            fetchImplementation: this.#fetch,
            now: () => new Date(this.#now()),
          });
          const edit = await client.createEdit(manifest.storeApplicationId);
          try {
            await client.assignTrack({
              edit,
              status: "halted",
              track: manifest.track,
              versionCode,
            });
            await client.commitEdit(edit);
          } catch (error) {
            await client.deleteEdit(edit).catch(() => undefined);
            throw error;
          }
        },
        { projectId: manifest.projectId },
      );
      return this.#coordinator.recordStoreStatus(run.runId, {
        detail: `Google Play accepted a halt for version code ${versionCode} on ${manifest.track}. It is no longer rolling out.`,
        stage: "halted",
        storeStatus: "halted",
      });
    } finally {
      this.#activeReleaseOps.delete(input.runId);
    }
  }

  public async pollRelease(runId: string): Promise<ReleaseRunV1> {
    const run = this.#runs.get(runId);
    if (!run) throw new TypeError("That release run does not exist.");
    if (
      [
        "created",
        "built",
        "verified",
        "awaiting_owner_approval",
        "uploading",
      ].includes(run.stage)
    ) {
      return run;
    }
    const destination = this.#destination(run);
    const profile = this.#requireProfile(run.profileId);
    const manifest = run.manifest;
    if (destination.kind === "google_play") {
      const pkg =
        manifest?.storeApplicationId ??
        profile.appIdentifiers.androidApplicationId;
      const expectedVersionCode = run.storeSubmissionId;
      if (!pkg) {
        throw new TypeError(
          "This release profile has no Android application id, so the store's status cannot be read.",
        );
      }
      if (!expectedVersionCode) {
        throw new TypeError(
          "This release has no uploaded Google Play version code, so its exact status cannot be read.",
        );
      }
      const track =
        manifest?.track ?? run.track ?? destination.defaultTrack ?? "internal";
      return await this.#credentials.withGooglePlay(
        async (serviceAccount) => {
          const token = await createGooglePlayAccessToken({
            fetchImplementation: this.#fetch,
            now: () => new Date(this.#now()),
            serviceAccount,
          });
          const client = new GooglePlayClient({
            accessToken: async () => token.accessToken,
            fetchImplementation: this.#fetch,
            now: () => new Date(this.#now()),
          });
          const state = await client.getTrack(pkg, track);
          const release = state.releases.find((candidate) =>
            candidate.versionCodes.includes(expectedVersionCode),
          );
          if (!release) {
            return this.#coordinator.recordStoreStatus(runId, {
              detail: `Google Play reports no release containing the approved version code ${expectedVersionCode} on ${track}. Teyrin will not use an unrelated release.`,
              stage: run.stage,
              storeStatus: "NOT_FOUND",
            });
          }
          const status = release.status;
          if (status === "halted") {
            return this.#coordinator.recordStoreStatus(runId, {
              detail: `Google Play halted the ${track} release.`,
              stage: "halted",
              storeStatus: status,
            });
          }
          if (status === "draft") {
            const preSubmissionStage =
              run.stage === "uploaded" ||
              run.stage === "processing" ||
              run.stage === "ready_for_submission";
            return this.#coordinator.recordStoreStatus(runId, {
              detail:
                "Google Play holds a draft release. It is not live and not submitted for review.",
              stage: preSubmissionStage ? "ready_for_submission" : run.stage,
              storeStatus: status,
            });
          }
          const liveProduction =
            track === "production" && status === "completed";
          const rollingOutProduction =
            track === "production" && status === "inProgress";
          const rolloutSuffix =
            release.userFraction !== undefined
              ? ` Rollout: ${Math.round(release.userFraction * 100)}%.`
              : "";
          const nextStage = liveProduction
            ? "published"
            : rollingOutProduction
              ? "publishing"
              : run.stage;
          return this.#coordinator.recordStoreStatus(runId, {
            detail: liveProduction
              ? `Google Play confirms version code ${expectedVersionCode} on the production track is completed and live.${rolloutSuffix}`
              : rollingOutProduction
                ? `Google Play confirms version code ${expectedVersionCode} is actively rolling out on production.${rolloutSuffix}`
                : `Google Play reports version code ${expectedVersionCode} on ${track} is ${status}.${track === "production" ? "" : " This is a testing track, not a production release."}${rolloutSuffix}`,
            stage: nextStage,
            storeStatus: status,
          });
        },
        { projectId: run.projectId },
      );
    }
    if (
      destination.kind === "testflight" ||
      destination.kind === "app_store_connect"
    ) {
      return await this.#credentials.withAppStoreConnect(
        async (credential) => {
          const appId = manifest
            ? appleAppIdFromManifest(manifest.storeApplicationId)
            : appleAppId(destination);
          const token = createAppStoreConnectJwt({
            issuerId: credential.issuerId,
            keyId: credential.keyId,
            now: () => new Date(this.#now()),
            privateKeyPem: credential.privateKeyPem,
          });
          const client = new AppStoreConnectClient({
            fetchImplementation: this.#fetch,
            token: async () => token,
          });
          const exactBuild = await client.findBuildByNumber(
            appId,
            run.buildNumber,
          );
          const preSubmissionStage =
            run.stage === "uploaded" ||
            run.stage === "processing" ||
            run.stage === "ready_for_submission";
          const inProcessingWindow =
            run.stage === "uploaded" || run.stage === "processing";
          if (!exactBuild) {
            return this.#coordinator.recordStoreStatus(runId, {
              detail: `App Store Connect reports no build ${run.buildNumber} for app ${appId} yet. Teyrin will not use a different build.`,
              stage: inProcessingWindow ? "processing" : run.stage,
              storeStatus: "NO_MATCHING_BUILD",
            });
          }
          const buildFailed =
            exactBuild.processingState === "FAILED" ||
            exactBuild.processingState === "INVALID";
          const buildReady = exactBuild.processingState === "VALID";
          const appleBuildStage = buildFailed
            ? "failed"
            : buildReady
              ? preSubmissionStage
                ? "ready_for_submission"
                : run.stage
              : inProcessingWindow
                ? "processing"
                : run.stage;
          if (destination.kind === "testflight") {
            return this.#coordinator.recordStoreStatus(runId, {
              detail: `App Store Connect reports build ${exactBuild.version} (${exactBuild.id}) is ${exactBuild.processingState} in TestFlight.`,
              stage: appleBuildStage,
              storeStatus: exactBuild.processingState,
            });
          }
          const exactVersion = await client.findVersionByMarketingVersion(
            appId,
            run.version,
          );
          if (!exactVersion) {
            return this.#coordinator.recordStoreStatus(runId, {
              detail: `App Store Connect reports no version ${run.version} for app ${appId}. Build ${exactBuild.version} is ${exactBuild.processingState}. Teyrin will not use a different version.`,
              stage: appleBuildStage,
              storeStatus: exactBuild.processingState,
            });
          }
          const mapped = mapAppStoreState(exactVersion.state);
          return this.#coordinator.recordStoreStatus(runId, {
            detail: `App Store Connect reports version ${exactVersion.versionString} (${exactVersion.id}) is ${exactVersion.state}; build ${exactBuild.version} (${exactBuild.id}) is ${exactBuild.processingState}.`,
            stage: mapped.stage,
            storeStatus: exactVersion.state,
          });
        },
        { projectId: run.projectId },
      );
    }
    throw new TypeError("This destination has no store status to poll.");
  }

  public cancelRelease(runId: string): ReleaseRunV1 {
    return this.#coordinator.cancel(runId);
  }

  /**
   * Reconciles store state before retrying: an upload may already have
   * succeeded even though the response was lost.
   */
  public async retryRelease(runId: string): Promise<ReleaseRunV1> {
    const run = this.#runs.get(runId);
    if (!run) throw new TypeError("That release run does not exist.");
    let current = run;
    try {
      current = await this.pollRelease(runId);
    } catch {
      // Without store credentials/status, retain the local failure and retry.
    }
    if (current.stage !== "failed" && current.stage !== "rejected") {
      return current;
    }
    return this.#coordinator.retry(runId);
  }

  public listRuns(projectId?: string): readonly ReleaseRunV1[] {
    const runs = this.#runs.list();
    return projectId ? runs.filter((run) => run.projectId === projectId) : runs;
  }

  public describeRun(runId: string): string {
    return this.#coordinator.describe(runId);
  }

  public snapshot(projectId?: string): BuildReleaseSnapshotV1 {
    return {
      activeBuildIds: [...this.#activeBuilds.keys()],
      builds: this.#artifacts.list(),
      credentials: this.#credentials.status(),
      operations: this.listOperations(projectId),
      profiles: this.listProfiles(projectId),
      runs: this.listRuns(projectId),
      workspaces: this.#workspaces.list().map((workspace) => ({
        hostCapable: hostCapable(workspace),
        id: workspace.id,
        name: workspace.name,
        ...(workspace.projectId ? { projectId: workspace.projectId } : {}),
      })),
    };
  }

  public credentialsStatus() {
    return this.#credentials.status();
  }

  public saveCredential(input: unknown) {
    if (!input || typeof input !== "object" || Array.isArray(input)) {
      throw new TypeError("Release credential payload is invalid.");
    }
    const record = input as Record<string, unknown>;
    const allowedProjectIds = Array.isArray(record["allowedProjectIds"])
      ? record["allowedProjectIds"].filter(
          (value): value is string =>
            typeof value === "string" && value.trim().length > 0,
        )
      : undefined;
    if (record["provider"] === "google_play") {
      return this.#credentials.saveGooglePlay({
        ...(allowedProjectIds ? { allowedProjectIds } : {}),
        clientEmail: String(record["clientEmail"] ?? ""),
        privateKeyPem: String(record["privateKeyPem"] ?? ""),
      });
    }
    if (record["provider"] === "app_store_connect") {
      return this.#credentials.saveAppStoreConnect({
        ...(allowedProjectIds ? { allowedProjectIds } : {}),
        issuerId: String(record["issuerId"] ?? ""),
        keyId: String(record["keyId"] ?? ""),
        privateKeyPem: String(record["privateKeyPem"] ?? ""),
      });
    }
    throw new TypeError("Unsupported release credential provider.");
  }

  public removeCredential(provider: unknown) {
    return this.#credentials.remove(provider);
  }

  /* --------------------------------------------------------------------- */
  /* Internals                                                             */
  /* --------------------------------------------------------------------- */

  async #releaseNotes(projectId: string): Promise<string> {
    const workspace = this.#workspaceForProject(projectId);
    if (!workspace) return "No code workspace is linked to this project.";
    try {
      const result = await this.#workspaces.run(
        workspace.id,
        "git log --no-color -n 20 --pretty=format:%h%x09%s",
        15_000,
        {},
      );
      const notes = result.output
        .split(String.fromCharCode(0))
        .join("")
        .trim()
        .slice(0, 4_000);
      return notes || "No commits were found for this project.";
    } catch {
      return "Release notes could not be generated from Git.";
    }
  }

  public listScreenshots(profileId: string): readonly ScreenshotAssetV1[] {
    const profile = this.#requireProfile(profileId);
    const workspace = this.#workspaceForProject(profile.projectId);
    if (!workspace) return [];
    const root = this.#hostRoot(workspace);
    const base = profile.applicationPath
      ? resolveContainedHostPath(root, profile.applicationPath)
      : root;
    if (!base) return [];
    const directories = [
      "fastlane/screenshots",
      "screenshots",
      "store/screenshots",
      "fastlane/metadata/android/en-US/images/phoneScreenshots",
    ];
    const found: ScreenshotAssetV1[] = [];
    const visit = (directory: string, depth: number) => {
      if (depth > 4 || found.length >= 100) return;
      let entries;
      try {
        entries = readdirSync(directory, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (found.length >= 100) return;
        if (entry.isSymbolicLink()) continue;
        const full = resolve(directory, entry.name);
        if (entry.isDirectory()) {
          visit(full, depth + 1);
          continue;
        }
        if (!entry.isFile() || !/\.(png|jpe?g)$/iu.test(entry.name)) continue;
        try {
          const info = lstatSync(full);
          if (info.isSymbolicLink() || info.size > 64 * 1024 * 1024) continue;
          const resolved = realpathSync(full);
          if (!resolved.startsWith(`${root}${sep}`)) continue;
          const bytes = readFileSync(resolved);
          const dimensions = imageDimensions(bytes);
          if (!dimensions) continue;
          const validation = validateScreenshotDimensions(
            profile.platforms.includes("ios")
              ? "ios"
              : profile.platforms.includes("android")
                ? "android"
                : "other",
            dimensions.width,
            dimensions.height,
          );
          found.push({
            fileName: entry.name,
            height: dimensions.height,
            relativePath: full.slice(base.length + 1),
            valid: validation.valid,
            ...(validation.reason ? { reason: validation.reason } : {}),
            width: dimensions.width,
          });
        } catch {
          // Unreadable images are skipped rather than guessed.
        }
      }
    };
    for (const relative of directories) {
      const target = resolveContainedHostPath(base, relative);
      if (target) visit(target, 0);
    }
    return found;
  }

  public getRegulatoryAnswers(
    projectId: string,
  ): RegulatoryAnswersV1 | undefined {
    return this.#regulatory.get(projectId);
  }

  public saveRegulatoryAnswers(input: unknown): RegulatoryAnswersV1 {
    if (!input || typeof input !== "object" || Array.isArray(input)) {
      throw new TypeError("Regulatory answers payload is invalid.");
    }
    const record = input as Record<string, unknown>;
    const answers = createRegulatoryAnswers({
      advertisingConfirmed: record["advertisingConfirmed"] === true,
      ...(typeof record["ageRating"] === "string"
        ? { ageRating: record["ageRating"] }
        : {}),
      ...(typeof record["confirmedAt"] === "string"
        ? { confirmedAt: record["confirmedAt"] }
        : {}),
      contentRightsConfirmed: record["contentRightsConfirmed"] === true,
      dataSafetyConfirmed: record["dataSafetyConfirmed"] === true,
      ...(record["encryptionDeclaration"] === "exempt" ||
      record["encryptionDeclaration"] === "not_encrypted" ||
      record["encryptionDeclaration"] === "uses_encryption"
        ? { encryptionDeclaration: record["encryptionDeclaration"] }
        : {}),
      exportComplianceConfirmed: record["exportComplianceConfirmed"] === true,
      ...(typeof record["privacyPolicyUrl"] === "string"
        ? { privacyPolicyUrl: record["privacyPolicyUrl"] }
        : {}),
      projectId: String(record["projectId"] ?? ""),
    });
    const missing = missingRegulatoryRequirements(answers);
    if (answers.confirmedAt && missing.length > 0) {
      throw new TypeError(
        `The owner must still answer: ${missing.join(", ")}. Teyrin will not fabricate them.`,
      );
    }
    return this.#regulatory.save(answers);
  }

  /** Retrieves current store metadata through the official API clients. */
  public async fetchStoreMetadata(
    runId: string,
  ): Promise<readonly Record<string, unknown>[]> {
    const run = this.#runs.get(runId);
    if (!run) throw new TypeError("That release run does not exist.");
    const manifest = run.manifest;
    if (!manifest) {
      throw new TypeError("This release has no prepared manifest.");
    }
    if (manifest.destinationKind === "google_play") {
      return await this.#credentials.withGooglePlay(
        async (serviceAccount) => {
          const token = await createGooglePlayAccessToken({
            fetchImplementation: this.#fetch,
            now: () => new Date(this.#now()),
            serviceAccount,
          });
          const client = new GooglePlayClient({
            accessToken: async () => token.accessToken,
            fetchImplementation: this.#fetch,
            now: () => new Date(this.#now()),
          });
          return (await client.listListings(manifest.storeApplicationId)).map(
            (listing) => ({ ...listing }),
          );
        },
        { projectId: run.projectId },
      );
    }
    if (manifest.destinationKind === "app_store_connect") {
      return await this.#credentials.withAppStoreConnect(
        async (credential) => {
          const token = createAppStoreConnectJwt({
            issuerId: credential.issuerId,
            keyId: credential.keyId,
            now: () => new Date(this.#now()),
            privateKeyPem: credential.privateKeyPem,
          });
          const client = new AppStoreConnectClient({
            fetchImplementation: this.#fetch,
            token: async () => token,
          });
          const appId = appleAppIdFromManifest(manifest.storeApplicationId);
          const versionId =
            manifest.storeVersionId ??
            (
              await client.findVersionByMarketingVersion(
                appId,
                manifest.version,
              )
            )?.id;
          if (!versionId) {
            throw new TypeError(
              `App Store Connect has no exact version ${manifest.version}. Metadata cannot be read safely.`,
            );
          }
          return (await client.listLocalizations(versionId)).map(
            (localization) => ({ ...localization }),
          );
        },
        { projectId: run.projectId },
      );
    }
    throw new TypeError("This destination has no store metadata to retrieve.");
  }

  public async proposedMetadata(
    artifactId: string,
    locale = "en-US",
  ): Promise<ReleaseMetadataV1> {
    const stored = this.#artifacts.get(artifactId);
    if (!stored) throw new TypeError("That build artifact does not exist.");
    const artifact = stored.artifact;
    const profile = this.#requireProfile(
      artifact.profileId ?? stored.artifact.profileId ?? "",
    );
    const answers = this.#regulatory.get(profile.projectId);
    return {
      contractVersion: "2026-12-07",
      locale,
      releaseNotes: await this.#releaseNotes(profile.projectId),
      title: profile.projectName,
      ...(answers?.privacyPolicyUrl
        ? { privacyPolicyUrl: answers.privacyPolicyUrl }
        : {}),
    };
  }

  public async releaseReadiness(
    artifactId: string,
    screenshots: readonly string[] = [],
  ): Promise<ReleaseReadinessV1> {
    const stored = this.#artifacts.get(artifactId);
    if (!stored) throw new TypeError("That build artifact does not exist.");
    const artifact = stored.artifact;
    const checks: ReleaseReadinessCheckV1[] = [];
    const stages = artifact.verification.stages;
    checks.push({
      code: "build_completed",
      detail: stages?.buildCompleted
        ? "The build command completed."
        : "Build completion was not recorded.",
      status: stages?.buildCompleted ? "passed" : "failed",
    });
    checks.push({
      code: "integrity_verified",
      detail: artifact.sha256
        ? `SHA-256 ${artifact.sha256.slice(0, 16)}… recorded.`
        : "No checksum was recorded.",
      status: artifact.sha256 ? "passed" : "failed",
    });
    checks.push({
      code: "application_metadata",
      detail: artifact.metadata?.applicationId
        ? `Inspected ${artifact.metadata.applicationId} ${artifact.metadata.versionName ?? ""}.`
        : "Application metadata was not independently inspected.",
      status: artifact.metadata?.applicationId ? "passed" : "warning",
    });
    checks.push({
      code: "signing",
      detail: stages?.signingVerified
        ? "Signing was verified."
        : "Signing was not verified by this build.",
      status: stages?.signingVerified ? "passed" : "warning",
    });
    const answers = this.#regulatory.get(artifact.projectId);
    const missing = missingRegulatoryRequirements(answers);
    checks.push({
      code: "regulatory",
      detail:
        missing.length === 0
          ? "All required owner confirmations are recorded."
          : `Waiting for the owner: ${missing.join(", ")}.`,
      status: missing.length === 0 ? "passed" : "failed",
    });
    checks.push({
      code: "screenshots",
      detail:
        screenshots.length === 0
          ? "No screenshots were supplied. Add real store screenshots before submission."
          : `${screenshots.length} screenshot(s) supplied.`,
      status: screenshots.length === 0 ? "warning" : "passed",
    });
    return {
      checks,
      contractVersion: "2026-12-07",
      missingRegulatory: missing,
      ready: checks.every((check) => check.status !== "failed"),
    };
  }

  async #collectSandboxArtifacts(
    workspace: CodeWorkspaceV1,
    patterns: readonly string[],
    signal?: AbortSignal,
  ): Promise<readonly CollectedArtifactFileV1[]> {
    const safePatterns = patterns.filter((pattern) =>
      /^[A-Za-z0-9._*?/[\]-]+$/u.test(pattern),
    );
    if (safePatterns.length === 0) return [];
    const command = [
      "shopt -s globstar nullglob",
      `for f in ${safePatterns.join(" ")}; do`,
      '  if [ ! -L "$f" ] && [ -f "$f" ]; then',
      '    printf "%s\t%s\t%s\n" "$f" "$(sha256sum "$f" | cut -d" " -f1)" "$(stat -c%s "$f")";',
      "  fi",
      "done",
    ].join("\n");
    const result = await this.#workspaces.run(workspace.id, command, 120_000, {
      ...(signal ? { signal } : {}),
    });
    if (result.exitCode !== 0) {
      throw new TypeError(
        `The sandbox build output could not be listed: ${result.output.slice(0, 400)}`,
      );
    }
    const collected: CollectedArtifactFileV1[] = [];
    for (const line of result.output.split("\n")) {
      const [path, sha256, size] = line.split("\t");
      if (!path || !sha256 || !size) continue;
      if (!/^[a-f0-9]{64}$/u.test(sha256)) continue;
      const bytes = Number(size);
      if (!Number.isSafeInteger(bytes) || bytes < 1) continue;
      const cleanPath = path.replace(/^\.\//u, "");
      try {
        assertRelativePath(cleanPath, "sandbox artifact path");
      } catch {
        continue;
      }
      collected.push({
        fileName: basename(cleanPath),
        path: cleanPath,
        sha256,
        signingStatus: "unknown",
        sizeBytes: bytes,
      });
      if (collected.length >= 25) break;
    }
    return collected;
  }

  #verifyEasBuildIdentity(
    operation: BuildOperationV1,
    view: ReturnType<typeof parseEasBuild>,
    options: { readonly expectedRemoteBuildId?: string } = {},
  ): { readonly ok: true } | { readonly ok: false; readonly reason: string } {
    if (options.expectedRemoteBuildId) {
      if (!view.id || view.id !== options.expectedRemoteBuildId) {
        return {
          ok: false,
          reason: `EAS build id mismatch (expected ${options.expectedRemoteBuildId}, got ${view.id ?? "missing"}).`,
        };
      }
    }
    if (!view.platform || view.platform !== operation.platform) {
      return {
        ok: false,
        reason: `EAS build platform mismatch (expected ${operation.platform}, got ${view.platform ?? "missing"}).`,
      };
    }
    if (
      !view.gitCommitHash ||
      !/^[a-f0-9]{40}$/iu.test(view.gitCommitHash) ||
      view.gitCommitHash.toLowerCase() !== operation.commitSha.toLowerCase()
    ) {
      return {
        ok: false,
        reason: `EAS build source commit mismatch (expected ${operation.commitSha}, got ${view.gitCommitHash ?? "missing"}).`,
      };
    }
    if (operation.applicationId) {
      if (
        !view.appIdentifier ||
        view.appIdentifier !== operation.applicationId
      ) {
        return {
          ok: false,
          reason: `EAS build application identifier mismatch (expected ${operation.applicationId}, got ${view.appIdentifier ?? "missing"}).`,
        };
      }
    }
    if (operation.buildProfile) {
      if (!view.buildProfile || view.buildProfile !== operation.buildProfile) {
        return {
          ok: false,
          reason: `EAS build profile mismatch (expected ${operation.buildProfile}, got ${view.buildProfile ?? "missing"}).`,
        };
      }
    }
    if (operation.providerProjectId) {
      if (!view.projectId || view.projectId !== operation.providerProjectId) {
        return {
          ok: false,
          reason: `EAS project mismatch (expected ${operation.providerProjectId}, got ${view.projectId ?? "missing"}).`,
        };
      }
    }
    if (operation.providerAccount) {
      if (
        !view.providerAccount ||
        view.providerAccount !== operation.providerAccount
      ) {
        return {
          ok: false,
          reason: `EAS provider account mismatch (expected ${operation.providerAccount}, got ${view.providerAccount ?? "missing"}).`,
        };
      }
    }
    if (
      view.appVersion &&
      operation.version &&
      operation.version !== "0.0.0" &&
      view.appVersion !== operation.version
    ) {
      return {
        ok: false,
        reason: `EAS build version mismatch (expected ${operation.version}, got ${view.appVersion}).`,
      };
    }
    if (
      view.appBuildVersion &&
      operation.buildNumber &&
      view.appBuildVersion !== operation.buildNumber
    ) {
      return {
        ok: false,
        reason: `EAS build number mismatch (expected ${operation.buildNumber}, got ${view.appBuildVersion}).`,
      };
    }
    return { ok: true };
  }

  async #runRemoteEasBuild(
    prepared: PreparedBuildV1,
    _input: BuildStartInputV1,
    options: BuildStartOptionsV1,
    emit: (event: BuildProgressEventV1) => void,
    signal?: AbortSignal,
  ): Promise<BuildStartResultV1> {
    const operationId = options.operationId;
    const operation = operationId
      ? this.#operations.get(operationId)
      : undefined;
    if (!operation) {
      throw new TypeError("The remote build operation is missing.");
    }
    const targetKey = `${operation.projectId}\u0000${operation.profileId}\u0000${operation.platform}\u0000${operation.commitSha}\u0000${operation.buildProfile ?? ""}`;
    if (this.#inFlightRemoteTargets.has(targetKey)) {
      throw new TypeError(
        "A remote EAS build for this exact project, profile, platform and commit is already in progress.",
      );
    }
    this.#inFlightRemoteTargets.add(targetKey);
    try {
      const currentProfile = this.#requireProfile(operation.profileId);
      if (currentProfile.revision !== operation.profileRevision) {
        throw new TypeError(
          "The release profile changed after this build was approved. Review it before queuing a paid remote build.",
        );
      }
      if (prepared.workspace.projectId !== operation.projectId) {
        throw new TypeError(
          "The selected workspace belongs to a different project than the approved build operation.",
        );
      }
      const currentCommit = await this.#resolveCommit(prepared.workspace);
      if (currentCommit !== operation.commitSha) {
        throw new TypeError(
          "The source commit changed after approval. Review and approve the build again.",
        );
      }
      const currentConfigDigest = computeBuildConfigDigest(
        prepared.root,
        prepared.discovery.toolchain.lockfile,
      );
      if (
        operation.configDigest &&
        currentConfigDigest !== operation.configDigest
      ) {
        throw new TypeError(
          "Project build configuration changed after approval. Review and approve the build again.",
        );
      }
      const providerAccount =
        operation.providerAccount ??
        (await this.#resolveEasAccount(operation.workspaceId, signal));
      if (providerAccount && providerAccount !== operation.providerAccount) {
        this.#updateOperation(operation.operationId, {
          providerAccount,
          updatedAt: new Date(this.#now()).toISOString(),
        });
      }
      const reconciledOperation =
        this.#operations.get(operation.operationId) ?? operation;
      const existing = await this.#findExistingRemoteBuild(
        reconciledOperation,
        signal,
      );
      let remoteBuildId = existing?.id;
      let queued: ReturnType<typeof parseEasBuild> = existing ?? {};
      let createdByOperation = false;
      if (!remoteBuildId) {
        const command = easBuildCommandFromSteps(operation.planSteps);
        const started = await this.#workspaces.run(
          prepared.workspace.id,
          command,
          30 * 60_000,
          { network: true, ...(signal ? { signal } : {}) },
        );
        if (started.exitCode !== 0) {
          throw new TypeError(
            `EAS Build did not queue the build (exit ${started.exitCode ?? "unknown"}): ${redactReleaseErrorText(started.output).slice(0, 600)}`,
          );
        }
        createdByOperation = true;
        queued = parseEasBuild(started.output);
        remoteBuildId = queued.id;
      }
      if (!remoteBuildId) {
        this.#updateOperation(operation.operationId, {
          costAccountingState: "pending_reconciliation",
          detail:
            "EAS Build exited without a parseable build id. Holding budget reservation until remote state is reconciled; do not automatically queue another build.",
          error: "EAS Build returned no parseable remote build id.",
          status: "awaiting_reconciliation",
          updatedAt: new Date(this.#now()).toISOString(),
        });
        throw new TypeError(
          "EAS Build exited without a parseable remote build id. Reconcile in EAS before retrying so a duplicate paid build is not queued.",
        );
      }
      const identityCheck = this.#verifyEasBuildIdentity(
        reconciledOperation,
        queued,
      );
      if (!identityCheck.ok) {
        if (createdByOperation) {
          await this.#cancelRemoteBuild(prepared.workspace.id, remoteBuildId);
          throw new TypeError(
            `${identityCheck.reason} The newly queued remote build was cancelled.`,
          );
        }
        throw new TypeError(
          `${identityCheck.reason} Refusing to adopt or cancel an unrelated remote build.`,
        );
      }
      this.#updateOperation(operation.operationId, {
        createdByOperation,
        detail: `EAS build ${remoteBuildId} queued (${queued.status ?? "queued"})${queued.gitCommitHash ? ` at ${queued.gitCommitHash.slice(0, 12)}` : ""}.`,
        remoteBuildId,
        ...(queued.providerAccount
          ? { providerAccount: queued.providerAccount }
          : providerAccount
            ? { providerAccount }
            : {}),
        ...(queued.projectId ? { providerProjectId: queued.projectId } : {}),
        stage: "building",
        status: "running",
        stepLabel: "Queued remotely",
        updatedAt: new Date(this.#now()).toISOString(),
      });
      return await this.#pollRemoteEas(
        this.#operations.get(operation.operationId) ?? operation,
        emit,
        prepared,
        signal,
      );
    } finally {
      this.#inFlightRemoteTargets.delete(targetKey);
    }
  }

  async #resolveEasAccount(
    workspaceId: string,
    signal?: AbortSignal,
  ): Promise<string | undefined> {
    try {
      const workspace = this.#workspace(workspaceId);
      const result = await this.#workspaces.run(
        workspace.id,
        "eas whoami --json",
        60_000,
        { network: true, ...(signal ? { signal } : {}) },
      );
      if (result.exitCode !== 0) return undefined;
      const parsed = parseEasJsonPayload(result.output);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const record = parsed as Record<string, unknown>;
        if (
          typeof record["username"] === "string" &&
          record["username"].trim()
        ) {
          return record["username"].trim();
        }
        if (typeof record["name"] === "string" && record["name"].trim()) {
          return record["name"].trim();
        }
      }
      return undefined;
    } catch {
      return undefined;
    }
  }

  async #findExistingRemoteBuild(
    operation: BuildOperationV1,
    signal?: AbortSignal,
  ): Promise<ReturnType<typeof parseEasBuild> | undefined> {
    const workspace = this.#workspace(operation.workspaceId);
    const result = await this.#workspaces.run(
      workspace.id,
      `eas build:list --platform ${shellEscape(operation.platform)} --limit 10 --non-interactive --json`,
      120_000,
      { network: true, ...(signal ? { signal } : {}) },
    );
    if (result.exitCode !== 0) {
      throw new TypeError(
        `EAS build list failed (exit ${result.exitCode ?? "unknown"}); refusing to trigger a potentially duplicate paid build.`,
      );
    }
    const parsed = parseEasJsonPayload(result.output);
    if (!Array.isArray(parsed)) {
      throw new TypeError(
        "EAS build list output could not be parsed; refusing to trigger a potentially duplicate paid build.",
      );
    }
    const matches: ReturnType<typeof parseEasBuild>[] = [];
    for (const entry of parsed) {
      if (!entry || typeof entry !== "object") continue;
      const view = parseEasBuild(JSON.stringify(entry));
      const status = (view.status ?? "").toUpperCase();
      if (!view.id || ["ERRORED", "CANCELED", "FINISHED"].includes(status)) {
        continue;
      }
      const exact = this.#verifyEasBuildIdentity(operation, view);
      if (exact.ok) {
        matches.push(view);
        continue;
      }
      const sameCommitAndPlatform =
        view.platform === operation.platform &&
        Boolean(view.gitCommitHash) &&
        view.gitCommitHash!.toLowerCase() === operation.commitSha.toLowerCase();
      const missingIdentityField =
        sameCommitAndPlatform &&
        ((Boolean(operation.applicationId) && !view.appIdentifier) ||
          (Boolean(operation.buildProfile) && !view.buildProfile) ||
          (Boolean(operation.providerProjectId) && !view.projectId) ||
          (Boolean(operation.providerAccount) && !view.providerAccount));
      if (missingIdentityField) {
        throw new TypeError(
          `An active EAS build (${view.id}) for this commit is missing required identity metadata (${exact.reason}). Reconcile it in EAS before queuing another paid build.`,
        );
      }
    }
    if (matches.length > 1) {
      throw new TypeError(
        "Multiple EAS builds match this exact commit/profile/platform. Teyrin will not risk a duplicate paid build; resolve the existing builds in EAS first.",
      );
    }
    return matches[0];
  }

  async #cancelRemoteBuild(
    workspaceId: string,
    remoteBuildId: string,
  ): Promise<void> {
    try {
      const workspace = this.#workspace(workspaceId);
      await this.#workspaces.run(
        workspace.id,
        `eas build:cancel ${shellEscape(remoteBuildId)} --non-interactive`,
        5 * 60_000,
        { network: true },
      );
    } catch {
      // The provider poll reports the truth.
    }
  }

  async #pollRemoteEas(
    operation: BuildOperationV1,
    emit?: (event: BuildProgressEventV1) => void,
    prepared?: PreparedBuildV1,
    signal?: AbortSignal,
  ): Promise<BuildStartResultV1> {
    const remoteBuildId = operation.remoteBuildId;
    if (!remoteBuildId) {
      throw new TypeError("The remote build has no EAS build id.");
    }
    const workspace = this.#workspace(operation.workspaceId);
    const profile = this.#requireProfile(operation.profileId);
    const plan =
      prepared?.plan ??
      this.plan({
        profileId: operation.profileId,
        request: { kind: operation.kind, platform: operation.platform },
        workspaceId: operation.workspaceId,
      });
    const discovery =
      prepared?.discovery ?? this.discover(operation.workspaceId);
    let remoteUrl: string | undefined;
    for (let attempt = 0; attempt < 240; attempt += 1) {
      if (this.#disposed || signal?.aborted) {
        return {
          artifacts: [],
          buildId: operation.operationId,
          buildNumber: operation.buildNumber,
          commitSha: operation.commitSha,
          detail: "Remote build polling stopped.",
          plan,
          status: "cancelled",
          version: operation.version,
        };
      }
      const current = this.#operations.get(operation.operationId);
      if (current && current.status === "cancelled") {
        return {
          artifacts: [],
          buildId: operation.operationId,
          buildNumber: operation.buildNumber,
          commitSha: operation.commitSha,
          detail: current.detail,
          plan,
          status: "cancelled",
          version: operation.version,
        };
      }
      if (current && isTerminalBuildOperation(current)) {
        throw new TypeError("The remote build operation is no longer active.");
      }
      const cancelling = current?.status === "cancelling";
      const viewed = await this.#workspaces.run(
        workspace.id,
        `eas build:view ${shellEscape(remoteBuildId)} --json`,
        60_000,
        { network: true, ...(signal ? { signal } : {}) },
      );
      if (viewed.exitCode !== 0) {
        this.#updateOperation(operation.operationId, {
          costAccountingState: "pending_reconciliation",
          detail:
            "EAS Build status could not be read. Holding remote id and budget reservation until reconciled.",
          error: `EAS Build status could not be read: ${redactReleaseErrorText(viewed.output).slice(0, 400)}`,
          status: "awaiting_reconciliation",
          updatedAt: new Date(this.#now()).toISOString(),
        });
        throw new TypeError(
          `EAS Build status could not be read: ${redactReleaseErrorText(viewed.output).slice(0, 400)}`,
        );
      }
      const view = parseEasBuild(viewed.output);
      const identityCheck = this.#verifyEasBuildIdentity(
        current ?? operation,
        view,
        { expectedRemoteBuildId: remoteBuildId },
      );
      if (!identityCheck.ok) {
        this.#updateOperation(operation.operationId, {
          costAccountingState: "pending_reconciliation",
          detail: `${identityCheck.reason} Refusing to accept mismatched remote build.`,
          error: identityCheck.reason,
          status: "awaiting_reconciliation",
          updatedAt: new Date(this.#now()).toISOString(),
        });
        throw new TypeError(identityCheck.reason);
      }
      const status = (view.status ?? "").toUpperCase();
      remoteUrl = view.artifactUrl ?? remoteUrl;
      const detail = `EAS build ${remoteBuildId}: ${status || "unknown"}${view.platform ? ` · ${view.platform}` : ""}`;
      if (status === "CANCELED") {
        this.#updateOperation(operation.operationId, {
          detail: "EAS confirmed the build was cancelled.",
          finishedAt: new Date(this.#now()).toISOString(),
          stage: "cancelled",
          status: "cancelled",
          updatedAt: new Date(this.#now()).toISOString(),
        });
        emit?.({
          buildId: operation.operationId,
          detail: "EAS confirmed the build was cancelled.",
          status: "cancelled",
          type: "build.finished",
        });
        return {
          artifacts: [],
          buildId: operation.operationId,
          buildNumber: operation.buildNumber,
          commitSha: operation.commitSha,
          detail: "EAS confirmed the build was cancelled.",
          plan,
          status: "cancelled",
          version: operation.version,
        };
      }
      if (!cancelling) {
        this.#updateOperation(operation.operationId, {
          detail,
          stage: status === "FINISHED" ? "downloading" : "building",
          status: "running",
          stepLabel: status || "Building remotely",
          updatedAt: new Date(this.#now()).toISOString(),
        });
      }
      if (status === "FINISHED") break;
      if (status === "ERRORED") {
        throw new TypeError(
          `EAS Build ${status.toLowerCase()}: ${redactReleaseErrorText(view.error ?? "no detail returned")}.`,
        );
      }
      if (attempt === 239) {
        this.#updateOperation(operation.operationId, {
          costAccountingState: "pending_reconciliation",
          detail:
            "The remote EAS build did not finish in time; Teyrin kept its remote id and budget reservation so it can reconnect.",
          status: "awaiting_reconciliation",
          updatedAt: new Date(this.#now()).toISOString(),
        });
        throw new TypeError(
          "The remote EAS build did not finish in time; Teyrin kept its remote id so it can reconnect.",
        );
      }
      await sleep(this.#remotePollIntervalMs);
    }
    if (!remoteUrl) {
      throw new TypeError(
        "EAS Build finished without an artifact URL. The build cannot be retrieved.",
      );
    }
    this.#updateOperation(operation.operationId, {
      detail: "Downloading the remote build artifact.",
      stage: "downloading",
      status: "running",
      updatedAt: new Date(this.#now()).toISOString(),
    });
    const downloaded = await this.#downloadRemoteArtifact(
      remoteUrl,
      `${operation.platform}-${operation.version}-${operation.buildNumber}`,
      operation.operationId,
      signal,
    );
    let stored: StoredBuildArtifactV1;
    try {
      const rawUrlName = basename(new URL(remoteUrl).pathname);
      const safeFileName =
        rawUrlName.replace(/[^A-Za-z0-9._-]/gu, "_") || "remote-build";
      const fileName =
        safeFileName === "." || safeFileName === ".."
          ? "remote-build"
          : safeFileName;
      const baseArtifact = createBuildArtifact({
        artifactId: `remote_${operation.operationId}.1`,
        buildId: operation.operationId,
        buildKind: operation.kind,
        buildNumber: operation.buildNumber,
        commitSha: operation.commitSha,
        createdAt: new Date(this.#now()).toISOString(),
        environment: operation.environment,
        fileName,
        mediaType: buildArtifactMediaType(fileName),
        platform: operation.platform,
        profileId: profile.profileId,
        projectId: operation.projectId,
        projectName: profile.projectName,
        signingStatus: "unknown",
        sizeBytes: 0,
        status: "building",
        verification: {
          checks: [],
          stages: {
            artifactCollected: false,
            buildCompleted: true,
            integrityVerified: false,
            metadataVerified: false,
            releaseEligible: false,
            signingVerified: false,
          },
          status: "warning",
        },
        version: operation.version,
      });
      const expectedAppId =
        operation.applicationId ??
        (operation.platform === "android"
          ? discovery.toolchain.storeIdentifiers.androidApplicationId
          : operation.platform === "ios"
            ? discovery.toolchain.storeIdentifiers.iosBundleIdentifier
            : undefined);
      const inspection = await inspectArtifactWithHostTools({
        ...(expectedAppId ? { expectedApplicationId: expectedAppId } : {}),
        ...(operation.platform === "android"
          ? {
              expectedVersionCode: operation.buildNumber,
              expectedVersionName: operation.version,
            }
          : {}),
        fileName,
        path: downloaded.filePath,
        platform: operation.platform,
        run: async (command) => {
          const ran = await this.#workspaces.run(
            workspace.id,
            command,
            120_000,
            {},
          );
          return { exitCode: ran.exitCode, output: ran.output };
        },
      });
      if (inspection.available && !inspection.metadataVerified) {
        throw new TypeError(
          `Remote artifact inspection failed: ${inspection.detail}`,
        );
      }
      const stagedArtifact: BuildArtifactV1 = {
        ...baseArtifact,
        signingStatus: inspection.signingVerified ? "signed" : "unknown",
        ...(inspection.metadata ? { metadata: inspection.metadata } : {}),
        verification: {
          checks: [
            { code: "remote_build_finished", status: "passed" },
            {
              code: "metadata_inspection",
              detail: inspection.detail,
              status: inspection.metadataVerified
                ? ("passed" as const)
                : ("warning" as const),
            },
            {
              code: "signing_inspection",
              status: inspection.signingVerified
                ? ("passed" as const)
                : ("warning" as const),
            },
          ],
          stages: {
            artifactCollected: true,
            buildCompleted: true,
            integrityVerified: true,
            metadataVerified: inspection.metadataVerified,
            releaseEligible:
              inspection.metadataVerified && inspection.signingVerified,
            signingVerified: inspection.signingVerified,
          },
          status:
            inspection.metadataVerified && inspection.signingVerified
              ? "passed"
              : "warning",
        },
      };
      stored = await this.#artifacts.ingest({
        artifact: stagedArtifact,
        sourcePath: downloaded.filePath,
      });
    } finally {
      rmSync(downloaded.stagingDir, { force: true, recursive: true });
    }
    this.#updateOperation(operation.operationId, {
      artifactIds: [stored.artifact.artifactId],
      detail: `Remote build artifact stored (${stored.artifact.sizeBytes} bytes, SHA-256 ${stored.artifact.sha256?.slice(0, 12)}…).`,
      stage: "verifying",
      status: "running",
      updatedAt: new Date(this.#now()).toISOString(),
    });
    let run: ReleaseRunV1 | undefined;
    if (operation.destinationId) {
      run = this.#createRun({
        artifact: stored.artifact,
        buildId: operation.operationId,
        buildNumber: operation.buildNumber,
        commitSha: operation.commitSha,
        destinationId: operation.destinationId,
        platform: operation.platform,
        profile,
        workspaceId: operation.workspaceId,
        ...(operation.track ? { track: operation.track } : {}),
        version: operation.version,
      });
      this.#coordinator.recordBuild(run.runId, {
        buildId: operation.operationId,
        detail: `Remote EAS build ${remoteBuildId} completed.`,
      });
      this.#coordinator.recordVerification(run.runId, {
        detail:
          "Remote artifact stored and its SHA-256 recorded. Inspect signing/metadata before release.",
        passed: true,
      });
      run = this.#runs.get(run.runId);
    }
    const result: BuildStartResultV1 = {
      artifacts: [stored],
      buildId: operation.operationId,
      buildNumber: operation.buildNumber,
      commitSha: operation.commitSha,
      detail: "Remote EAS build finished and the artifact was stored.",
      plan,
      provenance: {
        cleanSource: true,
        commitSha: operation.commitSha,
      },
      ...(run ? { run } : {}),
      status: "succeeded",
      version: operation.version,
    };
    this.#updateOperation(operation.operationId, {
      artifactIds: [stored.artifact.artifactId],
      buildId: operation.operationId,
      detail: result.detail,
      finishedAt: new Date(this.#now()).toISOString(),
      stage: "completed",
      status: "succeeded",
      stepIndex: 1,
      stepLabel: "Remote artifact stored",
      updatedAt: new Date(this.#now()).toISOString(),
    });
    emit?.({
      artifactId: stored.artifact.artifactId,
      buildId: operation.operationId,
      fileName: stored.artifact.fileName,
      sha256: stored.artifact.sha256,
      sizeBytes: stored.artifact.sizeBytes,
      type: "build.artifact",
    });
    emit?.({
      buildId: operation.operationId,
      detail: result.detail,
      status: "succeeded",
      type: "build.finished",
    });
    return result;
  }

  #updateOperation(
    operationId: string,
    patch: Parameters<typeof updateBuildOperation>[1],
  ): void {
    const current = this.#operations.get(operationId);
    if (!current) return;
    if (isTerminalBuildOperation(current)) return;
    const next = updateBuildOperation(current, patch);
    this.#operations.save(next);
    this.#emitOperation(next);
  }

  async #downloadRemoteArtifact(
    url: string,
    label: string,
    operationId?: string,
    externalSignal?: AbortSignal,
  ): Promise<{ readonly filePath: string; readonly stagingDir: string }> {
    const controller = new AbortController();
    const onExternalAbort = () => controller.abort();
    if (externalSignal) {
      if (externalSignal.aborted) {
        controller.abort();
      } else {
        externalSignal.addEventListener("abort", onExternalAbort, {
          once: true,
        });
      }
    }
    const timeout = setTimeout(() => controller.abort(), 30 * 60_000);
    timeout.unref?.();
    let stagingDir: string | undefined;
    try {
      let current: URL;
      try {
        current = new URL(url);
      } catch {
        throw new TypeError(
          "The remote build returned an invalid artifact URL.",
        );
      }
      let response: Response | undefined;
      for (let redirect = 0; redirect < 4; redirect += 1) {
        assertPublicHttpsUrlSync(current.toString(), "Remote artifact URL");
        response = await this.#artifactFetch(current.toString(), {
          redirect: "manual",
          signal: controller.signal,
        });
        if (
          response.status >= 300 &&
          response.status < 400 &&
          response.headers.get("location")
        ) {
          current = new URL(response.headers.get("location")!, current);
          continue;
        }
        break;
      }
      if (!response?.ok || !response.body) {
        throw new TypeError(
          `The remote artifact download failed (HTTP ${response?.status ?? "unknown"}).`,
        );
      }
      const declared = Number(response.headers.get("content-length") ?? "0");
      if (Number.isFinite(declared) && declared > MAX_REMOTE_ARTIFACT_BYTES) {
        throw new TypeError(
          "The remote artifact exceeds the 8 GiB download limit.",
        );
      }
      const tmpBase = join(this.#rootDirectory, "build-release", "tmp");
      mkdirSync(tmpBase, { mode: 0o700, recursive: true });
      stagingDir = mkdtempSync(join(tmpBase, "remote-"));
      const safe = label.replace(/[^A-Za-z0-9._-]/gu, "_").slice(0, 80);
      const filePath = join(
        stagingDir,
        `artifact-${safe}-${randomUUID().slice(0, 12)}.bin`,
      );
      const file = createWriteStream(filePath, { flags: "wx", mode: 0o600 });
      let total = 0;
      try {
        for await (const chunk of Readable.fromWeb(
          response.body as unknown as WebReadableStream,
        )) {
          const buffer = Buffer.from(chunk as Uint8Array);
          total += buffer.byteLength;
          if (total > MAX_REMOTE_ARTIFACT_BYTES) {
            throw new TypeError(
              "The remote artifact exceeded the 8 GiB streaming limit.",
            );
          }
          if (
            externalSignal?.aborted ||
            (operationId &&
              this.#operations.get(operationId)?.status === "cancelling")
          ) {
            throw new TypeError("The remote artifact download was cancelled.");
          }
          if (!file.write(buffer)) await once(file, "drain");
        }
        file.end();
        await once(file, "finish");
      } catch (error) {
        file.destroy();
        throw error;
      }
      return { filePath, stagingDir };
    } catch (error) {
      if (stagingDir) rmSync(stagingDir, { force: true, recursive: true });
      if (externalSignal?.aborted) {
        throw new TypeError("The remote artifact download was cancelled.", {
          cause: error,
        });
      }
      if (controller.signal.aborted) {
        throw new TypeError("The remote artifact download timed out.", {
          cause: error,
        });
      }
      throw error;
    } finally {
      clearTimeout(timeout);
      externalSignal?.removeEventListener("abort", onExternalAbort);
    }
  }

  async #uploadToGooglePlay(
    run: ReleaseRunV1,
    artifact: BuildArtifactV1,
    manifest: ReleaseManifestV1,
  ): Promise<ReleaseRunV1> {
    if (!artifact.fileName.toLowerCase().endsWith(".aab")) {
      throw new TypeError(
        "Google Play accepts an Android App Bundle (.aab). Build one with the project's bundleRelease command, or use the APK for direct installation only.",
      );
    }
    const pkg = manifest.storeApplicationId;
    if (!pkg) {
      throw new TypeError(
        "This release manifest has no Google Play application id.",
      );
    }
    const track = manifest.track;
    const production = track === "production";
    const path = this.#requireArtifactPath(manifest.artifactId);
    const upload = await this.#credentials.withGooglePlay(
      async (serviceAccount) => {
        const token = await createGooglePlayAccessToken({
          fetchImplementation: this.#fetch,
          now: () => new Date(this.#now()),
          serviceAccount,
        });
        const client = new GooglePlayClient({
          accessToken: async () => token.accessToken,
          fetchImplementation: this.#fetch,
          now: () => new Date(this.#now()),
        });
        const edit = await client.createEdit(pkg);
        try {
          const blob = await openAsBlob(path);
          const uploaded = await client.uploadBundle(edit, blob);
          await client.assignTrack({
            edit,
            releaseName: run.version,
            status: production ? "draft" : "completed",
            track,
            versionCode: uploaded.versionCode,
          });
          await client.commitEdit(edit);
          return { track, versionCode: uploaded.versionCode };
        } catch (error) {
          await client.deleteEdit(edit).catch(() => undefined);
          throw error;
        }
      },
      { projectId: manifest.projectId },
    );
    const recorded = this.#coordinator.recordUpload(run.runId, {
      detail: production
        ? `Google Play accepted version code ${upload.versionCode} as a draft on ${track} for ${pkg}. It is not live and not submitted for review.`
        : `Google Play accepted version code ${upload.versionCode} on ${upload.track} for ${pkg}. No production release was made.`,
      storeStatus: production ? "draft" : "completed",
      storeSubmissionId: String(upload.versionCode),
    });
    if (!production) return recorded;
    return this.#coordinator.recordStoreStatus(run.runId, {
      detail:
        "Google Play holds a draft production release. Publishing it requires a second approval.",
      stage: "ready_for_submission",
      storeStatus: "draft",
    });
  }

  #assertEasSubmissionTarget(
    workspace: CodeWorkspaceV1,
    manifest: ReleaseManifestV1,
  ): string {
    const root = this.#hostRoot(workspace);
    const readJson = (relativePath: string): unknown => {
      const full = resolveContainedHostPath(root, relativePath);
      if (!full) {
        throw new TypeError(
          `${relativePath} is missing or outside the project.`,
        );
      }
      const info = lstatSync(full);
      if (!info.isFile() || info.isSymbolicLink() || info.size > 512 * 1024) {
        throw new TypeError(`${relativePath} is missing or too large.`);
      }
      return JSON.parse(readFileSync(full, "utf8")) as unknown;
    };
    let eas: Record<string, unknown>;
    try {
      eas = readJson("eas.json") as Record<string, unknown>;
    } catch {
      throw new TypeError(
        "This project has no readable eas.json, so an EAS Submit profile cannot be bound to the approved application.",
      );
    }
    const submit =
      typeof eas["submit"] === "object" && eas["submit"] !== null
        ? (eas["submit"] as Record<string, unknown>)
        : {};
    const profileName =
      submit["production"] !== undefined
        ? "production"
        : Object.keys(submit)[0];
    if (!profileName) {
      throw new TypeError(
        "eas.json has no submit profile. Add one that targets the approved application.",
      );
    }
    const submitProfile =
      typeof submit[profileName] === "object" && submit[profileName] !== null
        ? (submit[profileName] as Record<string, unknown>)
        : {};
    const submitIos =
      typeof submitProfile["ios"] === "object" && submitProfile["ios"] !== null
        ? (submitProfile["ios"] as Record<string, unknown>)
        : {};
    const declaredAscAppId =
      typeof submitIos["ascAppId"] === "string" ||
      typeof submitIos["ascAppId"] === "number"
        ? String(submitIos["ascAppId"]).trim()
        : undefined;
    if (!declaredAscAppId || declaredAscAppId !== manifest.storeApplicationId) {
      throw new TypeError(
        `eas.json submit.${profileName}.ios.ascAppId (${declaredAscAppId ?? "missing"}) must match the approved Apple app id (${manifest.storeApplicationId}).`,
      );
    }
    const appJson = (() => {
      for (const name of ["app.json", "app.config.json"]) {
        try {
          return readJson(name) as Record<string, unknown>;
        } catch {
          // Try the next manifest.
        }
      }
      return undefined;
    })();
    const expo =
      appJson && typeof appJson["expo"] === "object" && appJson["expo"] !== null
        ? (appJson["expo"] as Record<string, unknown>)
        : appJson;
    const ios =
      expo && typeof expo["ios"] === "object" && expo["ios"] !== null
        ? (expo["ios"] as Record<string, unknown>)
        : {};
    const declaredBundle =
      typeof ios["bundleIdentifier"] === "string"
        ? ios["bundleIdentifier"]
        : undefined;
    if (
      manifest.applicationId &&
      (!declaredBundle || declaredBundle !== manifest.applicationId)
    ) {
      throw new TypeError(
        `The project's iOS bundle identifier (${declaredBundle ?? "missing"}) does not match the approved application ${manifest.applicationId}.`,
      );
    }
    return profileName;
  }

  async #uploadToApple(
    run: ReleaseRunV1,
    artifact: BuildArtifactV1,
    destination: ReleaseProfileV1["destinations"][number],
    manifest: ReleaseManifestV1,
  ): Promise<ReleaseRunV1> {
    if (!artifact.fileName.toLowerCase().endsWith(".ipa")) {
      throw new TypeError(
        `TestFlight and App Store Connect need an .ipa archive. ${appStoreUploadGuidance()}`,
      );
    }
    if (
      (manifest.destinationKind === "app_store_connect" ||
        manifest.destinationKind === "testflight") &&
      !/^\d{1,20}$/u.test(manifest.storeApplicationId)
    ) {
      throw new TypeError(
        "App Store Connect needs the numeric Apple app id in the release destination, not the bundle identifier.",
      );
    }
    const canUseAltool =
      this.#hostPlatform === "darwin" &&
      this.#credentials.status().appStoreConnect.configured;
    if (canUseAltool) {
      const appId = appleAppIdFromManifest(manifest.storeApplicationId);
      const artifactPath = this.#requireArtifactPath(manifest.artifactId);
      await this.#credentials.withAppStoreConnect(
        async (credential) => {
          mkdirSync(this.#secureDirectory, { mode: 0o700, recursive: true });
          const keyDirectory = mkdtempSync(
            join(this.#secureDirectory, "altool-"),
          );
          const keyPath = join(keyDirectory, `AuthKey_${credential.keyId}.p8`);
          if (dirname(resolve(keyPath)) !== resolve(keyDirectory)) {
            rmSync(keyDirectory, { force: true, recursive: true });
            throw new TypeError("Invalid Apple App Store Connect key id.");
          }
          try {
            writeFileSync(keyPath, credential.privateKeyPem, { mode: 0o600 });
            // Dedicated trusted upload boundary: direct execFile with shell=false,
            // private 0o700 secure directory, minimal env, and zero workspace shell
            // exposure so model/project processes cannot read release credentials.
            const result = await this.#altoolRunner(
              [
                "altool",
                "--upload-app",
                "--type",
                "ios",
                "--file",
                artifactPath,
                "--apiKey",
                credential.keyId,
                "--apiIssuer",
                credential.issuerId,
              ],
              {
                cwd: keyDirectory,
                env: {
                  API_PRIVATE_KEYS_DIR: keyDirectory,
                  HOME: keyDirectory,
                  PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
                },
              },
            );
            if (result.exitCode !== 0) {
              throw new Error(
                `altool did not upload the build (exit ${result.exitCode}): ${redactReleaseErrorText(result.output).slice(0, 500)}`,
              );
            }
            void appId;
          } finally {
            try {
              writeFileSync(
                keyPath,
                Buffer.alloc(
                  Math.max(128, Buffer.byteLength(credential.privateKeyPem)),
                  0,
                ),
                { mode: 0o600 },
              );
            } catch {
              // Best-effort zeroing before directory deletion.
            }
            rmSync(keyDirectory, { force: true, recursive: true });
          }
        },
        { projectId: manifest.projectId },
      );
      const uploaded = this.#coordinator.recordUpload(run.runId, {
        detail: `Apple altool accepted the build for app ${manifest.storeApplicationId} (version ${manifest.version}, build ${manifest.buildNumber}). It is processing; TestFlight availability is reported separately.`,
        source: "local",
        storeStatus: "submitted_to_altool",
      });
      if (destination.kind === "app_store_connect") {
        return this.#coordinator.recordReadyForSubmission(
          run.runId,
          "The build is with App Store Connect. Submitting it for review is a separate approval once processing finishes.",
        );
      }
      return uploaded;
    }
    const workspace = this.#workspaceForProject(run.projectId);
    if (!workspace) {
      throw new TypeError(
        "No code workspace is linked to this project, so iOS upload cannot run.",
      );
    }
    const submitProfile = this.#assertEasSubmissionTarget(workspace, manifest);
    const command = easSubmitCommand({
      path: this.#requireArtifactPath(artifact.artifactId),
      platform: "ios",
      profile: submitProfile,
    });
    const result = await this.#workspaces.run(
      workspace.id,
      command.command,
      45 * 60_000,
      { network: true },
    );
    if (result.exitCode !== 0) {
      throw new Error(
        `EAS Submit did not finish (exit ${result.exitCode ?? "unknown"}): ${redactReleaseErrorText(result.output).slice(0, 500)}`,
      );
    }
    const uploaded = this.#coordinator.recordUpload(run.runId, {
      detail: `EAS Submit accepted the build for ${destination.displayName} (app ${manifest.storeApplicationId}, version ${manifest.version}, build ${manifest.buildNumber}). ${appStoreUploadGuidance()}`,
      source: "local",
      storeStatus: "submitted_to_eas",
    });
    if (destination.kind === "app_store_connect") {
      return this.#coordinator.recordReadyForSubmission(
        run.runId,
        "The build is with App Store Connect. Submitting it for review is a separate approval once the store finishes processing.",
      );
    }
    return uploaded;
  }

  #createRun(input: {
    readonly artifact: BuildArtifactV1;
    readonly buildId: string;
    readonly buildNumber: string;
    readonly commitSha: string;
    readonly destinationId: string;
    readonly platform: BuildPlatformV1;
    readonly profile: ReleaseProfileV1;
    readonly track?: string;
    readonly version: string;
    readonly workspaceId: string;
  }): ReleaseRunV1 {
    const destination = input.profile.destinations.find(
      (candidate) => candidate.id === input.destinationId,
    );
    if (!destination) {
      throw new TypeError(
        `This release profile has no destination called ${input.destinationId}.`,
      );
    }
    const effectiveTrack = input.track ?? destination.defaultTrack;
    const existing = this.#runs
      .list()
      .find(
        (run) =>
          run.projectId === input.profile.projectId &&
          run.destinationId === input.destinationId &&
          run.version === input.version &&
          run.buildNumber === input.buildNumber &&
          (run.track ?? destination.defaultTrack) === effectiveTrack &&
          run.commitSha === input.commitSha &&
          run.stage !== "cancelled" &&
          run.stage !== "failed",
      );
    if (existing) return existing;
    const runId = `run_${randomUUID().replace(/-/gu, "").slice(0, 24)}`;
    const now = new Date(this.#now()).toISOString();
    const payload: CreateReleaseRunInputV1 = {
      buildId: input.buildId,
      buildNumber: input.buildNumber,
      commitSha: input.commitSha,
      createdAt: now,
      destinationId: input.destinationId,
      platform: input.platform,
      profileId: input.profile.profileId,
      projectId: input.profile.projectId,
      runId,
      ...(effectiveTrack ? { track: effectiveTrack } : {}),
      version: input.version,
    };
    const created = this.#runs.create(payload);
    const manifest = this.#buildManifest({
      artifact: input.artifact,
      destination,
      profile: input.profile,
      purpose: "upload",
      releaseNotes: "",
      rolloutPercentage: uploadRolloutPercentage(
        destination.kind,
        created.track,
      ),
      run: created,
      workspaceId: input.workspaceId,
    });
    return this.#runs.save({ ...created, manifest });
  }

  #buildManifest(input: {
    readonly artifact: BuildArtifactV1;
    readonly destination: ReleaseProfileV1["destinations"][number];
    readonly profile: ReleaseProfileV1;
    readonly purpose: ReleaseApprovalScopeV1;
    readonly releaseNotes: string;
    readonly rolloutPercentage: number;
    readonly run: ReleaseRunV1;
    readonly storeBuildId?: string;
    readonly storeVersionId?: string;
    readonly workspaceId: string;
  }): ReleaseManifestV1 {
    if (!input.artifact.sha256) {
      throw new TypeError(
        "A release manifest requires a checksummed artifact.",
      );
    }
    const kind = input.destination.kind;
    const track =
      input.run.track ??
      input.destination.defaultTrack ??
      defaultReleaseTrack(kind);
    const applicationId =
      platformApplicationId(input.profile, input.artifact.platform) ??
      input.profile.projectId;
    const storeApplicationId =
      kind === "google_play"
        ? (input.profile.appIdentifiers.androidApplicationId ??
          input.destination.identifier ??
          input.profile.projectId)
        : kind === "testflight" || kind === "app_store_connect"
          ? (input.destination.identifier ??
            input.profile.appIdentifiers.iosBundleIdentifier ??
            input.profile.projectId)
          : (input.destination.identifier ?? input.destination.id);
    const credentialReference =
      input.profile.credentialReferences.find(
        (reference) => reference.kind === "store_api",
      )?.reference ?? `secure:${kind}:default`;
    const credStatus = this.#credentials.status();
    const storeAccount =
      kind === "google_play"
        ? (credStatus.googlePlay.clientEmail ?? kind)
        : kind === "testflight" || kind === "app_store_connect"
          ? credStatus.appStoreConnect.issuerId &&
            credStatus.appStoreConnect.keyId
            ? `${credStatus.appStoreConnect.issuerId}:${credStatus.appStoreConnect.keyId}`
            : kind
          : kind;
    const credentialFingerprint =
      kind === "google_play"
        ? credStatus.googlePlay.fingerprint
        : kind === "testflight" || kind === "app_store_connect"
          ? credStatus.appStoreConnect.fingerprint
          : undefined;
    const publicationBehaviour =
      input.purpose === "halt_rollout"
        ? "halt_rollout"
        : input.purpose === "upload"
          ? kind === "google_play"
            ? track === "production"
              ? "draft_only"
              : "testing_track"
            : kind === "testflight"
              ? "testing_track"
              : "draft_only"
          : input.rolloutPercentage > 0 && input.rolloutPercentage < 100
            ? "publish_staged"
            : "publish_completed";
    return createReleaseManifestV1({
      applicationId,
      approvalScope: input.purpose,
      artifactFileName: input.artifact.fileName,
      artifactId: input.artifact.artifactId,
      artifactSha256: input.artifact.sha256,
      artifactSizeBytes: input.artifact.sizeBytes,
      attempt: input.run.attempt,
      buildKind: input.artifact.buildKind,
      buildNumber: input.artifact.buildNumber,
      commitSha: input.artifact.commitSha,
      createdAt: new Date(this.#now()).toISOString(),
      ...(credentialFingerprint ? { credentialFingerprint } : {}),
      credentialReference,
      destinationId: input.destination.id,
      destinationKind: kind,
      expenditureLimits: input.profile.expenditureLimits,
      platform: input.artifact.platform,
      profileId: input.profile.profileId,
      profileRevision: input.profile.revision,
      projectId: input.profile.projectId,
      publicationBehaviour,
      releaseNotes: input.releaseNotes.slice(0, 8_000),
      rolloutPercentage: input.rolloutPercentage,
      storeAccount,
      storeApplicationId,
      ...(input.storeBuildId ? { storeBuildId: input.storeBuildId } : {}),
      ...(input.storeVersionId ? { storeVersionId: input.storeVersionId } : {}),
      track,
      version: input.run.version,
      workspaceId: input.workspaceId,
    });
  }

  #assertManifestCurrent(
    run: ReleaseRunV1,
    artifact: BuildArtifactV1,
  ): ReleaseManifestV1 {
    const manifest = run.manifest;
    if (!manifest) {
      throw new TypeError(
        "This release has no immutable manifest. Prepare it again before sending anything to a store.",
      );
    }
    const profile = this.#requireProfile(run.profileId);
    if (profile.revision !== manifest.profileRevision) {
      throw new TypeError(
        "The release profile changed after this release was approved. Review and approve the release again.",
      );
    }
    if (
      artifact.sha256 !== manifest.artifactSha256 ||
      artifact.sizeBytes !== manifest.artifactSizeBytes ||
      artifact.artifactId !== manifest.artifactId
    ) {
      throw new TypeError(
        "The artifact no longer matches the approved release. Prepare it again.",
      );
    }
    const destination = this.#destination(run);
    const expectedTrack =
      run.track ??
      destination.defaultTrack ??
      defaultReleaseTrack(destination.kind);
    if (
      run.projectId !== manifest.projectId ||
      run.destinationId !== manifest.destinationId ||
      expectedTrack !== manifest.track
    ) {
      throw new TypeError(
        "The release project, destination or track changed after approval. Prepare it again.",
      );
    }
    if (manifest.credentialFingerprint) {
      const credStatus = this.#credentials.status();
      const currentFingerprint =
        manifest.destinationKind === "google_play"
          ? credStatus.googlePlay.fingerprint
          : manifest.destinationKind === "testflight" ||
              manifest.destinationKind === "app_store_connect"
            ? credStatus.appStoreConnect.fingerprint
            : undefined;
      if (currentFingerprint !== manifest.credentialFingerprint) {
        throw new TypeError(
          "The store credential changed or was removed after approval. Review and approve the release again.",
        );
      }
    }
    if (!artifact.sha256) {
      throw new TypeError("The approved artifact has no checksum.");
    }
    return manifest;
  }

  async #verifyArtifactBytes(artifact: BuildArtifactV1): Promise<void> {
    const download = this.#artifacts.download(artifact.artifactId);
    if (!download) throw new TypeError("The build artifact bytes are missing.");
    const hash = createHash("sha256");
    await new Promise<void>((resolveStream, rejectStream) => {
      const stream = createReadStream(download.path);
      stream.on("data", (chunk) => hash.update(chunk));
      stream.on("error", rejectStream);
      stream.on("end", () => resolveStream());
    });
    if (hash.digest("hex") !== artifact.sha256) {
      throw new TypeError(
        "The stored artifact bytes no longer match the approved SHA-256. Upload refused.",
      );
    }
  }

  #requireProfile(profileId: string): ReleaseProfileV1 {
    const profile = this.#profiles.get(profileId);
    if (!profile)
      throw new TypeError(`Release profile ${profileId} does not exist.`);
    return profile;
  }

  #destination(run: ReleaseRunV1) {
    const profile = this.#requireProfile(run.profileId);
    const destination = profile.destinations.find(
      (candidate) => candidate.id === run.destinationId,
    );
    if (!destination) {
      throw new TypeError(
        `The release profile no longer has the destination ${run.destinationId}.`,
      );
    }
    return destination;
  }

  #artifactForRun(runId: string): BuildArtifactV1 {
    const run = this.#runs.get(runId);
    if (!run?.buildId)
      throw new TypeError("This release has no attached build.");
    if (run.manifest?.artifactId) {
      const exact = this.#artifacts.get(run.manifest.artifactId);
      if (exact) return exact.artifact;
      throw new TypeError(
        "The approved build artifact for this release is no longer stored.",
      );
    }
    const stored = this.#artifacts
      .list()
      .filter((item) => item.artifact.buildId === run.buildId);
    if (stored.length === 0) {
      throw new TypeError(
        "The build artifact for this release is no longer stored.",
      );
    }
    return preferStoreArtifact(stored, run.platform).artifact;
  }

  #requireArtifactPath(artifactId: string): string {
    const download = this.#artifacts.download(artifactId);
    if (!download)
      throw new TypeError("That build artifact is no longer stored.");
    return download.path;
  }

  #workspace(workspaceId: string): CodeWorkspaceV1 {
    return this.#workspaces.get(workspaceId);
  }

  #workspaceForProject(projectId: string): CodeWorkspaceV1 | undefined {
    return this.#workspaces
      .list()
      .find((workspace) => workspace.projectId === projectId);
  }

  #hostRoot(workspace: CodeWorkspaceV1): string {
    if (workspace.source.kind !== "folder" || !workspace.source.hostPath) {
      throw new TypeError(REQUIRED_HOST_MESSAGE);
    }
    const hostPath = workspace.source.hostPath;
    const root = realpathSync(hostPath);
    if (!statSync(root).isDirectory()) {
      throw new TypeError(REQUIRED_HOST_MESSAGE);
    }
    return root;
  }

  async #resolveHeadOnly(
    workspace: CodeWorkspaceV1,
  ): Promise<string | undefined> {
    try {
      const result = await this.#workspaces.run(
        workspace.id,
        "git rev-parse HEAD",
        20_000,
        {},
      );
      const sha = result.output.trim();
      if (result.exitCode === 0 && /^[a-f0-9]{40}$/u.test(sha)) return sha;
    } catch {
      // Ignore secondary lookup failures; callers check undefined.
    }
    return undefined;
  }

  async #resolveCommit(workspace: CodeWorkspaceV1): Promise<string> {
    const revResult = await this.#workspaces.run(
      workspace.id,
      "git rev-parse HEAD",
      20_000,
      {},
    );
    const sha = revResult.output.trim();
    if (revResult.exitCode !== 0 || !/^[a-f0-9]{40}$/u.test(sha)) {
      throw new TypeError(
        "Teyrin could not read the exact Git HEAD commit. Ensure the project is a clean Git repository with at least one commit.",
      );
    }
    const dirty = await this.#workspaces.run(
      workspace.id,
      "git status --porcelain --untracked-files=normal",
      20_000,
      {},
    );
    if (dirty.exitCode !== 0) {
      throw new TypeError(
        "Teyrin could not verify that the working tree is clean (git status failed). Fix the repository state before building.",
      );
    }
    if (dirty.output.trim().length > 0) {
      throw new TypeError(
        "The project has uncommitted changes. Commit them first so the build's source commit is exact and the artifact can be traced.",
      );
    }
    return sha;
  }

  async #resolveBuildNumber(
    workspace: CodeWorkspaceV1,
  ): Promise<string | undefined> {
    try {
      const result = await this.#workspaces.run(
        workspace.id,
        "git rev-list --count HEAD",
        20_000,
        {},
      );
      const count = result.output.trim();
      if (result.exitCode === 0 && /^\d{1,9}$/u.test(count)) return count;
    } catch {
      // A build number is optional.
    }
    return undefined;
  }
}

function hostCapable(workspace: CodeWorkspaceV1): boolean {
  return (
    workspace.mode === "direct" &&
    workspace.source.kind === "folder" &&
    typeof workspace.source.hostPath === "string" &&
    workspace.source.hostPath.length > 0
  );
}

function appleAppIdFromManifest(identifier: string): string {
  return appleAppId({ identifier });
}

function clampRollout(value: number): number {
  if (!Number.isFinite(value)) {
    throw new TypeError("Rollout percentage must be a number.");
  }
  const percentage = Math.round(value);
  if (percentage < 0 || percentage > 100) {
    throw new TypeError("Rollout percentage must be between 0 and 100.");
  }
  return percentage;
}

function appleAppId(destination: { readonly identifier?: string }): string {
  const identifier = destination.identifier?.trim();
  if (!identifier || !/^\d{1,20}$/u.test(identifier)) {
    throw new TypeError(
      "App Store Connect needs the numeric Apple app id in the release destination (for example 1234567890), not the bundle identifier.",
    );
  }
  return identifier;
}

function mapAppStoreState(state: string): { readonly stage: ReleaseStageV1 } {
  const upper = state.toUpperCase();
  if (["READY_FOR_SALE", "READY_FOR_DISTRIBUTION"].includes(upper)) {
    return { stage: "published" };
  }
  if (
    ["WAITING_FOR_REVIEW", "IN_REVIEW", "WAITING_FOR_REVIEW"].includes(upper)
  ) {
    return { stage: "in_review" };
  }
  if (["REJECTED", "METADATA_REJECTED", "INVALID_BINARY"].includes(upper)) {
    return { stage: "rejected" };
  }
  if (
    ["APPROVED", "PENDING_DEVELOPER_RELEASE", "PENDING_APPLE_RELEASE"].includes(
      upper,
    )
  ) {
    return { stage: "approved" };
  }
  if (["PREPARE_FOR_SUBMISSION", "DEVELOPER_REJECTED"].includes(upper)) {
    return { stage: "ready_for_submission" };
  }
  return { stage: "uploaded" };
}

const CANDIDATE_CONFIG_FILES = [
  "package.json",
  "app.json",
  "app.config.json",
  "app.config.js",
  "app.config.ts",
  "eas.json",
  "pubspec.yaml",
  "electron-builder.yml",
  "electron-builder.json",
  "electron-builder.yaml",
  "android/app/build.gradle",
  "android/app/build.gradle.kts",
  "android/gradle.properties",
  "ios/Podfile",
  "ios/ExportOptions.plist",
  "fastlane/Fastfile",
  "android/fastlane/Fastfile",
  "ios/fastlane/Fastfile",
  "settings.gradle",
  "settings.gradle.kts",
];

function nestedPackagePaths(root: string): readonly string[] {
  const paths: string[] = [];
  for (const group of ["apps", "services"]) {
    let entries;
    try {
      entries = readdirSync(resolve(root, group), { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      paths.push(`${group}/${entry.name}/package.json`);
    }
  }
  return paths.slice(0, 40);
}

function walkProjectPaths(root: string): readonly string[] {
  const paths: string[] = [];
  let visited = 0;
  const walk = (directory: string, prefix: string, depth: number) => {
    if (depth > WALK_DEPTH) return;
    let entries;
    try {
      entries = readdirSync(directory, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      visited += 1;
      if (visited > MAX_WALK_ENTRIES) return;
      const name = entry.name;
      if (
        name === "node_modules" ||
        name === ".git" ||
        name === "dist" ||
        name === "build" ||
        name === ".next" ||
        name === "Pods"
      ) {
        continue;
      }
      const path = prefix ? `${prefix}/${name}` : name;
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        walk(resolve(directory, name), path, depth + 1);
      } else if (entry.isFile()) {
        paths.push(path);
        if (paths.length >= MAX_WALK_ENTRIES) return;
      }
    }
  };
  walk(root, "", 0);
  return paths;
}

function globToRegExp(pattern: string): RegExp {
  let source = "";
  for (let index = 0; index < pattern.length; index += 1) {
    const character = pattern[index]!;
    if (character === "*") {
      if (pattern[index + 1] === "*") {
        index += 1;
        if (pattern[index + 1] === "/") {
          index += 1;
          source += "(?:.*/)?";
        } else {
          source += ".*";
        }
      } else {
        source += "[^/]*";
      }
    } else if (character === "?") {
      source += "[^/]";
    } else {
      source += character.replace(/[.+^${}()|[\]\\]/gu, "\\$&");
    }
  }
  return new RegExp(`^${source}$`, "u");
}

function collectArtifactsFromDisk(
  root: string,
  patterns: readonly string[],
  signal?: AbortSignal,
): readonly CollectedArtifactFileV1[] {
  const expressions = patterns.map(globToRegExp);
  const found: CollectedArtifactFileV1[] = [];
  const seen = new Set<string>();
  const walk = (directory: string, prefix: string, depth: number) => {
    if (depth > WALK_DEPTH || signal?.aborted) return;
    let entries;
    try {
      entries = readdirSync(directory, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (signal?.aborted || found.length >= MAX_COLLECTED_FILES) return;
      if (entry.name === ".git" || entry.name === "node_modules") continue;
      const path = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        walk(resolve(directory, entry.name), path, depth + 1);
        continue;
      }
      if (!entry.isFile()) continue;
      if (!expressions.some((expression) => expression.test(path))) continue;
      if (seen.has(path)) continue;
      seen.add(path);
      const full = resolve(root, ...path.split("/"));
      const info = statSync(full);
      if (info.size < 1) continue;
      found.push({
        fileName: entry.name,
        path,
        sha256: sha256OfFile(full),
        signingStatus: signingStatusFor(),
        sizeBytes: info.size,
      });
    }
  };
  for (const pattern of patterns) {
    const staticPart = pattern.split("*")[0] ?? "";
    const base = staticPart.includes("/")
      ? staticPart.slice(0, staticPart.lastIndexOf("/"))
      : "";
    const directory = resolve(root, ...base.split("/").filter(Boolean));
    if (!existsDirectory(directory)) continue;
    walk(directory, base, base.split("/").filter(Boolean).length);
  }
  return found;
}

function findArtifactFile(
  root: string,
  fileName: string,
  sha256: string | undefined,
): string | undefined {
  const matches: string[] = [];
  const walk = (directory: string, depth: number) => {
    if (depth > WALK_DEPTH || matches.length >= MAX_COLLECTED_FILES) return;
    let entries;
    try {
      entries = readdirSync(directory, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name === ".git" || entry.name === "node_modules") continue;
      const full = join(directory, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        walk(full, depth + 1);
      } else if (entry.name === fileName) {
        matches.push(full);
      }
    }
  };
  walk(root, 0);
  if (matches.length === 0) return undefined;
  if (!sha256) return matches[0];
  for (const candidate of matches) {
    try {
      if (sha256OfFile(candidate) === sha256) return candidate;
    } catch {
      // Keep looking at the other candidates.
    }
  }
  return undefined;
}

function sha256OfFile(path: string): string {
  const hash = createHash("sha256");
  // Artifacts are large; read in chunks rather than loading the file.
  const descriptor = openSync(path, "r");
  try {
    const chunk = Buffer.alloc(4 * 1024 * 1024);
    for (;;) {
      const read = readSync(descriptor, chunk, 0, chunk.length, null);
      if (read <= 0) break;
      hash.update(chunk.subarray(0, read));
    }
  } finally {
    closeSync(descriptor);
  }
  return hash.digest("hex");
}

function signingStatusFor():
  "not_required" | "signed" | "unknown" | "unsigned" {
  // Never guess signing status from raw bytes (e.g. spoofable META-INF/ strings).
  // Host verification tools (apksigner, jarsigner, codesign) establish signing status.
  return "unknown";
}

function resolveContainedHostPath(
  rootRealPath: string,
  relativePath: string,
): string | undefined {
  try {
    assertRelativePath(relativePath, "path");
  } catch {
    return undefined;
  }
  const segments = relativePath.split("/").filter(Boolean);
  let cursor = rootRealPath;
  for (const segment of segments) {
    cursor = resolve(cursor, segment);
    try {
      if (lstatSync(cursor).isSymbolicLink()) return undefined;
    } catch {
      return undefined;
    }
  }
  try {
    const resolved = realpathSync(cursor);
    if (
      resolved !== rootRealPath &&
      !resolved.startsWith(`${rootRealPath}${sep}`)
    ) {
      return undefined;
    }
    return resolved;
  } catch {
    return undefined;
  }
}

function platformApplicationId(
  profile: ReleaseProfileV1,
  platform: BuildPlatformV1,
): string | undefined {
  if (platform === "android") {
    return profile.appIdentifiers.androidApplicationId;
  }
  if (platform === "ios") {
    return profile.appIdentifiers.iosBundleIdentifier;
  }
  if (platform === "macos") {
    return profile.appIdentifiers.macosBundleIdentifier;
  }
  return (
    profile.appIdentifiers.androidApplicationId ??
    profile.appIdentifiers.iosBundleIdentifier ??
    profile.appIdentifiers.macosBundleIdentifier
  );
}

function computeBuildConfigDigest(
  root: string,
  lockfile: string | undefined,
): string {
  const hash = createHash("sha256");
  const files = [
    "package.json",
    "eas.json",
    "app.json",
    "app.config.json",
    "app.config.js",
    "app.config.ts",
    "android/app/build.gradle",
    "android/app/build.gradle.kts",
    "ios/ExportOptions.plist",
    ...(lockfile ? [lockfile] : []),
  ];
  for (const relativePath of files) {
    const full = resolveContainedHostPath(root, relativePath);
    if (!full) continue;
    try {
      const info = lstatSync(full);
      if (!info.isFile() || info.size > MAX_DISCOVERY_FILE_BYTES) continue;
      hash.update(`${relativePath}\u0000`);
      hash.update(readFileSync(full));
      hash.update("\u0000");
    } catch {
      // Unreadable optional config files are omitted consistently.
    }
  }
  return hash.digest("hex");
}

function resolveEasProjectId(root: string): string | undefined {
  for (const name of ["app.json", "app.config.json"]) {
    const full = resolveContainedHostPath(root, name);
    if (!full) continue;
    try {
      const info = lstatSync(full);
      if (!info.isFile() || info.size > MAX_DISCOVERY_FILE_BYTES) continue;
      const parsed = JSON.parse(readFileSync(full, "utf8")) as {
        readonly expo?: {
          readonly extra?: { readonly eas?: { readonly projectId?: unknown } };
        };
        readonly extra?: { readonly eas?: { readonly projectId?: unknown } };
      };
      const projectId =
        parsed.expo?.extra?.eas?.projectId ?? parsed.extra?.eas?.projectId;
      if (typeof projectId === "string" && projectId.trim()) {
        return projectId.trim();
      }
    } catch {
      // Ignore invalid optional manifests.
    }
  }
  return undefined;
}

function existsDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function resolveProjectVersion(root: string): string | undefined {
  const read = (path: string): string | undefined => {
    try {
      const full = resolveContainedHostPath(root, path);
      if (!full) return undefined;
      if (lstatSync(full).size > MAX_DISCOVERY_FILE_BYTES) return undefined;
      return readFileSync(full, "utf8");
    } catch {
      return undefined;
    }
  };
  const packageJson = read("package.json");
  if (packageJson) {
    try {
      const parsed = JSON.parse(packageJson) as { version?: unknown };
      if (typeof parsed.version === "string" && parsed.version.trim()) {
        return parsed.version.trim();
      }
    } catch {
      // Fall through to the other manifests.
    }
  }
  const appJson = read("app.json");
  if (appJson) {
    try {
      const parsed = JSON.parse(appJson) as {
        expo?: { version?: unknown };
        version?: unknown;
      };
      const version = parsed.expo?.version ?? parsed.version;
      if (typeof version === "string" && version.trim()) return version.trim();
    } catch {
      // Fall through.
    }
  }
  const gradle =
    read("android/app/build.gradle") ?? read("android/app/build.gradle.kts");
  if (gradle) {
    const match = /versionName\s*["']([^"']+)["']/u.exec(gradle);
    if (match?.[1]) return match[1];
  }
  return undefined;
}

function preferStoreArtifact(
  stored: readonly StoredBuildArtifactV1[],
  platform: BuildPlatformV1,
): StoredBuildArtifactV1 {
  if (platform === "android") {
    const bundle = stored.find((item) =>
      item.artifact.fileName.toLowerCase().endsWith(".aab"),
    );
    if (bundle) return bundle;
  }
  const apk = stored.find((item) =>
    item.artifact.fileName.toLowerCase().endsWith(".apk"),
  );
  return apk ?? stored[0]!;
}

async function sha256HostFile(path: string): Promise<string | undefined> {
  try {
    const hash = createHash("sha256");
    await new Promise<void>((resolveStream, rejectStream) => {
      const stream = createReadStream(path);
      stream.on("data", (chunk) => hash.update(chunk));
      stream.on("error", rejectStream);
      stream.on("end", () => resolveStream());
    });
    return hash.digest("hex");
  } catch {
    return undefined;
  }
}

const MAX_REMOTE_ARTIFACT_BYTES = 8 * 1024 * 1024 * 1024;

function easProfileNameFromSteps(
  steps: readonly string[],
  kind: BuildKindV1,
): string {
  for (const step of steps) {
    const match = /--profile[ =]([A-Za-z0-9._-]+)/u.exec(step);
    if (match?.[1]) return match[1];
  }
  return kind === "production" ? "production" : "preview";
}

function easBuildCommandFromSteps(steps: readonly string[]): string {
  const custom = steps.find((step) => /^\s*eas\s+build\b/u.test(step));
  if (!custom) {
    throw new TypeError(
      "The approved build plan does not contain an explicit EAS build command.",
    );
  }
  if (/[;&|`$<>()\n\r]/u.test(custom)) {
    throw new TypeError(
      "The EAS build command contains unsupported shell operators.",
    );
  }
  let command = custom.trim();
  if (!/--non-interactive\b/u.test(command)) {
    command = `${command} --non-interactive`;
  }
  if (!/--no-wait\b/u.test(command)) {
    command = `${command} --no-wait`;
  }
  if (!/--json\b/u.test(command)) {
    command = `${command} --json`;
  }
  return command;
}

function parseEasJsonPayload(output: string): unknown {
  const text = output.trim();
  if (!text) return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    // EAS CLI may prepend warning/log lines containing brackets before the JSON block.
  }
  for (let index = text.length - 1; index >= 0; index -= 1) {
    const ch = text[index];
    if (ch !== "{" && ch !== "[") continue;
    try {
      return JSON.parse(text.slice(index)) as unknown;
    } catch {
      // Keep scanning backwards for the enclosing JSON start token.
    }
  }
  return undefined;
}

function recordAppIdentifier(
  entry: Record<string, unknown>,
): string | undefined {
  for (const key of ["appIdentifier", "applicationIdentifier"]) {
    if (typeof entry[key] === "string") return entry[key];
  }
  const metadata = entry["metadata"];
  if (metadata && typeof metadata === "object") {
    const record = metadata as Record<string, unknown>;
    for (const key of ["appIdentifier", "applicationIdentifier"]) {
      if (typeof record[key] === "string") return record[key];
    }
  }
  return undefined;
}

function parseEasBuild(output: string): {
  readonly appBuildVersion?: string;
  readonly appIdentifier?: string;
  readonly appVersion?: string;
  readonly artifactUrl?: string;
  readonly buildProfile?: string;
  readonly initiatingActor?: string;
  readonly error?: string;
  readonly gitCommitHash?: string;
  readonly id?: string;
  readonly platform?: string;
  readonly projectId?: string;
  readonly providerAccount?: string;
  readonly status?: string;
} {
  const parsed = parseEasJsonPayload(output);
  const entry = Array.isArray(parsed)
    ? (parsed[0] as Record<string, unknown> | undefined)
    : (parsed as Record<string, unknown> | undefined);
  if (!entry || typeof entry !== "object") return {};
  const artifacts =
    typeof entry["artifacts"] === "object" && entry["artifacts"] !== null
      ? (entry["artifacts"] as Record<string, unknown>)
      : {};
  const error =
    typeof entry["error"] === "object" && entry["error"] !== null
      ? (entry["error"] as Record<string, unknown>)
      : {};
  const metadata =
    typeof entry["metadata"] === "object" && entry["metadata"] !== null
      ? (entry["metadata"] as Record<string, unknown>)
      : {};
  const project =
    typeof entry["project"] === "object" && entry["project"] !== null
      ? (entry["project"] as Record<string, unknown>)
      : {};
  const ownerAccount =
    typeof project["ownerAccount"] === "object" &&
    project["ownerAccount"] !== null
      ? (project["ownerAccount"] as Record<string, unknown>)
      : {};
  const appVersion =
    typeof metadata["appVersion"] === "string"
      ? metadata["appVersion"]
      : typeof entry["appVersion"] === "string"
        ? entry["appVersion"]
        : undefined;
  const appBuildVersion =
    typeof metadata["appBuildVersion"] === "string"
      ? metadata["appBuildVersion"]
      : typeof entry["appBuildVersion"] === "string"
        ? entry["appBuildVersion"]
        : undefined;
  return {
    ...(appBuildVersion ? { appBuildVersion } : {}),
    ...(appVersion ? { appVersion } : {}),
    ...(typeof artifacts["buildUrl"] === "string"
      ? { artifactUrl: artifacts["buildUrl"] }
      : {}),
    ...(typeof recordAppIdentifier(entry) === "string"
      ? { appIdentifier: recordAppIdentifier(entry) }
      : {}),
    ...(typeof entry["gitCommitHash"] === "string"
      ? { gitCommitHash: entry["gitCommitHash"] }
      : typeof metadata["gitCommitHash"] === "string"
        ? { gitCommitHash: metadata["gitCommitHash"] }
        : {}),
    ...(typeof project["id"] === "string" ? { projectId: project["id"] } : {}),
    ...(typeof ownerAccount["name"] === "string"
      ? { providerAccount: ownerAccount["name"] }
      : {}),
    ...(typeof metadata["buildProfile"] === "string"
      ? { buildProfile: metadata["buildProfile"] }
      : typeof entry["buildProfile"] === "string"
        ? { buildProfile: entry["buildProfile"] }
        : {}),
    ...(typeof entry["email"] === "string"
      ? { initiatingActor: entry["email"] }
      : typeof entry["username"] === "string"
        ? { initiatingActor: entry["username"] }
        : typeof entry["initiatingActor"] === "object" &&
            entry["initiatingActor"] !== null
          ? {
              initiatingActor:
                typeof (entry["initiatingActor"] as Record<string, unknown>)[
                  "email"
                ] === "string"
                  ? String(
                      (entry["initiatingActor"] as Record<string, unknown>)[
                        "email"
                      ],
                    )
                  : typeof (
                        entry["initiatingActor"] as Record<string, unknown>
                      )["username"] === "string"
                    ? String(
                        (entry["initiatingActor"] as Record<string, unknown>)[
                          "username"
                        ],
                      )
                    : undefined,
            }
          : {}),
    ...(typeof error["message"] === "string"
      ? { error: error["message"] }
      : {}),
    ...(typeof entry["id"] === "string" ? { id: entry["id"] } : {}),
    ...(typeof entry["platform"] === "string"
      ? { platform: entry["platform"].toLowerCase() }
      : {}),
    ...(typeof entry["status"] === "string" ? { status: entry["status"] } : {}),
  };
}

function shellEscape(value: string): string {
  if (/^[A-Za-z0-9._:@/-]+$/u.test(value)) return value;
  return `'${value.replace(/'/gu, `'\\''`)}'`;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolveSleep) => {
    const timer = setTimeout(resolveSleep, ms);
    timer.unref?.();
  });
}

function defaultReleaseTrack(kind: string): string {
  if (kind === "google_play") return "internal";
  if (kind === "testflight") return "testflight";
  if (kind === "app_store_connect") return "app-store";
  return "local";
}

function uploadRolloutPercentage(
  destinationKind: string,
  track: string | undefined,
): number {
  if (destinationKind === "google_play" && track === "production") return 0;
  return 100;
}
