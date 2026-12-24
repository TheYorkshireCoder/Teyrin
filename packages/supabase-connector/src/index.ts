import { createHash } from "node:crypto";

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
  type DeveloperConnectorSyncCursorV1,
  type DeveloperEvidenceKindV1,
  type DeveloperReadMethodV1,
  type EvidenceEnvelopeV1,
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
  type DeveloperEvidencePayloadV1,
  type DeveloperIntelligenceRepository,
  type DeveloperReadAuthorityV1,
} from "@teyrin/developer-intelligence";
import { stableJson } from "@teyrin/local-state";

const MANAGEMENT_ORIGIN = "https://api.supabase.com";
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const MAX_ITEMS = 5_000;
const DEFAULT_TIMEOUT_MS = 30_000;
const STALE_AFTER_MS = 60 * 60 * 1_000;

export const SUPABASE_METADATA_METHODS_V1 = [
  "supabase.schema.snapshot",
  "supabase.migrations.snapshot",
  "supabase.rls.snapshot",
  "supabase.views.snapshot",
  "supabase.functions.snapshot",
] as const satisfies readonly DeveloperReadMethodV1[];

export type SupabaseMetadataMethodV1 =
  (typeof SUPABASE_METADATA_METHODS_V1)[number];

const manifestSeed = {
  allowedMethods: SUPABASE_METADATA_METHODS_V1,
  contractVersion: DEVELOPER_CONNECTION_V1_CONTRACT_VERSION,
  dataClasses: ["schema_metadata", "verification_metadata"],
  deniedCapabilities: [
    "arbitrary.command",
    "secret.read",
    "supabase.function.invoke",
    "supabase.migration.apply",
    "supabase.policy.write",
    "supabase.rows.read",
    "supabase.sql.execute",
  ],
  id: "manifest_supabase_metadata_read_v1",
  limits: {
    maxItemsPerRequest: MAX_ITEMS,
    maxResponseBytes: MAX_RESPONSE_BYTES,
    timeoutMs: DEFAULT_TIMEOUT_MS,
  },
  provider: "supabase",
  resourceKinds: ["supabase_project"],
  reviewedAt: "2026-08-14T00:00:00.000Z",
} as const;

export const SUPABASE_DEVELOPER_CAPABILITY_MANIFEST_V1: ConnectionCapabilityManifestV1 =
  deepFreeze({
    ...manifestSeed,
    manifestHash: developerCapabilityManifestHashV1(manifestSeed),
  });

export const SUPABASE_CONNECTOR_MANIFEST_V2 =
  createDeveloperConnectorManifestV2(
    SUPABASE_DEVELOPER_CAPABILITY_MANIFEST_V1,
    {
      authModes: ["oauth_browser", "personal_token"],
      normalizerVersion: "supabase_normalizer_v2",
      reviewedAt: "2026-08-20T00:00:00.000Z",
      transport: "fixed_https",
    },
  );

export interface SupabaseSecretBroker {
  issueSupabaseAccessToken(input: {
    readonly connectionId: string;
    readonly projectRef: string;
  }): Promise<{ readonly accessToken: string }>;
  revokeSupabaseCredential(connectionId: string): Promise<void>;
  storeSupabaseCredential(input: {
    readonly accessToken: string;
    readonly connectionId: string;
    readonly projectRef: string;
  }): Promise<void>;
}

export interface SupabaseProjectDescriptorV1 {
  readonly displayName: string;
  readonly projectRef: string;
  readonly region?: string;
  readonly status?: string;
}

export interface SupabaseConnectionResultV1 {
  readonly descriptor: SupabaseProjectDescriptorV1;
  readonly profile: ConnectionProfileV1;
  readonly providerPermissions: readonly string[];
}

export type SupabaseMetadataRecordV1 =
  | {
      readonly kind: "schema";
      readonly schemaName: string;
    }
  | {
      readonly kind: "table";
      readonly rlsEnabled: boolean;
      readonly rlsForced: boolean;
      readonly schemaName: string;
      readonly tableName: string;
    }
  | {
      readonly kind: "migration";
      readonly migrationName: string;
      readonly version: string;
    }
  | {
      readonly command: string;
      readonly kind: "rls_policy";
      readonly permissive: boolean;
      readonly policyName: string;
      readonly roles: readonly string[];
      readonly schemaName: string;
      readonly tableName: string;
      readonly usingExpressionPresent: boolean;
      readonly withCheckExpressionPresent: boolean;
    }
  | {
      readonly kind: "view";
      readonly schemaName: string;
      readonly securityBarrier: boolean;
      readonly securityInvoker: boolean;
      readonly viewName: string;
    }
  | {
      readonly functionName: string;
      readonly kind: "worker_function";
      readonly schemaName: string;
      readonly searchPathConfigured: boolean;
      readonly securityDefiner: boolean;
      readonly volatility: "immutable" | "stable" | "volatile";
    };

