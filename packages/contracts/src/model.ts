/**
 * Canonical provider-independent model contracts.
 * These types correspond to the versioned JSON schemas in ../schemas.
 */
import {
  effectiveDataClassification,
  type DataClassification,
} from "./memory.js";
import { assertExactKeys, assertTimestamp, isRecord } from "./v2.js";

/**
 * 11F-1 updates this repository-owned model contract atomically. Provider SDK
 * and provider-native tool types remain adapter-edge implementation details.
 */
export const MODEL_CONTRACT_VERSION = "2026-08-30" as const;

export const MODEL_THINKING_SIGNATURE_MAX_LENGTH = 1_000_000;

export const MODEL_TOOL_PROTOCOL_LIMITS = {
  maxArgumentBytesPerCall: 131_072,
  maxArgumentBytesTotal: 393_216,
  // Depth and keys stay well inside the per-call byte cap, which is what
  // bounds parsing; documents.create needs slides, charts and series.
  maxArgumentDepth: 8,
  maxArgumentKeys: 2_048,
  // Room for a whole source file or a patch from the coding agent.
  maxArgumentStringLength: 98_304,
  maxCalls: 16,
  maxDescriptionLength: 4_096,
  maxResultContentLength: 131_072,
  maxSchemaDescriptionLength: 1_024,
  maxSchemaNodes: 512,
  maxToolNameLength: 64,
  // Built-in tools plus connected services and MCP servers; each costs
  // prompt tokens, so MCP servers are capped separately.
  maxTools: 128,
} as const;

export const MODEL_IMAGE_URL_MAX_LENGTH = 4_194_304;
export const MODEL_TOOL_RESULT_MAX_IMAGES = 16;

export type JsonPrimitive = boolean | null | number | string;
export type JsonValue =
  JsonPrimitive | JsonValue[] | { [key: string]: JsonValue };
export type JsonObject = { [key: string]: JsonValue };

export type ModelRole =
  "planner" | "reasoner" | "extractor" | "vision" | "executor" | "verifier";

export type CanonicalMessageRole = "assistant" | "system" | "tool" | "user";
export type SourceTrust = "external" | "system" | "user" | "verified";

export interface TextContentBlock {
  readonly type: "text";
  readonly text: string;
}

export interface ThinkingContentBlock {
  readonly redacted?: boolean;
  readonly signature?: string;
  readonly thinking: string;
  readonly type: "thinking";
}

export interface ImageContentBlock {
  readonly mediaType: "image/jpeg" | "image/png" | "image/webp";
  readonly type: "image";
  readonly url: string;
}

/**
 * The accepted input-schema subset is deliberately closed: object, array,
 * string, number, integer and boolean only. It does not support references,
 * composition, formats, remote resolution or implicit additional properties.
 */
export type ModelToolInputSchema = JsonObject;

export interface ModelToolDefinition {
  readonly description: string;
  readonly inputSchema: ModelToolInputSchema;
  readonly name: string;
}

export type ModelToolChoice =
  | "auto"
  | "none"
  | "required"
  | { readonly name: string; readonly type: "tool" };

/**
 * A lower-trust model request. The argument text is schema-validated JSON but
 * is never an executor instruction, permission, ActionIntent or task identity.
 */
export interface ModelToolCallContentBlock {
  readonly argumentsJson: string;
  readonly id: string;
  readonly name: string;
  readonly type: "tool_call";
}

/**
 * A lower-trust result linked to one prior call. Scope, classification,
 * authority and any future idempotency are owned by trusted runtime code.
 */
export interface ModelToolResultContentBlock {
  readonly content: string;
  readonly images?: readonly ImageContentBlock[];
  readonly name: string;
  readonly status: "error" | "success";
  readonly toolCallId: string;
  readonly truncated: boolean;
  readonly type: "tool_result";
}

export type ModelAssistantContentBlock =
  ModelToolCallContentBlock | TextContentBlock | ThinkingContentBlock;

export type CanonicalContentBlock =
  | ImageContentBlock
  | ModelToolCallContentBlock
  | ModelToolResultContentBlock
  | TextContentBlock
  | ThinkingContentBlock;

export interface CanonicalMessage {
  readonly content: readonly CanonicalContentBlock[];
  readonly id: string;
  readonly role: CanonicalMessageRole;
  readonly sourceTrust: SourceTrust;
}

export interface ModelRequirements {
  /** Every classification represented in the messages, derived by trusted code. */
  readonly dataClassifications: readonly DataClassification[];
  /** Highest classification actually represented in the outbound request. */
  readonly effectiveDataClassification: DataClassification;
  readonly dataResidency?: readonly string[];
  readonly jsonSchema?: boolean;
  readonly localOnly?: boolean;
  readonly maxCostGbp?: number;
  readonly maxLatencyMs?: number;
  readonly minContextTokens?: number;
  /** True exactly when a model-visible tool manifest is present. */
  readonly toolCalling?: boolean;
  readonly vision?: boolean;
  readonly zeroRetention?: boolean;
}

export interface ModelPromptCacheOptions {
  readonly enabled: boolean;
  readonly key?: string;
}

export interface ModelRequest {
  readonly contractVersion: typeof MODEL_CONTRACT_VERSION;
  readonly id: string;
  readonly messages: readonly CanonicalMessage[];
  readonly model: string;
  /** An explicit provider-independent parallel call policy. */
  readonly parallelToolCalls?: boolean;
  readonly promptCache?: ModelPromptCacheOptions;
  /**
   * "low" on a step that needs little or when the owner asked for a quick
   * answer; "high" when they asked for a thorough one. Left out, the provider's
   * own default applies. Adapters that have no such control ignore it.
   */
  readonly reasoningEffort?: "high" | "low";
  readonly requirements: ModelRequirements;
  readonly role: ModelRole;
  readonly taskId: string;
  readonly toolChoice?: ModelToolChoice;
  readonly tools?: readonly ModelToolDefinition[];
}

export interface ModelUsage {
  readonly cacheCreationTokens?: number;
  readonly cacheReadTokens?: number;
  readonly completionTokens: number;
  readonly promptTokens: number;
  readonly totalTokens: number;
}

export type ModelFinishReason = "length" | "stop" | "tool_call" | "unknown";

export interface ModelStartedEvent {
  readonly model: string;
  readonly occurredAt: string;
  readonly provider: string;
  readonly requestId: string;
  readonly type: "response.started";
}

