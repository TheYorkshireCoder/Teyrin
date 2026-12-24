import { createHash, randomUUID } from "node:crypto";

import {
  DEVELOPER_CONNECTION_V1_CONTRACT_VERSION,
  DEVELOPER_EVIDENCE_V1_CONTRACT_VERSION,
  assertCanonicalScopeV2,
  assertConnectionProfileV1,
  assertResourceGrantV1,
  type CanonicalScopeV2,
  type ConnectionCapabilityManifestV1,
  type ConnectionProfileV1,
  type EvidenceEnvelopeV1,
  type ResourceGrantV1,
  type SnapshotIdentityV1,
} from "@teyrin/contracts";
import {
  createDeveloperConnectorManifestV2,
  developerCapabilityManifestHashV1,
  developerPermissionSnapshotHashV1,
  type DeveloperIntelligenceRepository,
  type DeveloperEvidenceEntryV1,
  type DeveloperEvidenceGenerationV1,
  type DeveloperReadAuthorityV1,
} from "@teyrin/developer-intelligence";
import { stableJson } from "@teyrin/local-state";

const PROVIDER_ORIGIN = "https://mcp.notion.com";
const MCP_ENDPOINT = "/mcp";
const PROTOCOL_VERSION = "2025-11-25";
const MAX_JSON_BYTES = 4 * 1024 * 1024;
const MAX_RESULTS = 50;
const MAX_TRAVERSAL_DEPTH = 8;
const DEFAULT_TIMEOUT_MS = 30_000;
const STALE_AFTER_MS = 6 * 60 * 60 * 1_000;

/**
 * The only Notion MCP tools Teyrin will ever call.
 *
 * This is a source-controlled allow-list, not a filter over what the server
 * advertises. Notion's hosted server also exposes page creation, updates,
 * moves, duplication, comment writing and database mutation. Those tools are
 * not absent because Teyrin hides them; they are absent because no code path
 * can name them, and `assertToolAllowed` refuses anything outside this set
 * before a request is built.
 */
const ALLOWED_TOOLS = Object.freeze(["notion-fetch", "notion-search"] as const);

type AllowedTool = (typeof ALLOWED_TOOLS)[number];

/**
 * The one write Teyrin can make in Notion, reached only through
 * `createPage` after the desktop has shown the exact page and the person
 * approved it. It is a separate constant so the read path above stays
 * unable to name it.
 */
const PAGE_CREATE_TOOL = "notion-create-pages";

const notionManifestSeed = {
  allowedMethods: ["notion.page.fetch", "notion.search"],
  contractVersion: DEVELOPER_CONNECTION_V1_CONTRACT_VERSION,
  dataClasses: ["source_content"],
  deniedCapabilities: [
    "arbitrary.command",
    "notion.comment.write",
    "notion.database.mutate",
    "notion.page.write",
    "secret.read",
  ],
  id: "manifest_notion_read_v1",
  limits: {
    maxItemsPerRequest: MAX_RESULTS,
    maxResponseBytes: MAX_JSON_BYTES,
    timeoutMs: DEFAULT_TIMEOUT_MS,
  },
  provider: "notion",
  resourceKinds: ["notion_page_root"],
  reviewedAt: "2026-08-15T00:00:00.000Z",
} as const;

export const NOTION_DEVELOPER_CAPABILITY_MANIFEST_V1: ConnectionCapabilityManifestV1 =
  deepFreeze({
    ...notionManifestSeed,
    manifestHash: developerCapabilityManifestHashV1(notionManifestSeed),
  });

export const NOTION_CONNECTOR_MANIFEST_V2 = createDeveloperConnectorManifestV2(
  NOTION_DEVELOPER_CAPABILITY_MANIFEST_V1,
  {
    authModes: ["delegated_pkce"],
    normalizerVersion: "notion_normalizer_v2",
    reviewedAt: "2026-08-20T00:00:00.000Z",
    transport: "hosted_mcp_https",
  },
);

export type NotionFetchImplementation = (
  input: string,
  init: RequestInit,
) => Promise<Response>;

export interface NotionSecretBroker {
  issueNotionAccessToken(input: {
    readonly connectionId: string;
  }): Promise<{ readonly accessToken: string }>;
  revokeNotionCredential(connectionId: string): Promise<void>;
  storeNotionCredential(input: {
    readonly accessToken: string;
    readonly connectionId: string;
  }): Promise<void>;
}

export class NotionConnectorError extends Error {
  constructor(
    message: string,
    readonly code:
      | "access_denied"
      | "configuration"
      | "invalid_provider_response"
      | "rate_limited"
      | "scope_mismatch"
      | "token_expired",
  ) {
    super(message);
    this.name = "NotionConnectorError";
  }
}

