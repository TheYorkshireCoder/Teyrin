/*
 * Small, dependency-free validators shared by the release-fabric contracts.
 * The same shape as `@teyrin/contracts`' helpers: exact keys, bounded text and
 * no control characters. Release data crosses the main process, the renderer
 * and the Android companion, so every record is validated on the way in and on
 * the way out.
 */

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function requireRecord(
  value: unknown,
  label: string,
): Record<string, unknown> {
  if (!isRecord(value)) throw new TypeError(`${label} is required.`);
  return value;
}

export function assertExactKeys(
  value: Record<string, unknown>,
  allowed: readonly string[],
  label: string,
): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) {
      throw new TypeError(`${label} has an unsupported field: ${key}.`);
    }
  }
}

export function assertIdentifier(value: unknown, label: string): string {
  if (
    typeof value !== "string" ||
    !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u.test(value)
  ) {
    throw new TypeError(`${label} is invalid.`);
  }
  return value;
}

export function assertNonEmptyString(value: unknown, label: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new TypeError(`${label} must be a non-empty string.`);
  }
  return value;
}

export function assertText(
  value: unknown,
  label: string,
  maximum: number,
  allowEmpty = false,
): string {
  if (
    typeof value !== "string" ||
    value.length > maximum ||
    (!allowEmpty && !value.trim()) ||
    [...value].some((character) => {
      const code = character.codePointAt(0) ?? 0;
      return (
        (code < 32 && code !== 9 && code !== 10 && code !== 13) || code === 127
      );
    })
  ) {
    throw new TypeError(`${label} is invalid.`);
  }
  return value;
}

export function assertPositiveInteger(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    throw new TypeError(`${label} must be a positive integer.`);
  }
  return value;
}

export function assertNonNegativeInteger(
  value: unknown,
  label: string,
): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new TypeError(`${label} must be a non-negative integer.`);
  }
  return value;
}

export function assertTimestamp(value: unknown, label: string): string {
  if (
    typeof value !== "string" ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/u.test(value) ||
    Number.isNaN(Date.parse(value))
  ) {
    throw new TypeError(`${label} must be an ISO-8601 UTC timestamp.`);
  }
  return value;
}

export function assertSha256(value: unknown, label: string): string {
  if (typeof value !== "string" || !/^[a-f0-9]{64}$/u.test(value)) {
    throw new TypeError(`${label} must be a lowercase SHA-256 hash.`);
  }
  return value;
}

export function assertGitCommit(value: unknown, label: string): string {
  if (typeof value !== "string" || !/^[a-f0-9]{7,40}$/u.test(value)) {
    throw new TypeError(`${label} must be a Git commit SHA.`);
  }
  return value;
}

export function assertOneOf<T extends string>(
  value: unknown,
  allowed: readonly T[],
  label: string,
): T {
  if (typeof value !== "string" || !allowed.includes(value as T)) {
    throw new TypeError(`${label} is unsupported.`);
  }
  return value as T;
}

export function assertBoolean(value: unknown, label: string): boolean {
  if (typeof value !== "boolean") {
    throw new TypeError(`${label} must be true or false.`);
  }
  return value;
}

export function assertStringArray(
  value: unknown,
  label: string,
  maximum: number,
  maxLength = 500,
): readonly string[] {
  if (!Array.isArray(value) || value.length > maximum) {
    throw new TypeError(`${label} is invalid.`);
  }
  for (const item of value) assertText(item, label, maxLength);
  return value as readonly string[];
}

/** A safe relative folder or file path inside a project. */
export function assertRelativePath(value: unknown, label: string): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > 1_024 ||
    value.includes("\0") ||
    /^(?:[A-Za-z]:|[\\/])/u.test(value) ||
    value.startsWith("~")
  ) {
    throw new TypeError(`${label} must be a relative path.`);
  }
  const parts = value.replace(/\\/gu, "/").split("/");
  if (
    parts.some(
      (part) => part === ".." || part === "." || part.trim().length === 0,
    )
  ) {
    throw new TypeError(`${label} must stay inside the project.`);
  }
  return parts.join("/");
}

export function uniqueBy<T>(
  items: readonly T[],
  key: (item: T) => string,
  label: string,
): void {
  const seen = new Set<string>();
  for (const item of items) {
    const value = key(item);
    if (seen.has(value)) throw new TypeError(`${label} must be unique.`);
    seen.add(value);
  }
}
