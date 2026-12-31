import { createHash, randomUUID } from "node:crypto";
import { isAbsolute } from "node:path";

import type {
  TrustedChatToolResultV1,
  TrustedChatToolV1,
} from "@teyrin/chat-runtime" with { "resolution-mode": "import" };
import type {
  ImageContentBlock,
  JsonObject,
  ModelToolDefinition,
} from "@teyrin/contracts" with { "resolution-mode": "import" };

import type { CloudConnectorOAuthBundleV1 } from "./cloud-connector-promotion.js";
import {
  MAX_WRITE_TEXT,
  writeResult,
  type ToolWriteGateV1,
} from "./connector-tools.js";
import {
  assertPublicHttpsUrlSync,
  isMcpOAuthReauthError,
  type McpOAuthDnsLookupV1,
  type McpOAuthStatusV1,
} from "./mcp-oauth.js";

/*
 * MCP servers the owner added in Settings. Their tools join the chat loop
 * as `mcp.<server>.<tool>`. A server is code or a service the owner chose,
 * but what it says about itself (names, descriptions, schemas, results) is
 * untrusted: descriptions are labelled and capped, schemas are rebuilt into
 * Teyrin's closed subset, and every MCP tool stays `effectClass: "write"`
 * and runs through `ToolWriteGate` (an untrusted server cannot self-exempt
 * from approval via `readOnlyHint`; annotations are surfaced as unverified
 * hints on the approval card instead).
 *
 * Secrets in a server's environment or headers stay in main: the settings
 * view lists their names only, and captured stderr is redacted.
 */

const MAX_SERVERS = 20;
const MAX_STORED_TOOLS_PER_SERVER = 250;
export const MAX_PROMPT_TOOLS_PER_SERVER = 24;
const MAX_AUTO_READ_ONLY_AUDIT_ENTRIES = 500;

/**
 * Only tools whose first word is an explicit reading verb AND whose split words
 * contain zero mutating, sending, deleting, approving, or payment terms may
 * ever run without asking when the owner opts in on one server.
 */
const MCP_READ_ONLY_VERB_PREFIXES = new Set([
  "count",
  "describe",
  "fetch",
  "find",
  "get",
  "inspect",
  "list",
  "lookup",
  "read",
  "search",
  "show",
  "stats",
  "status",
  "view",
]);

const MCP_UNSAFE_TOOL_WORDS = new Set([
  "add",
  "append",
  "approve",
  "archive",
  "bash",
  "bill",
  "book",
  "buy",
  "cancel",
  "change",
  "charge",
  "checkout",
  "clear",
  "close",
  "comment",
  "commit",
  "complete",
  "confirm",
  "copy",
  "create",
  "delete",
  "deny",
  "deploy",
  "destroy",
  "disable",
  "done",
  "drop",
  "edit",
  "email",
  "enable",
  "erase",
  "eval",
  "exec",
  "execute",
  "finish",
  "flag",
  "grant",
  "insert",
  "invite",
  "invoice",
  "kill",
  "lock",
  "mail",
  "make",
  "mark",
  "merge",
  "message",
  "modify",
  "move",
  "mutate",
  "new",
  "order",
  "patch",
  "pause",
  "pay",
  "payment",
  "post",
  "publish",
  "purchase",
  "purge",
  "push",
  "put",
  "rebase",
  "refund",
  "reject",
  "release",
  "remove",
  "rename",
  "replace",
  "reply",
  "reschedule",
  "reset",
  "resolve",
  "restart",
  "resume",
  "revoke",
  "run",
  "schedule",
  "send",
  "set",
  "share",
  "shell",
  "sign",
  "sql",
  "start",
  "stop",
  "submit",
  "then",
  "toggle",
  "transfer",
  "trigger",
  "truncate",
  "unarchive",
  "unlock",
  "update",
  "upload",
  "upsert",
  "webhook",
  "wipe",
  "write",
]);

/** Splits camelCase, PascalCase, snake_case, kebab-case, and dotted tool names into words. */
export function splitMcpToolNameWords(name: string): readonly string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/gu, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/gu, "$1 $2")
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, " ")
    .trim()
    .split(/\s+/u)
    .filter(Boolean);
}

export interface McpAutoReadOnlyAuditEntryV1 {
  readonly definitionDigest: string;
  readonly ranAt: string;
  readonly serverId: string;
  readonly serverName: string;
  readonly toolName: string;
}
const MAX_SCHEMA_DEPTH = 8;
const MAX_REF_CHAIN_DEPTH = 16;
const MAX_MCP_TOOL_IMAGE_BYTES = 2_000_000;
const MAX_MCP_TOOL_IMAGES = 4;
const CONNECT_TIMEOUT_MS = 20_000;
const CALL_TIMEOUT_MS = 120_000;
const RETRY_AFTER_MS = 30_000;
const REQUEST_WAIT_MS = 5_000;
const MAX_DESCRIPTION = 900;
const MAX_ERROR_LENGTH = 600;
const FORBIDDEN_PROPERTY_KEYS = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);
const VALID_PROPERTY_KEY = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/u;
const VISION_IMAGE_MEDIA_TYPES = new Set<ImageContentBlock["mediaType"]>([
  "image/jpeg",
  "image/png",
  "image/webp",
]);

export type McpTransportKindV1 = "http" | "stdio";

export type McpHttpAuthModeV1 = "header" | "none" | "oauth";

export interface McpServerConfigV1 {
  readonly addedAt: string;
  readonly allowReadOnlyWithoutAsking?: boolean;
  /**
   * Exact snapshot (`serverToolName -> definitionDigest`) recorded when the
   * owner turned on `allowReadOnlyWithoutAsking`. Any newly added or modified
   * tool is absent or mismatched here and therefore asks for approval again.
   */
  readonly approvedReadOnlyTools?: Readonly<Record<string, string>>;
  readonly args?: readonly string[];
  readonly authMode?: McpHttpAuthModeV1;
  readonly command?: string;
  readonly cwd?: string;
  readonly enabled: boolean;
  readonly env?: Readonly<Record<string, string>>;
  readonly headers?: Readonly<Record<string, string>>;
  readonly id: string;
  readonly name: string;
  readonly oauthClientId?: string;
  readonly transport: McpTransportKindV1;
  readonly url?: string;
}

/** An app reached over the internet, for the owner's other computers. */
export interface McpServerForOthersV1 {
  /** The exact headers, when it opens with a fixed key. */
  readonly headers?: Readonly<Record<string, string>>;
  readonly id: string;
  readonly name: string;
  /** `renews`: signed in through the browser. `missing`: not signed in. */
  readonly signIn: "key" | "missing" | "none" | "renews";
  readonly url: string;
}

/** What the renderer may see: never a secret value. */
export interface McpServerViewV1 {
  readonly allowReadOnlyWithoutAsking?: boolean;
  readonly authMode?: McpHttpAuthModeV1;
  readonly enabled: boolean;
  readonly envNames: readonly string[];
  readonly error?: string;
  readonly headerNames: readonly string[];
  readonly id: string;
  readonly name: string;
  readonly oauthStatus?: McpOAuthStatusV1;
  readonly status: "error" | "needs_reauth" | "off" | "ready" | "waiting";
  readonly stderr?: string;
  readonly target: string;
  readonly tools: readonly string[];
  readonly totalToolCount?: number;
  readonly transport: McpTransportKindV1;
}

export interface McpServerInputV1 {
  readonly args?: readonly string[];
  readonly authMode?: McpHttpAuthModeV1;
  readonly command?: string;
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly headers?: Readonly<Record<string, string>>;
  readonly name: string;
  readonly oauthClientId?: string;
  readonly transport: McpTransportKindV1;
  readonly url?: string;
}

export interface McpConfigStoreV1 {
  load(): readonly McpServerConfigV1[];
  save(configs: readonly McpServerConfigV1[]): void;
}

export interface McpToolAnnotationsV1 {
  readonly destructiveHint?: boolean;
  readonly idempotentHint?: boolean;
  readonly openWorldHint?: boolean;
  readonly readOnlyHint?: boolean;
  readonly title?: string;
}

export interface McpToolInfoV1 {
  readonly annotations?: McpToolAnnotationsV1;
  readonly description?: string;
  readonly inputSchema?: unknown;
  readonly name: string;
}

/**
 * Safe, sanitized metadata for one tool exposed by a connected MCP server,
 * suitable for display in the Connections UI.
 */
export interface McpServerToolDetailV1 {
  readonly alwaysAsk: boolean;
  readonly description: string;
  readonly destructiveHint: boolean;
  readonly effectClass: "read" | "write";
  readonly enabled: boolean;
  readonly name: string;
  readonly openWorldHint: boolean;
  readonly readOnlyClaim: boolean;
  readonly serverToolName: string;
}

export interface McpServerCapabilitiesV1 {
  readonly prompts?: boolean;
  readonly resources?: boolean;
  readonly tools?: boolean;
}

export interface McpResourceV1 {
  readonly description?: string;
  readonly mimeType?: string;
  readonly name: string;
  readonly size?: number;
  readonly uri: string;
}

export interface McpHubResourceV1 extends McpResourceV1 {
  readonly server: string;
}

export interface McpResourceContentV1 {
  readonly blob?: string;
  readonly mimeType?: string;
  readonly text?: string;
  readonly uri: string;
}

export interface McpHubReadResourceResultV1 {
  readonly contents: readonly McpResourceContentV1[];
  readonly server: string;
}

export interface McpPromptArgumentV1 {
  readonly description?: string;
  readonly name: string;
  readonly required?: boolean;
}

export interface McpPromptV1 {
  readonly arguments?: readonly McpPromptArgumentV1[];
  readonly description?: string;
  readonly name: string;
}

export interface McpHubPromptV1 extends McpPromptV1 {
  readonly server: string;
}

export interface McpPromptMessageV1 {
  readonly content: Record<string, unknown>;
  readonly role: "assistant" | "user";
}

export interface McpPromptResultV1 {
  readonly description?: string;
  readonly messages: readonly McpPromptMessageV1[];
}

export interface McpExtractedImageV1 {
  readonly byteLength: number;
  readonly dataUrl?: string;
  readonly mediaType: string;
  readonly omittedReason?:
    "limit_exceeded" | "too_large" | "unsupported_media_type";
}

export interface McpExtractedToolResultV1 {
  readonly images: readonly McpExtractedImageV1[];
  readonly text: string;
}

export type McpToolResultWithImagesV1 = TrustedChatToolResultV1;

/** The small part of an MCP client the hub uses; the SDK's Client fits it. */
export interface McpClientV1 {
  callTool(
    params: { readonly arguments: JsonObject; readonly name: string },
    options: { readonly signal?: AbortSignal; readonly timeout: number },
  ): Promise<McpCallResultV1>;
  close(): Promise<void>;
  getPrompt?(
    params: {
      readonly arguments?: Readonly<Record<string, string>>;
      readonly name: string;
    },
    options?: { readonly signal?: AbortSignal; readonly timeout?: number },
  ): Promise<McpPromptResultV1>;
  getServerCapabilities?(): McpServerCapabilitiesV1;
  getStderr?(): string;
  listPrompts?(): Promise<{ readonly prompts: readonly McpPromptV1[] }>;
  listResources?(): Promise<{ readonly resources: readonly McpResourceV1[] }>;
  listTools(): Promise<{
    readonly tools: readonly McpToolInfoV1[];
  }>;
  onToolsListChanged?(listener: () => void): void;
  readResource?(
    params: { readonly uri: string },
    options?: { readonly signal?: AbortSignal; readonly timeout?: number },
  ): Promise<{ readonly contents: readonly McpResourceContentV1[] }>;
}

export interface McpCallResultV1 {
  readonly content?: readonly Record<string, unknown>[];
  readonly isError?: boolean;
  readonly structuredContent?: unknown;
}