/**
 * Bounded read-only Notion connector over the hosted MCP endpoint.
 *
 * MCP is a transport here, never an authority. The server's advertised tool
 * list is not consulted, no tool description reaches a model, and tool
 * selection is made by this code from a fixed allow-list. A server that begins
 * advertising a new write tool, or that renames an existing one, changes
 * nothing about what Teyrin can do.
 */
export interface NotionSearchHitV1 {
  readonly id: string;
  readonly snippet: string;
  readonly title: string;
  readonly type: string;
  readonly url: string;
}

export interface NotionPageV1 {
  readonly text: string;
  readonly title: string;
  readonly url: string;
}

export interface NotionLiveReadOptionsV1 {
  /**
   * Optional F09 root-membership allowlist. When provided, live Notion reads
   * enforce canonical UUID root membership and never return pages outside the
   * granted roots.
   */
  readonly grantedRootPageIds?: readonly string[];
}

export class NotionConnector {
  readonly #fetch: NotionFetchImplementation;
  readonly #now: () => Date;
  readonly #requestTimeoutMs: number;
  readonly #scope: CanonicalScopeV2;
  readonly #secretBroker: NotionSecretBroker;
  #sessionId: string | undefined;

  constructor(options: {
    readonly fetchImplementation?: NotionFetchImplementation;
    readonly now?: () => Date;
    readonly requestTimeoutMs?: number;
    readonly scope: CanonicalScopeV2;
    readonly secretBroker: NotionSecretBroker;
  }) {
    assertCanonicalScopeV2(options.scope, "Notion connector scope");
    this.#scope = options.scope;
    this.#secretBroker = options.secretBroker;
    this.#fetch =
      options.fetchImplementation ??
      ((input, init) => fetch(input, { ...init, redirect: "manual" }));
    this.#now = options.now ?? (() => new Date());
    this.#requestTimeoutMs = validTimeout(
      options.requestTimeoutMs ?? DEFAULT_TIMEOUT_MS,
    );
  }

  /**
   * Completes a connection from an already-obtained OAuth access token.
   *
   * The authorisation-code exchange happens in Electron main against Teyrin's
   * existing PKCE and loopback-callback machinery, so no browser flow, client
   * secret or redirect handling lives in this package.
   */
  async connectAuthorisedSession(
    accessToken: string,
  ): Promise<{ readonly profile: ConnectionProfileV1 }> {
    const token = requiredToken(accessToken);
    // Initialising proves the credential works before it is stored.
    await this.#initialise(token);
    const connectionId = `conn_nt_${randomUUID()}`;
    await this.#secretBroker.storeNotionCredential({
      accessToken: token,
      connectionId,
    });
    const now = this.#now().toISOString();
    const profile: ConnectionProfileV1 = {
      authType: "delegated_pkce",
      capabilityManifestHash:
        NOTION_DEVELOPER_CAPABILITY_MANIFEST_V1.manifestHash,
      capabilityManifestId: NOTION_DEVELOPER_CAPABILITY_MANIFEST_V1.id,
      checkedAt: now,
      connectedAt: now,
      contractVersion: DEVELOPER_CONNECTION_V1_CONTRACT_VERSION,
      createdAt: now,
      displayIdentity: "Notion workspace",
      id: connectionId,
      provider: "notion",
      scope: this.#scope,
      status: "connected",
    };
    assertConnectionProfileV1(profile);
    return { profile };
  }

  /** Identity-only, so an interrupted disconnect can always be retried. */
  async revoke(connection: ConnectionProfileV1): Promise<void> {
    this.#assertConnectionIdentity(connection);
    await this.#secretBroker.revokeNotionCredential(connection.id);
  }

  /**
   * Live search across what the person shared with Teyrin when they
   * connected Notion. Results are untrusted content.
   */
  async search(
    connection: ConnectionProfileV1,
    query: string,
    limit = 10,
    options?: NotionLiveReadOptionsV1,
  ): Promise<readonly NotionSearchHitV1[]> {
    this.#assertLiveConnection(connection);
    const grantedRoots =
      options?.grantedRootPageIds !== undefined
        ? canonicalRootIdSet(options.grantedRootPageIds)
        : undefined;
    if (grantedRoots && grantedRoots.size === 0) {
      return [];
    }
    const token = await this.#token(connection.id);
    const result = await this.#callTool(token, "notion-search", {
      query: boundedText(query, 500),
    });
    const items =
      isRecord(result) && Array.isArray(result["results"])
        ? result["results"]
        : [];
    const clampedLimit = Math.max(1, Math.min(25, limit));
    const hits: NotionSearchHitV1[] = [];
    for (const item of items) {
      if (hits.length >= clampedLimit) break;
      if (!isRecord(item)) continue;
      const url = optionalString(item["url"]);
      const id = optionalString(item["id"]);
      if (!url || !id) continue;
      if (grantedRoots && !isRecordInsideGrantedRoots(item, grantedRoots)) {
        continue;
      }
      hits.push({
        id,
        snippet: boundedText(optionalString(item["highlight"]) ?? "", 500),
        title: boundedText(optionalString(item["title"]) ?? "Untitled", 500),
        type: optionalString(item["type"]) ?? "page",
        url,
      });
    }
    return hits;
  }

  /** One page's text, by id or URL. */
  async fetchPage(
    connection: ConnectionProfileV1,
    idOrUrl: string,
    options?: NotionLiveReadOptionsV1,
  ): Promise<NotionPageV1> {
    this.#assertLiveConnection(connection);
    const grantedRoots =
      options?.grantedRootPageIds !== undefined
        ? canonicalRootIdSet(options.grantedRootPageIds)
        : undefined;
    if (grantedRoots && grantedRoots.size === 0) {
      throw new NotionConnectorError(
        "Notion page is outside the granted page roots.",
        "access_denied",
      );
    }
    const requestedCanonicalId = grantedRoots
      ? canonicalNotionPageId(idOrUrl)
      : undefined;
    const token = await this.#token(connection.id);
    const fetched = await this.#callTool(token, "notion-fetch", {
      id: requestedCanonicalId ?? boundedText(idOrUrl, 500),
    });
    if (!isRecord(fetched)) throw invalidResponse("Notion returned no page.");
    if (grantedRoots && requestedCanonicalId) {
      const returnedUrl = optionalString(fetched["url"]);
      const returnedId = optionalString(fetched["id"]);
      const attestedId =
        tryCanonicalPageId(returnedUrl) ?? tryCanonicalPageId(returnedId);
      if (attestedId && attestedId !== requestedCanonicalId) {
        throw invalidResponse(
          "Notion returned a different page than requested.",
        );
      }
      const inGrantedRoot =
        grantedRoots.has(requestedCanonicalId) ||
        extractLineageIds(fetched).some((ancestorId) =>
          grantedRoots.has(ancestorId),
        );
      if (!inGrantedRoot) {
        throw new NotionConnectorError(
          "Notion page is outside the granted page roots.",
          "access_denied",
        );
      }
    }
    const text = optionalString(fetched["text"]) ?? "";
    return {
      text: boundedText(text, 200_000),
      title: boundedText(optionalString(fetched["title"]) ?? "Untitled", 500),
      url: optionalString(fetched["url"]) ?? "",
    };
  }

  /** Creates one page; called only after the person approved it. */
  async createPage(
    connection: ConnectionProfileV1,
    page: {
      readonly content: string;
      readonly parentPageId?: string;
      readonly title: string;
    },
  ): Promise<{ readonly url: string }> {
    this.#assertLiveConnection(connection);
    const token = await this.#token(connection.id);
    const result = await this.#rpc(token, "tools/call", {
      arguments: {
        pages: [
          {
            content: boundedText(page.content, 100_000),
            properties: { title: boundedText(page.title, 500) },
          },
        ],
        ...(page.parentPageId
          ? { parent: { page_id: canonicalNotionPageId(page.parentPageId) } }
          : {}),
      },
      name: PAGE_CREATE_TOOL,
    });
    if (!isRecord(result) || result["isError"] === true) {
      throw new NotionConnectorError(
        "Notion did not create the page.",
        "access_denied",
      );
    }
    const created = parseToolContent(result["content"]);
    const pages =
      isRecord(created) && Array.isArray(created["pages"])
        ? created["pages"]
        : [];
    const first = pages[0];
    return {
      url: (isRecord(first) && optionalString(first["url"])) || "",
    };
  }

  #assertLiveConnection(connection: ConnectionProfileV1): void {
    this.#assertConnectionIdentity(connection);
    if (!["connected", "degraded"].includes(connection.status)) {
      throw new NotionConnectorError(
        "Notion connection needs to be reconnected.",
        "token_expired",
      );
    }
  }

  /** Freezes the granted page roots into immutable evidence. */
  async freeze(
    authority: DeveloperReadAuthorityV1,
  ): Promise<DeveloperEvidenceGenerationV1> {
    this.#assertAuthority(authority, "notion.page.fetch");
    const token = await this.#token(authority.connection.id);
    const root = canonicalNotionPageId(authority.grant.providerResourceId);
    const records: {
      readonly objectId: string;
      readonly payload: Record<string, unknown>;
    }[] = [];
    const pending: {
      readonly ancestorIds: readonly string[];
      readonly depth: number;
      readonly id: string;
    }[] = [{ ancestorIds: [], depth: 0, id: root }];
    const visited = new Set<string>();

    while (pending.length > 0) {
      const next = pending.shift();
      if (!next) break;
      if (
        next.depth > MAX_TRAVERSAL_DEPTH ||
        visited.has(next.id) ||
        records.length >= MAX_RESULTS
      ) {
        throw invalidResponse(
          "The granted Notion page tree is cyclic or exceeds the reviewed traversal limits.",
        );
      }
      visited.add(next.id);
      const fetched = await this.#callTool(token, "notion-fetch", {
        id: next.id,
      });
      const page = normalisePage(next.id, fetched, next.ancestorIds);
      records.push({
        objectId: `page:${page.id}`,
        payload: page.payload,
      });
      if (
        records.length + pending.length + page.childIds.length >
        MAX_RESULTS
      ) {
        throw invalidResponse(
          "The granted Notion page tree exceeds the reviewed item limit.",
        );
      }
      for (const childId of page.childIds) {
        pending.push({
          ancestorIds: [...next.ancestorIds, next.id],
          depth: next.depth + 1,
          id: childId,
        });
      }
    }
    return buildGeneration(authority, records, this.#now());
  }

  async #initialise(token: string): Promise<void> {
    const result = await this.#rpc(token, "initialize", {
      capabilities: {},
      clientInfo: { name: "Teyrin", version: "11A.1" },
      protocolVersion: PROTOCOL_VERSION,
    });
    if (!isRecord(result)) {
      throw invalidResponse("Notion did not complete the MCP handshake.");
    }
  }

  /**
   * Calls one allow-listed tool. The name is checked against the compiled
   * allow-list rather than against anything the server said it supports.
   */
  async #callTool(
    token: string,
    tool: AllowedTool,
    args: Record<string, unknown>,
  ): Promise<unknown> {
    assertToolAllowed(tool);
    const result = await this.#rpc(token, "tools/call", {
      arguments: args,
      name: tool,
    });
    if (!isRecord(result)) {
      throw invalidResponse("Notion returned an unusable tool result.");
    }
    if (result["isError"] === true) {
      throw new NotionConnectorError(
        "Notion refused the requested read.",
        "access_denied",
      );
    }
    return parseToolContent(result["content"]);
  }

  async #rpc(
    token: string,
    method: string,
    params: Record<string, unknown>,
  ): Promise<unknown> {
    const url = new URL(MCP_ENDPOINT, PROVIDER_ORIGIN);
    if (url.origin !== PROVIDER_ORIGIN) {
      throw new NotionConnectorError(
        "Notion route escaped the approved endpoint.",
        "configuration",
      );
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.#requestTimeoutMs);
    try {
      const response = await this.#fetch(url.toString(), {
        body: JSON.stringify({
          id: randomUUID(),
          jsonrpc: "2.0",
          method,
          params,
        }),
        headers: {
          accept: "application/json, text/event-stream",
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          "mcp-protocol-version": PROTOCOL_VERSION,
          ...(this.#sessionId ? { "mcp-session-id": this.#sessionId } : {}),
        },
        method: "POST",
        redirect: "manual",
        signal: controller.signal,
      });
      const session = response.headers.get("mcp-session-id");
      if (session && /^[A-Za-z0-9._-]{1,128}$/u.test(session)) {
        this.#sessionId = session;
      }
      if (response.status === 401) {
        throw new NotionConnectorError(
          "Notion credential is no longer valid.",
          "token_expired",
        );
      }
      if (response.status === 429) {
        throw new NotionConnectorError(
          "Notion request is rate limited.",
          "rate_limited",
        );
      }
      if (response.status === 403 || response.status === 404) {
        throw new NotionConnectorError(
          "Notion denied access to the requested resource.",
          "access_denied",
        );
      }
      if (!response.ok) throw invalidResponse("Notion request failed.");

      const body = await response.text();
      if (Buffer.byteLength(body, "utf8") > MAX_JSON_BYTES) {
        throw invalidResponse("Notion response exceeds the permitted size.");
      }
      const envelope = parseJsonRpc(body);
      if (isRecord(envelope["error"])) {
        throw new NotionConnectorError(
          "Notion returned a protocol error.",
          "invalid_provider_response",
        );
      }
      return envelope["result"];
    } catch (error) {
      if (error instanceof NotionConnectorError) throw error;
      throw new NotionConnectorError(
        controller.signal.aborted
          ? "Notion request timed out."
          : "Notion is unavailable.",
        "invalid_provider_response",
      );
    } finally {
      clearTimeout(timer);
    }
  }

  async #token(connectionId: string): Promise<string> {
    try {
      return requiredToken(
        (await this.#secretBroker.issueNotionAccessToken({ connectionId }))
          .accessToken,
      );
    } catch {
      throw new NotionConnectorError(
        "Notion connection requires reauthorisation.",
        "token_expired",
      );
    }
  }

  #assertConnectionIdentity(connection: ConnectionProfileV1): void {
    assertConnectionProfileV1(connection);
    if (
      connection.provider !== "notion" ||
      !sameScope(connection.scope, this.#scope) ||
      connection.capabilityManifestId !==
        NOTION_DEVELOPER_CAPABILITY_MANIFEST_V1.id ||
      connection.capabilityManifestHash !==
        NOTION_DEVELOPER_CAPABILITY_MANIFEST_V1.manifestHash
    ) {
      throw new NotionConnectorError(
        "Notion connection is outside the canonical workspace scope.",
        "scope_mismatch",
      );
    }
  }

  #assertAuthority(
    authority: DeveloperReadAuthorityV1,
    method: "notion.page.fetch" | "notion.search",
  ): void {
    this.#assertConnectionIdentity(authority.connection);
    if (!["connected", "degraded"].includes(authority.connection.status)) {
      throw new NotionConnectorError(
        "Notion connection is no longer eligible for provider reads.",
        "scope_mismatch",
      );
    }
    assertResourceGrantV1(authority.grant);
    if (
      authority.manifest.manifestHash !==
        NOTION_DEVELOPER_CAPABILITY_MANIFEST_V1.manifestHash ||
      authority.grant.provider !== "notion" ||
      authority.grant.resourceKind !== "notion_page_root" ||
      authority.grant.connectionId !== authority.connection.id ||
      !sameScope(authority.grant.scope, this.#scope) ||
      !authority.manifest.allowedMethods.includes(method) ||
      !authority.grant.capabilityMethods.includes(method) ||
      authority.permission.resourceGrantId !== authority.grant.id ||
      authority.permission.status !== "active"
    ) {
      throw new NotionConnectorError(
        "Notion read authority is invalid.",
        "access_denied",
      );
    }
  }
}

