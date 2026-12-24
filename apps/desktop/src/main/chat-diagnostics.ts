import { appendFileSync, mkdirSync, renameSync, statSync } from "node:fs";
import { join } from "node:path";

import { redactPreviewSecrets } from "./founder-runtime-helpers.js";

/**
 * A local record of why chat requests failed. The owner sees a short, safe
 * message; this keeps the underlying error (secrets redacted) on this
 * computer so a failure that only says "could not complete" can be traced.
 * It never leaves the machine and holds no prompts or replies.
 */
const MAX_LOG_BYTES = 256 * 1024;
let logDirectory: string | undefined;

export type ProviderFailureCategoryV1 =
  | "http_400"
  | "http_401"
  | "http_402"
  | "http_403"
  | "http_404"
  | "http_429"
  | "http_503"
  | "http_5xx"
  | "local_spend_cap"
  | "offline"
  | "timeout"
  | "unknown";

export type ProviderDiagnosticStageV1 =
  | "catalogue_refresh"
  | "chat_dispatch"
  | "key_status_check"
  | "preflight"
  | "research"
  | "route_selection"
  | "unknown";

export interface ProviderFailureContextV1 {
  readonly dispatched?: boolean;
  readonly model?: string;
  readonly providerId?: string;
  readonly providerLabel?: string;
  readonly routeId?: string;
  readonly stage?: ProviderDiagnosticStageV1 | string;
}

export interface ProviderFailureDiagnosticV1 {
  readonly category: ProviderFailureCategoryV1;
  readonly dispatched: boolean;
  readonly httpStatus?: number;
  readonly localCapPeriod?: "daily" | "monthly" | "weekly";
  readonly model?: string;
  readonly networkCode?: string;
  readonly providerId?: string;
  readonly providerLabel?: string;
  readonly reason: string;
  readonly remedy: string;
  readonly retryAfterSeconds?: number;
  readonly routeId?: string;
  readonly stage: string;
}

const KNOWN_NETWORK_CODES = new Set<string>([
  "EAI_AGAIN",
  "ECONNABORTED",
  "ECONNREFUSED",
  "ECONNRESET",
  "EHOSTUNREACH",
  "ENETDOWN",
  "ENETUNREACH",
  "ENOTFOUND",
  "EPIPE",
  "ERR_NETWORK",
  "ETIMEDOUT",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_SOCKET",
]);

const TIMEOUT_NETWORK_CODES = new Set<string>([
  "ECONNABORTED",
  "ETIMEDOUT",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
]);

const BAD_REQUEST_REASON_TOKENS = new Map<
  string,
  { readonly reason: string; readonly remedy: string }
>([
  [
    "invalid_model",
    {
      reason: "does not recognise the requested model ID",
      remedy:
        "Refresh the model catalogue in Models & Keys and choose an available model.",
    },
  ],
  [
    "context_length",
    {
      reason:
        "rejected the request because it exceeded the model's context window",
      remedy:
        "Shorten your message, start a new chat, or choose a model with a larger context window.",
    },
  ],
  [
    "invalid_max_tokens",
    {
      reason: "rejected the requested reply length limit for this model",
      remedy:
        "Lower the requested output length or switch to another model in Models & Keys.",
    },
  ],
  [
    "invalid_tool_schema",
    {
      reason: "rejected the tool definitions sent with this request",
      remedy:
        "Switch to a model with compatible tool-calling support or try again without tools.",
    },
  ],
  [
    "unsupported_parameter",
    {
      reason: "rejected an unsupported request setting for this model",
      remedy: "Switch to a different model or route in Models & Keys.",
    },
  ],
  [
    "bad_request",
    {
      reason: "rejected this request as invalid",
      remedy: "Check the selected model and request settings in Models & Keys.",
    },
  ],
]);

export function setChatDiagnosticsDirectory(directory: string): void {
  logDirectory = directory;
}

export function redactDiagnosticText(value: string, maxLength = 240): string {
  return redactPreviewSecrets(value)
    .replace(
      /\b(?:x-(?:goog-)?api-key|authorization)\s*[:=]\s*[^\s,;]+/giu,
      "[redacted]",
    )
    .replace(
      /([?&](?:api[_-]?key|key|token|secret)=)[^&\s]+/giu,
      "$1[redacted]",
    )
    .replace(/\s+/gu, " ")
    .trim()
    .slice(0, maxLength);
}

function sanitiseIdentifier(
  value: string | undefined,
  maxLength = 128,
): string | undefined {
  if (typeof value !== "string") return undefined;
  const cleaned = redactDiagnosticText(value, maxLength);
  return cleaned.length > 0 ? cleaned : undefined;
}