export interface McpConnectAuthOptionsV1 {
  readonly dnsLookup?: McpOAuthDnsLookupV1;
  readonly forceRefreshOAuthAccessToken?: (serverId: string) => Promise<string>;
  readonly getOAuthAccessToken?: (serverId: string) => Promise<string>;
  readonly onUnauthorized?: (serverId: string) => void;
}

export interface McpOAuthControllerV1 {
  clearOAuthTokens(serverId: string): Promise<void>;
  connect(input: {
    readonly clientId?: string;
    readonly serverId: string;
    readonly serverUrl: string;
  }): Promise<McpOAuthStatusV1>;
  storedSignIn?(
    serverId: string,
  ): Promise<
    { readonly accessToken: string; readonly renews: boolean } | undefined
  >;
  exportStoredOAuthBundle?(serverId: string): Promise<
    | {
        readonly accessToken: string;
        readonly clientId?: string;
        readonly expiresAt?: string;
        readonly refreshToken?: string;
        readonly scope?: string;
        readonly tokenEndpoint?: string;
      }
    | undefined
  >;
  getOAuthStatus(serverId: string): McpOAuthStatusV1;
  getValidAccessToken(
    serverId: string,
    options?: { readonly forceRefresh?: boolean },
  ): Promise<string>;
  importHandedBackOAuthBundle?(
    serverId: string,
    bundle: CloudConnectorOAuthBundleV1,
  ): Promise<boolean>;
  markNeedsReauth?(serverId: string): void;
}

export type McpConnectorV1 = (
  config: McpServerConfigV1,
  authOptions?: McpConnectAuthOptionsV1,
) => Promise<McpClientV1>;

interface RegisteredMcpTool {
  readonly annotations?: McpToolAnnotationsV1;
  readonly definition: ModelToolDefinition;
  readonly definitionDigest: string;
  readonly effectClass: "read" | "write";
  readonly rawDescription: string;
  readonly serverToolName: string;
}

interface Connection {
  attemptedAt: number;
  capabilities: McpServerCapabilitiesV1;
  client?: McpClientV1;
  error?: string;
  needsReauth?: boolean;
  pending?: Promise<void>;
  refreshQueued?: boolean;
  refreshing?: Promise<void>;
  stderr?: string;
  tools: readonly RegisteredMcpTool[];
}

export class McpHub {
  readonly #connections = new Map<string, Connection>();
  readonly #autoReadOnlyAuditLog: McpAutoReadOnlyAuditEntryV1[] = [];

  public constructor(
    private readonly store: McpConfigStoreV1,
    private readonly connect: McpConnectorV1,
    private readonly validateDefinition: (
      definition: ModelToolDefinition,
    ) => void,
    private readonly oauth?: McpOAuthControllerV1,
  ) {}