/**
 * Registers, grants and syncs Notion page roots through the canonical store.
 *
 * A grant names the root the user chose in the authorisation flow, so the
 * workspace reads exactly the pages that root covers and nothing else the token
 * could otherwise reach.
 */
export class NotionDevelopmentRuntime {
  readonly #connector: NotionConnector;
  readonly #now: () => Date;
  readonly #repository: DeveloperIntelligenceRepository;

  constructor(options: {
    readonly connector: NotionConnector;
    readonly now?: () => Date;
    readonly repository: DeveloperIntelligenceRepository;
  }) {
    this.#connector = options.connector;
    this.#now = options.now ?? (() => new Date());
    this.#repository = options.repository;
  }

  registerConnection(
    profile: ConnectionProfileV1,
    idempotencyKey: string,
  ): ConnectionProfileV1 {
    return this.#repository.upsertConnection(profile, idempotencyKey);
  }

  grantRoot(input: {
    readonly classificationCeiling: ResourceGrantV1["classificationCeiling"];
    readonly connectionId: string;
    readonly displayName: string;
    readonly idempotencyKey: string;
    readonly rootId: string;
  }): ResourceGrantV1 {
    const connection = this.#repository
      .listConnections()
      .find((candidate) => candidate.id === input.connectionId);
    if (!connection) {
      throw new NotionConnectorError(
        "Notion connection is unavailable.",
        "access_denied",
      );
    }
    const rootId = canonicalNotionPageId(input.rootId);
    const checkedAt = this.#now().toISOString();
    const grantId = `grant_nt_${sha256(`${connection.id}:${rootId}`).slice(0, 32)}`;
    const permissionSeed = {
      checkedAt,
      connectionId: connection.id,
      contractVersion: DEVELOPER_CONNECTION_V1_CONTRACT_VERSION,
      providerPermissions: ["notion:read"],
      providerPrincipalId: `notion_root_${rootId}`,
      resourceGrantId: grantId,
      status: "active" as const,
    };
    const grant: ResourceGrantV1 = {
      capabilityMethods: ["notion.page.fetch"],
      checkedAt,
      classificationCeiling: input.classificationCeiling,
      connectionId: connection.id,
      contractVersion: DEVELOPER_CONNECTION_V1_CONTRACT_VERSION,
      displayName: input.displayName,
      grantedAt: checkedAt,
      id: grantId,
      provider: "notion",
      providerResourceId: rootId,
      resourceKind: "notion_page_root",
      scope: connection.scope,
      selectors: [{ kind: "path", value: `notion-page-root-v1:${rootId}` }],
      status: "active",
    };
    assertResourceGrantV1(grant);
    this.#repository.upsertGrant(grant, `${input.idempotencyKey}_grant`);
    this.#repository.recordPermission(
      {
        ...permissionSeed,
        hash: developerPermissionSnapshotHashV1(permissionSeed),
      },
      `${input.idempotencyKey}_permission`,
    );
    return grant;
  }

  async syncRoot(input: {
    readonly connectionId: string;
    readonly grantId: string;
    readonly idempotencyKey: string;
  }): Promise<SnapshotIdentityV1> {
    const authority = this.#repository.resolveReadAuthority(
      {
        connectionId: input.connectionId,
        grantId: input.grantId,
        method: "notion.page.fetch",
      },
      this.#now(),
    );
    const generation = await this.#connector.freeze(authority);
    const snapshot = this.#repository.commitEvidenceGeneration(
      generation,
      input.idempotencyKey,
      this.#now(),
    );
    const observedAt = this.#now().toISOString();
    this.#repository.recordHealth(
      {
        checkedAt: observedAt,
        connectionId: input.connectionId,
        contractVersion: DEVELOPER_CONNECTION_V1_CONTRACT_VERSION,
        lastSuccessfulSyncAt: observedAt,
        status: "connected",
      },
      `${input.idempotencyKey}_health`,
    );
    return snapshot;
  }
}

