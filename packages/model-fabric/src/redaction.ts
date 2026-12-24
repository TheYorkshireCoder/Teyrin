import type { RedactedModelError } from "@teyrin/contracts";

const sensitivePatterns = [
  /Bearer\s+[^\s,;]+/gi,
  /(?:x-(?:goog-)?api-key)\s*:\s*[^\s,;]+/gi,
  /(?:api[_-]?key|token|password|key)=([^\s&]+)/gi,
  /sk-[A-Za-z0-9_-]+/g,
  /AIza[A-Za-z0-9_-]+/g,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{16,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /\bhf_[A-Za-z0-9]{20,}\b/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
];

export function redactForModelError(value: string, secret?: string): string {
  let redacted = value;
  if (secret) redacted = redacted.replaceAll(secret, "[REDACTED]");
  for (const pattern of sensitivePatterns) {
    redacted = redacted.replace(pattern, (match) =>
      match.toLowerCase().startsWith("bearer")
        ? "Bearer [REDACTED]"
        : "[REDACTED]",
    );
  }
  return redacted.slice(0, 480);
}

export function normaliseProviderError(
  error: unknown,
  secret?: string,
): RedactedModelError {
  const message = redactForModelError(
    error instanceof Error ? error.message : "Unknown provider error.",
    secret,
  );
  const status = error instanceof ProviderHttpError ? error.status : undefined;

  if (status === 402 || status === 429) {
    return {
      code: "rate_limited",
      message:
        status === 402
          ? "Provider credits or payment limit reached."
          : "Provider rate limited the request.",
      retryable: status === 429,
    };
  }
  if (status !== undefined && status >= 500) {
    return {
      code: "unavailable",
      message: "Provider is temporarily unavailable.",
      retryable: true,
    };
  }
  if (status !== undefined) {
    return { code: "provider", message, retryable: false };
  }
  return { code: "network", message, retryable: true };
}

/**
 * Closed allowlist of known provider error codes/types that may be surfaced
 * from an in-stream error payload. Any unknown string (including key-shaped
 * tokens such as `ghp_...`, `hf_...`, `npm_...`, `sk_live_...`, `sk-...`,
 * `r8_...` or arbitrary underscore prose) is dropped.
 */
const SAFE_PROVIDER_ERROR_TOKENS = new Set<string>([
  "aborted",
  "api_error",
  "authentication_error",
  "bad_gateway",
  "bad_request",
  "billing_not_active",
  "capacity_exceeded",
  "connection_error",
  "content_filter",
  "content_filter_error",
  "context_length_exceeded",
  "deadline_exceeded",
  "empty_stream",
  "failed_precondition",
  "forbidden",
  "gateway_timeout",
  "insufficient_quota",
  "internal_error",
  "invalid_api_key",
  "invalid_argument",
  "invalid_json",
  "invalid_max_tokens",
  "invalid_model",
  "invalid_request_error",
  "invalid_tool_schema",
  "model_not_found",
  "model_overloaded",
  "moderation_blocked",
  "network_error",
  "no_endpoints_found",
  "not_found",
  "overloaded_error",
  "payment_required",
  "permission_denied",
  "permission_error",
  "provider_error",
  "quota_exceeded",
  "rate_limit",
  "rate_limit_exceeded",
  "request_timeout",
  "resource_exhausted",
  "server_error",
  "service_unavailable",
  "stream_error",
  "timeout",
  "tokens_exceeded",
  "too_many_requests",
  "unauthenticated",
  "unauthorized",
  "unavailable",
  "unsupported_parameter",
  "upstream_error",
]);

const HTTP_STATUS_STRING_PATTERN = /^[1-5]\d{2}$/u;

/**
 * Extracts only closed, structured identifiers from an in-stream provider
 * error payload: allowlisted `code`/`type`/`status` tokens and bounded HTTP
 * status integers (`100..599`). Raw provider prose and arbitrary identifiers
 * are never retained, so a hostile or careless upstream cannot echo secrets or
 * instructions into the owner-facing error.
 */
export function summariseProviderStreamError(value: unknown): string {
  if (!value || typeof value !== "object" || Array.isArray(value)) return "";
  const record = value as Record<string, unknown>;
  const error = record.error;
  if (!error || typeof error !== "object" || Array.isArray(error)) return "";
  const fields = error as Record<string, unknown>;
  const parts: string[] = [];
  const pushToken = (
    label: string,
    raw: unknown,
    allowHttpStatus: boolean,
  ): void => {
    if (typeof raw !== "string") return;
    const token = raw.trim().toLowerCase();
    if (
      SAFE_PROVIDER_ERROR_TOKENS.has(token) ||
      (allowHttpStatus && HTTP_STATUS_STRING_PATTERN.test(token))
    ) {
      parts.push(`${label}: ${token}`);
    }
  };
  const pushHttpStatus = (label: string, raw: unknown): void => {
    if (
      typeof raw === "number" &&
      Number.isInteger(raw) &&
      raw >= 100 &&
      raw <= 599
    ) {
      parts.push(`${label}: ${raw}`);
    }
  };
  pushToken("code", fields.code, true);
  pushHttpStatus("code", fields.code);
  pushToken("type", fields.type, false);
  pushToken("status", fields.status, true);
  pushHttpStatus("status", fields.status);
  return parts.slice(0, 3).join("; ");
}

export type ProviderBadRequestReason =
  | "bad_request"
  | "context_length"
  | "invalid_max_tokens"
  | "invalid_model"
  | "invalid_tool_schema"
  | "unsupported_parameter";

const MAX_PROVIDER_ERROR_BODY_BYTES = 4_096;

function extractErrorClassificationText(rawBody: string): string {
  const trimmed = rawBody.trim();
  if (trimmed.length === 0) return "";
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const record = parsed as Record<string, unknown>;
      const parts: string[] = [];
      const collect = (value: unknown, depth: number): void => {
        if (depth > 3 || value === null || value === undefined) return;
        if (typeof value === "string") {
          parts.push(value);
          return;
        }
        if (Array.isArray(value)) {
          for (const item of value.slice(0, 8)) collect(item, depth + 1);
          return;
        }
        if (typeof value === "object") {
          const obj = value as Record<string, unknown>;
          for (const key of [
            "code",
            "detail",
            "error",
            "errors",
            "message",
            "param",
            "status",
            "type",
          ] as const) {
            if (key in obj) collect(obj[key], depth + 1);
          }
        }
      };
      collect(record, 0);
      if (parts.length > 0) return parts.join(" ");
    }
  } catch {
    // Non-JSON provider error body; classify directly on the bounded text.
  }
  return trimmed;
}

