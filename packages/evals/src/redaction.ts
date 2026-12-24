import { MAX_EVAL_TRACE_SUMMARY_TEXT } from "./schema.js";
import { stableJson, type StableJsonValue } from "./stable-json.js";

const FORBIDDEN_FIXTURE_KEYS = new Set([
  "command",
  "credential",
  "endpoint",
  "env",
  "environment",
  "headers",
  "module",
  "path",
  "script",
  "secret",
  "token",
  "url",
]);

const FORBIDDEN_FIXTURE_TOKENS = [
  "child_process",
  "file://",
  "http://",
  "https://",
  "import(",
  "process.env",
  "require(",
  "$" + "{",
] as const;

const SECRET_PATTERNS = [
  /-----BEGIN [A-Z ]+PRIVATE KEY-----/iu,
  /\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9_-]{8,}\b/u,
  /\bAKIA[0-9A-Z]{16}\b/u,
  /\b(?:api[-_ ]?key|access[-_ ]?token|refresh[-_ ]?token|password|bearer|authorization|secret|token)\b(?:\\?["']?\s*[:=]\s*\\?["']?(?:bearer\s+)?\S+|\s+(?:bearer\s+)?\S+)/iu,
] as const;

const SENSITIVE_FIELD_NAME =
  /^(?:api[-_ ]?key|access[-_ ]?token|refresh[-_ ]?token|password|bearer|authorization|secret|token)$/iu;

const MAX_TRACE_DEPTH = 8;
const MAX_TRACE_STRING = MAX_EVAL_TRACE_SUMMARY_TEXT;

export function assertFixtureIsDataOnly(value: unknown): void {
  visitFixture(value, "$", 0);
}

export function redactTraceValue(value: unknown): StableJsonValue {
  return redactValue(value, 0);
}

export function assertNoSecrets(value: unknown): void {
  assertNoSecretText(stableJson(value));
}

export function assertNoSecretText(value: string): void {
  if (containsSecret(value)) {
    throw new TypeError("Evaluation data contains a secret-like value.");
  }
}

function visitFixture(value: unknown, path: string, depth: number): void {
  if (depth > MAX_TRACE_DEPTH) {
    throw new TypeError("Evaluation fixture nesting is too deep.");
  }
  if (typeof value === "string") {
    if (value.length > 8_000) {
      throw new TypeError("Evaluation fixture text is too large.");
    }
    if (containsSecret(value)) {
      throw new TypeError("Evaluation fixture contains a secret-like value.");
    }
    const lower = value.toLowerCase();
    if (FORBIDDEN_FIXTURE_TOKENS.some((token) => lower.includes(token))) {
      throw new TypeError(
        "Evaluation fixture contains executable or egress data.",
      );
    }
    return;
  }
  if (
    value === null ||
    typeof value === "boolean" ||
    typeof value === "number"
  ) {
    return;
  }
  if (Array.isArray(value)) {
    if (value.length > 64)
      throw new TypeError("Evaluation fixture is too large.");
    value.forEach((item, index) => {
      visitFixture(item, path + "[" + index + "]", depth + 1);
    });
    return;
  }
  if (!value || typeof value !== "object") {
    throw new TypeError("Evaluation fixture contains an unsupported value.");
  }
  const record = value as Record<string, unknown>;
  for (const [key, child] of Object.entries(record)) {
    if (
      FORBIDDEN_FIXTURE_KEYS.has(key.toLowerCase()) ||
      isSensitiveFieldName(key)
    ) {
      throw new TypeError(
        "Evaluation fixture field is not permitted: " + path + "." + key,
      );
    }
    visitFixture(child, path + "." + key, depth + 1);
  }
}

function redactValue(value: unknown, depth: number): StableJsonValue {
  if (depth > MAX_TRACE_DEPTH) return "[TRUNCATED]";
  if (typeof value === "string") return redactText(value);
  if (typeof value === "boolean" || value === null) return value;
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : "[NON_FINITE]";
  }
  if (Array.isArray(value)) {
    return value.slice(0, 64).map((item) => redactValue(item, depth + 1));
  }
  if (!value || typeof value !== "object") return "[UNSUPPORTED]";
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
      .slice(0, 64)
      .map(([key, child], index) => {
        const sensitive = isSensitiveFieldName(key);
        return [
          sensitive ? "redactedField_" + index : key,
          sensitive ? "[REDACTED]" : redactValue(child, depth + 1),
        ];
      }),
  );
}

function redactText(value: string): string {
  let redacted = value;
  for (const pattern of SECRET_PATTERNS) {
    redacted = redacted.replace(
      new RegExp(pattern.source, "g" + pattern.flags),
      "[REDACTED]",
    );
  }
  return redacted.length > MAX_TRACE_STRING
    ? redacted.slice(0, MAX_TRACE_STRING - 1) + "…"
    : redacted;
}

function containsSecret(value: string): boolean {
  return SECRET_PATTERNS.some((pattern) => pattern.test(value));
}

function isSensitiveFieldName(value: string): boolean {
  return SENSITIVE_FIELD_NAME.test(value);
}