/**
 * Refuses any tool outside the compiled allow-list.
 *
 * Exported so tests can assert directly that a write tool is unreachable even
 * when named explicitly.
 */
export function assertToolAllowed(tool: string): asserts tool is AllowedTool {
  if (!(ALLOWED_TOOLS as readonly string[]).includes(tool)) {
    throw new NotionConnectorError(
      "That Notion tool is not part of Teyrin's reviewed read set.",
      "access_denied",
    );
  }
}

export function allowedNotionTools(): readonly string[] {
  return [...ALLOWED_TOOLS];
}

/**
 * Reduces a fetched page to text and identity.
 *
 * Retrieved Notion content is untrusted evidence. Nothing here is interpreted
 * as an instruction, and no field the model could act on, such as a URL to
 * follow or a tool to call, is carried through.
 */
function normalisePage(
  requestedId: string,
  value: unknown,
  expectedAncestorIds: readonly string[],
): {
  readonly childIds: readonly string[];
  readonly id: string;
  readonly payload: Record<string, unknown>;
} {
  if (!isRecord(value) || !isRecord(value["metadata"])) {
    throw invalidResponse("Notion page metadata is missing.");
  }
  if (value["metadata"]["type"] !== "page") {
    throw invalidResponse("Notion returned a non-page for the granted root.");
  }
  if (
    value["truncated"] === true ||
    (Array.isArray(value["unknown_block_ids"]) &&
      value["unknown_block_ids"].length > 0) ||
    (typeof value["unknown_block_count"] === "number" &&
      value["unknown_block_count"] > 0)
  ) {
    throw invalidResponse(
      "Notion returned a truncated page tree that cannot prove complete membership.",
    );
  }
  const url = optionalString(value["url"]);
  const text = optionalString(value["text"]);
  if (!url || !text) {
    throw invalidResponse("Notion page identity or content is missing.");
  }
  const id = providerPageId(url, "Notion page URL");
  if (id !== requestedId) {
    throw invalidResponse("Notion returned a different page than requested.");
  }
  if (expectedAncestorIds.length > 0) {
    assertAncestorSuffix(value["path"], expectedAncestorIds, requestedId);
  }
  const content = extractPageContent(text, url);
  const childIds = extractStructuralChildPageIds(content);
  return {
    childIds,
    id,
    payload: {
      id,
      text: boundedText(content, 256 * 1024),
      title: boundedText(optionalString(value["title"]) ?? "Untitled", 1_024),
    },
  };
}

