import {
  FOUNDATION_HARDENING_CONTRACT_VERSION,
  assertExactKeys,
  assertIdentifier,
  assertPositiveInteger,
  isRecord,
} from "./v2.js";

export const MODEL_EXECUTION_V2_CONTRACT_VERSION =
  FOUNDATION_HARDENING_CONTRACT_VERSION;

export interface ModelExecutionLimitsV2 {
  readonly maxBytes: number;
  readonly maxChunks: number;
  readonly maxCompletionTokens: number;
  readonly maxEventBytes: number;
  readonly maxLineBytes: number;
  readonly maxPromptTokens: number;
  readonly timeoutMs: number;
}

export interface ApprovedEndpointProfileV2 {
  readonly dataHandling: EndpointDataHandlingV2;
  readonly endpoint: string;
  readonly id: string;
  readonly kind: "approved_provider" | "generic_openai_compatible";
  readonly permittedModels: readonly string[];
  readonly trustPolicy: "approved" | "explicit_founder_opt_in";
}

export interface EndpointDataHandlingV2 {
  readonly acceptedClassifications: readonly (
    "confidential" | "internal" | "public" | "restricted"
  )[];
  readonly local: boolean;
  readonly residencies: readonly string[];
  readonly zeroRetention: boolean;
}

export interface ModelExecutionPolicyV2 {
  readonly contractVersion: typeof MODEL_EXECUTION_V2_CONTRACT_VERSION;
  readonly dataPolicy: ModelDataPolicyV2;
  readonly endpointProfile: ApprovedEndpointProfileV2;
  readonly limits: ModelExecutionLimitsV2;
}

export interface ModelDataPolicyV2 {
  readonly allowedClassifications: readonly (
    "confidential" | "internal" | "public" | "restricted"
  )[];
  readonly allowedResidencies: readonly string[];
  readonly localOnly: boolean;
  readonly zeroRetentionRequired: boolean;
}

export type ModelProviderEventV2 =
  | {
      readonly requestId: string;
      readonly type: "response.started";
    }
  | {
      readonly delta: string;
      readonly index: number;
      readonly requestId: string;
      readonly type: "response.delta";
    }
  | {
      readonly completionTokens: number;
      readonly requestId: string;
      readonly type: "response.completed";
    }
  | {
      readonly code:
        | "cancelled"
        | "invalid_event"
        | "limit_exceeded"
        | "network"
        | "provider"
        | "timeout";
      readonly requestId: string;
      readonly type: "response.failed";
    };

export function assertModelExecutionPolicyV2(
  value: unknown,
): asserts value is ModelExecutionPolicyV2 {
  if (!isRecord(value))
    throw new TypeError("Model execution policy is required.");
  assertExactKeys(
    value,
    ["contractVersion", "dataPolicy", "endpointProfile", "limits"],
    "Model execution policy",
  );
  if (value.contractVersion !== MODEL_EXECUTION_V2_CONTRACT_VERSION)
    throw new TypeError("Unsupported model execution v2 contract.");
  assertApprovedEndpointProfileV2(value.endpointProfile);
  assertModelExecutionLimitsV2(value.limits);
  assertModelDataPolicyV2(value.dataPolicy);
  assertDataPolicySupported(value.dataPolicy, value.endpointProfile);
}

export function assertModelExecutionLimitsV2(
  value: unknown,
): asserts value is ModelExecutionLimitsV2 {
  if (!isRecord(value))
    throw new TypeError("Model execution limits are required.");
  assertExactKeys(
    value,
    [
      "maxBytes",
      "maxChunks",
      "maxCompletionTokens",
      "maxEventBytes",
      "maxLineBytes",
      "maxPromptTokens",
      "timeoutMs",
    ],
    "Model execution limits",
  );
  const {
    maxBytes,
    maxChunks,
    maxCompletionTokens,
    maxEventBytes,
    maxLineBytes,
    maxPromptTokens,
    timeoutMs,
  } = value;
  for (const [key, limit] of [
    ["maxBytes", maxBytes],
    ["maxChunks", maxChunks],
    ["maxCompletionTokens", maxCompletionTokens],
    ["maxEventBytes", maxEventBytes],
    ["maxLineBytes", maxLineBytes],
    ["maxPromptTokens", maxPromptTokens],
    ["timeoutMs", timeoutMs],
  ] as const) {
    assertPositiveInteger(limit, `Model execution ${key}`);
  }
  if (
    typeof maxBytes !== "number" ||
    typeof maxChunks !== "number" ||
    typeof maxCompletionTokens !== "number" ||
    typeof maxEventBytes !== "number" ||
    typeof maxLineBytes !== "number" ||
    typeof maxPromptTokens !== "number" ||
    typeof timeoutMs !== "number" ||
    maxBytes > 50_000_000 ||
    maxChunks > 100_000 ||
    maxCompletionTokens > 1_000_000 ||
    maxEventBytes > 5_000_000 ||
    maxLineBytes > 1_000_000 ||
    maxPromptTokens > 1_000_000 ||
    maxLineBytes > maxEventBytes ||
    maxEventBytes > maxBytes ||
    timeoutMs > 300_000
  ) {
    throw new TypeError(
      "Model execution limits exceed founder-alpha safety ceilings.",
    );
  }
}