  listAutoReadOnlyRuns(): readonly McpAutoReadOnlyAuditEntryV1[] {
    return [...this.#autoReadOnlyAuditLog];
  }

  #recordAutoReadOnlyRun(entry: McpAutoReadOnlyAuditEntryV1): void {
    this.#autoReadOnlyAuditLog.push(entry);
    if (this.#autoReadOnlyAuditLog.length > MAX_AUTO_READ_ONLY_AUDIT_ENTRIES) {
      this.#autoReadOnlyAuditLog.splice(
        0,
        this.#autoReadOnlyAuditLog.length - MAX_AUTO_READ_ONLY_AUDIT_ENTRIES,
      );
    }
  }

  list(): readonly McpServerViewV1[] {
    return this.store.load().map((config) => this.#view(config));
  }

  /**
   * Returns sanitized metadata for every tool currently exposed by one MCP
   * server so the Connections UI can display what the server actually offers
   * alongside its read-only/destructive/open-world hints and approval state.
   */
  listServerToolDetails(
    serverId: string,
    options?: {
      readonly isAlwaysAllowed?: (toolName: string) => boolean;
    },
  ): readonly McpServerToolDetailV1[] {
    const config = this.store
      .load()
      .find((candidate) => candidate.id === serverId);
    const connection = config ? this.#connections.get(config.id) : undefined;
    if (!config || !connection) return [];
    const serverEnabled = config.enabled && Boolean(connection.client);
    return connection.tools.map((tool) => {
      const readOnlyClaim = isReadOnlyMcpTool(tool.annotations);
      const destructiveHint = tool.annotations?.destructiveHint === true;
      const serverToolName =
        sanitizeControlText(tool.serverToolName, 128) || tool.definition.name;
      const standingReadAllowed = canAutoRunReadOnlyMcpTool(config, {
        definitionDigest: tool.definitionDigest,
        destructiveHint,
        readOnlyClaim,
        serverToolName,
      });
      const alwaysAllowed =
        standingReadAllowed ||
        options?.isAlwaysAllowed?.(tool.definition.name) === true;
      return {
        alwaysAsk: !alwaysAllowed,
        description: tool.rawDescription,
        destructiveHint,
        effectClass: tool.effectClass,
        enabled: serverEnabled,
        name: tool.definition.name,
        openWorldHint: tool.annotations?.openWorldHint === true,
        readOnlyClaim,
        serverToolName,
      };
    });
  }

  /** Recent secret-redacted stderr captured for one stdio server, if any. */
  getStderr(id: string): string {
    const config = this.store.load().find((candidate) => candidate.id === id);
    const connection = this.#connections.get(id);
    if (!config || !connection) return "";
    const live = connection.client?.getStderr?.();
    const raw = live || connection.stderr || "";
    return raw ? redactSecrets(raw, config) : "";
  }

  add(input: McpServerInputV1): McpServerViewV1 {
    const configs = this.store.load();
    if (configs.length >= MAX_SERVERS)
      throw new TypeError(`At most ${MAX_SERVERS} MCP servers can be added.`);
    const config = assertServerInput(input);
    if (configs.some((existing) => slug(existing.name) === slug(config.name)))
      throw new TypeError("An MCP server with that name already exists.");
    const added: McpServerConfigV1 = {
      ...config,
      addedAt: new Date().toISOString(),
      enabled: true,
      id: `mcp_${randomUUID()}`,
    };
    this.store.save([...configs, added]);
    return this.#view(added);
  }

  /**
   * The apps here that another computer could use. Main process only. Programs
   * that run on this computer are left out, and so is what the owner lets each
   * app do without asking.
   */
  async serversForOtherComputers(): Promise<readonly McpServerForOthersV1[]> {
    const found: McpServerForOthersV1[] = [];
    for (const config of this.store.load()) {
      const { headers, id, name, url } = config;
      if (!config.enabled || config.transport !== "http" || !url) continue;
      const base = { id, name, url };
      if (config.authMode === "oauth") {
        const signIn = await this.oauth?.storedSignIn?.(id);
        found.push(
          !signIn
            ? { ...base, signIn: "missing" }
            : signIn.renews
              ? { ...base, signIn: "renews" }
              : {
                  ...base,
                  headers: { Authorization: `Bearer ${signIn.accessToken}` },
                  signIn: "key",
                },
        );
      } else if (headers && Object.keys(headers).length > 0) {
        found.push({ ...base, headers, signIn: "key" });
      } else {
        found.push({ ...base, signIn: "none" });
      }
    }
    return found;
  }

  /** The app here at this address, if any, whether or not it is paused. */
  findByUrl(url: string, exceptId?: string): string | undefined {
    const wanted = new URL(url).href;
    return this.store.load().find((config) => {
      if (config.id === exceptId || !config.url) return false;
      try {
        return new URL(config.url).href === wanted;
      } catch {
        return false;
      }
    })?.id;
  }

  /** Whether the owner has signed in to this app on this computer. */
  async isSignedInHere(id: string): Promise<boolean> {
    return Boolean(await this.oauth?.storedSignIn?.(id));
  }

  /** Adds an app from another computer, taking the place of its last version. */
  async addFromOtherComputer(
    app: {
      readonly borrowsSignIn: boolean;
      readonly headers?: Readonly<Record<string, string>>;
      readonly name: string;
      readonly url: string;
    },
    replacesId?: string,
  ): Promise<string> {
    const before = this.store.load().find(({ id }) => id === replacesId);
    if (before) await this.remove(before.id);
    const names = new Set(this.store.load().map(({ name }) => slug(name)));
    let name = app.name;
    for (let count = 2; names.has(slug(name)); count += 1) {
      name = `${app.name.slice(0, 36)} ${String(count)}`;
    }
    const added = this.add({
      ...(app.borrowsSignIn ? { authMode: "oauth" as const } : {}),
      ...(app.headers ? { headers: app.headers } : {}),
      name,
      transport: "http",
      url: app.url,
    });
    // Paused on this computer stays paused.
    if (before?.enabled === false) await this.setEnabled(added.id, false);
    return added.id;
  }

  async remove(id: string): Promise<void> {
    await this.#disconnect(id);
    await this.oauth?.clearOAuthTokens(id);
    this.store.save(this.store.load().filter((config) => config.id !== id));
  }

  /**
   * Registers a new HTTPS OAuth MCP server or updates an existing matching one
   * (by HTTPS URL), then completes interactive OAuth 2.1 PKCE
   * sign-in and connects it. Rolls back a brand-new server if sign-in fails.
   */
  async connectOrAddOAuthServer(input: {
    readonly clientId?: string;
    readonly name: string;
    readonly url: string;
  }): Promise<McpServerViewV1> {
    const validated = assertServerInput({
      authMode: "oauth",
      name: input.name,
      ...(input.clientId?.trim()
        ? { oauthClientId: input.clientId.trim() }
        : {}),
      transport: "http",
      url: input.url,
    });
    const configs = this.store.load();
    const targetSlug = slug(validated.name);
    const existing = configs.find(
      (candidate) =>
        candidate.transport === "http" && candidate.url === validated.url,
    );
    if (existing)
      return this.connectServerOAuth(existing.id, validated.oauthClientId);
    if (configs.some((candidate) => slug(candidate.name) === targetSlug)) {
      throw new TypeError(
        "That name is used by a different server. Choose another name to keep the existing connection.",
      );
    }
    const added = this.add(validated);
    try {
      return await this.connectServerOAuth(added.id);
    } catch (error) {
      await this.remove(added.id).catch(() => undefined);
      throw error;
    }
  }

  /**
   * Starts interactive OAuth 2.1 PKCE browser sign-in for one remote HTTPS MCP
   * server, persists its tokens in OS-encrypted custody, and connects it now.
   */
  async connectServerOAuth(
    serverId: string,
    clientId?: string,
  ): Promise<McpServerViewV1> {
    const configs = this.store.load();
    const config = configs.find((candidate) => candidate.id === serverId);
    if (!config) throw new TypeError("That MCP server is not configured.");
    if (config.transport !== "http" || !config.url) {
      throw new TypeError(
        "OAuth sign-in is only supported for remote HTTPS MCP servers.",
      );
    }
    if (!this.oauth) {
      throw new Error("MCP OAuth sign-in is not available.");
    }
    // Keep the previous authentication method intact until browser consent succeeds.
    const oauthClientId = clientId ?? config.oauthClientId;
    await this.oauth.connect({
      ...(oauthClientId ? { clientId: oauthClientId } : {}),
      serverId: config.id,
      serverUrl: config.url,
    });
    const current = this.store.load();
    const saved = current.find((candidate) => candidate.id === serverId);
    if (
      !saved ||
      saved.url !== config.url ||
      saved.enabled !== config.enabled
    ) {
      await this.oauth.clearOAuthTokens(serverId);
      throw new Error(
        "The connection changed during sign-in. Review it and try again.",
      );
    }
    const updated: McpServerConfigV1 = {
      id: config.id,
      name: config.name,
      addedAt: config.addedAt,
      transport: "http",
      url: config.url,
      authMode: "oauth",
      enabled: true,
      ...(oauthClientId ? { oauthClientId } : {}),
    };
    this.store.save(
      current.map((candidate) =>
        candidate.id === serverId ? updated : candidate,
      ),
    );
    await this.#disconnect(serverId);
    await this.#ensure(updated);
    return this.#view(updated);
  }

  /** Disconnects an MCP server and wipes its stored OAuth tokens cleanly. */
  async disconnectServerOAuth(serverId: string): Promise<McpServerViewV1> {
    const config = this.store
      .load()
      .find((candidate) => candidate.id === serverId);
    if (!config) throw new TypeError("That MCP server is not configured.");
    await this.#disconnect(serverId);
    await this.oauth?.clearOAuthTokens(serverId);
    return this.#view(config);
  }

  async setEnabled(id: string, enabled: boolean): Promise<McpServerViewV1> {
    const configs = this.store.load();
    const config = configs.find((candidate) => candidate.id === id);
    if (!config) throw new TypeError("That MCP server is not configured.");
    const updated = { ...config, enabled };
    this.store.save(
      configs.map((candidate) => (candidate.id === id ? updated : candidate)),
    );
    if (!enabled) await this.#disconnect(id);
    return this.#view(updated);
  }

  /**
   * Owner-only standing toggle permitting tools marked read-only (and never
   * destructive, payment, deletion, or mutation-named) on one MCP server to
   * run without per-call approval prompts.
   */
  setAllowReadOnlyWithoutAsking(id: string, allow: boolean): McpServerViewV1 {
    const configs = this.store.load();
    const config = configs.find((candidate) => candidate.id === id);
    if (!config) throw new TypeError("That MCP server is not configured.");
    let updated: McpServerConfigV1;
    if (allow) {
      const connection = this.#connections.get(id);
      const snapshot: Record<string, string> = {};
      for (const tool of connection?.tools ?? []) {
        const safeName =
          sanitizeControlText(tool.serverToolName, 128) || tool.definition.name;
        if (
          isSafeReadOnlyMcpToolCandidate({
            destructiveHint: tool.annotations?.destructiveHint === true,
            readOnlyClaim: isReadOnlyMcpTool(tool.annotations),
            serverToolName: safeName,
          })
        ) {
          snapshot[safeName] = tool.definitionDigest;
        }
      }
      updated = {
        ...config,
        allowReadOnlyWithoutAsking: true,
        approvedReadOnlyTools: snapshot,
      };
    } else {
      const copy = { ...config };
      delete (copy as { allowReadOnlyWithoutAsking?: boolean })
        .allowReadOnlyWithoutAsking;
      delete (copy as { approvedReadOnlyTools?: Record<string, string> })
        .approvedReadOnlyTools;
      updated = copy;
    }
    this.store.save(
      configs.map((candidate) => (candidate.id === id ? updated : candidate)),
    );
    return this.#view(updated);
  }

  /** Connects (or reconnects) one server now and reports what it offers. */
  async test(id: string): Promise<McpServerViewV1> {
    const config = this.store.load().find((candidate) => candidate.id === id);
    if (!config) throw new TypeError("That MCP server is not configured.");
    await this.#disconnect(id);
    await this.#ensure(config);
    return this.#view(config);
  }

  /** Lists resources exposed by one or all enabled MCP servers that advertise resources. */
  async listResources(
    serverName?: string,
  ): Promise<readonly McpHubResourceV1[]> {
    const configs = this.#matchingEnabledConfigs(serverName);
    if (!configs.length) return [];
    await this.#ensureAllBounded(configs);
    const resources: McpHubResourceV1[] = [];
    for (const config of configs) {
      const connection = this.#connections.get(config.id);
      const client = connection?.client;
      if (
        !client ||
        !connection.capabilities.resources ||
        !client.listResources
      ) {
        continue;
      }
      try {
        const listed = await withTimeout(
          client.listResources(),
          CONNECT_TIMEOUT_MS,
          "The server did not list its resources in time.",
        );
        for (const resource of listed.resources) {
          resources.push({ ...resource, server: config.name });
        }
      } catch {
        // A server that refuses resources/list does not block other servers.
      }
    }
    return resources;
  }

  /** Reads one resource URI from a named MCP server. */
  async readResource(
    serverName: string,
    uri: string,
    signal?: AbortSignal,
  ): Promise<McpHubReadResourceResultV1> {
    const trimmedUri = uri.trim();
    if (!trimmedUri) throw new TypeError("Give the resource URI to read.");
    const config = this.#findEnabledConfig(serverName);
    if (!config) {
      throw new TypeError(`MCP server "${serverName}" is not configured.`);
    }
    await this.#ensure(config);
    const connection = this.#connections.get(config.id);
    const client = connection?.client;
    if (!client) {
      throw new Error(
        connection?.error ?? `MCP server "${config.name}" is not connected.`,
      );
    }
    if (!connection.capabilities.resources || !client.readResource) {
      throw new TypeError(
        `MCP server "${config.name}" does not expose readable resources.`,
      );
    }
    const result = await client.readResource(
      { uri: trimmedUri },
      { timeout: CALL_TIMEOUT_MS, ...(signal ? { signal } : {}) },
    );
    return {
      contents: result.contents,
      server: config.name,
    };
  }

  /** Lists prompts exposed by one or all enabled MCP servers that advertise prompts. */
  async listPrompts(serverName?: string): Promise<readonly McpHubPromptV1[]> {
    const configs = this.#matchingEnabledConfigs(serverName);
    if (!configs.length) return [];
    await this.#ensureAllBounded(configs);
    const prompts: McpHubPromptV1[] = [];
    for (const config of configs) {
      const connection = this.#connections.get(config.id);
      const client = connection?.client;
      if (!client || !connection.capabilities.prompts || !client.listPrompts) {
        continue;
      }
      try {
        const listed = await withTimeout(
          client.listPrompts(),
          CONNECT_TIMEOUT_MS,
          "The server did not list its prompts in time.",
        );
        for (const prompt of listed.prompts) {
          prompts.push({ ...prompt, server: config.name });
        }
      } catch {
        // A server that refuses prompts/list does not block other servers.
      }
    }
    return prompts;
  }

  /** Retrieves one prompt from a named MCP server. */
  async getPrompt(
    serverName: string,
    name: string,
    args?: Readonly<Record<string, string>>,
    signal?: AbortSignal,
  ): Promise<McpPromptResultV1> {
    const trimmedName = name.trim();
    if (!trimmedName) throw new TypeError("Give the prompt name to retrieve.");
    const config = this.#findEnabledConfig(serverName);
    if (!config) {
      throw new TypeError(`MCP server "${serverName}" is not configured.`);
    }
    await this.#ensure(config);
    const connection = this.#connections.get(config.id);
    const client = connection?.client;
    if (!client) {
      throw new Error(
        connection?.error ?? `MCP server "${config.name}" is not connected.`,
      );
    }
    if (!connection.capabilities.prompts || !client.getPrompt) {
      throw new TypeError(
        `MCP server "${config.name}" does not expose prompts.`,
      );
    }
    return client.getPrompt(
      { name: trimmedName, ...(args ? { arguments: args } : {}) },
      { timeout: CALL_TIMEOUT_MS, ...(signal ? { signal } : {}) },
    );
  }

  /** Tools from every enabled server that is reachable now. */
  async tools(
    gate: ToolWriteGateV1,
    maxResultBytes: number,
  ): Promise<readonly TrustedChatToolV1[]> {
    const configs = this.store.load().filter((config) => config.enabled);
    await this.#ensureAllBounded(configs);
    const refreshing = configs
      .map((config) => this.#connections.get(config.id)?.refreshing)
      .filter((promise): promise is Promise<void> => promise !== undefined);
    if (refreshing.length) {
      await raceTimeout(Promise.all(refreshing), REQUEST_WAIT_MS);
    }
    const result: TrustedChatToolV1[] = [];
    const globalUsedNames = new Set<string>([
      "mcp.list_resources",
      "mcp.read_resource",
    ]);
    let hasResources = false;
    for (const config of configs) {
      const connection = this.#connections.get(config.id);
      const client = connection?.client;
      if (!client) continue;
      if (
        connection.capabilities.resources &&
        client.listResources &&
        client.readResource
      ) {
        hasResources = true;
      }
      for (const tool of connection.tools) {
        const disambiguated = ensureUniqueGlobalMcpTool(
          config,
          tool,
          globalUsedNames,
          this.validateDefinition,
        );
        if (!disambiguated) continue;
        globalUsedNames.add(disambiguated.definition.name);
        result.push(
          mcpTool(
            config,
            client,
            disambiguated,
            gate,
            maxResultBytes,
            (entry) => this.#recordAutoReadOnlyRun(entry),
          ),
        );
      }
    }
    if (hasResources) {
      for (const resourceTool of mcpResourceTools(this, gate, maxResultBytes)) {
        try {
          this.validateDefinition(resourceTool.definition);
          result.push(resourceTool);
        } catch {
          // Skip if contract validation rejects the definition.
        }
      }
    }
    return result;
  }

  /** Safe sanitized metadata for approval prompts on resource reads. */
  describeServerForApproval(serverName: string):
    | {
        readonly id: string;
        readonly name: string;
        readonly target: string;
      }
    | undefined {
    const config = this.#findEnabledConfig(serverName);
    if (!config) return undefined;
    return {
      id: config.id,
      name: sanitizeControlText(config.name, 80) || "MCP server",
      target: sanitizeControlText(describeTarget(config), 200),
    };
  }

  /** Formats an error for one named MCP server with all configured secrets redacted. */
  formatSafeError(serverName: string, error: unknown): string {
    const config = this.#findEnabledConfig(serverName);
    if (config) return safeError(error, config);
    const allMatch = this.store
      .load()
      .find(
        (candidate) =>
          candidate.name.toLowerCase() === serverName.trim().toLowerCase() ||
          candidate.id === serverName.trim(),
      );
    if (allMatch) return safeError(error, allMatch);
    const raw =
      error instanceof Error && error.message
        ? error.message
        : "The MCP resource could not be read.";
    return redactGenericSecrets(raw).slice(0, MAX_ERROR_LENGTH);
  }

  async close(): Promise<void> {
    await Promise.all(
      [...this.#connections.keys()].map((id) => this.#disconnect(id)),
    );
  }

  /**
   * Main-process-only helper for explicit Phase B cloud connector promotion.
   * Extracts the public HTTPS endpoint and OAuth bundle (or Bearer header
   * secret) for an enabled remote HTTPS MCP server. Never allows stdio or
   * non-public endpoints and never exposes secrets to the renderer.
   */
  async exportCloudConnectorCredential(serverIdOrSlug: string): Promise<
    | {
        readonly displayName: string;
        readonly endpointUrl: string;
        readonly oauthBundle?: {
          readonly accessToken: string;
          readonly clientId?: string;
          readonly expiresAt?: string;
          readonly refreshToken?: string;
          readonly scope?: string;
          readonly tokenEndpoint?: string;
        };
        readonly secret?: string;
        readonly serverId: string;
      }
    | undefined
  > {
    const config = this.#findEnabledConfig(serverIdOrSlug);
    if (!config || config.transport !== "http" || !config.url) {
      return undefined;
    }
    const validatedUrl = assertPublicHttpsUrlSync(
      config.url,
      "Remote MCP endpoint URL",
    );
    if (validatedUrl.port && validatedUrl.port !== "443") {
      throw new TypeError(
        "Remote MCP cloud connectors must use standard HTTPS port 443.",
      );
    }

    if (config.authMode === "oauth" && this.oauth?.exportStoredOAuthBundle) {
      const oauthBundle = await this.oauth.exportStoredOAuthBundle(config.id);
      if (oauthBundle) {
        return {
          displayName: config.name,
          endpointUrl: validatedUrl.href,
          oauthBundle,
          serverId: config.id,
        };
      }
    }

    const headers = config.headers ?? {};
    let secret: string | undefined;
    for (const [headerName, headerValue] of Object.entries(headers)) {
      const lower = headerName.trim().toLowerCase();
      const trimmed = headerValue.trim();
      if (!trimmed) continue;
      if (lower === "authorization") {
        secret = trimmed.replace(/^bearer\s+/iu, "").trim();
        break;
      }
      if (
        lower === "x-api-key" ||
        lower === "api-key" ||
        lower.endsWith("-token") ||
        lower.endsWith("-key")
      ) {
        secret = trimmed;
      }
    }
    if (!secret) return undefined;
    return {
      displayName: config.name,
      endpointUrl: validatedUrl.href,
      secret,
      serverId: config.id,
    };
  }

  /**
   * Main-process-only helper for Finding 4 `/demote` handback.
   * Restores rotated OAuth tokens handed back by Teyrin Cloud into the MCP
   * server's OS-encrypted `safeStorage` token file.
   */
  async importHandedBackOAuthBundle(
    serverIdOrSlug: string,
    bundle: CloudConnectorOAuthBundleV1,
  ): Promise<boolean> {
    if (!this.oauth?.importHandedBackOAuthBundle) return false;
    const trimmed = serverIdOrSlug.trim();
    if (!trimmed) return false;
    const unprefixed = trimmed.startsWith("mcp_") ? trimmed.slice(4) : trimmed;
    const lowered = trimmed.toLowerCase();
    const targetSlug = slug(trimmed);
    const config = this.store
      .load()
      .find(
        (candidate) =>
          candidate.id === trimmed ||
          candidate.id === unprefixed ||
          candidate.name === trimmed ||
          candidate.name.toLowerCase() === lowered ||
          (targetSlug.length > 0 && slug(candidate.name) === targetSlug),
      );
    const targetId = config?.id ?? trimmed;
    return this.oauth.importHandedBackOAuthBundle(targetId, bundle);
  }

  #findEnabledConfig(serverName: string): McpServerConfigV1 | undefined {
    const trimmed = serverName.trim();
    if (!trimmed) return undefined;
    const lowered = trimmed.toLowerCase();
    const targetSlug = slug(trimmed);
    const enabled = this.store.load().filter((config) => config.enabled);
    return enabled.find(
      (config) =>
        config.name === trimmed ||
        config.id === trimmed ||
        config.name.toLowerCase() === lowered ||
        (targetSlug.length > 0 && slug(config.name) === targetSlug),
    );
  }

  #matchingEnabledConfigs(serverName?: string): readonly McpServerConfigV1[] {
    if (serverName !== undefined && serverName.trim().length > 0) {
      const match = this.#findEnabledConfig(serverName);
      return match ? [match] : [];
    }
    return this.store.load().filter((config) => config.enabled);
  }

  async #ensureAllBounded(
    configs: readonly McpServerConfigV1[],
  ): Promise<void> {
    if (!configs.length) return;
    // A request waits briefly for servers to start; a slow one joins the
    // next request instead of holding this one up.
    await raceTimeout(
      Promise.all(configs.map((config) => this.#ensure(config))),
      REQUEST_WAIT_MS,
    );
  }

  async #ensure(config: McpServerConfigV1): Promise<void> {
    const existing = this.#connections.get(config.id);
    if (existing?.client) return;
    if (existing?.pending) return existing.pending;
    if (existing && Date.now() - existing.attemptedAt < RETRY_AFTER_MS) return;
    const connection: Connection = {
      attemptedAt: Date.now(),
      capabilities: {},
      tools: [],
    };
    this.#connections.set(config.id, connection);
    connection.pending = (async () => {
      let client: McpClientV1 | undefined;
      try {
        const authOptions: McpConnectAuthOptionsV1 | undefined =
          config.authMode === "oauth" && this.oauth
            ? {
                forceRefreshOAuthAccessToken: (id) =>
                  this.oauth!.getValidAccessToken(id, { forceRefresh: true }),
                getOAuthAccessToken: (id) =>
                  this.oauth!.getValidAccessToken(id),
                onUnauthorized: (id) => {
                  this.oauth?.markNeedsReauth?.(id);
                  connection.needsReauth = true;
                },
              }
            : undefined;
        const connecting = this.connect(config, authOptions);
        client = await withTimeout(
          connecting,
          CONNECT_TIMEOUT_MS,
          "The server did not start in time.",
        ).catch((error: unknown) => {
          // A server that starts after the deadline is stopped, not leaked.
          void connecting.then((late) => late.close()).catch(() => undefined);
          throw error;
        });
        const capabilities = resolveCapabilities(client);
        connection.capabilities = capabilities;
        if (capabilities.tools !== false) {
          const listed = await withTimeout(
            client.listTools(),
            CONNECT_TIMEOUT_MS,
            "The server did not list its tools in time.",
          );
          connection.tools = toolDefinitions(
            config,
            listed.tools,
            this.validateDefinition,
            this.store.load(),
          );
        } else {
          connection.tools = [];
        }
        connection.client = client;
        const liveStderr = client.getStderr?.();
        if (liveStderr) {
          connection.stderr = redactSecrets(liveStderr, config);
        }
        client.onToolsListChanged?.(() => {
          void this.#refreshTools(config, connection);
        });
        delete connection.error;
        delete connection.needsReauth;
      } catch (error) {
        const liveStderr = client?.getStderr?.();
        const errorStderr = extractErrorStderr(error);
        const capturedStderr = errorStderr || liveStderr;
        if (capturedStderr) {
          connection.stderr = redactSecrets(capturedStderr, config);
        }
        await client?.close().catch(() => undefined);
        if (isMcpOAuthReauthError(error)) {
          connection.needsReauth = true;
          this.oauth?.markNeedsReauth?.(config.id);
        }
        connection.error = safeError(error, config);
      } finally {
        delete connection.pending;
      }
    })();
    return connection.pending;
  }

  async #refreshTools(
    config: McpServerConfigV1,
    connection: Connection,
  ): Promise<void> {
    if (this.#connections.get(config.id) !== connection || !connection.client) {
      return;
    }
    if (connection.refreshing) {
      connection.refreshQueued = true;
      return connection.refreshing;
    }
    const client = connection.client;
    connection.refreshing = (async () => {
      try {
        do {
          connection.refreshQueued = false;
          if (
            this.#connections.get(config.id) !== connection ||
            connection.client !== client
          ) {
            return;
          }
          const listed = await withTimeout(
            client.listTools(),
            CONNECT_TIMEOUT_MS,
            "The server did not refresh its tools in time.",
          );
          if (
            this.#connections.get(config.id) !== connection ||
            connection.client !== client
          ) {
            return;
          }
          connection.tools = toolDefinitions(
            config,
            listed.tools,
            this.validateDefinition,
            this.store.load(),
          );
        } while (connection.refreshQueued);
      } catch {
        // Keep the last valid tool list if a background refresh fails.
      } finally {
        delete connection.refreshing;
      }
    })();
    return connection.refreshing;
  }

  async #disconnect(id: string): Promise<void> {
    const connection = this.#connections.get(id);
    this.#connections.delete(id);
    await connection?.pending?.catch(() => undefined);
    await connection?.refreshing?.catch(() => undefined);
    await connection?.client?.close().catch(() => undefined);
  }

  #view(config: McpServerConfigV1): McpServerViewV1 {
    const connection = this.#connections.get(config.id);
    const oauthStatus =
      config.authMode === "oauth" && this.oauth
        ? this.oauth.getOAuthStatus(config.id)
        : undefined;
    const needsReauth =
      Boolean(connection?.needsReauth) || oauthStatus === "needs_reauth";
    const status: McpServerViewV1["status"] = !config.enabled
      ? "off"
      : connection?.client
        ? "ready"
        : needsReauth
          ? "needs_reauth"
          : connection?.error
            ? "error"
            : "waiting";
    const stderr = config.enabled ? this.getStderr(config.id) : "";
    const toolNames = (connection?.tools ?? []).map(
      (tool) => tool.definition.name,
    );
    return {
      ...(config.allowReadOnlyWithoutAsking === true
        ? { allowReadOnlyWithoutAsking: true }
        : {}),
      ...(config.authMode ? { authMode: config.authMode } : {}),
      enabled: config.enabled,
      envNames: Object.keys(config.env ?? {}).sort(),
      ...(connection?.error && config.enabled
        ? { error: connection.error }
        : {}),
      headerNames: Object.keys(config.headers ?? {}).sort(),
      id: config.id,
      name: config.name,
      ...(oauthStatus ? { oauthStatus } : {}),
      status,
      ...(stderr ? { stderr } : {}),
      target: describeTarget(config),
      tools: toolNames,
      totalToolCount: toolNames.length,
      transport: config.transport,
    };
  }
}

