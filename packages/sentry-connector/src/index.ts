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
  type ConnectorPermissionSnapshotV1,
  type DeveloperConnectorHealthV1,
  type DeveloperEvidenceKindV1,
  type EvidenceEnvelopeV1,
  type EvidenceTruncationV1,
  type ResourceGrantV1,
  type SnapshotIdentityV1,
} from "@teyrin/contracts";
import {
  DeveloperIntelligenceError,
  createDeveloperConnectorManifestV2,
  developerCapabilityManifestHashV1,
  developerPermissionSnapshotHashV1,
  type DeveloperEvidenceEntryV1,
  type DeveloperEvidenceGenerationV1,
  type DeveloperIntelligenceRepository,
  type DeveloperReadAuthorityV1,
} from "@teyrin/developer-intelligence";
import { stableJson } from "@teyrin/local-state";

const PROVIDER_ORIGIN = "https://sentry.io";
const MAX_JSON_BYTES = 4 * 1024 * 1024;
const MAX_ISSUES = 100;
const MAX_RELEASES = 50;
const MAX_EVENT_SAMPLES = 5;
const DEFAULT_TIMEOUT_MS = 30_000;
const STALE_AFTER_MS = 30 * 60 * 1_000;

const sentryManifestSeed = {
  allowedMethods: [
    "sentry.events.sample",
    "sentry.issues.read",
    "sentry.releases.read",
    "sentry.traces.summary",
  ],
  contractVersion: DEVELOPER_CONNECTION_V1_CONTRACT_VERSION,
  dataClasses: ["issue_metadata", "runtime_summary"],
  deniedCapabilities: [
    "arbitrary.command",
    "secret.read",
    "sentry.autofix",
    "sentry.issue.mutate",
    "sentry.pull_request.create",
  ],
  id: "manifest_sentry_read_v1",
  limits: {
    maxItemsPerRequest: MAX_ISSUES,
    maxResponseBytes: MAX_JSON_BYTES,
    timeoutMs: DEFAULT_TIMEOUT_MS,
  },
  provider: "sentry",
  resourceKinds: ["sentry_project"],
  reviewedAt: "2026-08-15T00:00:00.000Z",
} as const;

export const SENTRY_DEVELOPER_CAPABILITY_MANIFEST_V1: ConnectionCapabilityManifestV1 =
  deepFreeze({
    ...sentryManifestSeed,
    manifestHash: developerCapabilityManifestHashV1(sentryManifestSeed),
  });

export const SENTRY_CONNECTOR_MANIFEST_V2 = createDeveloperConnectorManifestV2(
  SENTRY_DEVELOPER_CAPABILITY_MANIFEST_V1,
  {
    authModes: ["personal_token"],
    normalizerVersion: "sentry_normalizer_v2",
    reviewedAt: "2026-08-20T00:00:00.000Z",
    transport: "fixed_https",
  },
);

export type SentryFetchImplementation = (
  input: string,
  init: RequestInit,
) => Promise<Response>;

export interface SentrySecretBroker {
  issueSentryAccessToken(input: {
    readonly connectionId: string;
    readonly organisationSlug: string;
  }): Promise<{ readonly accessToken: string }>;
  revokeSentryCredential(connectionId: string): Promise<void>;
  storeSentryCredential(input: {
    readonly accessToken: string;
    readonly connectionId: string;
    readonly organisationSlug: string;
  }): Promise<void>;
}

export interface SentryProjectDescriptorV1 {
  readonly displayName: string;
  readonly organisationSlug: string;
  readonly platform: string;
  readonly projectSlug: string;
  readonly providerProjectId: string;
}

export interface SentryConnectionResultV1 {
  readonly profile: ConnectionProfileV1;
  readonly providerPermissions: readonly string[];
}

export class SentryConnectorError extends Error {
  constructor(
    message: string,
    readonly code:
      | "access_denied"
      | "configuration"
      | "invalid_provider_response"
      | "rate_limited"
      | "scope_mismatch"
      | "token_expired",
    readonly retryAt?: string,
  ) {
    super(message);
    this.name = "SentryConnectorError";
  }
}

