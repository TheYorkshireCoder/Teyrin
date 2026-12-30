export const COMPANION_PROTOCOL_VERSION = "2026-12-05.2" as const;

export type CompanionPlatformV1 = "android" | "ios";

export type CompanionWsEventTypeV1 =
  | "connected"
  | "chat.event"
  | "chat.run_started"
  | "chat.run_finished"
  | "approvals.changed"
  | "safety.bypass_permissions_changed"
  | "briefing.completed"
  | "conversations.changed"
  | "mission_control.changed"
  | "proactive.inbox_changed"
  | "replay.gap"
  | "pong";

export const COMPANION_EXECUTION_ENGINE_IDS = [
  "auto",
  "native",
  "opencode",
  "claude-cli",
  "codex-cli",
  "gemini-cli",
  "antigravity-cli",
] as const;

export type CompanionExecutionEngineIdV1 =
  (typeof COMPANION_EXECUTION_ENGINE_IDS)[number];

export const COMPANION_MISSION_CONTROL_STEP_ACTIONS = [
  "pause",
  "resume",
  "cancel",
  "retry",
] as const;

export type CompanionMissionControlStepActionV1 =
  (typeof COMPANION_MISSION_CONTROL_STEP_ACTIONS)[number];

export interface CompanionQrPairingPayloadV1 {
  readonly version: 1;
  readonly serverUrl: string;
  readonly pairingCode: string;
  readonly hostName: string;
  readonly fingerprint: string;
  readonly expiresAt: string;
}

export interface CompanionPairRequestV1 {
  readonly pairingCode: string;
  readonly deviceName: string;
  readonly platform: CompanionPlatformV1;
  readonly appVersion: string;
}

export interface CompanionPairResponseV1 {
  readonly deviceId: string;
  readonly accessToken: string;
  readonly hostName: string;
  readonly protocolVersion: string;
}

export interface CompanionDeviceSummaryV1 {
  readonly deviceId: string;
  readonly deviceName: string;
  readonly platform: CompanionPlatformV1;
  readonly pairedAt: string;
  readonly lastSeenAt: string;
  readonly revoked: boolean;
}

export interface CompanionStatusV1 {
  readonly enabled: boolean;
  readonly running: boolean;
  readonly port: number | null;
  readonly tailscaleDnsName: string | null;
  readonly tailscaleServeActive: boolean;
  readonly serverUrl: string | null;
  readonly keepAwake: boolean;
  readonly connectedClients: number;
  readonly devices: readonly CompanionDeviceSummaryV1[];
}

export interface CompanionWsEventV1 {
  readonly seq: number;
  readonly occurredAt: string;
  readonly type: CompanionWsEventTypeV1;
  readonly payload: Record<string, unknown>;
}

export interface CompanionChatStartRequestV1 {
  /**
   * A stable id for this message (the phone's outbox id). A retry with the same
   * id returns the run already started instead of starting a duplicate.
   */
  readonly clientMessageId?: string;
  readonly conversationId?: string;
  readonly projectId?: string;
  readonly codeWorkspaceId?: string | null;
  readonly prompt: string;
  readonly routeId?: string;
  readonly modelId?: string;
  readonly chatMode?: "ask" | "auto" | "plan" | "build" | "orchestrate";
  readonly attachmentIds?: readonly string[];
  readonly ephemeralAttachmentIds?: readonly string[];
  readonly privacyMode?: "standard" | "incognito";
  readonly incognitoLocalOnly?: boolean;
  readonly budgetUsd?: number;
  readonly engineId?: CompanionExecutionEngineIdV1;
}

export interface CompanionIncognitoAttachmentUploadRequestV1 {
  readonly fileName: string;
  readonly mimeType: string;
  readonly dataBase64: string;
  readonly conversationId?: string;
}

export interface CompanionIncognitoAttachmentUploadResponseV1 {
  readonly ephemeralAttachmentId: string;
  readonly fileName: string;
  readonly mediaType: string;
  readonly sizeBytes: number;
}

export interface CompanionMissionControlStepV1 {
  readonly stepId: string;
  readonly title: string;
  readonly status: string;
  readonly health?: string;
  readonly workerRole?: string;
  readonly providerId?: string;
  readonly modelId?: string;
  readonly engine?: string;
  readonly dependencies?: readonly string[];
  readonly branch?: string;
  readonly commitSha?: string;
  readonly progressNote?: string;
  readonly pausedReason?: string;
  readonly startedAt?: string;
  readonly completedAt?: string;
}

export interface CompanionMissionControlCampaignV1 {
  readonly goalRunId: string;
  readonly conversationId?: string;
  readonly projectId?: string;
  readonly title: string;
  readonly status: string;
  readonly activeConcurrency: number;
  readonly maxConcurrency: number;
  readonly spentUsd: number;
  readonly reservedUsd: number;
  readonly budgetUsd: number;
  readonly baseBranch?: string;
  readonly baseHeadSha?: string;
  readonly verifiedCommitSha?: string;
  readonly worktreeBranch?: string;
  readonly verificationPassed?: boolean;
  readonly verificationSummary?: string;
  readonly worktreeMissing?: boolean;
  readonly steps: readonly CompanionMissionControlStepV1[];
  readonly updatedAt: string;
}

export interface CompanionMissionControlResourcePressureV1 {
  readonly pressureLevel: string;
  readonly highSwap: boolean;
  readonly heavyBuildActive: boolean;
  readonly loadedModelId?: string;
  readonly maxLocalConcurrent: number;
}

export interface CompanionMissionControlResponseV1 {
  readonly campaigns: readonly CompanionMissionControlCampaignV1[];
  readonly resourcePressure?: CompanionMissionControlResourcePressureV1;
}

export interface CompanionMissionControlStepActionResponseV1 {
  readonly ok: true;
  readonly campaign: CompanionMissionControlCampaignV1;
}

