import {
  assertAuthenticatedControlPlaneSessionV2,
  type AuthenticatedControlPlaneSessionV2,
} from "./control-plane.js";
import type { SourceCitation } from "./workspace.js";
import type { DataClassification } from "./memory.js";
import {
  FOUNDATION_HARDENING_CONTRACT_VERSION,
  assertCanonicalScopeV2,
  assertExactKeys,
  assertIdentifier,
  assertNonEmptyString,
  assertPositiveInteger,
  assertTimestamp,
  isRecord,
  type CanonicalScopeV2,
} from "./v2.js";

export const DESKTOP_CHAT_V2_CONTRACT_VERSION =
  FOUNDATION_HARDENING_CONTRACT_VERSION;
export const DESKTOP_CHAT_STREAM_V3_CONTRACT_VERSION = "2026-08-13" as const;
export const DESKTOP_CHAT_STREAM_V4_CONTRACT_VERSION = "2026-08-30" as const;
export const ROUTE_CHOICE_V1_CONTRACT_VERSION = "2026-12-22" as const;

export const LEGACY_AUTO_ROUTE_CHOICES_V1 = [
  "auto:economy",
  "auto:balanced",
  "auto:maximum",
  "auto:local",
  "auto:custom",
] as const;

export type LegacyAutoRouteChoiceV1 =
  (typeof LEGACY_AUTO_ROUTE_CHOICES_V1)[number];

export const AUTO_ROUTE_CHOICES_V1 = [
  "auto",
  ...LEGACY_AUTO_ROUTE_CHOICES_V1,
] as const;

export type AutoRouteChoiceV1 = (typeof AUTO_ROUTE_CHOICES_V1)[number];

export type AutoRoutePresetTierV1 = "balanced" | "economy" | "maximum";

export type DecodedModelRouteChoiceV1 =
  | {
      readonly contractVersion: typeof ROUTE_CHOICE_V1_CONTRACT_VERSION;
      readonly displayLabel: string;
      readonly effectivePreset?: string;
      readonly kind: "auto_default";
      readonly raw: "auto";
      readonly usesDefaultPreset: true;
    }
  | {
      readonly contractVersion: typeof ROUTE_CHOICE_V1_CONTRACT_VERSION;
      readonly displayLabel: string;
      readonly kind: "auto_preset";
      readonly preset: AutoRoutePresetTierV1;
      readonly raw: "auto:balanced" | "auto:economy" | "auto:maximum";
      readonly usesDefaultPreset: false;
    }
  | {
      readonly contractVersion: typeof ROUTE_CHOICE_V1_CONTRACT_VERSION;
      readonly displayLabel: string;
      readonly kind: "auto_local";
      readonly localOnly: true;
      readonly raw: "auto:local";
      readonly usesDefaultPreset: false;
    }
  | {
      readonly approach: "custom";
      readonly contractVersion: typeof ROUTE_CHOICE_V1_CONTRACT_VERSION;
      readonly displayLabel: string;
      readonly kind: "auto_custom";
      readonly raw: "auto:custom";
      readonly usesDefaultPreset: false;
    }
  | {
      readonly contractVersion: typeof ROUTE_CHOICE_V1_CONTRACT_VERSION;
      readonly displayLabel: string;
      readonly kind: "provider";
      readonly modelId?: string;
      readonly providerId: string;
      readonly raw: string;
      readonly usesDefaultPreset: false;
    };

const EXPLICIT_MODEL_ID_PATTERN_V1 = /^~?[A-Za-z0-9][A-Za-z0-9._:/-]{0,255}$/u;

const EFFECTIVE_PRESET_DISPLAY_LABELS_V1: Readonly<Record<string, string>> = {
  autonomous_value: "Economy",
  balanced: "Balanced",
  cheapest_verified: "Economy",
  custom: "Custom",
  economy: "Economy",
  local_only: "Local only",
  maximum: "Maximum",
  maximum_quality: "Maximum",
  speed: "Speed",
  subscription_first: "Subscription first",
};

