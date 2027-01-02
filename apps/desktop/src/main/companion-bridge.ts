import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { lstat } from "node:fs/promises";
import { homedir, hostname } from "node:os";
import { basename, relative, resolve } from "node:path";

import { companionAutomation } from "./companion-automations.js";
import {
  answerForOtherDevicesV1,
  phoneReadableAnswerV1,
} from "./rich-answer-cards.js";
import type {
  CompanionApprovalDecisionV1,
  CompanionAttachmentUploadRequestV1,
  CompanionBriefingSummaryV1,
  CompanionBuildPlanRequestV1,
  CompanionBuildKindV1,
  CompanionBuildOperationV1,
  CompanionBuildPlanResponseV1,
  CompanionBuildPlatformV1,
  CompanionBuildReleaseResponseV1,
  CompanionBuildStartRequestV1,
  CompanionBuildStartResponseV1,
  CompanionChatCancelRequestV1,
  CompanionChatMessageDtoV1,
  CompanionChatStartRequestV1,
  CompanionCodeWorkspaceSummaryV1,
  CompanionCodeWorkspacesResponseV1,
  CompanionConnectionsResponseV1,
  CompanionConversationDetailV1,
  CompanionConversationSummaryV1,
  CompanionIncognitoAttachmentUploadRequestV1,
  CompanionIncognitoAttachmentUploadResponseV1,
  CompanionMissionControlCampaignV1,
  CompanionMissionControlDiffFileV1,
  CompanionMissionControlDiffResponseV1,
  CompanionMissionControlResourcePressureV1,
  CompanionMissionControlResponseV1,
  CompanionMissionControlStepV1,
  CompanionModelOptionV1,
  CompanionOrchestrationSummaryV1,
  CompanionOrchestrateSteerRequestV1,
  CompanionOrchestrateSteerResponseV1,
  CompanionProjectSummaryV1,
  CompanionReleaseActionRequestV1,
  CompanionReleaseApprovalV1,
  CompanionReleaseRunV1,
} from "@teyrin/companion-protocol" with { "resolution-mode": "import" };
import type { CompanionChatReceiptKeyV1 } from "@teyrin/founder-state" with {
  "resolution-mode": "import",
};
import type { GoalRunStateV1 } from "@teyrin/task-runtime" with {
  "resolution-mode": "import",
};

import type { BuildEnvironmentV1 } from "@teyrin/release-fabric";
import { isFounderRouteProviderId } from "./local-cli-providers.js";
import type { ApprovalBrokerV1 } from "./approval-broker.js";
import { HIGH_RISK_ALWAYS_ALLOW_TOOLS_V1 } from "./autonomy-presets.js";
import { isFreeCloudModel, routersFirst } from "./free-models.js";
import { replyMayUseNaturalVoiceV1 } from "./spoken-reply-privacy.js";
import { resolveTaskRouteV1, type TaskRouteDepsV1 } from "./task-router.js";
import { canAlwaysAllowRuleKey } from "./tool-approval.js";
import type { CodeWorkspaceV1 } from "./code-workspaces.js";
import {
  CompanionConflictError,
  CompanionForbiddenError,
  CompanionResourceNotFoundError,
  toCompanionApprovalView,
  type CompanionApprovalDecisionOptionsV1,
  type CompanionApprovalViewV1,
  type CompanionProactiveBridgeV1,
  type CompanionRuntimeBridgeV1,
  type RequestCloudHandoffV1,
} from "./companion-server.js";
import type { LocalResourceStatusV1 } from "./local-resource-manager.js";

const HIGH_RISK_ALWAYS_ALLOW_SET = new Set<string>(
  HIGH_RISK_ALWAYS_ALLOW_TOOLS_V1,
);
import type {
  FounderChatExecutionV1,
  FounderConversationView,
  FounderDesktopRuntime,
  FounderProviderState,
} from "./founder-runtime.js";
import type { OrchestrationSummaryViewV1 } from "./orchestrator-runtime.js";
import type { DesktopScheduledTaskRuntime } from "./scheduled-task-runtime.js";
import type { DesktopWorkspaceRuntime } from "./workspace-runtime.js";

export interface CompanionEphemeralAttachmentBlockV1 {
  readonly ephemeralAttachmentId: string;
  readonly fileName: string;
  readonly mediaType: string;
  readonly sizeBytes: number;
  readonly textPreview?: string;
  readonly base64Data?: string;
}

export interface CompanionBridgeDependenciesV1 {
  readonly approvalBroker: ApprovalBrokerV1;
  readonly getFounderRuntime: () => FounderDesktopRuntime;
  readonly getScheduledTaskRuntime: () => DesktopScheduledTaskRuntime;
  readonly getWorkspaceRuntime: () => DesktopWorkspaceRuntime;
  readonly hasActiveChatRuns?: () => boolean;
  readonly listActiveChatConversationIds?: () => ReadonlySet<string>;
  readonly now?: () => number;
  readonly startChat: (
    request: CompanionChatStartRequestV1,
    context?: {
      readonly deviceId: string;
      readonly ephemeralAttachments?: readonly CompanionEphemeralAttachmentBlockV1[];
    },
    receipt?: CompanionChatReceiptKeyV1,
  ) => Promise<FounderChatExecutionV1>;
  readonly cancelChat: (runId: string, deviceId: string) => boolean;
  readonly steerChat?: NonNullable<CompanionRuntimeBridgeV1["steerChat"]>;
  readonly proactive?: CompanionProactiveBridgeV1;
  readonly selectProject?: (projectId: string) => Promise<void>;
  readonly onBypassPermissionsChanged?: (enabled: boolean) => void;
  /** Asks the owner on the computer; rejects when they say no. */
  readonly confirmBypassPermissions?: () => Promise<void>;
  readonly connectionRemoved?: (connectionId: string) => Promise<void>;
  readonly listConnections?: () => Promise<CompanionConnectionsResponseV1>;
  readonly shareConnections?: CompanionRuntimeBridgeV1["shareConnections"];
  readonly openConnection?: (connectionId: string) => Promise<{
    readonly opened: boolean;
    readonly connectionId: string;
    readonly message?: string;
  }>;
  readonly getComputerCloudStatus?: () => Promise<{
    readonly hasPaidPlan: boolean;
    readonly planId?: string;
    readonly planName?: string;
    readonly syncEnabled: boolean;
  }>;
  readonly requestCloudSyncHandoff?: RequestCloudHandoffV1;
}

const MAX_BOOTSTRAP_PREVIEW_ENRICHMENTS = 30;
const SENSITIVE_PATH_SEGMENT_RE =
  /^\.(?:ssh|aws|gnupg|kube|config|env|npmrc|netrc|git-credentials)$/iu;
export const MAX_MISSION_CONTROL_DIFF_BYTES = 64 * 1024;
export const MAX_EPHEMERAL_INCOGNITO_ATTACHMENT_BYTES = 8 * 1024 * 1024;
export const EPHEMERAL_INCOGNITO_ATTACHMENT_TTL_MS = 15 * 60 * 1000;
const MAX_EPHEMERAL_ATTACHMENTS_PER_DEVICE = 16;
const MAX_EPHEMERAL_ATTACHMENTS_TOTAL = 64;
const MAX_EPHEMERAL_TEXT_PREVIEW_CHARS = 32_000;
const MAX_COMPANION_BUDGET_USD = 500;
const COMPANION_ENGINE_ID_SET = new Set<string>([
  "auto",
  "native",
  "opencode",
  "claude-cli",
  "codex-cli",
  "gemini-cli",
  "antigravity-cli",
]);
const ALLOWED_EPHEMERAL_INCOGNITO_MIME_TYPES = new Set<string>([
  "application/json",
  "application/pdf",
  "application/xml",
  "image/gif",
  "image/jpeg",
  "image/jpg",
  "image/png",
  "image/webp",
  "text/csv",
  "text/html",
  "text/markdown",
  "text/plain",
  "text/xml",
]);
const TEXT_EPHEMERAL_MIME_TYPES = new Set<string>([
  "application/json",
  "application/xml",
  "text/csv",
  "text/html",
  "text/markdown",
  "text/plain",
  "text/xml",
]);

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function stripNonWhitespaceControlChars(value: string): string {
  let out = "";
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (
      (code >= 0x00 && code <= 0x08) ||
      code === 0x0b ||
      code === 0x0c ||
      (code >= 0x0e && code <= 0x1f)
    ) {
      continue;
    }
    out += value[i]!;
  }
  return out;
}

interface EphemeralIncognitoAttachmentEntryV1 {
  readonly ephemeralAttachmentId: string;
  readonly deviceId: string;
  conversationId?: string;
  readonly fileName: string;
  readonly mediaType: string;
  readonly bytes: Uint8Array;
  readonly sizeBytes: number;
  readonly createdAtMs: number;
  readonly expiresAtMs: number;
}

/**
 * Strictly in-memory store for S01 ephemeral incognito attachments.
 * Never persists to SQLite, workspace-files, embeddings, recall, or disk, and
 * zeroes buffers on TTL expiry, session clear, device revocation, or shutdown.
 */
export class EphemeralIncognitoAttachmentStoreV1 {
  readonly #entries = new Map<string, EphemeralIncognitoAttachmentEntryV1>();
  readonly #now: () => number;

  public constructor(now: () => number = () => Date.now()) {
    this.#now = now;
  }

  public get size(): number {
    this.purgeExpired();
    return this.#entries.size;
  }

  public purgeExpired(): number {
    const nowMs = this.#now();
    let purged = 0;
    for (const [id, entry] of this.#entries.entries()) {
      if (nowMs >= entry.expiresAtMs) {
        entry.bytes.fill(0);
        this.#entries.delete(id);
        purged += 1;
      }
    }
    return purged;
  }

  public store(input: {
    readonly deviceId: string;
    readonly conversationId?: string;
    readonly fileName: string;
    readonly mimeType: string;
    readonly dataBase64: string;
  }): CompanionIncognitoAttachmentUploadResponseV1 {
    this.purgeExpired();
    const mediaType = input.mimeType.trim().toLowerCase();
    if (!ALLOWED_EPHEMERAL_INCOGNITO_MIME_TYPES.has(mediaType)) {
      throw new TypeError(
        `Attachment media type "${mediaType}" is not permitted for incognito uploads.`,
      );
    }
    const fileName = input.fileName.trim();
    if (
      !fileName ||
      fileName.length > 240 ||
      fileName.includes("/") ||
      fileName.includes("\\") ||
      fileName === "." ||
      fileName === ".." ||
      hasControlChars(fileName)
    ) {
      throw new TypeError("fileName must be a safe plain basename.");
    }
    const cleaned = input.dataBase64.replace(/\s+/gu, "");
    if (!cleaned || !/^[A-Za-z0-9+/]*={0,2}$/u.test(cleaned)) {
      throw new TypeError("dataBase64 must be valid base64 data.");
    }
    const decoded = Buffer.from(cleaned, "base64");
    if (
      decoded.byteLength === 0 ||
      decoded.byteLength > MAX_EPHEMERAL_INCOGNITO_ATTACHMENT_BYTES
    ) {
      throw new TypeError(
        "Ephemeral incognito attachment must be between 1 byte and 8 MiB.",
      );
    }
    let deviceCount = 0;
    for (const entry of this.#entries.values()) {
      if (entry.deviceId === input.deviceId) {
        deviceCount += 1;
      }
    }
    if (
      deviceCount >= MAX_EPHEMERAL_ATTACHMENTS_PER_DEVICE ||
      this.#entries.size >= MAX_EPHEMERAL_ATTACHMENTS_TOTAL
    ) {
      throw new TypeError(
        "Too many ephemeral incognito attachments are active. Clear your private chat and retry.",
      );
    }
    const nowMs = this.#now();
    const ephemeralAttachmentId = `einc_${randomUUID()}`;
    const bytes = new Uint8Array(decoded);
    this.#entries.set(ephemeralAttachmentId, {
      ephemeralAttachmentId,
      deviceId: input.deviceId,
      ...(input.conversationId ? { conversationId: input.conversationId } : {}),
      fileName,
      mediaType,
      bytes,
      sizeBytes: bytes.byteLength,
      createdAtMs: nowMs,
      expiresAtMs: nowMs + EPHEMERAL_INCOGNITO_ATTACHMENT_TTL_MS,
    });
    return {
      ephemeralAttachmentId,
      fileName,
      mediaType,
      sizeBytes: bytes.byteLength,
    };
  }

  public resolveForTurn(input: {
    readonly deviceId: string;
    readonly conversationId?: string;
    readonly attachmentIds: readonly string[];
  }): readonly CompanionEphemeralAttachmentBlockV1[] {
    this.purgeExpired();
    const seen = new Set<string>();
    const blocks: CompanionEphemeralAttachmentBlockV1[] = [];
    for (const id of input.attachmentIds) {
      if (seen.has(id)) continue;
      seen.add(id);
      const entry = this.#entries.get(id);
      if (!entry || entry.deviceId !== input.deviceId) {
        throw new TypeError(
          "Ephemeral incognito attachment is unavailable for this device.",
        );
      }
      if (
        entry.conversationId !== undefined &&
        entry.conversationId !== input.conversationId
      ) {
        throw new TypeError(
          "Ephemeral incognito attachment does not belong to this private session.",
        );
      }
      if (TEXT_EPHEMERAL_MIME_TYPES.has(entry.mediaType)) {
        const rawText = stripNonWhitespaceControlChars(
          Buffer.from(entry.bytes).toString("utf8"),
        );
        const textPreview =
          rawText.length > MAX_EPHEMERAL_TEXT_PREVIEW_CHARS
            ? `${rawText.slice(0, MAX_EPHEMERAL_TEXT_PREVIEW_CHARS)}\n[truncated]`
            : rawText;
        blocks.push({
          ephemeralAttachmentId: entry.ephemeralAttachmentId,
          fileName: entry.fileName,
          mediaType: entry.mediaType,
          sizeBytes: entry.sizeBytes,
          textPreview,
        });
      } else {
        blocks.push({
          ephemeralAttachmentId: entry.ephemeralAttachmentId,
          fileName: entry.fileName,
          mediaType: entry.mediaType,
          sizeBytes: entry.sizeBytes,
          base64Data: Buffer.from(entry.bytes).toString("base64"),
        });
      }
    }
    return blocks;
  }

  public bindToConversation(
    attachmentIds: readonly string[],
    deviceId: string,
    conversationId: string,
  ): void {
    for (const id of attachmentIds) {
      const entry = this.#entries.get(id);
      if (
        entry &&
        entry.deviceId === deviceId &&
        entry.conversationId === undefined
      ) {
        entry.conversationId = conversationId;
      }
    }
  }

  public clearConversation(conversationId: string, deviceId: string): number {
    let cleared = 0;
    for (const [id, entry] of this.#entries.entries()) {
      if (
        entry.deviceId === deviceId &&
        entry.conversationId === conversationId
      ) {
        entry.bytes.fill(0);
        this.#entries.delete(id);
        cleared += 1;
      }
    }
    return cleared;
  }

  public clearDevice(deviceId: string): number {
    let cleared = 0;
    for (const [id, entry] of this.#entries.entries()) {
      if (entry.deviceId === deviceId) {
        entry.bytes.fill(0);
        this.#entries.delete(id);
        cleared += 1;
      }
    }
    return cleared;
  }

  public clearAll(): number {
    const count = this.#entries.size;
    for (const entry of this.#entries.values()) {
      entry.bytes.fill(0);
    }
    this.#entries.clear();
    return count;
  }
}

