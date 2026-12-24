import {
  CONNECTOR_FABRIC_V2_CONTRACT_VERSION,
  assertAccountConnectionV2,
  assertConnectRequestV2,
  assertConnectionRequestV2,
  assertConnectorHealthV2,
  assertConnectorManifestV2,
  assertEvidenceGenerationV2,
  assertGrantResourceRequestV2,
  assertOpenSourceRequestV2,
  assertOpenSourceResultV2,
  assertResourceGrantV2,
  assertResourceOptionV2,
  assertRevokeRequestV2,
  assertSyncResourceRequestV2,
  type AccountConnectionV2,
  type ConnectRequestV2,
  type ConnectionRequestV2,
  type ConnectorErrorCodeV2,
  type ConnectorErrorV2,
  type ConnectorHealthV2,
  type ConnectorLifecycleStateV2,
  type ConnectorManifestV2,
  type ConnectorRecoveryActionV2,
  type EvidenceGenerationV2,
  type GrantResourceRequestV2,
  type OpenSourceRequestV2,
  type OpenSourceResultV2,
  type ResourceGrantV2,
  type ResourceOptionV2,
  type RevokeRequestV2,
  type SyncResourceRequestV2,
} from "@teyrin/contracts";

/**
 * The shared observational connector seam.
 *
 * Implementations are constructed in Electron main with canonical scope,
 * secret custody, repositories and transports already bound. These methods
 * therefore accept no scope, credential, provider URL, HTTP method or raw tool
 * name. Provider SDK types never cross this seam.
 */
export interface ConnectorAdapterV2 {
  readonly manifest: ConnectorManifestV2;
  connect(request: ConnectRequestV2): Promise<AccountConnectionV2>;
  refresh(request: ConnectionRequestV2): Promise<AccountConnectionV2>;
  discoverResources(
    request: ConnectionRequestV2,
  ): Promise<readonly ResourceOptionV2[]>;
  grantResource(request: GrantResourceRequestV2): Promise<ResourceGrantV2>;
  sync(request: SyncResourceRequestV2): Promise<EvidenceGenerationV2>;
  health(request: ConnectionRequestV2): Promise<ConnectorHealthV2>;
  revoke(request: RevokeRequestV2): Promise<void>;
  openSource(request: OpenSourceRequestV2): Promise<OpenSourceResultV2>;
}

export interface ConnectorLifecycleFactsV2 {
  readonly activeGrantCount: number;
  readonly authInProgress: boolean;
  readonly available: boolean;
  readonly connectionStatus?:
    "connected" | "degraded" | "reconnect_required" | "revoked";
  readonly eligibleCompleteGenerationCount: number;
  readonly freshness: "current" | "stale" | "unknown";
  readonly selectingResources: boolean;
  readonly syncInProgress: boolean;
}

export function deriveConnectorLifecycleV2(
  facts: ConnectorLifecycleFactsV2,
): ConnectorLifecycleStateV2 {
  assertLifecycleFacts(facts);
  if (!facts.available) return "unavailable";
  if (facts.connectionStatus === "revoked") return "revoked";
  if (facts.authInProgress) return "authenticating";
  if (facts.connectionStatus === undefined) return "connectable";
  if (facts.connectionStatus === "reconnect_required") {
    return "reconnect_required";
  }
  if (facts.activeGrantCount === 0) {
    return facts.selectingResources
      ? "selecting_resources"
      : "connected_no_resources";
  }
  if (facts.syncInProgress) return "syncing";
  if (facts.eligibleCompleteGenerationCount === 0) return "degraded";
  if (facts.freshness === "stale") return "stale";
  if (facts.connectionStatus === "degraded" || facts.freshness === "unknown") {
    return "degraded";
  }
  return "ready";
}

const SAFE_ERRORS: Record<
  ConnectorErrorCodeV2,
  {
    readonly recoveryAction: ConnectorRecoveryActionV2;
    readonly safeMessage: string;
  }