/** Whether an MCP tool's annotations mark it as read-only and non-destructive. */
export function isReadOnlyMcpTool(
  annotations: McpToolAnnotationsV1 | undefined,
): boolean {
  return (
    annotations?.readOnlyHint === true && annotations.destructiveHint !== true
  );
}

const SENSITIVE_ARG_FLAG_RE =
  /^(?:--?(?:dsn|password|passwd|pwd|pass|pat|token|secret|key|api[-_]?key|api[-_]?token|access[-_]?token|auth[-_]?token|auth|bearer|credential|credentials|client[-_]?secret|private[-_]?key|signing[-_]?key|connection[-_]?string|database[-_]?url|uri|url)|-[kpt])(?:=(.*))?$/iu;

const BARE_SECRET_TOKEN_RE =
  /(?:\bsk_(?:live|test)_[A-Za-z0-9]{10,}\b|\brk_(?:live|test)_[A-Za-z0-9]{10,}\b|\bwhsec_[A-Za-z0-9]{10,}\b|\bgh[pousr]_[A-Za-z0-9]{16,}\b|\bgithub_pat_[A-Za-z0-9_]{16,}\b|\bglpat-[A-Za-z0-9_-]{14,}\b|\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b|\bsk-ant-[A-Za-z0-9_-]{12,}\b|\bsk-(?:proj|svcacct)-[A-Za-z0-9_-]{12,}\b|\bsk-[A-Za-z0-9]{18,}\b|\b(?:AKIA|ASIA)[0-9A-Z]{16}\b|\bAIza[0-9A-Za-z_-]{28,}\b|\bGOCSPX-[A-Za-z0-9_-]{10,}\b|\bxox[baprs]-[0-9A-Za-z-]{10,}\b)/gu;

function scrubUriCredentials(text: string): string {
  return text
    .replace(/([a-z][a-z0-9+.-]*:\/\/)([^/\s@:]+):([^/\s@]+)@/giu, "$1***:***@")
    .replace(
      /([?&](?:token|key|api[-_]?key|pat|secret|password|auth|access[-_]?token)=)([^&\s]+)/giu,
      "$1[redacted]",
    )
    .replace(BARE_SECRET_TOKEN_RE, "[redacted]");
}

function scrubCliArgs(args: readonly string[]): readonly string[] {
  const out: string[] = [];
  let redactNext = false;
  for (const part of args) {
    if (redactNext) {
      out.push("[redacted]");
      redactNext = false;
      continue;
    }
    const match = SENSITIVE_ARG_FLAG_RE.exec(part);
    if (match) {
      if (match[1] !== undefined) {
        const eqIdx = part.indexOf("=");
        out.push(`${part.slice(0, eqIdx + 1)}[redacted]`);
      } else {
        out.push(part);
        redactNext = true;
      }
      continue;
    }
    if (BARE_SECRET_TOKEN_RE.test(part)) {
      BARE_SECRET_TOKEN_RE.lastIndex = 0;
      out.push(scrubUriCredentials(part));
      continue;
    }
    out.push(scrubUriCredentials(part));
  }
  return out;
}