export interface SupabaseMetadataFindingV1 {
  readonly code:
    | "broad_rls_role"
    | "missing_rls"
    | "missing_with_check"
    | "security_definer_search_path"
    | "view_owner_rights";
  readonly message: string;
  readonly object: string;
  readonly severity: "high" | "medium";
}

export interface SupabaseMetadataTransport {
  read(input: {
    readonly accessToken: string;
    readonly method: SupabaseMetadataMethodV1;
    readonly projectRef: string;
  }): Promise<readonly unknown[]>;
}

export type SupabaseFetchImplementation = (
  input: string,
  init: RequestInit,
) => Promise<Response>;

/**
 * Management API transport with an internal, immutable metadata recipe table.
 * No public method accepts SQL and no recipe selects from an application table.
 */
export class SupabaseManagementMetadataTransport implements SupabaseMetadataTransport {
  readonly #fetch: SupabaseFetchImplementation;
  readonly #timeoutMs: number;

  constructor(
    options: {
      readonly fetchImplementation?: SupabaseFetchImplementation;
      readonly timeoutMs?: number;
    } = {},
  ) {
    this.#fetch =
      options.fetchImplementation ??
      ((input, init) => fetch(input, { ...init, redirect: "manual" }));
    this.#timeoutMs = boundedInteger(
      options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      1,
      120_000,
      "Supabase request timeout",
    );
  }

  async read(input: {
    readonly accessToken: string;
    readonly method: SupabaseMetadataMethodV1;
    readonly projectRef: string;
  }): Promise<readonly unknown[]> {
    const projectRef = assertProjectRef(input.projectRef);
    if (!Object.hasOwn(METADATA_RECIPES, input.method)) {
      throw new SupabaseConnectorError(
        "Supabase metadata method is not approved.",
        "configuration",
      );
    }
    const query = METADATA_RECIPES[input.method];
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.#timeoutMs);
    try {
      const response = await this.#fetch(
        `${MANAGEMENT_ORIGIN}/v1/projects/${projectRef}/database/query/read-only`,
        {
          body: JSON.stringify({ query }),
          headers: {
            accept: "application/json",
            authorization: `Bearer ${requiredToken(input.accessToken)}`,
            "content-type": "application/json",
          },
          method: "POST",
          signal: controller.signal,
        },
      );
      if ([401, 403, 404].includes(response.status)) {
        throw new SupabaseConnectorError(
          "Supabase denied access to the selected project.",
          "access_denied",
        );
      }
      if (response.status === 429) {
        throw new SupabaseConnectorError(
          "Supabase metadata access is rate limited.",
          "rate_limited",
          retryAfter(response.headers),
        );
      }
      if (!response.ok) {
        throw new SupabaseConnectorError(
          "Supabase metadata request failed.",
          "provider_unavailable",
        );
      }
      const value = await boundedJson(response, MAX_RESPONSE_BYTES);
      const rows = Array.isArray(value)
        ? value
        : isRecord(value) && Array.isArray(value.result)
          ? value.result
          : undefined;
      if (!rows || rows.length > MAX_ITEMS) {
        throw invalidResponse("Supabase metadata response is invalid.");
      }
      return rows;
    } catch (error) {
      if (error instanceof SupabaseConnectorError) throw error;
      if (controller.signal.aborted) {
        throw new SupabaseConnectorError(
          "Supabase metadata request timed out.",
          "provider_unavailable",
        );
      }
      throw new SupabaseConnectorError(
        "Supabase metadata request failed.",
        "provider_unavailable",
      );
    } finally {
      clearTimeout(timer);
    }
  }
}

export class SupabaseConnectorError extends Error {
  constructor(
    message: string,
    readonly code:
      | "access_denied"
      | "configuration"
      | "invalid_provider_response"
      | "provider_unavailable"
      | "rate_limited"
      | "scope_mismatch"
      | "token_expired",
    readonly retryAt?: string,
  ) {
    super(message);
    this.name = "SupabaseConnectorError";
  }
}

export class SupabaseConnector {
  readonly #fetch: SupabaseFetchImplementation;
  readonly #now: () => Date;
  readonly #requestTimeoutMs: number;
  readonly #scope: CanonicalScopeV2;
  readonly #secretBroker: SupabaseSecretBroker;
  readonly #transport: SupabaseMetadataTransport;