function extractHttpStatus(error: unknown): number | undefined {
  if (typeof error === "object" && error !== null) {
    const record = error as {
      readonly httpStatus?: unknown;
      readonly status?: unknown;
      readonly cause?: unknown;
    };
    const direct =
      typeof record.httpStatus === "number"
        ? record.httpStatus
        : typeof record.status === "number"
          ? record.status
          : undefined;
    if (
      direct !== undefined &&
      Number.isInteger(direct) &&
      direct >= 100 &&
      direct <= 599
    ) {
      return direct;
    }
    if (error instanceof Error) {
      const match =
        /^Provider request failed with status (\d{3})\b/u.exec(error.message) ??
        /\bHTTP\s+(\d{3})\b/u.exec(error.message);
      if (match?.[1]) {
        const parsed = Number(match[1]);
        if (parsed >= 100 && parsed <= 599) return parsed;
      }
      if (record.cause !== undefined && record.cause !== error) {
        return extractHttpStatus(record.cause);
      }
    }
  }
  return undefined;
}

function extractBadRequestToken(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const rawReason = (error as { readonly reason?: unknown }).reason;
  if (
    typeof rawReason === "string" &&
    BAD_REQUEST_REASON_TOKENS.has(rawReason)
  ) {
    return rawReason;
  }
  if (error instanceof Error) {
    const match =
      /\((invalid_model|context_length|invalid_max_tokens|invalid_tool_schema|unsupported_parameter|bad_request)\)/u.exec(
        error.message,
      );
    if (match?.[1]) return match[1];
  }
  return undefined;
}

function extractRetryAfterSeconds(error: unknown): number | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const retryAfterMs = (error as { readonly retryAfterMs?: unknown })
    .retryAfterMs;
  if (
    typeof retryAfterMs === "number" &&
    Number.isFinite(retryAfterMs) &&
    retryAfterMs > 0
  ) {
    return Math.min(3_600, Math.max(1, Math.ceil(retryAfterMs / 1_000)));
  }
  return undefined;
}

function extractNetworkCode(error: unknown, depth = 0): string | undefined {
  if (depth > 3 || typeof error !== "object" || error === null) {
    return undefined;
  }
  const code = (error as { readonly code?: unknown }).code;
  if (typeof code === "string" && KNOWN_NETWORK_CODES.has(code)) {
    return code;
  }
  const cause = (error as { readonly cause?: unknown }).cause;
  if (cause !== undefined && cause !== error) {
    return extractNetworkCode(cause, depth + 1);
  }
  return undefined;
}

function isLocalSpendCapError(error: unknown): {
  readonly matched: boolean;
  readonly period?: "daily" | "monthly" | "weekly";
  readonly capUsd?: number;
  readonly spentUsd?: number;
} {
  if (!(error instanceof Error)) return { matched: false };
  const record = error as {
    readonly capUsd?: unknown;
    readonly code?: unknown;
    readonly period?: unknown;
    readonly spentUsd?: unknown;
  };
  const isCap =
    error.name === "RollingSpendCapExceededError" ||
    record.code === "local_spend_cap";
  if (!isCap) return { matched: false };
  const period =
    record.period === "daily" ||
    record.period === "weekly" ||
    record.period === "monthly"
      ? record.period
      : undefined;
  const capUsd =
    typeof record.capUsd === "number" &&
    Number.isFinite(record.capUsd) &&
    record.capUsd >= 0
      ? record.capUsd
      : undefined;
  const spentUsd =
    typeof record.spentUsd === "number" &&
    Number.isFinite(record.spentUsd) &&
    record.spentUsd >= 0
      ? record.spentUsd
      : undefined;
  return {
    ...(capUsd !== undefined ? { capUsd } : {}),
    matched: true,
    ...(period ? { period } : {}),
    ...(spentUsd !== undefined ? { spentUsd } : {}),
  };
}

function formatProviderSubject(
  providerLabel: string | undefined,
  providerId: string | undefined,
): string {
  if (providerLabel) return providerLabel;
  if (providerId === "openrouter") return "OpenRouter";
  if (providerId) return providerId;
  return "The selected provider";
}

function isLocalProviderId(providerId: string | undefined): boolean {
  return providerId === "ollama";
}

function isCredentialRejectedCatalogueError(error: unknown): boolean {
  return (
    error instanceof Error &&
    error.name === "ModelCatalogueError" &&
    (error as { readonly code?: unknown }).code === "credential_rejected"
  );
}

/**
 * Classifies a provider, network, or local-budget failure into a structured,
 * redacted diagnostic with explicit provider attribution, dispatch state, and
 * actionable remedy. Never exposes API keys, raw error bodies, or prompts,
 * and never blames OpenRouter credit for local or unattributed failures.
 */