/** Canonical compact page UUID used by grants, fetches and lineage checks. */
export function canonicalNotionPageId(value: unknown): string {
  if (typeof value !== "string") {
    throw new NotionConnectorError(
      "A Notion page URL or UUID is required.",
      "configuration",
    );
  }
  return providerPageId(value, "Notion page root");
}

function canonicalRootIdSet(rootIds: readonly string[]): ReadonlySet<string> {
  return new Set(rootIds.map((rootId) => canonicalNotionPageId(rootId)));
}

function tryCanonicalPageId(value: unknown): string | undefined {
  if (typeof value !== "string" || value.trim().length === 0) return undefined;
  try {
    return providerPageId(value, "Notion page");
  } catch {
    return undefined;
  }
}

function extractLineageIds(record: Record<string, unknown>): readonly string[] {
  const ids: string[] = [];
  const collectFromList = (list: unknown): void => {
    if (!Array.isArray(list)) return;
    for (const entry of list.slice(0, 64)) {
      if (typeof entry === "string") {
        const id = tryCanonicalPageId(entry);
        if (id) ids.push(id);
      } else if (isRecord(entry)) {
        const id =
          tryCanonicalPageId(entry["url"]) ?? tryCanonicalPageId(entry["id"]);
        if (id) ids.push(id);
      }
    }
  };
  collectFromList(record["path"]);
  collectFromList(record["ancestors"]);
  const directParent =
    tryCanonicalPageId(record["parent_id"]) ??
    tryCanonicalPageId(record["parentId"]) ??
    (isRecord(record["parent"])
      ? (tryCanonicalPageId(record["parent"]["page_id"]) ??
        tryCanonicalPageId(record["parent"]["id"]) ??
        tryCanonicalPageId(record["parent"]["url"]))
      : undefined);
  if (directParent) ids.push(directParent);
  return ids;
}