export interface CompanionMissionControlDiffFileV1 {
  readonly path: string;
  readonly status: string;
  readonly additions: number;
  readonly deletions: number;
}

export interface CompanionMissionControlDiffResponseV1 {
  readonly goalRunId: string;
  readonly baseHeadSha?: string;
  readonly verifiedCommitSha?: string;
  readonly files: readonly CompanionMissionControlDiffFileV1[];
  readonly diffText: string;
  readonly truncated: boolean;
}

export interface CompanionMissionControlMergeRequestV1 {
  readonly expectedCommitSha: string;
}

export interface CompanionMissionControlMergeResponseV1 {
  readonly ok: true;
  readonly mergeCommitSha?: string;
  readonly campaign: CompanionMissionControlCampaignV1;
}

export interface CompanionMissionControlDismissResponseV1 {
  readonly ok: true;
  readonly goalRunId: string;
  readonly removed: boolean;
}

export interface CompanionChiefOfStaffSectionV1 {
  readonly kind: "today" | "waiting" | "commitments" | "moved" | "decisions";
  readonly title: string;
  readonly items: readonly string[];
}

export interface CompanionChiefOfStaffSourceCoverageV1 {
  readonly source: "inbox" | "calendar" | "commitments" | "specialists";
  readonly status:
    | "fresh"
    | "ok"
    | "off"
    | "paused"
    | "never_checked"
    | "stale"
    | "partial"
    | "failed"
    | "unavailable"
    | "not_connected"
    | "demo";
  readonly detail?: string;
  readonly checkedAt?: string;
  readonly windowLabel?: string;
  readonly account?: string;
}

export interface CompanionChiefOfStaffProposalV1 {
  readonly id: string;
  readonly targetAgentId?: string;
  readonly targetAgentName: string;
  readonly roleTemplate: string;
  readonly objective: string;
  readonly rationale: string;
  readonly estimatedCostUsdCents: number;
  readonly requiresOwnerApproval: true;
  readonly status?:
    | "pending"
    | "claimed"
    | "approved"
    | "blocked"
    | "interrupted"
    | "dismissed"
    | "completed"
    | "failed";
  readonly blockedReason?: string;
  readonly attemptId?: string;
  readonly resultId?: string;
  readonly resultSummary?: string;
  readonly hidden?: boolean;
}

export interface CompanionChiefOfStaffBriefingV1 {
  readonly generatedAt: string;
  readonly agentId?: string;
  readonly headline?: string;
  readonly summary: string;
  readonly activeProjectCount: number;
  readonly activeSpecialistCount: number;
  readonly pendingInboxCount: number;
  readonly spentTodayUsdCents: number;
  readonly priorities: readonly string[];
  readonly sections?: readonly CompanionChiefOfStaffSectionV1[];
  readonly proposals: readonly CompanionChiefOfStaffProposalV1[];
  readonly dismissedProposalIds?: readonly string[];
  readonly usedAiSynthesis?: boolean;
  readonly coverage?: readonly CompanionChiefOfStaffSourceCoverageV1[];
}

export interface CompanionChiefOfStaffResponseV1 {
  readonly briefing: CompanionChiefOfStaffBriefingV1 | null;
  readonly activeSpecialistCount: number;
}

export interface CompanionIncognitoClearRequestV1 {
  readonly conversationId: string;
}

export interface CompanionChatCancelRequestV1 {
  readonly runId: string;
  readonly conversationId?: string;
}

export type CompanionApprovalDecisionV1 =
  | "allow_once"
  | "allow_pattern"
  | "allow_session"
  | "always_allow"
  | "deny"
  | "deny_session";

export interface CompanionApprovalScopeV1 {
  readonly argumentPattern?: string;
  readonly expiresAt?: string;
  readonly maxUses?: number;
  readonly operation?: string;
  readonly permittedDomains?: readonly string[];
  readonly projectId?: string;
  readonly targetBranch?: string;
  readonly targetOrigin?: string;
  readonly workspaceId?: string;
  readonly worktreePath?: string;
}

export interface CompanionApprovalDecisionRequestV1 {
  readonly approvalId: string;
  readonly commandPattern?: string;
  readonly decision: CompanionApprovalDecisionV1;
  readonly denyScope?: CompanionApprovalScopeV1;
  readonly expiresAt?: string;
  readonly maxUses?: number;
  readonly pattern?: string;
  readonly payloadDigest?: string;
  readonly reason?: string;
  readonly scope?: CompanionApprovalScopeV1;
}

export interface CompanionAttachmentUploadRequestV1 {
  readonly clientUploadId?: string;
  readonly fileName: string;
  readonly mimeType: string;
  readonly dataBase64: string;
  readonly conversationId?: string;
  readonly projectId?: string;
}

export interface CompanionConversationSummaryV1 {
  readonly archived?: boolean;
  readonly id: string;
  readonly title: string;
  readonly updatedAt: string;
  readonly pinned: boolean;
  readonly projectId?: string;
  readonly codeWorkspaceId?: string | null;
  readonly preview: string;
  readonly hasActiveRun: boolean;
}

export interface CompanionConnectionItemV1 {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly category: string;
  readonly kind: string;
  readonly logoKey?: string;
  readonly connected: boolean;
  readonly enabled?: boolean;
  readonly mcpServerId?: string;
  readonly canToggle?: boolean;
  readonly canRemove?: boolean;
  readonly canTest?: boolean;
  readonly setupNote?: string;
}

export interface CompanionConnectionsResponseV1 {
  readonly connections: readonly CompanionConnectionItemV1[];
}

export interface CompanionConnectionOpenResponseV1 {
  readonly opened: boolean;
  readonly connectionId: string;
  readonly message?: string;
}