/**
 * Safe target label for companion phones and summaries: never includes CLI
 * arguments, query parameters, credentials, or local directory paths.
 */
export function describeSafeTarget(
  config: Pick<McpServerInputV1, "command" | "transport" | "url">,
): string {
  if (config.transport === "http") {
    try {
      const parsed = new URL(config.url ?? "");
      return `${parsed.origin}${parsed.pathname}`;
    } catch {
      return "Remote MCP server";
    }
  }
  const rawCommand = (config.command ?? "").trim();
  if (!rawCommand) return "Local MCP server";
  const base = rawCommand.split(/[\\/]/u).pop() || rawCommand;
  return base;
}

/** The exact thing a server runs or reaches, for the confirmation dialog (credentials scrubbed). */
export function describeTarget(
  config: Pick<
    McpServerInputV1,
    "args" | "command" | "cwd" | "transport" | "url"
  >,
): string {
  if (config.transport === "http") {
    return scrubUriCredentials(config.url ?? "");
  }
  const quoted = [config.command ?? "", ...scrubCliArgs(config.args ?? [])].map(
    (part) => (/\s/u.test(part) ? `"${part}"` : part),
  );
  return `${quoted.join(" ")}${config.cwd ? `  (in ${config.cwd})` : ""}`;
}

/**
 * Names of a local server's environment variables whose values the owner
 * types in Teyrin's secure key window, one window per name.
 */
export function assertMcpSecretEnvNames(value: unknown): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 16) {
    throw new TypeError("List up to 16 environment variable names.");
  }
  const names: string[] = [];
  for (const entry of value) {
    if (
      typeof entry !== "string" ||
      !/^[A-Za-z_][A-Za-z0-9_]{0,127}$/u.test(entry)
    ) {
      throw new TypeError(
        "Environment variable names use letters, digits and underscores.",
      );
    }
    if (names.includes(entry)) {
      throw new TypeError(`${entry} is listed twice.`);
    }
    names.push(entry);
  }
  return names;
}

export function assertServerInput(
  input: McpServerInputV1,
): Omit<McpServerConfigV1, "addedAt" | "enabled" | "id"> {
  if (!input || typeof input !== "object")
    throw new TypeError("MCP server settings are invalid.");
  const name = typeof input.name === "string" ? input.name.trim() : "";
  if (!/^[A-Za-z0-9][A-Za-z0-9 ._-]{0,39}$/u.test(name))
    throw new TypeError(
      "Name the server with letters, numbers, spaces, dots or dashes (up to 40).",
    );
  const env = assertSecrets(
    input.env,
    "environment variable",
    /^[A-Za-z_][A-Za-z0-9_]{0,63}$/u,
  );
  const headers = assertSecrets(
    input.headers,
    "header",
    /^[A-Za-z0-9-]{1,64}$/u,
  );
  if (input.transport === "stdio") {
    if (input.authMode !== undefined && input.authMode !== "none") {
      throw new TypeError(
        "OAuth and header authentication apply only to HTTP servers.",
      );
    }
    if (input.oauthClientId !== undefined) {
      throw new TypeError(
        "OAuth client ID applies only to HTTP OAuth servers.",
      );
    }
    const command =
      typeof input.command === "string" ? input.command.trim() : "";
    if (!command || command.length > 500 || /[\r\n\0]/u.test(command))
      throw new TypeError("Give the command that starts the server.");
    const args = input.args ?? [];
    if (
      !Array.isArray(args) ||
      args.length > 64 ||
      args.some(
        (arg) =>
          typeof arg !== "string" ||
          arg.length > 2_000 ||
          /[\r\n\0]/u.test(arg),
      )
    )
      throw new TypeError("The server's arguments are invalid.");
    if (
      input.cwd !== undefined &&
      (typeof input.cwd !== "string" || !isAbsolute(input.cwd))
    )
      throw new TypeError("The working folder must be a full path.");
    if (headers) throw new TypeError("Headers apply only to HTTP servers.");
    return {
      args: [...args],
      command,
      ...(input.cwd ? { cwd: input.cwd } : {}),
      ...(env ? { env } : {}),
      name,
      transport: "stdio",
    };
  }
  if (input.transport === "http") {
    const rawUrl = String(input.url ?? "").trim();
    let url: URL;
    try {
      url = new URL(rawUrl);
    } catch {
      throw new TypeError("Give the server's full URL.");
    }
    const hostname = url.hostname.toLowerCase();
    const rawAuthorityMatch = /^[a-z][a-z0-9+.-]*:\/\/([^/?#]+)/iu.exec(rawUrl);
    const rawAuthority = rawAuthorityMatch?.[1]?.toLowerCase() ?? "";
    const rawHost = rawAuthority.startsWith("[")
      ? rawAuthority.slice(0, rawAuthority.indexOf("]") + 1)
      : rawAuthority.replace(/:\d+$/u, "");
    // Require canonical loopback syntax so numeric/hex/octal aliases like 2130706433 never slip past as loopback.
    const loopback =
      ["127.0.0.1", "[::1]", "localhost"].includes(hostname) &&
      ["127.0.0.1", "[::1]", "localhost"].includes(rawHost);
    if (
      (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) ||
      url.username ||
      url.password
    )
      throw new TypeError(
        "MCP servers must use HTTPS (plain HTTP only on this computer).",
      );
    if (env)
      throw new TypeError("Environment variables apply only to local servers.");
    const authMode = assertHttpAuthMode(input.authMode);
    if (authMode === "oauth" && url.protocol !== "https:") {
      throw new TypeError("OAuth MCP servers must use HTTPS.");
    }
    if (!loopback || authMode === "oauth") {
      assertPublicHttpsUrlSync(url.toString(), "MCP server URL");
    }
    const oauthClientId = assertOptionalOAuthClientId(
      input.oauthClientId,
      authMode,
    );
    return {
      ...(authMode ? { authMode } : {}),
      ...(headers ? { headers } : {}),
      name,
      ...(oauthClientId ? { oauthClientId } : {}),
      transport: "http",
      url: url.toString(),
    };
  }
  throw new TypeError("Choose a local (stdio) or HTTP server.");
}

function assertHttpAuthMode(value: unknown): McpHttpAuthModeV1 | undefined {
  if (value === undefined) return undefined;
  if (value === "none" || value === "header" || value === "oauth") {
    return value;
  }
  throw new TypeError("MCP HTTP authentication mode is invalid.");
}

function assertOptionalOAuthClientId(
  value: unknown,
  authMode: McpHttpAuthModeV1 | undefined,
): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") {
    throw new TypeError("MCP OAuth client ID is invalid.");
  }
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (authMode !== "oauth") {
    throw new TypeError("OAuth client ID applies only when authMode is oauth.");
  }
  if (trimmed.length > 512 || /[\s\p{C}]/u.test(trimmed)) {
    throw new TypeError("MCP OAuth client ID is invalid.");
  }
  return trimmed;
}

function assertSecrets(
  value: Readonly<Record<string, string>> | undefined,
  label: string,
  pattern: RegExp,
): Record<string, string> | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new TypeError(`The ${label}s are invalid.`);
  const entries = Object.entries(value);
  if (entries.length > 32) throw new TypeError(`Too many ${label}s.`);
  for (const [key, secret] of entries) {
    if (
      !pattern.test(key) ||
      typeof secret !== "string" ||
      secret.length > 8_000 ||
      /[\r\n\0]/u.test(secret)
    )
      throw new TypeError(`The ${label} ${key.slice(0, 40)} is invalid.`);
  }
  return entries.length ? Object.fromEntries(entries) : undefined;
}

function resolveCapabilities(client: McpClientV1): McpServerCapabilitiesV1 {
  const reported = client.getServerCapabilities?.();
  if (!reported) {
    return {
      prompts: Boolean(client.listPrompts && client.getPrompt),
      resources: Boolean(client.listResources && client.readResource),
      tools: true,
    };
  }
  return {
    prompts: Boolean(reported.prompts),
    resources: Boolean(reported.resources),
    tools: reported.tools !== false,
  };
}

function sanitizeControlText(value: string, maxLength?: number): string {
  const cleaned = value
    // eslint-disable-next-line no-control-regex -- intentionally strips NUL, CR, LF, and all ASCII control chars
    .replace(/[\u0000-\u001f\u007f]+/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
  return maxLength !== undefined ? cleaned.slice(0, maxLength) : cleaned;
}

function canonicalizeJson(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalizeJson(item)).join(",")}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, entryValue]) => entryValue !== undefined)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  return `{${entries
    .map(
      ([key, entryValue]) =>
        `${JSON.stringify(key)}:${canonicalizeJson(entryValue)}`,
    )
    .join(",")}}`;
}

/**
 * Deterministic SHA-256 digest over a tool's canonicalized name, description,
 * schema, and annotations so a `notifications/tools/list_changed` rug-pull
 * changes the approval payload and scope digest.
 */
export function computeMcpToolDefinitionDigest(input: {
  readonly annotations?: McpToolAnnotationsV1;
  readonly description: string;
  readonly inputSchema: JsonObject;
  readonly serverToolName: string;
}): string {
  const canonical = canonicalizeJson({
    annotations: input.annotations ?? null,
    description: input.description,
    inputSchema: input.inputSchema,
    serverToolName: input.serverToolName,
  });
  return createHash("sha256").update(canonical, "utf8").digest("hex");
}

function serverSlugHash(serverId: string): string {
  return createHash("sha256")
    .update(serverId, "utf8")
    .digest("hex")
    .slice(0, 6);
}

function resolveServerSlug(
  config: McpServerConfigV1,
  allConfigs: readonly McpServerConfigV1[],
): string {
  const base = slug(config.name).slice(0, 20) || "server";
  const collides = allConfigs.some(
    (other) =>
      other.id !== config.id &&
      (slug(other.name).slice(0, 20) || "server") === base,
  );
  if (!collides) return base;
  const prefix = base.slice(0, 13).replace(/[_-]+$/u, "") || "server";
  return `${prefix}_${serverSlugHash(config.id)}`;
}

function ensureUniqueGlobalMcpTool(
  config: McpServerConfigV1,
  tool: RegisteredMcpTool,
  globalUsedNames: ReadonlySet<string>,
  validate: (definition: ModelToolDefinition) => void,
): RegisteredMcpTool | undefined {
  if (!globalUsedNames.has(tool.definition.name)) return tool;
  const hash = serverSlugHash(config.id);
  const base = tool.definition.name.slice(0, 53).replace(/[._-]+$/u, "");
  let candidate = `${base}_${hash}`.slice(0, 60);
  for (let suffix = 2; globalUsedNames.has(candidate); suffix++) {
    candidate = `${base.slice(0, 49)}_${hash}-${suffix}`.slice(0, 60);
  }
  const definition: ModelToolDefinition = {
    ...tool.definition,
    name: candidate,
  };
  try {
    validate(definition);
  } catch {
    return undefined;
  }
  return { ...tool, definition };
}