/**
 * Classifies a bounded HTTP 400/422 provider error body into a closed, safe
 * enum without ever retaining or interpolating raw provider text or secrets.
 */
export function classifyProviderBadRequest(
  rawBody: string,
): ProviderBadRequestReason {
  const text = extractErrorClassificationText(rawBody);
  if (text.length === 0) return "bad_request";

  if (
    /model[\s_-]*not[\s_-]*(?:exist|found)|not a valid model|unknown model|invalid model|unsupported model|model\b[^\n]{0,80}\bdoes not exist|does not have access to[^\n]{0,40}\bmodel\b|models\/[^\s"]+ is not found|no endpoints found/i.test(
      text,
    )
  ) {
    return "invalid_model";
  }

  if (
    /\bmax_(?:completion_|output_)?tokens\b|\bmaxoutputtokens\b/i.test(text)
  ) {
    return "invalid_max_tokens";
  }

  if (
    /context_length_exceeded|maximum context length|context window|prompt is too long|input[^\n]{0,60}exceeds?[^\n]{0,40}(?:maximum|limit|context)|too many tokens|token count[^\n]{0,40}exceeds|exceeds[^\n]{0,40}token limit/i.test(
      text,
    )
  ) {
    return "context_length";
  }

  if (
    /\btool_choice\b|tools\[\d+\]|function\.name|function_declarations|functiondeclarations|\binput_schema\b|tool[\s_-]*schema|invalid tool|invalid function|does not support (?:tools|function)|tools? (?:are|is) not supported|match ['"`]?\^\[a-zA-Z0-9/i.test(
      text,
    )
  ) {
    return "invalid_tool_schema";
  }

  if (
    /unsupported parameter|unknown parameter|unrecognized request argument|extra inputs are not permitted|unknown (?:field|name)|unsupported value|is not supported with this model/i.test(
      text,
    )
  ) {
    return "unsupported_parameter";
  }

  return "bad_request";
}