interface SentryRecord {
  readonly kind: DeveloperEvidenceKindV1;
  readonly objectId: string;
  readonly payload: unknown;
  readonly providerVersion: string;
  readonly redactions: number;
  readonly truncation: EvidenceTruncationV1;
}

/**
 * Bounded read-only Sentry connector.
 *
 * Runtime telemetry is the most sensitive evidence Teyrin reads: an event can
 * carry request bodies, headers, cookies and user records. Nothing is stored
 * that is not needed to diagnose a failure, and the projection is an allow-list
 * of known-safe fields rather than a deny-list of dangerous ones, so a field
 * Sentry adds later cannot leak by default.
 */
export class SentryConnector {
  readonly #fetch: SentryFetchImplementation;
  readonly #now: () => Date;
  readonly #requestTimeoutMs: number;
  readonly #scope: CanonicalScopeV2;
  readonly #secretBroker: SentrySecretBroker;

  constructor(options: {
    readonly fetchImplementation?: SentryFetchImplementation;
    readonly now?: () => Date;
    readonly requestTimeoutMs?: number;
    readonly scope: CanonicalScopeV2;
    readonly secretBroker: SentrySecretBroker;
  }) {
    assertCanonicalScopeV2(options.scope, "Sentry connector scope");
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

  /** Stores the token only after it proves it can read the organisation. */
  async connectPersonalToken(
    accessToken: string,
    organisationSlug: string,
  ): Promise<SentryConnectionResultV1> {
    const token = requiredToken(accessToken);
    const slug = assertSlug(organisationSlug, "Sentry organisation");
    const organisation = await this.#request(
      `/api/0/organizations/${slug}/`,
      token,
    );
    const record = asRecord(organisation, "Sentry organisation");
    if (
      assertSlug(requiredString(record, "slug"), "Sentry organisation") !== slug
    ) {
      throw invalidResponse("Sentry organisation response escaped its slug.");
    }
    const connectionId = `conn_sn_${randomUUID()}`;
    await this.#secretBroker.storeSentryCredential({
      accessToken: token,
      connectionId,
      organisationSlug: slug,
    });
    const now = this.#now().toISOString();
    const connection: ConnectionProfileV1 = {
      authType: "personal_token",
      capabilityManifestHash:
        SENTRY_DEVELOPER_CAPABILITY_MANIFEST_V1.manifestHash,
      capabilityManifestId: SENTRY_DEVELOPER_CAPABILITY_MANIFEST_V1.id,
      checkedAt: now,
      connectedAt: now,
      contractVersion: DEVELOPER_CONNECTION_V1_CONTRACT_VERSION,
      createdAt: now,
      displayIdentity: boundedText(requiredString(record, "name"), 240, "name"),
      id: connectionId,
      provider: "sentry",
      scope: this.#scope,
      status: "connected",
    };
    assertConnectionProfileV1(connection);
    return {
      profile: connection,
      providerPermissions: ["organisation:read", "project:read"],
    };
  }

  /** Identity-only, so an interrupted disconnect can always be retried. */
  async revoke(connection: ConnectionProfileV1): Promise<void> {
    this.#assertConnectionIdentity(connection);
    await this.#secretBroker.revokeSentryCredential(connection.id);
  }

  async listProjects(
    connection: ConnectionProfileV1,
    organisationSlug: string,
  ): Promise<readonly SentryProjectDescriptorV1[]> {
    this.#assertConnection(connection);
    const slug = assertSlug(organisationSlug, "Sentry organisation");
    const token = await this.#token(connection.id, slug);
    const value = await this.#request(
      `/api/0/organizations/${slug}/projects/`,
      token,
    );
    if (!Array.isArray(value) || value.length > 500) {
      throw invalidResponse("Sentry project list is invalid.");
    }
    return value.map((item) => projectDescriptor(item, slug));
  }

  async inspectProject(
    connection: ConnectionProfileV1,
    organisationSlug: string,
    projectSlug: string,
  ): Promise<{
    readonly descriptor: SentryProjectDescriptorV1;
    readonly permission: ConnectorPermissionSnapshotV1;
  }> {
    this.#assertConnection(connection);
    const organisation = assertSlug(organisationSlug, "Sentry organisation");
    const project = assertSlug(projectSlug, "Sentry project");
    const token = await this.#token(connection.id, organisation);
    const value = await this.#request(
      `/api/0/projects/${organisation}/${project}/`,
      token,
    );
    const descriptor = projectDescriptor(value, organisation);
    if (descriptor.projectSlug !== project) {
      throw invalidResponse("Sentry project response escaped its slug.");
    }
    const seed = {
      checkedAt: this.#now().toISOString(),
      connectionId: connection.id,
      contractVersion: DEVELOPER_CONNECTION_V1_CONTRACT_VERSION,
      providerPermissions: ["project:read", "event:read"],
      providerPrincipalId: `sentry_org_${organisation}`,
      resourceGrantId: sentryGrantId(connection.id, organisation, project),
      status: "active" as const,
    };
    return {
      descriptor,
      permission: { ...seed, hash: developerPermissionSnapshotHashV1(seed) },
    };
  }

  /**
   * Live issue list for the chat tools, with Sentry search syntax
   * ("is:unresolved level:error"). Titles are redacted as in evidence.
   */
  async listIssues(
    connection: ConnectionProfileV1,
    organisationSlug: string,
    options: {
      readonly limit?: number;
      readonly projectSlug?: string;
      readonly query?: string;
    } = {},
  ): Promise<readonly Record<string, unknown>[]> {
    this.#assertConnection(connection);
    const organisation = assertSlug(organisationSlug, "Sentry organisation");
    const token = await this.#token(connection.id, organisation);
    const limit = Math.max(1, Math.min(MAX_ISSUES, options.limit ?? 20));
    const query = encodeURIComponent(
      (options.query ?? "is:unresolved").slice(0, 300),
    );
    const route = options.projectSlug
      ? `/api/0/projects/${organisation}/${assertSlug(options.projectSlug, "Sentry project")}/issues/?limit=${limit}&query=${query}&statsPeriod=14d`
      : `/api/0/organizations/${organisation}/issues/?limit=${limit}&query=${query}&statsPeriod=14d`;
    const value = await this.#request(route, token);
    return boundedRecordArray(value, MAX_ISSUES, "Sentry issues").map(
      (issue) => ({
        ...normaliseIssue(issue).value,
        permalink: optionalBoundedText(issue["permalink"], 512) ?? "",
        project:
          isRecord(issue["project"]) &&
          typeof issue["project"]["slug"] === "string"
            ? issue["project"]["slug"]
            : "",
      }),
    );
  }

  /**
   * Freezes issues, releases and a strictly bounded sample of events into
   * immutable evidence. Event payloads are reduced to a fixed set of diagnostic
   * fields; request data, headers and user records never reach storage.
   */
  async freeze(
    authority: DeveloperReadAuthorityV1,
  ): Promise<DeveloperEvidenceGenerationV1> {
    this.#assertAuthority(authority, "sentry.issues.read");
    const [organisation, project] = splitResourceId(
      authority.grant.providerResourceId,
    );
    const token = await this.#token(authority.connection.id, organisation);
    const records: SentryRecord[] = [];

    const issuesValue = await this.#request(
      `/api/0/projects/${organisation}/${project}/issues/?limit=${MAX_ISSUES}&query=is%3Aunresolved&statsPeriod=14d`,
      token,
    );
    const issues = boundedRecordArray(issuesValue, MAX_ISSUES, "Sentry issues");
    for (const issue of issues) {
      records.push(record("runtime_issue", issue, normaliseIssue(issue)));
    }

    this.#assertAuthority(authority, "sentry.releases.read");
    const releasesValue = await this.#request(
      `/api/0/organizations/${organisation}/releases/?per_page=${MAX_RELEASES}`,
      token,
    );
    for (const release of boundedRecordArray(
      releasesValue,
      MAX_RELEASES,
      "Sentry releases",
    )) {
      records.push(record("release", release, normaliseRelease(release)));
    }

    // Event samples are the highest-risk read, so they are taken last, capped
    // hard, and only for the issues already accepted above.
    this.#assertAuthority(authority, "sentry.events.sample");
    let sampled = 0;
    for (const issue of issues) {
      if (sampled >= MAX_EVENT_SAMPLES) break;
      const issueId = optionalString(issue["id"]);
      if (!issueId || !/^[0-9]{1,32}$/u.test(issueId)) continue;
      const event = await this.#request(
        `/api/0/issues/${issueId}/events/latest/`,
        token,
      );
      if (!isRecord(event)) continue;
      records.push(record("runtime_event", event, normaliseEvent(event)));
      sampled += 1;
    }

    const complete = issues.length < MAX_ISSUES && sampled <= MAX_EVENT_SAMPLES;
    return buildGeneration(authority, records, complete, this.#now());
  }

  async #token(
    connectionId: string,
    organisationSlug: string,
  ): Promise<string> {
    try {
      return requiredToken(
        (
          await this.#secretBroker.issueSentryAccessToken({
            connectionId,
            organisationSlug,
          })
        ).accessToken,
      );
    } catch {
      throw new SentryConnectorError(
        "Sentry connection requires reauthorisation.",
        "token_expired",
      );
    }
  }

  #assertConnectionIdentity(connection: ConnectionProfileV1): void {
    assertConnectionProfileV1(connection);
    if (
      connection.provider !== "sentry" ||
      !sameScope(connection.scope, this.#scope) ||
      connection.capabilityManifestId !==
        SENTRY_DEVELOPER_CAPABILITY_MANIFEST_V1.id ||
      connection.capabilityManifestHash !==
        SENTRY_DEVELOPER_CAPABILITY_MANIFEST_V1.manifestHash
    ) {
      throw new SentryConnectorError(
        "Sentry connection is outside the canonical workspace scope.",
        "scope_mismatch",
      );
    }
  }

  #assertConnection(connection: ConnectionProfileV1): void {
    this.#assertConnectionIdentity(connection);
    if (!["connected", "degraded"].includes(connection.status)) {
      throw new SentryConnectorError(
        "Sentry connection is no longer eligible for provider reads.",
        "scope_mismatch",
      );
    }
  }

  #assertAuthority(
    authority: DeveloperReadAuthorityV1,
    method:
      | "sentry.events.sample"
      | "sentry.issues.read"
      | "sentry.releases.read"
      | "sentry.traces.summary",
  ): void {
    this.#assertConnection(authority.connection);
    assertResourceGrantV1(authority.grant);
    if (
      authority.manifest.manifestHash !==
        SENTRY_DEVELOPER_CAPABILITY_MANIFEST_V1.manifestHash ||
      authority.grant.provider !== "sentry" ||
      authority.grant.resourceKind !== "sentry_project" ||
      authority.grant.connectionId !== authority.connection.id ||
      !sameScope(authority.grant.scope, this.#scope) ||
      !authority.manifest.allowedMethods.includes(method) ||
      !authority.grant.capabilityMethods.includes(method) ||
      authority.permission.resourceGrantId !== authority.grant.id ||
      authority.permission.status !== "active"
    ) {
      throw new SentryConnectorError(
        "Sentry read authority is invalid.",
        "access_denied",
      );
    }
  }

  async #request(route: string, accessToken: string): Promise<unknown> {
    if (
      !route.startsWith("/") ||
      route.startsWith("//") ||
      /[\r\n]/u.test(route)
    ) {
      throw new SentryConnectorError(
        "Sentry route is invalid.",
        "configuration",
      );
    }
    const url = new URL(route, PROVIDER_ORIGIN);
    if (
      url.origin !== PROVIDER_ORIGIN ||
      url.username ||
      url.password ||
      url.hash
    ) {
      throw new SentryConnectorError(
        "Sentry route escaped the approved API.",
        "configuration",
      );
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.#requestTimeoutMs);
    try {
      const response = await this.#fetch(url.toString(), {
        headers: {
          accept: "application/json",
          authorization: `Bearer ${accessToken}`,
        },
        method: "GET",
        redirect: "manual",
        signal: controller.signal,
      });
      if (response.status === 401) {
        throw new SentryConnectorError(
          "Sentry credential is no longer valid.",
          "token_expired",
        );
      }
      if (response.status === 429) {
        throw new SentryConnectorError(
          "Sentry request is rate limited.",
          "rate_limited",
          retryAfter(response.headers, this.#now()),
        );
      }
      if (response.status === 403 || response.status === 404) {
        throw new SentryConnectorError(
          "Sentry denied access to the requested resource.",
          "access_denied",
        );
      }
      if (!response.ok) {
        throw new SentryConnectorError(
          "Sentry provider request failed.",
          "invalid_provider_response",
        );
      }
      const declared = Number(response.headers.get("content-length"));
      if (Number.isFinite(declared) && declared > MAX_JSON_BYTES) {
        throw invalidResponse("Sentry response exceeds the permitted size.");
      }
      const body = await response.text();
      if (Buffer.byteLength(body, "utf8") > MAX_JSON_BYTES) {
        throw invalidResponse("Sentry response exceeds the permitted size.");
      }
      try {
        return JSON.parse(body) as unknown;
      } catch {
        throw invalidResponse("Sentry returned invalid JSON.");
      }
    } catch (error) {
      if (error instanceof SentryConnectorError) throw error;
      throw new SentryConnectorError(
        controller.signal.aborted
          ? "Sentry request timed out."
          : "Sentry is unavailable.",
        "invalid_provider_response",
      );
    } finally {
      clearTimeout(timer);
    }
  }
}