/** Formats bare `"auto"` consistently as `"Use default · [effective preset]"`. */
export function formatDefaultAutoLabel(effectivePreset?: string): string {
  const key = effectivePreset?.trim().toLowerCase() ?? "";
  const presetLabel =
    EFFECTIVE_PRESET_DISPLAY_LABELS_V1[key] ??
    (key.length > 0 ? key.replaceAll("_", " ") : "Balanced");
  return `Use default · ${presetLabel}`;
}

export function isValidExplicitModelIdV1(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length >= 1 &&
    value.length <= 256 &&
    EXPLICIT_MODEL_ID_PATTERN_V1.test(value) &&
    !value.includes("..") &&
    !value.includes("//")
  );
}

export function assertExplicitModelIdV1(
  value: unknown,
  label = "Model identifier",
): asserts value is string {
  if (!isValidExplicitModelIdV1(value)) {
    throw new TypeError(
      `${label} is invalid. Provide an allowlisted model identifier separately from the provider route.`,
    );
  }
}

export interface DecodeModelRouteChoiceOptionsV1 {
  readonly allowlist?: readonly string[] | ReadonlySet<string>;
  readonly effectivePreset?: string;
  readonly label?: string;
  readonly modelId?: unknown;
}

/**
 * Strictly decodes bare `"auto"`, all five legacy prefixed values
 * (`auto:economy`, `auto:balanced`, `auto:maximum`, `auto:local`,
 * `auto:custom`), and explicit route identifiers while keeping explicit model
 * IDs separate and failing closed on unknown choices.
 */
export function decodeModelRouteChoiceV1(
  value: unknown,
  options?: DecodeModelRouteChoiceOptionsV1,
): DecodedModelRouteChoiceV1 {
  const label = options?.label ?? "Model route";
  const effectivePreset = options?.effectivePreset;
  let validatedModelId: string | undefined;
  if (options?.modelId !== undefined) {
    assertExplicitModelIdV1(options.modelId, `${label} modelId`);
    validatedModelId = options.modelId;
  }
  if (typeof value !== "string" || value.length === 0) {
    throw new TypeError(
      `${label} is required. Choose "${formatDefaultAutoLabel(effectivePreset)}" (auto), auto:economy, auto:balanced, auto:maximum, auto:local, auto:custom, or an approved provider route.`,
    );
  }
  if (value !== value.trim()) {
    throw new TypeError(
      `${label} "${value}" contains leading or trailing whitespace. Choose auto, one of the supported auto:* presets, or an approved provider route.`,
    );
  }
  if (value === "auto") {
    return {
      contractVersion: ROUTE_CHOICE_V1_CONTRACT_VERSION,
      displayLabel: formatDefaultAutoLabel(effectivePreset),
      ...(effectivePreset !== undefined ? { effectivePreset } : {}),
      kind: "auto_default",
      raw: "auto",
      usesDefaultPreset: true,
    };
  }
  if (value === "auto:economy") {
    return {
      contractVersion: ROUTE_CHOICE_V1_CONTRACT_VERSION,
      displayLabel: "Economy",
      kind: "auto_preset",
      preset: "economy",
      raw: "auto:economy",
      usesDefaultPreset: false,
    };
  }
  if (value === "auto:balanced") {
    return {
      contractVersion: ROUTE_CHOICE_V1_CONTRACT_VERSION,
      displayLabel: "Balanced",
      kind: "auto_preset",
      preset: "balanced",
      raw: "auto:balanced",
      usesDefaultPreset: false,
    };
  }
  if (value === "auto:maximum") {
    return {
      contractVersion: ROUTE_CHOICE_V1_CONTRACT_VERSION,
      displayLabel: "Maximum",
      kind: "auto_preset",
      preset: "maximum",
      raw: "auto:maximum",
      usesDefaultPreset: false,
    };
  }
  if (value === "auto:local") {
    return {
      contractVersion: ROUTE_CHOICE_V1_CONTRACT_VERSION,
      displayLabel: "Local only",
      kind: "auto_local",
      localOnly: true,
      raw: "auto:local",
      usesDefaultPreset: false,
    };
  }
  if (value === "auto:custom") {
    return {
      approach: "custom",
      contractVersion: ROUTE_CHOICE_V1_CONTRACT_VERSION,
      displayLabel: "Custom",
      kind: "auto_custom",
      raw: "auto:custom",
      usesDefaultPreset: false,
    };
  }
  if (
    value.toLowerCase() === "auto" ||
    value.toLowerCase().startsWith("auto:")
  ) {
    throw new TypeError(
      `${label} "${value}" is unsupported. Use "auto" (${formatDefaultAutoLabel(effectivePreset)}), "auto:economy", "auto:balanced", "auto:maximum", "auto:local", or "auto:custom".`,
    );
  }
  if (value.includes("/") || value.includes(":")) {
    throw new TypeError(
      `${label} "${value}" cannot embed an explicit model ID. Pass the allowlisted provider route and modelId separately.`,
    );
  }
  if (options?.allowlist !== undefined) {
    const allowed =
      options.allowlist instanceof Set
        ? options.allowlist.has(value)
        : Array.isArray(options.allowlist)
          ? options.allowlist.includes(value)
          : false;
    if (!allowed) {
      throw new TypeError(
        `${label} "${value}" is not an approved provider route. Choose "auto" (${formatDefaultAutoLabel(effectivePreset)}), auto:economy, auto:balanced, auto:maximum, auto:local, auto:custom, or an approved provider route.`,
      );
    }
  } else {
    assertIdentifier(value, label);
  }
  return {
    contractVersion: ROUTE_CHOICE_V1_CONTRACT_VERSION,
    displayLabel: value,
    kind: "provider",
    ...(validatedModelId !== undefined ? { modelId: validatedModelId } : {}),
    providerId: value,
    raw: value,
    usesDefaultPreset: false,
  };
}

