/** Shared validation primitives for additive Epic 9R contracts. */
export const FOUNDATION_HARDENING_CONTRACT_VERSION = "2026-08-12" as const;

export interface CanonicalScopeV2 {
  readonly tenantId: string;
  readonly userId: string;
  readonly workspaceId: string;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function assertExactKeys(
  value: Record<string, unknown>,
  allowed: readonly string[],
  label: string,
): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) {
      throw new TypeError(`${label} must not contain ${key}.`);
    }
  }
}

export function assertIdentifier(
  value: unknown,
  label: string,
): asserts value is string {
  if (
    typeof value !== "string" ||
    !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value)
  ) {
    throw new TypeError(`${label} must be a safe identifier.`);
  }
}

export function assertSha256(
  value: unknown,
  label: string,
): asserts value is string {
  if (typeof value !== "string" || !/^[a-f0-9]{64}$/i.test(value)) {
    throw new TypeError(`${label} must be a SHA-256 hash.`);
  }
}

export function assertTimestamp(
  value: unknown,
  label: string,
): asserts value is string {
  if (
    typeof value !== "string" ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/.test(
      value,
    ) ||
    !Number.isFinite(Date.parse(value))
  ) {
    throw new TypeError(`${label} must be an ISO timestamp.`);
  }
}

export function assertCanonicalScopeV2(
  value: unknown,
  label = "Scope",
): asserts value is CanonicalScopeV2 {
  if (!isRecord(value)) throw new TypeError(`${label} is required.`);
  assertExactKeys(value, ["tenantId", "userId", "workspaceId"], label);
  assertIdentifier(value.tenantId, `${label} tenantId`);
  assertIdentifier(value.userId, `${label} userId`);
  assertIdentifier(value.workspaceId, `${label} workspaceId`);
}

export function assertMatchingScope(
  actual: CanonicalScopeV2,
  expected: CanonicalScopeV2,
  label: string,
): void {
  for (const key of ["tenantId", "userId", "workspaceId"] as const) {
    if (actual[key] !== expected[key]) {
      throw new TypeError(`${label} does not match authenticated scope.`);
    }
  }
}

export function assertPositiveInteger(
  value: unknown,
  label: string,
): asserts value is number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    throw new TypeError(`${label} must be a positive integer.`);
  }
}

export function assertNonEmptyString(
  value: unknown,
  label: string,
): asserts value is string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new TypeError(`${label} must be non-empty text.`);
  }
}
