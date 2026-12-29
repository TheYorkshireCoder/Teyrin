import { hostname } from "node:os";

import { validateCloudOwnerId } from "./cloud-connector-promotion.js";

/**
 * Wave 2 Phase D — Zero-Content Mobile Push Wake Client.
 *
 * Security invariants (AGENTS.md Rules 1–3):
 * - Requests sent to `POST /v1/push/notify` NEVER contain prompt text, file
 *   names, diffs, email snippets, custom titles/bodies, or secrets — strictly
 *   `{ kind }` or `{ kind, targetId }`.
 * - Every request is strictly bounded to <= 3 seconds and fails silently so
 *   network or service issues NEVER block or break local Desktop execution.
 * - Licence tokens stay strictly in the main process (`Authorization: Bearer`).
 */

export type CloudPushKindV1 =
  "approval_needed" | "briefing_ready" | "chat_reply" | "task_finished";

export const CLOUD_PUSH_KINDS: ReadonlySet<CloudPushKindV1> = new Set([
  "approval_needed",
  "briefing_ready",
  "chat_reply",
  "task_finished",
]);

export const MAX_CLOUD_PUSH_TIMEOUT_MS = 3_000;
export const DEFAULT_CLOUD_PUSH_TIMEOUT_MS = 2_500;

export interface CloudPushNotifyInputV1 {
  readonly deviceName?: string;
  readonly fetcher?: typeof fetch;
  readonly kind: CloudPushKindV1;
  readonly licenceToken: string;
  readonly ownerId?: string;
  readonly platform?: "linux" | "macos" | "windows";
  readonly serviceUrl: string;
  readonly targetId?: string;
  readonly timeoutMs?: number;
}

export interface CloudPushNotifyResultV1 {
  readonly configured?: boolean;
  readonly failed?: number;
  readonly ok: boolean;
  readonly reason?: string;
  readonly sent?: number;
  readonly skipped?: boolean;
  readonly skippedQuietHours?: number;
}

const SAFE_OPAQUE_TARGET_ID_RE = /^[A-Za-z0-9._:-]{1,120}$/u;

const FORBIDDEN_TARGET_SECRET_RE: readonly RegExp[] = [
  /\b(?:sk|rk)_(?:live|test)_/iu,
  /\bsk-(?:ant|proj|svcacct)-/iu,
  /\bsk-[A-Za-z0-9]{20,}/u,
  /\bgh[pousr]_/u,
  /\bgithub_pat_/u,
  /\beyJ[A-Za-z0-9_-]{10,}\./u,
  /-----BEGIN/u,
];

export function isValidCloudPushKind(value: unknown): value is CloudPushKindV1 {
  return (
    typeof value === "string" && CLOUD_PUSH_KINDS.has(value as CloudPushKindV1)
  );
}

/**
 * Ensures `targetId` is strictly an opaque, bounded identifier with no
 * whitespace, control characters, or secret-shaped tokens.
 */
export function sanitizeZeroContentTargetId(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 120) return undefined;
  if (!SAFE_OPAQUE_TARGET_ID_RE.test(trimmed)) return undefined;
  if (FORBIDDEN_TARGET_SECRET_RE.some((pattern) => pattern.test(trimmed))) {
    return undefined;
  }
  return trimmed;
}

/**
 * Constructs a strictly zero-content push notification payload containing ONLY
 * `kind` and an optional opaque `targetId`. Any extra fields are impossible.
 */
export function buildZeroContentPushBody(
  kind: CloudPushKindV1,
  targetId?: string,
): { readonly kind: CloudPushKindV1; readonly targetId?: string } {
  if (!isValidCloudPushKind(kind)) {
    throw new TypeError(`Unsupported mobile push kind: ${String(kind)}`);
  }
  const safeTargetId = sanitizeZeroContentTargetId(targetId);
  return safeTargetId !== undefined
    ? { kind, targetId: safeTargetId }
    : { kind };
}

function normalizeServiceOrigin(serviceUrl: string): string | undefined {
  try {
    const parsed = new URL(serviceUrl.trim());
    if (parsed.protocol !== "https:") return undefined;
    return parsed.origin;
  } catch {
    return undefined;
  }
}

function defaultPlatform(): "linux" | "macos" | "windows" {
  if (process.platform === "darwin") return "macos";
  if (process.platform === "win32") return "windows";
  return "linux";
}