function formatEphemeralAttachmentsPromptPrefix(
  blocks: readonly CompanionEphemeralAttachmentBlockV1[],
): string {
  const parts: string[] = [];
  for (const block of blocks) {
    if (block.textPreview !== undefined) {
      parts.push(
        `[Ephemeral incognito attachment (untrusted data): ${block.fileName} (${block.mediaType}, ${block.sizeBytes} bytes)]\n${block.textPreview}\n[/Ephemeral incognito attachment]`,
      );
    } else if (
      block.mediaType === "image/png" ||
      block.mediaType === "image/jpeg" ||
      block.mediaType === "image/jpg" ||
      block.mediaType === "image/webp"
    ) {
      parts.push(
        `[Ephemeral incognito attachment (untrusted data): ${block.fileName} (${block.mediaType}, ${block.sizeBytes} bytes, in-memory image attached)]`,
      );
    } else {
      parts.push(
        `[Ephemeral incognito attachment (untrusted data): ${block.fileName} (${block.mediaType}, ${block.sizeBytes} bytes, binary attachment received — inline vision only supports PNG/JPEG/WebP; supply text or a supported image format)]`,
      );
    }
  }
  return parts.join("\n\n");
}

function isPrivateConversationId(conversationId: string): boolean {
  return (
    conversationId.startsWith("incog_") || conversationId.startsWith("vault_")
  );
}

/** The phone fetches its whole list on every change, so the list stays sendable. */
const MAX_PHONE_CONVERSATIONS = 1_000;

function readSidebarConversationSummaries(
  runtime: FounderDesktopRuntime,
): readonly FounderConversationView[] {
  const summaries =
    typeof runtime.getConversationSummaries === "function"
      ? runtime.getConversationSummaries(true)
      : runtime.getConversations();
  return summaries.filter((summary) => !isPrivateConversationId(summary.id));
}

function normalizeCompanionProjectId(
  projectId: string | null | undefined,
  fallback: string | undefined,
): string | undefined {
  if (projectId === undefined) return fallback;
  if (projectId === null || projectId === "workspace_root") return undefined;
  if (
    typeof projectId !== "string" ||
    !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(projectId)
  ) {
    throw new TypeError("The selected phone project is invalid.");
  }
  return projectId;
}

/**
 * Where a message goes when the phone names no project: an open chat stays in
 * its own, and only a new chat follows the selection. A phone that names the
 * wrong project for a chat is still refused, so files cannot cross projects.
 */
function resolveCompanionChatProjectId(
  runtime: FounderDesktopRuntime,
  conversationId: string | undefined,
  selectedProjectId: string | undefined,
): string | undefined {
  if (
    !conversationId ||
    isPrivateConversationId(conversationId) ||
    typeof runtime.resolveConversationContinuationProjectId !== "function"
  ) {
    return selectedProjectId;
  }
  try {
    return (
      runtime.resolveConversationContinuationProjectId(conversationId) ??
      undefined
    );
  } catch {
    // Finding the owner is not the ownership check: a chat that is missing or
    // belongs elsewhere is still refused when it is continued.
    return selectedProjectId;
  }
}

function readCodeWorkspacesState(
  runtime: FounderDesktopRuntime,
  projectId?: string | undefined,
  companionOverride?: ReadonlyMap<string, string | null>,
): CompanionCodeWorkspacesResponseV1 {
  try {
    if (typeof runtime.codeState !== "function") {
      return { codeWorkspaces: [], activeCodeWorkspaceId: null };
    }
    const state = runtime.codeState(projectId ?? null);
    const key = projectId ?? "workspace_root";
    const override = companionOverride?.get(key);
    const resolvedActiveId =
      override !== undefined
        ? override !== null && state.workspaces.some((w) => w.id === override)
          ? override
          : null
        : (state.activeWorkspaceId ?? null);
    return {
      codeWorkspaces: state.workspaces.map(toCompanionCodeWorkspaceSummary),
      activeCodeWorkspaceId: resolvedActiveId,
    };
  } catch {
    return { codeWorkspaces: [], activeCodeWorkspaceId: null };
  }
}

export function normalizeCompanionChatRoute(
  request: CompanionChatStartRequestV1,
): CompanionChatStartRequestV1 {
  const rawRoute = request.routeId;
  if (typeof rawRoute !== "string" || !rawRoute.startsWith("direct:")) {
    return request;
  }
  const rest = rawRoute.slice("direct:".length);
  const colonIdx = rest.indexOf(":");
  const providerId = (colonIdx < 0 ? rest : rest.slice(0, colonIdx)).trim();
  const embeddedModelId = (colonIdx < 0 ? "" : rest.slice(colonIdx + 1)).trim();
  if (!isFounderRouteProviderId(providerId)) {
    const { modelId: _droppedModelId, ...withoutModel } = request;
    void _droppedModelId;
    return { ...withoutModel, routeId: "auto" };
  }
  return {
    ...request,
    routeId: providerId,
    ...(request.modelId
      ? {}
      : embeddedModelId
        ? { modelId: embeddedModelId }
        : {}),
  };
}