/** Registers, grants and syncs Sentry projects through the canonical store. */
export class SentryDevelopmentRuntime {
  readonly #connector: SentryConnector;
  readonly #now: () => Date;
  readonly #repository: DeveloperIntelligenceRepository;

  constructor(options: {
    readonly connector: SentryConnector;
    readonly now?: () => Date;
    readonly repository: DeveloperIntelligenceRepository;
  }) {
    this.#connector = options.connector;
    this.#now = options.now ?? (() => new Date());
    this.#repository = options.repository;
  }

  registerConnection(
    connection: SentryConnectionResultV1,
    idempotencyKey: string,
  ): ConnectionProfileV1 {
    return this.#repository.upsertConnection(
      connection.profile,
      idempotencyKey,
    );
  }

  async grantProject(input: {
    readonly classificationCeiling: ResourceGrantV1["classificationCeiling"];
    readonly connectionId: string;
    readonly idempotencyKey: string;
    readonly organisationSlug: string;
    readonly projectSlug: string;
  }): Promise<ResourceGrantV1> {
    const connection = this.#repository
      .listConnections()
      .find((candidate) => candidate.id === input.connectionId);
    if (!connection) {
      throw new DeveloperIntelligenceError("Sentry connection is unavailable.");
    }
    const inspected = await this.#connector.inspectProject(
      connection,
      input.organisationSlug,
      input.projectSlug,
    );
    const grant: ResourceGrantV1 = {
      capabilityMethods: [
        ...SENTRY_DEVELOPER_CAPABILITY_MANIFEST_V1.allowedMethods,
      ],
      checkedAt: inspected.permission.checkedAt,
      classificationCeiling: input.classificationCeiling,
      connectionId: connection.id,
      contractVersion: DEVELOPER_CONNECTION_V1_CONTRACT_VERSION,
      displayName: inspected.descriptor.displayName,
      grantedAt: inspected.permission.checkedAt,
      id: inspected.permission.resourceGrantId,
      provider: "sentry",
      providerParentResourceId: inspected.descriptor.organisationSlug,
      providerResourceId: `${inspected.descriptor.organisationSlug}/${inspected.descriptor.projectSlug}`,
      resourceKind: "sentry_project",
      scope: connection.scope,
      selectors: [],
      status: "active",
    };
    assertResourceGrantV1(grant);
    this.#repository.upsertGrant(grant, `${input.idempotencyKey}_grant`);
    this.#repository.recordPermission(
      inspected.permission,
      `${input.idempotencyKey}_permission`,
    );
    return grant;
  }

  async syncProject(input: {
    readonly connectionId: string;
    readonly grantId: string;
    readonly idempotencyKey: string;
  }): Promise<SnapshotIdentityV1> {
    const authority = this.#repository.resolveReadAuthority(
      {
        connectionId: input.connectionId,
        grantId: input.grantId,
        method: "sentry.issues.read",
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
    const health: DeveloperConnectorHealthV1 = {
      checkedAt: observedAt,
      connectionId: input.connectionId,
      contractVersion: DEVELOPER_CONNECTION_V1_CONTRACT_VERSION,
      lastSuccessfulSyncAt: observedAt,
      status: "connected",
    };
    this.#repository.recordHealth(health, `${input.idempotencyKey}_health`);
    return snapshot;
  }
}