export interface CompanionOrchestrationStepV1 {
  readonly id: string;
  readonly title: string;
  readonly status: string;
  readonly providerId?: string;
  readonly modelId?: string;
  readonly workerRole?: string;
  readonly engine?: string;
  readonly health?: "healthy" | "degraded" | "stalled";
  readonly progressNote?: string;
  readonly pausedReason?: string;
}

export interface CompanionOrchestrationCheckV1 {
  readonly name: string;
  readonly passed: boolean;
  readonly summary?: string;
}

export interface CompanionOrchestrationSummaryV1 {
  readonly workPackageId: string;
  readonly status: string;
  readonly currentStage: string;
  readonly goal: string;
  readonly baseBranch?: string;
  readonly worktreeBranch?: string;
  readonly cloudEscalated: boolean;
  readonly spentUsd: number;
  readonly maxSpendUsd: number;
  readonly verificationPassed?: boolean;
  readonly verificationSummary?: string;
  readonly mergeCommitSha?: string;
  readonly escalationReason?: string;
  readonly completedSteps?: number;
  readonly totalSteps?: number;
  readonly parallelMode?: boolean;
  readonly activeConcurrency?: number;
  readonly maxConcurrency?: number;
  readonly integrationStage?: string;
  readonly domain?: "coding" | "research" | "documents" | "general";
  readonly steeringCount?: number;
  readonly lastSteeringNote?: string;
  readonly reviewerModelLabel?: string;
  readonly walletSummary?: string;
  readonly checks?: readonly CompanionOrchestrationCheckV1[];
  readonly goalSteps?: readonly CompanionOrchestrationStepV1[];
}

export interface CompanionOrchestrateSteerRequestV1 {
  readonly workPackageId: string;
  readonly note: string;
}

export interface CompanionOrchestrateSteerResponseV1 {
  readonly queued: boolean;
  readonly workPackageId: string;
  readonly queueLength: number;
}

export interface CompanionChatMessageDtoV1 {
  readonly id: string;
  readonly role: "user" | "assistant";
  readonly content: string;
  readonly createdAt: string;
  readonly thinking?: string;
  readonly modelLabel?: string;
  readonly routeReason?: string;
  readonly costUsd?: number;
  /** Set when the answer ended early. `content` already says so in words. */
  readonly outcome?: "failed" | "interrupted" | "stopped";
  readonly orchestration?: CompanionOrchestrationSummaryV1;
  readonly toolSteps?: readonly {
    readonly id: string;
    readonly name: string;
    readonly label: string;
    readonly status: string;
    readonly argsPreview?: string;
    readonly durationMs?: number;
  }[];
  readonly citations?: readonly {
    readonly id: string;
    readonly title: string;
    readonly locator: string;
  }[];
  readonly artifacts?: readonly {
    readonly artifactId: string;
    readonly versionId: string;
    readonly title: string;
    readonly format: string;
    readonly sizeBytes: number;
  }[];
}

export interface CompanionConversationDetailV1 {
  readonly id: string;
  readonly title: string;
  readonly updatedAt: string;
  readonly pinned: boolean;
  readonly projectId?: string;
  readonly codeWorkspaceId?: string | null;
  readonly activeRunId?: string;
  readonly messages: readonly CompanionChatMessageDtoV1[];
}

export interface CompanionProjectSummaryV1 {
  readonly id: string;
  readonly name: string;
  readonly parentProjectId?: string;
  readonly description?: string;
  readonly updatedAt: string;
  readonly conversationCount: number;
}

export interface CompanionCodeWorkspaceSummaryV1 {
  readonly id: string;
  readonly name: string;
  readonly projectId?: string;
  readonly branch?: string;
  readonly mode: string;
  readonly execution?: string;
  readonly hostPathLabel?: string;
}

export interface CompanionCapabilitiesV1 {
  readonly chatModesV1?: boolean;
  readonly codeWorkspacesV1?: boolean;
  readonly missionControlV1?: boolean;
  readonly incognitoAttachmentsV1?: boolean;
  /** Build and release monitoring, artifact download and release actions. */
  readonly buildReleaseV1?: boolean;
  /** Toggle Bypass Permissions mode from the paired companion app. */
  readonly bypassPermissionsV1?: boolean;
  readonly automationsV1?: boolean;
}

/* ------------------------------------------------------------------------- */
/* Build and release management (additive, 2026-12-06)                       */
/* ------------------------------------------------------------------------- */

export type CompanionBuildPlatformV1 =
  "android" | "ios" | "linux" | "macos" | "web" | "windows";

export type CompanionBuildKindV1 =
  "debug" | "preview" | "production" | "release" | "test";

export interface CompanionBuildArtifactV1 {
  readonly artifactId: string;
  readonly buildId: string;
  readonly buildKind: CompanionBuildKindV1;
  readonly buildNumber: string;
  readonly commitSha: string;
  readonly fileName: string;
  readonly platform: CompanionBuildPlatformV1;
  readonly projectName: string;
  readonly sha256: string;
  readonly signingStatus: string;
  readonly sizeBytes: number;
  readonly version: string;
}

export interface CompanionReleaseRunV1 {
  readonly attempt: number;
  readonly buildId?: string;
  readonly buildNumber: string;
  readonly commitSha: string;
  readonly destinationId: string;
  readonly platform: CompanionBuildPlatformV1;
  readonly runId: string;
  readonly stage: string;
  readonly statusText: string;
  readonly track?: string;
  readonly updatedAt: string;
  readonly version: string;
}

export interface CompanionBuildOperationV1 {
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
}

export interface CompanionBuildStartResponseV1 {
  readonly operation?: CompanionBuildOperationV1;
  readonly started: boolean;
}