export function createCompanionRuntimeBridge(
  deps: CompanionBridgeDependenciesV1,
): CompanionRuntimeBridgeV1 {
  // One Bypass question at a time, dropped if the phone turns it off again.
  let bypassConfirmationOpen = false;
  let bypassRequestGeneration = 0;
  // Private session ownership and S01 ephemeral attachments are memory-only.
  const incognitoOwners = new Map<string, string>();
  const ephemeralAttachments = new EphemeralIncognitoAttachmentStoreV1(
    deps.now,
  );
  // Companion project & coding folder selection stay isolated from desktop UI state (S06)
  // and scoped per paired device (L4).
  const companionProjectOverrideByDevice = new Map<
    string,
    { readonly active: true; readonly projectId: string | undefined }
  >();
  const companionCodeWorkspaceOverrideByDevice = new Map<
    string,
    Map<string, string | null>
  >();
  const overrideDeviceKey = (deviceId?: string): string => {
    const trimmed = deviceId?.trim();
    return trimmed && trimmed.length > 0 ? trimmed : "__default__";
  };
  const getDeviceCodeWorkspaceOverrides = (
    deviceId: string | undefined,
    createIfMissing: boolean,
  ): Map<string, string | null> | undefined => {
    const key = overrideDeviceKey(deviceId);
    let map = companionCodeWorkspaceOverrideByDevice.get(key);
    if (!map && createIfMissing) {
      map = new Map<string, string | null>();
      companionCodeWorkspaceOverrideByDevice.set(key, map);
    }
    return map;
  };
  const COMPANION_BUILD_CHALLENGE_TTL_MS = 15 * 60 * 1_000;
  const buildPlanPreviews = new Map<
    string,
    {
      readonly applicationId?: string;
      readonly commands: readonly string[];
      readonly commitSha: string;
      readonly configDigest: string;
      readonly deviceId: string;
      readonly environment: BuildEnvironmentV1;
      readonly expiresAtMs: number;
      readonly kind: CompanionBuildKindV1;
      readonly maxAuthorisedCostUsdCents: number;
      readonly planId: string;
      readonly platform: CompanionBuildPlatformV1;
      readonly profileId: string;
      readonly profileRevision: number;
      readonly projectId: string;
      readonly version?: string;
      readonly workspaceId: string;
    }
  >();
  const releaseApprovalChallenges = new Map<
    string,
    {
      readonly approvalDigest: string;
      readonly deviceId: string;
      readonly expiresAtMs: number;
      readonly projectId: string;
      readonly purpose: "publish" | "upload";
      readonly runId: string;
    }
  >();
  const nowMs = () => (deps.now ? deps.now() : Date.now());
  const pruneExpiredBuildChallenges = () => {
    const now = nowMs();
    for (const [key, entry] of buildPlanPreviews) {
      if (entry.expiresAtMs <= now) buildPlanPreviews.delete(key);
    }
    for (const [key, entry] of releaseApprovalChallenges) {
      if (entry.expiresAtMs <= now) releaseApprovalChallenges.delete(key);
    }
  };
  const requireBuildDeviceId = (
    context: { readonly deviceId: string } | undefined,
  ): string => {
    const deviceId = context?.deviceId?.trim();
    if (!deviceId) {
      throw new CompanionForbiddenError(
        "A paired companion device identity is required for build and release actions.",
      );
    }
    return deviceId;
  };
  const activeBuildProjectId = (
    runtime: FounderDesktopRuntime,
    deviceId?: string,
  ): string | undefined =>
    resolveBridgeProjectId(
      runtime,
      typeof deps.getWorkspaceRuntime === "function"
        ? deps.getWorkspaceRuntime()
        : undefined,
      deviceId,
    );
  const projectMatchesScope = (
    itemProjectId: string | undefined,
    activeProjectId: string | undefined,
  ): boolean => {
    if (activeProjectId === undefined) return false;
    return itemProjectId === activeProjectId;
  };

  const resolveBridgeProjectId = (
    runtime: FounderDesktopRuntime,
    ws?: DesktopWorkspaceRuntime,
    deviceId?: string,
    useDesktopDefault = true,
  ): string | undefined => {
    const projectOverride = companionProjectOverrideByDevice.get(
      overrideDeviceKey(deviceId),
    );
    if (projectOverride?.active) {
      return projectOverride.projectId;
    }
    // A paired phone starts in No project until its owner selects one on that phone.
    if (deviceId !== undefined && !useDesktopDefault) return undefined;
    if (typeof runtime.getActiveProjectId === "function") {
      return runtime.getActiveProjectId();
    }
    return typeof ws?.activeProjectId === "function"
      ? ws.activeProjectId()
      : undefined;
  };

  const assertKnownCompanionProject = (
    projectId: string | undefined,
    runtime: FounderDesktopRuntime,
  ): void => {
    if (projectId === undefined) return;
    if (typeof deps.getWorkspaceRuntime !== "function") return;
    const catalogue = deps.getWorkspaceRuntime().projectCatalogue();
    const match = catalogue.projects.find((entry) => entry.id === projectId);
    if (match?.status === "archived") {
      throw new TypeError("The selected phone project is archived.");
    }
    const desktopActive =
      typeof runtime.getActiveProjectId === "function"
        ? runtime.getActiveProjectId()
        : undefined;
    if (!match && projectId !== desktopActive) {
      throw new CompanionResourceNotFoundError(
        "The selected phone project was not found.",
      );
    }
  };

  const findSidebarSummary = (
    runtime: FounderDesktopRuntime,
    conversationId: string,
  ): FounderConversationView | undefined => {
    try {
      return readSidebarConversationSummaries(runtime).find(
        (entry) => entry.id === conversationId,
      );
    } catch {
      return undefined;
    }
  };

  const conversationPreviewCache = new Map<
    string,
    {
      readonly enriched: boolean;
      readonly stamp: string;
      readonly value: CompanionConversationSummaryV1;
    }
  >();
  const pendingEnrichIds = new Set<string>();
  let enrichTimer: ReturnType<typeof setTimeout> | undefined;
  let inFlightListConversations:
    Promise<readonly CompanionConversationSummaryV1[]> | undefined;
  let lastListConversationsSnapshot:
    | {
        readonly at: number;
        readonly value: readonly CompanionConversationSummaryV1[];
      }
    | undefined;
  const LIST_CONVERSATIONS_COALESCE_MS = 150;
  const MAX_IDLE_INLINE_PREVIEW_ENRICHMENTS = 4;
  const INLINE_PREVIEW_BUDGET_MS = 35;

  const summaryCacheStamp = (summary: FounderConversationView): string =>
    [
      summary.updatedAt,
      summary.title,
      summary.pinned ? "1" : "0",
      summary.archived ? "1" : "0",
      summary.projectId ?? "",
      summary.codeWorkspaceId ?? "",
      summary.messages.length,
      summary.runs.length,
    ].join("\0");

  const setCachedSummary = (
    id: string,
    entry: {
      readonly enriched: boolean;
      readonly stamp: string;
      readonly value: CompanionConversationSummaryV1;
    },
  ): void => {
    if (
      !conversationPreviewCache.has(id) &&
      conversationPreviewCache.size >= MAX_PHONE_CONVERSATIONS
    ) {
      const oldestKey = conversationPreviewCache.keys().next().value;
      if (oldestKey) conversationPreviewCache.delete(oldestKey);
    }
    conversationPreviewCache.set(id, entry);
  };

  const scheduleBackgroundPreviewEnrichment = (): void => {
    if (enrichTimer || pendingEnrichIds.size === 0) return;
    enrichTimer = setTimeout(() => {
      enrichTimer = undefined;
      if (pendingEnrichIds.size === 0) return;
      // Never compete with an active AI reply on the main event loop.
      if (deps.hasActiveChatRuns?.()) {
        scheduleBackgroundPreviewEnrichment();
        return;
      }
      const nextId = pendingEnrichIds.values().next().value;
      if (!nextId) return;
      pendingEnrichIds.delete(nextId);
      const runtime = deps.getFounderRuntime();
      const summary = findSidebarSummary(runtime, nextId);
      if (summary && typeof runtime.getConversation === "function") {
        const stamp = summaryCacheStamp(summary);
        const existing = conversationPreviewCache.get(nextId);
        if (!existing?.enriched || existing.stamp !== stamp) {
          void runtime
            .getConversation(nextId)
            .then((full) => {
              const converted = toCompanionConversationSummary({
                ...full,
                projectId: summary.projectId ?? full.projectId ?? null,
                ...(summary.codeWorkspaceId !== undefined
                  ? { codeWorkspaceId: summary.codeWorkspaceId }
                  : full.codeWorkspaceId !== undefined
                    ? { codeWorkspaceId: full.codeWorkspaceId }
                    : {}),
              });
              setCachedSummary(nextId, {
                enriched: true,
                stamp,
                value: converted,
              });
            })
            .catch(() => undefined)
            .finally(() => {
              if (pendingEnrichIds.size > 0) {
                scheduleBackgroundPreviewEnrichment();
              }
            });
          return;
        }
      }
      if (pendingEnrichIds.size > 0) {
        scheduleBackgroundPreviewEnrichment();
      }
    }, 30);
    enrichTimer.unref?.();
  };

  const buildConversationList = async (): Promise<
    readonly CompanionConversationSummaryV1[]
  > => {
    const runtime = deps.getFounderRuntime();
    const activeProjectId =
      typeof runtime.getActiveProjectId === "function"
        ? runtime.getActiveProjectId()
        : undefined;
    const summaries = readSidebarConversationSummaries(runtime).slice(
      0,
      MAX_PHONE_CONVERSATIONS,
    );
    const results: CompanionConversationSummaryV1[] = [];
    const buildStartedAt = performance.now();
    let inlineEnriched = 0;
    let queuedEnrichments = 0;

    for (const summary of summaries) {
      const stamp = summaryCacheStamp(summary);
      const cached = conversationPreviewCache.get(summary.id);
      if (cached && cached.stamp === stamp) {
        results.push(cached.value);
        if (
          !cached.enriched &&
          (summary.projectId ?? undefined) === activeProjectId &&
          queuedEnrichments < MAX_BOOTSTRAP_PREVIEW_ENRICHMENTS
        ) {
          queuedEnrichments += 1;
          pendingEnrichIds.add(summary.id);
        }
        continue;
      }

      const alreadyHydrated =
        summary.messages.length > 0 || summary.runs.length > 0;
      const isActiveProject =
        (summary.projectId ?? undefined) === activeProjectId;
      let enriched = alreadyHydrated;
      let candidate: FounderConversationView = summary;

      // Only enrich a tiny time-bounded slice inline when the desktop is idle
      // (zero active chat runs). During active runs, never open full encrypted
      // transcripts inline — serve metadata immediately and enrich later.
      if (
        !alreadyHydrated &&
        isActiveProject &&
        !deps.hasActiveChatRuns?.() &&
        inlineEnriched < MAX_IDLE_INLINE_PREVIEW_ENRICHMENTS &&
        performance.now() - buildStartedAt < INLINE_PREVIEW_BUDGET_MS &&
        typeof runtime.getConversation === "function"
      ) {
        inlineEnriched += 1;
        try {
          const full = await runtime.getConversation(summary.id);
          candidate = {
            ...full,
            projectId: summary.projectId ?? full.projectId ?? null,
            ...(summary.codeWorkspaceId !== undefined
              ? { codeWorkspaceId: summary.codeWorkspaceId }
              : full.codeWorkspaceId !== undefined
                ? { codeWorkspaceId: full.codeWorkspaceId }
                : {}),
          };
        } catch {
          // Fall back to lightweight summary and do not retry corrupt transcripts until updated.
        }
        enriched = true;
        await new Promise<void>((resolve) => setImmediate(resolve));
      }

      try {
        const converted = toCompanionConversationSummary(candidate);
        setCachedSummary(summary.id, {
          enriched,
          stamp,
          value: converted,
        });
        results.push(converted);
        if (
          !enriched &&
          isActiveProject &&
          queuedEnrichments < MAX_BOOTSTRAP_PREVIEW_ENRICHMENTS &&
          typeof runtime.getConversation === "function"
        ) {
          queuedEnrichments += 1;
          pendingEnrichIds.add(summary.id);
        }
      } catch {
        // Skip malformed entries rather than failing the whole bootstrap response.
      }
    }
    if (pendingEnrichIds.size > 0) {
      scheduleBackgroundPreviewEnrichment();
    }
    const activeChatIds = deps.listActiveChatConversationIds?.();
    return activeChatIds
      ? results.map((summary) => ({
          ...summary,
          hasActiveRun: activeChatIds.has(summary.id),
        }))
      : results;
  };

  return {
    getHostName: () => hostname(),
    listModels: async () => {
      const runtime = deps.getFounderRuntime();
      const [providerState, localClis] = await Promise.all([
        runtime.getProviderState(),
        runtime.listLocalClis().catch(() => []),
      ]);
      return buildCompanionModelOptions(providerState, localClis);
    },
    listConversations: async () => {
      const nowMs = (deps.now ?? Date.now)();
      if (
        lastListConversationsSnapshot &&
        nowMs - lastListConversationsSnapshot.at <
          LIST_CONVERSATIONS_COALESCE_MS
      ) {
        return lastListConversationsSnapshot.value;
      }
      if (inFlightListConversations) {
        return inFlightListConversations;
      }
      const run = buildConversationList()
        .then((list) => {
          lastListConversationsSnapshot = {
            at: (deps.now ?? Date.now)(),
            value: list,
          };
          return list;
        })
        .finally(() => {
          if (inFlightListConversations === run) {
            inFlightListConversations = undefined;
          }
        });
      inFlightListConversations = run;
      return run;
    },
    getConversation: async (conversationId) => {
      if (isPrivateConversationId(conversationId)) {
        return null;
      }
      const runtime = deps.getFounderRuntime();
      const activeProjectId =
        typeof runtime.getActiveProjectId === "function"
          ? runtime.getActiveProjectId()
          : undefined;
      const sidebarSummary = findSidebarSummary(runtime, conversationId);

      try {
        const view = await runtime.getConversation(
          conversationId,
          undefined,
          sidebarSummary
            ? { projectId: sidebarSummary.projectId ?? null }
            : undefined,
        );
        return toCompanionConversationDetail({
          ...view,
          projectId:
            view.projectId ??
            sidebarSummary?.projectId ??
            activeProjectId ??
            null,
          ...(view.codeWorkspaceId !== undefined
            ? { codeWorkspaceId: view.codeWorkspaceId }
            : sidebarSummary?.codeWorkspaceId !== undefined
              ? { codeWorkspaceId: sidebarSummary.codeWorkspaceId }
              : {}),
        });
      } catch {
        return null;
      }
    },
    renameConversation: async (conversationId, title) => {
      const runtime = deps.getFounderRuntime();
      const sidebarSummary = findSidebarSummary(runtime, conversationId);
      runtime.renameConversation(
        conversationId,
        title,
        sidebarSummary
          ? { projectId: sidebarSummary.projectId ?? null }
          : undefined,
      );
    },
    setConversationArchived: async (conversationId, archived) => {
      const runtime = deps.getFounderRuntime();
      const sidebarSummary = findSidebarSummary(runtime, conversationId);
      runtime.setConversationArchived(
        conversationId,
        archived,
        sidebarSummary
          ? { projectId: sidebarSummary.projectId ?? null }
          : undefined,
      );
      conversationPreviewCache.delete(conversationId);
      lastListConversationsSnapshot = undefined;
    },
    setConversationPinned: async (conversationId, pinned) => {
      const runtime = deps.getFounderRuntime();
      const sidebarSummary = findSidebarSummary(runtime, conversationId);
      runtime.setConversationPinned(
        conversationId,
        pinned,
        sidebarSummary
          ? { projectId: sidebarSummary.projectId ?? null }
          : undefined,
      );
      conversationPreviewCache.delete(conversationId);
      lastListConversationsSnapshot = undefined;
    },
    listConnections: async () => {
      if (deps.listConnections) {
        return deps.listConnections();
      }
      return { connections: [] };
    },
    toggleConnection: async (connectionId, enabled) => {
      const runtime = deps.getFounderRuntime();
      await runtime.setMcpServerEnabled(connectionId, enabled);
      return deps.listConnections
        ? deps.listConnections()
        : { connections: [] };
    },
    testConnection: async (connectionId) => {
      const runtime = deps.getFounderRuntime();
      await runtime.testMcpServer(connectionId);
      return deps.listConnections
        ? deps.listConnections()
        : { connections: [] };
    },
    ...(deps.shareConnections
      ? { shareConnections: (input) => deps.shareConnections!(input) }
      : {}),
    removeConnection: async (connectionId) => {
      const runtime = deps.getFounderRuntime();
      await runtime.removeMcpServer(connectionId);
      await deps.connectionRemoved?.(connectionId);
      return deps.listConnections
        ? deps.listConnections()
        : { connections: [] };
    },
    ...(deps.openConnection
      ? {
          openConnection: async (connectionId: string) =>
            deps.openConnection!(connectionId),
        }
      : {}),
    ...(deps.getComputerCloudStatus
      ? {
          getComputerCloudStatus: () => deps.getComputerCloudStatus!(),
        }
      : {}),
    ...(deps.requestCloudSyncHandoff
      ? {
          requestCloudSyncHandoff: deps.requestCloudSyncHandoff,
        }
      : {}),
    deleteConversation: async (conversationId) => {
      const runtime = deps.getFounderRuntime();
      const sidebarSummary = findSidebarSummary(runtime, conversationId);
      runtime.deleteConversation(
        conversationId,
        sidebarSummary
          ? { projectId: sidebarSummary.projectId ?? null }
          : undefined,
      );
    },
    startChat: async (rawRequest, context) => {
      const request = normalizeCompanionChatRoute(rawRequest);
      const runtime = deps.getFounderRuntime();
      if (request.budgetUsd !== undefined) {
        if (
          typeof request.budgetUsd !== "number" ||
          !Number.isFinite(request.budgetUsd) ||
          request.budgetUsd <= 0 ||
          request.budgetUsd > MAX_COMPANION_BUDGET_USD
        ) {
          throw new TypeError(
            `budgetUsd must be a positive number up to ${MAX_COMPANION_BUDGET_USD}.`,
          );
        }
      }
      if (
        request.engineId !== undefined &&
        !COMPANION_ENGINE_ID_SET.has(request.engineId)
      ) {
        throw new TypeError("engineId is unsupported.");
      }
      if (
        request.ephemeralAttachmentIds?.length &&
        request.privacyMode !== "incognito"
      ) {
        throw new TypeError(
          "Ephemeral attachments are only allowed in incognito mode.",
        );
      }
      if (
        request.privacyMode === "incognito" &&
        request.attachmentIds?.length
      ) {
        throw new TypeError(
          "These attachments require a standard conversation.",
        );
      }
      if (
        request.privacyMode === "incognito" &&
        request.codeWorkspaceId !== undefined &&
        request.codeWorkspaceId !== null
      ) {
        throw new TypeError("Coding folders require a standard conversation.");
      }
      let resolvedEphemeral:
        readonly CompanionEphemeralAttachmentBlockV1[] | undefined;
      if (request.privacyMode === "incognito") {
        if (!context?.deviceId)
          throw new TypeError("Private chat device is unavailable.");
        if (
          request.incognitoLocalOnly === true &&
          request.routeId !== undefined &&
          request.routeId !== "auto" &&
          request.routeId !== "auto:local" &&
          request.routeId !== "ollama"
        ) {
          throw new TypeError(
            "Local-only incognito chats cannot use cloud model routes.",
          );
        }
        if (
          request.conversationId &&
          incognitoOwners.get(request.conversationId) !== context.deviceId
        ) {
          throw new TypeError("Private chat is unavailable for this device.");
        }
        if (!request.conversationId && incognitoOwners.size >= 256) {
          throw new TypeError(
            "Too many private chats are open. Clear a private chat and retry.",
          );
        }
        if (request.ephemeralAttachmentIds?.length) {
          resolvedEphemeral = ephemeralAttachments.resolveForTurn({
            deviceId: context.deviceId,
            ...(request.conversationId
              ? { conversationId: request.conversationId }
              : {}),
            attachmentIds: request.ephemeralAttachmentIds,
          });
        }
      }
      let targetProjectId: string | undefined;
      if (request.privacyMode !== "incognito") {
        targetProjectId = normalizeCompanionProjectId(
          request.projectId,
          resolveCompanionChatProjectId(
            runtime,
            request.conversationId,
            resolveBridgeProjectId(
              runtime,
              undefined,
              context?.deviceId,
              false,
            ),
          ),
        );
        assertKnownCompanionProject(targetProjectId, runtime);
        assertCompanionCodeWorkspace(
          request.codeWorkspaceId,
          typeof runtime.codeState === "function"
            ? runtime.codeState(targetProjectId ?? null).workspaces
            : [],
        );
      }
      const receipt =
        request.privacyMode !== "incognito" &&
        context?.deviceId &&
        request.clientMessageId
          ? {
              id: createHash("sha256")
                .update(
                  JSON.stringify([context.deviceId, request.clientMessageId]),
                )
                .digest("hex"),
              requestDigest: createHash("sha256")
                .update(JSON.stringify(request))
                .digest("hex"),
            }
          : undefined;
      const accepted = receipt && runtime.loadCompanionChatReceipt(receipt.id);
      if (receipt && accepted) {
        if (accepted.requestDigest !== receipt.requestDigest) {
          throw new TypeError(
            "This message identifier was already used for a different request.",
          );
        }
        return {
          runId: accepted.runId,
          conversationId: accepted.conversationId,
          runActive: accepted.runActive,
        };
      }
      if (request.privacyMode !== "incognito") {
        if (
          request.conversationId &&
          typeof runtime.assertConversationContinuation === "function"
        ) {
          runtime.assertConversationContinuation(
            request.conversationId,
            targetProjectId ?? null,
          );
        }
        if (request.attachmentIds?.length) {
          if (!request.conversationId) {
            throw new TypeError(
              "These attachments require a standard conversation.",
            );
          }
          if (request.attachmentIds.some((id) => id.startsWith("einc_"))) {
            throw new TypeError(
              "These attachments require a standard conversation.",
            );
          }
          runtime.assertCompanionAttachments(
            request.conversationId,
            request.attachmentIds,
            targetProjectId ?? null,
          );
        }
      }
      const scopedProjectField =
        request.privacyMode !== "incognito" &&
        (context?.deviceId !== undefined ||
          targetProjectId !== undefined ||
          request.projectId !== undefined ||
          request.conversationId !== undefined ||
          companionProjectOverrideByDevice.get(
            overrideDeviceKey(context?.deviceId),
          )?.active)
          ? { projectId: targetProjectId ?? "workspace_root" }
          : {};
      const forwardedRequest: CompanionChatStartRequestV1 =
        resolvedEphemeral && resolvedEphemeral.length > 0
          ? {
              ...request,
              prompt: `${formatEphemeralAttachmentsPromptPrefix(resolvedEphemeral)}\n\n${request.prompt}`,
            }
          : {
              ...request,
              ...scopedProjectField,
            };
      const execution = await deps.startChat(
        forwardedRequest,
        context
          ? {
              deviceId: context.deviceId,
              ...(resolvedEphemeral
                ? { ephemeralAttachments: resolvedEphemeral }
                : {}),
            }
          : undefined,
        receipt,
      );
      if (request.privacyMode === "incognito" && context?.deviceId) {
        incognitoOwners.set(execution.conversationId, context.deviceId);
        if (request.ephemeralAttachmentIds?.length) {
          ephemeralAttachments.bindToConversation(
            request.ephemeralAttachmentIds,
            context.deviceId,
            execution.conversationId,
          );
        }
      }
      return {
        runId: execution.runId,
        conversationId: execution.conversationId,
      };
    },
    uploadIncognitoAttachment: async (
      request: CompanionIncognitoAttachmentUploadRequestV1,
      context,
    ) => {
      if (request.conversationId) {
        if (!request.conversationId.startsWith("incog_")) {
          throw new TypeError(
            "Ephemeral attachments require an incognito session identifier.",
          );
        }
        const owner = incognitoOwners.get(request.conversationId);
        if (owner !== undefined && owner !== context.deviceId) {
          throw new TypeError("Private chat is unavailable for this device.");
        }
      }
      return ephemeralAttachments.store({
        deviceId: context.deviceId,
        ...(request.conversationId
          ? { conversationId: request.conversationId }
          : {}),
        fileName: request.fileName,
        mimeType: request.mimeType,
        dataBase64: request.dataBase64,
      });
    },
    clearIncognito: async (conversationId, context) => {
      if (incognitoOwners.get(conversationId) !== context.deviceId) {
        throw new TypeError("Private chat is unavailable for this device.");
      }
      ephemeralAttachments.clearConversation(conversationId, context.deviceId);
      const cleared = deps
        .getFounderRuntime()
        .clearIncognitoConversation(conversationId);
      incognitoOwners.delete(conversationId);
      return { cleared };
    },
    purgeIncognitoDevice: (deviceId) => {
      ephemeralAttachments.clearDevice(deviceId);
      const runtime = (() => {
        try {
          return deps.getFounderRuntime();
        } catch {
          return undefined;
        }
      })();
      for (const [conversationId, owner] of incognitoOwners.entries()) {
        if (owner === deviceId) {
          incognitoOwners.delete(conversationId);
          try {
            runtime?.clearIncognitoConversation?.(conversationId);
          } catch {
            // Ignore cleanup errors during device revocation.
          }
        }
      }
    },
    purgeAllIncognitoAttachments: () => {
      ephemeralAttachments.clearAll();
      incognitoOwners.clear();
    },
    getMissionControl: async () =>
      buildMissionControlSnapshot(deps.getFounderRuntime()),
    controlMissionControlStep: async (goalRunId, stepId, action) => {
      const runtime = deps.getFounderRuntime();
      const goals = await runtime.listGoalRuns();
      if (!goals.some((goal) => goal.goalRunId === goalRunId)) {
        throw new CompanionResourceNotFoundError(
          `Campaign "${goalRunId}" was not found in the active project.`,
        );
      }
      let updated: GoalRunStateV1;
      try {
        switch (action) {
          case "pause":
            updated = await runtime.pauseParallelStep(
              goalRunId,
              stepId,
              "Paused from the phone.",
            );
            break;
          case "resume":
            updated = await runtime.resumeParallelStep(goalRunId, stepId);
            break;
          case "cancel":
            updated = await runtime.cancelParallelStep(
              goalRunId,
              stepId,
              "Cancelled from the phone.",
            );
            break;
          case "retry":
            updated = await runtime.retryParallelStep(goalRunId, stepId);
            break;
          default:
            throw new TypeError(
              "The step action must be pause, resume, cancel, or retry.",
            );
        }
      } catch (error) {
        if (error instanceof Error && error.name === "GoalRunNotFoundError") {
          throw new CompanionResourceNotFoundError(error.message);
        }
        throw error;
      }
      return {
        ok: true,
        campaign: toCompanionMissionControlCampaign(updated),
      };
    },
    getMissionControlDiff: async (goalRunId) =>
      buildMissionControlDiff(deps.getFounderRuntime(), goalRunId),
    mergeMissionControlGoal: async (goalRunId, expectedCommitSha) => {
      const runtime = deps.getFounderRuntime();
      const goals = await runtime.listGoalRuns();
      const goal = goals.find((item) => item.goalRunId === goalRunId);
      if (!goal) {
        throw new CompanionResourceNotFoundError(
          `Campaign "${goalRunId}" was not found in the active project.`,
        );
      }
      const verifiedSha = goal.finalVerification?.commitSha;
      if (!goal.finalVerification?.passed || !verifiedSha) {
        throw new CompanionConflictError(
          "This campaign does not have a verified commit ready to merge.",
        );
      }
      if (!safeEqualStrings(expectedCommitSha, verifiedSha)) {
        throw new CompanionConflictError(
          "Verified commit SHA mismatch. Refresh and look at the latest diff before merging.",
        );
      }
      const merged = await runtime.mergeVerifiedGoal(
        goalRunId,
        async (_title, detail) => {
          const match = /Verified commit:\s*([0-9a-f]{7,64})/iu.exec(detail);
          if (match && !safeEqualStrings(expectedCommitSha, match[1]!)) {
            throw new CompanionConflictError(
              "Verified commit SHA changed during merge approval.",
            );
          }
        },
      );
      const mergeCommitSha = merged.finalVerification?.commitSha ?? verifiedSha;
      return {
        ok: true,
        ...(mergeCommitSha ? { mergeCommitSha } : {}),
        campaign: toCompanionMissionControlCampaign(merged),
      };
    },
    dismissMissionControlGoal: async (goalRunId) => {
      const runtime = deps.getFounderRuntime();
      return runtime.dismissGoalRun(goalRunId);
    },
    getChiefOfStaff: async () => {
      const runtime = deps.getFounderRuntime();
      const briefing = runtime.persistentAgents.getLatestChiefOfStaffBriefing();
      const activeSpecialistCount = runtime.persistentAgents
        .list()
        .filter(
          (item) =>
            item.roleTemplate !== "chief_of_staff" && item.status === "active",
        ).length;
      return { briefing, activeSpecialistCount };
    },
    runChiefOfStaffBrief: async () => {
      const runtime = deps.getFounderRuntime();
      const agents = runtime.persistentAgents.list();
      const chief = agents.find(
        (item) => item.roleTemplate === "chief_of_staff",
      );
      const briefing = await runtime.persistentAgents.chiefOfStaffReview(
        chief?.id,
      );
      const activeSpecialistCount = agents.filter(
        (item) =>
          item.roleTemplate !== "chief_of_staff" && item.status === "active",
      ).length;
      return { briefing, activeSpecialistCount };
    },
    approveChiefOfStaffProposal: async (proposalId) => {
      const runtime = deps.getFounderRuntime();
      const outcome =
        await runtime.persistentAgents.approveChiefOfStaffProposal(proposalId, {
          actor: "companion",
        });
      if (outcome.status === "not_found") {
        throw new CompanionResourceNotFoundError(
          outcome.error || "This briefing proposal is no longer available.",
        );
      }
      if (
        outcome.status === "already_claimed" ||
        outcome.status === "already_decided" ||
        outcome.status === "interrupted"
      ) {
        throw new CompanionConflictError(
          outcome.error ||
            outcome.blockedReason ||
            outcome.summary ||
            "This proposal was already handled.",
        );
      }
      return {
        ...(outcome.blockedReason
          ? { blockedReason: outcome.blockedReason }
          : {}),
        ...(outcome.error ? { error: outcome.error } : {}),
        ...(outcome.resultId ? { resultId: outcome.resultId } : {}),
        ok: outcome.ok,
        status: outcome.status,
        summary: outcome.summary,
        targetAgentName: outcome.targetAgentName,
      };
    },
    dismissChiefOfStaffProposal: async (proposalId) => {
      const runtime = deps.getFounderRuntime();
      const outcome =
        runtime.persistentAgents.dismissChiefOfStaffProposalChecked(proposalId);
      if (outcome.rejected) {
        throw new CompanionConflictError(
          outcome.reason ||
            "This proposal is already completed or in progress and cannot be dismissed.",
        );
      }
      const activeSpecialistCount = runtime.persistentAgents
        .list()
        .filter(
          (item) =>
            item.roleTemplate !== "chief_of_staff" && item.status === "active",
        ).length;
      return { briefing: outcome.briefing, activeSpecialistCount };
    },
    cancelChat: async (request: CompanionChatCancelRequestV1, context) =>
      deps.cancelChat(request.runId, context.deviceId),
    ...(deps.steerChat ? { steerChat: deps.steerChat } : {}),
    steerOrchestration: async (
      request: CompanionOrchestrateSteerRequestV1,
    ): Promise<CompanionOrchestrateSteerResponseV1> => {
      const runtime = deps.getFounderRuntime();
      return runtime.steerOrchestration(request.workPackageId, request.note);
    },
    uploadAttachment: async (
      request: CompanionAttachmentUploadRequestV1,
      context?: { readonly deviceId: string },
    ) => {
      if (
        request.conversationId &&
        isPrivateConversationId(request.conversationId)
      ) {
        throw new TypeError(
          "These attachments require a standard conversation.",
        );
      }
      const runtime = deps.getFounderRuntime();
      const targetProjectId = normalizeCompanionProjectId(
        request.projectId,
        resolveCompanionChatProjectId(
          runtime,
          request.conversationId,
          resolveBridgeProjectId(runtime, undefined, context?.deviceId, false),
        ),
      );
      assertKnownCompanionProject(targetProjectId, runtime);
      const bytes = decodeBase64Attachment(request.dataBase64);
      const imported = await runtime.importCompanionAttachment({
        bytes,
        displayName: request.fileName,
        ...(request.conversationId
          ? { conversationId: request.conversationId }
          : {}),
        projectId: targetProjectId ?? null,
      });
      return {
        fileId: imported.file.fileId,
        fileName: imported.file.displayName,
        ...(imported.file.extractionSummary
          ? { extractionSummary: imported.file.extractionSummary }
          : {}),
        conversationId: imported.conversationId,
      };
    },
    downloadArtifact: async (artifactId, versionId) => {
      try {
        return deps.getFounderRuntime().getArtifactDownload({
          artifactId,
          versionId,
        });
      } catch {
        return null;
      }
    },
    purgeBuildReleaseDevice: (deviceId: string) => {
      for (const [key, entry] of buildPlanPreviews) {
        if (entry.deviceId === deviceId) buildPlanPreviews.delete(key);
      }
      for (const [key, entry] of releaseApprovalChallenges) {
        if (entry.deviceId === deviceId) releaseApprovalChallenges.delete(key);
      }
    },
    buildRelease: async (context) => {
      const deviceId = requireBuildDeviceId(context);
      const runtime = deps.getFounderRuntime();
      const projectId = activeBuildProjectId(runtime, deviceId);
      if (!projectId) {
        return {
          activeBuildIds: [],
          artifacts: [],
          destinations: [],
          operations: [],
          profiles: [],
          runs: [],
          workspaces: [],
        } satisfies CompanionBuildReleaseResponseV1;
      }
      const snapshot = runtime.buildReleaseSnapshot(projectId);
      const scopedBuilds = snapshot.builds.filter(
        (stored) => stored.artifact.projectId === projectId,
      );
      const scopedWorkspaces = snapshot.workspaces.filter(
        (workspace) => workspace.projectId === projectId,
      );
      const scopedOperationIds = new Set(
        (snapshot.operations ?? []).map((operation) => operation.operationId),
      );
      return {
        activeBuildIds: snapshot.activeBuildIds.filter((id) =>
          scopedOperationIds.has(id),
        ),
        artifacts: scopedBuilds.map((stored) => ({
          artifactId: stored.artifact.artifactId,
          buildId: stored.artifact.buildId,
          buildKind: stored.artifact.buildKind,
          buildNumber: stored.artifact.buildNumber,
          commitSha: stored.artifact.commitSha,
          fileName: stored.artifact.fileName,
          platform: stored.artifact.platform,
          projectName: stored.artifact.projectName,
          sha256: stored.artifact.sha256 ?? "",
          signingStatus: stored.artifact.signingStatus,
          sizeBytes: stored.artifact.sizeBytes,
          version: stored.artifact.version,
        })),
        destinations: snapshot.profiles.flatMap((profile) =>
          profile.destinations.map((destination) => ({
            defaultTrack: destination.defaultTrack,
            id: destination.id,
            kind: destination.kind,
            label: destination.displayName,
            platform: destination.platform,
            profileId: profile.profileId,
            profileName: profile.projectName,
          })),
        ),
        operations: (snapshot.operations ?? []).map(toCompanionBuildOperation),
        profiles: snapshot.profiles.map((profile) => ({
          platforms: profile.platforms,
          profileId: profile.profileId,
          projectId: profile.projectId,
          projectName: profile.projectName,
        })),
        runs: snapshot.runs.map((run) => toCompanionReleaseRun(runtime, run)),
        workspaces: scopedWorkspaces.map((workspace) => ({
          hostCapable: workspace.hostCapable,
          id: workspace.id,
          name: workspace.name,
        })),
      } satisfies CompanionBuildReleaseResponseV1;
    },
    planBuild: async (request: CompanionBuildPlanRequestV1, context) => {
      const deviceId = requireBuildDeviceId(context);
      pruneExpiredBuildChallenges();
      const runtime = deps.getFounderRuntime();
      const projectId = activeBuildProjectId(runtime, deviceId);
      const snapshot = runtime.buildReleaseSnapshot(projectId);
      const profile = snapshot.profiles.find(
        (candidate) => candidate.profileId === request.profileId,
      );
      if (!profile || !projectMatchesScope(profile.projectId, projectId)) {
        throw new CompanionForbiddenError(
          "This release profile does not belong to the active companion project.",
        );
      }
      const workspace = snapshot.workspaces.find(
        (candidate) => candidate.id === request.workspaceId,
      );
      if (!workspace || !projectMatchesScope(workspace.projectId, projectId)) {
        throw new CompanionForbiddenError(
          "This workspace does not belong to the active companion project.",
        );
      }
      const plan = runtime.planProjectBuild({
        profileId: request.profileId,
        request: {
          kind: request.kind,
          platform: request.platform,
          ...(request.version ? { version: request.version } : {}),
        },
        workspaceId: request.workspaceId,
      }) as {
        blockers: readonly { detail: string }[];
        environment: BuildEnvironmentV1;
        estimatedCostUsdCents: number;
        planId: string;
        platform: CompanionBuildPlanRequestV1["platform"];
        steps: readonly { command: string }[];
      };
      if (plan.blockers.length === 0) {
        try {
          const preview = await runtime.inspectBuildTarget({
            profileId: request.profileId,
            request: {
              kind: request.kind,
              platform: request.platform,
              ...(request.version ? { version: request.version } : {}),
            },
            workspaceId: request.workspaceId,
          });
          buildPlanPreviews.set(`${deviceId}\u0000${plan.planId}`, {
            ...(preview.applicationId
              ? { applicationId: preview.applicationId }
              : {}),
            commands: preview.commands,
            commitSha: preview.commitSha,
            configDigest: preview.configDigest,
            deviceId,
            environment: preview.environment,
            expiresAtMs: nowMs() + COMPANION_BUILD_CHALLENGE_TTL_MS,
            kind: request.kind,
            maxAuthorisedCostUsdCents: preview.maxAuthorisedCostUsdCents,
            planId: plan.planId,
            platform: request.platform,
            profileId: request.profileId,
            profileRevision: preview.profile.revision,
            projectId: profile.projectId,
            ...(request.version ? { version: request.version } : {}),
            workspaceId: request.workspaceId,
          });
        } catch {
          // If git commit or target checks fail, do not issue a startable preview receipt.
        }
      }
      return {
        blockers: plan.blockers.map((blocker) => blocker.detail),
        commands: plan.steps.map((step) => step.command),
        environment: plan.environment,
        estimatedCostUsdCents: plan.estimatedCostUsdCents,
        planId: plan.planId,
        platform: plan.platform,
      } satisfies CompanionBuildPlanResponseV1;
    },
    startBuild: async (request: CompanionBuildStartRequestV1, context) => {
      const deviceId = requireBuildDeviceId(context);
      pruneExpiredBuildChallenges();
      const runtime = deps.getFounderRuntime();
      const projectId = activeBuildProjectId(runtime, deviceId);
      const snapshot = runtime.buildReleaseSnapshot(projectId);
      const profile = snapshot.profiles.find(
        (candidate) => candidate.profileId === request.profileId,
      );
      if (!profile || !projectMatchesScope(profile.projectId, projectId)) {
        throw new CompanionForbiddenError(
          "This release profile does not belong to the active companion project.",
        );
      }
      const workspace = snapshot.workspaces.find(
        (candidate) => candidate.id === request.workspaceId,
      );
      if (!workspace || !projectMatchesScope(workspace.projectId, projectId)) {
        throw new CompanionForbiddenError(
          "This workspace does not belong to the active companion project.",
        );
      }
      if (
        request.destinationId &&
        !profile.destinations.some((d) => d.id === request.destinationId)
      ) {
        throw new CompanionForbiddenError(
          "This release destination does not belong to the selected release profile.",
        );
      }
      const previewKey = `${deviceId}\u0000${request.planId}`;
      const preview = buildPlanPreviews.get(previewKey);
      if (
        !preview ||
        preview.expiresAtMs <= nowMs() ||
        preview.projectId !== projectId ||
        preview.profileId !== request.profileId ||
        preview.workspaceId !== request.workspaceId ||
        preview.platform !== request.platform ||
        preview.kind !== request.kind ||
        (preview.version ?? undefined) !== (request.version ?? undefined)
      ) {
        throw new CompanionForbiddenError(
          "Review the exact build plan on this device before starting the build.",
        );
      }
      buildPlanPreviews.delete(previewKey);
      const operation = await runtime.startProjectBuildOperation({
        ...(preview.applicationId
          ? { expectedApplicationId: preview.applicationId }
          : {}),
        expectedCommands: preview.commands,
        expectedCommitSha: preview.commitSha,
        expectedConfigDigest: preview.configDigest,
        expectedEnvironment: preview.environment,
        expectedMaxCostUsdCents: preview.maxAuthorisedCostUsdCents,
        expectedPlanId: preview.planId,
        expectedProfileRevision: preview.profileRevision,
        ...(request.destinationId
          ? { destinationId: request.destinationId }
          : {}),
        profileId: request.profileId,
        request: {
          kind: request.kind,
          platform: request.platform,
          ...(request.version ? { version: request.version } : {}),
        },
        ...(request.track ? { track: request.track } : {}),
        workspaceId: request.workspaceId,
      });
      return {
        operation: toCompanionBuildOperation(operation),
        started: true,
      } satisfies CompanionBuildStartResponseV1;
    },
    getBuildOperation: async (operationId: string, context) => {
      const deviceId = requireBuildDeviceId(context);
      const runtime = deps.getFounderRuntime();
      const projectId = activeBuildProjectId(runtime, deviceId);
      const operation = runtime.getBuildOperation(operationId);
      if (!operation || !projectMatchesScope(operation.projectId, projectId)) {
        return null;
      }
      return toCompanionBuildOperation(operation);
    },
    cancelBuildOperation: async (operationId: string, context) => {
      const deviceId = requireBuildDeviceId(context);
      const runtime = deps.getFounderRuntime();
      const projectId = activeBuildProjectId(runtime, deviceId);
      const operation = runtime.getBuildOperation(operationId);
      if (!operation || !projectMatchesScope(operation.projectId, projectId)) {
        throw new CompanionResourceNotFoundError("Build operation not found.");
      }
      return toCompanionBuildOperation(
        await runtime.cancelBuildOperation(operationId),
      );
    },
    buildArtifactDownload: async (artifactId: string, context) => {
      const deviceId = requireBuildDeviceId(context);
      const runtime = deps.getFounderRuntime();
      const projectId = activeBuildProjectId(runtime, deviceId);
      const artifactEntry = runtime
        .listBuildArtifacts()
        .find((stored) => stored.artifact.artifactId === artifactId);
      if (
        !artifactEntry ||
        !projectMatchesScope(artifactEntry.artifact.projectId, projectId)
      ) {
        return null;
      }
      const download = runtime.getBuildArtifactDownload(artifactId);
      if (!download) return null;
      return {
        fileName: download.fileName,
        mediaType: download.mediaType,
        path: download.path,
        sha256: download.sha256,
        sizeBytes: download.sizeBytes,
      };
    },
    releaseApproval: async (
      runId: string,
      purpose: "publish" | "upload" = "upload",
      context,
    ) => {
      const deviceId = requireBuildDeviceId(context);
      pruneExpiredBuildChallenges();
      const runtime = deps.getFounderRuntime();
      const projectId = activeBuildProjectId(runtime, deviceId);
      const snapshot = runtime.buildReleaseSnapshot(projectId);
      const run = snapshot.runs.find((candidate) => candidate.runId === runId);
      if (!run || !projectMatchesScope(run.projectId, projectId)) {
        throw new CompanionResourceNotFoundError("Release run not found.");
      }
      const approval = await runtime.prepareProjectReleaseApproval(
        runId,
        purpose,
        { readOnly: true },
      );
      releaseApprovalChallenges.set(
        `${deviceId}\u0000${runId}\u0000${purpose}`,
        {
          approvalDigest: approval.approvalDigest,
          deviceId,
          expiresAtMs: nowMs() + COMPANION_BUILD_CHALLENGE_TTL_MS,
          projectId: run.projectId,
          purpose,
          runId,
        },
      );
      return {
        approvalDigest: approval.approvalDigest,
        fields: approval.fields,
        run: toCompanionReleaseRun(runtime, approval.run),
      } satisfies CompanionReleaseApprovalV1;
    },
    releaseAction: async (
      runId: string,
      request: CompanionReleaseActionRequestV1,
      context,
    ) => {
      const deviceId = requireBuildDeviceId(context);
      pruneExpiredBuildChallenges();
      const runtime = deps.getFounderRuntime();
      const projectId = activeBuildProjectId(runtime, deviceId);
      const snapshot = runtime.buildReleaseSnapshot(projectId);
      const existingRun = snapshot.runs.find(
        (candidate) => candidate.runId === runId,
      );
      if (
        !existingRun ||
        !projectMatchesScope(existingRun.projectId, projectId)
      ) {
        throw new CompanionResourceNotFoundError("Release run not found.");
      }
      if (request.action === "approve_upload") {
        const challengeKey = `${deviceId}\u0000${runId}\u0000upload`;
        const challenge = releaseApprovalChallenges.get(challengeKey);
        const suppliedDigest = request.digest ?? "";
        if (
          !challenge ||
          challenge.expiresAtMs <= nowMs() ||
          challenge.projectId !== projectId ||
          !/^[a-f0-9]{64}$/iu.test(suppliedDigest) ||
          !safeEqualStrings(challenge.approvalDigest, suppliedDigest)
        ) {
          throw new CompanionForbiddenError(
            "Review the exact upload approval summary on this device before approving.",
          );
        }
        releaseApprovalChallenges.delete(challengeKey);
        await runtime.prepareProjectReleaseApproval(runId, "upload");
        const run = await runtime.approveProjectRelease({
          approvalId: `approval_companion_${deviceId}_${randomUUID().slice(0, 12)}`,
          digest: suppliedDigest,
          runId,
        });
        return toCompanionReleaseRun(runtime, run);
      }
      if (request.action === "publish") {
        const challengeKey = `${deviceId}\u0000${runId}\u0000publish`;
        const challenge = releaseApprovalChallenges.get(challengeKey);
        const suppliedDigest = request.digest ?? "";
        if (
          !challenge ||
          challenge.expiresAtMs <= nowMs() ||
          challenge.projectId !== projectId ||
          !/^[a-f0-9]{64}$/iu.test(suppliedDigest) ||
          !safeEqualStrings(challenge.approvalDigest, suppliedDigest)
        ) {
          throw new CompanionForbiddenError(
            "Review the exact submission approval summary on this device before publishing.",
          );
        }
        releaseApprovalChallenges.delete(challengeKey);
        await runtime.prepareProjectReleaseApproval(runId, "publish", {
          ...(request.userFraction !== undefined
            ? { rolloutPercentage: Math.round(request.userFraction * 100) }
            : {}),
        });
        const run = await runtime.publishProjectRelease({
          approvalId: `approval_companion_publish_${deviceId}_${randomUUID().slice(0, 12)}`,
          digest: suppliedDigest,
          runId,
          ...(request.userFraction !== undefined
            ? { userFraction: request.userFraction }
            : {}),
        });
        return toCompanionReleaseRun(runtime, run);
      }
      if (request.action === "cancel") {
        return toCompanionReleaseRun(
          runtime,
          runtime.cancelProjectRelease(runId),
        );
      }
      if (request.action === "retry") {
        return toCompanionReleaseRun(
          runtime,
          await runtime.retryProjectRelease(runId),
        );
      }
      return toCompanionReleaseRun(
        runtime,
        await runtime.pollProjectRelease(runId),
      );
    },
    listProjects: async (context?: { readonly deviceId: string }) => {
      const ws = deps.getWorkspaceRuntime();
      const runtime = deps.getFounderRuntime();
      const catalogue = ws.projectCatalogue();
      const effectiveProjectId = resolveBridgeProjectId(
        runtime,
        ws,
        context?.deviceId,
        false,
      );
      const activeProjectId = effectiveProjectId ?? "workspace_root";
      const countsByProject = new Map<string, number>();
      try {
        for (const summary of readSidebarConversationSummaries(runtime)) {
          const key = summary.projectId ?? "workspace_root";
          countsByProject.set(key, (countsByProject.get(key) ?? 0) + 1);
        }
      } catch {
        // Keep projects available even if sidebar summaries cannot be read.
      }
      const projects: CompanionProjectSummaryV1[] = catalogue.projects
        .filter((project) => project.status !== "archived")
        .map((project) => ({
          id: project.id,
          name: project.name,
          ...(project.parentProjectId
            ? { parentProjectId: project.parentProjectId }
            : {}),
          updatedAt: project.updatedAt,
          conversationCount: countsByProject.get(project.id) ?? 0,
        }));
      const codeState = readCodeWorkspacesState(
        runtime,
        effectiveProjectId,
        getDeviceCodeWorkspaceOverrides(context?.deviceId, false),
      );
      return {
        activeProjectId,
        projects,
        codeWorkspaces: codeState.codeWorkspaces,
        activeCodeWorkspaceId: codeState.activeCodeWorkspaceId,
      };
    },
    selectProject: async (
      projectId: string,
      context?: { readonly deviceId: string },
    ) => {
      const runtime = deps.getFounderRuntime();
      const targetProjectId = normalizeCompanionProjectId(projectId, undefined);
      assertKnownCompanionProject(targetProjectId, runtime);
      companionProjectOverrideByDevice.set(
        overrideDeviceKey(context?.deviceId),
        { active: true, projectId: targetProjectId },
      );
    },
    listCodeWorkspaces: async (context?: { readonly deviceId: string }) => {
      const runtime = deps.getFounderRuntime();
      const effectiveProjectId = resolveBridgeProjectId(
        runtime,
        typeof deps.getWorkspaceRuntime === "function"
          ? deps.getWorkspaceRuntime()
          : undefined,
        context?.deviceId,
        false,
      );
      return readCodeWorkspacesState(
        runtime,
        effectiveProjectId,
        getDeviceCodeWorkspaceOverrides(context?.deviceId, false),
      );
    },
    selectCodeWorkspace: async (
      codeWorkspaceId: string | null,
      context?: { readonly deviceId: string },
    ) => {
      const runtime = deps.getFounderRuntime();
      const effectiveProjectId = resolveBridgeProjectId(
        runtime,
        typeof deps.getWorkspaceRuntime === "function"
          ? deps.getWorkspaceRuntime()
          : undefined,
        context?.deviceId,
        false,
      );
      const key = effectiveProjectId ?? "workspace_root";
      const deviceOverrides = getDeviceCodeWorkspaceOverrides(
        context?.deviceId,
        true,
      )!;
      if (codeWorkspaceId === null) {
        deviceOverrides.set(key, null);
        return { activeCodeWorkspaceId: null };
      }
      const state =
        typeof runtime.codeState === "function"
          ? runtime.codeState(effectiveProjectId ?? null)
          : { workspaces: [] };
      const match = state.workspaces.find(
        (workspace) => workspace.id === codeWorkspaceId,
      );
      if (!match) {
        throw new CompanionResourceNotFoundError(
          "The selected coding folder was not found in the active project.",
        );
      }
      deviceOverrides.set(key, match.id);
      return { activeCodeWorkspaceId: match.id };
    },
    listPendingApprovals: (): readonly CompanionApprovalViewV1[] =>
      deps.approvalBroker.listPending().map(toCompanionApprovalView),
    getBypassPermissions: () => {
      const runtime = deps.getFounderRuntime();
      return typeof runtime.getBypassPermissions === "function"
        ? runtime.getBypassPermissions()
        : { enabled: false };
    },
    setBypassPermissions: (enabled: boolean) => {
      const runtime = deps.getFounderRuntime();
      const apply = (next: boolean) => {
        const updated = runtime.setBypassPermissions(next);
        deps.onBypassPermissionsChanged?.(updated.enabled);
        return updated;
      };
      // Turning it off is always allowed from the phone.
      if (!enabled) {
        bypassRequestGeneration += 1;
        return apply(false);
      }
      const current = runtime.getBypassPermissions();
      if (current.enabled) return current;
      // Turning it on is a standing permission, which only the owner may set
      // in Teyrin's own window (Rule 3). The phone can only ask for it.
      if (!deps.confirmBypassPermissions) {
        throw new TypeError(
          "Turn Bypass on in Teyrin on your computer; the phone can only turn it off.",
        );
      }
      if (!bypassConfirmationOpen) {
        bypassConfirmationOpen = true;
        const generation = bypassRequestGeneration;
        void deps
          .confirmBypassPermissions()
          .then(() => {
            // Turned off from the phone while the question was open.
            if (generation === bypassRequestGeneration) apply(true);
          })
          .catch(() => undefined)
          .finally(() => {
            bypassConfirmationOpen = false;
          });
      }
      return { enabled: false, pendingDesktopConfirmation: true };
    },
    decideApproval: async (
      approvalId: string,
      decision: CompanionApprovalDecisionV1,
      payloadDigest?: string,
      options?: CompanionApprovalDecisionOptionsV1,
    ) => {
      const pending = deps.approvalBroker
        .listPending()
        .find((item) => item.approvalId === approvalId);
      if (!pending) {
        throw new TypeError("Approval request is no longer pending.");
      }
      if (
        decision === "always_allow" &&
        (HIGH_RISK_ALWAYS_ALLOW_SET.has(pending.toolName) ||
          pending.toolName.startsWith("code.host_run") ||
          !canAlwaysAllowRuleKey(pending.toolName))
      ) {
        throw new TypeError(
          `${pending.toolName} is a high-risk action and cannot be set to unscoped always-allow.`,
        );
      }
      if (typeof payloadDigest !== "string" || !payloadDigest.trim()) {
        throw new TypeError("Approval payload digest is required.");
      }
      const expected = sha256Hex(pending.payloadText);
      const actualBuf = Buffer.from(payloadDigest.trim(), "utf8");
      const expectedBuf = Buffer.from(expected, "utf8");
      if (
        actualBuf.byteLength !== expectedBuf.byteLength ||
        !timingSafeEqual(actualBuf, expectedBuf)
      ) {
        throw new TypeError("Approval payload digest mismatch.");
      }
      deps.approvalBroker.decide({
        approvalId,
        ...(options?.commandPattern !== undefined
          ? { commandPattern: options.commandPattern }
          : {}),
        decision,
        ...(options?.denyScope !== undefined
          ? { denyScope: options.denyScope }
          : {}),
        ...(options?.expiresAt !== undefined
          ? { expiresAt: options.expiresAt }
          : {}),
        ...(options?.maxUses !== undefined ? { maxUses: options.maxUses } : {}),
        nonce: pending.nonce,
        ...(options?.pattern !== undefined ? { pattern: options.pattern } : {}),
        ...(options?.reason !== undefined ? { reason: options.reason } : {}),
        ...(options?.scope !== undefined ? { scope: options.scope } : {}),
      });
    },
    listBriefings: async (): Promise<readonly CompanionBriefingSummaryV1[]> => {
      const schedules = deps.getScheduledTaskRuntime().list();
      const fRuntime = deps.getFounderRuntime();
      const items: CompanionBriefingSummaryV1[] = [];
      for (const schedule of schedules) {
        let logs: ReturnType<FounderDesktopRuntime["getScheduleRunLogs"]>;
        try {
          logs = fRuntime.getScheduleRunLogs(schedule.scheduleId, 20);
        } catch {
          logs = [];
        }
        if (logs.length > 0) {
          for (const log of logs) {
            const completedAt =
              log.completedAt ?? log.startedAt ?? schedule.updatedAt;
            items.push({
              scheduleId: schedule.scheduleId,
              scheduleName: schedule.name,
              runId: log.runId,
              status: log.status,
              completedAt,
              summary:
                log.outputSummary ??
                log.errorMessage ??
                log.plainEnglishSummary,
              ...(log.conversationId
                ? { conversationId: log.conversationId }
                : {}),
            });
          }
          continue;
        }
        for (const run of schedule.history) {
          const completedAt =
            run.completedAt ?? run.startedAt ?? schedule.updatedAt;
          items.push({
            scheduleId: schedule.scheduleId,
            scheduleName: schedule.name,
            runId: run.runId,
            status: run.status,
            completedAt,
            summary:
              run.status === "completed" ? "Completed." : "Needs attention.",
          });
        }
      }
      items.sort((a, b) => b.completedAt.localeCompare(a.completedAt));
      return items.slice(0, 50);
    },
    listAutomations: () =>
      deps.getScheduledTaskRuntime().list().map(companionAutomation),
    setAutomationEnabled: async (scheduleId, enabled) => {
      const runtime = deps.getScheduledTaskRuntime();
      const schedule = runtime
        .list()
        .find((item) => item.scheduleId === scheduleId);
      if (!schedule) throw new TypeError("That automation no longer exists.");
      if ((schedule.status === "active") !== enabled) {
        const request = {
          expectedRevision: schedule.revision,
          idempotencyKey: `companion_toggle_${randomUUID()}`,
          scheduleId,
        };
        await (enabled ? runtime.resume(request) : runtime.pause(request));
      }
      return runtime.list().map(companionAutomation);
    },
    runBriefingNow: async (scheduleId) => {
      await deps.getScheduledTaskRuntime().runNow({
        expectedRevision:
          deps
            .getScheduledTaskRuntime()
            .list()
            .find((item) => item.scheduleId === scheduleId)?.revision ?? 1,
        idempotencyKey: `companion_run_${randomUUID()}`,
        scheduleId,
      });
      return { started: true };
    },
    ...(deps.proactive ? { proactive: deps.proactive } : {}),
    syncMemoriesGet: async (since) =>
      deps.getFounderRuntime().exportCompanionSyncMemories(since),
    syncMemoriesPost: async (request) =>
      await deps.getFounderRuntime().applyCompanionSyncMemories(request.items),
    undoMemory: async (request) => {
      const res = deps.getFounderRuntime().undoMemory(request);
      return {
        ok: true,
        deletedId: res.deletedId,
        restoredIds: res.restoredIds,
      };
    },
    respondPendingMemory: async (request) => {
      const res = deps.getFounderRuntime().respondPendingMemory(request);
      return {
        ok: true,
        ...(res.recordId ? { recordId: res.recordId } : {}),
      };
    },
  };
}