  constructor(options: {
    readonly fetchImplementation?: SupabaseFetchImplementation;
    readonly now?: () => Date;
    readonly requestTimeoutMs?: number;
    readonly scope: CanonicalScopeV2;
    readonly secretBroker: SupabaseSecretBroker;
    readonly transport?: SupabaseMetadataTransport;
  }) {
    assertCanonicalScopeV2(options.scope, "Supabase connector scope");
    this.#scope = options.scope;
    this.#secretBroker = options.secretBroker;
    this.#fetch =
      options.fetchImplementation ??
      ((input, init) => fetch(input, { ...init, redirect: "manual" }));
    this.#now = options.now ?? (() => new Date());
    this.#requestTimeoutMs = boundedInteger(
      options.requestTimeoutMs ?? DEFAULT_TIMEOUT_MS,
      1,
      120_000,
      "Supabase request timeout",
    );
    this.#transport =
      options.transport ??
      new SupabaseManagementMetadataTransport({
        fetchImplementation: this.#fetch,
        timeoutMs: this.#requestTimeoutMs,
      });
  }

  async connectPersonalToken(
    accessToken: string,
    projectRefValue: string,
  ): Promise<SupabaseConnectionResultV1> {
    const token = requiredToken(accessToken);
    const projectRef = assertProjectRef(projectRefValue);
    const descriptor = await this.#projectDescriptor(projectRef, token);
    const now = this.#now().toISOString();
    const connectionId = `conn_sb_${sha256(`${scopeKey(this.#scope)}:${projectRef}`).slice(0, 32)}`;
    await this.#secretBroker.storeSupabaseCredential({
      accessToken: token,
      connectionId,
      projectRef,
    });
    const profile: ConnectionProfileV1 = {
      authType: "personal_token",
      capabilityManifestHash:
        SUPABASE_DEVELOPER_CAPABILITY_MANIFEST_V1.manifestHash,
      capabilityManifestId: SUPABASE_DEVELOPER_CAPABILITY_MANIFEST_V1.id,
      checkedAt: now,
      connectedAt: now,
      contractVersion: DEVELOPER_CONNECTION_V1_CONTRACT_VERSION,
      createdAt: now,
      displayIdentity: `${descriptor.displayName} (${descriptor.projectRef})`,
      id: connectionId,
      provider: "supabase",
      scope: this.#scope,
      status: "connected",
    };
    assertConnectionProfileV1(profile);
    return {
      descriptor,
      profile,
      providerPermissions: [
        "management:database:read",
        `project:${projectRef}`,
      ],
    };
  }

  /** Identity-only so an interrupted disconnect can always be retried. */
  async revoke(connection: ConnectionProfileV1): Promise<void> {
    this.#assertConnectionIdentity(connection);
    await this.#secretBroker.revokeSupabaseCredential(connection.id);
  }

  async inspectProject(
    connection: ConnectionProfileV1,
    projectRefValue: string,
  ): Promise<{
    readonly descriptor: SupabaseProjectDescriptorV1;
    readonly permission: ConnectorPermissionSnapshotV1;
  }> {
    this.#assertConnection(connection);
    const projectRef = assertProjectRef(projectRefValue);
    const token = await this.#token(connection.id, projectRef);
    const descriptor = await this.#projectDescriptor(projectRef, token);
    const checkedAt = this.#now().toISOString();
    const permissionSeed = {
      checkedAt,
      connectionId: connection.id,
      contractVersion: DEVELOPER_CONNECTION_V1_CONTRACT_VERSION,
      providerPermissions: [
        "management:database:read",
        ...SUPABASE_METADATA_METHODS_V1,
      ],
      providerPrincipalId: `supabase_project_${projectRef}`,
      resourceGrantId: supabaseGrantId(connection.id, projectRef),
      status: "active" as const,
    };
    return {
      descriptor,
      permission: {
        ...permissionSeed,
        hash: developerPermissionSnapshotHashV1(permissionSeed),
      },
    };
  }

  async freeze(
    authority: DeveloperReadAuthorityV1,
  ): Promise<DeveloperEvidenceGenerationV1> {
    this.#assertAuthority(authority);
    const projectRef = assertProjectRef(authority.grant.providerResourceId);
    const token = await this.#token(authority.connection.id, projectRef);
    const records: SupabaseMetadataRecordV1[] = [];
    for (const method of SUPABASE_METADATA_METHODS_V1) {
      if (!authority.grant.capabilityMethods.includes(method)) continue;
      const rows = await this.#transport.read({
        accessToken: token,
        method,
        projectRef,
      });
      records.push(...normaliseRows(method, rows));
    }
    const findings = analyseSupabaseMetadataV1(records);
    return buildGeneration(
      authority,
      projectRef,
      records,
      findings,
      this.#now(),
    );
  }

  #assertAuthority(authority: DeveloperReadAuthorityV1): void {
    this.#assertConnection(authority.connection);
    assertResourceGrantV1(authority.grant);
    if (
      authority.grant.provider !== "supabase" ||
      authority.grant.resourceKind !== "supabase_project" ||
      authority.grant.connectionId !== authority.connection.id ||
      authority.manifest.manifestHash !==
        SUPABASE_DEVELOPER_CAPABILITY_MANIFEST_V1.manifestHash ||
      !sameScope(authority.grant.scope, this.#scope)
    ) {
      throw new SupabaseConnectorError(
        "Supabase authority is outside the canonical project scope.",
        "scope_mismatch",
      );
    }
  }

  /** Provider, scope and compiled-manifest binding, independent of status. */
  #assertConnectionIdentity(connection: ConnectionProfileV1): void {
    assertConnectionProfileV1(connection);
    if (
      connection.provider !== "supabase" ||
      !sameScope(connection.scope, this.#scope) ||
      connection.capabilityManifestHash !==
        SUPABASE_DEVELOPER_CAPABILITY_MANIFEST_V1.manifestHash ||
      connection.capabilityManifestId !==
        SUPABASE_DEVELOPER_CAPABILITY_MANIFEST_V1.id
    ) {
      throw new SupabaseConnectorError(
        "Supabase connection is outside the canonical workspace scope.",
        "scope_mismatch",
      );
    }
  }

  /** Identity plus an active status. Required before any provider read. */
  #assertConnection(connection: ConnectionProfileV1): void {
    this.#assertConnectionIdentity(connection);
    if (!["connected", "degraded"].includes(connection.status)) {
      throw new SupabaseConnectorError(
        "Supabase connection is no longer eligible for provider reads.",
        "scope_mismatch",
      );
    }
  }

  async #projectDescriptor(
    projectRef: string,
    token: string,
  ): Promise<SupabaseProjectDescriptorV1> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.#requestTimeoutMs);
    try {
      const response = await this.#fetch(
        `${MANAGEMENT_ORIGIN}/v1/projects/${projectRef}`,
        {
          headers: {
            accept: "application/json",
            authorization: `Bearer ${token}`,
          },
          method: "GET",
          redirect: "manual",
          signal: controller.signal,
        },
      );
      if ([401, 403, 404].includes(response.status)) {
        throw new SupabaseConnectorError(
          "Supabase denied access to the selected project.",
          "access_denied",
        );
      }
      if (!response.ok) {
        throw new SupabaseConnectorError(
          "Supabase project inspection failed.",
          "provider_unavailable",
        );
      }
      const value = await boundedJson(response, 128 * 1024);
      if (!isRecord(value))
        throw invalidResponse("Supabase project is invalid.");
      const returnedRef = boundedString(value.id, 128, "Supabase project id");
      if (returnedRef !== projectRef) {
        throw new SupabaseConnectorError(
          "Supabase returned a different project than requested.",
          "scope_mismatch",
        );
      }
      return {
        displayName: boundedString(value.name, 240, "Supabase project name"),
        projectRef,
        ...(typeof value.region === "string"
          ? { region: boundedString(value.region, 128, "Supabase region") }
          : {}),
        ...(typeof value.status === "string"
          ? { status: boundedString(value.status, 128, "Supabase status") }
          : {}),
      };
    } catch (error) {
      if (error instanceof SupabaseConnectorError) throw error;
      if (controller.signal.aborted) {
        throw new SupabaseConnectorError(
          "Supabase project inspection timed out.",
          "provider_unavailable",
        );
      }
      throw new SupabaseConnectorError(
        "Supabase project inspection failed.",
        "provider_unavailable",
      );
    } finally {
      clearTimeout(timer);
    }
  }

  async #token(connectionId: string, projectRef: string): Promise<string> {
    return requiredToken(
      (
        await this.#secretBroker.issueSupabaseAccessToken({
          connectionId,
          projectRef,
        })
      ).accessToken,
    );
  }
}