export function classifyProviderFailure(
  error: unknown,
  context: ProviderFailureContextV1 = {},
): ProviderFailureDiagnosticV1 {
  const providerId = sanitiseIdentifier(context.providerId, 64);
  const providerLabel = sanitiseIdentifier(context.providerLabel, 80);
  const routeId = sanitiseIdentifier(context.routeId, 96);
  const model = sanitiseIdentifier(context.model, 160);
  const stage = sanitiseIdentifier(context.stage, 64) ?? "unknown";
  const subject = formatProviderSubject(providerLabel, providerId);
  const baseAttribution = {
    ...(model ? { model } : {}),
    ...(providerId ? { providerId } : {}),
    ...(providerLabel ? { providerLabel } : {}),
    ...(routeId ? { routeId } : {}),
    stage,
  };

  // 1. Local rolling spend cap (blocked locally before any provider dispatch).
  const localCap = isLocalSpendCapError(error);
  if (localCap.matched) {
    const windowText = localCap.period ? `${localCap.period} ` : "";
    const figures =
      localCap.capUsd !== undefined && localCap.spentUsd !== undefined
        ? ` ($${localCap.spentUsd.toFixed(2)} of $${localCap.capUsd.toFixed(2)})`
        : "";
    return {
      ...baseAttribution,
      category: "local_spend_cap",
      dispatched: context.dispatched ?? false,
      ...(localCap.period ? { localCapPeriod: localCap.period } : {}),
      reason: `Blocked locally before contacting a provider: your Teyrin ${windowText}rolling spend cap was reached${figures}.`,
      remedy:
        "Raise or clear your local spend cap in Settings, wait for the rolling window to reset, or switch to a free local model.",
    };
  }

  // 2. HTTP status errors (400, 401, 402, 403, 404, 429, 503, other 5xx).
  const status = extractHttpStatus(error);
  if (status !== undefined) {
    const dispatched = context.dispatched ?? true;
    const retryAfterSeconds = extractRetryAfterSeconds(error);
    if (status === 400 || status === 422) {
      const token = extractBadRequestToken(error) ?? "bad_request";
      const detail = BAD_REQUEST_REASON_TOKENS.get(token)!;
      return {
        ...baseAttribution,
        category: "http_400",
        dispatched,
        httpStatus: status,
        reason: `${subject} ${detail.reason} (HTTP ${status}).`,
        remedy: detail.remedy,
      };
    }
    if (status === 401) {
      return {
        ...baseAttribution,
        category: "http_401",
        dispatched,
        httpStatus: status,
        reason: `${subject} rejected its saved API key (HTTP 401).`,
        remedy: `Re-enter or replace your ${subject} API key in Settings → Models & Keys and try again.`,
      };
    }
    if (status === 402) {
      return {
        ...baseAttribution,
        category: "http_402",
        dispatched,
        httpStatus: status,
        reason: `${subject} requires available credit or an active billing limit before it can respond (HTTP 402).`,
        remedy: `Check your credit balance and key spending limit on ${subject}, or switch to another configured provider or local model.`,
      };
    }
    if (status === 403) {
      return {
        ...baseAttribution,
        category: "http_403",
        dispatched,
        httpStatus: status,
        reason: `${subject} refused access to this request or model (HTTP 403).`,
        remedy: `Check model access, key spending limits, and privacy/guardrail settings on ${subject}, or switch models.`,
      };
    }
    if (status === 404) {
      return {
        ...baseAttribution,
        category: "http_404",
        dispatched,
        httpStatus: status,
        reason: `${subject} could not find the requested model or endpoint (HTTP 404).`,
        remedy: `Refresh the model catalogue for ${subject} and select an available model.`,
      };
    }
    if (status === 429) {
      const waitHint = retryAfterSeconds
        ? ` Wait about ${retryAfterSeconds}s and try again,`
        : " Wait a moment and try again,";
      return {
        ...baseAttribution,
        category: "http_429",
        dispatched,
        httpStatus: status,
        ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
        reason: `${subject} is rate-limiting requests right now (HTTP 429).`,
        remedy: `${waitHint} or switch to another configured provider or model.`,
      };
    }
    if (status === 503) {
      const waitHint = retryAfterSeconds
        ? ` Try again in about ${retryAfterSeconds}s`
        : " Try again shortly";
      return {
        ...baseAttribution,
        category: "http_503",
        dispatched,
        httpStatus: status,
        ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
        reason: `${subject} is temporarily unavailable or overloaded (HTTP 503).`,
        remedy: `${waitHint} or switch to another configured provider or model.`,
      };
    }
    if (status >= 500) {
      return {
        ...baseAttribution,
        category: "http_5xx",
        dispatched,
        httpStatus: status,
        reason: `${subject} returned a temporary server error (HTTP ${status}).`,
        remedy: `Try again shortly or switch to another configured provider or model.`,
      };
    }
  }

  // 3. Catalogue credential rejection (no numeric HTTP status preserved by caller).
  if (isCredentialRejectedCatalogueError(error)) {
    return {
      ...baseAttribution,
      category: "http_401",
      dispatched: context.dispatched ?? true,
      httpStatus: 401,
      reason: `${subject} rejected its saved API key while reading its model catalogue.`,
      remedy: `Re-enter or replace your ${subject} API key in Settings → Models & Keys and refresh.`,
    };
  }

  // 4. Timeouts and offline / network failures.
  const networkCode = extractNetworkCode(error);
  const errorMessage = error instanceof Error ? error.message : "";
  const isAbortTimeout =
    error instanceof Error &&
    (error.name === "TimeoutError" ||
      (error.name === "AbortError" && /timed? out/iu.test(errorMessage)) ||
      /timed? out/iu.test(errorMessage));
  if (
    (networkCode && TIMEOUT_NETWORK_CODES.has(networkCode)) ||
    isAbortTimeout
  ) {
    return {
      ...baseAttribution,
      category: "timeout",
      dispatched: context.dispatched ?? true,
      ...(networkCode ? { networkCode } : {}),
      reason: `The connection to ${subject} timed out before a complete response arrived.`,
      remedy:
        "Check your internet connection and try again shortly, or switch to a faster model.",
    };
  }

  const looksOffline =
    networkCode !== undefined ||
    errorMessage === "fetch failed" ||
    /\b(?:offline|network error|failed to fetch|could not reach|dns)\b/iu.test(
      errorMessage,
    );
  if (looksOffline) {
    const dispatched = context.dispatched ?? false;
    if (networkCode === "ECONNREFUSED" && isLocalProviderId(providerId)) {
      return {
        ...baseAttribution,
        category: "offline",
        dispatched,
        networkCode,
        reason: `Could not connect to local server ${subject} (connection refused).`,
        remedy:
          "Make sure your local model server (such as Ollama) is running and try again.",
      };
    }
    return {
      ...baseAttribution,
      category: "offline",
      dispatched,
      ...(networkCode ? { networkCode } : {}),
      reason: `Could not reach ${subject} over the network${networkCode ? ` (${networkCode})` : ""}.`,
      remedy:
        "Check your internet connection, VPN, or proxy settings and try again. Cached models remain visible until you reconnect.",
    };
  }

  // 5. Unattributed / unknown failure — never blame OpenRouter credit alone.
  return {
    ...baseAttribution,
    category: "unknown",
    dispatched: context.dispatched ?? false,
    reason:
      providerId || providerLabel
        ? `${subject} could not complete the request for an unrecognised reason.`
        : "The request could not be completed before a specific provider cause was identified.",
    remedy:
      "Check your network connection, selected route, and local spend limits in Settings, then try again.",
  };
}