export function assertModelRouteChoiceV1(
  value: unknown,
  label = "Model route",
  options?: Omit<DecodeModelRouteChoiceOptionsV1, "label">,
): asserts value is string {
  decodeModelRouteChoiceV1(value, { ...options, label });
}

export interface DesktopChatRequestV2 {
  readonly contractVersion: typeof DESKTOP_CHAT_V2_CONTRACT_VERSION;
  readonly conversationId: string;
  readonly modelRoute: string;
  readonly prompt: string;
}

/** Internal service-only augmentation; authority and execution identity are main-owned. */
export interface AuthenticatedDesktopChatRequestV2 {
  readonly idempotencyKey: string;
  /** Main-derived; the renderer cannot lower this classification. */
  readonly inputClassification: DataClassification;
  readonly request: DesktopChatRequestV2;
  readonly session: AuthenticatedControlPlaneSessionV2;
  readonly taskId: string;
}

export interface DesktopChatCitationV2 {
  readonly citation: SourceCitation;
  readonly conversationId: string;
  readonly scope: CanonicalScopeV2;
  readonly taskId: string;
}

/** Safe, main-derived audit summary; never contains credentials or endpoints. */
export interface DesktopChatRouteSummaryV2 {
  readonly model: string;
  readonly profileId: string;
  readonly provider: string;
  readonly reason: string;
}

/** Main-derived status only; it never exposes tool arguments or native IDs. */
export interface DesktopChatToolProgressV1 {
  readonly label: string;
  readonly phase: "completed" | "proposed" | "running";
  readonly round: number;
}

/** Main-derived token and cost usage summary attached to `chat.completed`. */
export interface DesktopChatUsageSummaryV1 {
  readonly cacheCreationTokens?: number;
  readonly cacheReadTokens?: number;
  readonly completionTokens: number;
  readonly costUsd?: number;
  readonly model: string;
  readonly promptTokens: number;
  readonly provider: string;
}

/**
 * Compatibility name for the v2 desktop-chat API's independently versioned
 * stream. Stream events use the 2026-08-30 V4 contract so route decisions and
 * generic tool progress can be projected without changing the request contract.
 */