export interface ModelDeltaEvent {
  readonly delta: TextContentBlock;
  readonly index: number;
  readonly requestId: string;
  readonly type: "response.delta";
}

export interface ModelThinkingDeltaEvent {
  readonly delta: string;
  readonly index?: number;
  readonly requestId: string;
  readonly signature?: string;
  readonly type: "thinking_delta";
}

export interface ModelToolCallStartedEvent {
  readonly index: number;
  readonly name: string;
  readonly requestId: string;
  readonly toolCallId: string;
  readonly type: "response.tool_call.started";
}

export interface ModelToolCallArgumentsDeltaEvent {
  readonly delta: string;
  readonly index: number;
  readonly requestId: string;
  readonly toolCallId: string;
  readonly type: "response.tool_call.arguments.delta";
}

export interface ModelToolCallCompletedEvent {
  readonly index: number;
  readonly requestId: string;
  readonly toolCall: ModelToolCallContentBlock;
  readonly type: "response.tool_call.completed";
}

export interface ModelCompletedEvent {
  readonly content: readonly ModelAssistantContentBlock[];
  readonly finishReason: ModelFinishReason;
  readonly model: string;
  readonly occurredAt: string;
  readonly provider: string;
  readonly requestId: string;
  readonly type: "response.completed";
  readonly usage: ModelUsage;
}

export interface ModelFailedEvent {
  readonly error: RedactedModelError;
  readonly occurredAt: string;
  readonly requestId: string;
  readonly type: "response.failed";
}

export type ModelEvent =
  | ModelCompletedEvent
  | ModelDeltaEvent
  | ModelFailedEvent
  | ModelStartedEvent
  | ModelThinkingDeltaEvent
  | ModelToolCallArgumentsDeltaEvent
  | ModelToolCallCompletedEvent
  | ModelToolCallStartedEvent;

export interface RedactedModelError {
  readonly code:
    "network" | "provider" | "rate_limited" | "unavailable" | "unknown";
  readonly message: string;
  readonly retryable: boolean;
}

const CLASSIFICATIONS = [
  "public",
  "internal",
  "confidential",
  "restricted",
] as const;
const MODEL_ROLES = [
  "planner",
  "reasoner",
  "extractor",
  "vision",
  "executor",
  "verifier",
] as const;
export const MODEL_TOOL_RESERVED_ARGUMENT_KEYS = [
  "approvalToken",
  "authorizationProof",
  "classificationOverride",
  "dataClassification",
  "executionAuthority",
  "idempotencyKey",
  "policyOverride",
  "tenantId",
  "trustedScope",
] as const;
const RESERVED_TOOL_ARGUMENT_KEYS: ReadonlySet<string> = new Set(
  MODEL_TOOL_RESERVED_ARGUMENT_KEYS.map((key) =>
    key.replaceAll("_", "").toLowerCase(),
  ),
);
const TOOL_NAME = /^[a-z][a-z0-9_.-]{0,63}$/;
// Original names remain model-facing schema and argument keys. Only the
// authority-deny check normalises case and underscores, so ergonomic names
// such as `searchTerms` and `max_results` cannot bypass the reserved list.
const TOOL_ARGUMENT_KEY = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;

function fail(label: string): never {
  throw new TypeError(label + " is invalid.");
}

function assertString(
  value: unknown,
  label: string,
  maximum: number,
  minimum = 1,
): asserts value is string {
  if (
    typeof value !== "string" ||
    value.length < minimum ||
    value.length > maximum
  ) {
    fail(label);
  }
}

function assertIdentifier(
  value: unknown,
  label: string,
): asserts value is string {
  if (
    typeof value !== "string" ||
    !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value)
  ) {
    fail(label);
  }
}

function assertNonNegativeInteger(value: unknown, label: string): void {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    fail(label);
  }
}

function assertToolName(
  value: unknown,
  label: string,
): asserts value is string {
  if (
    typeof value !== "string" ||
    value.length > MODEL_TOOL_PROTOCOL_LIMITS.maxToolNameLength ||
    !TOOL_NAME.test(value)
  ) {
    fail(label);
  }
}

function normaliseToolArgumentKey(key: string): string {
  return key.replaceAll("_", "").toLowerCase();
}

function assertToolArgumentKey(key: string, label: string): void {
  if (
    !TOOL_ARGUMENT_KEY.test(key) ||
    RESERVED_TOOL_ARGUMENT_KEYS.has(normaliseToolArgumentKey(key))
  ) {
    fail(label);
  }
}

function assertTextBlock(value: unknown): asserts value is TextContentBlock {
  if (!isRecord(value)) fail("Text content block");
  assertExactKeys(value, ["text", "type"], "Text content block");
  if (value.type !== "text") fail("Text content block");
  assertString(value.text, "Text content", 1_000_000);
}

function assertThinkingBlock(
  value: unknown,
): asserts value is ThinkingContentBlock {
  if (!isRecord(value)) fail("Thinking content block");
  assertExactKeys(
    value,
    ["redacted", "signature", "thinking", "type"],
    "Thinking content block",
  );
  if (value.type !== "thinking") fail("Thinking content block");
  assertString(value.thinking, "Thinking content", 1_000_000, 0);
  if (value.signature !== undefined) {
    assertString(
      value.signature,
      "Thinking signature",
      MODEL_THINKING_SIGNATURE_MAX_LENGTH,
    );
  }
  if (value.redacted !== undefined && typeof value.redacted !== "boolean") {
    fail("Thinking redacted flag");
  }
  if (
    value.thinking.length === 0 &&
    value.redacted !== true &&
    value.signature === undefined
  ) {
    fail("Thinking content");
  }
}

function assertImageBlock(value: unknown): asserts value is ImageContentBlock {
  if (!isRecord(value)) fail("Image content block");
  assertExactKeys(value, ["mediaType", "type", "url"], "Image content block");
  if (
    value.type !== "image" ||
    (value.mediaType !== "image/jpeg" &&
      value.mediaType !== "image/png" &&
      value.mediaType !== "image/webp")
  ) {
    fail("Image content block");
  }
  assertString(value.url, "Image URL", MODEL_IMAGE_URL_MAX_LENGTH);
}

function assertJsonObject(
  value: unknown,
  label: string,
): asserts value is JsonObject {
  if (!isRecord(value)) fail(label);
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) fail(label);
}