function defaultDeviceName(): string {
  const raw = hostname()
    .trim()
    .replace(/\.local$/iu, "");
  return (raw || "My computer").slice(0, 60);
}

function clampPushTimeoutMs(timeoutMs?: number): number {
  if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs)) {
    return DEFAULT_CLOUD_PUSH_TIMEOUT_MS;
  }
  return Math.min(
    MAX_CLOUD_PUSH_TIMEOUT_MS,
    Math.max(100, Math.floor(timeoutMs)),
  );
}

/**
 * Sends a best-effort, non-blocking, strictly zero-content wake ping to
 * `POST /v1/push/notify`. Never throws: network failures, HTTP errors, and
 * timeouts return `{ ok: false, reason }` cleanly.
 */
export async function sendZeroContentMobilePush(
  input: CloudPushNotifyInputV1,
): Promise<CloudPushNotifyResultV1> {
  if (!isValidCloudPushKind(input.kind)) {
    return { ok: false, reason: "invalid_kind", skipped: true };
  }
  const origin = normalizeServiceOrigin(input.serviceUrl);
  if (!origin) {
    return { ok: false, reason: "invalid_service_url", skipped: true };
  }
  const token =
    typeof input.licenceToken === "string" ? input.licenceToken.trim() : "";
  if (!token) {
    return { ok: false, reason: "missing_licence", skipped: true };
  }

  let ownerId: string | undefined;
  if (input.ownerId !== undefined) {
    try {
      ownerId = validateCloudOwnerId(input.ownerId);
    } catch {
      return { ok: false, reason: "invalid_owner_id", skipped: true };
    }
  }

  const body = buildZeroContentPushBody(input.kind, input.targetId);
  const timeoutMs = clampPushTimeoutMs(input.timeoutMs);
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort();
  }, timeoutMs);
  timer.unref?.();

  try {
    const fetcher = input.fetcher ?? fetch;
    const response = await fetcher(`${origin}/v1/push/notify`, {
      body: JSON.stringify(body),
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        "X-Teyrin-Device-Name": (
          input.deviceName?.trim() || defaultDeviceName()
        ).slice(0, 60),
        ...(ownerId ? { "X-Teyrin-Owner-Id": ownerId } : {}),
        "X-Teyrin-Platform": input.platform ?? defaultPlatform(),
      },
      method: "POST",
      signal: controller.signal,
    });
    if (!response.ok) {
      return {
        ok: false,
        reason: `http_${response.status}`,
      };
    }
    const parsed = (await response.json().catch(() => ({}))) as {
      readonly configured?: unknown;
      readonly failed?: unknown;
      readonly ok?: unknown;
      readonly sent?: unknown;
      readonly skippedQuietHours?: unknown;
    };
    return {
      ...(typeof parsed.configured === "boolean"
        ? { configured: parsed.configured }
        : {}),
      ...(typeof parsed.failed === "number" ? { failed: parsed.failed } : {}),
      ok: parsed.ok !== false,
      ...(typeof parsed.sent === "number" ? { sent: parsed.sent } : {}),
      ...(typeof parsed.skippedQuietHours === "number"
        ? { skippedQuietHours: parsed.skippedQuietHours }
        : {}),
    };
  } catch (error) {
    const aborted =
      controller.signal.aborted ||
      (error instanceof Error && error.name === "AbortError");
    return {
      ok: false,
      reason: aborted ? "timeout" : "network_error",
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Bounded in-memory deduplicator so repeated status or broker events for the
 * same `(kind, targetId)` trigger at most one wake ping.
 */
export class CloudPushWakeDeduplicator {
  readonly #maxEntries: number;
  readonly #seen = new Set<string>();

  public constructor(maxEntries = 500) {
    this.#maxEntries = Math.max(16, maxEntries);
  }

  /**
   * Returns true if this `(kind, targetId)` has not been dispatched yet and
   * marks it as seen. Events without a `targetId` are never deduplicated.
   */
  public claim(kind: CloudPushKindV1, targetId?: string): boolean {
    const safeTarget = sanitizeZeroContentTargetId(targetId);
    if (!safeTarget) return true;
    const key = `${kind}:${safeTarget}`;
    if (this.#seen.has(key)) return false;
    if (this.#seen.size >= this.#maxEntries) {
      const oldest = this.#seen.values().next().value;
      if (oldest !== undefined) {
        this.#seen.delete(oldest);
      }
    }
    this.#seen.add(key);
    return true;
  }

  public clear(): void {
    this.#seen.clear();
  }
}