export interface DesktopChatStreamEventV2 {
  readonly contractVersion: typeof DESKTOP_CHAT_STREAM_V4_CONTRACT_VERSION;
  readonly citation?: DesktopChatCitationV2;
  readonly content?: string;
  readonly conversationId: string;
  readonly occurredAt: string;
  readonly requestId: string;
  readonly route?: DesktopChatRouteSummaryV2;
  readonly sequence: number;
  readonly taskId: string;
  readonly toolProgress?: DesktopChatToolProgressV1;
  readonly type:
    | "chat.citation"
    | "chat.completed"
    | "chat.delta"
    | "chat.routed"
    | "chat.response_reset"
    | "chat.started"
    | "chat.tool_progress";
  readonly usage?: DesktopChatUsageSummaryV1;
}

export function assertDesktopChatRequestV2(
  value: unknown,
): asserts value is DesktopChatRequestV2 {
  if (!isRecord(value))
    throw new TypeError("Desktop chat request is required.");
  assertExactKeys(
    value,
    ["contractVersion", "conversationId", "modelRoute", "prompt"],
    "Desktop chat request",
  );
  if (value.contractVersion !== DESKTOP_CHAT_V2_CONTRACT_VERSION) {
    throw new TypeError("Unsupported desktop chat v2 contract.");
  }
  assertIdentifier(value.conversationId, "Desktop chat conversationId");
  assertModelRouteChoiceV1(value.modelRoute, "Desktop chat modelRoute");
  assertNonEmptyString(value.prompt, "Desktop chat prompt");
  if (value.prompt.length > 32_000)
    throw new TypeError("Desktop chat prompt exceeds the local safety limit.");
}

export function assertAuthenticatedDesktopChatRequestV2(
  value: unknown,
): asserts value is AuthenticatedDesktopChatRequestV2 {
  if (!isRecord(value))
    throw new TypeError("Authenticated desktop chat request is required.");
  assertExactKeys(
    value,
    ["idempotencyKey", "inputClassification", "request", "session", "taskId"],
    "Authenticated desktop chat request",
  );
  assertDesktopChatRequestV2(value.request);
  assertAuthenticatedControlPlaneSessionV2(value.session);
  if (
    !["public", "internal", "confidential", "restricted"].includes(
      String(value.inputClassification),
    )
  ) {
    throw new TypeError("Desktop chat input classification is invalid.");
  }
  assertIdentifier(value.idempotencyKey, "Desktop chat idempotencyKey");
  assertIdentifier(value.taskId, "Desktop chat taskId");
}

export function assertDesktopChatStreamEventV2(
  value: unknown,
): asserts value is DesktopChatStreamEventV2 {
  if (!isRecord(value))
    throw new TypeError("Desktop chat stream event is required.");
  assertExactKeys(
    value,
    [
      "contractVersion",
      "citation",
      "content",
      "conversationId",
      "occurredAt",
      "requestId",
      "sequence",
      "route",
      "taskId",
      "toolProgress",
      "type",
      "usage",
    ],
    "Desktop chat stream event",
  );
  if (value.contractVersion !== DESKTOP_CHAT_STREAM_V4_CONTRACT_VERSION) {
    throw new TypeError("Unsupported desktop chat stream contract.");
  }
  for (const key of ["conversationId", "requestId", "taskId"] as const)
    assertIdentifier(value[key], `Desktop chat stream ${key}`);
  assertTimestamp(value.occurredAt, "Desktop chat stream occurredAt");
  assertPositiveInteger(value.sequence, "Desktop chat stream sequence");
  if (
    ![
      "chat.citation",
      "chat.completed",
      "chat.delta",
      "chat.routed",
      "chat.response_reset",
      "chat.started",
      "chat.tool_progress",
    ].includes(String(value.type))
  ) {
    throw new TypeError("Desktop chat stream type is unsupported.");
  }
  if (
    value.type === "chat.delta" &&
    (typeof value.content !== "string" || value.content.length === 0)
  ) {
    throw new TypeError("Desktop chat delta events require content.");
  }
  if (value.type === "chat.citation")
    assertDesktopChatCitationV2(value.citation);
  if (value.type === "chat.routed")
    assertDesktopChatRouteSummaryV2(value.route);
  if (value.type === "chat.tool_progress")
    assertDesktopChatToolProgressV1(value.toolProgress);
  if (value.usage !== undefined) assertDesktopChatUsageSummaryV1(value.usage);
  if (
    value.type === "chat.response_reset" &&
    (value.content !== undefined ||
      value.citation !== undefined ||
      value.route !== undefined ||
      value.toolProgress !== undefined ||
      value.usage !== undefined)
  ) {
    throw new TypeError("Desktop chat response-reset events must be empty.");
  }
}