export class SupabaseDevelopmentRuntime {
  readonly #connector: SupabaseConnector;
  readonly #now: () => Date;
  readonly #repository: DeveloperIntelligenceRepository;

  constructor(options: {
    readonly connector: SupabaseConnector;
    readonly now?: () => Date;
    readonly repository: DeveloperIntelligenceRepository;
  }) {
    this.#connector = options.connector;
    this.#now = options.now ?? (() => new Date());
    this.#repository = options.repository;
  }

  registerConnection(
    connection: SupabaseConnectionResultV1,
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
    readonly projectRef: string;
  }): Promise<ResourceGrantV1> {
    const connection = this.#repository
      .listConnections()
      .find((candidate) => candidate.id === input.connectionId);
    if (!connection) {
      throw new DeveloperIntelligenceError(
        "Supabase connection is unavailable.",
      );
    }
    const inspected = await this.#connector.inspectProject(
      connection,
      input.projectRef,
    );
    const grant: ResourceGrantV1 = {
      capabilityMethods: [...SUPABASE_METADATA_METHODS_V1],
      checkedAt: inspected.permission.checkedAt,
      classificationCeiling: input.classificationCeiling,
      connectionId: connection.id,
      contractVersion: DEVELOPER_CONNECTION_V1_CONTRACT_VERSION,
      displayName: inspected.descriptor.displayName,
      grantedAt: inspected.permission.checkedAt,
      id: inspected.permission.resourceGrantId,
      provider: "supabase",
      providerResourceId: inspected.descriptor.projectRef,
      resourceKind: "supabase_project",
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
    let authority: DeveloperReadAuthorityV1 | undefined;
    for (const method of SUPABASE_METADATA_METHODS_V1) {
      authority = this.#repository.resolveReadAuthority(
        {
          connectionId: input.connectionId,
          grantId: input.grantId,
          method,
        },
        this.#now(),
      );
    }
    try {
      const generation = await this.#connector.freeze(authority!);
      const snapshot = this.#repository.commitEvidenceGeneration(
        generation,
        input.idempotencyKey,
        this.#now(),
      );
      // The snapshot keeps the timestamp of the observation that first created
      // its immutable identity, so health must record this observation instead.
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
    } catch (error) {
      if (error instanceof SupabaseConnectorError) {
        this.#recordFailure(
          authority!,
          error,
          `${input.idempotencyKey}_failure`,
        );
      }
      throw error;
    }
  }

  #recordFailure(
    authority: DeveloperReadAuthorityV1,
    error: SupabaseConnectorError,
    idempotencyKey: string,
  ): void {
    const checkedAt = this.#now().toISOString();
    if (error.code === "access_denied") {
      this.#repository.revokeGrant(
        authority.grant.id,
        checkedAt,
        `${idempotencyKey}_grant`,
      );
      const seed = {
        checkedAt,
        connectionId: authority.permission.connectionId,
        contractVersion: authority.permission.contractVersion,
        ...(authority.permission.expiresAt
          ? { expiresAt: authority.permission.expiresAt }
          : {}),
        providerPermissions: authority.permission.providerPermissions,
        providerPrincipalId: authority.permission.providerPrincipalId,
        resourceGrantId: authority.permission.resourceGrantId,
        status: "revoked" as const,
      };
      this.#repository.recordPermission(
        { ...seed, hash: developerPermissionSnapshotHashV1(seed) },
        `${idempotencyKey}_permission`,
      );
    }
    const health: DeveloperConnectorHealthV1 = {
      checkedAt,
      connectionId: authority.connection.id,
      contractVersion: DEVELOPER_CONNECTION_V1_CONTRACT_VERSION,
      errorCode:
        error.code === "access_denied"
          ? "access_denied"
          : error.code === "rate_limited"
            ? "rate_limited"
            : error.code === "configuration" || error.code === "scope_mismatch"
              ? "configuration"
              : "invalid_provider_response",
      ...(error.retryAt ? { retryAt: error.retryAt } : {}),
      status: error.code === "rate_limited" ? "rate_limited" : "degraded",
    };
    this.#repository.recordHealth(health, `${idempotencyKey}_health`);
  }
}