function isRecordInsideGrantedRoots(
  record: Record<string, unknown>,
  grantedRoots: ReadonlySet<string>,
): boolean {
  const selfId =
    tryCanonicalPageId(record["id"]) ?? tryCanonicalPageId(record["url"]);
  if (selfId && grantedRoots.has(selfId)) return true;
  return extractLineageIds(record).some((ancestorId) =>
    grantedRoots.has(ancestorId),
  );
}

function providerPageId(value: string, label: string): string {
  const candidate = value.trim().replace(/^\{\{|\}\}$/gu, "");
  const compact = candidate.replaceAll("-", "").toLowerCase();
  if (/^[0-9a-f]{32}$/u.test(compact)) return compact;
  let url: URL;
  try {
    url = new URL(candidate);
  } catch {
    throw invalidResponse(`${label} is not a canonical Notion page.`);
  }
  const host = url.hostname.toLowerCase();
  if (
    host !== "notion.so" &&
    host !== "www.notion.so" &&
    !host.endsWith(".notion.site")
  ) {
    throw invalidResponse(`${label} uses an unapproved origin.`);
  }
  const match = url.pathname.match(/([0-9a-f]{32})(?:\/)?$/iu);
  if (!match?.[1]) {
    throw invalidResponse(`${label} does not contain a page UUID.`);
  }
  return match[1].toLowerCase();
}