export function assertModelDataPolicyV2(
  value: unknown,
): asserts value is ModelDataPolicyV2 {
  if (!isRecord(value)) throw new TypeError("Model data policy is required.");
  assertExactKeys(
    value,
    [
      "allowedClassifications",
      "allowedResidencies",
      "localOnly",
      "zeroRetentionRequired",
    ],
    "Model data policy",
  );
  if (typeof value.localOnly !== "boolean")
    throw new TypeError("Model data policy localOnly is required.");
  if (typeof value.zeroRetentionRequired !== "boolean")
    throw new TypeError("Model data policy zeroRetentionRequired is required.");
  if (
    !Array.isArray(value.allowedClassifications) ||
    value.allowedClassifications.length === 0 ||
    value.allowedClassifications.some(
      (item) =>
        item !== "public" &&
        item !== "internal" &&
        item !== "confidential" &&
        item !== "restricted",
    )
  ) {
    throw new TypeError("Model data classifications are invalid.");
  }
  if (
    !Array.isArray(value.allowedResidencies) ||
    value.allowedResidencies.some(
      (item) => typeof item !== "string" || item.trim().length === 0,
    )
  ) {
    throw new TypeError("Model data residencies are invalid.");
  }
}

export function assertApprovedEndpointProfileV2(
  value: unknown,
): asserts value is ApprovedEndpointProfileV2 {
  if (!isRecord(value)) throw new TypeError("Endpoint profile is required.");
  assertExactKeys(
    value,
    [
      "dataHandling",
      "endpoint",
      "id",
      "kind",
      "permittedModels",
      "trustPolicy",
    ],
    "Endpoint profile",
  );
  assertIdentifier(value.id, "Endpoint profile id");
  assertEndpointDataHandlingV2(value.dataHandling);
  if (typeof value.endpoint !== "string")
    throw new TypeError("Endpoint profile endpoint is required.");
  let endpoint: URL;
  try {
    endpoint = new URL(value.endpoint);
  } catch {
    throw new TypeError("Endpoint profile endpoint must be an absolute URL.");
  }
  const loopback =
    endpoint.hostname === "127.0.0.1" || endpoint.hostname === "localhost";
  if (
    endpoint.username ||
    endpoint.password ||
    endpoint.hash ||
    (endpoint.protocol !== "https:" &&
      !(endpoint.protocol === "http:" && loopback))
  ) {
    throw new TypeError(
      "Endpoint profile must use credential-free HTTPS or explicit HTTP loopback.",
    );
  }
  if (value.dataHandling.local !== loopback) {
    throw new TypeError(
      "Endpoint profile local data handling must match its endpoint.",
    );
  }
  if (
    value.kind !== "approved_provider" &&
    value.kind !== "generic_openai_compatible"
  )
    throw new TypeError("Endpoint profile kind is unsupported.");
  if (
    value.trustPolicy !== "approved" &&
    value.trustPolicy !== "explicit_founder_opt_in"
  )
    throw new TypeError("Endpoint trust policy is unsupported.");
  if (
    value.kind === "generic_openai_compatible" &&
    value.trustPolicy !== "explicit_founder_opt_in"
  ) {
    throw new TypeError("Generic endpoints require explicit founder opt-in.");
  }
  if (
    !Array.isArray(value.permittedModels) ||
    value.permittedModels.length === 0
  )
    throw new TypeError("Endpoint profile permittedModels are required.");
  for (const model of value.permittedModels) assertProviderModelName(model);
}