/**
 * Issue projection. Culprit and title can carry user-supplied text, so both are
 * bounded and swept for secret-like values.
 */
function normaliseIssue(issue: Record<string, unknown>): {
  readonly value: Record<string, unknown>;
  readonly redactions: number;
} {
  const redactedTitle = redactString(
    boundedText(requiredString(issue, "title"), 1_024, "issue title"),
  );
  const redactedCulprit = redactString(
    optionalBoundedText(issue["culprit"], 512) ?? "",
  );
  return {
    redactions: redactedTitle.count + redactedCulprit.count,
    value: {
      count: optionalCount(issue["count"]),
      culprit: redactedCulprit.value,
      firstSeen: optionalBoundedText(issue["firstSeen"], 64) ?? "",
      id: requiredString(issue, "id"),
      lastSeen: optionalBoundedText(issue["lastSeen"], 64) ?? "",
      level: optionalBoundedText(issue["level"], 32) ?? "",
      shortId: optionalBoundedText(issue["shortId"], 64) ?? "",
      status: optionalBoundedText(issue["status"], 32) ?? "",
      title: redactedTitle.value,
      userCount: optionalCount(issue["userCount"]),
    },
  };
}

function normaliseRelease(release: Record<string, unknown>): {
  readonly value: Record<string, unknown>;
  readonly redactions: number;
} {
  return {
    redactions: 0,
    value: {
      dateCreated: optionalBoundedText(release["dateCreated"], 64) ?? "",
      // Commit identifiers are what let a release join to repository evidence.
      lastCommit: optionalNestedString(release, "lastCommit", "id") ?? "",
      shortVersion: optionalBoundedText(release["shortVersion"], 128) ?? "",
      version: boundedText(requiredString(release, "version"), 256, "version"),
    },
  };
}