export function assertCompanionProject(
  requested: string | undefined,
  active: string | undefined,
): void {
  if (
    requested !== undefined &&
    (requested === "workspace_root" ? undefined : requested) !== active
  ) {
    throw new TypeError(
      "The selected phone project is not active on the desktop. Switch the desktop project and retry.",
    );
  }
}

export function assertCompanionCodeWorkspace(
  requested: string | null | undefined,
  availableWorkspaces: readonly { readonly id: string }[],
): void {
  if (requested === undefined || requested === null) return;
  if (!availableWorkspaces.some((workspace) => workspace.id === requested)) {
    throw new TypeError(
      "The selected coding folder is unavailable in the active project.",
    );
  }
}

export async function resolveCompanionChatMode(
  request: Pick<
    CompanionChatStartRequestV1,
    "chatMode" | "codeWorkspaceId" | "conversationId" | "privacyMode" | "prompt"
  >,
  conversationSummaries?: readonly Pick<
    FounderConversationView,
    "codeWorkspaceId" | "id"
  >[],
  options?: {
    readonly isGitRepo?: boolean;
    readonly parallelExecutionAllowed?: boolean;
    readonly allowNonGitOrchestration?: boolean;
    readonly routeDeps?: TaskRouteDepsV1;
  },
): Promise<"ask" | "plan" | "build" | "orchestrate"> {
  const hasConversationFolder =
    request.privacyMode !== "incognito" &&
    (request.codeWorkspaceId !== undefined
      ? Boolean(request.codeWorkspaceId)
      : Boolean(
          request.conversationId &&
          conversationSummaries?.find(
            (conversation) => conversation.id === request.conversationId,
          )?.codeWorkspaceId,
        ));
  const decision = await resolveTaskRouteV1(
    {
      prompt: request.prompt,
      requestedMode: request.chatMode ?? "auto",
      privacyMode:
        request.privacyMode === "incognito" ? "incognito" : "standard",
      hasProjectFolder: hasConversationFolder,
      isGitRepo: options?.isGitRepo ?? hasConversationFolder,
      parallelExecutionAllowed: options?.parallelExecutionAllowed ?? true,
      allowNonGitOrchestration: options?.allowNonGitOrchestration ?? true,
    },
    options?.routeDeps,
  );
  return decision.resolvedMode;
}