function assertSafeJsonValue(
  value: JsonValue,
  depth: number,
  budget: { keys: number },
): void {
  if (depth > MODEL_TOOL_PROTOCOL_LIMITS.maxArgumentDepth) {
    fail("Tool call arguments");
  }
  if (typeof value === "string") {
    if (value.length > MODEL_TOOL_PROTOCOL_LIMITS.maxArgumentStringLength) {
      fail("Tool call arguments");
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) assertSafeJsonValue(item, depth + 1, budget);
    return;
  }
  if (isRecord(value)) {
    assertJsonObject(value, "Tool call arguments");
    for (const [key, nested] of Object.entries(value)) {
      assertToolArgumentKey(key, "Tool call argument key");
      budget.keys += 1;
      if (budget.keys > MODEL_TOOL_PROTOCOL_LIMITS.maxArgumentKeys) {
        fail("Tool call arguments");
      }
      assertSafeJsonValue(nested as JsonValue, depth + 1, budget);
    }
  }
}

function assertSchemaEnum(value: unknown, kind: string, label: string): void {
  if (value === undefined) return;
  if (!Array.isArray(value) || value.length === 0) fail(label);
  const seen = new Set<string>();
  for (const item of value) {
    const valid =
      (kind === "string" && typeof item === "string") ||
      (kind === "boolean" && typeof item === "boolean") ||
      ((kind === "number" || kind === "integer") &&
        typeof item === "number" &&
        Number.isFinite(item) &&
        (kind !== "integer" || Number.isSafeInteger(item)));
    const key = JSON.stringify(item);
    if (!valid || seen.has(key)) fail(label);
    seen.add(key);
  }
}

function assertSchemaDescription(value: unknown, label: string): void {
  if (value === undefined) return;
  assertString(
    value,
    label,
    MODEL_TOOL_PROTOCOL_LIMITS.maxSchemaDescriptionLength,
  );
}

function assertOptionalBound(
  value: unknown,
  label: string,
  integer: boolean,
): void {
  if (value === undefined) return;
  if (
    typeof value !== "number" ||
    !Number.isFinite(value) ||
    (integer && (!Number.isSafeInteger(value) || value < 0))
  ) {
    fail(label);
  }
}

function assertToolInputSchema(
  value: unknown,
  depth: number,
  budget: { nodes: number; properties: number },
  requireObject: boolean,
): asserts value is ModelToolInputSchema {
  if (!isRecord(value)) {
    fail("Tool input schema");
  }
  budget.nodes += 1;
  if (
    budget.nodes > MODEL_TOOL_PROTOCOL_LIMITS.maxSchemaNodes ||
    depth > MODEL_TOOL_PROTOCOL_LIMITS.maxArgumentDepth
  ) {
    fail("Tool input schema");
  }
  if (
    !requireObject &&
    Array.isArray(value.anyOf) &&
    value.type === undefined
  ) {
    assertExactKeys(value, ["anyOf", "description"], "Union tool input schema");
    assertSchemaDescription(value.description, "Tool input schema description");
    if (value.anyOf.length === 0 || value.anyOf.length > 4) {
      fail("Union tool input schema");
    }
    for (const branch of value.anyOf) {
      assertToolInputSchema(branch, depth + 1, budget, false);
    }
    return;
  }
  if (typeof value.type !== "string") {
    fail("Tool input schema");
  }
  switch (value.type) {
    case "object": {
      assertExactKeys(
        value,
        [
          "additionalProperties",
          "description",
          "properties",
          "required",
          "type",
        ],
        "Object tool input schema",
      );
      assertSchemaDescription(
        value.description,
        "Tool input schema description",
      );
      if (value.additionalProperties !== false || !isRecord(value.properties)) {
        fail("Object tool input schema");
      }
      const properties = Object.entries(value.properties);
      if (properties.length > MODEL_TOOL_PROTOCOL_LIMITS.maxArgumentKeys) {
        fail("Object tool input schema");
      }
      for (const [key, nested] of properties) {
        assertToolArgumentKey(key, "Tool input property");
        budget.properties += 1;
        if (budget.properties > MODEL_TOOL_PROTOCOL_LIMITS.maxArgumentKeys) {
          fail("Object tool input schema");
        }
        assertToolInputSchema(nested, depth + 1, budget, false);
      }
      if (value.required !== undefined) {
        if (!Array.isArray(value.required)) fail("Tool input required fields");
        const required = new Set<string>();
        for (const key of value.required) {
          if (typeof key !== "string" || required.has(key)) {
            fail("Tool input required fields");
          }
          assertToolArgumentKey(key, "Tool input required field");
          if (!Object.hasOwn(value.properties, key)) {
            fail("Tool input required field");
          }
          required.add(key);
        }
      }
      return;
    }
    case "array": {
      if (requireObject) fail("Tool input root");
      assertExactKeys(
        value,
        ["description", "items", "maxItems", "minItems", "type"],
        "Array tool input schema",
      );
      assertSchemaDescription(
        value.description,
        "Tool input schema description",
      );
      assertOptionalBound(value.minItems, "Tool input minItems", true);
      assertOptionalBound(value.maxItems, "Tool input maxItems", true);
      if (
        typeof value.minItems === "number" &&
        typeof value.maxItems === "number" &&
        value.minItems > value.maxItems
      ) {
        fail("Tool input item bounds");
      }
      assertToolInputSchema(value.items, depth + 1, budget, false);
      return;
    }
    case "string": {
      if (requireObject) fail("Tool input root");
      assertExactKeys(
        value,
        ["description", "enum", "maxLength", "minLength", "type"],
        "String tool input schema",
      );
      assertSchemaDescription(
        value.description,
        "Tool input schema description",
      );
      assertOptionalBound(value.minLength, "Tool input minLength", true);
      assertOptionalBound(value.maxLength, "Tool input maxLength", true);
      if (
        typeof value.minLength === "number" &&
        typeof value.maxLength === "number" &&
        value.minLength > value.maxLength
      ) {
        fail("Tool input string bounds");
      }
      assertSchemaEnum(value.enum, "string", "Tool input enum");
      return;
    }
    case "number":
    case "integer": {
      if (requireObject) fail("Tool input root");
      assertExactKeys(
        value,
        ["description", "enum", "maximum", "minimum", "type"],
        "Number tool input schema",
      );
      assertSchemaDescription(
        value.description,
        "Tool input schema description",
      );
      assertOptionalBound(value.minimum, "Tool input minimum", false);
      assertOptionalBound(value.maximum, "Tool input maximum", false);
      if (
        typeof value.minimum === "number" &&
        typeof value.maximum === "number" &&
        value.minimum > value.maximum
      ) {
        fail("Tool input numeric bounds");
      }
      assertSchemaEnum(value.enum, value.type, "Tool input enum");
      return;
    }
    case "boolean":
      if (requireObject) fail("Tool input root");
      assertExactKeys(
        value,
        ["description", "enum", "type"],
        "Boolean tool input schema",
      );
      assertSchemaDescription(
        value.description,
        "Tool input schema description",
      );
      assertSchemaEnum(value.enum, "boolean", "Tool input enum");
      return;
    default:
      fail("Tool input schema type");
  }
}