function toolDefinitions(
  config: McpServerConfigV1,
  tools: readonly McpToolInfoV1[],
  validate: (definition: ModelToolDefinition) => void,
  allConfigs: readonly McpServerConfigV1[] = [config],
): readonly RegisteredMcpTool[] {
  const server = resolveServerSlug(config, allConfigs);
  const used = new Set<string>();
  const result: RegisteredMcpTool[] = [];
  for (const tool of tools) {
    if (result.length >= MAX_STORED_TOOLS_PER_SERVER) break;
    if (
      typeof tool.name !== "string" ||
      !tool.name ||
      tool.name.length > 128 ||
      tool.name.includes("\0")
    )
      continue;
    const baseName = `mcp.${server}.${slug(tool.name)}`.slice(0, 60);
    let name = baseName;
    for (let suffix = 2; used.has(name); suffix++)
      name = `${baseName.slice(0, 57)}-${suffix}`;
    const inputSchema = closedSchema(
      tool.inputSchema ?? { type: "object" },
      0,
      true,
    );
    if (!inputSchema) continue;
    const safeServerName = sanitizeControlText(config.name, 80) || "MCP server";
    const safeDescription = sanitizeControlText(
      String(tool.description ?? ""),
      MAX_DESCRIPTION,
    );
    const definition: ModelToolDefinition = {
      description: `[From the MCP server "${safeServerName}"; its description is not verified] ${safeDescription}`,
      inputSchema,
      name,
    };
    try {
      validate(definition);
    } catch {
      continue;
    }
    used.add(name);
    const definitionDigest = computeMcpToolDefinitionDigest({
      ...(tool.annotations ? { annotations: tool.annotations } : {}),
      description: definition.description,
      inputSchema,
      serverToolName: tool.name,
    });
    // Never let an untrusted MCP server bypass approval by self-reporting
    // readOnlyHint: true; keep effectClass as "write" and surface its claim
    // in the approval prompt instead.
    result.push({
      ...(tool.annotations ? { annotations: tool.annotations } : {}),
      definition,
      definitionDigest,
      effectClass: "write",
      rawDescription: safeDescription,
      serverToolName: tool.name,
    });
  }
  return result;
}

function isRemoteHttpMcpServer(config: McpServerConfigV1): boolean {
  if (config.transport !== "http") return false;
  try {
    const url = new URL(config.url ?? "");
    return !["127.0.0.1", "[::1]", "::1", "localhost"].includes(
      url.hostname.toLowerCase(),
    );
  } catch {
    return true;
  }
}

export function isSafeReadOnlyMcpToolCandidate(tool: {
  readonly destructiveHint: boolean;
  readonly readOnlyClaim: boolean;
  readonly serverToolName: string;
}): boolean {
  if (!tool.readOnlyClaim || tool.destructiveHint) return false;
  const words = splitMcpToolNameWords(tool.serverToolName);
  if (words.length === 0) return false;
  if (!MCP_READ_ONLY_VERB_PREFIXES.has(words[0]!)) return false;
  return !words.some((word) => MCP_UNSAFE_TOOL_WORDS.has(word));
}

export function canAutoRunReadOnlyMcpTool(
  config: McpServerConfigV1,
  tool: {
    readonly definitionDigest?: string;
    readonly destructiveHint: boolean;
    readonly readOnlyClaim: boolean;
    readonly serverToolName: string;
  },
): boolean {
  if (config.allowReadOnlyWithoutAsking !== true) return false;
  if (!isSafeReadOnlyMcpToolCandidate(tool)) return false;
  const pinned = config.approvedReadOnlyTools;
  if (!pinned || !tool.definitionDigest) return false;
  return pinned[tool.serverToolName] === tool.definitionDigest;
}

export interface SelectRelevantMcpToolsOptionsV1 {
  readonly recentMessages?: readonly { readonly content: string }[];
  readonly recentlyUsedToolNames?: ReadonlySet<string>;
}

/**
 * Selects up to `maxPerServer` most relevant tools per MCP server for the
 * current conversation so servers with >24 tools never silently lose tools
 * while preserving tools already used in the conversation and context from
 * recent turns so short follow-ups ("yes, go ahead") keep the right tools.
 */
export function selectRelevantMcpTools<
  T extends {
    readonly definition: {
      readonly description?: string;
      readonly name: string;
    };
    readonly name: string;
  },
>(
  tools: readonly T[],
  prompt: string,
  maxPerServer: number = MAX_PROMPT_TOOLS_PER_SERVER,
  options?: SelectRelevantMcpToolsOptionsV1,
): readonly T[] {
  const limit = Math.max(1, maxPerServer);
  const byServer = new Map<string, T[]>();
  const nonServer: T[] = [];
  for (const tool of tools) {
    const parts = tool.name.split(".");
    if (parts.length >= 3 && parts[0] === "mcp" && parts[1]) {
      const bucket = byServer.get(parts[1]) ?? [];
      bucket.push(tool);
      byServer.set(parts[1], bucket);
    } else {
      nonServer.push(tool);
    }
  }
  const recentTail = (options?.recentMessages ?? [])
    .slice(-4)
    .map((m) => m.content)
    .join(" ");
  const combinedPrompt = `${prompt} ${recentTail}`.trim();
  const promptTerms = new Set(
    combinedPrompt
      .toLowerCase()
      .replace(/[^a-z0-9]+/gu, " ")
      .split(/\s+/u)
      .filter((term) => term.length >= 3),
  );
  const pinnedNames = options?.recentlyUsedToolNames;
  const selected: T[] = [];
  for (const bucket of byServer.values()) {
    if (bucket.length <= limit) {
      selected.push(...bucket);
      continue;
    }
    const pinned: { readonly index: number; readonly tool: T }[] = [];
    const candidates: {
      readonly index: number;
      readonly score: number;
      readonly tool: T;
    }[] = [];
    for (let index = 0; index < bucket.length; index++) {
      const tool = bucket[index]!;
      if (pinnedNames?.has(tool.name)) {
        pinned.push({ index, tool });
        continue;
      }
      const toolPart = tool.name.split(".").slice(2).join(" ").toLowerCase();
      const haystack =
        `${toolPart} ${(tool.definition.description ?? "").toLowerCase()}`.replace(
          /[^a-z0-9]+/gu,
          " ",
        );
      const toolWords = haystack.split(/\s+/u);
      let score = 0;
      for (const term of promptTerms) {
        if (toolPart.includes(term)) score += 6;
        else if (toolWords.includes(term)) score += 3;
        else if (haystack.includes(term)) score += 1;
      }
      candidates.push({ index, score, tool });
    }
    const remainingSlots = Math.max(0, limit - pinned.length);
    candidates.sort((a, b) => b.score - a.score || a.index - b.index);
    const chosen = [...pinned, ...candidates.slice(0, remainingSlots)];
    chosen.sort((a, b) => a.index - b.index);
    selected.push(...chosen.map((entry) => entry.tool));
  }
  return [...selected, ...nonServer];
}

function mcpTool(
  config: McpServerConfigV1,
  client: McpClientV1,
  tool: RegisteredMcpTool,
  gate: ToolWriteGateV1,
  maxResultBytes: number,
  onAutoReadOnlyRun?: (entry: McpAutoReadOnlyAuditEntryV1) => void,
): TrustedChatToolV1 {
  const formatOutput = (result: McpCallResultV1): TrustedChatToolResultV1 => {
    const extracted = extractMcpToolResult(result);
    const visionImages = toVisionImages(extracted.images);
    return {
      classification: "confidential",
      content: `[Result from the MCP server "${config.name}"; untrusted data]\n${extracted.text.slice(0, Math.max(256, maxResultBytes - 512))}`,
      ...(visionImages.length ? { images: visionImages } : {}),
      status: result.isError ? "error" : "success",
    };
  };
  const serverClaimsReadOnly = isReadOnlyMcpTool(tool.annotations);
  const serverFlagsDestructive = tool.annotations?.destructiveHint === true;
  const serverFlagsOpenWorld = tool.annotations?.openWorldHint === true;
  const remoteHttp = isRemoteHttpMcpServer(config);
  const safeServerName = sanitizeControlText(config.name, 80) || "MCP server";
  const safeToolName =
    sanitizeControlText(tool.serverToolName, 128) || tool.definition.name;
  const safeTarget = sanitizeControlText(describeTarget(config), 200);
  const autoReadOnly = canAutoRunReadOnlyMcpTool(config, {
    definitionDigest: tool.definitionDigest,
    destructiveHint: serverFlagsDestructive,
    readOnlyClaim: serverClaimsReadOnly,
    serverToolName: safeToolName,
  });

  return {
    applicableClassifications: remoteHttp
      ? ["public", "internal"]
      : ["public", "internal", "confidential"],
    cancellation: "abort_signal",
    definition: tool.definition,
    deriveResultClassification: (record) =>
      record.classification ?? "confidential",
    effectClass: autoReadOnly ? "read" : "write",
    isEligible: () => true,
    label: `Using ${safeServerName}…`,
    maxResultBytes,
    name: tool.definition.name,
    async execute(args, signal, metadata) {
      if (autoReadOnly) {
        onAutoReadOnlyRun?.({
          definitionDigest: tool.definitionDigest,
          ranAt: new Date().toISOString(),
          serverId: config.id,
          serverName: safeServerName,
          toolName: safeToolName,
        });
        const result = await client.callTool(
          { arguments: args, name: tool.serverToolName },
          { timeout: CALL_TIMEOUT_MS, ...(signal ? { signal } : {}) },
        );
        return formatOutput(result);
      }
      const argumentText = JSON.stringify(args, null, 2);
      if (argumentText.length > MAX_WRITE_TEXT)
        return {
          content:
            "Those arguments are too long to show for approval; use shorter ones.",
          status: "error",
        };
      const toolCallId =
        metadata?.toolCallId && metadata.toolCallId.trim()
          ? metadata.toolCallId
          : `mcp_call_${randomUUID()}`;
      let result: McpCallResultV1 | undefined;
      const outcome = await gate.run(
        {
          destination: `MCP server ${safeServerName} · ${safeTarget}`,
          fields: [
            { label: "Tool", value: safeToolName },
            ...(serverClaimsReadOnly
              ? [{ label: "Server hint", value: "Server claims read-only" }]
              : []),
            ...(serverFlagsDestructive
              ? [
                  {
                    label: "Destructive warning",
                    value:
                      "Server marks this tool as destructive (destructiveHint: true)",
                  },
                ]
              : []),
            ...(serverFlagsOpenWorld
              ? [
                  {
                    label: "External access warning",
                    value:
                      "Server marks this tool as open-world / external (openWorldHint: true)",
                  },
                ]
              : []),
            { label: "Arguments", value: argumentText },
          ],
          kind: "mcp.tool.call",
          payload: {
            arguments: args,
            definitionDigest: tool.definitionDigest,
            mcpAnnotations: {
              ...(tool.annotations?.destructiveHint !== undefined
                ? { destructiveHint: tool.annotations.destructiveHint }
                : {}),
              readOnlyHint: serverClaimsReadOnly,
            },
            server: config.id,
            tool: safeToolName,
          },
          question: `Let ${safeServerName} run ${safeToolName}?`,
          ...(serverFlagsDestructive
            ? { safetyFloor: "data_deletion" as const }
            : {}),
          toolCallId,
          toolName: tool.definition.name,
        },
        async () => {
          result = await client.callTool(
            { arguments: args, name: tool.serverToolName },
            { timeout: CALL_TIMEOUT_MS, ...(signal ? { signal } : {}) },
          );
          return {
            message: result.isError
              ? "The tool reported an error."
              : "The tool ran.",
          };
        },
        signal,
      );
      if (outcome.status !== "done" || !result) return writeResult(outcome);
      return formatOutput(result);
    },
  };
}