/**
 * Event projection.
 *
 * This is an allow-list. Sentry events carry `request` (URL, headers, cookies,
 * body), `user` (id, email, ip) and arbitrary `contexts` and `extra`; none of
 * those are read here, so a new sensitive field in a future API version cannot
 * leak by omission from a deny-list. Only the exception type, a redacted value
 * and bounded frame locations survive.
 */
function normaliseEvent(event: Record<string, unknown>): {
  readonly value: Record<string, unknown>;
  readonly redactions: number;
} {
  let redactions = 0;
  const entries = Array.isArray(event["entries"]) ? event["entries"] : [];
  const exceptions: Record<string, unknown>[] = [];
  for (const entry of entries.slice(0, 8)) {
    if (!isRecord(entry) || entry["type"] !== "exception") continue;
    const data = isRecord(entry["data"]) ? entry["data"] : {};
    const values = Array.isArray(data["values"]) ? data["values"] : [];
    for (const value of values.slice(0, 4)) {
      if (!isRecord(value)) continue;
      const message = redactString(
        optionalBoundedText(value["value"], 2_048) ?? "",
      );
      redactions += message.count;
      const stacktrace = isRecord(value["stacktrace"])
        ? value["stacktrace"]
        : {};
      const frames = Array.isArray(stacktrace["frames"])
        ? stacktrace["frames"]
        : [];
      exceptions.push({
        // Frame locations only. Local variables and source context are omitted
        // deliberately: they routinely contain credentials and personal data.
        frames: frames
          .slice(-16)
          .filter(isRecord)
          .map((frame) => ({
            function: optionalBoundedText(frame["function"], 256) ?? "",
            inApp: frame["inApp"] === true,
            lineNo: optionalCount(frame["lineNo"]),
            module: optionalBoundedText(frame["module"], 256) ?? "",
          })),
        type: optionalBoundedText(value["type"], 256) ?? "",
        value: message.value,
      });
    }
  }
  return {
    redactions,
    value: {
      eventID: boundedText(requiredString(event, "eventID"), 64, "eventID"),
      exceptions,
      platform: optionalBoundedText(event["platform"], 64) ?? "",
      title: redactString(optionalBoundedText(event["title"], 1_024) ?? "")
        .value,
    },
  };
}