function assertValueAgainstSchema(
  value: JsonValue,
  schema: ModelToolInputSchema,
  depth: number,
): void {
  if (depth > MODEL_TOOL_PROTOCOL_LIMITS.maxArgumentDepth) {
    fail("Tool call arguments");
  }
  if (Array.isArray(schema.anyOf)) {
    for (const branch of schema.anyOf) {
      try {
        assertValueAgainstSchema(value, branch as JsonObject, depth + 1);
        return;
      } catch {
        // Try next union branch.
      }
    }
    fail("Tool call arguments");
  }
  const type = schema.type;
  if (type === "object") {
    assertJsonObject(value, "Tool call object argument");
    const properties = schema.properties;
    if (!isRecord(properties)) fail("Tool input schema");
    for (const key of Object.keys(value)) {
      assertToolArgumentKey(key, "Tool call argument key");
      if (!Object.hasOwn(properties, key)) fail("Tool call arguments");
      const nested = properties[key];
      if (!nested) fail("Tool call arguments");
      assertValueAgainstSchema(value[key]!, nested as JsonObject, depth + 1);
    }
    if (Array.isArray(schema.required)) {
      for (const key of schema.required) {
        if (typeof key !== "string" || !Object.hasOwn(value, key)) {
          fail("Tool call arguments");
        }
      }
    }
    return;
  }
  if (type === "array") {
    if (!Array.isArray(value) || !schema.items) fail("Tool call arguments");
    const minItems = schema.minItems;
    const maxItems = schema.maxItems;
    if (
      (typeof minItems === "number" && value.length < minItems) ||
      (typeof maxItems === "number" && value.length > maxItems)
    ) {
      fail("Tool call arguments");
    }
    for (const item of value) {
      assertValueAgainstSchema(item, schema.items as JsonObject, depth + 1);
    }
    return;
  }
  if (type === "string") {
    if (typeof value !== "string") fail("Tool call arguments");
    if (
      (typeof schema.minLength === "number" &&
        value.length < schema.minLength) ||
      (typeof schema.maxLength === "number" &&
        value.length > schema.maxLength) ||
      (Array.isArray(schema.enum) && !schema.enum.includes(value))
    ) {
      fail("Tool call arguments");
    }
    return;
  }
  if (type === "boolean") {
    if (
      typeof value !== "boolean" ||
      (Array.isArray(schema.enum) && !schema.enum.includes(value))
    ) {
      fail("Tool call arguments");
    }
    return;
  }
  if (type !== "number" && type !== "integer") {
    fail("Tool input schema type");
  }
  if (
    typeof value !== "number" ||
    !Number.isFinite(value) ||
    (type === "integer" && !Number.isSafeInteger(value)) ||
    (typeof schema.minimum === "number" && value < schema.minimum) ||
    (typeof schema.maximum === "number" && value > schema.maximum) ||
    (Array.isArray(schema.enum) && !schema.enum.includes(value))
  ) {
    fail("Tool call arguments");
  }
}

export function assertModelToolDefinition(
  value: unknown,
): asserts value is ModelToolDefinition {
  if (!isRecord(value)) fail("Tool definition");
  assertExactKeys(
    value,
    ["description", "inputSchema", "name"],
    "Tool definition",
  );
  assertToolName(value.name, "Tool definition name");
  assertString(
    value.description,
    "Tool definition description",
    MODEL_TOOL_PROTOCOL_LIMITS.maxDescriptionLength,
  );
  assertToolInputSchema(
    value.inputSchema,
    0,
    { nodes: 0, properties: 0 },
    true,
  );
}

export function parseModelToolArguments(
  argumentsJson: string,
  schema?: ModelToolInputSchema,
): JsonObject {
  assertString(
    argumentsJson,
    "Tool call arguments",
    MODEL_TOOL_PROTOCOL_LIMITS.maxArgumentBytesPerCall,
  );
  if (
    Buffer.byteLength(argumentsJson, "utf8") >
    MODEL_TOOL_PROTOCOL_LIMITS.maxArgumentBytesPerCall
  ) {
    fail("Tool call arguments");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(argumentsJson) as unknown;
  } catch {
    fail("Tool call arguments");
  }
  assertJsonObject(parsed, "Tool call arguments");
  assertSafeJsonValue(parsed, 0, { keys: 0 });
  if (schema) {
    assertToolInputSchema(schema, 0, { nodes: 0, properties: 0 }, true);
    assertValueAgainstSchema(parsed, schema, 0);
  }
  return parsed;
}

/** A whole or decimal number written exactly as JSON would write it. */
const JSON_NUMBER_TEXT = /^-?(?:0|[1-9]\d{0,15})(?:\.\d{1,15})?$/u;

/**
 * Repairs the harmless type slips models make in tool arguments: a number or
 * true/false written as text, a number in a list of text, a list or object sent as a JSON string, one
 * value where a list of them is expected, and null for a field that may be
 * left out. Every repair keeps the meaning, so nothing is guessed: unknown
 * fields, missing fields and out-of-range values are still refused.
 *
 * Returns the repaired JSON only when it passes `parseModelToolArguments`
 * (schema, reserved names, size and depth), otherwise undefined.
 */