export interface CompanionBuildReleaseResponseV1 {
  readonly activeBuildIds: readonly string[];
  readonly artifacts: readonly CompanionBuildArtifactV1[];
  readonly operations?: readonly CompanionBuildOperationV1[];
  readonly destinations: readonly {
    readonly id: string;
    readonly kind: string;
    readonly label: string;
    readonly profileId: string;
    readonly profileName: string;
    readonly defaultTrack?: string;
    readonly platform: CompanionBuildPlatformV1;
  }[];
  readonly profiles: readonly {
    readonly profileId: string;
    readonly projectId: string;
    readonly projectName: string;
    readonly platforms: readonly CompanionBuildPlatformV1[];
  }[];
  readonly runs: readonly CompanionReleaseRunV1[];
  readonly workspaces: readonly {
    readonly hostCapable: boolean;
    readonly id: string;
    readonly name: string;
  }[];
}

export interface CompanionBuildPlanRequestV1 {
  readonly kind: CompanionBuildKindV1;
  readonly platform: CompanionBuildPlatformV1;
  readonly profileId: string;
  readonly version?: string;
  readonly workspaceId: string;
}

export interface CompanionBuildPlanResponseV1 {
  readonly blockers: readonly string[];
  readonly commands: readonly string[];
  readonly environment: string;
  readonly estimatedCostUsdCents: number;
  readonly planId: string;
  readonly platform: CompanionBuildPlatformV1;
}

export interface CompanionBuildStartRequestV1 {
  readonly destinationId?: string;
  readonly kind: CompanionBuildKindV1;
  readonly planId: string;
  readonly platform: CompanionBuildPlatformV1;
  readonly profileId: string;
  readonly track?: string;
  readonly version?: string;
  readonly workspaceId: string;
}

export interface CompanionReleaseApprovalV1 {
  readonly approvalDigest: string;
  readonly fields: readonly {
    readonly label: string;
    readonly value: string;
  }[];
  readonly run: CompanionReleaseRunV1;
}

export interface CompanionReleaseActionRequestV1 {
  readonly action: "approve_upload" | "cancel" | "poll" | "publish" | "retry";
  readonly digest?: string;
  readonly userFraction?: number;
}

export interface CompanionProjectsResponseV1 {
  readonly activeProjectId: string;
  readonly projects: readonly CompanionProjectSummaryV1[];
  readonly codeWorkspaces?: readonly CompanionCodeWorkspaceSummaryV1[];
  readonly activeCodeWorkspaceId?: string | null;
}

export interface CompanionCodeWorkspacesResponseV1 {
  readonly codeWorkspaces: readonly CompanionCodeWorkspaceSummaryV1[];
  readonly activeCodeWorkspaceId: string | null;
}

export interface CompanionSelectCodeWorkspaceRequestV1 {
  readonly codeWorkspaceId: string | null;
}

export interface CompanionSelectCodeWorkspaceResponseV1 {
  readonly activeCodeWorkspaceId: string | null;
}

export interface CompanionBypassPermissionsRequestV1 {
  readonly enabled: boolean;
}

export interface CompanionBypassPermissionsResponseV1 {
  readonly enabled: boolean;
  /**
   * The phone asked to turn Bypass on. It stays off until the owner confirms
   * on the computer; the change event then reports it.
   */
  readonly pendingDesktopConfirmation?: boolean;
}

export interface CompanionBootstrapResponseV1 {
  readonly hostName: string;
  readonly protocolVersion: string;
  readonly capabilities?: CompanionCapabilitiesV1;
  readonly latestSeq: number;
  readonly models: readonly CompanionModelOptionV1[];
  readonly conversations: readonly CompanionConversationSummaryV1[];
  readonly projects: readonly CompanionProjectSummaryV1[];
  readonly activeProjectId: string;
  readonly codeWorkspaces?: readonly CompanionCodeWorkspaceSummaryV1[];
  readonly activeCodeWorkspaceId?: string | null;
  readonly pendingApprovals: readonly unknown[];
  readonly briefings: readonly CompanionBriefingSummaryV1[];
  /** Scheduled automations. Missing from desktops older than automationsV1. */
  readonly automations?: readonly CompanionAutomationV1[];
  readonly bypassPermissions?: boolean;
  readonly tokenExpiresAt?: string;
}

/** One scheduled automation, as the phone lists it. */
export interface CompanionAutomationV1 {
  readonly scheduleId: string;
  readonly name: string;
  readonly enabled: boolean;
  /** When it runs, in plain words, for example "Weekdays at 08:00". */
  readonly when: string;
  readonly nextRunAt?: string;
}

export interface CompanionAutomationsResponseV1 {
  readonly automations: readonly CompanionAutomationV1[];
}

export interface CompanionBriefingSummaryV1 {
  readonly scheduleId: string;
  readonly scheduleName: string;
  readonly runId: string;
  readonly status: string;
  readonly completedAt: string;
  readonly summary: string;
  readonly conversationId?: string;
}

export interface CompanionModelOptionV1 {
  readonly value: string;
  readonly routeId: string;
  readonly modelId?: string;
  readonly label: string;
  readonly provider: string;
  readonly local: boolean;
}

const PAIRING_CODE_RE = /^[A-Za-z0-9_-]{12,128}$/u;
const FINGERPRINT_RE = /^[A-Za-z0-9:_-]{8,128}$/u;
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;
const COMMIT_SHA_RE = /^[0-9a-f]{7,64}$/iu;
const MIME_TYPE_RE = /^[a-z0-9][a-z0-9.+-]{0,63}\/[a-z0-9][a-z0-9.+-]{0,63}$/iu;
const EXECUTION_ENGINE_SET = new Set<string>(COMPANION_EXECUTION_ENGINE_IDS);
const MISSION_CONTROL_STEP_ACTION_SET = new Set<string>(
  COMPANION_MISSION_CONTROL_STEP_ACTIONS,
);
const MAX_CHAT_BUDGET_USD = 500;
const MAX_EPHEMERAL_ATTACHMENT_BASE64_CHARS = 12_000_000;
const APPROVAL_DECISIONS = new Set<CompanionApprovalDecisionV1>([
  "allow_once",
  "allow_pattern",
  "allow_session",
  "always_allow",
  "deny",
  "deny_session",
]);

