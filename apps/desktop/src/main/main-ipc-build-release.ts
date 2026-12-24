import { copyFile, lstat, readFile } from "node:fs/promises";
import { basename } from "node:path";
import { dialog, type BrowserWindow, type OpenDialogOptions } from "electron";

import type { MainIpcContext } from "./main-context.js";

const MAX_RELEASE_KEY_FILE_BYTES = 64 * 1024;

export interface SaveReleaseCredentialDeps {
  readonly getPrimaryWindow: () => BrowserWindow | undefined;
  readonly requireFounderRuntime: () => {
    saveReleaseCredential: (input: unknown) => unknown;
  };
  readonly requireNativeConfirmation: (
    title: string,
    message: string,
  ) => Promise<void>;
  readonly showOpenDialog?: typeof dialog.showOpenDialog;
  readonly readKeyFile?: (filePath: string) => Promise<string>;
}

/*
 * IPC for the Builds & Releases panel.
 *
 * Reads are authenticated like every other renderer read. Consequential
 * actions (running a build, uploading to a store) show a native confirmation
 * naming the exact project, version, commit, commands, artifact checksum, track
 * and cost before anything happens. The renderer never receives a credential.
 */

export function registerBuildReleaseIpc(ctx: MainIpcContext): void {
  const {
    getPrimaryWindow,
    requireFounderRuntime,
    requireNativeConfirmation,
    secureHandle,
  } = ctx;
  const runtime = () => requireFounderRuntime();

  secureHandle("teyrin:build-release:snapshot", "developer.read", (projectId) =>
    runtime().buildReleaseSnapshot(
      typeof projectId === "string" && projectId.trim() ? projectId : undefined,
    ),
  );
  secureHandle(
    "teyrin:build-release:discover",
    "developer.read",
    (workspaceId) =>
      runtime().discoverBuildProject(requireText(workspaceId, "workspace id")),
  );
  secureHandle(
    "teyrin:build-release:profile:create",
    "developer.configure",
    (input) => runtime().createReleaseProfile(requireRecord(input)),
  );
  secureHandle(
    "teyrin:build-release:profile:save",
    "developer.configure",
    (input) => runtime().saveReleaseProfile(input),
  );
  secureHandle(
    "teyrin:build-release:profile:remove",
    "developer.configure",
    (profileId) =>
      runtime().removeReleaseProfile(requireText(profileId, "profile id")),
  );
  secureHandle("teyrin:build-release:plan", "developer.read", (input) =>
    runtime().planProjectBuild(requireRecord(input)),
  );
  secureHandle(
    "teyrin:build-release:build:start",
    "developer.configure",
    async (input) => {
      const parsed = requireRecord(input) as {
        readonly profileId?: unknown;
        readonly workspaceId?: unknown;
        readonly request?: unknown;
        readonly destinationId?: unknown;
      };
      const profileId = requireText(parsed.profileId, "profile id");
      const workspaceId = requireText(parsed.workspaceId, "workspace id");
      const profile = runtime()
        .buildReleaseSnapshot()
        .profiles.find((candidate) => candidate.profileId === profileId);
      const frozenRevision = profile?.revision;
      const plan = runtime().planProjectBuild({
        profileId,
        request: parsed.request,
        workspaceId,
      }) as {
        readonly platform: string;
        readonly environment: string;
        readonly kind: string;
        readonly steps: readonly { readonly command: string }[];
        readonly estimatedCostUsdCents: number;
        readonly blockers: readonly { readonly detail: string }[];
        readonly planId: string;
      };
      if (plan.blockers.length > 0) {
        throw new TypeError(
          plan.blockers.map((blocker) => blocker.detail).join(" "),
        );
      }
      const maxAuthorisedCents = Math.max(
        plan.estimatedCostUsdCents,
        profile?.expenditureLimits.perBuildUsdCents ?? 0,
      );
      await requireNativeConfirmation(
        "Run this build?",
        [
          `Project: ${profile?.projectName ?? profileId} (rev ${frozenRevision ?? "?"})`,
          `Platform: ${plan.platform}`,
          `Build type: ${plan.kind}`,
          `Runs on: ${plan.environment}`,
          `Commands: ${plan.steps.map((step) => step.command).join(" && ") || "none"}`,
          `Expected cost: $${(plan.estimatedCostUsdCents / 100).toFixed(2)} (max authorised $${(maxAuthorisedCents / 100).toFixed(2)})`,
        ].join("\n"),
      );
      const window = getPrimaryWindow();
      return runtime().startProjectBuild(
        {
          ...parsed,
          expectedPlanId: plan.planId,
          ...(frozenRevision !== undefined
            ? { expectedProfileRevision: frozenRevision }
            : {}),
        },
        (event) => {
          if (window && !window.isDestroyed()) {
            window.webContents.send("teyrin:build-release:progress", event);
          }
        },
      );
    },
  );
  secureHandle(
    "teyrin:build-release:build:cancel",
    "developer.configure",
    (buildId) => runtime().cancelProjectBuild(requireText(buildId, "build id")),
  );
  secureHandle(
    "teyrin:build-release:operations:start",
    "developer.configure",
    async (input) => {
      const parsed = requireRecord(input) as {
        readonly profileId?: unknown;
        readonly workspaceId?: unknown;
        readonly request?: unknown;
      };
      const profileId = requireText(parsed.profileId, "profile id");
      const workspaceId = requireText(parsed.workspaceId, "workspace id");
      // Freeze profile revision BEFORE showing the owner confirmation dialog
      // so any concurrent profile edit invalidates the approval.
      const profile = runtime()
        .buildReleaseSnapshot()
        .profiles.find((candidate) => candidate.profileId === profileId);
      const frozenRevision = profile?.revision;
      const plan = runtime().planProjectBuild({
        profileId,
        request: parsed.request,
        workspaceId,
      }) as {
        readonly platform: string;
        readonly environment: string;
        readonly kind: string;
        readonly steps: readonly { readonly command: string }[];
        readonly estimatedCostUsdCents: number;
        readonly blockers: readonly { readonly detail: string }[];
        readonly planId: string;
      };
      if (plan.blockers.length > 0) {
        throw new TypeError(
          plan.blockers.map((blocker) => blocker.detail).join(" "),
        );
      }
      const maxAuthorisedCents = Math.max(
        plan.estimatedCostUsdCents,
        profile?.expenditureLimits.perBuildUsdCents ?? 0,
      );
      await requireNativeConfirmation(
        "Start this build?",
        [
          `Project: ${profile?.projectName ?? profileId} (rev ${frozenRevision ?? "?"})`,
          `Platform: ${plan.platform}`,
          `Build type: ${plan.kind}`,
          `Runs on: ${plan.environment}`,
          `Commands: ${plan.steps.map((step) => step.command).join(" && ") || "none"}`,
          `Expected cost: $${(plan.estimatedCostUsdCents / 100).toFixed(2)} (max authorised $${(maxAuthorisedCents / 100).toFixed(2)})`,
        ].join("\n"),
      );
      const window = getPrimaryWindow();
      return runtime().startProjectBuildOperation(
        {
          ...parsed,
          expectedPlanId: plan.planId,
          ...(frozenRevision !== undefined
            ? { expectedProfileRevision: frozenRevision }
            : {}),
        },
        (operation) => {
          if (window && !window.isDestroyed()) {
            window.webContents.send(
              "teyrin:build-release:operation",
              operation,
            );
          }
        },
      );
    },
  );
  secureHandle(
    "teyrin:build-release:operations:list",
    "developer.read",
    (projectId) =>
      runtime().listBuildOperations(
        typeof projectId === "string" && projectId.trim()
          ? projectId
          : undefined,
      ),
  );
  secureHandle(
    "teyrin:build-release:operations:get",
    "developer.read",
    (operationId) =>
      runtime().getBuildOperation(requireText(operationId, "operation id")),
  );
  secureHandle(
    "teyrin:build-release:operations:cancel",
    "developer.configure",
    (operationId) =>
      runtime().cancelBuildOperation(requireText(operationId, "operation id")),
  );
  secureHandle("teyrin:build-release:artifacts:list", "developer.read", () =>
    runtime().listBuildArtifacts(),
  );
  secureHandle(
    "teyrin:build-release:artifacts:remove",
    "developer.configure",
    async (artifactId) => {
      const id = requireText(artifactId, "artifact id");
      await requireNativeConfirmation(
        "Delete this build artifact?",
        `Artifact: ${id}\nThe stored bytes and checksum record will be removed. Release runs that reference it keep their history.`,
      );
      return runtime().deleteBuildArtifact(id);
    },
  );
  secureHandle(
    "teyrin:build-release:artifacts:download",
    "developer.read",
    async (artifactId) => {
      const id = requireText(artifactId, "artifact id");
      const download = runtime().getBuildArtifactDownload(id);
      if (!download) throw new TypeError("That build artifact is not stored.");
      const window = getPrimaryWindow();
      const options = {
        defaultPath: download.fileName,
        title: "Save build artifact",
      } as const;
      const result = window
        ? await dialog.showSaveDialog(window, options)
        : await dialog.showSaveDialog(options);
      if (result.canceled || !result.filePath) return { status: "cancelled" };
      await copyFile(download.path, result.filePath);
      return { path: result.filePath, status: "saved" };
    },
  );
  secureHandle(
    "teyrin:build-release:release:create",
    "developer.configure",
    (input) => runtime().createProjectRelease(requireRecord(input)),
  );
  secureHandle(
    "teyrin:build-release:release:prepare",
    "developer.read",
    (runId, purpose, rolloutPercentage) => {
      const normalizedPurpose: "halt_rollout" | "publish" | "upload" =
        purpose === "publish"
          ? "publish"
          : purpose === "halt_rollout"
            ? "halt_rollout"
            : "upload";
      const rollout =
        typeof rolloutPercentage === "number" &&
        Number.isInteger(rolloutPercentage) &&
        rolloutPercentage >= 1 &&
        rolloutPercentage <= 100
          ? rolloutPercentage
          : undefined;
      return runtime().prepareProjectReleaseApproval(
        requireText(runId, "run id"),
        normalizedPurpose,
        rollout !== undefined ? { rolloutPercentage: rollout } : undefined,
      );
    },
  );
  secureHandle(
    "teyrin:build-release:release:approve",
    "developer.configure",
    async (input) => {
      const parsed = requireRecord(input);
      const runId = requireText(parsed["runId"], "run id");
      const digest = requireText(parsed["digest"], "approval digest");
      const approval = (await runtime().prepareProjectReleaseApproval(
        runId,
      )) as {
        readonly approvalDigest: string;
        readonly fields: readonly {
          readonly label: string;
          readonly value: string;
        }[];
      };
      if (approval.approvalDigest !== digest) {
        throw new TypeError(
          "The approval does not match the release currently prepared. Review it again.",
        );
      }
      await requireNativeConfirmation(
        "Upload this build to the store?",
        approval.fields
          .map((field) => `${field.label}: ${field.value}`)
          .join("\n"),
      );
      return runtime().approveProjectRelease({
        approvalId: `approval_${Date.now().toString(36)}`,
        digest,
        runId,
      });
    },
  );
  secureHandle(
    "teyrin:build-release:release:publish",
    "developer.configure",
    async (input) => {
      const parsed = requireRecord(input);
      const runId = requireText(parsed["runId"], "run id");
      const digest = requireText(parsed["digest"], "publish digest");
      const userFraction =
        typeof parsed["userFraction"] === "number"
          ? parsed["userFraction"]
          : undefined;
      const rolloutPercentage =
        userFraction !== undefined && userFraction > 0 && userFraction < 1
          ? Math.round(userFraction * 100)
          : undefined;
      const approval = (await runtime().prepareProjectReleaseApproval(
        runId,
        "publish",
        rolloutPercentage !== undefined ? { rolloutPercentage } : undefined,
      )) as {
        readonly approvalDigest: string;
        readonly fields: readonly {
          readonly label: string;
          readonly value: string;
        }[];
      };
      if (approval.approvalDigest !== digest) {
        throw new TypeError(
          "The publish approval does not match the release currently prepared. Review it again.",
        );
      }
      await requireNativeConfirmation(
        "Submit this release to the store?",
        approval.fields
          .map((field) => `${field.label}: ${field.value}`)
          .join("\n"),
      );
      return runtime().publishProjectRelease({
        approvalId: `approval_publish_${Date.now().toString(36)}`,
        digest,
        runId,
        ...(userFraction !== undefined ? { userFraction } : {}),
      });
    },
  );
  secureHandle("teyrin:build-release:release:poll", "developer.read", (runId) =>
    runtime().pollProjectRelease(requireText(runId, "run id")),
  );
  secureHandle(
    "teyrin:build-release:release:cancel",
    "developer.configure",
    (runId) => runtime().cancelProjectRelease(requireText(runId, "run id")),
  );
  secureHandle(
    "teyrin:build-release:release:retry",
    "developer.configure",
    (runId) => runtime().retryProjectRelease(requireText(runId, "run id")),
  );
  secureHandle(
    "teyrin:build-release:credentials:status",
    "developer.read",
    () => runtime().getReleaseCredentialStatus(),
  );
  secureHandle(
    "teyrin:build-release:screenshots:list",
    "developer.read",
    (profileId) =>
      runtime().listProjectScreenshots(requireText(profileId, "profile id")),
  );
  secureHandle(
    "teyrin:build-release:regulatory:get",
    "developer.read",
    (projectId) =>
      runtime().getRegulatoryAnswers(requireText(projectId, "project id")),
  );
  secureHandle(
    "teyrin:build-release:regulatory:save",
    "developer.configure",
    (input) => runtime().saveRegulatoryAnswers(input),
  );
  secureHandle(
    "teyrin:build-release:metadata:fetch",
    "developer.read",
    (runId) => runtime().fetchStoreMetadata(requireText(runId, "run id")),
  );
  secureHandle(
    "teyrin:build-release:metadata:propose",
    "developer.read",
    (artifactId, locale) =>
      runtime().proposeReleaseMetadata(
        requireText(artifactId, "artifact id"),
        typeof locale === "string" ? locale : undefined,
      ),
  );
  secureHandle(
    "teyrin:build-release:readiness",
    "developer.read",
    (artifactId, screenshots) =>
      runtime().releaseReadiness(
        requireText(artifactId, "artifact id"),
        Array.isArray(screenshots)
          ? screenshots.filter(
              (entry): entry is string => typeof entry === "string",
            )
          : [],
      ),
  );
  secureHandle(
    "teyrin:build-release:credentials:save",
    "developer.configure",
    (input) => saveReleaseCredentialFromPicker(ctx, input),
  );
  secureHandle(
    "teyrin:build-release:credentials:remove",
    "developer.configure",
    (provider) => runtime().removeReleaseCredential(provider),
  );
}