export function repairModelToolArguments(
  argumentsJson: string,
  schema: ModelToolInputSchema,
): string | undefined {
  if (
    typeof argumentsJson !== "string" ||
    Buffer.byteLength(argumentsJson, "utf8") >
      MODEL_TOOL_PROTOCOL_LIMITS.maxArgumentBytesPerCall
  ) {
    return undefined;
  }
  try {
    const parsed = JSON.parse(argumentsJson) as JsonValue;
    const repaired = JSON.stringify(repairValue(parsed, schema, 0));
    parseModelToolArguments(repaired, schema);
    return repaired;
  } catch {
    return undefined;
  }
}

function repairValue(
  value: JsonValue,
  schema: ModelToolInputSchema,
  depth: number,
): JsonValue {
  if (depth > MODEL_TOOL_PROTOCOL_LIMITS.maxArgumentDepth) return value;
  switch (schema.type) {
    case "object": {
      const source = isRecord(value) ? value : parseJsonText(value, "{");
      if (!isRecord(source) || !isRecord(schema.properties)) return value;
      const required = Array.isArray(schema.required) ? schema.required : [];
      const entries: [string, JsonValue][] = [];
      for (const [key, entry] of Object.entries(source)) {
        const nested = Object.hasOwn(schema.properties, key)
          ? (schema.properties[key] as JsonObject)
          : undefined;
        if (entry === null && nested && !required.includes(key)) continue;
        entries.push([
          key,
          nested
            ? repairValue(entry as JsonValue, nested, depth + 1)
            : (entry as JsonValue),
        ]);
      }
      return Object.fromEntries(entries);
    }
    case "array": {
      if (!isRecord(schema.items)) return value;
      const items = schema.items as JsonObject;
      const list = Array.isArray(value) ? value : parseJsonText(value, "[");
      if (Array.isArray(list)) {
        return list.map((item) =>
          items.type === "string"
            ? numberAsText(item as JsonValue)
            : repairValue(item as JsonValue, items, depth + 1),
        );
      }
      // One value where a list is expected. Text that looks like a broken
      // list is left alone, so it is reported rather than misread.
      const isSingle =
        (items.type === "string" &&
          typeof value === "string" &&
          value.length > 0 &&
          !value.trimStart().startsWith("[")) ||
        (items.type === "object" && isRecord(value));
      return isSingle
        ? [repairValue(value as JsonValue, items, depth + 1)]
        : value;
    }
    case "number":
    case "integer":
      return typeof value === "string" && JSON_NUMBER_TEXT.test(value.trim())
        ? Number(value.trim())
        : value;
    case "boolean":
      if (value === "true") return true;
      if (value === "false") return false;
      return value;
    default:
      return value;
  }
}

/**
 * A price in a table cell is the same price as text. Past the safe range a
 * number has already lost digits, so it is reported, not guessed.
 */
function numberAsText(value: JsonValue): JsonValue {
  return typeof value === "number" &&
    Math.abs(value) <= Number.MAX_SAFE_INTEGER &&
    JSON_NUMBER_TEXT.test(String(value))
    ? String(value)
    : value;
}

function parseJsonText(value: JsonValue, opening: "[" | "{"): unknown {
  if (typeof value !== "string" || !value.trimStart().startsWith(opening)) {
    return undefined;
  }
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return undefined;
  }
}

/**
 * Says, in words a model can act on, why `parseModelToolArguments` refused
 * these arguments: the first field that is missing, unknown, of the wrong
 * type or out of range. Only schema field names (safe identifiers) and the
 * schema's own limits are quoted, never the argument values.
 */
export function describeModelToolArgumentProblem(
  argumentsJson: string,
  schema?: ModelToolInputSchema,
): string {
  if (
    typeof argumentsJson !== "string" ||
    Buffer.byteLength(argumentsJson, "utf8") >
      MODEL_TOOL_PROTOCOL_LIMITS.maxArgumentBytesPerCall
  ) {
    return `the arguments are larger than ${MODEL_TOOL_PROTOCOL_LIMITS.maxArgumentBytesPerCall} bytes`;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(argumentsJson) as unknown;
  } catch {
    return "the arguments are not valid JSON";
  }
  if (!isRecord(parsed)) return "the arguments must be a JSON object";
  if (!schema) return "the arguments are not allowed";
  return (
    describeSchemaProblem(parsed as JsonValue, schema, "arguments", 0) ??
    "the arguments use a reserved field name or nest too deeply"
  );
}

function quoteField(path: string): string {
  return path === "arguments" ? "the arguments" : `"${path}"`;
}

function childPath(path: string, key: string): string {
  const safeKey = TOOL_ARGUMENT_KEY.test(key) ? key : "(unnamed field)";
  return path === "arguments" ? safeKey : `${path}.${safeKey}`;
}

function describeSchemaProblem(
  value: JsonValue,
  schema: ModelToolInputSchema,
  path: string,
  depth: number,
): string | undefined {
  if (depth > MODEL_TOOL_PROTOCOL_LIMITS.maxArgumentDepth) {
    return `${quoteField(path)} nest too deeply`;
  }
  const field = quoteField(path);
  const type = schema.type;
  if (type === "object") {
    if (!isRecord(value)) return `${field} must be an object`;
    const properties = isRecord(schema.properties) ? schema.properties : {};
    if (Array.isArray(schema.required)) {
      for (const key of schema.required) {
        if (typeof key === "string" && !Object.hasOwn(value, key)) {
          return `${quoteField(childPath(path, key))} is required but missing`;
        }
      }
    }
    for (const key of Object.keys(value)) {
      if (!Object.hasOwn(properties, key)) {
        const allowed = Object.keys(properties).slice(0, 20).join(", ");
        return `${quoteField(childPath(path, key))} is not a field of this tool${
          allowed ? ` (allowed: ${allowed})` : ""
        }`;
      }
      const nested = describeSchemaProblem(
        (value as JsonObject)[key]!,
        properties[key] as JsonObject,
        childPath(path, key),
        depth + 1,
      );
      if (nested) return nested;
    }
    return undefined;
  }
  if (type === "array") {
    if (!Array.isArray(value)) return `${field} must be an array`;
    if (typeof schema.minItems === "number" && value.length < schema.minItems) {
      return `${field} needs at least ${schema.minItems} item(s)`;
    }
    if (typeof schema.maxItems === "number" && value.length > schema.maxItems) {
      return `${field} allows at most ${schema.maxItems} item(s)`;
    }
    for (const [index, item] of value.entries()) {
      const nested = describeSchemaProblem(
        item,
        (schema.items ?? {}) as JsonObject,
        `${path}[${index}]`,
        depth + 1,
      );
      if (nested) return nested;
    }
    return undefined;
  }
  if (type === "string") {
    if (typeof value !== "string") return `${field} must be a string`;
    if (
      typeof schema.minLength === "number" &&
      value.length < schema.minLength
    ) {
      return `${field} must be at least ${schema.minLength} character(s)`;
    }
    if (
      typeof schema.maxLength === "number" &&
      value.length > schema.maxLength
    ) {
      return `${field} must be at most ${schema.maxLength} characters`;
    }
    if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
      return `${field} must be one of: ${describeEnum(schema.enum)}`;
    }
    return undefined;
  }
  if (type === "boolean") {
    return typeof value === "boolean"
      ? undefined
      : `${field} must be true or false`;
  }
  if (type === "number" || type === "integer") {
    if (typeof value !== "number" || !Number.isFinite(value)) {
      return `${field} must be a number`;
    }
    if (type === "integer" && !Number.isSafeInteger(value)) {
      return `${field} must be a whole number`;
    }
    if (typeof schema.minimum === "number" && value < schema.minimum) {
      return `${field} must be at least ${schema.minimum}`;
    }
    if (typeof schema.maximum === "number" && value > schema.maximum) {
      return `${field} must be at most ${schema.maximum}`;
    }
    if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
      return `${field} must be one of: ${describeEnum(schema.enum)}`;
    }
  }
  return undefined;
}