export function assertDesktopChatUsageSummaryV1(
  value: unknown,
): asserts value is DesktopChatUsageSummaryV1 {
  if (!isRecord(value))
    throw new TypeError("Desktop chat usage summary is required.");
  assertExactKeys(
    value,
    [
      "cacheCreationTokens",
      "cacheReadTokens",
      "completionTokens",
      "costUsd",
      "model",
      "promptTokens",
      "provider",
    ],
    "Desktop chat usage summary",
  );
  assertNonNegativeInteger(
    value.promptTokens,
    "Desktop chat usage promptTokens",
  );
  assertNonNegativeInteger(
    value.completionTokens,
    "Desktop chat usage completionTokens",
  );
  if (value.cacheReadTokens !== undefined) {
    assertNonNegativeInteger(
      value.cacheReadTokens,
      "Desktop chat usage cacheReadTokens",
    );
  }
  if (value.cacheCreationTokens !== undefined) {
    assertNonNegativeInteger(
      value.cacheCreationTokens,
      "Desktop chat usage cacheCreationTokens",
    );
  }
  if (
    value.costUsd !== undefined &&
    (typeof value.costUsd !== "number" ||
      !Number.isFinite(value.costUsd) ||
      value.costUsd < 0)
  ) {
    throw new TypeError(
      "Desktop chat usage costUsd must be a non-negative finite number.",
    );
  }
  assertNonEmptyString(value.model, "Desktop chat usage model");
  assertNonEmptyString(value.provider, "Desktop chat usage provider");
}

function assertNonNegativeInteger(
  value: unknown,
  label: string,
): asserts value is number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new TypeError(`${label} must be a non-negative integer.`);
  }
}

function assertDesktopChatToolProgressV1(
  value: unknown,
): asserts value is DesktopChatToolProgressV1 {
  if (!isRecord(value))
    throw new TypeError("Desktop chat tool progress is required.");
  assertExactKeys(
    value,
    ["label", "phase", "round"],
    "Desktop chat tool progress",
  );
  assertNonEmptyString(value.label, "Desktop chat tool progress label");
  if (value.label.length > 160)
    throw new TypeError("Desktop chat tool progress label is too long.");
  if (
    value.phase !== "proposed" &&
    value.phase !== "running" &&
    value.phase !== "completed"
  ) {
    throw new TypeError("Desktop chat tool progress phase is unsupported.");
  }
  assertPositiveInteger(value.round, "Desktop chat tool progress round");
}

function assertDesktopChatRouteSummaryV2(
  value: unknown,
): asserts value is DesktopChatRouteSummaryV2 {
  if (!isRecord(value))
    throw new TypeError("Desktop chat route summary is required.");
  assertExactKeys(
    value,
    ["model", "profileId", "provider", "reason"],
    "Desktop chat route summary",
  );
  for (const key of ["model", "profileId", "provider", "reason"] as const) {
    assertNonEmptyString(value[key], `Desktop chat route ${key}`);
  }
}

function assertDesktopChatCitationV2(
  value: unknown,
): asserts value is DesktopChatCitationV2 {
  if (!isRecord(value))
    throw new TypeError("Desktop chat citation is required.");
  assertExactKeys(
    value,
    ["citation", "conversationId", "scope", "taskId"],
    "Desktop chat citation",
  );
  for (const key of ["conversationId", "taskId"] as const)
    assertIdentifier(value[key], `Desktop chat citation ${key}`);
  assertCanonicalScopeV2(value.scope, "Desktop chat citation scope");
  if (
    !isRecord(value.citation) ||
    typeof value.citation.sourceId !== "string" ||
    typeof value.citation.versionId !== "string"
  ) {
    throw new TypeError(
      "Desktop chat citation must contain a canonical source citation.",
    );
  }
}