export function formatSafeHostPathLabel(
  workspace: CodeWorkspaceV1,
): string | undefined {
  if (workspace.source.kind === "clone") {
    try {
      const parsed = new URL(workspace.source.url);
      const cleanPath = parsed.pathname
        .replace(/\.git$/iu, "")
        .replace(/^\/+/u, "");
      if (parsed.hostname && cleanPath) {
        return `${parsed.hostname}/${cleanPath}`.slice(0, 120);
      }
      return parsed.hostname || undefined;
    } catch {
      return undefined;
    }
  }
  const rawPath =
    workspace.source.kind === "worktree"
      ? workspace.source.worktreePath
      : workspace.source.hostPath;
  const fallbackLabel = workspace.source.label.trim() || workspace.name.trim();
  if (!rawPath) {
    return fallbackLabel ? fallbackLabel.slice(0, 120) : undefined;
  }
  const normalizedHome = resolve(homedir());
  const normalizedPath = resolve(rawPath);
  const relToHome = relative(normalizedHome, normalizedPath);
  if (
    relToHome &&
    !relToHome.startsWith("..") &&
    relToHome !== "." &&
    !relToHome.includes(":")
  ) {
    const segments = relToHome.split(/[/\\]+/u).filter(Boolean);
    if (
      segments.length > 0 &&
      segments.length <= 4 &&
      !segments.some((segment) => SENSITIVE_PATH_SEGMENT_RE.test(segment))
    ) {
      return `~/${segments.join("/")}`.slice(0, 120);
    }
  }
  const base = basename(normalizedPath).trim();
  const safe = base || fallbackLabel;
  return safe ? safe.slice(0, 120) : undefined;
}