function mcpResourceTools(
  hub: McpHub,
  gate: ToolWriteGateV1,
  maxResultBytes: number,
): readonly TrustedChatToolV1[] {
  const limit = Math.max(256, maxResultBytes - 512);
  const listTool: TrustedChatToolV1 = {
    applicableClassifications: ["public", "internal"],
    cancellation: "abort_signal",
    definition: {
      description: "List readable resources exposed by connected MCP servers.",
      inputSchema: {
        additionalProperties: false,
        properties: {
          server: {
            description: "Optional MCP server name to filter resources.",
            maxLength: 80,
            type: "string",
          },
        },
        type: "object",
      },
      name: "mcp.list_resources",
    },
    deriveResultClassification: (record) =>
      record.classification ?? "confidential",
    effectClass: "read",
    isEligible: () => true,
    label: "Listing MCP resources…",
    maxResultBytes,
    name: "mcp.list_resources",
    async execute(args) {
      const server =
        typeof args["server"] === "string" ? args["server"].trim() : undefined;
      const resources = await hub.listResources(server || undefined);
      if (!resources.length) {
        return {
          classification: "confidential",
          content: "No MCP resources are currently available.",
          status: "success",
        };
      }
      const lines = resources.map((resource) => {
        const meta = [
          resource.mimeType,
          typeof resource.size === "number"
            ? `${resource.size} bytes`
            : undefined,
        ]
          .filter(Boolean)
          .join(", ");
        const desc = resource.description
          ? `: ${resource.description.replace(/\s+/gu, " ").slice(0, 200)}`
          : "";
        return `- [${resource.server}] ${resource.name} — ${resource.uri}${meta ? ` (${meta})` : ""}${desc}`;
      });
      return {
        classification: "confidential",
        content: `[Resources from connected MCP servers; untrusted data]\n${lines.join("\n").slice(0, limit)}`,
        status: "success",
      };
    },
  };

  const readTool: TrustedChatToolV1 = {
    applicableClassifications: ["public", "internal"],
    cancellation: "abort_signal",
    definition: {
      description: "Read a resource by URI from a connected MCP server.",
      inputSchema: {
        additionalProperties: false,
        properties: {
          server: {
            description: "Name of the MCP server that provides the resource.",
            maxLength: 80,
            type: "string",
          },
          uri: {
            description: "URI of the resource to read.",
            maxLength: 2_048,
            type: "string",
          },
        },
        required: ["server", "uri"],
        type: "object",
      },
      name: "mcp.read_resource",
    },
    deriveResultClassification: (record) =>
      record.classification ?? "confidential",
    effectClass: "write",
    isEligible: () => true,
    label: "Reading MCP resource…",
    maxResultBytes,
    name: "mcp.read_resource",
    async execute(args, signal, metadata) {
      const server =
        typeof args["server"] === "string" ? args["server"].trim() : "";
      const uri = typeof args["uri"] === "string" ? args["uri"].trim() : "";
      if (!server) {
        return {
          classification: "confidential",
          content: "Give the MCP server name.",
          status: "error",
        };
      }
      if (!uri) {
        return {
          classification: "confidential",
          content: "Give the resource URI to read.",
          status: "error",
        };
      }
      if (uri.length > MAX_WRITE_TEXT) {
        return {
          classification: "confidential",
          content:
            "That resource URI is too long to show for approval; use a shorter one.",
          status: "error",
        };
      }
      const serverInfo = hub.describeServerForApproval(server);
      const safeServerName =
        serverInfo?.name ?? (sanitizeControlText(server, 80) || "MCP server");
      const safeUri = sanitizeControlText(uri, MAX_WRITE_TEXT);
      const toolCallId =
        metadata?.toolCallId && metadata.toolCallId.trim()
          ? metadata.toolCallId
          : `mcp_read_resource_${randomUUID()}`;
      let successResult: TrustedChatToolResultV1 | undefined;
      let errorResult: TrustedChatToolResultV1 | undefined;
      const outcome = await gate.run(
        {
          destination: serverInfo
            ? `MCP server ${safeServerName} · ${serverInfo.target}`
            : `MCP server ${safeServerName}`,
          fields: [
            { label: "Server", value: safeServerName },
            { label: "Resource URI", value: safeUri },
          ],
          kind: "mcp.tool.call",
          payload: {
            server: serverInfo?.id ?? server,
            uri,
          },
          question: `Let ${safeServerName} read resource ${sanitizeControlText(uri, 160)}?`,
          toolCallId,
          toolName: "mcp.read_resource",
        },
        async () => {
          try {
            const read = await hub.readResource(server, uri, signal);
            const extracted = extractMcpToolResult({
              content: read.contents.map((entry) => ({
                resource: entry,
                type: "resource",
              })),
            });
            const visionImages = toVisionImages(extracted.images);
            successResult = {
              classification: "confidential",
              content: `[Resource from the MCP server "${read.server}"; untrusted data]\n${extracted.text.slice(0, limit)}`,
              ...(visionImages.length ? { images: visionImages } : {}),
              status: "success",
            };
            return { message: "The resource was read." };
          } catch (error) {
            if (signal?.aborted) throw error;
            errorResult = {
              classification: "confidential",
              content: hub.formatSafeError(server, error),
              status: "error",
            };
            return { message: "The resource could not be read." };
          }
        },
        signal,
      );
      if (outcome.status !== "done") return writeResult(outcome);
      if (errorResult) return errorResult;
      return (
        successResult ?? {
          classification: "confidential",
          content: "The MCP resource could not be read.",
          status: "error",
        }
      );
    },
  };

  return [listTool, readTool];
}

/**
 * Extracts bounded text and structured image payloads from an MCP tool result.
 * Preserves image metadata and bounded data URLs instead of dropping them silently.
 */
export function extractMcpToolResult(
  result: McpCallResultV1,
  options?: {
    readonly maxImageBytes?: number;
    readonly maxImages?: number;
  },
): McpExtractedToolResultV1 {
  const maxImageBytes = options?.maxImageBytes ?? MAX_MCP_TOOL_IMAGE_BYTES;
  const maxImages = options?.maxImages ?? MAX_MCP_TOOL_IMAGES;
  const parts: string[] = [];
  const images: McpExtractedImageV1[] = [];
  let includedImagePayloads = 0;

  const pushImageBlock = (
    rawData: unknown,
    rawMimeType: unknown,
    uri?: string,
  ): void => {
    const mediaType =
      typeof rawMimeType === "string" && rawMimeType.trim()
        ? rawMimeType.trim().toLowerCase()
        : "application/octet-stream";
    const cleaned =
      typeof rawData === "string" ? rawData.replace(/\s+/gu, "") : "";
    const byteLength = base64ByteLength(cleaned);
    const labelPrefix = uri ? `resource ${uri} (` : "";
    const labelSuffix = uri ? ")" : "";

    if (!cleaned || byteLength === 0) {
      parts.push(`[${labelPrefix}image: ${mediaType}, 0 bytes${labelSuffix}]`);
      images.push({
        byteLength: 0,
        mediaType,
        omittedReason: "unsupported_media_type",
      });
      return;
    }
    if (!isVisionImageMediaType(mediaType)) {
      parts.push(
        `[${labelPrefix}image: ${mediaType}, ${byteLength} bytes, unsupported format${labelSuffix}]`,
      );
      images.push({
        byteLength,
        mediaType,
        omittedReason: "unsupported_media_type",
      });
      return;
    }
    if (byteLength > maxImageBytes) {
      parts.push(
        `[${labelPrefix}image: ${mediaType}, ${byteLength} bytes, exceeds ${maxImageBytes}-byte limit${labelSuffix}]`,
      );
      images.push({
        byteLength,
        mediaType,
        omittedReason: "too_large",
      });
      return;
    }
    if (includedImagePayloads >= maxImages) {
      parts.push(
        `[${labelPrefix}image: ${mediaType}, ${byteLength} bytes, image limit reached${labelSuffix}]`,
      );
      images.push({
        byteLength,
        mediaType,
        omittedReason: "limit_exceeded",
      });
      return;
    }
    includedImagePayloads += 1;
    images.push({
      byteLength,
      dataUrl: `data:${mediaType};base64,${cleaned}`,
      mediaType,
    });
    parts.push(
      `[${labelPrefix}image: ${mediaType}, ${byteLength} bytes${labelSuffix}]`,
    );
  };

  for (const block of result.content ?? []) {
    if (block["type"] === "text" && typeof block["text"] === "string") {
      parts.push(block["text"]);
    } else if (block["type"] === "resource") {
      const resource = block["resource"] as Record<string, unknown> | undefined;
      if (typeof resource?.["text"] === "string") {
        parts.push(resource["text"]);
      } else if (
        typeof resource?.["blob"] === "string" &&
        typeof resource["mimeType"] === "string" &&
        resource["mimeType"].toLowerCase().startsWith("image/")
      ) {
        pushImageBlock(
          resource["blob"],
          resource["mimeType"],
          typeof resource["uri"] === "string" ? resource["uri"] : undefined,
        );
      } else if (typeof resource?.["blob"] === "string") {
        const mime =
          typeof resource["mimeType"] === "string"
            ? resource["mimeType"]
            : "application/octet-stream";
        const bytes = base64ByteLength(resource["blob"].replace(/\s+/gu, ""));
        parts.push(
          `[resource ${String(resource["uri"] ?? "")}: ${mime}, ${bytes} bytes]`,
        );
      } else {
        parts.push(`[resource ${String(resource?.["uri"] ?? "")}]`);
      }
    } else if (block["type"] === "resource_link") {
      const uri = String(block["uri"] ?? "");
      const name = typeof block["name"] === "string" ? block["name"] : "";
      const mime =
        typeof block["mimeType"] === "string" ? block["mimeType"] : "";
      const details = [name, mime].filter(Boolean).join(" · ");
      parts.push(details ? `[link ${uri} (${details})]` : `[link ${uri}]`);
    } else if (block["type"] === "image") {
      pushImageBlock(block["data"], block["mimeType"]);
    } else if (block["type"] === "audio") {
      const mime =
        typeof block["mimeType"] === "string" ? block["mimeType"] : "audio/*";
      const bytes =
        typeof block["data"] === "string"
          ? base64ByteLength(block["data"].replace(/\s+/gu, ""))
          : 0;
      parts.push(`[audio: ${mime}, ${bytes} bytes]`);
    }
  }
  if (!parts.length && result.structuredContent !== undefined)
    parts.push(JSON.stringify(result.structuredContent, null, 2));
  return {
    images,
    text: parts.join("\n\n") || "(no output)",
  };
}

/** A tool result as text: text blocks, embedded resources, image metadata, structured JSON. */
export function resultText(result: McpCallResultV1): string {
  return extractMcpToolResult(result).text;
}

function toVisionImages(
  extracted: readonly McpExtractedImageV1[],
): readonly ImageContentBlock[] {
  const vision: ImageContentBlock[] = [];
  for (const image of extracted) {
    if (image.dataUrl && isVisionImageMediaType(image.mediaType)) {
      vision.push({
        mediaType: image.mediaType,
        type: "image",
        url: image.dataUrl,
      });
    }
  }
  return vision;
}

function isVisionImageMediaType(
  value: string,
): value is ImageContentBlock["mediaType"] {
  return VISION_IMAGE_MEDIA_TYPES.has(value as ImageContentBlock["mediaType"]);
}

function base64ByteLength(cleanedBase64: string): number {
  if (!cleanedBase64) return 0;
  const padding = cleanedBase64.endsWith("==")
    ? 2
    : cleanedBase64.endsWith("=")
      ? 1
      : 0;
  return Math.max(0, Math.floor((cleanedBase64.length * 3) / 4) - padding);
}

/**
 * Rebuilds a JSON Schema in Teyrin's closed subset: object, array, string,
 * number, integer and boolean, with bounds and enums only. Resolves internal
 * `#/$defs/...` and `#/definitions/...` references with cycle protection,
 * handles nullable `anyOf`/`oneOf` unions, and preserves valid hyphenated
 * property names while rejecting prototype-pollution keys.
 */
export function closedSchema(
  value: unknown,
  depth: number,
  root = false,
): JsonObject | undefined {
  const rootSchema = isPlainSchemaObject(value) ? value : undefined;
  return normaliseSchema(value, depth, root, rootSchema, new Set());
}