function asPlainObject(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError(`${label} must be a JSON object.`);
  }
  return value as Record<string, unknown>;
}

function readRequiredString(
  record: Record<string, unknown>,
  key: string,
  maxLength: number,
): string {
  const raw = record[key];
  if (typeof raw !== "string") {
    throw new TypeError(`${key} must be a string.`);
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > maxLength) {
    throw new TypeError(
      `${key} must be between 1 and ${maxLength} characters.`,
    );
  }
  return trimmed;
}

function readOptionalId(
  record: Record<string, unknown>,
  key: string,
): string | undefined {
  const raw = record[key];
  if (raw === undefined) return undefined;
  if (typeof raw !== "string" || !ID_RE.test(raw)) {
    throw new TypeError(`${key} is not a valid identifier.`);
  }
  return raw;
}

export function assertValidHttpsServerUrl(value: string): string {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new TypeError("serverUrl must be a valid URL.");
  }
  if (parsed.protocol !== "https:") {
    throw new TypeError("serverUrl must use https://.");
  }
  if (parsed.username || parsed.password) {
    throw new TypeError("serverUrl must not include credentials.");
  }
  return parsed.origin;
}

export function assertValidIsoTimestamp(value: string, label: string): string {
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) {
    throw new TypeError(`${label} must be a valid ISO timestamp.`);
  }
  return new Date(ms).toISOString();
}

export function encodePairingUri(payload: CompanionQrPairingPayloadV1): string {
  const validated = validateQrPairingPayload(payload);
  const params = new URLSearchParams({
    v: "1",
    url: validated.serverUrl,
    code: validated.pairingCode,
    host: validated.hostName,
    fp: validated.fingerprint,
    exp: validated.expiresAt,
  });
  return `teyrin-pair://v1?${params.toString()}`;
}

export function parsePairingUri(uri: string): CompanionQrPairingPayloadV1 {
  if (typeof uri !== "string" || uri.trim().length === 0) {
    throw new TypeError("Pairing URI must be a non-empty string.");
  }
  let parsed: URL;
  try {
    parsed = new URL(uri.trim());
  } catch {
    throw new TypeError("Pairing URI is malformed.");
  }
  if (parsed.protocol !== "teyrin-pair:" || parsed.hostname !== "v1") {
    throw new TypeError("Unsupported pairing URI scheme or version.");
  }
  const v = parsed.searchParams.get("v");
  if (v !== "1") {
    throw new TypeError("Unsupported pairing payload version.");
  }
  return validateQrPairingPayload({
    version: 1,
    serverUrl: parsed.searchParams.get("url"),
    pairingCode: parsed.searchParams.get("code"),
    hostName: parsed.searchParams.get("host"),
    fingerprint: parsed.searchParams.get("fp"),
    expiresAt: parsed.searchParams.get("exp"),
  });
}

export function validateQrPairingPayload(
  value: unknown,
): CompanionQrPairingPayloadV1 {
  const record = asPlainObject(value, "Pairing payload");
  if (record["version"] !== 1) {
    throw new TypeError("Pairing payload version must be 1.");
  }
  const serverUrl = assertValidHttpsServerUrl(
    readRequiredString(record, "serverUrl", 512),
  );
  const pairingCode = readRequiredString(record, "pairingCode", 128);
  if (!PAIRING_CODE_RE.test(pairingCode)) {
    throw new TypeError("pairingCode format is invalid.");
  }
  const hostName = readRequiredString(record, "hostName", 128);
  const fingerprint = readRequiredString(record, "fingerprint", 128);
  if (!FINGERPRINT_RE.test(fingerprint)) {
    throw new TypeError("fingerprint format is invalid.");
  }
  const expiresAt = assertValidIsoTimestamp(
    readRequiredString(record, "expiresAt", 64),
    "expiresAt",
  );
  return {
    version: 1,
    serverUrl,
    pairingCode,
    hostName,
    fingerprint,
    expiresAt,
  };
}

export function validatePairRequest(value: unknown): CompanionPairRequestV1 {
  const record = asPlainObject(value, "Pair request");
  const pairingCode = readRequiredString(record, "pairingCode", 128);
  if (!PAIRING_CODE_RE.test(pairingCode)) {
    throw new TypeError("pairingCode format is invalid.");
  }
  const deviceName = readRequiredString(record, "deviceName", 120);
  const platform = record["platform"];
  if (platform !== "android" && platform !== "ios") {
    throw new TypeError("platform must be 'android' or 'ios'.");
  }
  const appVersion = readRequiredString(record, "appVersion", 64);
  return {
    pairingCode,
    deviceName,
    platform,
    appVersion,
  };
}

function readOptionalNullableId(
  record: Record<string, unknown>,
  key: string,
): string | null | undefined {
  const raw = record[key];
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  if (typeof raw !== "string" || !ID_RE.test(raw)) {
    throw new TypeError(`${key} is not a valid identifier.`);
  }
  return raw;
}