function describeEnum(values: readonly JsonValue[]): string {
  return values
    .slice(0, 12)
    .map((entry) => JSON.stringify(entry))
    .join(", ")
    .slice(0, 300);
}

export function assertModelToolCallContentBlock(
  value: unknown,
  definition?: ModelToolDefinition,
): asserts value is ModelToolCallContentBlock {
  if (!isRecord(value)) fail("Tool call content block");
  assertExactKeys(
    value,
    ["argumentsJson", "id", "name", "type"],
    "Tool call content block",
  );
  if (value.type !== "tool_call") fail("Tool call content block");
  assertIdentifier(value.id, "Tool call ID");
  assertToolName(value.name, "Tool call name");
  if (definition && definition.name !== value.name) {
    fail("Tool call definition");
  }
  parseModelToolArguments(
    value.argumentsJson as string,
    definition?.inputSchema,
  );
}

function assertToolResultBlock(
  value: unknown,
): asserts value is ModelToolResultContentBlock {
  if (!isRecord(value)) fail("Tool result content block");
  assertExactKeys(
    value,
    ["content", "images", "name", "status", "toolCallId", "truncated", "type"],
    "Tool result content block",
  );
  if (
    value.type !== "tool_result" ||
    (value.status !== "success" && value.status !== "error") ||
    typeof value.truncated !== "boolean"
  ) {
    fail("Tool result content block");
  }
  assertIdentifier(value.toolCallId, "Tool result call ID");
  assertToolName(value.name, "Tool result name");
  assertString(
    value.content,
    "Tool result content",
    MODEL_TOOL_PROTOCOL_LIMITS.maxResultContentLength,
    0,
  );
  if (value.images !== undefined) {
    if (
      !Array.isArray(value.images) ||
      value.images.length > MODEL_TOOL_RESULT_MAX_IMAGES
    ) {
      fail("Tool result images");
    }
    for (const image of value.images) {
      assertImageBlock(image);
    }
  }
}

export function assertCanonicalMessage(
  value: unknown,
): asserts value is CanonicalMessage {
  if (!isRecord(value)) fail("Canonical message");
  assertExactKeys(
    value,
    ["content", "id", "role", "sourceTrust"],
    "Canonical message",
  );
  assertIdentifier(value.id, "Canonical message ID");
  if (
    value.role !== "assistant" &&
    value.role !== "system" &&
    value.role !== "tool" &&
    value.role !== "user"
  ) {
    fail("Canonical message role");
  }
  if (
    value.sourceTrust !== "external" &&
    value.sourceTrust !== "system" &&
    value.sourceTrust !== "user" &&
    value.sourceTrust !== "verified"
  ) {
    fail("Canonical message source trust");
  }
  if (!Array.isArray(value.content) || value.content.length === 0) {
    fail("Canonical message content");
  }
  if (value.role === "system") {
    if (value.sourceTrust !== "system") fail("System message trust");
    for (const block of value.content) assertTextBlock(block);
    return;
  }
  if (value.role === "user") {
    if (value.sourceTrust === "system") fail("User message trust");
    for (const block of value.content) {
      if (isRecord(block) && block.type === "text") assertTextBlock(block);
      else if (isRecord(block) && block.type === "image")
        assertImageBlock(block);
      else fail("User content block");
    }
    return;
  }
  if (value.role === "assistant") {
    if (value.sourceTrust !== "external") fail("Assistant message trust");
    for (const block of value.content) {
      if (isRecord(block) && block.type === "text") assertTextBlock(block);
      else if (isRecord(block) && block.type === "thinking") {
        assertThinkingBlock(block);
      } else if (isRecord(block) && block.type === "tool_call") {
        assertModelToolCallContentBlock(block);
      } else {
        fail("Assistant content block");
      }
    }
    return;
  }
  if (value.sourceTrust !== "external" || value.content.length !== 1) {
    fail("Tool message trust");
  }
  assertToolResultBlock(value.content[0]);
}
function assertModelRequirements(
  value: unknown,
): asserts value is ModelRequirements {
  if (!isRecord(value)) fail("Model request requirements");
  assertExactKeys(
    value,
    [
      "dataClassifications",
      "dataResidency",
      "effectiveDataClassification",
      "jsonSchema",
      "localOnly",
      "maxCostGbp",
      "maxLatencyMs",
      "minContextTokens",
      "toolCalling",
      "vision",
      "zeroRetention",
    ],
    "Model request requirements",
  );
  if (
    !Array.isArray(value.dataClassifications) ||
    value.dataClassifications.length === 0 ||
    value.dataClassifications.some(
      (classification) =>
        !CLASSIFICATIONS.includes(classification as DataClassification),
    ) ||
    new Set(value.dataClassifications).size !== value.dataClassifications.length
  ) {
    throw new TypeError("Model request data classifications are invalid.");
  }
  const classifications = value.dataClassifications as DataClassification[];
  if (
    value.effectiveDataClassification !==
    effectiveDataClassification(classifications)
  ) {
    throw new TypeError(
      "Model request effective classification does not match its content classifications.",
    );
  }
  if (value.dataResidency !== undefined) {
    if (
      !Array.isArray(value.dataResidency) ||
      value.dataResidency.some(
        (region) => typeof region !== "string" || region.trim().length === 0,
      )
    ) {
      fail("Model request data residency");
    }
  }
  for (const key of [
    "jsonSchema",
    "localOnly",
    "toolCalling",
    "vision",
    "zeroRetention",
  ] as const) {
    if (value[key] !== undefined && typeof value[key] !== "boolean") {
      fail("Model request " + key);
    }
  }
  if (
    value.maxCostGbp !== undefined &&
    (typeof value.maxCostGbp !== "number" ||
      !Number.isFinite(value.maxCostGbp) ||
      value.maxCostGbp < 0)
  ) {
    fail("Model request maxCostGbp");
  }
  if (value.maxLatencyMs !== undefined) {
    assertNonNegativeInteger(value.maxLatencyMs, "Model request maxLatencyMs");
  }
  if (
    value.minContextTokens !== undefined &&
    (typeof value.minContextTokens !== "number" ||
      !Number.isSafeInteger(value.minContextTokens) ||
      value.minContextTokens < 1)
  ) {
    fail("Model request minContextTokens");
  }
}

