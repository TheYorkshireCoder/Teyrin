import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import {
  createServer,
  type IncomingMessage,
  type Server as HttpServer,
  type ServerResponse,
} from "node:http";
import { createServer as createTlsServer } from "node:https";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";

import type * as CompanionProtocolModule from "@teyrin/companion-protocol" with {
  "resolution-mode": "import",
};
import { parseHttpRange } from "@teyrin/release-fabric";
import type {
  CompanionApprovalDecisionV1,
  CompanionAttachmentUploadRequestV1,
  CompanionBootstrapResponseV1,
  CompanionAutomationV1,
  CompanionBriefingSummaryV1,
  CompanionBypassPermissionsResponseV1,
  CompanionBuildPlanRequestV1,
  CompanionBuildOperationV1,
  CompanionBuildPlanResponseV1,
  CompanionBuildReleaseResponseV1,
  CompanionBuildStartRequestV1,
  CompanionBuildStartResponseV1,
  CompanionChatCancelRequestV1,
  CompanionChatSteerRequestV1,
  CompanionChatStartRequestV1,
  CompanionChiefOfStaffResponseV1,
  CompanionCodeWorkspacesResponseV1,
  CompanionComputerCloudStatusV1,
  CompanionConnectionsResponseV1,
  CompanionConversationDetailV1,
  CompanionConversationSummaryV1,
  CompanionDeviceSummaryV1,
  CompanionEventBusV1,
  CompanionIncognitoAttachmentUploadRequestV1,
  CompanionIncognitoAttachmentUploadResponseV1,
  CompanionMemoryNoticeEventPayloadV1,
  CompanionMemoryPendingRespondRequestV1,
  CompanionMemoryPendingRespondResponseV1,
  CompanionMemorySyncedEventPayloadV1,
  CompanionMemorySyncPostResponseV1,
  CompanionMemorySyncRequestV1,
  CompanionMemorySyncResponseV1,
  CompanionMemoryUndoRequestV1,
  CompanionMemoryUndoResponseV1,
  CompanionMissionControlDiffResponseV1,
  CompanionMissionControlDismissResponseV1,
  CompanionMissionControlMergeResponseV1,
  CompanionMissionControlResponseV1,
  CompanionMissionControlStepActionResponseV1,
  CompanionMissionControlStepActionV1,
  CompanionModelOptionV1,
  CompanionOrchestrateSteerRequestV1,
  CompanionOrchestrateSteerResponseV1,
  CompanionProjectsResponseV1,
  CompanionReleaseActionRequestV1,
  CompanionReleaseApprovalV1,
  CompanionReleaseRunV1,
  CompanionSelectCodeWorkspaceResponseV1,
  CompanionWebSocketConnection,
  CompanionWebSocketServer,
  CompanionWsEventTypeV1,
} from "@teyrin/companion-protocol" with { "resolution-mode": "import" };

import type {
  ApprovalRequestViewV1,
  ApprovalResourceScopeV1,
} from "./approval-broker.js";
import { HIGH_RISK_ALWAYS_ALLOW_TOOLS_V1 } from "./autonomy-presets.js";
import type { CompanionAuthStoreV1 } from "./companion-auth.js";
import { canAlwaysAllowRuleKey } from "./tool-approval.js";
import {
  ProactiveItemNotFoundError,
  type ProactiveApproveResultV1,
  type ProactiveHeartbeatRunV1,
  type ProactiveInboxItemV1,
} from "./proactive-heartbeat.js";
import { trackTeyrinLoopbackServer } from "./teyrin-loopback-ports.js";

const SMALL_BODY_BYTES = 256 * 1024;
const ATTACHMENT_BODY_BYTES = 16 * 1024 * 1024;
const INCOGNITO_ATTACHMENT_BODY_BYTES = 12 * 1024 * 1024;
const DEFAULT_PING_INTERVAL_MS = 25_000;
/** Limits for strangers who learn this computer's address on the link. */
const LINK_HANDSHAKE_TIMEOUT_MS = 15_000;
const LINK_IDLE_TIMEOUT_MS = 60_000;
/** Long enough for a build plan, short enough not to hold a place for ever. */
const LINK_SILENCE_TIMEOUT_MS = 5 * 60_000;
const RECENT_CHAT_START_MAX = 256;
const RECENT_CHAT_START_TTL_MS = 30 * 60 * 1000;
const RECENT_UPLOAD_MAX = 256;
const RECENT_UPLOAD_TTL_MS = 30 * 60 * 1000;
export const DEFAULT_COMPANION_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1_000;

export interface CompanionProactiveInboxSnapshotV1 {
  readonly config: {
    readonly enabled: boolean;
    readonly paused: boolean;
    readonly intervalMinutes: number;
    readonly quietHoursEnabled: boolean;
    readonly quietHoursStart: string;
    readonly quietHoursEnd: string;
  };
  readonly items: readonly ProactiveInboxItemV1[];
  readonly unreadCount: number;
  readonly lastRun: ProactiveHeartbeatRunV1 | null;
}

export interface CompanionProactiveBridgeV1 {
  getInbox():
    | Promise<CompanionProactiveInboxSnapshotV1>
    | CompanionProactiveInboxSnapshotV1;
  approveItem(
    id: string,
    actor: string,
  ): Promise<ProactiveApproveResultV1> | ProactiveApproveResultV1;
  dismissItem(
    id: string,
    actor: string,
  ): Promise<ProactiveInboxItemV1> | ProactiveInboxItemV1;
  snoozeItem(
    id: string,
    minutes: number,
    actor: string,
  ): Promise<ProactiveInboxItemV1> | ProactiveInboxItemV1;
}

const HIGH_RISK_ALWAYS_ALLOW_SET = new Set<string>(
  HIGH_RISK_ALWAYS_ALLOW_TOOLS_V1,
);

export interface CompanionApprovalDecisionOptionsV1 {
  readonly commandPattern?: string;
  readonly denyScope?: ApprovalResourceScopeV1;
  readonly expiresAt?: string;
  readonly maxUses?: number;
  readonly pattern?: string;
  readonly reason?: string;
  readonly scope?: ApprovalResourceScopeV1;
}

export interface CompanionApprovalViewV1 {
  readonly allowAlwaysPermitted?: boolean;
  readonly approvalId: string;
  readonly conversationId?: string;
  readonly createdAt: string;
  readonly destination?: string;
  readonly effectClass: "external" | "network" | "write";
  readonly expectedHeadSha?: string;
  readonly fields?: ApprovalRequestViewV1["fields"];
  readonly payloadDigest: string;
  readonly payloadHash?: string;
  readonly payloadText: string;
  readonly runId?: string;
  readonly scope?: ApprovalResourceScopeV1;
  readonly summary: string;
  readonly title: string;
  readonly toolName: string;
}

interface CompanionChatStartResult {
  readonly runId: string;
  readonly conversationId: string;
  readonly runActive?: boolean;
}

/** Gives a paired phone the plan and the key to the owner's synced chats. */
export type RequestCloudHandoffV1 = (
  deviceName: string,
  options?: {
    /** Sent by the phone itself, so the owner must not be interrupted. */
    readonly automatic?: boolean;
    readonly deviceId?: string;
    readonly preAuthorized?: boolean;
  },
) => Promise<
  | {
      readonly activationCode?: string;
      readonly billingUrl?: string;
      readonly planId?: string;
      readonly planName?: string;
      readonly recoveryKey?: string;
      readonly syncEnabled: boolean;
      readonly syncProviderKeys: boolean;
      readonly syncServiceUrl?: string;
    }
  // An automatic request that the owner would have to be asked about.
  | undefined
>;