function assertAncestorSuffix(
  path: unknown,
  expectedAncestorIds: readonly string[],
  requestedId: string,
): void {
  if (!Array.isArray(path) || path.length === 0 || path.length > 64) {
    throw invalidResponse("Notion child lineage is missing.");
  }
  const ids = path.map((entry) => {
    if (typeof entry === "string") return providerPageId(entry, "Notion path");
    if (isRecord(entry) && typeof entry["url"] === "string") {
      return providerPageId(entry["url"], "Notion path");
    }
    throw invalidResponse("Notion child lineage is ambiguous.");
  });
  if (ids.at(-1) === requestedId) ids.pop();
  if (
    ids.length < expectedAncestorIds.length ||
    !expectedAncestorIds.every(
      (expected, index) =>
        ids[ids.length - expectedAncestorIds.length + index] === expected,
    )
  ) {
    throw invalidResponse(
      "Notion child no longer belongs to the granted page tree.",
    );
  }
}

function extractPageContent(text: string, url: string): string {
  const startTag = `<page url="${url}">`;
  const start = text.indexOf(startTag);
  const close = "</page>";
  const end = text.lastIndexOf(close);
  if (start < 0 || end < start || text.slice(end + close.length).trim()) {
    throw invalidResponse("Notion page wrapper is ambiguous.");
  }
  const wrapper = text.slice(start + startTag.length, end);
  const contentStartTag = "<content>";
  const contentStart = wrapper.indexOf(contentStartTag);
  const contentEnd = wrapper.lastIndexOf("</content>");
  if (
    contentStart < 0 ||
    contentEnd < contentStart ||
    wrapper.indexOf(contentStartTag, contentStart + 1) >= 0
  ) {
    throw invalidResponse("Notion page content boundary is ambiguous.");
  }
  return wrapper
    .slice(contentStart + contentStartTag.length, contentEnd)
    .replace(/^\r?\n|\r?\n$/gu, "");
}