export function validateChatStartRequest(
  value: unknown,
): CompanionChatStartRequestV1 {
  const record = asPlainObject(value, "Chat start request");
  const conversationId = readOptionalId(record, "conversationId");
  const clientMessageId = readOptionalId(record, "clientMessageId");
  const projectId = readOptionalId(record, "projectId");
  const codeWorkspaceId = readOptionalNullableId(record, "codeWorkspaceId");
  const chatMode = record["chatMode"];
  if (
    chatMode !== undefined &&
    chatMode !== "ask" &&
    chatMode !== "auto" &&
    chatMode !== "plan" &&
    chatMode !== "build" &&
    chatMode !== "orchestrate"
  ) {
    throw new TypeError("chatMode is unsupported.");
  }
  const prompt = readRequiredString(record, "prompt", 64_000);
  const routeId =
    record["routeId"] === undefined
      ? undefined
      : readRequiredString(record, "routeId", 64);
  const modelId =
    record["modelId"] === undefined
      ? undefined
      : readRequiredString(record, "modelId", 128);
  let attachmentIds: readonly string[] | undefined;
  if (record["attachmentIds"] !== undefined) {
    if (!Array.isArray(record["attachmentIds"])) {
      throw new TypeError("attachmentIds must be an array.");
    }
    if (record["attachmentIds"].length > 16) {
      throw new TypeError("At most 16 attachments may be included per turn.");
    }
    attachmentIds = record["attachmentIds"].map((item) => {
      if (typeof item !== "string" || !ID_RE.test(item)) {
        throw new TypeError("attachmentIds contains an invalid identifier.");
      }
      return item;
    });
  }
  let privacyMode: "standard" | "incognito" | undefined;
  if (record["privacyMode"] !== undefined) {
    if (
      record["privacyMode"] !== "standard" &&
      record["privacyMode"] !== "incognito"
    ) {
      throw new TypeError("privacyMode must be 'standard' or 'incognito'.");
    }
    privacyMode = record["privacyMode"];
  }
  let incognitoLocalOnly: boolean | undefined;
  if (record["incognitoLocalOnly"] !== undefined) {
    if (typeof record["incognitoLocalOnly"] !== "boolean") {
      throw new TypeError("incognitoLocalOnly must be a boolean.");
    }
    incognitoLocalOnly = record["incognitoLocalOnly"];
  }
  let ephemeralAttachmentIds: readonly string[] | undefined;
  if (record["ephemeralAttachmentIds"] !== undefined) {
    if (!Array.isArray(record["ephemeralAttachmentIds"])) {
      throw new TypeError("ephemeralAttachmentIds must be an array.");
    }
    if (record["ephemeralAttachmentIds"].length > 8) {
      throw new TypeError(
        "At most 8 ephemeral attachments may be included per turn.",
      );
    }
    ephemeralAttachmentIds = record["ephemeralAttachmentIds"].map((item) => {
      if (typeof item !== "string" || !ID_RE.test(item)) {
        throw new TypeError(
          "ephemeralAttachmentIds contains an invalid identifier.",
        );
      }
      return item;
    });
    if (ephemeralAttachmentIds.length > 0 && privacyMode !== "incognito") {
      throw new TypeError(
        "ephemeralAttachmentIds are only allowed in incognito mode.",
      );
    }
  }
  let budgetUsd: number | undefined;
  if (record["budgetUsd"] !== undefined) {
    const rawBudget = record["budgetUsd"];
    if (
      typeof rawBudget !== "number" ||
      !Number.isFinite(rawBudget) ||
      rawBudget <= 0 ||
      rawBudget > MAX_CHAT_BUDGET_USD
    ) {
      throw new TypeError(
        `budgetUsd must be a positive number up to ${MAX_CHAT_BUDGET_USD}.`,
      );
    }
    budgetUsd = Math.round(rawBudget * 100) / 100;
  }
  let engineId: CompanionExecutionEngineIdV1 | undefined;
  if (record["engineId"] !== undefined) {
    if (
      typeof record["engineId"] !== "string" ||
      !EXECUTION_ENGINE_SET.has(record["engineId"])
    ) {
      throw new TypeError("engineId is unsupported.");
    }
    engineId = record["engineId"] as CompanionExecutionEngineIdV1;
  }
  return {
    ...(clientMessageId ? { clientMessageId } : {}),
    ...(conversationId ? { conversationId } : {}),
    ...(projectId ? { projectId } : {}),
    ...(codeWorkspaceId !== undefined ? { codeWorkspaceId } : {}),
    ...(chatMode ? { chatMode } : {}),
    prompt,
    ...(routeId ? { routeId } : {}),
    ...(modelId ? { modelId } : {}),
    ...(attachmentIds ? { attachmentIds } : {}),
    ...(ephemeralAttachmentIds ? { ephemeralAttachmentIds } : {}),
    ...(privacyMode ? { privacyMode } : {}),
    ...(incognitoLocalOnly !== undefined ? { incognitoLocalOnly } : {}),
    ...(budgetUsd !== undefined ? { budgetUsd } : {}),
    ...(engineId ? { engineId } : {}),
  };
}

export function validateSelectCodeWorkspaceRequest(
  value: unknown,
): CompanionSelectCodeWorkspaceRequestV1 {
  const record = asPlainObject(value, "Select code workspace request");
  if (!("codeWorkspaceId" in record)) {
    if (Object.keys(record).length === 0) {
      return { codeWorkspaceId: null };
    }
    throw new TypeError("codeWorkspaceId must be a valid identifier or null.");
  }
  const codeWorkspaceId = readOptionalNullableId(record, "codeWorkspaceId");
  return { codeWorkspaceId: codeWorkspaceId ?? null };
}

export function validateIncognitoClearRequest(
  value: unknown,
): CompanionIncognitoClearRequestV1 {
  const record = asPlainObject(value, "Incognito clear request");
  const conversationId = readRequiredString(record, "conversationId", 128);
  if (!ID_RE.test(conversationId)) {
    throw new TypeError("conversationId is not a valid identifier.");
  }
  return { conversationId };
}

export function validateChatCancelRequest(
  value: unknown,
): CompanionChatCancelRequestV1 {
  const record = asPlainObject(value, "Chat cancel request");
  const runId = readRequiredString(record, "runId", 128);
  if (!ID_RE.test(runId)) {
    throw new TypeError("runId is not a valid identifier.");
  }
  const conversationId = readOptionalId(record, "conversationId");
  return {
    runId,
    ...(conversationId ? { conversationId } : {}),
  };
}