export interface CompanionRuntimeBridgeV1 {
  getHostName(): string;
  listModels(): Promise<readonly CompanionModelOptionV1[]>;
  listConversations(): Promise<readonly CompanionConversationSummaryV1[]>;
  getConversation(
    conversationId: string,
  ): Promise<CompanionConversationDetailV1 | null>;
  renameConversation(conversationId: string, title: string): Promise<void>;
  setConversationArchived?(
    conversationId: string,
    archived: boolean,
  ): Promise<void>;
  setConversationPinned(conversationId: string, pinned: boolean): Promise<void>;
  deleteConversation(conversationId: string): Promise<void>;
  listConnections?(): Promise<CompanionConnectionsResponseV1>;
  toggleConnection?(
    connectionId: string,
    enabled: boolean,
  ): Promise<CompanionConnectionsResponseV1>;
  /** Asks the owner on this computer first. Everything, or one of them. */
  shareConnections?(input: {
    readonly connectionId?: string;
    readonly deviceName: string;
    readonly enabled: boolean;
  }): Promise<CompanionConnectionsResponseV1>;
  testConnection?(
    connectionId: string,
  ): Promise<CompanionConnectionsResponseV1>;
  removeConnection?(
    connectionId: string,
  ): Promise<CompanionConnectionsResponseV1>;
  openConnection?(connectionId: string): Promise<{
    readonly opened: boolean;
    readonly connectionId: string;
    readonly message?: string;
  }>;
  getComputerCloudStatus?(): Promise<CompanionComputerCloudStatusV1>;
  requestCloudSyncHandoff?: RequestCloudHandoffV1;
  startChat(
    request: CompanionChatStartRequestV1,
    context?: { readonly deviceId: string },
  ): Promise<CompanionChatStartResult>;
  clearIncognito?(
    conversationId: string,
    context: { readonly deviceId: string },
  ): Promise<{ readonly cleared: boolean }>;
  uploadIncognitoAttachment?(
    request: CompanionIncognitoAttachmentUploadRequestV1,
    context: { readonly deviceId: string },
  ): Promise<CompanionIncognitoAttachmentUploadResponseV1>;
  purgeIncognitoDevice?(deviceId: string): void;
  purgeAllIncognitoAttachments?(): void;
  purgeBuildReleaseDevice?(deviceId: string): void;
  getMissionControl?(): Promise<CompanionMissionControlResponseV1>;
  controlMissionControlStep?(
    goalRunId: string,
    stepId: string,
    action: CompanionMissionControlStepActionV1,
    context: { readonly deviceId: string },
  ): Promise<CompanionMissionControlStepActionResponseV1>;
  getMissionControlDiff?(
    goalRunId: string,
  ): Promise<CompanionMissionControlDiffResponseV1>;
  mergeMissionControlGoal?(
    goalRunId: string,
    expectedCommitSha: string,
    context: { readonly deviceId: string },
  ): Promise<CompanionMissionControlMergeResponseV1>;
  dismissMissionControlGoal?(
    goalRunId: string,
    context: { readonly deviceId: string },
  ): Promise<CompanionMissionControlDismissResponseV1>;
  getChiefOfStaff?(): Promise<CompanionChiefOfStaffResponseV1>;
  runChiefOfStaffBrief?(): Promise<CompanionChiefOfStaffResponseV1>;
  syncMemoriesGet?(since?: string): Promise<CompanionMemorySyncResponseV1>;
  syncMemoriesPost?(
    request: CompanionMemorySyncRequestV1,
  ): Promise<CompanionMemorySyncPostResponseV1>;
  undoMemory?(
    request: CompanionMemoryUndoRequestV1,
  ): Promise<CompanionMemoryUndoResponseV1>;
  respondPendingMemory?(
    request: CompanionMemoryPendingRespondRequestV1,
  ): Promise<CompanionMemoryPendingRespondResponseV1>;
  approveChiefOfStaffProposal?(
    proposalId: string,
    context: { readonly deviceId: string },
  ): Promise<{
    readonly ok: boolean;
    readonly status?:
      | "completed"
      | "blocked"
      | "interrupted"
      | "failed"
      | "already_claimed"
      | "already_decided"
      | "not_found";
    readonly summary: string;
    readonly targetAgentName: string;
    readonly blockedReason?: string;
    readonly resultId?: string;
    readonly error?: string;
  }>;
  dismissChiefOfStaffProposal?(
    proposalId: string,
  ): Promise<CompanionChiefOfStaffResponseV1>;
  cancelChat(
    request: CompanionChatCancelRequestV1,
    context: { readonly deviceId: string },
  ): Promise<boolean>;
  steerChat?(request: CompanionChatSteerRequestV1): boolean;
  steerOrchestration?(
    request: CompanionOrchestrateSteerRequestV1,
    context: { readonly deviceId: string },
  ): Promise<CompanionOrchestrateSteerResponseV1>;
  uploadAttachment(
    request: CompanionAttachmentUploadRequestV1,
    context?: { readonly deviceId: string },
  ): Promise<{
    readonly fileId: string;
    readonly fileName: string;
    readonly extractionSummary?: string;
    readonly conversationId?: string;
  }>;
  downloadArtifact(
    artifactId: string,
    versionId: string,
  ): Promise<{
    readonly bytes: Buffer;
    readonly fileName: string;
    readonly mimeType: string;
  } | null>;
  buildRelease?(context: {
    readonly deviceId: string;
  }): Promise<CompanionBuildReleaseResponseV1>;
  planBuild?(
    request: CompanionBuildPlanRequestV1,
    context: { readonly deviceId: string },
  ): Promise<CompanionBuildPlanResponseV1>;
  startBuild?(
    request: CompanionBuildStartRequestV1,
    context: { readonly deviceId: string },
  ): Promise<CompanionBuildStartResponseV1>;
  getBuildOperation?(
    operationId: string,
    context: { readonly deviceId: string },
  ): Promise<CompanionBuildOperationV1 | null>;
  cancelBuildOperation?(
    operationId: string,
    context: { readonly deviceId: string },
  ): Promise<CompanionBuildOperationV1>;
  buildArtifactDownload?(
    artifactId: string,
    context: { readonly deviceId: string },
  ): Promise<{
    readonly fileName: string;
    readonly mediaType: string;
    readonly path: string;
    readonly sha256: string;
    readonly sizeBytes: number;
  } | null>;
  releaseApproval?(
    runId: string,
    purpose: "publish" | "upload",
    context: { readonly deviceId: string },
  ): Promise<CompanionReleaseApprovalV1>;
  releaseAction?(
    runId: string,
    request: CompanionReleaseActionRequestV1,
    context: { readonly deviceId: string },
  ): Promise<CompanionReleaseRunV1>;
  listProjects(context?: {
    readonly deviceId: string;
  }): Promise<CompanionProjectsResponseV1>;
  selectProject(
    projectId: string,
    context?: { readonly deviceId: string },
  ): Promise<void>;
  listCodeWorkspaces?(context?: {
    readonly deviceId: string;
  }): Promise<CompanionCodeWorkspacesResponseV1>;
  selectCodeWorkspace?(
    codeWorkspaceId: string | null,
    context?: { readonly deviceId: string },
  ): Promise<CompanionSelectCodeWorkspaceResponseV1>;
  listPendingApprovals(): readonly CompanionApprovalViewV1[];
  decideApproval(
    approvalId: string,
    decision: CompanionApprovalDecisionV1,
    payloadDigest?: string,
    options?: CompanionApprovalDecisionOptionsV1,
  ): Promise<void>;
  getBypassPermissions?(): { readonly enabled: boolean };
  setBypassPermissions?(
    enabled: boolean,
    context: { readonly deviceId: string },
  ):
    | Promise<CompanionBypassPermissionsResponseV1>
    | CompanionBypassPermissionsResponseV1;
  listBriefings(): Promise<readonly CompanionBriefingSummaryV1[]>;
  listAutomations?(): readonly CompanionAutomationV1[];
  /** Turns an automation the owner already made on or off. */
  setAutomationEnabled?(
    scheduleId: string,
    enabled: boolean,
  ): Promise<readonly CompanionAutomationV1[]>;
  runBriefingNow(scheduleId: string): Promise<{ readonly started: boolean }>;
  readonly proactive?: CompanionProactiveBridgeV1;
}

export interface CompanionServerOptionsV1 {
  readonly auth: CompanionAuthStoreV1;
  readonly bridge: CompanionRuntimeBridgeV1;
  readonly port: number;
  readonly pingIntervalMs?: number;
  /** Lifetime in ms for newly issued or renewed companion access tokens (default: 30 days). */
  readonly tokenTtlMs?: number;
  /** Grace lifetime in ms from `pairedAt` for pre-existing legacy tokens (default: `tokenTtlMs`). */
  readonly legacyTokenGraceMs?: number;
  /** Clock override for deterministic expiry testing. */
  readonly now?: () => Date;
}

export function toCompanionApprovalView(
  view: ApprovalRequestViewV1,
): CompanionApprovalViewV1 {
  return {
    // Host commands and high-risk or unscoped tools can only be always-allowed at the computer itself.
    allowAlwaysPermitted:
      !HIGH_RISK_ALWAYS_ALLOW_SET.has(view.toolName) &&
      !view.toolName.startsWith("code.host_run") &&
      canAlwaysAllowRuleKey(view.toolName),
    approvalId: view.approvalId,
    ...(view.conversationId ? { conversationId: view.conversationId } : {}),
    createdAt: view.createdAt,
    ...(view.destination ? { destination: view.destination } : {}),
    effectClass: view.effectClass,
    ...(view.expectedHeadSha ? { expectedHeadSha: view.expectedHeadSha } : {}),
    ...(view.fields ? { fields: view.fields } : {}),
    payloadDigest: sha256Hex(view.payloadText),
    ...(view.payloadHash ? { payloadHash: view.payloadHash } : {}),
    payloadText: view.payloadText,
    ...(view.runId ? { runId: view.runId } : {}),
    ...(view.scope ? { scope: view.scope } : {}),
    summary: view.summary,
    title: view.title,
    toolName: view.toolName,
  };
}

export class CompanionServerV1 {
  readonly #auth: CompanionAuthStoreV1;
  readonly #bridge: CompanionRuntimeBridgeV1;
  readonly #bus: CompanionEventBusV1;
  /**
   * Recent chat starts by (device, clientMessageId). A phone that retries a send
   * after a dropped response gets the run it already started, not a second one.
   */
  readonly #recentChatStarts = new Map<
    string,
    {
      readonly requestDigest: string;
      completedAtMs?: number;
      readonly result: Promise<CompanionChatStartResult>;
    }
  >();
  readonly #recentUploads = new Map<
    string,
    {
      readonly digest: string;
      readonly result: ReturnType<CompanionRuntimeBridgeV1["uploadAttachment"]>;
      completedAt?: number;
    }
  >();
  readonly #clientsByDevice = new Map<
    string,
    Set<CompanionWebSocketConnection<CompanionDeviceSummaryV1>>
  >();
  readonly #legacyTokenGraceMs: number;
  readonly #now: () => Date;
  readonly #pingIntervalMs: number;
  readonly #port: number;
  readonly #preAuthorizedHandoffByDevice = new Map<string, number>();
  readonly #protocol: typeof CompanionProtocolModule;
  readonly #tokenExpiryByDevice = new Map<string, number>();
  readonly #tokenTtlMs: number;
  readonly #wss: CompanionWebSocketServer<CompanionDeviceSummaryV1>;
  #detachWss?: () => void;
  #linkServer?: { readonly close: () => void };
  #httpServer?: HttpServer;
  #listeningPort: number | null = null;
  #pingTimer?: NodeJS.Timeout;
  #unsubscribeBus?: () => void;