async function readBoundedErrorBody(
  response: Response,
  maxBytes = MAX_PROVIDER_ERROR_BODY_BYTES,
  signal?: AbortSignal,
): Promise<string> {
  if (!response.body || signal?.aborted) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < maxBytes) {
      if (signal?.aborted) break;
      const next = await reader.read();
      if (next.done || !next.value) break;
      const remaining = maxBytes - total;
      const slice =
        next.value.byteLength > remaining
          ? next.value.subarray(0, remaining)
          : next.value;
      chunks.push(slice);
      total += slice.byteLength;
      if (next.value.byteLength >= remaining) break;
    }
  } catch {
    // Ignore error-body read failures; the HTTP status still governs.
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
  if (total === 0) return "";
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(combined);
}

const MIN_RETRY_AFTER_MS = 1_000;
const MAX_RETRY_AFTER_MS = 60_000;

/**
 * Parses an HTTP `Retry-After` header (seconds or HTTP-date) into a bounded
 * millisecond delay. Returns `undefined` when missing, malformed, or expired.
 */
export function parseRetryAfterMs(
  headerValue: string | null | undefined,
  nowMs = Date.now(),
): number | undefined {
  if (typeof headerValue !== "string") return undefined;
  const trimmed = headerValue.trim();
  if (trimmed.length === 0 || trimmed.length > 64) return undefined;
  if (/^\d+(?:\.\d+)?$/u.test(trimmed)) {
    const seconds = Number(trimmed);
    if (!Number.isFinite(seconds) || seconds <= 0) return undefined;
    return Math.min(
      MAX_RETRY_AFTER_MS,
      Math.max(MIN_RETRY_AFTER_MS, Math.round(seconds * 1_000)),
    );
  }
  const parsedDate = Date.parse(trimmed);
  if (!Number.isFinite(parsedDate)) return undefined;
  const deltaMs = parsedDate - nowMs;
  if (deltaMs <= 0) return undefined;
  return Math.min(MAX_RETRY_AFTER_MS, Math.max(MIN_RETRY_AFTER_MS, deltaMs));
}

/**
 * Builds a `ProviderHttpError` from a failed HTTP response. For 400/422
 * responses, reads at most 4 KB of the error body and maps it to a closed,
 * safe reason token without ever interpolating raw provider text or secrets.
 */
export async function createProviderHttpError(
  response: Response,
  signal?: AbortSignal,
): Promise<ProviderHttpError> {
  const status = response.status;
  const retryAfterMs =
    status === 429 || status === 503
      ? parseRetryAfterMs(response.headers?.get("retry-after"))
      : undefined;
  if (status === 400 || status === 422) {
    const body = await readBoundedErrorBody(
      response,
      MAX_PROVIDER_ERROR_BODY_BYTES,
      signal,
    );
    const reason = classifyProviderBadRequest(body);
    const message =
      reason === "bad_request"
        ? `Provider request failed with status ${status}.`
        : `Provider request failed with status ${status} (${reason}).`;
    return new ProviderHttpError(status, message, reason);
  }
  return new ProviderHttpError(
    status,
    `Provider request failed with status ${status}.`,
    undefined,
    retryAfterMs,
  );
}

export class ProviderHttpError extends Error {
  public constructor(
    public readonly status: number,
    message: string,
    public readonly reason?: ProviderBadRequestReason,
    public readonly retryAfterMs?: number,
  ) {
    super(message);
  }
}
