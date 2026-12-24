import { posix } from "node:path";
import {
  VALID_ATTEMPT_STAGES,
  VALID_ATTEMPT_STATUSES,
  type WorkPackageAuthorityV1,
  type WorkerBoundaryCheckResultV1,
  type WorkerBoundaryViolationV1,
} from "./types.js";

export class WorkPackageValidationError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "WorkPackageValidationError";
  }
}

export class WorkerBoundaryViolationError extends Error {
  public readonly violations: readonly WorkerBoundaryViolationV1[];

  public constructor(violations: readonly WorkerBoundaryViolationV1[]) {
    const detail = violations
      .map((item) =>
        item.matchedRule
          ? `${item.filePath} (${item.reason}: ${item.matchedRule})`
          : `${item.filePath} (${item.reason})`,
      )
      .join(", ");
    super(`Worker boundary violation detected: ${detail}`);
    this.name = "WorkerBoundaryViolationError";
    this.violations = [...violations];
  }
}

export function isPlainRecord(
  value: unknown,
): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function assertNonEmptyString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new WorkPackageValidationError(
      `${field} must be a non-empty string.`,
    );
  }
  return value;
}

export function assertString(value: unknown, field: string): string {
  if (typeof value !== "string") {
    throw new WorkPackageValidationError(`${field} must be a string.`);
  }
  return value;
}

export function assertOptionalNonEmptyString(
  value: unknown,
  field: string,
): string | undefined {
  if (value === undefined) return undefined;
  return assertNonEmptyString(value, field);
}

export function assertIsoTimestamp(value: unknown, field: string): string {
  const str = assertNonEmptyString(value, field);
  if (Number.isNaN(Date.parse(str))) {
    throw new WorkPackageValidationError(
      `${field} must be a valid ISO timestamp.`,
    );
  }
  return str;
}

export function assertStringArray(
  value: unknown,
  field: string,
): readonly string[] {
  if (!Array.isArray(value)) {
    throw new WorkPackageValidationError(
      `${field} must be an array of strings.`,
    );
  }
  for (const [index, entry] of value.entries()) {
    if (typeof entry !== "string" || entry.trim().length === 0) {
      throw new WorkPackageValidationError(
        `${field}[${index}] must be a non-empty string.`,
      );
    }
  }
  return value as readonly string[];
}

export function assertOptionalStringArray(
  value: unknown,
  field: string,
): readonly string[] | undefined {
  if (value === undefined) return undefined;
  return assertStringArray(value, field);
}

export function assertNonNegativeFiniteNumber(
  value: unknown,
  field: string,
): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new WorkPackageValidationError(
      `${field} must be a non-negative finite number.`,
    );
  }
  return value;
}

export function assertBoundedInteger(
  value: unknown,
  min: number,
  max: number,
  field: string,
): number {
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < min ||
    value > max
  ) {
    throw new WorkPackageValidationError(
      `${field} must be an integer between ${min} and ${max}.`,
    );
  }
  return value;
}

export function assertOptionalRouteRef(value: unknown, field: string): void {
  if (value === undefined) return;
  if (!isPlainRecord(value)) {
    throw new WorkPackageValidationError(`${field} must be an object.`);
  }
  assertNonEmptyString(value["providerId"], `${field}.providerId`);
  assertNonEmptyString(value["modelId"], `${field}.modelId`);
  assertOptionalNonEmptyString(value["routeId"], `${field}.routeId`);
  assertOptionalNonEmptyString(value["label"], `${field}.label`);
}

export function assertVerificationCheck(value: unknown, field: string): void {
  if (!isPlainRecord(value)) {
    throw new WorkPackageValidationError(`${field} must be an object.`);
  }
  assertNonEmptyString(value["command"], `${field}.command`);
  if (typeof value["passed"] !== "boolean") {
    throw new WorkPackageValidationError(`${field}.passed must be a boolean.`);
  }
  if (
    value["exitCode"] !== undefined &&
    (typeof value["exitCode"] !== "number" ||
      !Number.isInteger(value["exitCode"]))
  ) {
    throw new WorkPackageValidationError(
      `${field}.exitCode must be an integer.`,
    );
  }
  if (value["durationMs"] !== undefined) {
    assertNonNegativeFiniteNumber(value["durationMs"], `${field}.durationMs`);
  }
  if (
    value["outputPreview"] !== undefined &&
    typeof value["outputPreview"] !== "string"
  ) {
    throw new WorkPackageValidationError(
      `${field}.outputPreview must be a string.`,
    );
  }
  if (
    value["errorMessage"] !== undefined &&
    typeof value["errorMessage"] !== "string"
  ) {
    throw new WorkPackageValidationError(
      `${field}.errorMessage must be a string.`,
    );
  }
}