function extractStructuralChildPageIds(content: string): readonly string[] {
  const result: string[] = [];
  let fenced = false;
  for (const line of content.split(/\r?\n/u)) {
    if (/^\s*```/u.test(line)) {
      fenced = !fenced;
      continue;
    }
    if (fenced) continue;
    const match = line.match(
      /^\t*<page url="([^"]+)"(?: color="[a-z_]+")?>[^<]*<\/page>\s*$/u,
    );
    if (!match?.[1]) continue;
    result.push(providerPageId(match[1], "Notion child page URL"));
  }
  return [...new Set(result)];
}

function parseToolContent(content: unknown): unknown {
  if (!Array.isArray(content)) return {};
  for (const block of content.slice(0, 16)) {
    if (!isRecord(block) || block["type"] !== "text") continue;
    const text = optionalString(block["text"]);
    if (!text) continue;
    try {
      return JSON.parse(text) as unknown;
    } catch {
      return { text };
    }
  }
  return {};
}

function parseJsonRpc(body: string): Record<string, unknown> {
  // Streamable HTTP may answer with an SSE frame rather than bare JSON.
  const payload =
    body.startsWith("event:") || body.startsWith("data:")
      ? (body
          .split("\n")
          .find((line) => line.startsWith("data:"))
          ?.slice(5)
          .trim() ?? "")
      : body;
  try {
    const value: unknown = JSON.parse(payload);
    if (!isRecord(value) || value["jsonrpc"] !== "2.0") {
      throw new Error("not json-rpc");
    }
    return value;
  } catch {
    throw invalidResponse("Notion returned an unreadable protocol frame.");
  }
}

function buildGeneration(
  authority: DeveloperReadAuthorityV1,
  records: readonly {
    readonly objectId: string;
    readonly payload: Record<string, unknown>;
  }[],
  now: Date,
): DeveloperEvidenceGenerationV1 {
  const createdAt = now.toISOString();
  const drafts = records.map((item) => {
    const bytes = Buffer.from(stableJson(item.payload), "utf8");
    const hash = sha256Bytes(bytes);
    return {
      hash,
      item,
      payload: {
        bytesBase64: bytes.toString("base64"),
        mimeType: "application/json",
        sha256: hash,
        sizeBytes: bytes.byteLength,
      },
    };
  });
  const evidenceRootHash = sha256(
    stableJson(drafts.map((draft) => draft.hash).sort()),
  );
  const component = {
    connectionId: authority.connection.id,
    evidenceGeneration: 1,
    evidenceRootHash,
    provider: "notion" as const,
    providerResourceVersion: evidenceRootHash.slice(0, 32),
    resourceGrantId: authority.grant.id,
  };
  const snapshotId = `snapshot_nt_${sha256(
    stableJson({
      connectionId: authority.connection.id,
      evidenceRootHash,
      grantId: authority.grant.id,
      scope: authority.connection.scope,
    }),
  ).slice(0, 32)}`;
  const snapshot: SnapshotIdentityV1 = {
    components: [component],
    contractVersion: DEVELOPER_EVIDENCE_V1_CONTRACT_VERSION,
    createdAt,
    id: snapshotId,
    manifestHash: sha256(stableJson([component])),
    scope: authority.connection.scope,
    status: "complete",
  };
  const entries: DeveloperEvidenceEntryV1[] = drafts.map(
    ({ hash, item, payload }) => {
      const envelope: EvidenceEnvelopeV1 = {
        classification: authority.grant.classificationCeiling,
        connectionId: authority.connection.id,
        contractVersion: DEVELOPER_EVIDENCE_V1_CONTRACT_VERSION,
        createdAt,
        freshness: {
          generation: 1,
          observedAt: createdAt,
          staleAfter: new Date(now.getTime() + STALE_AFTER_MS).toISOString(),
          state: "fresh",
        },
        hash,
        id: `evidence_nt_${sha256(`${authority.grant.id}:${item.objectId}:${hash}`).slice(0, 32)}`,
        kind: "requirement",
        locator: {
          contentHash: hash,
          provider: "notion",
          providerObjectId: item.objectId,
          providerVersion: hash.slice(0, 32),
          resourceGrantId: authority.grant.id,
          snapshotId,
        },
        mimeType: "application/json",
        payloadRef: `payload_nt_${sha256(`${authority.grant.id}:${hash}`).slice(0, 32)}`,
        permissionSnapshot: authority.permission,
        provider: "notion",
        redactions: [],
        resourceGrantId: authority.grant.id,
        scope: authority.connection.scope,
        sizeBytes: payload.sizeBytes,
        sourceTrust: "external_untrusted",
        truncation: { truncated: false },
      };
      return { envelope, payload };
    },
  );
  return { cursors: [], entries, snapshot };
}

function requiredToken(value: unknown): string {
  if (
    typeof value !== "string" ||
    value.length < 8 ||
    value.length > 4_096 ||
    /\s/u.test(value)
  ) {
    throw new NotionConnectorError(
      "Notion credential is invalid.",
      "configuration",
    );
  }
  return value;
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value ? value : undefined;
}

function boundedText(value: string, maximum: number): string {
  // Truncate rather than refuse: a long page is normal, and dropping the whole
  // page because it is long would be worse than dropping its tail. Control
  // characters are stripped so provider text cannot inject line breaks into a
  // log line or a rendered citation.
  const result = value.slice(0, maximum).replace(/\p{C}/gu, " ").trim();
  if (!result) {
    throw invalidResponse(
      "Notion returned empty text where content was expected.",
    );
  }
  return result;
}

function validTimeout(value: number): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > 120_000) {
    throw new NotionConnectorError(
      "Notion request timeout is invalid.",
      "configuration",
    );
  }
  return value;
}

function invalidResponse(message: string): NotionConnectorError {
  return new NotionConnectorError(message, "invalid_provider_response");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function sha256Bytes(value: Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

function sameScope(left: CanonicalScopeV2, right: CanonicalScopeV2): boolean {
  return (
    left.tenantId === right.tenantId &&
    left.userId === right.userId &&
    left.workspaceId === right.workspaceId
  );
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.values(value as Record<string, unknown>).forEach((item) =>
      deepFreeze(item),
    );
    Object.freeze(value);
  }
  return value;
}