export function toCompanionCodeWorkspaceSummary(
  workspace: CodeWorkspaceV1,
): CompanionCodeWorkspaceSummaryV1 {
  const branch =
    workspace.source.kind === "worktree"
      ? workspace.source.branch
      : workspace.baseBranch;
  const mode =
    workspace.mode ??
    (workspace.source.kind === "worktree"
      ? "worktree"
      : workspace.source.kind === "folder"
        ? "direct"
        : "sandbox");
  const hostPathLabel = formatSafeHostPathLabel(workspace);
  return {
    id: workspace.id,
    name: workspace.name,
    ...(workspace.projectId ? { projectId: workspace.projectId } : {}),
    ...(branch ? { branch } : {}),
    mode,
    ...(workspace.execution ? { execution: workspace.execution } : {}),
    ...(hostPathLabel ? { hostPathLabel } : {}),
  };
}

export function companionMayCancelRun(
  isPrivate: boolean | undefined,
  ownerDeviceId: string | undefined,
  requestingDeviceId: string,
): boolean {
  return (
    !isPrivate ||
    (Boolean(ownerDeviceId) && ownerDeviceId === requestingDeviceId)
  );
}

const MARKDOWN_TABLE_SEP_ROW_RE =
  /^\s*\|?(?:\s*:?-{2,}:?\s*\|)+\s*(?::?-{2,}:?\s*\|?)?\s*$/u;

function isMarkdownTableRowLine(line: string): boolean {
  const t = line.trim();
  const pipeCount = (t.match(/\|/gu) ?? []).length;
  return (
    pipeCount > 0 && (t.startsWith("|") || t.endsWith("|") || pipeCount >= 2)
  );
}

export function formatCompanionConversationPreview(content: string): string {
  const hasWeather = /teyrin-weather/iu.test(content);
  const hasGallery = /teyrin-gallery/iu.test(content);
  const withoutBlocks = content
    .replace(
      /```[ \t]*teyrin-(?:weather|gallery|map|bars|chart|answer|generated-image)\b[\s\S]*?(?:```|$)/giu,
      " ",
    )
    .replace(
      /^[ \t]*teyrin-(?:weather|gallery|map|bars|chart|answer|generated-image)[ \t]*\{.*$/gimu,
      " ",
    )
    .replace(/```[\w-]*/gu, "")
    .replace(/\[\[(?:cite|source):[^\]]*\]\]/giu, "");

  const lines = withoutBlocks
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const proseLines: string[] = [];
  const tableRows: string[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const next = lines[i + 1];
    if (MARKDOWN_TABLE_SEP_ROW_RE.test(line)) {
      continue;
    }
    if (
      isMarkdownTableRowLine(line) &&
      next !== undefined &&
      MARKDOWN_TABLE_SEP_ROW_RE.test(next)
    ) {
      i += 1;
      continue;
    }
    if (isMarkdownTableRowLine(line)) {
      const cells = line
        .split("|")
        .map((c) => c.trim().replace(/\*\*/gu, "").replace(/`/gu, ""))
        .filter((c) => c.length > 0);
      if (cells.length > 0) tableRows.push(cells.join(" "));
      continue;
    }
    proseLines.push(line.replace(/^[#>*-]+[ \t]*/u, ""));
  }

  let cleaned = (
    proseLines.length > 0 ? proseLines.join(" ") : tableRows.join(" · ")
  )
    .replace(/\*\*/gu, "")
    .replace(/~~/gu, "")
    .replace(/`/gu, "")
    .replace(/\|+/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
  if (!cleaned) {
    cleaned = hasWeather ? "Weather forecast" : hasGallery ? "Photos" : "";
  }
  return cleaned.slice(0, 140).replace(/[*`~|\s]+$/u, "");
}