async function readReleaseKeyFile(filePath: string): Promise<string> {
  const info = await lstat(filePath);
  if (info.isSymbolicLink() || !info.isFile()) {
    throw new TypeError("Choose a regular key file, not a link or folder.");
  }
  if (info.size > MAX_RELEASE_KEY_FILE_BYTES) {
    throw new TypeError("The selected key file is too large (max 64 KB).");
  }
  return readFile(filePath, "utf8");
}

/**
 * Rejects any private key material arriving from the renderer over IPC and
 * instead opens a native main-process file picker + confirmation dialog so
 * Apple `.p8` and Google Play private keys never cross renderer-to-main IPC.
 */
export async function saveReleaseCredentialFromPicker(
  deps: SaveReleaseCredentialDeps,
  input: unknown,
): Promise<unknown> {
  const record = requireRecord(input);
  for (const forbidden of [
    "filePath",
    "path",
    "privateKey",
    "privateKeyPem",
    "private_key",
  ]) {
    if (forbidden in record) {
      throw new TypeError(
        "Private keys must be selected in Teyrin's native file picker and never passed through the renderer.",
      );
    }
  }
  const provider = record["provider"];
  if (provider !== "google_play" && provider !== "app_store_connect") {
    throw new TypeError("Unsupported release credential provider.");
  }
  const allowedProjectIds = Array.isArray(record["allowedProjectIds"])
    ? record["allowedProjectIds"].filter(
        (entry): entry is string =>
          typeof entry === "string" && entry.trim().length > 0,
      )
    : undefined;
  const openDialog = deps.showOpenDialog ?? dialog.showOpenDialog.bind(dialog);
  const readKey = deps.readKeyFile ?? readReleaseKeyFile;
  const window = deps.getPrimaryWindow();

  if (provider === "google_play") {
    const rawEmail = record["clientEmail"];
    const formEmail =
      typeof rawEmail === "string" && rawEmail.trim().length > 0
        ? requireText(rawEmail, "client email")
        : undefined;
    const dialogOptions: OpenDialogOptions = {
      filters: [
        { extensions: ["json", "pem", "key"], name: "Google Play key" },
      ],
      properties: ["openFile"],
      title: "Select Google Play service account key",
    };
    const picked = window
      ? await openDialog(window, dialogOptions)
      : await openDialog(dialogOptions);
    if (picked.canceled || picked.filePaths.length === 0) {
      return { cancelled: true } as const;
    }
    const chosenPath = picked.filePaths[0]!;
    const rawText = await readKey(chosenPath);
    let clientEmail = formEmail;
    let privateKeyPem = rawText;
    if (
      chosenPath.toLowerCase().endsWith(".json") ||
      rawText.trimStart().startsWith("{")
    ) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawText);
      } catch {
        throw new TypeError("The selected Google Play JSON key is invalid.");
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new TypeError("The selected Google Play JSON key is invalid.");
      }
      const json = parsed as Record<string, unknown>;
      if (
        typeof json["private_key"] !== "string" ||
        !json["private_key"].trim()
      ) {
        throw new TypeError(
          "The selected JSON file does not contain a private_key field.",
        );
      }
      privateKeyPem = json["private_key"];
      const jsonEmail =
        typeof json["client_email"] === "string" && json["client_email"].trim()
          ? json["client_email"].trim()
          : undefined;
      if (
        formEmail &&
        jsonEmail &&
        formEmail.toLowerCase() !== jsonEmail.toLowerCase()
      ) {
        throw new TypeError(
          "The client email does not match the client_email in the selected JSON key file.",
        );
      }
      clientEmail = formEmail ?? jsonEmail;
    }
    if (!clientEmail) {
      throw new TypeError(
        "Enter the Google Play service-account email or choose a JSON key file that includes client_email.",
      );
    }
    await deps.requireNativeConfirmation(
      "Save Google Play credential?",
      [
        `Client email: ${clientEmail}`,
        `Key file: ${basename(chosenPath)}`,
        "The private key will be encrypted in main-process secure storage and never shown to the renderer or a model.",
      ].join("\n"),
    );
    return deps.requireFounderRuntime().saveReleaseCredential({
      ...(allowedProjectIds ? { allowedProjectIds } : {}),
      clientEmail,
      privateKeyPem,
      provider: "google_play",
    });
  }

  const issuerId = requireText(
    record["issuerId"],
    "App Store Connect issuer id",
  );
  const keyId = requireText(record["keyId"], "App Store Connect key id");
  const dialogOptions: OpenDialogOptions = {
    filters: [{ extensions: ["p8", "pem"], name: "App Store Connect key" }],
    properties: ["openFile"],
    title: "Select App Store Connect API key (.p8)",
  };
  const picked = window
    ? await openDialog(window, dialogOptions)
    : await openDialog(dialogOptions);
  if (picked.canceled || picked.filePaths.length === 0) {
    return { cancelled: true } as const;
  }
  const chosenPath = picked.filePaths[0]!;
  const privateKeyPem = await readKey(chosenPath);
  await deps.requireNativeConfirmation(
    "Save App Store Connect credential?",
    [
      `Issuer ID: ${issuerId}`,
      `Key ID: ${keyId}`,
      `Key file: ${basename(chosenPath)}`,
      "The private key will be encrypted in main-process secure storage and never shown to the renderer or a model.",
    ].join("\n"),
  );
  return deps.requireFounderRuntime().saveReleaseCredential({
    ...(allowedProjectIds ? { allowedProjectIds } : {}),
    issuerId,
    keyId,
    privateKeyPem,
    provider: "app_store_connect",
  });
}

function requireText(value: unknown, label: string): string {
  if (typeof value !== "string" || !value.trim() || value.length > 500) {
    throw new TypeError(`A ${label} is required.`);
  }
  return value.trim();
}

function requireRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TypeError("The build or release payload is invalid.");
  }
  return value as Record<string, unknown>;
}