function assertToolChoice(
  value: unknown,
  available: ReadonlySet<string>,
): asserts value is ModelToolChoice {
  if (value === "auto" || value === "none" || value === "required") return;
  if (!isRecord(value)) fail("Model tool choice");
  assertExactKeys(value, ["name", "type"], "Model tool choice");
  if (value.type !== "tool") fail("Model tool choice");
  assertToolName(value.name, "Model tool choice name");
  if (!available.has(value.name)) fail("Model tool choice");
}

function assertPromptCacheOptions(
  value: unknown,
): asserts value is ModelPromptCacheOptions {
  if (!isRecord(value)) fail("Model request promptCache");
  assertExactKeys(value, ["enabled", "key"], "Model request promptCache");
  if (typeof value.enabled !== "boolean") {
    fail("Model request promptCache enabled");
  }
  if (value.key !== undefined) {
    assertString(value.key, "Model request promptCache key", 256);
  }
}

/** Validates every model request before it can reach a provider adapter. */
export function assertModelRequest(
  value: unknown,
): asserts value is ModelRequest {
  if (!isRecord(value)) fail("Model request");
  assertExactKeys(
    value,
    [
      "contractVersion",
      "id",
      "messages",
      "model",
      "parallelToolCalls",
      "promptCache",
      "reasoningEffort",
      "requirements",
      "role",
      "taskId",
      "toolChoice",
      "tools",
    ],
    "Model request",
  );
  if (value.contractVersion !== MODEL_CONTRACT_VERSION) {
    throw new TypeError("Unsupported model contract version.");
  }
  assertString(value.id, "Model request id", 128);
  assertString(value.taskId, "Model request taskId", 128);
  assertString(value.model, "Model request model", 256);
  if (!MODEL_ROLES.includes(value.role as ModelRole)) {
    fail("Model request role");
  }
  if (value.promptCache !== undefined) {
    assertPromptCacheOptions(value.promptCache);
  }
  if (
    value.reasoningEffort !== undefined &&
    value.reasoningEffort !== "low" &&
    value.reasoningEffort !== "high"
  ) {
    fail("Model request reasoningEffort");
  }
  assertModelRequirements(value.requirements);
  if (!Array.isArray(value.messages) || value.messages.length === 0) {
    fail("Model request messages");
  }

  const currentDefinitions = new Map<string, ModelToolDefinition>();
  const hasTools = value.tools !== undefined;
  if (hasTools) {
    if (
      !Array.isArray(value.tools) ||
      value.tools.length === 0 ||
      value.tools.length > MODEL_TOOL_PROTOCOL_LIMITS.maxTools
    ) {
      fail("Model request tools");
    }
    for (const definition of value.tools) {
      assertModelToolDefinition(definition);
      if (currentDefinitions.has(definition.name)) fail("Model request tools");
      currentDefinitions.set(definition.name, definition);
    }
    if (value.requirements.toolCalling !== true) {
      fail("Model request tool capability");
    }
    if (
      value.toolChoice === undefined ||
      typeof value.parallelToolCalls !== "boolean"
    ) {
      fail("Model request tool policy");
    }
    assertToolChoice(value.toolChoice, new Set(currentDefinitions.keys()));
  } else if (
    value.requirements.toolCalling === true ||
    value.toolChoice !== undefined ||
    value.parallelToolCalls !== undefined
  ) {
    fail("Model request tool policy");
  }

  const messageIds = new Set<string>();
  const callNames = new Map<string, string>();
  let pendingCalls: readonly ModelToolCallContentBlock[] = [];
  let nextPendingResult = 0;
  for (const message of value.messages) {
    assertCanonicalMessage(message);
    if (messageIds.has(message.id)) fail("Canonical message IDs");
    messageIds.add(message.id);

    if (pendingCalls.length > 0) {
      if (message.role !== "tool") fail("Tool result batch");
      const result = message.content[0] as ModelToolResultContentBlock;
      const expected = pendingCalls[nextPendingResult];
      if (
        !expected ||
        result.toolCallId !== expected.id ||
        result.name !== expected.name
      ) {
        fail("Tool result binding");
      }
      nextPendingResult += 1;
      if (nextPendingResult === pendingCalls.length) {
        pendingCalls = [];
        nextPendingResult = 0;
      }
      continue;
    }

    if (message.role === "tool") {
      fail("Tool result batch");
    }
    if (message.role !== "assistant") continue;

    const batch: ModelToolCallContentBlock[] = [];
    for (const block of message.content) {
      if (block.type !== "tool_call") continue;
      // Message history is lower-trust transcript evidence. The current
      // manifest governs only new provider proposals; it cannot reinterpret
      // completed historical calls or re-grant a revoked capability.
      assertModelToolCallContentBlock(block);
      if (callNames.has(block.id)) fail("Model tool call IDs");
      callNames.set(block.id, block.name);
      batch.push(block);
    }
    if (batch.length > 0) {
      pendingCalls = batch;
    }
  }
  if (pendingCalls.length > 0) fail("Tool result batch");
}