export function analyseSupabaseMetadataV1(
  records: readonly SupabaseMetadataRecordV1[],
): readonly SupabaseMetadataFindingV1[] {
  const findings: SupabaseMetadataFindingV1[] = [];
  for (const record of records) {
    if (record.kind === "table" && !record.rlsEnabled) {
      findings.push({
        code: "missing_rls",
        message: "Exposed table does not have row-level security enabled.",
        object: `${record.schemaName}.${record.tableName}`,
        severity: "high",
      });
    }
    if (record.kind === "view" && !record.securityInvoker) {
      findings.push({
        code: "view_owner_rights",
        message:
          "View does not use security_invoker and may bypass caller RLS.",
        object: `${record.schemaName}.${record.viewName}`,
        severity: "high",
      });
    }
    if (
      record.kind === "worker_function" &&
      record.securityDefiner &&
      !record.searchPathConfigured
    ) {
      findings.push({
        code: "security_definer_search_path",
        message: "Security-definer function has no explicit search_path.",
        object: `${record.schemaName}.${record.functionName}`,
        severity: "high",
      });
    }
    if (record.kind === "rls_policy") {
      if (record.roles.some((role) => ["anon", "public"].includes(role))) {
        findings.push({
          code: "broad_rls_role",
          message: "RLS policy applies to a broad unauthenticated role.",
          object: `${record.schemaName}.${record.tableName}.${record.policyName}`,
          severity: "medium",
        });
      }
      if (
        ["ALL", "INSERT", "UPDATE"].includes(record.command) &&
        !record.withCheckExpressionPresent
      ) {
        findings.push({
          code: "missing_with_check",
          message: "Write-capable RLS policy has no WITH CHECK expression.",
          object: `${record.schemaName}.${record.tableName}.${record.policyName}`,
          severity: "high",
        });
      }
    }
  }
  return findings.sort((left, right) =>
    `${left.object}:${left.code}`.localeCompare(
      `${right.object}:${right.code}`,
    ),
  );
}

