/*
 * Opt-in local diagnostic bundle builder.
 *
 * Strictly zero network telemetry and zero chat/file body collection.
 * Recursively scrubs credentials, bearer tokens, private keys, local home
 * directory usernames, and email addresses before returning JSON-safe output.
 */

export const DIAGNOSTIC_BUNDLE_SCHEMA_VERSION_V1 = 1 as const;

export interface DiagnosticProviderSummaryV1 {
  readonly id: string;
  readonly kind: "api" | "local" | "subscription";
  readonly status: string;
  readonly modelCount: number;
}

export interface DiagnosticRuntimeMetricsV1 {
  readonly electronLaunchMs?: number;
  readonly domContentLoadedMs?: number;
  readonly preloadBridgeReadyMs?: number;
  readonly firstIpcMs?: number;
  readonly mainHeapUsedMb?: number;
  readonly mainRssMb?: number;
  readonly rendererHeapMb?: number | null;
}

export interface DiagnosticBundleInputV1 {
  readonly appVersion: string;
  readonly platform: NodeJS.Platform;
  readonly arch: string;
  readonly electronVersion?: string;
  readonly nodeVersion: string;
  readonly generatedAt?: string;
  readonly workspaceCount: number;
  readonly providersSummary: readonly DiagnosticProviderSummaryV1[];
  readonly recentErrors?: readonly string[];
  readonly runtimeMetrics?: DiagnosticRuntimeMetricsV1;
  readonly featureFlags?: Readonly<Record<string, boolean>>;
}

export interface DiagnosticBundleV1 {
  readonly schemaVersion: typeof DIAGNOSTIC_BUNDLE_SCHEMA_VERSION_V1;
  readonly generatedAt: string;
  readonly optInLocalOnly: true;
  readonly telemetrySent: false;
  readonly includesChatOrFileBodies: false;
  readonly appVersion: string;
  readonly platform: NodeJS.Platform;
  readonly arch: string;
  readonly electronVersion: string | null;
  readonly nodeVersion: string;
  readonly workspaceCount: number;
  readonly providersSummary: readonly DiagnosticProviderSummaryV1[];
  readonly recentErrors: readonly string[];
  readonly runtimeMetrics: DiagnosticRuntimeMetricsV1 | null;
  readonly featureFlags: Readonly<Record<string, boolean>>;
}

const PEM_BLOCK_PATTERN =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;
const AUTH_HEADER_PATTERN = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi;
const API_KEY_PATTERN =
  /\b(?:sk-(?:ant-|or-|proj-|live-|test-)?[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}|tyc_[A-Za-z0-9_-]{12,}|AIza[0-9A-Za-z_-]{16,}|xox[baprs]-[A-Za-z0-9-]{10,})\b/g;
const UNIX_HOME_PATTERN = /\/(Users|home)\/[^/\s"'<>:]+/g;
const WIN_HOME_PATTERN = /[A-Za-z]:\\Users\\[^\\\s"'<>:]+/g;
const EMAIL_PATTERN = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;

export function scrubDiagnosticTextV1(input: string): string {
  return input
    .replace(PEM_BLOCK_PATTERN, "<redacted-private-key>")
    .replace(AUTH_HEADER_PATTERN, "$1 <redacted-token>")
    .replace(API_KEY_PATTERN, "<redacted-key>")
    .replace(UNIX_HOME_PATTERN, "/$1/<redacted>")
    .replace(WIN_HOME_PATTERN, "C:\\Users\\<redacted>")
    .replace(EMAIL_PATTERN, "<redacted-email>");
}

const FORBIDDEN_TOP_LEVEL_KEYS = new Set([
  "messages",
  "chatHistory",
  "chatBodies",
  "fileContents",
  "files",
  "apiKey",
  "apiKeys",
  "secrets",
  "tokens",
  "oauthTokens",
  "authorization",
]);

function scrubUnknown(value: unknown): unknown {
  if (typeof value === "string") return scrubDiagnosticTextV1(value);
  if (Array.isArray(value)) return value.map((item) => scrubUnknown(item));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      if (FORBIDDEN_TOP_LEVEL_KEYS.has(key)) continue;
      out[key] = scrubUnknown(entry);
    }
    return out;
  }
  return value;
}

export function buildScrubbedDiagnosticBundleV1(
  input: DiagnosticBundleInputV1,
): DiagnosticBundleV1 {
  const safeErrors = (input.recentErrors ?? [])
    .slice(-50)
    .map((entry) => scrubDiagnosticTextV1(String(entry)).slice(0, 500));

  const safeProviders: DiagnosticProviderSummaryV1[] =
    input.providersSummary.map((provider) => ({
      id: scrubDiagnosticTextV1(provider.id),
      kind: provider.kind,
      modelCount: Math.max(0, Math.floor(provider.modelCount)),
      status: scrubDiagnosticTextV1(provider.status),
    }));

  const safeFlags: Record<string, boolean> = {};
  if (input.featureFlags) {
    for (const [key, flag] of Object.entries(input.featureFlags)) {
      if (typeof flag === "boolean") {
        safeFlags[scrubDiagnosticTextV1(key)] = flag;
      }
    }
  }

  const metrics = input.runtimeMetrics
    ? (scrubUnknown(input.runtimeMetrics) as DiagnosticRuntimeMetricsV1)
    : null;

  return {
    appVersion: scrubDiagnosticTextV1(input.appVersion),
    arch: scrubDiagnosticTextV1(input.arch),
    electronVersion: input.electronVersion
      ? scrubDiagnosticTextV1(input.electronVersion)
      : null,
    featureFlags: safeFlags,
    generatedAt: input.generatedAt ?? new Date().toISOString(),
    includesChatOrFileBodies: false,
    nodeVersion: scrubDiagnosticTextV1(input.nodeVersion),
    optInLocalOnly: true,
    platform: input.platform,
    providersSummary: safeProviders,
    recentErrors: safeErrors,
    runtimeMetrics: metrics,
    schemaVersion: DIAGNOSTIC_BUNDLE_SCHEMA_VERSION_V1,
    telemetrySent: false,
    workspaceCount: Math.max(0, Math.floor(input.workspaceCount)),
  };
}