function readOptionalApprovalScope(
  value: unknown,
  label: string,
): CompanionApprovalScopeV1 | undefined {
  if (value === undefined) return undefined;
  const rec = asPlainObject(value, label);
  const out: {
    argumentPattern?: string;
    expiresAt?: string;
    maxUses?: number;
    operation?: string;
    permittedDomains?: readonly string[];
    projectId?: string;
    targetBranch?: string;
    targetOrigin?: string;
    workspaceId?: string;
    worktreePath?: string;
  } = {};
  for (const key of [
    "argumentPattern",
    "operation",
    "projectId",
    "targetBranch",
    "targetOrigin",
    "workspaceId",
    "worktreePath",
  ] as const) {
    if (rec[key] !== undefined) {
      out[key] = readRequiredString(rec, key, 512);
    }
  }
  if (rec["expiresAt"] !== undefined) {
    out.expiresAt = assertValidIsoTimestamp(
      readRequiredString(rec, "expiresAt", 64),
      `${label}.expiresAt`,
    );
  }
  if (rec["maxUses"] !== undefined) {
    const rawMax = rec["maxUses"];
    if (
      typeof rawMax !== "number" ||
      !Number.isSafeInteger(rawMax) ||
      rawMax < 1 ||
      rawMax > 10_000
    ) {
      throw new TypeError(`${label}.maxUses must be a positive integer.`);
    }
    out.maxUses = rawMax;
  }
  if (rec["permittedDomains"] !== undefined) {
    if (!Array.isArray(rec["permittedDomains"])) {
      throw new TypeError(`${label}.permittedDomains must be an array.`);
    }
    if (rec["permittedDomains"].length > 64) {
      throw new TypeError(`${label}.permittedDomains has too many entries.`);
    }
    out.permittedDomains = rec["permittedDomains"].map((item) => {
      if (
        typeof item !== "string" ||
        item.trim().length === 0 ||
        item.length > 256
      ) {
        throw new TypeError(
          `${label}.permittedDomains contains an invalid hostname.`,
        );
      }
      return item.trim();
    });
  }
  return out;
}

export function validateApprovalDecisionRequest(
  value: unknown,
): CompanionApprovalDecisionRequestV1 {
  const record = asPlainObject(value, "Approval decision request");
  const approvalId = readRequiredString(record, "approvalId", 128);
  if (!ID_RE.test(approvalId)) {
    throw new TypeError("approvalId is not a valid identifier.");
  }
  const decision = record["decision"] as CompanionApprovalDecisionV1;
  if (!APPROVAL_DECISIONS.has(decision)) {
    throw new TypeError("decision is unsupported.");
  }
  const payloadDigest =
    record["payloadDigest"] === undefined
      ? undefined
      : readRequiredString(record, "payloadDigest", 128);
  const commandPattern =
    record["commandPattern"] === undefined
      ? undefined
      : readRequiredString(record, "commandPattern", 200);
  const pattern =
    record["pattern"] === undefined
      ? undefined
      : readRequiredString(record, "pattern", 200);
  const expiresAt =
    record["expiresAt"] === undefined
      ? undefined
      : assertValidIsoTimestamp(
          readRequiredString(record, "expiresAt", 64),
          "expiresAt",
        );
  let maxUses: number | undefined;
  if (record["maxUses"] !== undefined) {
    const rawMax = record["maxUses"];
    if (
      typeof rawMax !== "number" ||
      !Number.isSafeInteger(rawMax) ||
      rawMax < 1 ||
      rawMax > 10_000
    ) {
      throw new TypeError("maxUses must be a positive integer.");
    }
    maxUses = rawMax;
  }
  const reason =
    record["reason"] === undefined
      ? undefined
      : readRequiredString(record, "reason", 500);
  const scope = readOptionalApprovalScope(record["scope"], "scope");
  const denyScope = readOptionalApprovalScope(record["denyScope"], "denyScope");
  return {
    approvalId,
    ...(commandPattern ? { commandPattern } : {}),
    decision,
    ...(denyScope ? { denyScope } : {}),
    ...(expiresAt ? { expiresAt } : {}),
    ...(maxUses !== undefined ? { maxUses } : {}),
    ...(pattern ? { pattern } : {}),
    ...(payloadDigest ? { payloadDigest } : {}),
    ...(reason ? { reason } : {}),
    ...(scope ? { scope } : {}),
  };
}

export function validateAttachmentUploadRequest(
  value: unknown,
): CompanionAttachmentUploadRequestV1 {
  const record = asPlainObject(value, "Attachment upload request");
  const fileName = readRequiredString(record, "fileName", 240);
  if (fileName.includes("/") || fileName.includes("\\") || fileName === "..") {
    throw new TypeError("fileName must be a plain basename.");
  }
  const mimeType = readRequiredString(record, "mimeType", 120);
  const dataBase64 = readRequiredString(record, "dataBase64", 20_000_000);
  const conversationId = readOptionalId(record, "conversationId");
  const projectId = readOptionalId(record, "projectId");
  const clientUploadId = readOptionalId(record, "clientUploadId");
  return {
    fileName,
    mimeType,
    dataBase64,
    ...(clientUploadId ? { clientUploadId } : {}),
    ...(conversationId ? { conversationId } : {}),
    ...(projectId ? { projectId } : {}),
  };
}

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