const METADATA_RECIPES: Readonly<Record<SupabaseMetadataMethodV1, string>> =
  deepFreeze({
    "supabase.schema.snapshot": `select n.nspname as schema_name, c.relname as table_name, c.relrowsecurity as rls_enabled, c.relforcerowsecurity as rls_forced from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid = c.relnamespace where c.relkind in ('r','p') and n.nspname not in ('pg_catalog','information_schema') and n.nspname not like 'pg_%' order by n.nspname, c.relname`,
    "supabase.migrations.snapshot": `select version::text as version, name::text as migration_name from supabase_migrations.schema_migrations order by version`,
    "supabase.rls.snapshot": `select schemaname as schema_name, tablename as table_name, policyname as policy_name, permissive = 'PERMISSIVE' as permissive, roles, cmd as command, qual is not null as using_expression_present, with_check is not null as with_check_expression_present from pg_catalog.pg_policies order by schemaname, tablename, policyname`,
    "supabase.views.snapshot": `select n.nspname as schema_name, c.relname as view_name, coalesce(c.reloptions @> array['security_invoker=on'], false) as security_invoker, coalesce(c.reloptions @> array['security_barrier=on'], false) as security_barrier from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid = c.relnamespace where c.relkind in ('v','m') and n.nspname not in ('pg_catalog','information_schema') and n.nspname not like 'pg_%' order by n.nspname, c.relname`,
    "supabase.functions.snapshot": `select n.nspname as schema_name, p.proname as function_name, p.prosecdef as security_definer, p.proconfig is not null and exists (select 1 from unnest(p.proconfig) setting where setting like 'search_path=%') as search_path_configured, case p.provolatile when 'i' then 'immutable' when 's' then 'stable' else 'volatile' end as volatility from pg_catalog.pg_proc p join pg_catalog.pg_namespace n on n.oid = p.pronamespace where n.nspname not in ('pg_catalog','information_schema') and n.nspname not like 'pg_%' order by n.nspname, p.proname`,
  });

function normaliseRows(
  method: SupabaseMetadataMethodV1,
  rows: readonly unknown[],
): readonly SupabaseMetadataRecordV1[] {
  if (rows.length > MAX_ITEMS) throw invalidResponse("Too many metadata rows.");
  return rows.map((candidate) => {
    const row = exactRecord(candidate, METHOD_KEYS[method]);
    switch (method) {
      case "supabase.schema.snapshot":
        return {
          kind: "table",
          rlsEnabled: requiredBoolean(row.rls_enabled, "rls_enabled"),
          rlsForced: requiredBoolean(row.rls_forced, "rls_forced"),
          schemaName: metadataIdentifier(row.schema_name, "schema_name"),
          tableName: metadataIdentifier(row.table_name, "table_name"),
        };
      case "supabase.migrations.snapshot":
        return {
          kind: "migration",
          migrationName: boundedString(
            row.migration_name,
            512,
            "migration_name",
          ),
          version: boundedString(row.version, 128, "migration version"),
        };
      case "supabase.rls.snapshot":
        return {
          command: boundedEnum(
            row.command,
            ["ALL", "DELETE", "INSERT", "SELECT", "UPDATE"],
            "policy command",
          ),
          kind: "rls_policy",
          permissive: requiredBoolean(row.permissive, "permissive"),
          policyName: metadataIdentifier(row.policy_name, "policy_name"),
          roles: stringArray(row.roles, "roles"),
          schemaName: metadataIdentifier(row.schema_name, "schema_name"),
          tableName: metadataIdentifier(row.table_name, "table_name"),
          usingExpressionPresent: requiredBoolean(
            row.using_expression_present,
            "using_expression_present",
          ),
          withCheckExpressionPresent: requiredBoolean(
            row.with_check_expression_present,
            "with_check_expression_present",
          ),
        };
      case "supabase.views.snapshot":
        return {
          kind: "view",
          schemaName: metadataIdentifier(row.schema_name, "schema_name"),
          securityBarrier: requiredBoolean(
            row.security_barrier,
            "security_barrier",
          ),
          securityInvoker: requiredBoolean(
            row.security_invoker,
            "security_invoker",
          ),
          viewName: metadataIdentifier(row.view_name, "view_name"),
        };
      case "supabase.functions.snapshot":
        return {
          functionName: metadataIdentifier(row.function_name, "function_name"),
          kind: "worker_function",
          schemaName: metadataIdentifier(row.schema_name, "schema_name"),
          searchPathConfigured: requiredBoolean(
            row.search_path_configured,
            "search_path_configured",
          ),
          securityDefiner: requiredBoolean(
            row.security_definer,
            "security_definer",
          ),
          volatility: boundedEnum(
            row.volatility,
            ["immutable", "stable", "volatile"],
            "function volatility",
          ),
        };
    }
  });
}