function assertUsage(value: unknown): asserts value is ModelUsage {
  if (!isRecord(value)) fail("Model usage");
  assertExactKeys(
    value,
    [
      "cacheCreationTokens",
      "cacheReadTokens",
      "completionTokens",
      "promptTokens",
      "totalTokens",
    ],
    "Model usage",
  );
  assertNonNegativeInteger(value.completionTokens, "Model completion tokens");
  assertNonNegativeInteger(value.promptTokens, "Model prompt tokens");
  assertNonNegativeInteger(value.totalTokens, "Model total tokens");
  if (value.cacheReadTokens !== undefined) {
    assertNonNegativeInteger(value.cacheReadTokens, "Model cache read tokens");
  }
  if (value.cacheCreationTokens !== undefined) {
    assertNonNegativeInteger(
      value.cacheCreationTokens,
      "Model cache creation tokens",
    );
  }
}

function assertFinishReason(
  value: unknown,
): asserts value is ModelFinishReason {
  if (
    value !== "length" &&
    value !== "stop" &&
    value !== "tool_call" &&
    value !== "unknown"
  ) {
    fail("Model finish reason");
  }
}

function assertRedactedError(
  value: unknown,
): asserts value is RedactedModelError {
  if (!isRecord(value)) fail("Model error");
  assertExactKeys(value, ["code", "message", "retryable"], "Model error");
  if (
    value.code !== "network" &&
    value.code !== "provider" &&
    value.code !== "rate_limited" &&
    value.code !== "unavailable" &&
    value.code !== "unknown"
  ) {
    fail("Model error code");
  }
  assertString(value.message, "Model error message", 1_024);
  if (typeof value.retryable !== "boolean") fail("Model error retryable");
}

function assertEventRequestId(value: unknown): void {
  assertIdentifier(value, "Model event request ID");
}

/** Validates canonical provider-normalized events before consumers observe them. */
export function assertModelEvent(value: unknown): asserts value is ModelEvent {
  if (!isRecord(value)) fail("Model event");
  switch (value.type) {
    case "response.started":
      assertExactKeys(
        value,
        ["model", "occurredAt", "provider", "requestId", "type"],
        "Model started event",
      );
      assertEventRequestId(value.requestId);
      assertString(value.provider, "Model event provider", 256);
      assertString(value.model, "Model event model", 256);
      assertTimestamp(value.occurredAt, "Model event timestamp");
      return;
    case "response.delta":
      assertExactKeys(
        value,
        ["delta", "index", "requestId", "type"],
        "Model delta event",
      );
      assertEventRequestId(value.requestId);
      assertNonNegativeInteger(value.index, "Model delta index");
      assertTextBlock(value.delta);
      return;
    case "thinking_delta":
      assertExactKeys(
        value,
        ["delta", "index", "requestId", "signature", "type"],
        "Model thinking delta event",
      );
      assertEventRequestId(value.requestId);
      if (value.index !== undefined) {
        assertNonNegativeInteger(value.index, "Model thinking delta index");
      }
      assertString(value.delta, "Model thinking delta", 1_000_000, 0);
      if (value.signature !== undefined) {
        assertString(
          value.signature,
          "Model thinking signature",
          MODEL_THINKING_SIGNATURE_MAX_LENGTH,
        );
      }
      if (value.delta.length === 0 && value.signature === undefined) {
        fail("Model thinking delta");
      }
      return;
    case "response.tool_call.started":
      assertExactKeys(
        value,
        ["index", "name", "requestId", "toolCallId", "type"],
        "Model tool call started event",
      );
      assertEventRequestId(value.requestId);
      assertNonNegativeInteger(value.index, "Model tool call index");
      assertIdentifier(value.toolCallId, "Model tool call ID");
      assertToolName(value.name, "Model tool call name");
      return;
    case "response.tool_call.arguments.delta":
      assertExactKeys(
        value,
        ["delta", "index", "requestId", "toolCallId", "type"],
        "Model tool call arguments delta event",
      );
      assertEventRequestId(value.requestId);
      assertNonNegativeInteger(value.index, "Model tool call index");
      assertIdentifier(value.toolCallId, "Model tool call ID");
      assertString(
        value.delta,
        "Model tool call arguments delta",
        MODEL_TOOL_PROTOCOL_LIMITS.maxArgumentBytesPerCall,
      );
      return;
    case "response.tool_call.completed":
      assertExactKeys(
        value,
        ["index", "requestId", "toolCall", "type"],
        "Model tool call completed event",
      );
      assertEventRequestId(value.requestId);
      assertNonNegativeInteger(value.index, "Model tool call index");
      assertModelToolCallContentBlock(value.toolCall);
      return;
    case "response.completed": {
      assertExactKeys(
        value,
        [
          "content",
          "finishReason",
          "model",
          "occurredAt",
          "provider",
          "requestId",
          "type",
          "usage",
        ],
        "Model completed event",
      );
      assertEventRequestId(value.requestId);
      assertString(value.provider, "Model event provider", 256);
      assertString(value.model, "Model event model", 256);
      assertTimestamp(value.occurredAt, "Model event timestamp");
      assertFinishReason(value.finishReason);
      assertUsage(value.usage);
      if (!Array.isArray(value.content)) fail("Model completed content");
      const callIds = new Set<string>();
      let hasToolCall = false;
      for (const block of value.content) {
        if (isRecord(block) && block.type === "text") {
          assertTextBlock(block);
        } else if (isRecord(block) && block.type === "thinking") {
          assertThinkingBlock(block);
        } else if (isRecord(block) && block.type === "tool_call") {
          assertModelToolCallContentBlock(block);
          if (callIds.has(block.id)) fail("Model completed tool call IDs");
          callIds.add(block.id);
          hasToolCall = true;
        } else {
          fail("Model completed content");
        }
      }
      if (
        (value.finishReason === "tool_call" && !hasToolCall) ||
        (value.finishReason !== "tool_call" && hasToolCall)
      ) {
        fail("Model completed tool calls");
      }
      return;
    }
    case "response.failed":
      assertExactKeys(
        value,
        ["error", "occurredAt", "requestId", "type"],
        "Model failed event",
      );
      assertEventRequestId(value.requestId);
      assertTimestamp(value.occurredAt, "Model event timestamp");
      assertRedactedError(value.error);
      return;
    default:
      fail("Model event type");
  }
}