function assertProviderModelName(value: unknown): void {
  if (
    typeof value !== "string" ||
    value.length > 256 ||
    !/^~?[A-Za-z0-9][A-Za-z0-9._:/-]{0,255}$/.test(value) ||
    value.includes("..") ||
    value.includes("//")
  ) {
    throw new TypeError("Endpoint profile model is invalid.");
  }
}

function assertEndpointDataHandlingV2(
  value: unknown,
): asserts value is EndpointDataHandlingV2 {
  if (!isRecord(value))
    throw new TypeError("Endpoint data handling is required.");
  assertExactKeys(
    value,
    ["acceptedClassifications", "local", "residencies", "zeroRetention"],
    "Endpoint data handling",
  );
  if (
    typeof value.local !== "boolean" ||
    typeof value.zeroRetention !== "boolean"
  )
    throw new TypeError("Endpoint data handling flags are required.");
  if (
    !Array.isArray(value.acceptedClassifications) ||
    value.acceptedClassifications.length === 0 ||
    value.acceptedClassifications.some(
      (item) =>
        item !== "public" &&
        item !== "internal" &&
        item !== "confidential" &&
        item !== "restricted",
    )
  ) {
    throw new TypeError("Endpoint data classifications are invalid.");
  }
  if (
    !Array.isArray(value.residencies) ||
    value.residencies.some(
      (item) => typeof item !== "string" || item.trim().length === 0,
    )
  ) {
    throw new TypeError("Endpoint data residencies are invalid.");
  }
}

function assertDataPolicySupported(
  policy: ModelDataPolicyV2,
  profile: ApprovedEndpointProfileV2,
): void {
  if (policy.localOnly && !profile.dataHandling.local)
    throw new TypeError("Model data policy requires a local endpoint.");
  if (policy.zeroRetentionRequired && !profile.dataHandling.zeroRetention)
    throw new TypeError("Endpoint profile does not satisfy zero retention.");
  for (const classification of policy.allowedClassifications) {
    if (!profile.dataHandling.acceptedClassifications.includes(classification))
      throw new TypeError(
        "Endpoint profile does not accept the requested data classification.",
      );
  }
  if (
    policy.allowedResidencies.length > 0 &&
    !policy.allowedResidencies.some((residency) =>
      profile.dataHandling.residencies.includes(residency),
    )
  ) {
    throw new TypeError(
      "Endpoint profile does not satisfy the requested data residency.",
    );
  }
}

/** Validates provider output before it can be emitted into the canonical stream. */
export function assertModelProviderEventV2(
  value: unknown,
): asserts value is ModelProviderEventV2 {
  if (!isRecord(value))
    throw new TypeError("Model provider event is required.");
  assertIdentifier(value.requestId, "Model provider event requestId");
  switch (value.type) {
    case "response.started":
      assertExactKeys(
        value,
        ["requestId", "type"],
        "Model provider started event",
      );
      return;
    case "response.delta":
      assertExactKeys(
        value,
        ["delta", "index", "requestId", "type"],
        "Model provider delta event",
      );
      if (typeof value.delta !== "string" || value.delta.length === 0) {
        throw new TypeError("Model provider delta is required.");
      }
      if (
        typeof value.index !== "number" ||
        !Number.isSafeInteger(value.index) ||
        value.index < 0
      ) {
        throw new TypeError("Model provider delta index is invalid.");
      }
      return;
    case "response.completed":
      assertExactKeys(
        value,
        ["completionTokens", "requestId", "type"],
        "Model provider completed event",
      );
      assertPositiveInteger(
        value.completionTokens,
        "Model provider completionTokens",
      );
      return;
    case "response.failed":
      assertExactKeys(
        value,
        ["code", "requestId", "type"],
        "Model provider failed event",
      );
      if (
        value.code !== "cancelled" &&
        value.code !== "invalid_event" &&
        value.code !== "limit_exceeded" &&
        value.code !== "network" &&
        value.code !== "provider" &&
        value.code !== "timeout"
      ) {
        throw new TypeError("Model provider failed event code is invalid.");
      }
      return;
    default:
      throw new TypeError("Model provider event type is unsupported.");
  }
}