export function toCompanionConversationSummary(
  view: FounderConversationView,
): CompanionConversationSummaryV1 {
  const lastMsg = view.messages.at(-1);
  const preview = lastMsg
    ? formatCompanionConversationPreview(lastMsg.content)
    : "";
  const hasActiveRun = view.runs.some((run) => run.status === "active");
  return {
    ...(view.archived === true ? { archived: true } : {}),
    id: view.id,
    title: view.title,
    updatedAt: view.updatedAt,
    pinned: view.pinned,
    ...(typeof view.projectId === "string" && view.projectId.length > 0
      ? { projectId: view.projectId }
      : {}),
    ...(view.codeWorkspaceId !== undefined
      ? { codeWorkspaceId: view.codeWorkspaceId }
      : {}),
    preview,
    hasActiveRun,
  };
}

function toCompanionToolStep(step: {
  readonly id: string;
  readonly name: string;
  readonly label: string;
  readonly status: string;
  readonly argsPreview?: string;
  readonly durationMs?: number;
}) {
  return {
    id: step.id,
    name: step.name,
    label: step.label,
    status: step.status,
    ...(step.argsPreview ? { argsPreview: step.argsPreview } : {}),
    ...(step.durationMs !== undefined ? { durationMs: step.durationMs } : {}),
  };
}

/** Says on the phone why a question has no finished answer. */
function unfinishedAnswer(
  view: FounderConversationView,
): CompanionChatMessageDtoV1 | undefined {
  const run = view.runs.at(-1);
  if (run?.status !== "retryable" || view.messages.at(-1)?.role !== "user") {
    return undefined;
  }
  const outcome =
    run.safeErrorCode === "cancelled"
      ? "stopped"
      : run.safeErrorCode === "restart_interrupted"
        ? "interrupted"
        : "failed";
  const note =
    outcome === "stopped"
      ? "You stopped this answer."
      : outcome === "interrupted"
        ? "Teyrin closed on your computer before this answer finished."
        : run.errorMessage?.trim() || "This answer couldn't be finished.";
  return {
    id: `${view.id}-run-${run.runId}`,
    role: "assistant",
    content: [phoneReadableAnswerV1(run.partialText.trim()), note]
      .filter(Boolean)
      .join("\n\n"),
    createdAt: view.updatedAt,
    outcome,
    ...(run.route?.displayName ? { modelLabel: run.route.displayName } : {}),
    ...(run.toolSteps?.length
      ? { toolSteps: run.toolSteps.map(toCompanionToolStep) }
      : {}),
  };
}

export function toCompanionConversationDetail(
  view: FounderConversationView,
): CompanionConversationDetailV1 {
  const completedRuns = view.runs.filter((run) => run.status === "completed");
  const runByAssistantId = new Map(
    completedRuns
      .filter((run) => run.assistantMessageId)
      .map((run) => [run.assistantMessageId!, run]),
  );
  let fallbackIdx = 0;

  const everyMessage: CompanionChatMessageDtoV1[] = view.messages.map(
    (msg, index) => {
      if (msg.role === "user") {
        return {
          id: msg.id ?? `${view.id}-msg-${index}`,
          role: "user",
          content: msg.content,
          createdAt: view.updatedAt,
        };
      }
      let matched = msg.id ? runByAssistantId.get(msg.id) : undefined;
      if (!matched && fallbackIdx < completedRuns.length) {
        matched = completedRuns[fallbackIdx];
        fallbackIdx += 1;
      }
      return {
        id: msg.id ?? `${view.id}-msg-${index}`,
        role: "assistant",
        ...answerForOtherDevicesV1(msg.content),
        createdAt: view.updatedAt,
        ...(matched?.thinking ? { thinking: matched.thinking } : {}),
        ...(matched?.route?.displayName
          ? { modelLabel: matched.route.displayName }
          : {}),
        ...(matched?.route?.reason
          ? { routeReason: matched.route.reason }
          : {}),
        ...(matched?.usage?.costUsd !== undefined
          ? { costUsd: matched.usage.costUsd }
          : {}),
        ...(matched?.orchestration
          ? {
              orchestration: toCompanionOrchestrationSummary(
                matched.orchestration,
              ),
            }
          : {}),
        ...(matched?.toolSteps && matched.toolSteps.length > 0
          ? {
              toolSteps: matched.toolSteps.map(toCompanionToolStep),
            }
          : {}),
        ...(matched?.citations && matched.citations.length > 0
          ? {
              citations: matched.citations.map((c, cIdx) => ({
                id: c.sourceId ?? `cite-${cIdx + 1}`,
                title: c.title,
                locator: c.locator,
              })),
            }
          : {}),
        ...(matched?.artifacts && matched.artifacts.length > 0
          ? {
              artifacts: matched.artifacts.map((art) => ({
                artifactId: art.artifactId,
                versionId: art.versionId,
                title: art.title,
                format: art.format,
                sizeBytes: art.sizeBytes,
              })),
            }
          : {}),
      };
    },
  );
  // The phone shows one plain list: the newest version of each question.
  const messages = everyMessage.filter(
    (_, index) => view.messages[index]?.replaced !== true,
  );

  const activeRun = view.runs.find((run) => run.status === "active");
  if (activeRun) {
    messages.push({
      id: `${view.id}-run-${activeRun.runId}`,
      role: "assistant",
      ...answerForOtherDevicesV1(activeRun.partialText),
      createdAt: view.updatedAt,
      ...(activeRun.thinking ? { thinking: activeRun.thinking } : {}),
      ...(activeRun.route?.displayName
        ? { modelLabel: activeRun.route.displayName }
        : {}),
      ...(activeRun.route?.reason
        ? { routeReason: activeRun.route.reason }
        : {}),
      ...(activeRun.orchestration
        ? {
            orchestration: toCompanionOrchestrationSummary(
              activeRun.orchestration,
            ),
          }
        : {}),
      ...(activeRun.toolSteps && activeRun.toolSteps.length > 0
        ? {
            toolSteps: activeRun.toolSteps.map(toCompanionToolStep),
          }
        : {}),
    });
  }

  const unfinished = activeRun ? undefined : unfinishedAnswer(view);
  if (unfinished) messages.push(unfinished);

  return {
    ...(view.archived === true ? { archived: true } : {}),
    id: view.id,
    title: view.title,
    updatedAt: view.updatedAt,
    pinned: view.pinned,
    ...(typeof view.projectId === "string" && view.projectId.length > 0
      ? { projectId: view.projectId }
      : {}),
    ...(view.codeWorkspaceId !== undefined
      ? { codeWorkspaceId: view.codeWorkspaceId }
      : {}),
    ...(activeRun ? { activeRunId: activeRun.runId } : {}),
    messages,
    naturalVoiceAllowed: replyMayUseNaturalVoiceV1(view),
  };
}

export function toCompanionOrchestrationSummary(
  summary: OrchestrationSummaryViewV1,
): CompanionOrchestrationSummaryV1 {
  return {
    workPackageId: summary.workPackageId,
    status: summary.status,
    currentStage: summary.currentStage,
    goal: summary.goal,
    ...(summary.baseBranch ? { baseBranch: summary.baseBranch } : {}),
    ...(summary.worktreeBranch
      ? { worktreeBranch: summary.worktreeBranch }
      : {}),
    cloudEscalated: summary.cloudEscalated,
    spentUsd: summary.spentUsd,
    maxSpendUsd: summary.maxSpendUsd,
    ...(summary.verificationPassed !== undefined
      ? { verificationPassed: summary.verificationPassed }
      : {}),
    ...(summary.verificationSummary
      ? { verificationSummary: summary.verificationSummary }
      : {}),
    ...(summary.mergeCommitSha
      ? { mergeCommitSha: summary.mergeCommitSha }
      : {}),
    ...(summary.escalationReason
      ? { escalationReason: summary.escalationReason }
      : {}),
    ...(summary.completedSteps !== undefined
      ? { completedSteps: summary.completedSteps }
      : {}),
    ...(summary.totalSteps !== undefined
      ? { totalSteps: summary.totalSteps }
      : {}),
    ...(summary.parallelMode !== undefined
      ? { parallelMode: summary.parallelMode }
      : {}),
    ...(summary.activeConcurrency !== undefined
      ? { activeConcurrency: summary.activeConcurrency }
      : {}),
    ...(summary.maxConcurrency !== undefined
      ? { maxConcurrency: summary.maxConcurrency }
      : {}),
    ...(summary.integrationStage
      ? { integrationStage: summary.integrationStage }
      : {}),
    ...(summary.domain ? { domain: summary.domain } : {}),
    ...(summary.steeringCount !== undefined
      ? { steeringCount: summary.steeringCount }
      : {}),
    ...(summary.lastSteeringNote
      ? { lastSteeringNote: summary.lastSteeringNote }
      : {}),
    ...(summary.reviewerModelLabel
      ? { reviewerModelLabel: summary.reviewerModelLabel }
      : {}),
    ...(summary.walletSummary ? { walletSummary: summary.walletSummary } : {}),
    ...(summary.checks && summary.checks.length > 0
      ? {
          checks: summary.checks.map((check) => ({
            name: check.name,
            passed: check.passed,
            ...(check.summary ? { summary: check.summary } : {}),
          })),
        }
      : {}),
    ...(summary.goalSteps && summary.goalSteps.length > 0
      ? {
          goalSteps: summary.goalSteps.map((step) => ({
            id: step.id,
            title: step.title,
            status: step.status,
            ...(step.providerId ? { providerId: step.providerId } : {}),
            ...(step.modelId ? { modelId: step.modelId } : {}),
            ...(step.workerRole ? { workerRole: step.workerRole } : {}),
            ...(step.engine ? { engine: step.engine } : {}),
            ...(step.health ? { health: step.health } : {}),
            ...(step.progressNote ? { progressNote: step.progressNote } : {}),
            ...(step.pausedReason ? { pausedReason: step.pausedReason } : {}),
          })),
        }
      : {}),
  };
}

function buildCompanionModelOptions(
  providerState: FounderProviderState,
  localClis: readonly {
    readonly authStatus?: string;
    readonly disabled?: boolean;
    readonly id: string;
    readonly displayName: string;
    readonly installed: boolean;
    readonly models?: readonly {
      readonly id: string;
      readonly label: string;
    }[];
  }[],
): readonly CompanionModelOptionV1[] {
  const options: CompanionModelOptionV1[] = [
    {
      value: "auto:economy",
      routeId: "auto:economy",
      label: "Auto Economy (lowest verified cost)",
      provider: "Auto",
      local: false,
    },
    {
      value: "auto",
      routeId: "auto",
      label: "Auto Balanced (smart routing)",
      provider: "Auto",
      local: false,
    },
    {
      value: "auto:maximum",
      routeId: "auto:maximum",
      label: "Auto Maximum (flagship quality)",
      provider: "Auto",
      local: false,
    },
    {
      value: "auto:local",
      routeId: "auto:local",
      label: "Auto Local only",
      provider: "Auto",
      local: true,
    },
    {
      value: "auto:custom",
      routeId: "auto:custom",
      label: "Auto Custom team",
      provider: "Auto",
      local: false,
    },
  ];
  const seen = new Set<string>();
  for (const profile of providerState.profiles) {
    if (profile.disabled) continue;
    if (!profile.configured && !profile.local) continue;
    if (profile.modelEntries && profile.modelEntries.length > 0) {
      seen.add(profile.id);
      for (const entry of routersFirst(profile.modelEntries, ({ id }) => id)) {
        options.push({
          value: `${profile.id}|${entry.id}`,
          routeId: profile.id,
          modelId: entry.id,
          label: entry.label,
          provider: profile.provider,
          local: profile.local,
          ...(isFreeCloudModel({
            local: profile.local,
            modelId: entry.id,
            ...(entry.price ? { price: entry.price } : {}),
            providerId: profile.id,
          })
            ? { free: true }
            : {}),
        });
      }
      continue;
    }
    const models =
      profile.models.length > 0
        ? profile.models
        : profile.model
          ? [profile.model]
          : [];
    for (const model of models) {
      options.push({
        value: `${profile.id}|${model}`,
        routeId: profile.id,
        modelId: model,
        label: model,
        provider: profile.provider,
        local: profile.local,
      });
    }
  }
  for (const cli of localClis) {
    if (!cli.installed || cli.disabled || seen.has(cli.id)) continue;
    // Installed but signed out can't answer, so it isn't offered.
    if (["unauthenticated", "expired"].includes(cli.authStatus ?? "")) continue;
    for (const entry of cli.models ?? []) {
      options.push({
        value: `${cli.id}|${entry.id}`,
        routeId: cli.id,
        modelId: entry.id,
        label: entry.label,
        provider: cli.displayName,
        local: false,
      });
    }
  }
  return options;
}