function record(
  kind: DeveloperEvidenceKindV1,
  source: Record<string, unknown>,
  normalised: {
    readonly value: Record<string, unknown>;
    readonly redactions: number;
  },
): SentryRecord {
  const id =
    optionalString(source["id"]) ??
    optionalString(source["version"]) ??
    optionalString(source["eventID"]) ??
    "unknown";
  return {
    kind,
    objectId: `${kind}:${id}`,
    payload: normalised.value,
    providerVersion: sha256(stableJson(normalised.value)).slice(0, 32),
    redactions: normalised.redactions,
    truncation: { truncated: false },
  };
}

function buildGeneration(
  authority: DeveloperReadAuthorityV1,
  records: readonly SentryRecord[],
  complete: boolean,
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
    provider: "sentry" as const,
    providerResourceVersion: evidenceRootHash.slice(0, 32),
    resourceGrantId: authority.grant.id,
  };
  const snapshotId = `snapshot_sn_${sha256(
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
    status: complete ? "complete" : "incomplete",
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
        id: `evidence_sn_${sha256(`${authority.grant.id}:${item.kind}:${item.objectId}:${hash}`).slice(0, 32)}`,
        kind: item.kind,
        locator: {
          contentHash: hash,
          provider: "sentry",
          providerObjectId: item.objectId,
          providerVersion: item.providerVersion,
          resourceGrantId: authority.grant.id,
          snapshotId,
        },
        mimeType: "application/json",
        payloadRef: `payload_sn_${sha256(`${authority.grant.id}:${hash}`).slice(0, 32)}`,
        permissionSnapshot: authority.permission,
        provider: "sentry",
        redactions:
          item.redactions > 0
            ? [{ count: item.redactions, kind: "secret_like" }]
            : [],
        resourceGrantId: authority.grant.id,
        scope: authority.connection.scope,
        sizeBytes: payload.sizeBytes,
        sourceTrust: "external_untrusted",
        truncation: item.truncation,
      };
      return { envelope, payload };
    },
  );
  return { cursors: [], entries, snapshot };
}

function redactString(value: string): {
  readonly count: number;
  readonly value: string;
} {
  let count = 0;
  const patterns = [
    /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|sk-[A-Za-z0-9_-]{16,}|xox[baprs]-[A-Za-z0-9-]{10,})\b/gu,
    /\bBearer\s+[A-Za-z0-9._~+/-]{12,}\b/giu,
    /\b[\w.%+-]+@[\w.-]+\.[A-Za-z]{2,}\b/gu,
    /\b((?:api[_-]?key|token|password|secret)\s*[:=]\s*)["']?[^\s"',;]{6,}["']?/giu,
  ];
  let result = value;
  patterns.forEach((pattern, index) => {
    result = result.replace(pattern, (_match, prefix: string | undefined) => {
      count += 1;
      return index === 3 && typeof prefix === "string"
        ? `${prefix}[REDACTED]`
        : "[REDACTED]";
    });
  });
  return { count, value: result };
}

function projectDescriptor(
  value: unknown,
  organisationSlug: string,
): SentryProjectDescriptorV1 {
  const project = asRecord(value, "Sentry project");
  return {
    displayName: boundedText(requiredString(project, "name"), 240, "name"),
    organisationSlug,
    platform: optionalBoundedText(project["platform"], 64) ?? "other",
    projectSlug: assertSlug(requiredString(project, "slug"), "Sentry project"),
    providerProjectId: requiredString(project, "id"),
  };
}

function splitResourceId(value: string): readonly [string, string] {
  const [organisation, project, ...rest] = value.split("/");
  if (!organisation || !project || rest.length > 0) {
    throw new SentryConnectorError(
      "Sentry resource identifier is invalid.",
      "configuration",
    );
  }
  return [
    assertSlug(organisation, "Sentry organisation"),
    assertSlug(project, "Sentry project"),
  ];
}

function sentryGrantId(
  connectionId: string,
  organisation: string,
  project: string,
): string {
  return `grant_sn_${sha256(`${connectionId}:${organisation}:${project}`).slice(0, 32)}`;
}

function assertSlug(value: string, label: string): string {
  if (!/^[a-z0-9][a-z0-9._-]{0,63}$/u.test(value)) {
    throw new SentryConnectorError(
      `${label} slug is invalid.`,
      "configuration",
    );
  }
  return value;
}

function requiredToken(value: unknown): string {
  if (
    typeof value !== "string" ||
    value.length < 8 ||
    value.length > 2_048 ||
    /\s/u.test(value)
  ) {
    throw new SentryConnectorError(
      "Sentry credential is invalid.",
      "configuration",
    );
  }
  return value;
}

function requiredString(value: Record<string, unknown>, key: string): string {
  const item = value[key];
  if (typeof item !== "string" || !item) {
    throw invalidResponse(`Sentry response is missing ${key}.`);
  }
  return boundedText(item, 64 * 1024, `Sentry ${key}`);
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value ? value : undefined;
}

function optionalBoundedText(
  value: unknown,
  maximum: number,
): string | undefined {
  return typeof value === "string" && value
    ? boundedText(value, maximum, "Sentry text")
    : undefined;
}

function optionalNestedString(
  value: Record<string, unknown>,
  parent: string,
  key: string,
): string | undefined {
  const nested = value[parent];
  return isRecord(nested) ? optionalString(nested[key]) : undefined;
}

function optionalCount(value: unknown): number {
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) {
    return value;
  }
  // Sentry returns counts as strings on some endpoints.
  if (typeof value === "string" && /^[0-9]{1,12}$/u.test(value)) {
    return Number(value);
  }
  return 0;
}

function boundedRecordArray(
  value: unknown,
  maximum: number,
  label: string,
): readonly Record<string, unknown>[] {
  if (
    !Array.isArray(value) ||
    value.length > maximum ||
    !value.every(isRecord)
  ) {
    throw invalidResponse(`${label} are invalid.`);
  }
  return value;
}

function asRecord(value: unknown, label: string): Record<string, unknown> {
  if (!isRecord(value)) throw invalidResponse(`${label} is invalid.`);
  return value;
}

function boundedText(value: string, maximum: number, label: string): string {
  // Null bytes only. Titles, names and stack frames legitimately contain
  // spaces and punctuation, so a whitespace guard here would reject almost
  // every real Sentry field.
  if (!value || value.length > maximum || /\p{C}/u.test(value)) {
    throw invalidResponse(`${label} exceeds its permitted boundary.`);
  }
  return value;
}

function retryAfter(headers: Headers, now: Date): string {
  const raw = headers.get("retry-after");
  const seconds = raw && /^[0-9]{1,6}$/u.test(raw) ? Number(raw) : 60;
  return new Date(
    now.getTime() + Math.min(seconds, 3_600) * 1_000,
  ).toISOString();
}

function validTimeout(value: number): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > 120_000) {
    throw new SentryConnectorError(
      "Sentry request timeout is invalid.",
      "configuration",
    );
  }
  return value;
}

function invalidResponse(message: string): SentryConnectorError {
  return new SentryConnectorError(message, "invalid_provider_response");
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