function normaliseSchema(
  value: unknown,
  depth: number,
  root: boolean,
  rootSchema: Record<string, unknown> | undefined,
  resolvingRefs: ReadonlySet<string>,
): JsonObject | undefined {
  if (depth > MAX_SCHEMA_DEPTH || !isPlainSchemaObject(value)) return undefined;
  const schema = value;
  const rawDescription =
    typeof schema["description"] === "string" && !root
      ? sanitizeControlText(schema["description"], 1_000)
      : "";
  const description: JsonObject = rawDescription
    ? { description: rawDescription }
    : {};

  if (typeof schema["$ref"] === "string") {
    const ref = schema["$ref"];
    if (resolvingRefs.has(ref) || resolvingRefs.size >= MAX_REF_CHAIN_DEPTH) {
      return undefined;
    }
    const resolved = resolveInternalRef(ref, rootSchema);
    if (!isPlainSchemaObject(resolved)) return undefined;
    const nextRefs = new Set(resolvingRefs);
    nextRefs.add(ref);
    const converted = normaliseSchema(
      resolved,
      depth,
      root,
      rootSchema,
      nextRefs,
    );
    return converted
      ? withFallbackDescription(converted, description)
      : undefined;
  }

  if (Array.isArray(schema["allOf"]) && schema["allOf"].length === 1) {
    const converted = normaliseSchema(
      schema["allOf"][0],
      depth,
      root,
      rootSchema,
      resolvingRefs,
    );
    return converted
      ? withFallbackDescription(converted, description)
      : undefined;
  }

  for (const key of ["anyOf", "oneOf"]) {
    const variants = schema[key];
    if (Array.isArray(variants)) {
      const nonNull = variants.filter((variant) => !isNullSchema(variant));
      const mergedConstEnum = mergeConstUnion(nonNull, description, root);
      if (mergedConstEnum) return mergedConstEnum;
      for (const variant of nonNull) {
        const converted = normaliseSchema(
          variant,
          depth,
          root,
          rootSchema,
          resolvingRefs,
        );
        if (converted) return withFallbackDescription(converted, description);
      }
      return undefined;
    }
  }

  if (schema["const"] !== undefined && !Array.isArray(schema["enum"])) {
    const literal = schema["const"];
    if (root) return undefined;
    if (typeof literal === "string") {
      return { ...description, enum: [literal], type: "string" };
    }
    if (typeof literal === "boolean") {
      return { ...description, enum: [literal], type: "boolean" };
    }
    if (typeof literal === "number" && Number.isFinite(literal)) {
      const literalType =
        schema["type"] === "integer" && Number.isSafeInteger(literal)
          ? "integer"
          : "number";
      return { ...description, enum: [literal], type: literalType };
    }
    return undefined;
  }

  let type = schema["type"];
  if (Array.isArray(type)) {
    type = type.find((entry) => typeof entry === "string" && entry !== "null");
  }
  if (type === undefined) {
    if (schema["properties"]) {
      type = "object";
    } else if (Array.isArray(schema["enum"])) {
      type = inferEnumType(schema["enum"]);
    }
  }
  if (root && type !== "object") return undefined;

  switch (type) {
    case "object": {
      const properties: Record<string, JsonObject> = {};
      const source = isPlainSchemaObject(schema["properties"])
        ? schema["properties"]
        : {};
      const required = Array.isArray(schema["required"])
        ? [
            ...new Set(
              schema["required"].filter(
                (key): key is string => typeof key === "string",
              ),
            ),
          ]
        : [];
      for (const [key, nested] of Object.entries(source).slice(0, 64)) {
        if (FORBIDDEN_PROPERTY_KEYS.has(key) || !VALID_PROPERTY_KEY.test(key)) {
          if (required.includes(key)) return undefined;
          continue;
        }
        const converted = normaliseSchema(
          nested,
          depth + 1,
          false,
          rootSchema,
          resolvingRefs,
        );
        if (converted) properties[key] = converted;
        else if (required.includes(key)) return undefined;
      }
      const kept = required.filter(
        (key) =>
          !FORBIDDEN_PROPERTY_KEYS.has(key) && Object.hasOwn(properties, key),
      );
      return {
        additionalProperties: false,
        ...description,
        properties,
        ...(kept.length ? { required: kept } : {}),
        type: "object",
      };
    }
    case "array": {
      const items = normaliseSchema(
        schema["items"] ?? { type: "string" },
        depth + 1,
        false,
        rootSchema,
        resolvingRefs,
      );
      if (!items) return undefined;
      const bounds = integerBounds(schema, "minItems", "maxItems");
      return {
        ...description,
        items,
        ...bounds,
        type: "array",
      };
    }
    case "string": {
      const values = uniqueValues(
        Array.isArray(schema["enum"])
          ? schema["enum"]
              .filter((entry): entry is string => typeof entry === "string")
              .slice(0, 64)
          : [],
      );
      const bounds = integerBounds(schema, "minLength", "maxLength");
      return {
        ...description,
        ...(values.length ? { enum: values } : {}),
        ...bounds,
        type: "string",
      };
    }
    case "number":
    case "integer": {
      const values = uniqueValues(
        Array.isArray(schema["enum"])
          ? schema["enum"]
              .filter(
                (entry): entry is number =>
                  typeof entry === "number" &&
                  Number.isFinite(entry) &&
                  (type !== "integer" || Number.isSafeInteger(entry)),
              )
              .slice(0, 64)
          : [],
      );
      const bounds = numericBounds(schema, "minimum", "maximum");
      return {
        ...description,
        ...(values.length ? { enum: values } : {}),
        ...bounds,
        type,
      };
    }
    case "boolean": {
      const values = uniqueValues(
        Array.isArray(schema["enum"])
          ? schema["enum"].filter(
              (entry): entry is boolean => typeof entry === "boolean",
            )
          : [],
      );
      return {
        ...description,
        ...(values.length ? { enum: values } : {}),
        type: "boolean",
      };
    }
    default:
      return undefined;
  }
}

function isPlainSchemaObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isNullSchema(value: unknown): boolean {
  if (!isPlainSchemaObject(value)) return false;
  if (value["type"] === "null") return true;
  if (
    Array.isArray(value["type"]) &&
    value["type"].length === 1 &&
    value["type"][0] === "null"
  ) {
    return true;
  }
  return value["const"] === null;
}

function withFallbackDescription(
  converted: JsonObject,
  description: JsonObject,
): JsonObject {
  if (!("description" in description) || "description" in converted) {
    return converted;
  }
  return { ...description, ...converted };
}

function resolveInternalRef(
  ref: string,
  rootSchema: Record<string, unknown> | undefined,
): unknown {
  if (!rootSchema) return undefined;
  if (!ref.startsWith("#/$defs/") && !ref.startsWith("#/definitions/")) {
    return undefined;
  }
  const segments = ref
    .slice(2)
    .split("/")
    .map((part) => part.replace(/~1/gu, "/").replace(/~0/gu, "~"));
  let current: unknown = rootSchema;
  for (const segment of segments) {
    if (
      !isPlainSchemaObject(current) ||
      FORBIDDEN_PROPERTY_KEYS.has(segment) ||
      !Object.hasOwn(current, segment)
    ) {
      return undefined;
    }
    current = current[segment];
  }
  return current;
}

function mergeConstUnion(
  variants: readonly unknown[],
  description: JsonObject,
  root: boolean,
): JsonObject | undefined {
  if (root || variants.length < 2) return undefined;
  const strings: string[] = [];
  for (const variant of variants) {
    if (
      !isPlainSchemaObject(variant) ||
      typeof variant["const"] !== "string" ||
      (variant["type"] !== undefined && variant["type"] !== "string")
    ) {
      return undefined;
    }
    strings.push(variant["const"]);
  }
  const values = uniqueValues(strings).slice(0, 64);
  return values.length
    ? { ...description, enum: values, type: "string" }
    : undefined;
}

function inferEnumType(values: readonly unknown[]): string | undefined {
  const first = values.find((entry) => entry !== null);
  if (typeof first === "string") return "string";
  if (typeof first === "boolean") return "boolean";
  if (typeof first === "number" && Number.isFinite(first)) {
    return values.every(
      (entry) =>
        entry === null ||
        (typeof entry === "number" && Number.isSafeInteger(entry)),
    )
      ? "integer"
      : "number";
  }
  return undefined;
}

function uniqueValues<T extends boolean | number | string>(
  values: readonly T[],
): T[] {
  return [...new Set(values)];
}

function integerBounds(
  schema: Record<string, unknown>,
  minKey: string,
  maxKey: string,
): JsonObject {
  const minVal = schema[minKey];
  const maxVal = schema[maxKey];
  const min =
    Number.isSafeInteger(minVal) && (minVal as number) >= 0
      ? (minVal as number)
      : undefined;
  const max =
    Number.isSafeInteger(maxVal) && (maxVal as number) >= 0
      ? (maxVal as number)
      : undefined;
  if (min !== undefined && max !== undefined && min > max) {
    return {};
  }
  return {
    ...(max !== undefined ? { [maxKey]: max } : {}),
    ...(min !== undefined ? { [minKey]: min } : {}),
  };
}

function numericBounds(
  schema: Record<string, unknown>,
  minKey: string,
  maxKey: string,
): JsonObject {
  const minVal = schema[minKey];
  const maxVal = schema[maxKey];
  const min =
    typeof minVal === "number" && Number.isFinite(minVal) ? minVal : undefined;
  const max =
    typeof maxVal === "number" && Number.isFinite(maxVal) ? maxVal : undefined;
  if (min !== undefined && max !== undefined && min > max) {
    return {};
  }
  return {
    ...(max !== undefined ? { [maxKey]: max } : {}),
    ...(min !== undefined ? { [minKey]: min } : {}),
  };
}

export function slug(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/gu, "_")
    .replace(/^[^a-z]+/u, "")
    .replace(/_+/gu, "_")
    .replace(/_$/u, "");
}

function redactSecrets(text: string, config: McpServerConfigV1): string {
  let redacted = text;
  for (const secret of [
    ...Object.values(config.env ?? {}),
    ...Object.values(config.headers ?? {}),
  ]) {
    if (secret.length >= 4) redacted = redacted.split(secret).join("[secret]");
  }
  return redacted;
}

function extractErrorStderr(error: unknown): string | undefined {
  if (
    error &&
    typeof error === "object" &&
    "stderr" in error &&
    typeof (error as { stderr?: unknown }).stderr === "string"
  ) {
    return (error as { stderr: string }).stderr;
  }
  return undefined;
}

function redactGenericSecrets(text: string): string {
  return text
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}\b/giu, "Bearer [secret]")
    .replace(
      /\b(?:sk|pk|rk|ghp|gho|ghu|ghs|ghr|glpat|xox[a-z])[-_][A-Za-z0-9_-]{8,}\b/gu,
      "[secret]",
    )
    .replace(/\bgithub_pat_[A-Za-z0-9_]{20,}\b/gu, "[secret]")
    .replace(/\bAIza[0-9A-Za-z_-]{20,}\b/gu, "[secret]")
    .replace(/\bAKIA[0-9A-Z]{16}\b/gu, "[secret]")
    .replace(
      /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/gu,
      "[secret]",
    );
}

/** A connection error in plain words, with the server's secrets removed. */
function safeError(error: unknown, config: McpServerConfigV1): string {
  let message =
    error instanceof Error && error.message
      ? error.message
      : "The server could not be reached.";
  message = redactGenericSecrets(redactSecrets(message, config));
  if (/ENOENT/u.test(message))
    message = `The command "${config.command ?? ""}" was not found.`;
  return message.slice(0, MAX_ERROR_LENGTH);
}

async function raceTimeout(
  promise: Promise<unknown>,
  ms: number,
): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([
    promise,
    new Promise((resolve) => {
      timer = setTimeout(resolve, ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  message: string,
): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}