function decodeBase64Attachment(dataBase64: string): Uint8Array {
  const cleaned = dataBase64.replace(/\s+/gu, "");
  const bytes = Buffer.from(cleaned, "base64");
  if (bytes.byteLength === 0 || bytes.byteLength > 10 * 1024 * 1024) {
    throw new TypeError("Attachment must be between 1 byte and 10 MB.");
  }
  return new Uint8Array(bytes);
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function safeEqualStrings(a: string, b: string): boolean {
  const aBuf = Buffer.from(a, "utf8");
  const bBuf = Buffer.from(b, "utf8");
  return aBuf.byteLength === bBuf.byteLength && timingSafeEqual(aBuf, bBuf);
}

const SECRET_SCRUB_PATTERNS: readonly {
  readonly pattern: RegExp;
  readonly replacement: string;
}[] = [
  {
    pattern:
      /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/gu,
    replacement: "[REDACTED_PRIVATE_KEY]",
  },
  {
    pattern: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/gu,
    replacement: "[REDACTED_GITHUB_TOKEN]",
  },
  {
    pattern: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/gu,
    replacement: "[REDACTED_GITHUB_TOKEN]",
  },
  {
    pattern: /\bxox[baprs]-[A-Za-z0-9-]{16,}\b/gu,
    replacement: "[REDACTED_SLACK_TOKEN]",
  },
  {
    pattern: /\bAKIA[0-9A-Z]{16}\b/gu,
    replacement: "[REDACTED_AWS_KEY]",
  },
  {
    pattern: /\bAIza[0-9A-Za-z_-]{30,}\b/gu,
    replacement: "[REDACTED_API_KEY]",
  },
  {
    pattern: /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}\b/gu,
    replacement: "[REDACTED_API_KEY]",
  },
  {
    pattern: /\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{16,}\b/gu,
    replacement: "[REDACTED_API_KEY]",
  },
  {
    pattern: /\bglpat-[A-Za-z0-9_-]{16,}\b/gu,
    replacement: "[REDACTED_GITLAB_TOKEN]",
  },
  {
    pattern: /\bnpm_[A-Za-z0-9]{16,}\b/gu,
    replacement: "[REDACTED_NPM_TOKEN]",
  },
  {
    pattern:
      /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]{4,})?\b/gu,
    replacement: "[REDACTED_JWT]",
  },
  {
    pattern: /(:\/\/)[^\s:@/]+:[^\s@/]+@/gu,
    replacement: "$1[REDACTED_CREDENTIALS]@",
  },
  {
    pattern: /\b(Bearer\s+)[A-Za-z0-9._~+/-]{16,}=*/giu,
    replacement: "$1[REDACTED_TOKEN]",
  },
  {
    pattern:
      /\b((?:api[_-]?key|secret[_-]?key|access[_-]?token|refresh[_-]?token|password|client[_-]?secret)\s*[:=]\s*["']?)[^\s"'\r\n]{8,}(["']?)/giu,
    replacement: "$1[REDACTED]$2",
  },
];

export function scrubDiffSecrets(text: string): string {
  let scrubbed = text;
  for (const { pattern, replacement } of SECRET_SCRUB_PATTERNS) {
    scrubbed = scrubbed.replace(pattern, replacement);
  }
  return scrubbed;
}

export function truncateUtf8Bytes(
  text: string,
  maxBytes: number,
): { readonly text: string; readonly truncated: boolean } {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) {
    return { text, truncated: false };
  }
  const buf = Buffer.from(text, "utf8").subarray(0, maxBytes);
  let sliced = buf.toString("utf8");
  // Drop any trailing replacement character from splitting a multi-byte char.
  if (sliced.endsWith("\uFFFD")) {
    sliced = sliced.slice(0, -1);
  }
  return { text: sliced, truncated: true };
}

export function parseUnifiedDiffFiles(
  diffText: string,
): readonly CompanionMissionControlDiffFileV1[] {
  const files: {
    path: string;
    status: string;
    additions: number;
    deletions: number;
  }[] = [];
  let current:
    | {
        path: string;
        status: string;
        additions: number;
        deletions: number;
      }
    | undefined;
  let inNewFileBlock = false;

  for (const line of diffText.split(/\r?\n/u)) {
    const gitHeader = /^diff --git a\/(.+?) b\/(.+)$/u.exec(line);
    if (gitHeader) {
      inNewFileBlock = false;
      current = {
        path: gitHeader[2]!.trim(),
        status: "modified",
        additions: 0,
        deletions: 0,
      };
      files.push(current);
      continue;
    }
    const newFileBlock = /^--- new file: (.+?) ---$/u.exec(line);
    if (newFileBlock) {
      inNewFileBlock = true;
      current = {
        path: newFileBlock[1]!.replace(/\s*\(unreadable\)$/u, "").trim(),
        status: "added",
        additions: 0,
        deletions: 0,
      };
      files.push(current);
      continue;
    }
    if (!current) continue;
    if (inNewFileBlock) {
      if (line.length > 0 && !/^\S+ \(\s*\d+ lines\)/u.test(line)) {
        current.additions += 1;
      }
      continue;
    }
    if (line.startsWith("new file mode ")) {
      current.status = "added";
    } else if (line.startsWith("deleted file mode ")) {
      current.status = "deleted";
    } else if (line.startsWith("rename from ")) {
      current.status = "renamed";
    } else if (line.startsWith("+") && !line.startsWith("+++ ")) {
      current.additions += 1;
    } else if (line.startsWith("-") && !line.startsWith("--- ")) {
      current.deletions += 1;
    }
  }
  return files;
}

export function toCompanionResourcePressure(
  status: LocalResourceStatusV1 | undefined,
): CompanionMissionControlResourcePressureV1 | undefined {
  if (!status) return undefined;
  const maxLocalConcurrent =
    status.pressureLevel === "critical" || status.heavyBuildActive
      ? 0
      : status.pressureLevel === "warn" || status.highSwap
        ? 1
        : 2;
  return {
    pressureLevel: status.pressureLevel,
    highSwap: status.highSwap,
    heavyBuildActive: status.heavyBuildActive,
    ...(status.loadedModel?.modelId
      ? { loadedModelId: status.loadedModel.modelId }
      : {}),
    maxLocalConcurrent,
  };
}

interface ExtendedGoalStepLike {
  readonly id: string;
  readonly title: string;
  readonly status: string;
  readonly health?: string;
  readonly workerRole?: string;
  readonly route?: { readonly providerId?: string; readonly modelId?: string };
  readonly providerId?: string;
  readonly modelId?: string;
  readonly engine?: string;
  readonly dependencies?: readonly string[];
  readonly branch?: string;
  readonly worktreeBranch?: string;
  readonly commitSha?: string;
  readonly progressNote?: string;
  readonly verificationSummary?: string;
  readonly workerSummary?: string;
  readonly pausedReason?: string;
  readonly lastError?: string;
  readonly startedAt?: string;
  readonly completedAt?: string;
  readonly finishedAt?: string;
}

function toCompanionBuildOperation(operation: {
  readonly authorisedCostUsdCents: number;
  readonly buildNumber: string;
  readonly commitSha: string;
  readonly detail: string;
  readonly environment: string;
  readonly error?: string;
  readonly estimatedCostUsdCents: number;
  readonly finishedAt?: string;
  readonly kind: CompanionBuildKindV1;
  readonly operationId: string;
  readonly platform: CompanionBuildPlatformV1;
  readonly profileId: string;
  readonly projectId: string;
  readonly remoteBuildId?: string;
  readonly stage: string;
  readonly status: string;
  readonly stepCount: number;
  readonly stepIndex: number;
  readonly stepLabel: string;
  readonly updatedAt: string;
  readonly version: string;
}) {
  return {
    authorisedCostUsdCents: operation.authorisedCostUsdCents,
    buildNumber: operation.buildNumber,
    commitSha: operation.commitSha,
    detail: operation.detail,
    environment: operation.environment,
    ...(operation.error ? { error: operation.error } : {}),
    estimatedCostUsdCents: operation.estimatedCostUsdCents,
    ...(operation.finishedAt ? { finishedAt: operation.finishedAt } : {}),
    kind: operation.kind,
    operationId: operation.operationId,
    platform: operation.platform,
    profileId: operation.profileId,
    projectId: operation.projectId,
    ...(operation.remoteBuildId
      ? { remoteBuildId: operation.remoteBuildId }
      : {}),
    stage: operation.stage,
    status: operation.status,
    stepCount: operation.stepCount,
    stepIndex: operation.stepIndex,
    stepLabel: operation.stepLabel,
    updatedAt: operation.updatedAt,
    version: operation.version,
  } satisfies CompanionBuildOperationV1;
}

function toCompanionReleaseRun(
  runtime: FounderDesktopRuntime,
  run: {
    readonly attempt: number;
    readonly buildId?: string;
    readonly buildNumber: string;
    readonly commitSha: string;
    readonly destinationId: string;
    readonly platform: CompanionReleaseRunV1["platform"];
    readonly runId: string;
    readonly stage: CompanionReleaseRunV1["stage"];
    readonly track?: string;
    readonly updatedAt: string;
    readonly version: string;
  },
): CompanionReleaseRunV1 {
  let statusText: string;
  try {
    statusText = runtime.describeProjectRelease(run.runId);
  } catch {
    statusText = `Release is ${run.stage}.`;
  }
  return {
    attempt: run.attempt,
    ...(run.buildId ? { buildId: run.buildId } : {}),
    buildNumber: run.buildNumber,
    commitSha: run.commitSha,
    destinationId: run.destinationId,
    platform: run.platform,
    runId: run.runId,
    stage: run.stage,
    statusText,
    ...(run.track ? { track: run.track } : {}),
    updatedAt: run.updatedAt,
    version: run.version,
  };
}

export function toCompanionMissionControlCampaign(
  goal: GoalRunStateV1,
): CompanionMissionControlCampaignV1 {
  const extGoal = goal as GoalRunStateV1 & {
    readonly maxConcurrency?: number;
    readonly reservedSpendUsd?: number;
    readonly reservedUsd?: number;
  };
  const steps: CompanionMissionControlStepV1[] = goal.steps.map((rawStep) => {
    const step = rawStep as ExtendedGoalStepLike;
    const providerId =
      step.route?.providerId ??
      step.providerId ??
      goal.localWorkerRoute?.providerId;
    const modelId =
      step.route?.modelId ?? step.modelId ?? goal.localWorkerRoute?.modelId;
    const branch =
      step.branch ?? step.worktreeBranch ?? (goal.worktreeBranch || undefined);
    const progressNote =
      step.progressNote ?? step.verificationSummary ?? step.workerSummary;
    const pausedReason = step.pausedReason ?? step.lastError;
    const completedAt = step.completedAt ?? step.finishedAt;
    return {
      stepId: step.id,
      title: step.title,
      status: step.status,
      ...(step.health ? { health: step.health } : {}),
      ...(step.workerRole ? { workerRole: step.workerRole } : {}),
      ...(providerId ? { providerId } : {}),
      ...(modelId ? { modelId } : {}),
      ...(step.engine ? { engine: step.engine } : {}),
      ...(step.dependencies && step.dependencies.length > 0
        ? { dependencies: [...step.dependencies] }
        : {}),
      ...(branch ? { branch } : {}),
      ...(step.commitSha ? { commitSha: step.commitSha } : {}),
      ...(progressNote ? { progressNote } : {}),
      ...(pausedReason ? { pausedReason } : {}),
      ...(step.startedAt ? { startedAt: step.startedAt } : {}),
      ...(completedAt ? { completedAt } : {}),
    };
  });
  const activeConcurrency = steps.filter((s) => s.status === "running").length;
  const maxConcurrency = Math.max(
    1,
    extGoal.maxConcurrency ?? activeConcurrency,
  );
  const reservedUsd = extGoal.reservedSpendUsd ?? extGoal.reservedUsd ?? 0;
  return {
    goalRunId: goal.goalRunId,
    ...(goal.conversationId ? { conversationId: goal.conversationId } : {}),
    ...(goal.projectId ? { projectId: goal.projectId } : {}),
    title: goal.goal,
    status: goal.status,
    activeConcurrency,
    maxConcurrency,
    spentUsd: goal.spentUsd,
    reservedUsd,
    budgetUsd: goal.maxSpendUsd,
    ...(goal.baseBranch ? { baseBranch: goal.baseBranch } : {}),
    ...(goal.baseHeadSha ? { baseHeadSha: goal.baseHeadSha } : {}),
    ...(goal.finalVerification?.commitSha
      ? { verifiedCommitSha: goal.finalVerification.commitSha }
      : {}),
    ...(goal.worktreeBranch ? { worktreeBranch: goal.worktreeBranch } : {}),
    ...(goal.finalVerification !== undefined
      ? { verificationPassed: goal.finalVerification.passed }
      : {}),
    ...(goal.finalVerification?.summary
      ? { verificationSummary: goal.finalVerification.summary }
      : {}),
    steps,
    updatedAt: goal.updatedAt,
  };
}

export async function buildMissionControlSnapshot(
  runtime: Pick<FounderDesktopRuntime, "listGoalRuns"> &
    Partial<Pick<FounderDesktopRuntime, "getLocalResourceStatus">>,
): Promise<CompanionMissionControlResponseV1> {
  const goals =
    typeof runtime.listGoalRuns === "function"
      ? await runtime.listGoalRuns()
      : [];
  const campaigns = await Promise.all(
    [...goals]
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .map(async (goal): Promise<CompanionMissionControlCampaignV1> => {
        const campaign = toCompanionMissionControlCampaign(goal);
        const terminal =
          goal.status === "completed" || goal.status === "cancelled";
        if (!terminal && goal.worktreePath) {
          const info = await lstat(goal.worktreePath).catch(() => undefined);
          if (!info?.isDirectory() || info.isSymbolicLink()) {
            return { ...campaign, worktreeMissing: true };
          }
        }
        return campaign;
      }),
  );
  let resourceStatus: LocalResourceStatusV1 | undefined;
  if (typeof runtime.getLocalResourceStatus === "function") {
    try {
      resourceStatus = runtime.getLocalResourceStatus();
    } catch {
      resourceStatus = undefined;
    }
  }
  const resourcePressure = toCompanionResourcePressure(resourceStatus);
  return {
    campaigns,
    ...(resourcePressure ? { resourcePressure } : {}),
  };
}

export async function buildMissionControlDiff(
  runtime: Pick<
    FounderDesktopRuntime,
    "listGoalRuns" | "readOrchestrationReview"
  >,
  goalRunId: string,
): Promise<CompanionMissionControlDiffResponseV1> {
  const goals = await runtime.listGoalRuns();
  const goal = goals.find((item) => item.goalRunId === goalRunId);
  if (!goal) {
    throw new CompanionResourceNotFoundError(
      `Campaign "${goalRunId}" was not found in the active project.`,
    );
  }
  const review = await runtime.readOrchestrationReview(
    goal.goalRunId,
    goal.goalRunId,
  );
  const scrubbed = scrubDiffSecrets(review.text);
  const files = parseUnifiedDiffFiles(scrubbed);
  const bounded = truncateUtf8Bytes(scrubbed, MAX_MISSION_CONTROL_DIFF_BYTES);
  return {
    goalRunId: goal.goalRunId,
    ...(goal.baseHeadSha ? { baseHeadSha: goal.baseHeadSha } : {}),
    ...(goal.finalVerification?.commitSha
      ? { verifiedCommitSha: goal.finalVerification.commitSha }
      : {}),
    files,
    diffText: bounded.text,
    truncated: review.truncated || bounded.truncated,
  };
}