export function assertAttemptRecord(value: unknown, field: string): void {
  if (!isPlainRecord(value)) {
    throw new WorkPackageValidationError(`${field} must be an object.`);
  }
  assertNonEmptyString(value["attemptId"], `${field}.attemptId`);
  if (
    typeof value["attemptNumber"] !== "number" ||
    !Number.isInteger(value["attemptNumber"]) ||
    value["attemptNumber"] < 1
  ) {
    throw new WorkPackageValidationError(
      `${field}.attemptNumber must be an integer >= 1.`,
    );
  }
  if (
    typeof value["stage"] !== "string" ||
    !VALID_ATTEMPT_STAGES.has(value["stage"])
  ) {
    throw new WorkPackageValidationError(
      `${field}.stage is not a valid orchestrator attempt stage.`,
    );
  }
  if (
    typeof value["status"] !== "string" ||
    !VALID_ATTEMPT_STATUSES.has(value["status"])
  ) {
    throw new WorkPackageValidationError(
      `${field}.status is not a valid orchestrator attempt status.`,
    );
  }
  assertIsoTimestamp(value["startedAt"], `${field}.startedAt`);
  assertIsoTimestamp(value["finishedAt"], `${field}.finishedAt`);
  assertNonNegativeFiniteNumber(value["latencyMs"], `${field}.latencyMs`);
  assertOptionalNonEmptyString(value["providerId"], `${field}.providerId`);
  assertOptionalNonEmptyString(value["modelId"], `${field}.modelId`);
  if (value["costUsd"] !== undefined) {
    assertNonNegativeFiniteNumber(value["costUsd"], `${field}.costUsd`);
  }
  if (value["changedFiles"] !== undefined) {
    assertStringArray(value["changedFiles"], `${field}.changedFiles`);
  }
  if (
    value["verifiedPassed"] !== undefined &&
    typeof value["verifiedPassed"] !== "boolean"
  ) {
    throw new WorkPackageValidationError(
      `${field}.verifiedPassed must be a boolean.`,
    );
  }
  if (value["summary"] !== undefined && typeof value["summary"] !== "string") {
    throw new WorkPackageValidationError(`${field}.summary must be a string.`);
  }
  if (
    value["failureDiagnostics"] !== undefined &&
    typeof value["failureDiagnostics"] !== "string"
  ) {
    throw new WorkPackageValidationError(
      `${field}.failureDiagnostics must be a string.`,
    );
  }
  assertOptionalNonEmptyString(value["intentId"], `${field}.intentId`);
}

export function mergeUniqueStrings(
  existing: readonly string[],
  additions: readonly string[] | undefined,
): readonly string[] {
  if (!additions || additions.length === 0) return existing;
  const result = [...existing];
  const seen = new Set(existing);
  for (const item of additions) {
    if (!seen.has(item)) {
      seen.add(item);
      result.push(item);
    }
  }
  return result;
}

export function formatErrorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

export function linkAbortSignal(
  source: AbortSignal | undefined,
  target: AbortController,
): () => void {
  if (!source) return () => {};
  if (source.aborted) {
    target.abort();
    return () => {};
  }
  const onAbort = () => target.abort();
  source.addEventListener("abort", onAbort, { once: true });
  return () => source.removeEventListener("abort", onAbort);
}