> = {
  action_required: {
    recoveryAction: "open_settings",
    safeMessage:
      "This connection needs your attention before Teyrin can continue.",
  },
  configuration: {
    recoveryAction: "open_settings",
    safeMessage: "This connection is not configured for the requested read.",
  },
  invalid_response: {
    recoveryAction: "retry",
    safeMessage: "The provider returned data Teyrin could not safely use.",
  },
  permission_denied: {
    recoveryAction: "contact_admin",
    safeMessage: "The provider denied access to this resource.",
  },
  rate_limited: {
    recoveryAction: "wait",
    safeMessage: "The provider asked Teyrin to wait before retrying.",
  },
  revoked: {
    recoveryAction: "reconnect",
    safeMessage: "This connection or resource grant has been revoked.",
  },
  stale: {
    recoveryAction: "retry",
    safeMessage: "The saved evidence is stale and must be refreshed.",
  },
  unavailable: {
    recoveryAction: "retry",
    safeMessage: "The provider is temporarily unavailable.",
  },
};

export function connectorErrorV2(input: {
  readonly code: ConnectorErrorCodeV2;
  readonly correlationId?: string;
  readonly retryAt?: string;
}): ConnectorErrorV2 {
  const safe = SAFE_ERRORS[input.code];
  const result: ConnectorErrorV2 = {
    code: input.code,
    contractVersion: CONNECTOR_FABRIC_V2_CONTRACT_VERSION,
    ...(input.correlationId ? { correlationId: input.correlationId } : {}),
    recoveryAction: safe.recoveryAction,
    ...(input.retryAt ? { retryAt: input.retryAt } : {}),
    safeMessage: safe.safeMessage,
  };
  return result;
}

export function assertConnectionMatchesManifestV2(
  connection: AccountConnectionV2,
  manifest: ConnectorManifestV2,
): void {
  assertConnectorManifestV2(manifest);
  assertAccountConnectionV2(connection);
  if (
    connection.provider !== manifest.provider ||
    connection.manifestId !== manifest.id ||
    connection.manifestHash !== manifest.manifestHash ||
    !manifest.authModes.includes(connection.authMode)
  ) {
    throw new TypeError("Connector connection does not match its manifest.");
  }
}

export function assertOptionMatchesConnectionV2(
  option: ResourceOptionV2,
  connection: AccountConnectionV2,
): void {
  assertResourceOptionV2(option);
  assertAccountConnectionV2(connection);
  if (
    option.connectionId !== connection.id ||
    option.provider !== connection.provider
  ) {
    throw new TypeError("Connector resource option lineage does not match.");
  }
}

export function assertGrantMatchesConnectionV2(
  grant: ResourceGrantV2,
  connection: AccountConnectionV2,
): void {
  assertResourceGrantV2(grant);
  assertAccountConnectionV2(connection);
  if (
    grant.connectionId !== connection.id ||
    grant.provider !== connection.provider ||
    grant.scope.tenantId !== connection.principal.tenantId ||
    grant.scope.userId !== connection.principal.userId
  ) {
    throw new TypeError("Connector resource grant lineage does not match.");
  }
}

export function assertGenerationMatchesGrantV2(
  generation: EvidenceGenerationV2,
  grant: ResourceGrantV2,
): void {
  assertEvidenceGenerationV2(generation);
  assertResourceGrantV2(grant);
  if (
    generation.connectionId !== grant.connectionId ||
    generation.grantId !== grant.id ||
    generation.scope.tenantId !== grant.scope.tenantId ||
    generation.scope.userId !== grant.scope.userId ||
    generation.scope.workspaceId !== grant.scope.workspaceId
  ) {
    throw new TypeError(
      "Connector evidence generation lineage does not match.",
    );
  }
}

/**
 * Runs the common response and lineage checks against a fixture-bound adapter.
 * Provider packages add their own zero-fetch and transport adversarial tests.
 */