  private constructor(
    options: CompanionServerOptionsV1,
    protocol: typeof CompanionProtocolModule,
  ) {
    this.#auth = options.auth;
    this.#bridge = options.bridge;
    this.#port = options.port;
    this.#protocol = protocol;
    this.#bus = new protocol.CompanionEventBusV1({ maxBuffer: 512 });
    this.#pingIntervalMs = options.pingIntervalMs ?? DEFAULT_PING_INTERVAL_MS;
    this.#now = options.now ?? (() => new Date());
    const rawTtl = options.tokenTtlMs ?? DEFAULT_COMPANION_TOKEN_TTL_MS;
    if (!Number.isFinite(rawTtl) || rawTtl <= 0) {
      throw new TypeError("Companion tokenTtlMs must be a positive number.");
    }
    this.#tokenTtlMs = Math.floor(rawTtl);
    const rawGrace = options.legacyTokenGraceMs ?? this.#tokenTtlMs;
    if (!Number.isFinite(rawGrace) || rawGrace <= 0) {
      throw new TypeError(
        "Companion legacyTokenGraceMs must be a positive number.",
      );
    }
    this.#legacyTokenGraceMs = Math.floor(rawGrace);

    this.#wss = new protocol.CompanionWebSocketServer<CompanionDeviceSummaryV1>(
      {
        path: "/api/v1/ws",
        authenticate: (request) => {
          const result = this.#authenticateBearerToken(
            request.headers.authorization,
          );
          return result && !("expired" in result) ? result.device : null;
        },
        onConnection: (connection, request) =>
          this.#handleWsConnection(connection, request),
        onMessage: (connection, message) =>
          this.#handleWsMessage(connection, message),
        onClose: (connection) => this.#handleWsClose(connection),
      },
    );
  }

  public static async create(
    options: CompanionServerOptionsV1,
  ): Promise<CompanionServerV1> {
    const protocol = await import("@teyrin/companion-protocol");
    return new CompanionServerV1(options, protocol);
  }

  public get isRunning(): boolean {
    return this.#httpServer !== undefined && this.#listeningPort !== null;
  }

  public get port(): number | null {
    return this.#listeningPort;
  }

  public get connectedClientCount(): number {
    return this.#wss.connectionCount;
  }

  public get latestSeq(): number {
    return this.#bus.latestSeq;
  }

  public async start(): Promise<number> {
    if (this.#httpServer && this.#listeningPort !== null) {
      return this.#listeningPort;
    }
    const server = createServer((req, res) => {
      void this.#handleHttp(req, res);
    });
    this.#detachWss = this.#wss.attach(server);
    this.#unsubscribeBus = this.#bus.subscribe((event) => {
      this.#wss.broadcastJson(event);
    });

    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error) => {
        server.off("listening", onListening);
        reject(error);
      };
      const onListening = () => {
        server.off("error", onError);
        resolve();
      };
      server.once("error", onError);
      server.once("listening", onListening);
      trackTeyrinLoopbackServer(server);
      server.listen(this.#port, "127.0.0.1");
    });

    const address = server.address() as AddressInfo | null;
    this.#httpServer = server;
    this.#listeningPort = address?.port ?? this.#port;

    if (this.#pingIntervalMs > 0) {
      this.#pingTimer = setInterval(() => {
        for (const group of this.#clientsByDevice.values()) {
          for (const client of group) {
            client.ping();
          }
        }
      }, this.#pingIntervalMs);
      this.#pingTimer.unref();
    }
    return this.#listeningPort;
  }

  /**
   * Lets phones in over connections that didn't arrive on this computer's own
   * port. The same requests, checks and limits apply. Everything on them is
   * TLS with this certificate, so whatever carries them can't read or change it.
   */
  public acceptLinkConnections(credentials: {
    readonly certificatePem: string;
    readonly privateKeyPem: string;
  }): (connection: Duplex) => void {
    this.#linkServer?.close();
    const server = createTlsServer(
      {
        cert: credentials.certificatePem,
        // For Android 9, which has no TLS 1.3. Newer phones use 1.3.
        ciphers: "ECDHE-ECDSA-AES256-GCM-SHA384:ECDHE-ECDSA-AES128-GCM-SHA256",
        handshakeTimeout: LINK_HANDSHAKE_TIMEOUT_MS,
        keepAliveTimeout: LINK_IDLE_TIMEOUT_MS,
        key: credentials.privateKeyPem,
        minVersion: "TLSv1.2",
      },
      (req, res) => {
        void this.#handleHttp(req, res);
      },
    );
    // This server never listens, and Node only counts connections or limits
    // slow requests on one that does. So both are done here.
    server.setTimeout(LINK_SILENCE_TIMEOUT_MS);
    const detach = this.#wss.attach(server);
    const connections = new Set<Duplex>();
    let isOpen = true;
    this.#linkServer = {
      close: () => {
        isOpen = false;
        detach();
        for (const connection of connections) connection.destroy();
      },
    };
    return (connection) => {
      if (!isOpen) {
        connection.destroy();
        return;
      }
      connections.add(connection);
      connection.once("close", () => connections.delete(connection));
      server.emit("connection", connection);
    };
  }

  /**
   * Starts a chat, or returns the run already started for the same
   * (device, clientMessageId) so an offline-outbox retry never duplicates it.
   * Keep pending starts until they settle and retain successful receipts
   * for the same window as attachment receipts.
   */
  #startChatOnce(
    body: CompanionChatStartRequestV1,
    deviceId: string,
  ): Promise<CompanionChatStartResult> {
    if (body.privacyMode === "incognito") {
      return this.#bridge.startChat(body, { deviceId });
    }
    const clientMessageId = body.clientMessageId;
    if (!clientMessageId) {
      return this.#bridge.startChat(body, { deviceId });
    }
    const nowMs = this.#now().getTime();
    for (const [key, entry] of this.#recentChatStarts) {
      if (
        entry.completedAtMs !== undefined &&
        nowMs - entry.completedAtMs > RECENT_CHAT_START_TTL_MS
      ) {
        this.#recentChatStarts.delete(key);
      }
    }
    const key = JSON.stringify([deviceId, clientMessageId]);
    const requestDigest = createHash("sha256")
      .update(JSON.stringify(body), "utf8")
      .digest("hex");
    const existing = this.#recentChatStarts.get(key);
    if (existing) {
      if (existing.requestDigest !== requestDigest) {
        throw new TypeError(
          "This message identifier was already used for a different request.",
        );
      }
      return existing.result;
    }
    if (this.#recentChatStarts.size >= RECENT_CHAT_START_MAX) {
      throw new CompanionRequestBusyError(
        "Too many recent chat starts. Try again later.",
      );
    }
    const entry = {
      requestDigest,
      result: this.#bridge.startChat(body, { deviceId }),
      completedAtMs: undefined as number | undefined,
    };
    this.#recentChatStarts.set(key, entry);
    void entry.result.then(
      () => {
        entry.completedAtMs = this.#now().getTime();
      },
      () => {
        if (this.#recentChatStarts.get(key) === entry)
          this.#recentChatStarts.delete(key);
      },
    );
    return entry.result;
  }

  #uploadOnce(body: CompanionAttachmentUploadRequestV1, deviceId: string) {
    if (!body.clientUploadId)
      return this.#bridge.uploadAttachment(body, { deviceId });
    const now = Date.now();
    for (const [key, entry] of this.#recentUploads) {
      if (
        entry.completedAt !== undefined &&
        now - entry.completedAt > RECENT_UPLOAD_TTL_MS
      ) {
        this.#recentUploads.delete(key);
      }
    }
    const key = JSON.stringify([deviceId, body.clientUploadId]);
    const digest = createHash("sha256")
      .update(
        JSON.stringify([
          body.fileName,
          body.mimeType,
          body.conversationId,
          body.projectId,
        ]),
      )
      .update("\0")
      .update(body.dataBase64)
      .digest("hex");
    const existing = this.#recentUploads.get(key);
    if (existing) {
      if (existing.digest !== digest) {
        throw new TypeError(
          "This upload identifier was already used for a different attachment.",
        );
      }
      return existing.result;
    }
    if (this.#recentUploads.size >= RECENT_UPLOAD_MAX) {
      throw new CompanionRequestBusyError(
        "Too many recent attachment uploads. Try again later.",
      );
    }
    const entry: {
      digest: string;
      result: ReturnType<CompanionRuntimeBridgeV1["uploadAttachment"]>;
      completedAt?: number;
    } = {
      digest,
      result: this.#bridge.uploadAttachment(body, { deviceId }),
    };
    this.#recentUploads.set(key, entry);
    void entry.result.then(
      () => {
        entry.completedAt = Date.now();
      },
      () => {
        if (this.#recentUploads.get(key) === entry)
          this.#recentUploads.delete(key);
      },
    );
    return entry.result;
  }

  public async stop(): Promise<void> {
    this.#recentChatStarts.clear();
    this.#recentUploads.clear();
    this.#bridge.purgeAllIncognitoAttachments?.();
    if (this.#pingTimer) {
      clearInterval(this.#pingTimer);
      this.#pingTimer = undefined;
    }
    this.#unsubscribeBus?.();
    this.#unsubscribeBus = undefined;
    this.#wss.closeAll(1001, "Companion server stopped");
    this.#linkServer?.close();
    this.#linkServer = undefined;
    this.#clientsByDevice.clear();
    this.#detachWss?.();
    this.#detachWss = undefined;

    const server = this.#httpServer;
    this.#httpServer = undefined;
    this.#listeningPort = null;
    if (!server) return;
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  }

  public disconnectDevice(deviceId: string): void {
    this.#preAuthorizedHandoffByDevice.delete(deviceId);
    this.#bridge.purgeIncognitoDevice?.(deviceId);
    this.#bridge.purgeBuildReleaseDevice?.(deviceId);
    const group = this.#clientsByDevice.get(deviceId);
    if (!group) return;
    for (const connection of [...group]) {
      connection.close(4001, "Device revoked");
    }
    this.#clientsByDevice.delete(deviceId);
  }

  public publishChatRunStarted(payload: {
    readonly conversationId: string;
    readonly runId: string;
    readonly source: "desktop" | "companion";
  }): void {
    this.#bus.publish("chat.run_started", payload);
  }

  public publishChatEvent(payload: Record<string, unknown>): void {
    this.#bus.publish("chat.event", payload);
  }

  public publishChatRunFinished(payload: {
    readonly conversationId: string;
    readonly runId: string;
    readonly status: string;
  }): void {
    this.#bus.publish("chat.run_finished", payload);
  }

  public publishApprovalsChanged(
    pending: readonly ApprovalRequestViewV1[],
  ): void {
    this.#bus.publish("approvals.changed", {
      pending: pending.map(toCompanionApprovalView),
    });
  }

  public publishBypassPermissionsChanged(enabled: boolean): void {
    this.#bus.publish("safety.bypass_permissions_changed", { enabled });
  }

  public publishCloudStatusChanged(
    status: CompanionComputerCloudStatusV1,
  ): void {
    this.#bus.publish("cloud_status.changed", { ...status });
  }

  public publishBriefingCompleted(briefing: CompanionBriefingSummaryV1): void {
    this.#bus.publish("briefing.completed", { ...briefing });
  }

  public publishConversationsChanged(conversationId?: string): void {
    this.#bus.publish(
      "conversations.changed",
      conversationId ? { conversationId } : {},
    );
  }

  public publishMissionControlChanged(goalRunId?: string): void {
    this.#bus.publish(
      "mission_control.changed",
      goalRunId ? { goalRunId } : {},
    );
  }

  public publishProactiveInboxChanged(payload: {
    readonly unreadCount: number;
    readonly latestItemId?: string;
  }): void {
    this.#bus.publish("proactive.inbox_changed", payload);
  }

  public publishMemorySynced(
    payload: CompanionMemorySyncedEventPayloadV1,
  ): void {
    this.#bus.publish("memory.synced", { ...payload });
  }

  public publishMemoryNotice(
    payload: CompanionMemoryNoticeEventPayloadV1,
  ): void {
    this.#bus.publish("memory.notice", { ...payload });
  }

  /**
   * Sends a private (e.g. Incognito) WebSocket event directly to the originating
   * companion device without recording it in the shared replay bus.
   */
  public sendPrivateEventToDevice(
    deviceId: string | undefined,
    type: CompanionWsEventTypeV1,
    payload: Record<string, unknown>,
  ): void {
    if (!deviceId) return;
    const group = this.#clientsByDevice.get(deviceId);
    if (!group) return;
    const event = {
      seq: this.#bus.latestSeq,
      occurredAt: new Date().toISOString(),
      type,
      payload,
    };
    for (const connection of group) {
      connection.sendJson(event);
    }
  }

  #handleWsConnection(
    connection: CompanionWebSocketConnection<CompanionDeviceSummaryV1>,
    request: IncomingMessage,
  ): void {
    const deviceId = connection.context.deviceId;
    let group = this.#clientsByDevice.get(deviceId);
    if (!group) {
      group = new Set();
      this.#clientsByDevice.set(deviceId, group);
    }
    group.add(connection);

    connection.sendJson({
      seq: this.#bus.latestSeq,
      occurredAt: new Date().toISOString(),
      type: "connected",
      payload: {
        deviceId,
        latestSeq: this.#bus.latestSeq,
        pendingApprovals: this.#bridge.listPendingApprovals(),
      },
    });

    const parsedUrl = new URL(request.url ?? "/api/v1/ws", "http://127.0.0.1");
    const lastEventRaw = parsedUrl.searchParams.get("lastEventId");
    if (lastEventRaw !== null) {
      const lastEventId = Number.parseInt(lastEventRaw, 10);
      const replay = this.#bus.replaySince(lastEventId);
      if (replay.gap) {
        connection.sendJson({
          seq: this.#bus.latestSeq,
          occurredAt: new Date().toISOString(),
          type: "replay.gap",
          payload: {
            requestedAfterSeq: lastEventId,
            latestSeq: this.#bus.latestSeq,
          },
        });
      }
      for (const event of replay.events) {
        connection.sendJson(event);
      }
    }
  }

  #handleWsMessage(
    connection: CompanionWebSocketConnection<CompanionDeviceSummaryV1>,
    raw: string,
  ): void {
    try {
      const parsed = JSON.parse(raw) as { readonly type?: unknown };
      if (parsed.type === "ping") {
        connection.sendJson({
          seq: this.#bus.latestSeq,
          occurredAt: new Date().toISOString(),
          type: "pong",
          payload: {},
        });
      }
    } catch {
      // Ignore malformed client control messages on WS without crashing.
    }
  }

  #handleWsClose(
    connection: CompanionWebSocketConnection<CompanionDeviceSummaryV1>,
  ): void {
    const group = this.#clientsByDevice.get(connection.context.deviceId);
    if (!group) return;
    group.delete(connection);
    if (group.size === 0) {
      this.#clientsByDevice.delete(connection.context.deviceId);
    }
  }

  public getTokenExpiresAt(deviceId: string): string | undefined {
    const persisted = this.#auth.getTokenExpiresAt(deviceId);
    if (persisted !== undefined) {
      const persistedMs = Date.parse(persisted);
      if (Number.isFinite(persistedMs)) {
        return new Date(persistedMs).toISOString();
      }
    }
    const explicit = this.#tokenExpiryByDevice.get(deviceId);
    if (explicit !== undefined) {
      return new Date(explicit).toISOString();
    }
    const device = this.#auth
      .listDevices()
      .find((entry) => entry.deviceId === deviceId && !entry.revoked);
    if (!device) return undefined;
    const pairedMs = Date.parse(device.pairedAt);
    if (!Number.isFinite(pairedMs)) return undefined;
    return new Date(pairedMs + this.#legacyTokenGraceMs).toISOString();
  }

  #authenticateBearerToken(
    authHeader: string | undefined,
  ):
    | { readonly device: CompanionDeviceSummaryV1; readonly expiresAt: string }
    | { readonly deviceId: string; readonly expired: true }
    | null {
    const device = this.#auth.authenticateBearer(authHeader);
    if (!device) return null;

    const nowMs = this.#now().getTime();
    const persisted = this.#auth.getTokenExpiresAt(device.deviceId);
    const persistedMs =
      persisted !== undefined ? Date.parse(persisted) : Number.NaN;
    const explicitExpiryMs = this.#tokenExpiryByDevice.get(device.deviceId);
    let expiresAtMs: number;
    if (Number.isFinite(persistedMs)) {
      expiresAtMs = persistedMs;
    } else if (explicitExpiryMs !== undefined) {
      expiresAtMs = explicitExpiryMs;
    } else {
      const pairedMs = Date.parse(device.pairedAt);
      expiresAtMs = Number.isFinite(pairedMs)
        ? pairedMs + this.#legacyTokenGraceMs
        : 0;
    }
    if (nowMs > expiresAtMs) {
      return { deviceId: device.deviceId, expired: true };
    }
    return {
      device,
      expiresAt: new Date(expiresAtMs).toISOString(),
    };
  }

  async #rotateDeviceToken(deviceId: string): Promise<{
    readonly accessToken: string;
    readonly expiresAt: string;
  }> {
    const expiresAtMs = this.#now().getTime() + this.#tokenTtlMs;
    const expiresAt = new Date(expiresAtMs).toISOString();
    const rotated = await this.#auth.rotateDeviceToken(deviceId, expiresAt);
    this.#tokenExpiryByDevice.set(deviceId, expiresAtMs);
    return rotated;
  }

  async #handleHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const method = (req.method ?? "GET").toUpperCase();
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const path = url.pathname;

      if (method === "GET" && path === "/api/v1/health") {
        sendJson(res, 200, {
          ok: true,
          protocolVersion: this.#protocol.COMPANION_PROTOCOL_VERSION,
        });
        return;
      }

      if (method === "POST" && path === "/api/v1/pair") {
        const body = await readJsonBody(req, SMALL_BODY_BYTES);
        const expiresAtMs = this.#now().getTime() + this.#tokenTtlMs;
        const expiresAtIso = new Date(expiresAtMs).toISOString();
        const paired = await this.#auth.exchangePairingCode(body, {
          expiresAt: expiresAtIso,
        });
        this.#tokenExpiryByDevice.set(paired.deviceId, expiresAtMs);
        if (paired.cloudHandoffReady === true) {
          this.#preAuthorizedHandoffByDevice.set(
            paired.deviceId,
            this.#now().getTime() + 2 * 60_000,
          );
        }
        sendJson(res, 200, {
          ...paired,
          expiresAt: expiresAtIso,
        });
        return;
      }

      const authResult = this.#authenticateBearerToken(
        req.headers.authorization,
      );
      if (!authResult) {
        sendJson(res, 401, { error: "Authentication required." });
        return;
      }
      if ("expired" in authResult) {
        this.disconnectDevice(authResult.deviceId);
        sendJson(res, 401, {
          code: "token_expired",
          error:
            "Companion access token has expired. Renew or re-pair this device.",
        });
        return;
      }
      const { device, expiresAt } = authResult;

      if (
        method === "POST" &&
        (path === "/api/v1/token/renew" || path === "/api/v1/auth/renew")
      ) {
        const rotated = await this.#rotateDeviceToken(device.deviceId);
        sendJson(res, 200, {
          accessToken: rotated.accessToken,
          deviceId: device.deviceId,
          expiresAt: rotated.expiresAt,
          protocolVersion: this.#protocol.COMPANION_PROTOCOL_VERSION,
        });
        return;
      }

      if (method === "GET" && path === "/api/v1/bootstrap") {
        const [
          models,
          conversations,
          projectsState,
          briefings,
          codeWorkspacesState,
          computerCloudStatus,
        ] = await Promise.all([
          this.#bridge.listModels(),
          this.#bridge.listConversations(),
          this.#bridge.listProjects({ deviceId: device.deviceId }),
          this.#bridge.listBriefings(),
          this.#bridge.listCodeWorkspaces
            ? this.#bridge.listCodeWorkspaces({ deviceId: device.deviceId })
            : Promise.resolve(undefined),
          this.#bridge.getComputerCloudStatus
            ? this.#bridge.getComputerCloudStatus().catch(() => undefined)
            : Promise.resolve(undefined),
        ]);
        const codeWorkspaces =
          projectsState.codeWorkspaces ??
          codeWorkspacesState?.codeWorkspaces ??
          [];
        const activeCodeWorkspaceId =
          projectsState.activeCodeWorkspaceId !== undefined
            ? projectsState.activeCodeWorkspaceId
            : (codeWorkspacesState?.activeCodeWorkspaceId ?? null);
        const payload: CompanionBootstrapResponseV1 = {
          hostName: this.#bridge.getHostName(),
          protocolVersion: this.#protocol.COMPANION_PROTOCOL_VERSION,
          capabilities: {
            chatModesV1: typeof this.#bridge.startChat === "function",
            codeWorkspacesV1:
              typeof this.#bridge.listCodeWorkspaces === "function",
            missionControlV1:
              typeof this.#bridge.getMissionControl === "function",
            incognitoAttachmentsV1:
              typeof this.#bridge.uploadIncognitoAttachment === "function",
            buildReleaseV1: typeof this.#bridge.buildRelease === "function",
            bypassPermissionsV1:
              typeof this.#bridge.setBypassPermissions === "function",
            automationsV1:
              typeof this.#bridge.setAutomationEnabled === "function",
          },
          ...(computerCloudStatus ? { computerCloudStatus } : {}),
          latestSeq: this.#bus.latestSeq,
          models,
          conversations,
          projects: projectsState.projects,
          activeProjectId: projectsState.activeProjectId,
          codeWorkspaces,
          activeCodeWorkspaceId,
          pendingApprovals: this.#bridge.listPendingApprovals(),
          briefings,
          ...(this.#bridge.listAutomations
            ? { automations: this.#bridge.listAutomations() }
            : {}),
          bypassPermissions: this.#bridge.getBypassPermissions
            ? this.#bridge.getBypassPermissions().enabled
            : false,
          tokenExpiresAt: expiresAt,
        };
        sendJson(res, 200, payload);
        return;
      }

      if (method === "GET" && path === "/api/v1/models") {
        sendJson(res, 200, { models: await this.#bridge.listModels() });
        return;
      }

      if (method === "GET" && path === "/api/v1/conversations") {
        sendJson(res, 200, {
          conversations: await this.#bridge.listConversations(),
        });
        return;
      }

      const convMatch = /^\/api\/v1\/conversations\/([^/]+)$/u.exec(path);
      if (convMatch) {
        const conversationId = decodeURIComponent(convMatch[1]!);
        if (method === "GET") {
          const detail = await this.#bridge.getConversation(conversationId);
          if (!detail) {
            sendJson(res, 404, { error: "Conversation not found." });
            return;
          }
          sendJson(res, 200, detail);
          return;
        }
        if (method === "PATCH") {
          const body = asPlainObject(await readJsonBody(req, SMALL_BODY_BYTES));
          if (typeof body["title"] === "string") {
            await this.#bridge.renameConversation(
              conversationId,
              body["title"],
            );
          }
          if (typeof body["pinned"] === "boolean") {
            await this.#bridge.setConversationPinned(
              conversationId,
              body["pinned"],
            );
          }
          if (
            typeof body["archived"] === "boolean" &&
            this.#bridge.setConversationArchived
          ) {
            await this.#bridge.setConversationArchived(
              conversationId,
              body["archived"],
            );
          }
          const updated = await this.#bridge.getConversation(conversationId);
          if (!updated) {
            sendJson(res, 404, { error: "Conversation not found." });
            return;
          }
          this.publishConversationsChanged(conversationId);
          sendJson(res, 200, updated);
          return;
        }
        if (method === "DELETE") {
          await this.#bridge.deleteConversation(conversationId);
          this.publishConversationsChanged(conversationId);
          sendJson(res, 200, { deleted: true });
          return;
        }
      }

      if (method === "POST" && path === "/api/v1/chat/start") {
        const body = this.#protocol.validateChatStartRequest(
          await readJsonBody(req, SMALL_BODY_BYTES),
        );
        const started = await this.#startChatOnce(body, device.deviceId);
        sendJson(res, 202, started);
        return;
      }

      if (method === "POST" && path === "/api/v1/incognito/attachments") {
        if (!this.#bridge.uploadIncognitoAttachment) {
          sendJson(res, 503, {
            error: "Ephemeral incognito attachments are unavailable.",
          });
          return;
        }
        const body = this.#protocol.validateIncognitoAttachmentUploadRequest(
          await readJsonBody(req, INCOGNITO_ATTACHMENT_BODY_BYTES),
        );
        const uploaded = await this.#bridge.uploadIncognitoAttachment(body, {
          deviceId: device.deviceId,
        });
        sendJson(res, 201, uploaded);
        return;
      }

      if (method === "GET" && path === "/api/v1/mission-control") {
        if (!this.#bridge.getMissionControl) {
          sendJson(res, 503, { error: "Team runs are unavailable." });
          return;
        }
        sendJson(res, 200, await this.#bridge.getMissionControl());
        return;
      }

      const mcStepMatch =
        /^\/api\/v1\/mission-control\/([^/]+)\/steps\/([^/]+)\/([^/]+)$/u.exec(
          path,
        );
      if (method === "POST" && mcStepMatch) {
        if (!this.#bridge.controlMissionControlStep) {
          sendJson(res, 503, { error: "Team runs are unavailable." });
          return;
        }
        const goalRunId = decodeURIComponent(mcStepMatch[1]!);
        const stepId = decodeURIComponent(mcStepMatch[2]!);
        const action = this.#protocol.validateMissionControlStepAction(
          decodeURIComponent(mcStepMatch[3]!),
        );
        const result = await this.#bridge.controlMissionControlStep(
          goalRunId,
          stepId,
          action,
          { deviceId: device.deviceId },
        );
        this.publishMissionControlChanged(goalRunId);
        sendJson(res, 200, result);
        return;
      }

      const mcDiffMatch = /^\/api\/v1\/mission-control\/([^/]+)\/diff$/u.exec(
        path,
      );
      if (method === "GET" && mcDiffMatch) {
        if (!this.#bridge.getMissionControlDiff) {
          sendJson(res, 503, { error: "Team runs are unavailable." });
          return;
        }
        const goalRunId = decodeURIComponent(mcDiffMatch[1]!);
        sendJson(res, 200, await this.#bridge.getMissionControlDiff(goalRunId));
        return;
      }

      const mcMergeMatch = /^\/api\/v1\/mission-control\/([^/]+)\/merge$/u.exec(
        path,
      );
      if (method === "POST" && mcMergeMatch) {
        if (!this.#bridge.mergeMissionControlGoal) {
          sendJson(res, 503, { error: "Team runs are unavailable." });
          return;
        }
        const goalRunId = decodeURIComponent(mcMergeMatch[1]!);
        const parsed = this.#protocol.validateMissionControlMergeRequest(
          await readJsonBody(req, SMALL_BODY_BYTES),
        );
        const result = await this.#bridge.mergeMissionControlGoal(
          goalRunId,
          parsed.expectedCommitSha,
          { deviceId: device.deviceId },
        );
        this.publishMissionControlChanged(goalRunId);
        sendJson(res, 200, result);
        return;
      }

      const mcDismissMatch =
        /^\/api\/v1\/mission-control\/([^/]+)\/dismiss$/u.exec(path);
      if (method === "POST" && mcDismissMatch) {
        if (!this.#bridge.dismissMissionControlGoal) {
          sendJson(res, 503, { error: "Team runs are unavailable." });
          return;
        }
        const goalRunId = decodeURIComponent(mcDismissMatch[1]!);
        const result = await this.#bridge.dismissMissionControlGoal(goalRunId, {
          deviceId: device.deviceId,
        });
        this.publishMissionControlChanged(goalRunId);
        sendJson(res, 200, result);
        return;
      }

      if (method === "GET" && path === "/api/v1/chief-of-staff") {
        if (!this.#bridge.getChiefOfStaff) {
          sendJson(res, 503, { error: "Daily brief is unavailable." });
          return;
        }
        sendJson(res, 200, await this.#bridge.getChiefOfStaff());
        return;
      }

      if (method === "POST" && path === "/api/v1/chief-of-staff/brief") {
        if (!this.#bridge.runChiefOfStaffBrief) {
          sendJson(res, 503, { error: "Daily brief is unavailable." });
          return;
        }
        sendJson(res, 200, await this.#bridge.runChiefOfStaffBrief());
        return;
      }

      const cosApproveMatch =
        /^\/api\/v1\/chief-of-staff\/proposals\/([^/]+)\/approve$/u.exec(path);
      if (method === "POST" && cosApproveMatch) {
        if (!this.#bridge.approveChiefOfStaffProposal) {
          sendJson(res, 503, { error: "Daily brief is unavailable." });
          return;
        }
        const proposalId = decodeURIComponent(cosApproveMatch[1]!);
        sendJson(
          res,
          200,
          await this.#bridge.approveChiefOfStaffProposal(proposalId, {
            deviceId: device.deviceId,
          }),
        );
        return;
      }

      const cosDismissMatch =
        /^\/api\/v1\/chief-of-staff\/proposals\/([^/]+)\/dismiss$/u.exec(path);
      if (method === "POST" && cosDismissMatch) {
        if (!this.#bridge.dismissChiefOfStaffProposal) {
          sendJson(res, 503, { error: "Daily brief is unavailable." });
          return;
        }
        const proposalId = decodeURIComponent(cosDismissMatch[1]!);
        sendJson(
          res,
          200,
          await this.#bridge.dismissChiefOfStaffProposal(proposalId),
        );
        return;
      }

      if (method === "POST" && path === "/api/v1/incognito/clear") {
        if (!this.#bridge.clearIncognito) {
          sendJson(res, 503, { error: "Incognito clear is unavailable." });
          return;
        }
        const body = this.#protocol.validateIncognitoClearRequest(
          await readJsonBody(req, SMALL_BODY_BYTES),
        );
        const result = await this.#bridge.clearIncognito(body.conversationId, {
          deviceId: device.deviceId,
        });
        sendJson(res, 200, result);
        return;
      }

      if (method === "POST" && path === "/api/v1/chat/steer") {
        if (!this.#bridge.steerChat) {
          sendJson(res, 404, {
            error: "Update Teyrin on your computer to steer a chat.",
          });
          return;
        }
        const body = this.#protocol.validateChatSteerRequest(
          await readJsonBody(req, SMALL_BODY_BYTES),
        );
        if (!this.#bridge.steerChat(body)) {
          throw new CompanionConflictError(
            "This run cannot take guidance now. You can queue it as the next message.",
          );
        }
        sendJson(res, 200, { accepted: true });
        return;
      }

      if (method === "POST" && path === "/api/v1/chat/cancel") {
        const body = this.#protocol.validateChatCancelRequest(
          await readJsonBody(req, SMALL_BODY_BYTES),
        );
        const cancelled = await this.#bridge.cancelChat(body, {
          deviceId: device.deviceId,
        });
        sendJson(res, 200, { cancelled });
        return;
      }

      if (method === "POST" && path === "/api/v1/orchestrate/steer") {
        if (!this.#bridge.steerOrchestration) {
          sendJson(res, 503, {
            error: "Orchestration steering is unavailable.",
          });
          return;
        }
        const body = this.#protocol.validateOrchestrateSteerRequest(
          await readJsonBody(req, SMALL_BODY_BYTES),
        );
        const result = await this.#bridge.steerOrchestration(body, {
          deviceId: device.deviceId,
        });
        sendJson(res, 200, result);
        return;
      }

      if (method === "POST" && path === "/api/v1/attachments") {
        const body = this.#protocol.validateAttachmentUploadRequest(
          await readJsonBody(req, ATTACHMENT_BODY_BYTES),
        );
        const uploaded = await this.#uploadOnce(body, device.deviceId);
        sendJson(res, 201, uploaded);
        return;
      }

      const artifactMatch =
        /^\/api\/v1\/artifacts\/([^/]+)\/([^/]+)\/download$/u.exec(path);
      if (method === "GET" && artifactMatch) {
        const artifactId = decodeURIComponent(artifactMatch[1]!);
        const versionId = decodeURIComponent(artifactMatch[2]!);
        const artifact = await this.#bridge.downloadArtifact(
          artifactId,
          versionId,
        );
        if (!artifact) {
          sendJson(res, 404, { error: "Artifact not found." });
          return;
        }
        res.statusCode = 200;
        res.setHeader("Content-Type", artifact.mimeType);
        res.setHeader("Content-Length", String(artifact.bytes.byteLength));
        res.setHeader(
          "X-Teyrin-Content-SHA256",
          createHash("sha256").update(artifact.bytes).digest("hex"),
        );
        res.setHeader(
          "Content-Disposition",
          attachmentHeader(artifact.fileName),
        );
        res.setHeader("Cache-Control", "no-store");
        res.end(artifact.bytes);
        return;
      }

      if (method === "GET" && path === "/api/v1/build-release") {
        if (typeof this.#bridge.buildRelease !== "function") {
          sendJson(res, 404, {
            error: "Build and release management is unavailable.",
          });
          return;
        }
        sendJson(
          res,
          200,
          await this.#bridge.buildRelease({ deviceId: device.deviceId }),
        );
        return;
      }

      if (method === "GET" && path === "/api/v1/build-release/plan") {
        if (typeof this.#bridge.planBuild !== "function") {
          sendJson(res, 404, { error: "Build planning is unavailable." });
          return;
        }
        const url = new URL(req.url ?? path, "http://127.0.0.1");
        const request = this.#protocol.validateBuildPlanRequest({
          kind: url.searchParams.get("kind"),
          platform: url.searchParams.get("platform"),
          profileId: url.searchParams.get("profileId"),
          workspaceId: url.searchParams.get("workspaceId"),
          ...(url.searchParams.get("version")
            ? { version: url.searchParams.get("version") }
            : {}),
        });
        sendJson(
          res,
          200,
          await this.#bridge.planBuild(request, { deviceId: device.deviceId }),
        );
        return;
      }

      if (method === "POST" && path === "/api/v1/build-release/builds") {
        if (typeof this.#bridge.startBuild !== "function") {
          sendJson(res, 404, { error: "Starting a build is unavailable." });
          return;
        }
        const body = this.#protocol.validateBuildStartRequest(
          await readJsonBody(req, SMALL_BODY_BYTES),
        );
        const started = await this.#bridge.startBuild(body, {
          deviceId: device.deviceId,
        });
        sendJson(res, 202, started);
        return;
      }

      const buildOperationMatch =
        /^\/api\/v1\/build-release\/operations\/([^/]+)$/u.exec(path);
      if (method === "GET" && buildOperationMatch) {
        if (typeof this.#bridge.getBuildOperation !== "function") {
          sendJson(res, 404, { error: "Build operations are unavailable." });
          return;
        }
        const operationId = decodeURIComponent(buildOperationMatch[1]!);
        const operation = await this.#bridge.getBuildOperation(operationId, {
          deviceId: device.deviceId,
        });
        if (!operation) {
          sendJson(res, 404, { error: "Build operation not found." });
          return;
        }
        sendJson(res, 200, operation);
        return;
      }

      const buildOperationCancelMatch =
        /^\/api\/v1\/build-release\/operations\/([^/]+)\/cancel$/u.exec(path);
      if (method === "POST" && buildOperationCancelMatch) {
        if (typeof this.#bridge.cancelBuildOperation !== "function") {
          sendJson(res, 404, { error: "Build cancellation is unavailable." });
          return;
        }
        const operationId = decodeURIComponent(buildOperationCancelMatch[1]!);
        sendJson(
          res,
          200,
          await this.#bridge.cancelBuildOperation(operationId, {
            deviceId: device.deviceId,
          }),
        );
        return;
      }

      const buildArtifactMatch =
        /^\/api\/v1\/build-release\/artifacts\/([^/]+)\/download$/u.exec(path);
      if (method === "GET" && buildArtifactMatch) {
        if (typeof this.#bridge.buildArtifactDownload !== "function") {
          sendJson(res, 404, {
            error: "Build artifact download is unavailable.",
          });
          return;
        }
        const artifactId = decodeURIComponent(buildArtifactMatch[1]!);
        const download = await this.#bridge.buildArtifactDownload(artifactId, {
          deviceId: device.deviceId,
        });
        if (!download) {
          sendJson(res, 404, { error: "Build artifact not found." });
          return;
        }
        const range = parseHttpRange(req.headers.range, download.sizeBytes);
        if (range === "invalid") {
          res.statusCode = 416;
          res.setHeader("Content-Range", `bytes */${download.sizeBytes}`);
          res.end();
          return;
        }
        const start = range?.start ?? 0;
        const end = range?.end ?? Math.max(0, download.sizeBytes - 1);
        res.statusCode = range ? 206 : 200;
        res.setHeader("Content-Type", download.mediaType);
        res.setHeader("Content-Length", String(end - start + 1));
        res.setHeader("Accept-Ranges", "bytes");
        if (range) {
          res.setHeader(
            "Content-Range",
            `bytes ${start}-${end}/${download.sizeBytes}`,
          );
        }
        res.setHeader("X-Teyrin-Content-SHA256", download.sha256);
        res.setHeader(
          "Content-Disposition",
          attachmentHeader(download.fileName),
        );
        res.setHeader("Cache-Control", "no-store");
        const stream = createReadStream(download.path, { end, start });
        stream.on("error", () => res.destroy());
        stream.pipe(res);
        return;
      }

      const releaseApprovalMatch =
        /^\/api\/v1\/build-release\/releases\/([^/]+)\/approval$/u.exec(path);
      if (method === "GET" && releaseApprovalMatch) {
        if (typeof this.#bridge.releaseApproval !== "function") {
          sendJson(res, 404, { error: "Release approval is unavailable." });
          return;
        }
        const runId = decodeURIComponent(releaseApprovalMatch[1]!);
        const url = new URL(req.url ?? path, "http://127.0.0.1");
        const purpose =
          url.searchParams.get("purpose") === "publish" ? "publish" : "upload";
        sendJson(
          res,
          200,
          await this.#bridge.releaseApproval(runId, purpose, {
            deviceId: device.deviceId,
          }),
        );
        return;
      }

      const releaseActionMatch =
        /^\/api\/v1\/build-release\/releases\/([^/]+)\/action$/u.exec(path);
      if (method === "POST" && releaseActionMatch) {
        if (typeof this.#bridge.releaseAction !== "function") {
          sendJson(res, 404, { error: "Release actions are unavailable." });
          return;
        }
        const runId = decodeURIComponent(releaseActionMatch[1]!);
        const body = this.#protocol.validateReleaseActionRequest(
          await readJsonBody(req, SMALL_BODY_BYTES),
        );
        sendJson(
          res,
          200,
          await this.#bridge.releaseAction(runId, body, {
            deviceId: device.deviceId,
          }),
        );
        return;
      }

      if (method === "GET" && path === "/api/v1/projects") {
        sendJson(res, 200, await this.#loadProjectsResponse(device.deviceId));
        return;
      }

      const selectProjectMatch = /^\/api\/v1\/projects\/([^/]+)\/select$/u.exec(
        path,
      );
      if (method === "POST" && selectProjectMatch) {
        await this.#bridge.selectProject(
          decodeURIComponent(selectProjectMatch[1]!),
          { deviceId: device.deviceId },
        );
        this.publishConversationsChanged();
        sendJson(res, 200, await this.#loadProjectsResponse(device.deviceId));
        return;
      }

      if (method === "GET" && path === "/api/v1/code-workspaces") {
        const state: CompanionCodeWorkspacesResponseV1 = this.#bridge
          .listCodeWorkspaces
          ? await this.#bridge.listCodeWorkspaces({ deviceId: device.deviceId })
          : { codeWorkspaces: [], activeCodeWorkspaceId: null };
        sendJson(res, 200, state);
        return;
      }

      if (method === "POST" && path === "/api/v1/code-workspaces/select") {
        if (!this.#bridge.selectCodeWorkspace) {
          sendJson(res, 503, { error: "Code workspaces are unavailable." });
          return;
        }
        const parsed = this.#protocol.validateSelectCodeWorkspaceRequest(
          await readJsonBody(req, SMALL_BODY_BYTES),
        );
        const result = await this.#bridge.selectCodeWorkspace(
          parsed.codeWorkspaceId,
          { deviceId: device.deviceId },
        );
        this.publishConversationsChanged();
        sendJson(res, 200, {
          activeCodeWorkspaceId: result.activeCodeWorkspaceId,
        });
        return;
      }

      if (method === "GET" && path === "/api/v1/approvals") {
        sendJson(res, 200, {
          pending: this.#bridge.listPendingApprovals(),
        });
        return;
      }

      if (method === "GET" && path === "/api/v1/safety/bypass-permissions") {
        sendJson(res, 200, {
          enabled: this.#bridge.getBypassPermissions
            ? this.#bridge.getBypassPermissions().enabled
            : false,
        });
        return;
      }

      if (method === "POST" && path === "/api/v1/safety/bypass-permissions") {
        if (!this.#bridge.setBypassPermissions) {
          sendJson(res, 503, {
            error: "Bypass permissions control is unavailable.",
          });
          return;
        }
        const parsed = this.#protocol.validateBypassPermissionsRequest(
          await readJsonBody(req, SMALL_BODY_BYTES),
        );
        const updated = await this.#bridge.setBypassPermissions(
          parsed.enabled,
          { deviceId: device.deviceId },
        );
        this.publishBypassPermissionsChanged(updated.enabled);
        sendJson(res, updated.pendingDesktopConfirmation ? 202 : 200, {
          enabled: updated.enabled,
          ...(updated.pendingDesktopConfirmation
            ? { pendingDesktopConfirmation: true }
            : {}),
        });
        return;
      }

      const approvalMatch = /^\/api\/v1\/approvals\/([^/]+)\/decide$/u.exec(
        path,
      );
      if (method === "POST" && approvalMatch) {
        const approvalId = decodeURIComponent(approvalMatch[1]!);
        const rawBody = asPlainObject(
          await readJsonBody(req, SMALL_BODY_BYTES),
        );
        const parsed = this.#protocol.validateApprovalDecisionRequest({
          ...rawBody,
          approvalId,
        });
        if (
          typeof parsed.payloadDigest !== "string" ||
          !parsed.payloadDigest.trim()
        ) {
          throw new TypeError("Approval payload digest is required.");
        }
        const decisionOptions: CompanionApprovalDecisionOptionsV1 = {
          ...(parsed.commandPattern !== undefined
            ? { commandPattern: parsed.commandPattern }
            : {}),
          ...(parsed.denyScope !== undefined
            ? { denyScope: parsed.denyScope }
            : {}),
          ...(parsed.expiresAt !== undefined
            ? { expiresAt: parsed.expiresAt }
            : {}),
          ...(parsed.maxUses !== undefined ? { maxUses: parsed.maxUses } : {}),
          ...(parsed.pattern !== undefined ? { pattern: parsed.pattern } : {}),
          ...(parsed.reason !== undefined ? { reason: parsed.reason } : {}),
          ...(parsed.scope !== undefined ? { scope: parsed.scope } : {}),
        };
        const hasOptions = Object.keys(decisionOptions).length > 0;
        await this.#bridge.decideApproval(
          parsed.approvalId,
          parsed.decision,
          parsed.payloadDigest,
          ...(hasOptions ? [decisionOptions] : []),
        );
        sendJson(res, 200, {
          resolved: true,
          pending: this.#bridge.listPendingApprovals(),
        });
        return;
      }

      if (method === "GET" && path === "/api/v1/connections") {
        if (!this.#bridge.listConnections) {
          sendJson(res, 200, { connections: [] });
          return;
        }
        sendJson(res, 200, await this.#bridge.listConnections());
        return;
      }

      if (method === "POST" && path === "/api/v1/connections/sharing") {
        if (!this.#bridge.shareConnections) {
          sendJson(res, 503, {
            error: "Teyrin Cloud is not available on this computer.",
          });
          return;
        }
        const body = asPlainObject(await readJsonBody(req, SMALL_BODY_BYTES));
        const { connectionId, enabled } = body;
        if (typeof enabled !== "boolean") {
          throw new TypeError("enabled must be a boolean.");
        }
        if (
          connectionId !== undefined &&
          (typeof connectionId !== "string" ||
            !connectionId ||
            connectionId.length > 200)
        ) {
          throw new TypeError("connectionId is invalid.");
        }
        sendJson(
          res,
          200,
          await this.#bridge.shareConnections({
            ...(connectionId ? { connectionId } : {}),
            deviceName: device.deviceName,
            enabled,
          }),
        );
        return;
      }

      const connectionToggleMatch =
        /^\/api\/v1\/connections\/([^/]+)\/toggle$/u.exec(path);
      if (method === "POST" && connectionToggleMatch) {
        if (!this.#bridge.toggleConnection) {
          sendJson(res, 503, {
            error: "Connection management is unavailable.",
          });
          return;
        }
        const body = asPlainObject(await readJsonBody(req, SMALL_BODY_BYTES));
        if (typeof body["enabled"] !== "boolean") {
          throw new TypeError("enabled must be a boolean.");
        }
        sendJson(
          res,
          200,
          await this.#bridge.toggleConnection(
            decodeURIComponent(connectionToggleMatch[1]!),
            body["enabled"],
          ),
        );
        return;
      }

      const connectionTestMatch =
        /^\/api\/v1\/connections\/([^/]+)\/test$/u.exec(path);
      if (method === "POST" && connectionTestMatch) {
        if (!this.#bridge.testConnection) {
          sendJson(res, 503, { error: "Connection testing is unavailable." });
          return;
        }
        sendJson(
          res,
          200,
          await this.#bridge.testConnection(
            decodeURIComponent(connectionTestMatch[1]!),
          ),
        );
        return;
      }

      const connectionOpenMatch =
        /^\/api\/v1\/connections\/([^/]+)\/open$/u.exec(path);
      if (method === "POST" && connectionOpenMatch) {
        if (!this.#bridge.openConnection) {
          sendJson(res, 503, {
            error: "Opening connection setup on this computer is unavailable.",
          });
          return;
        }
        sendJson(
          res,
          200,
          await this.#bridge.openConnection(
            decodeURIComponent(connectionOpenMatch[1]!),
          ),
        );
        return;
      }

      const connectionDeleteMatch = /^\/api\/v1\/connections\/([^/]+)$/u.exec(
        path,
      );
      if (method === "DELETE" && connectionDeleteMatch) {
        if (!this.#bridge.removeConnection) {
          sendJson(res, 503, { error: "Connection removal is unavailable." });
          return;
        }
        sendJson(
          res,
          200,
          await this.#bridge.removeConnection(
            decodeURIComponent(connectionDeleteMatch[1]!),
          ),
        );
        return;
      }

      if (method === "POST" && path === "/api/v1/cloud-sync/handoff") {
        if (!this.#bridge.requestCloudSyncHandoff) {
          sendJson(res, 503, {
            error: "Cloud Sync handoff is unavailable on this computer.",
          });
          return;
        }
        const expiresAtHandoff = this.#preAuthorizedHandoffByDevice.get(
          device.deviceId,
        );
        let preAuthorized = false;
        if (expiresAtHandoff !== undefined) {
          this.#preAuthorizedHandoffByDevice.delete(device.deviceId);
          if (this.#now().getTime() <= expiresAtHandoff) {
            preAuthorized = true;
          }
        }
        const body = asPlainObject(await readJsonBody(req, SMALL_BODY_BYTES));
        res.setHeader("Cache-Control", "no-store");
        const handoff = await this.#bridge.requestCloudSyncHandoff(
          device.deviceName,
          {
            automatic: body["automatic"] === true,
            deviceId: device.deviceId,
            preAuthorized,
          },
        );
        if (handoff) sendJson(res, 200, handoff);
        else sendJson(res, 409, { error: "Ask on this phone first." });
        return;
      }

      if (
        method === "POST" &&
        (path === "/api/proactive/inbox/dismiss-all" ||
          path === "/api/v1/proactive/inbox/dismiss-all")
      ) {
        if (!this.#bridge.proactive) {
          sendJson(res, 503, { error: "Proactive inbox is unavailable." });
          return;
        }
        const inbox = await this.#bridge.proactive.getInbox();
        const actor = `companion:${device.deviceId}`;
        for (const item of inbox.items) {
          await this.#bridge.proactive.dismissItem(item.id, actor);
        }
        const updated = await this.#bridge.proactive.getInbox();
        sendJson(res, 200, updated);
        return;
      }

      if (method === "GET" && path === "/api/v1/briefings") {
        sendJson(res, 200, { briefings: await this.#bridge.listBriefings() });
        return;
      }

      const automationMatch =
        /^\/api\/v1\/automations\/([^/]+)\/enabled$/u.exec(path);
      if (method === "POST" && automationMatch) {
        if (!this.#bridge.setAutomationEnabled) {
          sendJson(res, 503, { error: "Automations are unavailable." });
          return;
        }
        const { enabled } = this.#protocol.validateAutomationEnabledRequest(
          await readJsonBody(req, SMALL_BODY_BYTES),
        );
        sendJson(res, 200, {
          automations: await this.#bridge.setAutomationEnabled(
            decodeURIComponent(automationMatch[1]!),
            enabled,
          ),
        });
        return;
      }

      const runBriefingMatch = /^\/api\/v1\/briefings\/([^/]+)\/run$/u.exec(
        path,
      );
      if (method === "POST" && runBriefingMatch) {
        const result = await this.#bridge.runBriefingNow(
          decodeURIComponent(runBriefingMatch[1]!),
        );
        sendJson(res, 202, result);
        return;
      }

      if (
        method === "GET" &&
        (path === "/api/proactive/inbox" || path === "/api/v1/proactive/inbox")
      ) {
        if (!this.#bridge.proactive) {
          sendJson(res, 503, { error: "Proactive inbox is unavailable." });
          return;
        }
        const inbox = await this.#bridge.proactive.getInbox();
        sendJson(res, 200, inbox);
        return;
      }

      if (
        method === "POST" &&
        (path === "/api/proactive/approve" ||
          path === "/api/v1/proactive/approve")
      ) {
        if (!this.#bridge.proactive) {
          sendJson(res, 503, { error: "Proactive inbox is unavailable." });
          return;
        }
        const body = asPlainObject(await readJsonBody(req, SMALL_BODY_BYTES));
        const id = requireNonEmptyString(body["id"], "id");
        const actor = `companion:${device.deviceId}`;
        const result = await this.#bridge.proactive.approveItem(id, actor);
        sendJson(res, 200, {
          approved: true,
          auditActor: actor,
          item: result.item,
          ...(result.draftedAction
            ? { draftedAction: result.draftedAction }
            : {}),
          prompt: result.prompt,
          requiresApproval: result.requiresApproval,
        });
        return;
      }

      if (
        method === "POST" &&
        (path === "/api/proactive/dismiss" ||
          path === "/api/v1/proactive/dismiss")
      ) {
        if (!this.#bridge.proactive) {
          sendJson(res, 503, { error: "Proactive inbox is unavailable." });
          return;
        }
        const body = asPlainObject(await readJsonBody(req, SMALL_BODY_BYTES));
        const id = requireNonEmptyString(body["id"], "id");
        const actor = `companion:${device.deviceId}`;
        const item = await this.#bridge.proactive.dismissItem(id, actor);
        sendJson(res, 200, { dismissed: true, auditActor: actor, item });
        return;
      }

      if (
        method === "POST" &&
        (path === "/api/proactive/snooze" ||
          path === "/api/v1/proactive/snooze")
      ) {
        if (!this.#bridge.proactive) {
          sendJson(res, 503, { error: "Proactive inbox is unavailable." });
          return;
        }
        const body = asPlainObject(await readJsonBody(req, SMALL_BODY_BYTES));
        const id = requireNonEmptyString(body["id"], "id");
        const minutesRaw = body["minutes"] === undefined ? 60 : body["minutes"];
        if (
          typeof minutesRaw !== "number" ||
          !Number.isSafeInteger(minutesRaw) ||
          minutesRaw < 1 ||
          minutesRaw > 7 * 24 * 60
        ) {
          throw new TypeError(
            "minutes must be a whole number from 1 to 10080.",
          );
        }
        const actor = `companion:${device.deviceId}`;
        const item = await this.#bridge.proactive.snoozeItem(
          id,
          minutesRaw,
          actor,
        );
        sendJson(res, 200, { snoozed: true, auditActor: actor, item });
        return;
      }

      if (
        method === "GET" &&
        (path === "/api/v1/memories/sync" || path === "/v1/memories/sync")
      ) {
        if (!this.#bridge.syncMemoriesGet) {
          sendJson(res, 503, { error: "Memory sync is unavailable." });
          return;
        }
        const since =
          new URL(req.url ?? path, "http://127.0.0.1").searchParams.get(
            "since",
          ) ?? undefined;
        sendJson(res, 200, await this.#bridge.syncMemoriesGet(since));
        return;
      }

      if (
        method === "POST" &&
        (path === "/api/v1/memories/sync" || path === "/v1/memories/sync")
      ) {
        if (!this.#bridge.syncMemoriesPost) {
          sendJson(res, 503, { error: "Memory sync is unavailable." });
          return;
        }
        const body = this.#protocol.validateMemorySyncRequest(
          await readJsonBody(req, 2 * 1024 * 1024),
        );
        const result = await this.#bridge.syncMemoriesPost(body);
        this.publishMemorySynced({
          type: "memory.synced",
          serverTime: result.serverTime,
          changedIds: result.items.map((item) => item.recordId),
        });
        sendJson(res, 200, result);
        return;
      }

      if (
        method === "POST" &&
        (path === "/api/v1/memories/undo" || path === "/v1/memories/undo")
      ) {
        if (!this.#bridge.undoMemory) {
          sendJson(res, 503, { error: "Memory undo is unavailable." });
          return;
        }
        const body = this.#protocol.validateMemoryUndoRequest(
          await readJsonBody(req, 32 * 1024),
        );
        const result = await this.#bridge.undoMemory(body);
        this.publishMemorySynced({
          type: "memory.synced",
          serverTime: new Date(this.#now()).toISOString(),
          changedIds: [result.deletedId, ...result.restoredIds],
        });
        sendJson(res, 200, result);
        return;
      }

      if (
        method === "POST" &&
        (path === "/api/v1/memories/pending/respond" ||
          path === "/v1/memories/pending/respond")
      ) {
        if (!this.#bridge.respondPendingMemory) {
          sendJson(res, 503, {
            error: "Pending memory response is unavailable.",
          });
          return;
        }
        const body = this.#protocol.validateMemoryPendingRespondRequest(
          await readJsonBody(req, 32 * 1024),
        );
        const result = await this.#bridge.respondPendingMemory(body);
        if (result.recordId) {
          this.publishMemorySynced({
            type: "memory.synced",
            serverTime: new Date(this.#now()).toISOString(),
            changedIds: [result.recordId],
          });
        }
        sendJson(res, 200, result);
        return;
      }

      sendJson(res, 404, { error: "Not found." });
    } catch (error) {
      if (error instanceof CompanionRequestBusyError) {
        sendJson(res, 503, { error: error.message });
        return;
      }
      if (
        error instanceof Error &&
        (error.message === "The worktree has been removed." ||
          error.message === "The worktree is unavailable in this project.")
      ) {
        sendJson(res, 409, {
          error:
            "This coding run's temporary folder no longer exists. You can discard it.",
        });
        return;
      }
      const status =
        error instanceof PayloadTooLargeError
          ? 413
          : error instanceof CompanionForbiddenError
            ? 403
            : error instanceof CompanionConflictError
              ? 409
              : error instanceof ProactiveItemNotFoundError ||
                  error instanceof CompanionResourceNotFoundError ||
                  (error instanceof Error &&
                    error.name === "GoalRunNotFoundError")
                ? 404
                : error instanceof TypeError
                  ? 400
                  : 500;
      const message =
        error instanceof TypeError ||
        error instanceof PayloadTooLargeError ||
        error instanceof CompanionForbiddenError ||
        error instanceof CompanionConflictError ||
        error instanceof ProactiveItemNotFoundError ||
        error instanceof CompanionResourceNotFoundError ||
        (error instanceof Error && error.name === "GoalRunNotFoundError")
          ? error.message
          : "Companion request could not be completed.";
      sendJson(res, status, { error: message });
    }
  }

  async #loadProjectsResponse(
    deviceId?: string,
  ): Promise<CompanionProjectsResponseV1> {
    const context = deviceId !== undefined ? { deviceId } : undefined;
    const projectsState = await this.#bridge.listProjects(context);
    if (
      projectsState.codeWorkspaces !== undefined &&
      projectsState.activeCodeWorkspaceId !== undefined
    ) {
      return projectsState;
    }
    const codeState = this.#bridge.listCodeWorkspaces
      ? await this.#bridge.listCodeWorkspaces(context)
      : undefined;
    return {
      activeProjectId: projectsState.activeProjectId,
      projects: projectsState.projects,
      codeWorkspaces:
        projectsState.codeWorkspaces ?? codeState?.codeWorkspaces ?? [],
      activeCodeWorkspaceId:
        projectsState.activeCodeWorkspaceId !== undefined
          ? projectsState.activeCodeWorkspaceId
          : (codeState?.activeCodeWorkspaceId ?? null),
    };
  }
}