export function normalizeRequiredFilePath(rawPath: string): string | undefined {
  if (typeof rawPath !== "string") return undefined;
  const trimmed = rawPath.trim();
  if (trimmed.length === 0 || trimmed.includes("\0")) return undefined;
  const slashPath = trimmed.replaceAll("\\", "/");
  if (slashPath.startsWith("/") || /^[A-Za-z]:/u.test(slashPath)) {
    return undefined;
  }
  const collapsed = slashPath.replace(/\/{2,}/gu, "/");
  if (collapsed.split("/").some((segment) => segment === "..")) {
    return undefined;
  }
  const normalized = posix
    .normalize(collapsed)
    .replace(/^(?:\.\/)+/u, "")
    .replace(/\/+$/u, "");
  if (
    normalized.length === 0 ||
    normalized === "." ||
    normalized === ".." ||
    normalized.startsWith("../") ||
    normalized.startsWith("/")
  ) {
    return undefined;
  }
  return normalized;
}

export function validateRequiredFiles(
  rawFiles: readonly string[] | undefined,
  options: {
    readonly readOnly?: boolean;
    readonly workerWritablePaths?: readonly string[];
    readonly verifierProtectedPaths?: readonly string[];
    readonly label?: string;
  } = {},
): readonly string[] | undefined {
  if (rawFiles === undefined) return undefined;
  const label = options.label ?? "requiredFiles";
  if (!Array.isArray(rawFiles)) {
    throw new WorkPackageValidationError(`${label} must be an array of paths.`);
  }
  const normalized: string[] = [];
  const seen = new Set<string>();
  for (const raw of rawFiles) {
    const cleaned = normalizeRequiredFilePath(raw);
    if (!cleaned) {
      throw new WorkPackageValidationError(
        `${label} contains an invalid or unsafe path "${String(raw)}".`,
      );
    }
    if (!seen.has(cleaned)) {
      seen.add(cleaned);
      normalized.push(cleaned);
    }
  }
  if (normalized.length > 0 && options.readOnly === true) {
    throw new WorkPackageValidationError(
      `${label} cannot be non-empty on a read-only step.`,
    );
  }
  if (normalized.length > 0) {
    const boundary = checkWorkerBoundaryCompliance(normalized, {
      workerWritablePaths: options.workerWritablePaths ?? [],
      verifierProtectedPaths: options.verifierProtectedPaths ?? [],
    });
    if (!boundary.ok) {
      const detail = boundary.violations
        .map((item) =>
          item.matchedRule
            ? `${item.filePath} (${item.reason}: ${item.matchedRule})`
            : `${item.filePath} (${item.reason})`,
        )
        .join(", ");
      throw new WorkPackageValidationError(
        `${label} violates workspace path constraints: ${detail}`,
      );
    }
  }
  return normalized.length > 0 ? normalized : undefined;
}

export function mergeRequiredFiles(
  ...lists: ReadonlyArray<readonly string[] | undefined>
): readonly string[] | undefined {
  const merged: string[] = [];
  const seen = new Set<string>();
  for (const list of lists) {
    if (!list) continue;
    for (const raw of list) {
      const cleaned = normalizeRequiredFilePath(raw);
      if (!cleaned) {
        throw new WorkPackageValidationError(
          `requiredFiles contains an invalid or unsafe path "${String(raw)}".`,
        );
      }
      if (!seen.has(cleaned)) {
        seen.add(cleaned);
        merged.push(cleaned);
      }
    }
  }
  return merged.length > 0 ? merged : undefined;
}

export function findMissingRequiredFiles(
  requiredFiles: readonly string[],
  changedFiles: readonly string[],
): readonly string[] {
  if (requiredFiles.length === 0) return [];
  const touched = new Set<string>();
  for (const file of changedFiles) {
    const normalized = normalizeRequiredFilePath(file);
    if (normalized) touched.add(normalized);
  }
  const missing: string[] = [];
  const seenMissing = new Set<string>();
  for (const required of requiredFiles) {
    const normalized = normalizeRequiredFilePath(required);
    if (!normalized) {
      if (!seenMissing.has(required)) {
        seenMissing.add(required);
        missing.push(required);
      }
      continue;
    }
    if (!touched.has(normalized) && !seenMissing.has(normalized)) {
      seenMissing.add(normalized);
      missing.push(normalized);
    }
  }
  return missing;
}