function describe(error: unknown, depth = 0): Record<string, unknown> {
  if (!(error instanceof Error)) return { type: typeof error };
  const code = (error as { readonly code?: unknown }).code;
  const status = (error as { readonly status?: unknown }).status;
  return {
    name: error.name,
    message: redactDiagnosticText(error.message, 600),
    ...(typeof code === "string" ? { code } : {}),
    ...(typeof status === "number" ? { status } : {}),
    stack: (error.stack ?? "")
      .split("\n")
      .slice(1, 7)
      .map((line) => line.trim()),
    ...(depth < 2 && error.cause !== undefined
      ? { cause: describe(error.cause, depth + 1) }
      : {}),
  };
}

export function recordChatFailure(
  phase: string,
  error: unknown,
  context?: ProviderFailureContextV1,
): ProviderFailureDiagnosticV1 {
  const diagnostic = classifyProviderFailure(error, {
    ...context,
    stage: context?.stage ?? phase,
  });
  console.error(
    "[chat-error]",
    error instanceof Error
      ? `${diagnostic.category} (${diagnostic.providerId ?? "unattributed"}, dispatched=${diagnostic.dispatched}): ${redactDiagnosticText(diagnostic.reason, 180)}`
      : `${diagnostic.category} (${typeof error})`,
  );
  if (!logDirectory) return diagnostic;
  try {
    mkdirSync(logDirectory, { recursive: true });
    const path = join(logDirectory, "chat-errors.log");
    try {
      if (statSync(path).size > MAX_LOG_BYTES) {
        renameSync(path, `${path}.1`);
      }
    } catch {
      // No log yet.
    }
    appendFileSync(
      path,
      `${JSON.stringify({
        at: new Date().toISOString(),
        diagnostic,
        phase,
        ...describe(error),
      })}\n`,
      { mode: 0o600 },
    );
  } catch {
    // Diagnostics must never break the chat.
  }
  return diagnostic;
}