export class CompanionResourceNotFoundError extends Error {}

export class CompanionForbiddenError extends Error {}

export class CompanionConflictError extends Error {}

class PayloadTooLargeError extends Error {
  public constructor() {
    super("Request body exceeds the maximum allowed size.");
  }
}

class CompanionRequestBusyError extends Error {}

function asPlainObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError("Request body must be a JSON object.");
  }
  return value as Record<string, unknown>;
}

function requireNonEmptyString(value: unknown, field: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new TypeError(`${field} must be a non-empty string.`);
  }
  return value.trim();
}

async function readJsonBody(
  req: IncomingMessage,
  maxBytes: number,
): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.byteLength;
    if (total > maxBytes) {
      throw new PayloadTooLargeError();
    }
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString("utf8").trim();
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw new TypeError("Request body is not valid JSON.");
  }
}

/**
 * A header may only hold basic characters, and Node refuses to send any other.
 * The real name goes in the second form, so "Guide — 8 × 10" still downloads.
 */
export function attachmentHeader(fileName: string): string {
  const name = fileName.replace(/[\p{Cc}\p{Surrogate}"\\]/gu, "_");
  const basic = name.replace(/[^\x20-\x7e]/gu, "_");
  const encoded = encodeURIComponent(name).replace(
    /['()*]/gu,
    (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `attachment; filename="${basic}"; filename*=UTF-8''${encoded}`;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Content-Length", String(Buffer.byteLength(payload, "utf8")));
  res.setHeader("Cache-Control", "no-store");
  res.end(payload);
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}