export function validateIncognitoAttachmentUploadRequest(
  value: unknown,
): CompanionIncognitoAttachmentUploadRequestV1 {
  const record = asPlainObject(value, "Incognito attachment upload request");
  const fileName = readRequiredString(record, "fileName", 240);
  if (
    fileName.includes("/") ||
    fileName.includes("\\") ||
    fileName === "." ||
    fileName === ".." ||
    hasControlChars(fileName)
  ) {
    throw new TypeError("fileName must be a safe plain basename.");
  }
  const rawMimeKey =
    record["mimeType"] !== undefined ? "mimeType" : "mediaType";
  const mimeType = readRequiredString(record, rawMimeKey, 120).toLowerCase();
  if (!MIME_TYPE_RE.test(mimeType)) {
    throw new TypeError("mimeType must be a valid MIME type.");
  }
  const dataBase64 = readRequiredString(
    record,
    "dataBase64",
    MAX_EPHEMERAL_ATTACHMENT_BASE64_CHARS,
  );
  const conversationId = readOptionalId(record, "conversationId");
  return {
    fileName,
    mimeType,
    dataBase64,
    ...(conversationId ? { conversationId } : {}),
  };
}

export function validateMissionControlStepAction(
  value: unknown,
): CompanionMissionControlStepActionV1 {
  if (
    typeof value !== "string" ||
    !MISSION_CONTROL_STEP_ACTION_SET.has(value)
  ) {
    throw new TypeError(
      "Mission Control step action must be pause, resume, cancel, or retry.",
    );
  }
  return value as CompanionMissionControlStepActionV1;
}

export function validateMissionControlMergeRequest(
  value: unknown,
): CompanionMissionControlMergeRequestV1 {
  const record = asPlainObject(value, "Mission Control merge request");
  const expectedCommitSha = readRequiredString(record, "expectedCommitSha", 64);
  if (!COMMIT_SHA_RE.test(expectedCommitSha)) {
    throw new TypeError("expectedCommitSha must be a valid Git commit SHA.");
  }
  return { expectedCommitSha };
}

/* ------------------------------------------------------------------------- */
/* Build and release management validators                                   */
/* ------------------------------------------------------------------------- */

const BUILD_PLATFORMS_SET = new Set<string>([
  "android",
  "ios",
  "linux",
  "macos",
  "web",
  "windows",
]);
const BUILD_KINDS_SET = new Set<string>([
  "debug",
  "preview",
  "production",
  "release",
  "test",
]);

export function validateBuildPlanRequest(
  value: unknown,
): CompanionBuildPlanRequestV1 {
  const record = asPlainObject(value, "Build plan request");
  const workspaceId = readRequiredString(record, "workspaceId", 64);
  const profileId = readRequiredString(record, "profileId", 64);
  const platform = readRequiredString(record, "platform", 16);
  const kind = readRequiredString(record, "kind", 16);
  if (!BUILD_PLATFORMS_SET.has(platform)) {
    throw new TypeError("platform must be a supported build platform.");
  }
  if (!BUILD_KINDS_SET.has(kind)) {
    throw new TypeError("kind must be a supported build kind.");
  }
  const version =
    record["version"] === undefined
      ? undefined
      : readRequiredString(record, "version", 64);
  return {
    kind: kind as CompanionBuildKindV1,
    platform: platform as CompanionBuildPlatformV1,
    profileId,
    ...(version ? { version } : {}),
    workspaceId,
  };
}

export function validateBuildStartRequest(
  value: unknown,
): CompanionBuildStartRequestV1 {
  const record = asPlainObject(value, "Build start request");
  const base = validateBuildPlanRequest(record);
  const planId = readRequiredString(record, "planId", 128);
  const destinationId =
    record["destinationId"] === undefined
      ? undefined
      : readRequiredString(record, "destinationId", 64);
  const track =
    record["track"] === undefined
      ? undefined
      : readRequiredString(record, "track", 64);
  return {
    ...base,
    ...(destinationId ? { destinationId } : {}),
    planId,
    ...(track ? { track } : {}),
  };
}

export function validateReleaseActionRequest(
  value: unknown,
): CompanionReleaseActionRequestV1 {
  const record = asPlainObject(value, "Release action request");
  const action = readRequiredString(record, "action", 32);
  if (
    action !== "approve_upload" &&
    action !== "cancel" &&
    action !== "poll" &&
    action !== "publish" &&
    action !== "retry"
  ) {
    throw new TypeError(
      "action must be approve_upload, cancel, poll, publish, or retry.",
    );
  }
  const digest =
    record["digest"] === undefined
      ? undefined
      : readRequiredString(record, "digest", 64);
  if ((action === "approve_upload" || action === "publish") && !digest) {
    throw new TypeError(
      "Approving an upload or publish requires its approval digest.",
    );
  }
  const userFraction =
    typeof record["userFraction"] === "number"
      ? record["userFraction"]
      : undefined;
  if (
    userFraction !== undefined &&
    (!(userFraction > 0) || userFraction >= 1)
  ) {
    throw new TypeError("userFraction must be between 0 and 1.");
  }
  return {
    action,
    ...(digest ? { digest } : {}),
    ...(userFraction !== undefined ? { userFraction } : {}),
  };
}

export function validateOrchestrateSteerRequest(
  value: unknown,
): CompanionOrchestrateSteerRequestV1 {
  const record = asPlainObject(value, "Orchestrate steer request");
  const workPackageId = readRequiredString(record, "workPackageId", 128);
  if (!ID_RE.test(workPackageId)) {
    throw new TypeError("workPackageId is not a valid identifier.");
  }
  const note = readRequiredString(record, "note", 4_000);
  return { workPackageId, note };
}

export function validateAutomationEnabledRequest(value: unknown): {
  readonly enabled: boolean;
} {
  const { enabled } = asPlainObject(value, "Automation request");
  if (typeof enabled !== "boolean") {
    throw new TypeError("enabled must be a boolean.");
  }
  return { enabled };
}

export function validateBypassPermissionsRequest(
  value: unknown,
): CompanionBypassPermissionsRequestV1 {
  const record = asPlainObject(value, "Bypass permissions request");
  const enabled = record["enabled"];
  if (typeof enabled !== "boolean") {
    throw new TypeError("enabled must be a boolean.");
  }
  return { enabled };
}