const METHOD_KEYS: Readonly<
  Record<SupabaseMetadataMethodV1, readonly string[]>
> = {
  "supabase.schema.snapshot": [
    "rls_enabled",
    "rls_forced",
    "schema_name",
    "table_name",
  ],
  "supabase.migrations.snapshot": ["migration_name", "version"],
  "supabase.rls.snapshot": [
    "command",
    "permissive",
    "policy_name",
    "roles",
    "schema_name",
    "table_name",
    "using_expression_present",
    "with_check_expression_present",
  ],
  "supabase.views.snapshot": [
    "schema_name",
    "security_barrier",
    "security_invoker",
    "view_name",
  ],
  "supabase.functions.snapshot": [
    "function_name",
    "schema_name",
    "search_path_configured",
    "security_definer",
    "volatility",
  ],
};

function buildGeneration(
  authority: DeveloperReadAuthorityV1,
  projectRef: string,
  records: readonly SupabaseMetadataRecordV1[],
  findings: readonly SupabaseMetadataFindingV1[],
  now: Date,
): DeveloperEvidenceGenerationV1 {
  const createdAt = now.toISOString();
  const material = [
    ...records.map((record) => ({
      kind: record.kind as DeveloperEvidenceKindV1,
      objectId: recordObjectId(record),
      payload: record,
    })),
    {
      kind: "verification" as const,
      objectId: `supabase:${projectRef}:analysis`,
      payload: { findings, projectRef },
    },
  ];
  const drafts = material.map((item) => {
    const bytes = Buffer.from(stableJson(item.payload), "utf8");
    const hash = sha256Bytes(bytes);
    const payload: DeveloperEvidencePayloadV1 = {
      bytesBase64: bytes.toString("base64"),
      mimeType: "application/json",
      sha256: hash,
      sizeBytes: bytes.byteLength,
    };
    return { hash, item, payload };
  });
  const evidenceRootHash = sha256(
    stableJson(drafts.map((draft) => draft.hash).sort()),
  );
  const providerVersion = sha256(stableJson(records));
  const snapshotId = `snapshot_sb_${sha256(`${authority.grant.id}:${providerVersion}`).slice(0, 32)}`;
  const component = {
    connectionId: authority.connection.id,
    evidenceGeneration: 1,
    evidenceRootHash,
    provider: "supabase" as const,
    providerResourceVersion: providerVersion,
    resourceGrantId: authority.grant.id,
  };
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
      const evidenceId = `evidence_sb_${sha256(`${authority.grant.id}:${item.kind}:${item.objectId}:${hash}`).slice(0, 32)}`;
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
        id: evidenceId,
        kind: item.kind,
        locator: {
          contentHash: hash,
          provider: "supabase",
          providerObjectId: item.objectId,
          providerVersion,
          resourceGrantId: authority.grant.id,
          snapshotId,
        },
        mimeType: "application/json",
        payloadRef: `payload_sb_${sha256(`${authority.grant.id}:${hash}`).slice(0, 32)}`,
        permissionSnapshot: authority.permission,
        provider: "supabase",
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
  const cursor: DeveloperConnectorSyncCursorV1 = {
    connectionId: authority.connection.id,
    contractVersion: DEVELOPER_CONNECTION_V1_CONTRACT_VERSION,
    cursorRef: `cursor_sb_${providerVersion.slice(0, 32)}`,
    generation: 1,
    id: `cursor_sb_${sha256(`${authority.grant.id}:${providerVersion}`).slice(0, 32)}`,
    resourceGrantId: authority.grant.id,
    scope: authority.connection.scope,
    snapshotId,
    updatedAt: createdAt,
  };
  return { cursors: [cursor], entries, snapshot };
}