function normalizeRelativeWorkspacePath(rawPath: string): {
  readonly normalized: string;
  readonly traversal: boolean;
} {
  const trimmed = rawPath.trim();
  const slashPath = trimmed.replaceAll("\\", "/");
  if (
    trimmed.length === 0 ||
    slashPath.startsWith("/") ||
    /^[A-Za-z]:/.test(slashPath)
  ) {
    return { normalized: slashPath, traversal: true };
  }
  const normalized = posix.normalize(slashPath).replace(/^(\.\/)+/, "");
  if (
    normalized === ".." ||
    normalized.startsWith("../") ||
    normalized.startsWith("/") ||
    normalized === "."
  ) {
    return { normalized, traversal: true };
  }
  return {
    normalized: normalized.replace(/\/+$/, ""),
    traversal: false,
  };
}

function globToRegExp(pattern: string): RegExp {
  const normalized = pattern
    .trim()
    .replaceAll("\\", "/")
    .replace(/^(\.\/)+/, "")
    .replace(/\/+$/, "");
  let regex = "^";
  for (let index = 0; index < normalized.length; index += 1) {
    const ch = normalized[index];
    if (ch === "*") {
      if (normalized[index + 1] === "*") {
        if (normalized[index + 2] === "/") {
          regex += "(?:.*/)?";
          index += 2;
        } else {
          regex += ".*";
          index += 1;
        }
      } else {
        regex += "[^/]*";
      }
    } else if (ch === "?") {
      regex += "[^/]";
    } else if ("\\^$.|+()[]{}".includes(ch ?? "")) {
      regex += `\\${ch}`;
    } else {
      regex += ch;
    }
  }
  regex += "$";
  return new RegExp(regex, "i");
}

function matchesWorkspaceRule(
  normalizedPath: string,
  rawRule: string,
): boolean {
  const rule = rawRule
    .trim()
    .replaceAll("\\", "/")
    .replace(/^(\.\/)+/, "")
    .replace(/\/+$/, "");
  if (!rule) return false;
  if (rule === "*" || rule === "**") return true;
  if (rule.includes("*") || rule.includes("?")) {
    return globToRegExp(rule).test(normalizedPath);
  }
  const lowerPath = normalizedPath.toLowerCase();
  const lowerRule = rule.toLowerCase();
  return lowerPath === lowerRule || lowerPath.startsWith(`${lowerRule}/`);
}

export function checkWorkerBoundaryCompliance(
  changedFiles: readonly string[],
  authority: Pick<
    WorkPackageAuthorityV1,
    "verifierProtectedPaths" | "workerWritablePaths"
  >,
): WorkerBoundaryCheckResultV1 {
  const violations: WorkerBoundaryViolationV1[] = [];
  for (const rawFile of changedFiles) {
    const { normalized, traversal } = normalizeRelativeWorkspacePath(rawFile);
    if (traversal) {
      violations.push({
        filePath: rawFile,
        reason: "path_traversal",
      });
      continue;
    }

    // Deny always wins: check verifier-protected paths BEFORE writable paths.
    const matchedProtected = authority.verifierProtectedPaths.find((rule) =>
      matchesWorkspaceRule(normalized, rule),
    );
    if (matchedProtected !== undefined) {
      violations.push({
        filePath: rawFile,
        reason: "verifier_protected",
        matchedRule: matchedProtected,
      });
      continue;
    }

    if (authority.workerWritablePaths.length > 0) {
      const allowed = authority.workerWritablePaths.some((rule) =>
        matchesWorkspaceRule(normalized, rule),
      );
      if (!allowed) {
        violations.push({
          filePath: rawFile,
          reason: "outside_writable_scope",
        });
      }
    }
  }
  return {
    ok: violations.length === 0,
    violations,
  };
}

export function assertWorkerBoundaryCompliance(
  changedFiles: readonly string[],
  authority: Pick<
    WorkPackageAuthorityV1,
    "verifierProtectedPaths" | "workerWritablePaths"
  >,
): void {
  const result = checkWorkerBoundaryCompliance(changedFiles, authority);
  if (!result.ok) {
    throw new WorkerBoundaryViolationError(result.violations);
  }
}