export async function runConnectorConformanceV2(input: {
  readonly adapter: ConnectorAdapterV2;
  readonly classificationCeiling: ResourceGrantV2["classificationCeiling"];
  readonly connectRequest: ConnectRequestV2;
  readonly grantRequestId: string;
  readonly openSourceLocatorId?: string;
  readonly syncRequestId: string;
}): Promise<{
  readonly connection: AccountConnectionV2;
  readonly generation: EvidenceGenerationV2;
  readonly grant: ResourceGrantV2;
  readonly health: ConnectorHealthV2;
  readonly options: readonly ResourceOptionV2[];
}> {
  assertConnectorManifestV2(input.adapter.manifest);
  assertConnectRequestV2(input.connectRequest);
  const connection = await input.adapter.connect(input.connectRequest);
  assertConnectionMatchesManifestV2(connection, input.adapter.manifest);

  const connectionRequest: ConnectionRequestV2 = {
    connectionId: connection.id,
    contractVersion: CONNECTOR_FABRIC_V2_CONTRACT_VERSION,
    requestId: `${input.connectRequest.requestId}_resources`,
  };
  assertConnectionRequestV2(connectionRequest);
  const options = await input.adapter.discoverResources(connectionRequest);
  if (
    !Array.isArray(options) ||
    options.length === 0 ||
    options.length > 10_000
  ) {
    throw new TypeError(
      "Connector conformance requires bounded resource options.",
    );
  }
  for (const option of options)
    assertOptionMatchesConnectionV2(option, connection);
  const selected = options.find((option) => option.selectable);
  if (!selected)
    throw new TypeError(
      "Connector conformance requires a selectable resource.",
    );

  const grantRequest: GrantResourceRequestV2 = {
    classificationCeiling: input.classificationCeiling,
    connectionId: connection.id,
    contractVersion: CONNECTOR_FABRIC_V2_CONTRACT_VERSION,
    idempotencyKey: `${input.grantRequestId}_idem`,
    requestId: input.grantRequestId,
    resourceOptionId: selected.id,
  };
  assertGrantResourceRequestV2(grantRequest);
  const grant = await input.adapter.grantResource(grantRequest);
  assertGrantMatchesConnectionV2(grant, connection);

  const syncRequest: SyncResourceRequestV2 = {
    connectionId: connection.id,
    contractVersion: CONNECTOR_FABRIC_V2_CONTRACT_VERSION,
    grantId: grant.id,
    idempotencyKey: `${input.syncRequestId}_idem`,
    requestId: input.syncRequestId,
  };
  assertSyncResourceRequestV2(syncRequest);
  const generation = await input.adapter.sync(syncRequest);
  assertGenerationMatchesGrantV2(generation, grant);

  const healthRequest: ConnectionRequestV2 = {
    connectionId: connection.id,
    contractVersion: CONNECTOR_FABRIC_V2_CONTRACT_VERSION,
    requestId: `${input.connectRequest.requestId}_health`,
  };
  const health = await input.adapter.health(healthRequest);
  assertConnectorHealthV2(health);
  if (
    health.connectionId !== connection.id ||
    health.provider !== connection.provider
  ) {
    throw new TypeError("Connector health lineage does not match.");
  }

  if (input.openSourceLocatorId) {
    const openRequest: OpenSourceRequestV2 = {
      contractVersion: CONNECTOR_FABRIC_V2_CONTRACT_VERSION,
      locatorId: input.openSourceLocatorId,
      requestId: `${input.connectRequest.requestId}_open`,
    };
    assertOpenSourceRequestV2(openRequest);
    assertOpenSourceResultV2(await input.adapter.openSource(openRequest));
  }

  return { connection, generation, grant, health, options };
}

export function assertConnectorAdapterRequestV2(
  kind: "connect" | "connection" | "grant" | "sync" | "revoke" | "open",
  value: unknown,
): void {
  switch (kind) {
    case "connect":
      return assertConnectRequestV2(value);
    case "connection":
      return assertConnectionRequestV2(value);
    case "grant":
      return assertGrantResourceRequestV2(value);
    case "sync":
      return assertSyncResourceRequestV2(value);
    case "revoke":
      return assertRevokeRequestV2(value);
    case "open":
      return assertOpenSourceRequestV2(value);
  }
}

function assertLifecycleFacts(facts: ConnectorLifecycleFactsV2): void {
  for (const [label, value] of [
    ["active grant count", facts.activeGrantCount],
    ["eligible generation count", facts.eligibleCompleteGenerationCount],
  ] as const) {
    if (!Number.isSafeInteger(value) || value < 0 || value > 100_000) {
      throw new TypeError(`Connector ${label} is invalid.`);
    }
  }
}