function recordObjectId(record: SupabaseMetadataRecordV1): string {
  switch (record.kind) {
    case "schema":
      return `schema:${record.schemaName}`;
    case "table":
      return `table:${record.schemaName}.${record.tableName}`;
    case "migration":
      return `migration:${record.version}`;
    case "rls_policy":
      return `rls:${record.schemaName}.${record.tableName}.${record.policyName}`;
    case "view":
      return `view:${record.schemaName}.${record.viewName}`;
    case "worker_function":
      return `function:${record.schemaName}.${record.functionName}`;
  }
}

function supabaseGrantId(connectionId: string, projectRef: string): string {
  return `grant_sb_${sha256(`${connectionId}:${projectRef}`).slice(0, 32)}`;
}

function scopeKey(scope: CanonicalScopeV2): string {
  return `${scope.tenantId}:${scope.userId}:${scope.workspaceId}`;
}

function sameScope(left: CanonicalScopeV2, right: CanonicalScopeV2): boolean {
  return scopeKey(left) === scopeKey(right);
}

function assertProjectRef(value: string): string {
  if (!/^[a-z0-9]{16,64}$/u.test(value)) {
    throw new SupabaseConnectorError(
      "Supabase project reference is invalid.",
      "configuration",
    );
  }
  return value;
}

function requiredToken(value: unknown): string {
  if (
    typeof value !== "string" ||
    value.length < 8 ||
    value.length > 4_096 ||
    /\s/u.test(value)
  ) {
    throw new SupabaseConnectorError(
      "Supabase credential is invalid.",
      "configuration",
    );
  }
  return value;
}

function metadataIdentifier(value: unknown, label: string): string {
  const result = boundedString(value, 256, label);
  if (/\p{C}/u.test(result)) throw invalidResponse(`${label} is invalid.`);
  return result;
}

function exactRecord(
  value: unknown,
  expectedKeys: readonly string[],
): Record<string, unknown> {
  if (!isRecord(value)) throw invalidResponse("Metadata row is invalid.");
  const actual = Object.keys(value).sort();
  const expected = [...expectedKeys].sort();
  if (
    actual.length !== expected.length ||
    actual.some((key, index) => key !== expected[index])
  ) {
    throw invalidResponse("Metadata row contains an unapproved field.");
  }
  return value;
}

function stringArray(value: unknown, label: string): readonly string[] {
  if (!Array.isArray(value) || value.length > 64) {
    throw invalidResponse(`${label} is invalid.`);
  }
  return value.map((item) => boundedString(item, 128, label));
}

function boundedString(value: unknown, maximum: number, label: string): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > maximum
  ) {
    throw invalidResponse(`${label} is invalid.`);
  }
  return value;
}

function boundedEnum<T extends string>(
  value: unknown,
  allowed: readonly T[],
  label: string,
): T {
  if (typeof value !== "string" || !allowed.includes(value as T)) {
    throw invalidResponse(`${label} is invalid.`);
  }
  return value as T;
}

function requiredBoolean(value: unknown, label: string): boolean {
  if (typeof value !== "boolean") {
    throw invalidResponse(`${label} is invalid.`);
  }
  return value;
}

function boundedInteger(
  value: unknown,
  minimum: number,
  maximum: number,
  label: string,
): number {
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < minimum ||
    value > maximum
  ) {
    throw new SupabaseConnectorError(`${label} is invalid.`, "configuration");
  }
  return value;
}

async function boundedJson(
  response: Response,
  maximumBytes: number,
): Promise<unknown> {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maximumBytes) {
    await response.body?.cancel().catch(() => undefined);
    throw invalidResponse("Supabase response exceeds the permitted size.");
  }

  const reader = response.body?.getReader();
  const chunks: Uint8Array[] = [];
  let byteLength = 0;
  if (reader) {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      if (!chunk.value) continue;
      byteLength += chunk.value.byteLength;
      if (byteLength > maximumBytes) {
        await reader.cancel().catch(() => undefined);
        throw invalidResponse("Supabase response exceeds the permitted size.");
      }
      chunks.push(chunk.value);
    }
  }
  const bytes = Buffer.concat(chunks, byteLength);
  try {
    return JSON.parse(bytes.toString("utf8")) as unknown;
  } catch {
    throw invalidResponse("Supabase returned invalid JSON.");
  }
}

function retryAfter(headers: Headers): string {
  const value = Number(headers.get("retry-after"));
  const seconds =
    Number.isInteger(value) && value > 0 ? Math.min(value, 3_600) : 60;
  return new Date(Date.now() + seconds * 1_000).toISOString();
}

function invalidResponse(message: string): SupabaseConnectorError {
  return new SupabaseConnectorError(message, "invalid_provider_response");
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function sha256Bytes(value: Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object") {
    Object.freeze(value);
    for (const child of Object.values(value as Record<string, unknown>)) {
      deepFreeze(child);
    }
  }
  return value;
}
