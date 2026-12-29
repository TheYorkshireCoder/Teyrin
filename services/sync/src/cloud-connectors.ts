/**
 * Phase S2.5 / Phase B — Opt-In Cloud Connectors & Single-Authority Cloud Token Vault.
 *
 * Security invariants (AGENTS.md Rules 1–3 & SUBSCRIBER_CLOUD_MULTI_PC_PLAN.md §5.1):
 * 1. Explicit per-connector opt-in only. Desktop-only local OAuth tokens are
 *    NEVER silently uploaded to the cloud.
 * 2. Stored credentials (static tokens or OAuth credential bundles) are
 *    envelope-encrypted with AES-256-GCM using a per-connector key derived via
 *    HKDF-SHA256 from `CLOUD_CONNECTOR_MASTER_KEY` with AAD bound to
 *    `(subscriptionId, connectorId)`. Secrets and refresh tokens are never
 *    returned to clients, models, tool results, or logs.
 * 3. Every remote endpoint URL and OAuth token endpoint must be public HTTPS
 *    on port 443 with strict SSRF protection, and ALL 3xx redirects are refused
 *    so credentials are never forwarded across hosts.
 * 4. Rule 2: Every tool result is returned explicitly tagged `untrustedData: true`
 *    and badged `executionBadge: "Via Teyrin Cloud"`.
 * 5. Rule 3: Only explicitly read-only tools execute directly. Any write, send,
 *    post, delete, purchase/payment, camelCase mutating verb, OR unannotated
 *    remote MCP tool returns a full, digest-pinned approval request (HTTP 202)
 *    bound to `(connectorId, providerKind, endpointUrl, connectorRevision,
 *    conversationId, toolName, args)`. Pending approval payloads are encrypted
 *    at rest under `CLOUD_CONNECTOR_MASTER_KEY` bound to `(subscriptionId,
 *    approvalId)` and wiped immediately upon resolution or expiry.
 * 6. Google Workspace cloud connectors are fail-closed until server config
 *    `googleCloudConnectorsEnabled === true` (CASA Tier 2 covering sync.teyrin.app)
 *    and ALWAYS carry `zdrRequired: true`.
 */

import {
  createCipheriv,
  createDecipheriv,
  createHash,
  hkdfSync,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from "node:crypto";

export function defaultSingleSeatOwnerId(subscriptionId: string): string {
  return `sub:${subscriptionId}`;
}

function effectiveOwnerAadSegment(
  subscriptionId: string,
  ownerId?: string,
): string {
  const clean = ownerId?.trim() ?? "";
  if (!clean || clean === defaultSingleSeatOwnerId(subscriptionId)) {
    return "";
  }
  return `|${clean}`;
}

export type CloudConnectorProviderKindV1 =
  | "github"
  | "google_workspace"
  | "linear"
  | "microsoft_365"
  | "notion"
  | "remote_mcp"
  | "stripe";

export interface CloudConnectorToolDescriptorV1 {
  readonly description: string;
  readonly name: string;
  readonly readOnly: boolean;
}

export interface CloudConnectorOAuthBundleV1 {
  readonly accessToken: string;
  readonly clientId?: string;
  readonly clientSecret?: string;
  readonly expiresAt?: string;
  readonly kind: "oauth_bundle";
  readonly refreshToken?: string;
  readonly schemaVersion: 1;
  readonly scope?: string;
  readonly tokenEndpoint?: string;
}

export type CloudConnectorSecretPayloadV1 =
  | CloudConnectorOAuthBundleV1
  | {
      readonly accessToken: string;
      readonly kind: "static_token";
    };

export interface StoredConnectorDemoteTokenV1 {
  readonly connectorId: string;
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly ownerId: string;
  readonly secretRevision: number;
  readonly subscriptionId: string;
  readonly tokenHash: string;
}

export interface StoredCloudConnectorV1 {
  readonly cachedTools: readonly CloudConnectorToolDescriptorV1[];
  readonly connectorId: string;
  readonly displayName: string;
  readonly enabled: boolean;
  readonly endpointUrl?: string;
  readonly encryptedSecretJson?: string;
  readonly lastTestedAt?: string;
  readonly ownerId: string;
  readonly providerKind: CloudConnectorProviderKindV1;
  readonly revision: number;
  readonly secretRevision: number;
  readonly subscriptionId: string;
  readonly updatedAt: string;
  readonly zdrRequired: boolean;
}

export interface PublicCloudConnectorViewV1 {
  readonly connectorId: string;
  readonly displayName: string;
  readonly enabled: boolean;
  readonly endpointUrl?: string;
  readonly executionBadge: "Via Teyrin Cloud";
  readonly hasRefreshToken: boolean;
  readonly hasSecret: boolean;
  readonly lastTestedAt?: string;
  readonly providerKind: CloudConnectorProviderKindV1;
  readonly revision: number;
  readonly tools: readonly CloudConnectorToolDescriptorV1[];
  readonly updatedAt: string;
  readonly zdrRequired: boolean;
}

export type CloudConnectorApprovalStatusV1 =
  | "denied"
  | "executed"
  | "failed"
  | "in_progress"
  | "pending"
  | "unknown_outcome";

export interface CloudConnectorApprovalDisplayFieldV1 {
  readonly label: string;
  readonly value: string;
}

export interface StoredCloudConnectorApprovalV1 {
  readonly approvalId: string;
  readonly argsDigest: string;
  /** AES-256-GCM encrypted payload JSON while pending/in_progress; wiped to '{}' once resolved or expired. */
  readonly argsJson: string;
  readonly connectorId: string;
  readonly connectorName: string;
  readonly connectorRevision: number;
  readonly conversationId?: string;
  readonly createdAt: string;
  readonly endpointUrl?: string;
  readonly expiresAt: string;
  readonly ownerId: string;
  readonly providerKind: CloudConnectorProviderKindV1;
  readonly resolvedAt?: string;
  /** Always undefined/NULL once resolved or expired; if transiently stored, encrypted at rest. */
  readonly resultJson?: string;
  readonly status: CloudConnectorApprovalStatusV1;
  readonly subscriptionId: string;
  /** Non-sensitive metadata label stored in DB (never stores plaintext argument values). */
  readonly summary: string;
  readonly toolName: string;
  readonly zdrRequired: boolean;
}

export interface PublicCloudConnectorApprovalViewV1 {
  readonly approvalId: string;
  readonly args: Record<string, unknown>;
  readonly argsDigest: string;
  readonly connectorId: string;
  readonly connectorName: string;
  readonly connectorRevision: number;
  readonly conversationId?: string;
  readonly createdAt: string;
  readonly displayFields: readonly CloudConnectorApprovalDisplayFieldV1[];
  readonly endpointUrl?: string;
  readonly executionBadge: "Via Teyrin Cloud";
  readonly expiresAt: string;
  readonly providerKind: CloudConnectorProviderKindV1;
  readonly summary: string;
  readonly toolName: string;
  readonly zdrRequired: boolean;
}

export interface CloudConnectorExecutionResultV1 {
  readonly content: string;
  readonly executionBadge: "Via Teyrin Cloud";
  readonly executionLocation: "cloud";
  readonly toolName: string;
  readonly untrustedData: true;
  readonly zdrRequired: boolean;
}

export type CloudConnectorArgsValidationResultV1 =
  | { readonly ok: true }
  | {
      readonly error: "invalid_arguments" | "missing_arguments";
      readonly invalidFields?: readonly string[];
      readonly message: string;
      readonly missingFields?: readonly string[];
      readonly ok: false;
    };

export class CloudConnectorExecutionError extends Error {
  public readonly httpStatus?: number;
  public readonly outcome: "failed" | "unknown_outcome";
  public readonly validationError: boolean;

  public constructor(
    message: string,
    outcome: "failed" | "unknown_outcome",
    options?: {
      readonly httpStatus?: number;
      readonly validationError?: boolean;
    },
  ) {
    super(message);
    this.name = "CloudConnectorExecutionError";
    this.outcome = outcome;
    this.validationError = options?.validationError === true;
    if (options?.httpStatus !== undefined) {
      this.httpStatus = options.httpStatus;
    }
  }
}

export interface CloudConnectorTokenStorageV1 {
  compareAndSwapCloudConnectorSecret?(input: {
    readonly connectorId: string;
    readonly encryptedSecretJson: string;
    readonly expectedSecretRevision: number;
    readonly ownerId?: string;
    readonly subscriptionId: string;
    readonly updatedAt: string;
  }): Promise<boolean>;
  getCloudConnector?(
    subscriptionId: string,
    connectorId: string,
    ownerId?: string,
  ): Promise<StoredCloudConnectorV1 | undefined>;
  releaseConnectorRefreshLock?(input: {
    readonly connectorId: string;
    readonly lockOwner: string;
    readonly ownerId?: string;
    readonly subscriptionId: string;
  }): Promise<void>;
  tryAcquireConnectorRefreshLock?(input: {
    readonly connectorId: string;
    readonly leaseUntilMs: number;
    readonly lockOwner: string;
    readonly nowMs: number;
    readonly ownerId?: string;
    readonly subscriptionId: string;
  }): Promise<boolean>;
  upsertCloudConnector?(record: StoredCloudConnectorV1): Promise<void>;
}

const VALID_PROVIDER_KINDS = new Set<string>([
  "github",
  "google_workspace",
  "linear",
  "microsoft_365",
  "notion",
  "remote_mcp",
  "stripe",
]);

const MUTATING_TOOL_VERBS = [
  "create",
  "update",
  "edit",
  "delete",
  "remove",
  "destroy",
  "send",
  "post",
  "reply",
  "comment",
  "merge",
  "push",
  "publish",
  "archive",
  "pay",
  "charge",
  "refund",
  "transfer",
  "purchase",
  "buy",
  "invite",
  "revoke",
  "grant",
  "write",
  "append",
  "modify",
  "close",
  "reopen",
  "set",
  "unset",
  "cancel",
  "void",
  "disable",
  "enable",
  "deactivate",
  "activate",
  "reset",
  "execute",
  "exec",
  "run",
  "trigger",
  "submit",
  "approve",
  "reject",
  "deny",
  "drop",
  "truncate",
  "purge",
  "wipe",
  "clear",
  "flush",
  "erase",
  "shred",
  "book",
  "place",
  "checkout",
  "payout",
  "withdraw",
  "deposit",
  "deploy",
  "rollback",
  "restart",
  "stop",
  "kill",
  "terminate",
  "suspend",
  "ban",
  "rotate",
  "mint",
  "add",
  "insert",
  "upsert",
  "patch",
  "put",
  "replace",
  "rename",
  "move",
  "upload",
  "import",
  "share",
  "unshare",
  "assign",
  "unassign",
  "subscribe",
  "unsubscribe",
  "schedule",
  "reschedule",
  "dispatch",
  "notify",
  "escalate",
  "resolve",
  "acknowledge",
  "toggle",
  "configure",
  "install",
  "uninstall",
  "upgrade",
  "downgrade",
  "migrate",
  "apply",
  "commit",
  "revert",
  "rebase",
  "fork",
  "mutate",
  "invoke",
  "bill",
  "capture",
  "settle",
  "debit",
  "credit",
  "dispute",
  "lock",
  "unlock",
] as const;

const MUTATING_VERB_PATTERN = MUTATING_TOOL_VERBS.flatMap((verb) => [
  verb,
  `${verb.charAt(0).toUpperCase()}${verb.slice(1)}`,
  verb.toUpperCase(),
]).join("|");

/**
 * Hardened mutating-verb detector with camelCase, PascalCase, acronym, and
 * digit word-boundary splitting so names such as `cancelSubscription`,
 * `refundPayment`, `voidInvoice`, `disableUser`, `resetPassword`,
 * `executeQuery`, `triggerBuild`, `submitOrder`, and `approveRequest` ALWAYS
 * require approval even if a remote MCP marks `readOnlyHint: true`.
 */
export const MUTATING_TOOL_NAME_RE = new RegExp(
  `(?:^|[^a-zA-Z0-9]|(?<=[a-z0-9])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z]))(?:${MUTATING_VERB_PATTERN})(?:$|[^a-zA-Z0-9]|(?=[A-Z][a-z])|(?<=[a-z])(?=[A-Z0-9])|(?<=[A-Z])(?=[0-9]))`,
  "u",
);

const REQUEST_TIMEOUT_MS = 10_000;
export const MAX_CONNECTOR_RESPONSE_BYTES = 512 * 1024;
const MAX_RESPONSE_BYTES = MAX_CONNECTOR_RESPONSE_BYTES;
const CALENDAR_DEFAULT_WINDOW_MS = 30 * 24 * 60 * 60 * 1_000;
const DEFAULT_TOKEN_REFRESH_SKEW_MS = 120_000;
const DEFAULT_REFRESH_LOCK_LEASE_MS = 15_000;
const DEFAULT_REFRESH_LOCK_MAX_WAIT_MS = 4_000;
export const CLOUD_APPROVAL_TTL_MS = 15 * 60_000;
export const CONNECTOR_DEMOTE_TOKEN_TTL_MS = 5 * 60_000;
export const MAX_CLOUD_CONNECTORS_PER_SUBSCRIPTION = 25;
export const MAX_PENDING_APPROVALS_PER_SUBSCRIPTION = 25;

export const CANONICAL_PROVIDER_ENDPOINTS: Readonly<
  Record<Exclude<CloudConnectorProviderKindV1, "remote_mcp">, string>
> = {
  github: "https://api.github.com",
  google_workspace: "https://www.googleapis.com",
  linear: "https://api.linear.app",
  microsoft_365: "https://graph.microsoft.com",
  notion: "https://api.notion.com",
  stripe: "https://api.stripe.com",
};

export const DEFAULT_PROVIDER_TOKEN_ENDPOINTS: Readonly<
  Record<Exclude<CloudConnectorProviderKindV1, "remote_mcp">, string>
> = {
  github: "https://github.com/login/oauth/access_token",
  google_workspace: "https://oauth2.googleapis.com/token",
  linear: "https://api.linear.app/oauth/token",
  microsoft_365: "https://login.microsoftonline.com/common/oauth2/v2.0/token",
  notion: "https://api.notion.com/v1/oauth/token",
  stripe: "https://connect.stripe.com/oauth/token",
};

export const CURATED_CLOUD_CONNECTOR_TOOLS: Readonly<
  Record<
    Exclude<CloudConnectorProviderKindV1, "remote_mcp">,
    readonly CloudConnectorToolDescriptorV1[]
  >
> = {
  github: [
    {
      description:
        "List or search GitHub repositories, issues, and pull requests.",
      name: "list_issues",
      readOnly: true,
    },
    {
      description: "Get details of a specific GitHub issue or pull request.",
      name: "get_issue",
      readOnly: true,
    },
    {
      description:
        "Create a new GitHub issue or post a comment (requires approval).",
      name: "create_issue",
      readOnly: false,
    },
  ],
  google_workspace: [
    {
      description: "Search recent Gmail messages (ZDR-locked).",
      name: "search_gmail",
      readOnly: true,
    },
    {
      description: "List upcoming Google Calendar events (ZDR-locked).",
      name: "list_calendar_events",
      readOnly: true,
    },
    {
      description: "Send an email via Gmail (requires approval; ZDR-locked).",
      name: "send_gmail",
      readOnly: false,
    },
  ],
  linear: [
    {
      description: "List or search Linear issues.",
      name: "list_issues",
      readOnly: true,
    },
    {
      description:
        "List Linear teams (ID, key, and name) for filtering or creating issues.",
      name: "list_teams",
      readOnly: true,
    },
    {
      description:
        "Create a new Linear issue using teamId, teamName, or teamKey (requires approval).",
      name: "create_issue",
      readOnly: false,
    },
  ],
  microsoft_365: [
    {
      description: "Search recent Outlook emails.",
      name: "search_mail",
      readOnly: true,
    },
    {
      description: "List upcoming Microsoft 365 calendar events.",
      name: "list_calendar_events",
      readOnly: true,
    },
    {
      description: "Send an Outlook email (requires approval).",
      name: "send_mail",
      readOnly: false,
    },
  ],
  notion: [
    {
      description: "Search Notion pages and databases.",
      name: "search_pages",
      readOnly: true,
    },
    {
      description: "Create or append to a Notion page (requires approval).",
      name: "create_page",
      readOnly: false,
    },
  ],
  stripe: [
    {
      description: "List recent Stripe charges or customers (read-only).",
      name: "list_charges",
      readOnly: true,
    },
    {
      description:
        "Create a Stripe refund or invoice (always requires approval).",
      name: "create_refund",
      readOnly: false,
    },
  ],
};

const DISPLAY_FIELD_PRIORITY: readonly (readonly [string, string])[] = [
  ["to", "To"],
  ["recipient", "Recipient"],
  ["recipients", "Recipients"],
  ["cc", "CC"],
  ["bcc", "BCC"],
  ["amount", "Amount"],
  ["currency", "Currency"],
  ["charge", "Charge"],
  ["payment_intent", "Payment Intent"],
  ["paymentintent", "Payment Intent"],
  ["reason", "Reason"],
  ["account", "Account"],
  ["repo", "Repository"],
  ["repository", "Repository"],
  ["parentpageid", "Parent Page"],
  ["parent_page_id", "Parent Page"],
  ["teamid", "Team"],
  ["team_id", "Team"],
  ["teamname", "Team Name"],
  ["team_name", "Team Name"],
  ["teamkey", "Team Key"],
  ["team_key", "Team Key"],
  ["issuenumber", "Issue Number"],
  ["issue_number", "Issue Number"],
  ["subject", "Subject"],
  ["title", "Title"],
  ["body", "Body"],
  ["description", "Description"],
  ["content", "Content"],
  ["message", "Message"],
  ["text", "Text"],
];

const DEFAULT_REFRESH_LOCKS = new Map<string, Promise<void>>();

export function isValidProviderKind(
  value: unknown,
): value is CloudConnectorProviderKindV1 {
  return typeof value === "string" && VALID_PROVIDER_KINDS.has(value);
}

export function isValidConnectorId(value: string): boolean {
  return /^[a-z0-9][a-z0-9_-]{1,47}$/u.test(value);
}

export function resolveConnectorEndpointUrl(
  connector: Pick<StoredCloudConnectorV1, "endpointUrl" | "providerKind">,
): string | undefined {
  if (connector.providerKind === "remote_mcp") {
    return connector.endpointUrl;
  }
  return CANONICAL_PROVIDER_ENDPOINTS[connector.providerKind];
}

export function encryptedSecretHasRefreshToken(
  encryptedSecretJson?: string,
): boolean {
  if (!encryptedSecretJson) return false;
  try {
    const parsed = JSON.parse(encryptedSecretJson) as {
      readonly hasRefreshToken?: unknown;
    };
    return parsed.hasRefreshToken === true;
  } catch {
    return false;
  }
}

export function toPublicCloudConnectorView(
  row: StoredCloudConnectorV1,
): PublicCloudConnectorViewV1 {
  const defaultTools =
    row.providerKind === "remote_mcp"
      ? row.cachedTools
      : CURATED_CLOUD_CONNECTOR_TOOLS[row.providerKind];
  return {
    connectorId: row.connectorId,
    displayName: row.displayName,
    enabled: row.enabled,
    ...(row.endpointUrl ? { endpointUrl: row.endpointUrl } : {}),
    executionBadge: "Via Teyrin Cloud",
    hasRefreshToken: encryptedSecretHasRefreshToken(row.encryptedSecretJson),
    hasSecret: Boolean(row.encryptedSecretJson),
    ...(row.lastTestedAt ? { lastTestedAt: row.lastTestedAt } : {}),
    providerKind: row.providerKind,
    revision: row.revision,
    tools: row.cachedTools.length > 0 ? row.cachedTools : defaultTools,
    updatedAt: row.updatedAt,
    zdrRequired: row.zdrRequired || row.providerKind === "google_workspace",
  };
}

function normalizeToolNameForVerbScan(toolName: string): string {
  return toolName
    .replace(/([a-z])([A-Z])/gu, "$1_$2")
    .replace(/([A-Z]+)([A-Z][a-z])/gu, "$1_$2")
    .replace(/([a-zA-Z])([0-9])/gu, "$1_$2")
    .replace(/([0-9])([a-zA-Z])/gu, "$1_$2");
}

export function isMutatingToolName(toolName: string): boolean {
  const trimmed = toolName.trim();
  if (!trimmed) return true;
  if (MUTATING_TOOL_NAME_RE.test(trimmed)) return true;
  return MUTATING_TOOL_NAME_RE.test(
    normalizeToolNameForVerbScan(trimmed).toLowerCase(),
  );
}

function isPrivateIpv4(ip: string): boolean {
  const parts = ip.split(".").map((p) => Number.parseInt(p, 10));
  if (
    parts.length !== 4 ||
    parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)
  ) {
    return true;
  }
  const [a = 0, b = 0] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a >= 224) return true;
  return false;
}

export function validateCloudConnectorEndpointUrl(
  raw: unknown,
):
  | { readonly ok: true; readonly url: string }
  | { readonly error: string; readonly ok: false } {
  if (typeof raw !== "string") {
    return { error: "Provide a valid public HTTPS endpoint URL.", ok: false };
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 1_024) {
    return { error: "Provide a valid public HTTPS endpoint URL.", ok: false };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { error: "Provide a valid public HTTPS endpoint URL.", ok: false };
  }
  if (parsed.protocol !== "https:") {
    return { error: "Cloud connector endpoints must use HTTPS.", ok: false };
  }
  if (parsed.username || parsed.password) {
    return {
      error: "Endpoint URLs must not contain embedded credentials.",
      ok: false,
    };
  }
  if (parsed.port && parsed.port !== "443") {
    return {
      error: "Only standard HTTPS port 443 is allowed for cloud connectors.",
      ok: false,
    };
  }
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/gu, "");
  if (
    !host ||
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.endsWith(".home.arpa") ||
    (!host.includes(".") && !host.includes(":")) ||
    /^(?:0x[0-9a-f]+|\d+)$/iu.test(host)
  ) {
    return {
      error:
        "Local, private, or internal endpoints cannot be used as cloud connectors.",
      ok: false,
    };
  }
  if (/^\d+\.\d+\.\d+\.\d+$/u.test(host) && isPrivateIpv4(host)) {
    return {
      error:
        "Private or reserved IP addresses cannot be used as cloud connectors.",
      ok: false,
    };
  }
  if (host.includes(":")) {
    if (
      host === "::" ||
      host === "::1" ||
      host.startsWith("fc") ||
      host.startsWith("fd") ||
      host.startsWith("fe8") ||
      host.startsWith("fe9") ||
      host.startsWith("fea") ||
      host.startsWith("feb") ||
      host.startsWith("ff") ||
      host.startsWith("::ffff:")
    ) {
      return {
        error: "Private IPv6 addresses cannot be used as cloud connectors.",
        ok: false,
      };
    }
  }
  return { ok: true, url: parsed.href };
}

export function containsHeaderBreak(value: string): boolean {
  return /[\r\n\0]/u.test(value);
}

export function isValidSingleEmailAddress(value: unknown): value is string {
  if (typeof value !== "string") return false;
  if (containsHeaderBreak(value)) return false;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 254) return false;
  return /^[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)+$/u.test(
    trimmed,
  );
}

export function encodeRfc2047HeaderValue(value: string): string {
  if (containsHeaderBreak(value)) {
    throw new CloudConnectorExecutionError(
      "Email headers must not contain carriage return or newline characters.",
      "failed",
      { httpStatus: 400, validationError: true },
    );
  }
  if (/^[\x20-\x7e]*$/u.test(value) && !value.includes("=?")) {
    return value;
  }
  const words: string[] = [];
  let current = "";
  let currentBytes = 0;
  for (const ch of value) {
    const chBytes = Buffer.byteLength(ch, "utf8");
    if (currentBytes > 0 && currentBytes + chBytes > 45) {
      words.push(
        `=?UTF-8?B?${Buffer.from(current, "utf8").toString("base64")}?=`,
      );
      current = ch;
      currentBytes = chBytes;
    } else {
      current += ch;
      currentBytes += chBytes;
    }
  }
  if (current.length > 0) {
    words.push(
      `=?UTF-8?B?${Buffer.from(current, "utf8").toString("base64")}?=`,
    );
  }
  return words.join("\r\n ");
}

export function isValidGitHubRepo(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  if (!/^[a-zA-Z0-9._-]{1,100}\/[a-zA-Z0-9._-]{1,100}$/u.test(trimmed)) {
    return false;
  }
  const [owner, name] = trimmed.split("/");
  if (
    !owner ||
    !name ||
    owner === "." ||
    owner === ".." ||
    name === "." ||
    name === ".."
  ) {
    return false;
  }
  return true;
}

export function parsePositiveInteger(value: unknown): number | undefined {
  if (typeof value === "number") {
    return Number.isSafeInteger(value) && value > 0 ? value : undefined;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!/^[1-9]\d{0,14}$/u.test(trimmed)) return undefined;
    const parsed = Number.parseInt(trimmed, 10);
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
  }
  return undefined;
}

function parseOptionalIsoTimestamp(value: unknown): string | undefined {
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value <= 0) return undefined;
    const iso = new Date(value).toISOString();
    return iso;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return undefined;
    const ms = Date.parse(trimmed);
    if (!Number.isFinite(ms)) return undefined;
    return new Date(ms).toISOString();
  }
  return undefined;
}

export function parseOAuthBundleInput(
  raw: unknown,
):
  | { readonly bundle: CloudConnectorOAuthBundleV1; readonly ok: true }
  | { readonly error: string; readonly ok: false } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { error: "Provide a valid OAuth credential bundle.", ok: false };
  }
  const obj = raw as Record<string, unknown>;
  const accessToken =
    typeof obj["accessToken"] === "string" ? obj["accessToken"].trim() : "";
  if (
    !accessToken ||
    accessToken.length > 8_192 ||
    containsHeaderBreak(accessToken)
  ) {
    return {
      error: "OAuth bundle requires a valid non-empty accessToken.",
      ok: false,
    };
  }
  let refreshToken: string | undefined;
  if (obj["refreshToken"] !== undefined && obj["refreshToken"] !== null) {
    if (typeof obj["refreshToken"] !== "string") {
      return { error: "Invalid refreshToken in OAuth bundle.", ok: false };
    }
    const trimmed = obj["refreshToken"].trim();
    if (trimmed) {
      if (trimmed.length > 8_192 || containsHeaderBreak(trimmed)) {
        return { error: "Invalid refreshToken in OAuth bundle.", ok: false };
      }
      refreshToken = trimmed;
    }
  }
  let tokenEndpoint: string | undefined;
  if (
    obj["tokenEndpoint"] !== undefined &&
    obj["tokenEndpoint"] !== null &&
    obj["tokenEndpoint"] !== ""
  ) {
    const checked = validateCloudConnectorEndpointUrl(obj["tokenEndpoint"]);
    if (!checked.ok) {
      return { error: `Invalid tokenEndpoint: ${checked.error}`, ok: false };
    }
    tokenEndpoint = checked.url;
  }
  let clientId: string | undefined;
  if (obj["clientId"] !== undefined && obj["clientId"] !== null) {
    if (typeof obj["clientId"] !== "string") {
      return { error: "Invalid clientId in OAuth bundle.", ok: false };
    }
    const trimmed = obj["clientId"].trim();
    if (trimmed) {
      if (trimmed.length > 512 || containsHeaderBreak(trimmed)) {
        return { error: "Invalid clientId in OAuth bundle.", ok: false };
      }
      clientId = trimmed;
    }
  }
  let clientSecret: string | undefined;
  if (obj["clientSecret"] !== undefined && obj["clientSecret"] !== null) {
    if (typeof obj["clientSecret"] !== "string") {
      return { error: "Invalid clientSecret in OAuth bundle.", ok: false };
    }
    const trimmed = obj["clientSecret"].trim();
    if (trimmed) {
      if (trimmed.length > 2_048 || containsHeaderBreak(trimmed)) {
        return { error: "Invalid clientSecret in OAuth bundle.", ok: false };
      }
      clientSecret = trimmed;
    }
  }
  let expiresAt: string | undefined;
  if (
    obj["expiresAt"] !== undefined &&
    obj["expiresAt"] !== null &&
    obj["expiresAt"] !== ""
  ) {
    const parsedIso = parseOptionalIsoTimestamp(obj["expiresAt"]);
    if (!parsedIso) {
      return {
        error:
          "Invalid expiresAt timestamp in OAuth bundle (expected ISO-8601 or epoch ms).",
        ok: false,
      };
    }
    expiresAt = parsedIso;
  }
  let scope: string | undefined;
  if (obj["scope"] !== undefined && obj["scope"] !== null) {
    if (typeof obj["scope"] !== "string") {
      return { error: "Invalid scope in OAuth bundle.", ok: false };
    }
    const trimmed = obj["scope"].trim();
    if (trimmed) {
      if (trimmed.length > 1_024 || containsHeaderBreak(trimmed)) {
        return { error: "Invalid scope in OAuth bundle.", ok: false };
      }
      scope = trimmed;
    }
  }
  return {
    bundle: {
      accessToken,
      ...(clientId ? { clientId } : {}),
      ...(clientSecret ? { clientSecret } : {}),
      ...(expiresAt ? { expiresAt } : {}),
      kind: "oauth_bundle",
      ...(refreshToken ? { refreshToken } : {}),
      schemaVersion: 1,
      ...(scope ? { scope } : {}),
      ...(tokenEndpoint ? { tokenEndpoint } : {}),
    },
    ok: true,
  };
}

function getNonEmptyStringArg(
  args: Record<string, unknown>,
  key: string,
): string | undefined {
  const val = args[key];
  if (typeof val !== "string") return undefined;
  return val.trim() ? val : undefined;
}

/**
 * Validates structured arguments BEFORE creating an approval card or dispatching
 * a curated connector tool so broken requests return HTTP 400 immediately.
 */
export function validateCloudConnectorToolArgs(
  providerKind: CloudConnectorProviderKindV1,
  toolName: string,
  args: Record<string, unknown>,
): CloudConnectorArgsValidationResultV1 {
  const missingFields: string[] = [];
  const invalidFields: string[] = [];
  const reasons: string[] = [];

  switch (providerKind) {
    case "github": {
      if (toolName === "create_issue") {
        const repo = args["repo"];
        if (typeof repo !== "string" || !repo.trim()) {
          missingFields.push("repo");
        } else if (!isValidGitHubRepo(repo)) {
          invalidFields.push("repo");
          reasons.push("Provide repo as owner/name.");
        }
        const title = getNonEmptyStringArg(args, "title");
        if (!title) {
          missingFields.push("title");
        }
      } else if (toolName === "get_issue") {
        const repo = args["repo"];
        if (typeof repo !== "string" || !repo.trim()) {
          missingFields.push("repo");
        } else if (!isValidGitHubRepo(repo)) {
          invalidFields.push("repo");
          reasons.push("Provide repo as owner/name.");
        }
        const rawIssueNumber =
          args["issueNumber"] ?? args["issue_number"] ?? args["number"];
        if (
          rawIssueNumber === undefined ||
          rawIssueNumber === null ||
          rawIssueNumber === ""
        ) {
          missingFields.push("issueNumber");
        } else if (parsePositiveInteger(rawIssueNumber) === undefined) {
          invalidFields.push("issueNumber");
          reasons.push("Provide issueNumber as a positive integer.");
        }
      }
      break;
    }
    case "stripe": {
      if (toolName === "create_refund") {
        const paymentIntent =
          typeof args["payment_intent"] === "string"
            ? args["payment_intent"].trim()
            : typeof args["paymentIntent"] === "string"
              ? args["paymentIntent"].trim()
              : "";
        const charge =
          typeof args["charge"] === "string" ? args["charge"].trim() : "";
        const id = typeof args["id"] === "string" ? args["id"].trim() : "";
        const targetId = paymentIntent || charge || id;
        if (!targetId) {
          missingFields.push("charge");
        } else if (/\s/u.test(targetId) || containsHeaderBreak(targetId)) {
          invalidFields.push(paymentIntent ? "payment_intent" : "charge");
          reasons.push(
            "Provide a valid Stripe charge or payment_intent identifier.",
          );
        }
        const rawAmount = args["amount"];
        if (rawAmount !== undefined && rawAmount !== null && rawAmount !== "") {
          if (parsePositiveInteger(rawAmount) === undefined) {
            invalidFields.push("amount");
            reasons.push(
              "Stripe refund amount must be a positive integer in minor units.",
            );
          }
        }
        const rawReason = args["reason"];
        if (rawReason !== undefined && rawReason !== null && rawReason !== "") {
          if (
            typeof rawReason !== "string" ||
            containsHeaderBreak(rawReason) ||
            rawReason.trim().length > 100
          ) {
            invalidFields.push("reason");
            reasons.push("Provide a valid Stripe refund reason.");
          }
        }
      }
      break;
    }
    case "google_workspace":
    case "microsoft_365": {
      if (toolName === "send_gmail" || toolName === "send_mail") {
        const rawTo = args["to"];
        if (typeof rawTo !== "string" || !rawTo.trim()) {
          missingFields.push("to");
        } else if (containsHeaderBreak(rawTo)) {
          invalidFields.push("to");
          reasons.push(
            "Email recipient must not contain line breaks or control characters.",
          );
        } else if (!isValidSingleEmailAddress(rawTo)) {
          invalidFields.push("to");
          reasons.push("Provide a valid single email address in 'to'.");
        }
        const rawSubject = args["subject"];
        if (typeof rawSubject !== "string" || !rawSubject.trim()) {
          missingFields.push("subject");
        } else if (containsHeaderBreak(rawSubject)) {
          invalidFields.push("subject");
          reasons.push(
            "Email subject must not contain line breaks or control characters.",
          );
        }
        const rawBody = args["body"];
        if (typeof rawBody !== "string" || !rawBody.trim()) {
          missingFields.push("body");
        }
      }
      break;
    }
    case "notion": {
      if (toolName === "create_page") {
        const parentPageId = getNonEmptyStringArg(args, "parentPageId");
        if (!parentPageId) {
          missingFields.push("parentPageId");
        }
        const title = getNonEmptyStringArg(args, "title");
        if (!title) {
          missingFields.push("title");
        }
      }
      break;
    }
    case "linear": {
      if (toolName === "create_issue") {
        const teamId =
          getNonEmptyStringArg(args, "teamId") ??
          getNonEmptyStringArg(args, "team_id");
        const teamLookup =
          getNonEmptyStringArg(args, "teamName") ??
          getNonEmptyStringArg(args, "team_name") ??
          getNonEmptyStringArg(args, "teamKey") ??
          getNonEmptyStringArg(args, "team_key") ??
          getNonEmptyStringArg(args, "team");
        if (!teamId && !teamLookup) {
          missingFields.push("teamId");
        }
        const title = getNonEmptyStringArg(args, "title");
        if (!title) {
          missingFields.push("title");
        }
      }
      break;
    }
    case "remote_mcp":
      break;
  }

  if (missingFields.length > 0) {
    return {
      error: "missing_arguments",
      ...(invalidFields.length > 0 ? { invalidFields } : {}),
      message:
        reasons.length > 0
          ? `Missing required arguments: ${missingFields.join(", ")}. ${reasons.join(" ")}`
          : `Missing required arguments: ${missingFields.join(", ")}.`,
      missingFields,
      ok: false,
    };
  }
  if (invalidFields.length > 0) {
    return {
      error: "invalid_arguments",
      invalidFields,
      message:
        reasons.join(" ") || `Invalid arguments: ${invalidFields.join(", ")}.`,
      ok: false,
    };
  }
  return { ok: true };
}

function buildConnectorAad(
  subscriptionId: string,
  connectorId: string,
  ownerId?: string,
): Buffer {
  return Buffer.from(
    `v1|${subscriptionId}${effectiveOwnerAadSegment(subscriptionId, ownerId)}|${connectorId}`,
    "utf8",
  );
}

function buildApprovalAad(
  subscriptionId: string,
  approvalId: string,
  ownerId?: string,
): Buffer {
  return Buffer.from(
    `v1|approval|${subscriptionId}${effectiveOwnerAadSegment(subscriptionId, ownerId)}|${approvalId}`,
    "utf8",
  );
}

function deriveConnectorKey(
  masterKey: string,
  subscriptionId: string,
  connectorId: string,
  ownerId?: string,
): Buffer {
  return Buffer.from(
    hkdfSync(
      "sha256",
      Buffer.from(masterKey, "utf8"),
      Buffer.from("teyrin-cloud-connectors-v1-salt", "utf8"),
      buildConnectorAad(subscriptionId, connectorId, ownerId),
      32,
    ),
  );
}

function deriveApprovalKey(
  masterKey: string,
  subscriptionId: string,
  approvalId: string,
  ownerId?: string,
): Buffer {
  return Buffer.from(
    hkdfSync(
      "sha256",
      Buffer.from(masterKey, "utf8"),
      Buffer.from("teyrin-cloud-connector-approvals-v1-salt", "utf8"),
      buildApprovalAad(subscriptionId, approvalId, ownerId),
      32,
    ),
  );
}

export function encryptCloudConnectorSecret(input: {
  readonly connectorId: string;
  readonly hasRefreshToken?: boolean;
  readonly masterKey: string;
  readonly ownerId?: string;
  readonly secret: string;
  readonly subscriptionId: string;
}): string {
  const key = deriveConnectorKey(
    input.masterKey,
    input.subscriptionId,
    input.connectorId,
    input.ownerId,
  );
  const iv = randomBytes(12);
  const aad = buildConnectorAad(
    input.subscriptionId,
    input.connectorId,
    input.ownerId,
  );
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(aad);
  const ciphertext = Buffer.concat([
    cipher.update(input.secret, "utf8"),
    cipher.final(),
  ]);
  const tag = cipher.getAuthTag();
  return JSON.stringify({
    ciphertextBase64: ciphertext.toString("base64"),
    ...(input.hasRefreshToken ? { hasRefreshToken: true } : {}),
    ivBase64: iv.toString("base64"),
    schemaVersion: 1,
    tagBase64: tag.toString("base64"),
  });
}

export function encryptCloudConnectorOAuthBundle(input: {
  readonly bundle: CloudConnectorOAuthBundleV1;
  readonly connectorId: string;
  readonly masterKey: string;
  readonly ownerId?: string;
  readonly subscriptionId: string;
}): string {
  return encryptCloudConnectorSecret({
    connectorId: input.connectorId,
    hasRefreshToken: Boolean(input.bundle.refreshToken),
    masterKey: input.masterKey,
    ...(input.ownerId !== undefined ? { ownerId: input.ownerId } : {}),
    secret: JSON.stringify(input.bundle),
    subscriptionId: input.subscriptionId,
  });
}

export function decryptCloudConnectorSecret(input: {
  readonly connectorId: string;
  readonly encryptedSecretJson: string;
  readonly masterKey: string;
  readonly ownerId?: string;
  readonly subscriptionId: string;
}): string {
  const parsed = JSON.parse(input.encryptedSecretJson) as {
    readonly ciphertextBase64: string;
    readonly ivBase64: string;
    readonly schemaVersion: number;
    readonly tagBase64: string;
  };
  if (parsed.schemaVersion !== 1) {
    throw new Error("Unsupported encrypted connector secret schema.");
  }
  const key = deriveConnectorKey(
    input.masterKey,
    input.subscriptionId,
    input.connectorId,
    input.ownerId,
  );
  const iv = Buffer.from(parsed.ivBase64, "base64");
  const tag = Buffer.from(parsed.tagBase64, "base64");
  const ciphertext = Buffer.from(parsed.ciphertextBase64, "base64");
  const aad = buildConnectorAad(
    input.subscriptionId,
    input.connectorId,
    input.ownerId,
  );
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAAD(aad);
  decipher.setAuthTag(tag);
  return Buffer.concat([
    decipher.update(ciphertext),
    decipher.final(),
  ]).toString("utf8");
}

export function isExportableOAuthSecret(
  connector: Pick<StoredCloudConnectorV1, "providerKind">,
  payload: CloudConnectorSecretPayloadV1,
): payload is CloudConnectorOAuthBundleV1 {
  if (payload.kind !== "oauth_bundle") return false;
  const hasTokenEndpoint = Boolean(
    payload.tokenEndpoint || connector.providerKind !== "remote_mcp",
  );
  const hasRefreshableOAuth = Boolean(payload.refreshToken && hasTokenEndpoint);
  const hasShortLivedExpiry = Boolean(payload.expiresAt);
  return hasRefreshableOAuth || hasShortLivedExpiry;
}

export function parseDecryptedConnectorSecret(
  plaintext: string,
): CloudConnectorSecretPayloadV1 {
  try {
    const parsed = JSON.parse(plaintext) as Record<string, unknown>;
    if (
      parsed &&
      typeof parsed === "object" &&
      !Array.isArray(parsed) &&
      parsed["kind"] === "oauth_bundle" &&
      typeof parsed["accessToken"] === "string"
    ) {
      return {
        accessToken: parsed["accessToken"],
        ...(typeof parsed["clientId"] === "string"
          ? { clientId: parsed["clientId"] }
          : {}),
        ...(typeof parsed["clientSecret"] === "string"
          ? { clientSecret: parsed["clientSecret"] }
          : {}),
        ...(typeof parsed["expiresAt"] === "string"
          ? { expiresAt: parsed["expiresAt"] }
          : {}),
        kind: "oauth_bundle",
        ...(typeof parsed["refreshToken"] === "string"
          ? { refreshToken: parsed["refreshToken"] }
          : {}),
        schemaVersion: 1,
        ...(typeof parsed["scope"] === "string"
          ? { scope: parsed["scope"] }
          : {}),
        ...(typeof parsed["tokenEndpoint"] === "string"
          ? { tokenEndpoint: parsed["tokenEndpoint"] }
          : {}),
      };
    }
  } catch {
    // Plain static token string
  }
  return { accessToken: plaintext, kind: "static_token" };
}

export function decryptCloudConnectorSecretPayload(input: {
  readonly connectorId: string;
  readonly encryptedSecretJson: string;
  readonly masterKey: string;
  readonly ownerId?: string;
  readonly subscriptionId: string;
}): CloudConnectorSecretPayloadV1 {
  return parseDecryptedConnectorSecret(decryptCloudConnectorSecret(input));
}

export function encryptCloudApprovalPayload(input: {
  readonly approvalId: string;
  readonly masterKey: string;
  readonly ownerId?: string;
  readonly payload: unknown;
  readonly subscriptionId: string;
}): string {
  const key = deriveApprovalKey(
    input.masterKey,
    input.subscriptionId,
    input.approvalId,
    input.ownerId,
  );
  const iv = randomBytes(12);
  const aad = buildApprovalAad(
    input.subscriptionId,
    input.approvalId,
    input.ownerId,
  );
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(aad);
  const ciphertext = Buffer.concat([
    cipher.update(JSON.stringify(input.payload), "utf8"),
    cipher.final(),
  ]);
  const tag = cipher.getAuthTag();
  return JSON.stringify({
    ciphertextBase64: ciphertext.toString("base64"),
    ivBase64: iv.toString("base64"),
    schemaVersion: 1,
    tagBase64: tag.toString("base64"),
  });
}

export function decryptCloudApprovalPayload<
  T = Record<string, unknown>,
>(input: {
  readonly approvalId: string;
  readonly encryptedPayloadJson: string;
  readonly masterKey: string;
  readonly ownerId?: string;
  readonly subscriptionId: string;
}): T {
  const parsed = JSON.parse(input.encryptedPayloadJson) as {
    readonly ciphertextBase64: string;
    readonly ivBase64: string;
    readonly schemaVersion: number;
    readonly tagBase64: string;
  };
  if (parsed.schemaVersion !== 1) {
    throw new Error("Unsupported encrypted approval payload schema.");
  }
  const key = deriveApprovalKey(
    input.masterKey,
    input.subscriptionId,
    input.approvalId,
    input.ownerId,
  );
  const iv = Buffer.from(parsed.ivBase64, "base64");
  const tag = Buffer.from(parsed.tagBase64, "base64");
  const ciphertext = Buffer.from(parsed.ciphertextBase64, "base64");
  const aad = buildApprovalAad(
    input.subscriptionId,
    input.approvalId,
    input.ownerId,
  );
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAAD(aad);
  decipher.setAuthTag(tag);
  const plaintext = Buffer.concat([
    decipher.update(ciphertext),
    decipher.final(),
  ]).toString("utf8");
  return JSON.parse(plaintext) as T;
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(",")}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(",")}}`;
}

export function computeApprovalArgsDigest(input: {
  readonly args: Record<string, unknown>;
  readonly connectorId: string;
  readonly connectorRevision: number;
  readonly conversationId?: string;
  readonly endpointUrl?: string;
  readonly providerKind: CloudConnectorProviderKindV1;
  readonly toolName: string;
}): string {
  return createHash("sha256")
    .update(
      canonicalJson({
        args: input.args,
        connectorId: input.connectorId,
        connectorRevision: input.connectorRevision,
        conversationId: input.conversationId ?? null,
        endpointUrl: input.endpointUrl ?? null,
        providerKind: input.providerKind,
        toolName: input.toolName,
      }),
      "utf8",
    )
    .digest("hex");
}

export function hashDemoteCommitToken(token: string): string {
  return createHash("sha256").update(token.trim(), "utf8").digest("hex");
}

export function digestsEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a.trim().toLowerCase(), "utf8");
  const bb = Buffer.from(b.trim().toLowerCase(), "utf8");
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}

/**
 * Rule 3 safety floor: a tool is allowed to execute without explicit owner
 * approval ONLY if it is explicitly marked read-only AND its name carries no
 * mutating/write/send/delete/payment verbs (including camelCase boundaries).
 * Unannotated remote MCP tools ALWAYS require approval.
 */
export function isCloudConnectorToolReadOnly(
  connector: StoredCloudConnectorV1,
  toolName: string,
): boolean {
  const cleanName = toolName.trim();
  if (!cleanName || isMutatingToolName(cleanName)) {
    return false;
  }
  const tools =
    connector.providerKind === "remote_mcp"
      ? connector.cachedTools
      : CURATED_CLOUD_CONNECTOR_TOOLS[connector.providerKind];
  const matched = tools.find((t) => t.name === cleanName);
  return matched?.readOnly === true;
}

function formatFallbackFieldLabel(key: string): string {
  const spaced = key
    .replace(/([a-z0-9])([A-Z])/gu, "$1 $2")
    .replace(/[_-]+/gu, " ")
    .trim();
  if (!spaced) return key;
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

function formatFieldValue(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  if (value === null) return "null";
  return JSON.stringify(value);
}

/**
 * Builds complete, untruncated, ordered display fields for mobile approval cards,
 * putting recipient/to, amount, account/repo, subject, and body FIRST and NEVER
 * hiding values past 80 characters or dropping fields beyond 4.
 */
export function buildApprovalDisplayFields(
  args: Record<string, unknown>,
): readonly CloudConnectorApprovalDisplayFieldV1[] {
  const entries = Object.entries(args).filter(([, v]) => v !== undefined);
  const priorityMap = new Map<
    string,
    { readonly index: number; readonly label: string }
  >();
  DISPLAY_FIELD_PRIORITY.forEach(([key, label], index) => {
    priorityMap.set(key, { index, label });
  });

  const prioritized: {
    readonly index: number;
    readonly label: string;
    readonly value: string;
  }[] = [];
  const rest: {
    readonly key: string;
    readonly label: string;
    readonly value: string;
  }[] = [];

  for (const [key, val] of entries) {
    const match = priorityMap.get(key.toLowerCase());
    const formatted = formatFieldValue(val);
    if (match) {
      prioritized.push({
        index: match.index,
        label: match.label,
        value: formatted,
      });
    } else {
      rest.push({
        key,
        label: formatFallbackFieldLabel(key),
        value: formatted,
      });
    }
  }

  prioritized.sort((a, b) => a.index - b.index);
  rest.sort((a, b) => a.key.localeCompare(b.key));

  return [
    ...prioritized.map(({ label, value }) => ({ label, value })),
    ...rest.map(({ label, value }) => ({ label, value })),
  ];
}

export function formatApprovalStorageSummary(
  connectorName: string,
  toolName: string,
): string {
  return `Run ${toolName} on ${connectorName} via Teyrin Cloud`;
}

export function summarizeConnectorAction(
  connectorName: string,
  toolName: string,
  args: Record<string, unknown>,
): string {
  const fields = buildApprovalDisplayFields(args);
  const detail =
    fields.length > 0
      ? ` (${fields.map((f) => `${f.label}: ${f.value}`).join(", ")})`
      : "";
  return `Run ${toolName} on ${connectorName} via Teyrin Cloud${detail}`;
}

export function toPublicCloudConnectorApprovalView(input: {
  readonly approval: StoredCloudConnectorApprovalV1;
  readonly args: Record<string, unknown>;
}): PublicCloudConnectorApprovalViewV1 {
  const { approval, args } = input;
  const displayFields = buildApprovalDisplayFields(args);
  return {
    approvalId: approval.approvalId,
    args,
    argsDigest: approval.argsDigest,
    connectorId: approval.connectorId,
    connectorName: approval.connectorName,
    connectorRevision: approval.connectorRevision,
    ...(approval.conversationId
      ? { conversationId: approval.conversationId }
      : {}),
    createdAt: approval.createdAt,
    displayFields,
    ...(approval.endpointUrl ? { endpointUrl: approval.endpointUrl } : {}),
    executionBadge: "Via Teyrin Cloud",
    expiresAt: approval.expiresAt,
    providerKind: approval.providerKind,
    summary: summarizeConnectorAction(
      approval.connectorName,
      approval.toolName,
      args,
    ),
    toolName: approval.toolName,
    zdrRequired: approval.zdrRequired,
  };
}

/**
 * Performs a public HTTPS fetch with strict SSRF checks and refuses ALL 3xx
 * redirects so connector tokens and OAuth refresh tokens can NEVER be forwarded
 * to another host.
 */
export async function safeHttpsFetch(
  targetUrl: string,
  init: RequestInit,
  fetcher: typeof fetch,
): Promise<Response> {
  const check = validateCloudConnectorEndpointUrl(targetUrl);
  if (!check.ok) {
    throw new CloudConnectorExecutionError(check.error, "failed", {
      httpStatus: 400,
      validationError: true,
    });
  }
  let res: Response;
  try {
    res = await fetcher(check.url, {
      ...init,
      redirect: "manual",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    const isTimeout =
      error instanceof Error &&
      (error.name === "TimeoutError" || error.name === "AbortError");
    throw new CloudConnectorExecutionError(
      isTimeout
        ? "Cloud connector request timed out; outcome cannot be confirmed."
        : "Network error reaching cloud connector endpoint; outcome cannot be confirmed.",
      "unknown_outcome",
      { httpStatus: isTimeout ? 504 : 502 },
    );
  }
  if (res.status >= 300 && res.status < 400) {
    throw new CloudConnectorExecutionError(
      `Cloud connector endpoint returned HTTP ${res.status} redirect, which is blocked to protect credentials.`,
      "failed",
      { httpStatus: 502 },
    );
  }
  return res;
}

async function readBoundedResponseText(res: Response): Promise<string> {
  try {
    const text = await res.text();
    return text.slice(0, MAX_RESPONSE_BYTES);
  } catch {
    throw new CloudConnectorExecutionError(
      "Connection interrupted while reading cloud connector response; outcome cannot be confirmed.",
      "unknown_outcome",
      { httpStatus: 502 },
    );
  }
}

async function withConnectorRefreshLock<T>(
  locks: Map<string, Promise<void>>,
  lockKey: string,
  work: () => Promise<T>,
): Promise<T> {
  const previous = locks.get(lockKey) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.then(() => gate);
  locks.set(lockKey, tail);
  await previous;
  try {
    return await work();
  } finally {
    release();
    if (locks.get(lockKey) === tail) {
      locks.delete(lockKey);
    }
  }
}

function isTokenFresh(
  expiresAt: string | undefined,
  nowMs: number,
  skewMs: number,
): boolean {
  if (!expiresAt) return true;
  const expMs = Date.parse(expiresAt);
  if (!Number.isFinite(expMs)) return false;
  return expMs > nowMs + skewMs;
}

function delayMs(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/**
 * Acquires BOTH an in-process promise queue lock AND (when storage supports it)
 * a database-backed distributed lease lock on `(subscriptionId, ownerId,
 * connectorId)` so concurrent Cloudflare Worker isolates never race on OAuth
 * Refresh Token Rotation or `/demote` handback.
 */
export async function withDistributedConnectorRefreshLock<T>(input: {
  readonly connectorId: string;
  readonly leaseMs?: number;
  readonly maxWaitMs?: number;
  readonly now: () => number;
  readonly onWaitPoll?: () => Promise<
    { readonly done: true; readonly value: T } | { readonly done: false }
  >;
  readonly ownerId: string;
  readonly refreshLocks: Map<string, Promise<void>>;
  readonly storage: CloudConnectorTokenStorageV1;
  readonly subscriptionId: string;
  readonly work: () => Promise<T>;
}): Promise<T> {
  const lockKey = `${input.subscriptionId}\0${input.ownerId}\0${input.connectorId}`;
  return withConnectorRefreshLock(input.refreshLocks, lockKey, async () => {
    if (!input.storage.tryAcquireConnectorRefreshLock) {
      return input.work();
    }
    const lockOwner = `rlock_${randomUUID()}`;
    const leaseMs = input.leaseMs ?? DEFAULT_REFRESH_LOCK_LEASE_MS;
    const maxWaitMs = input.maxWaitMs ?? DEFAULT_REFRESH_LOCK_MAX_WAIT_MS;
    const waitStartedRealMs = Date.now();
    let backoffMs = 40;

    for (;;) {
      const nowMs = input.now();
      const acquired = await input.storage.tryAcquireConnectorRefreshLock({
        connectorId: input.connectorId,
        leaseUntilMs: nowMs + leaseMs,
        lockOwner,
        nowMs,
        ownerId: input.ownerId,
        subscriptionId: input.subscriptionId,
      });
      if (acquired) break;

      if (input.onWaitPoll) {
        const check = await input.onWaitPoll();
        if (check.done) return check.value;
      }

      if (Date.now() - waitStartedRealMs >= maxWaitMs) {
        throw new CloudConnectorExecutionError(
          "Another token refresh is already in progress for this connector. Please retry shortly.",
          "failed",
          { httpStatus: 503 },
        );
      }
      await delayMs(backoffMs);
      backoffMs = Math.min(120, backoffMs + 20);
    }

    try {
      return await input.work();
    } finally {
      await input.storage
        .releaseConnectorRefreshLock?.({
          connectorId: input.connectorId,
          lockOwner,
          ownerId: input.ownerId,
          subscriptionId: input.subscriptionId,
        })
        .catch(() => undefined);
    }
  });
}

/**
 * Phase B Single-Authority Cloud Token Vault:
 * Serializes OAuth refresh per `(subscriptionId, ownerId, connectorId)` using
 * a database-backed distributed lease lock + in-memory queue AND optimistic
 * `secretRevision` CAS writes so concurrent Desktop, Mobile & multi-isolate
 * requests NEVER race on Refresh Token Rotation (Entra ID, Notion, GitHub,
 * MCP OAuth 2.1).
 */
export interface EnsureFreshConnectorAccessTokenResultV1 {
  readonly accessToken: string;
  readonly connector: StoredCloudConnectorV1;
  readonly expiresAt?: string;
  readonly refreshed: boolean;
  readonly scope?: string;
  readonly secretKind: "oauth_bundle" | "static_token";
}

export async function ensureFreshConnectorAccessToken(input: {
  readonly connectorId: string;
  readonly fetcher: typeof fetch;
  readonly forceRefresh?: boolean;
  readonly lockLeaseMs?: number;
  readonly masterKey: string;
  readonly maxLockWaitMs?: number;
  readonly now?: () => number;
  readonly ownerId?: string;
  readonly refreshLocks?: Map<string, Promise<void>>;
  readonly refreshSkewMs?: number;
  readonly storage: CloudConnectorTokenStorageV1;
  readonly subscriptionId: string;
}): Promise<EnsureFreshConnectorAccessTokenResultV1> {
  const now = input.now ?? Date.now;
  const skewMs = input.refreshSkewMs ?? DEFAULT_TOKEN_REFRESH_SKEW_MS;
  const locks = input.refreshLocks ?? DEFAULT_REFRESH_LOCKS;
  const ownerId =
    input.ownerId?.trim() || defaultSingleSeatOwnerId(input.subscriptionId);

  if (!input.storage.getCloudConnector) {
    throw new CloudConnectorExecutionError(
      "Cloud connector storage is unavailable.",
      "failed",
      { httpStatus: 501 },
    );
  }

  // Snapshot connector & secretRevision before entering the lock so two
  // concurrent `forceRefresh: true` callers or two Worker isolates never
  // double-rotate the same single-use refresh token.
  const preLockConnector = await input.storage.getCloudConnector(
    input.subscriptionId,
    input.connectorId,
    ownerId,
  );
  if (!preLockConnector) {
    throw new CloudConnectorExecutionError(
      "Cloud connector was not found.",
      "failed",
      { httpStatus: 404 },
    );
  }
  if (!preLockConnector.encryptedSecretJson) {
    throw new CloudConnectorExecutionError(
      `${preLockConnector.displayName} has no cloud token configured.`,
      "failed",
      { httpStatus: 404, validationError: true },
    );
  }

  // Fast path: static tokens and already-fresh OAuth tokens (without
  // forceRefresh) do not need a DB lock write!
  if (input.forceRefresh !== true) {
    const prePayload = decryptCloudConnectorSecretPayload({
      connectorId: preLockConnector.connectorId,
      encryptedSecretJson: preLockConnector.encryptedSecretJson,
      masterKey: input.masterKey,
      ownerId,
      subscriptionId: input.subscriptionId,
    });
    if (prePayload.kind === "static_token") {
      return {
        accessToken: prePayload.accessToken,
        connector: preLockConnector,
        refreshed: false,
        secretKind: "static_token",
      };
    }
    const nowMsFast = now();
    if (isTokenFresh(prePayload.expiresAt, nowMsFast, skewMs)) {
      return {
        accessToken: prePayload.accessToken,
        connector: preLockConnector,
        ...(prePayload.expiresAt ? { expiresAt: prePayload.expiresAt } : {}),
        refreshed: false,
        ...(prePayload.scope ? { scope: prePayload.scope } : {}),
        secretKind: "oauth_bundle",
      };
    }
    if (!prePayload.refreshToken) {
      if (
        prePayload.expiresAt &&
        Date.parse(prePayload.expiresAt) <= nowMsFast
      ) {
        throw new CloudConnectorExecutionError(
          `${preLockConnector.displayName} access token has expired and has no refresh token.`,
          "failed",
          { httpStatus: 401 },
        );
      }
      return {
        accessToken: prePayload.accessToken,
        connector: preLockConnector,
        ...(prePayload.expiresAt ? { expiresAt: prePayload.expiresAt } : {}),
        refreshed: false,
        ...(prePayload.scope ? { scope: prePayload.scope } : {}),
        secretKind: "oauth_bundle",
      };
    }
  }

  const observedSecretRevision = preLockConnector.secretRevision;

  return withDistributedConnectorRefreshLock<EnsureFreshConnectorAccessTokenResultV1>(
    {
      connectorId: input.connectorId,
      ...(input.lockLeaseMs !== undefined
        ? { leaseMs: input.lockLeaseMs }
        : {}),
      ...(input.maxLockWaitMs !== undefined
        ? { maxWaitMs: input.maxLockWaitMs }
        : {}),
      now,
      onWaitPoll: async () => {
        // While waiting for another Worker isolate holding the DB lock, check if
        // it already rotated and persisted a fresh token!
        const latest = await input.storage.getCloudConnector!(
          input.subscriptionId,
          input.connectorId,
          ownerId,
        );
        if (!latest?.encryptedSecretJson) {
          return { done: false };
        }
        if (latest.secretRevision !== observedSecretRevision) {
          const latestPayload = decryptCloudConnectorSecretPayload({
            connectorId: latest.connectorId,
            encryptedSecretJson: latest.encryptedSecretJson,
            masterKey: input.masterKey,
            ownerId,
            subscriptionId: input.subscriptionId,
          });
          if (
            latestPayload.kind === "oauth_bundle" &&
            isTokenFresh(latestPayload.expiresAt, now(), skewMs)
          ) {
            return {
              done: true,
              value: {
                accessToken: latestPayload.accessToken,
                connector: latest,
                ...(latestPayload.expiresAt
                  ? { expiresAt: latestPayload.expiresAt }
                  : {}),
                refreshed: false,
                ...(latestPayload.scope ? { scope: latestPayload.scope } : {}),
                secretKind: "oauth_bundle",
              },
            };
          }
        }
        return { done: false };
      },
      ownerId,
      refreshLocks: locks,
      storage: input.storage,
      subscriptionId: input.subscriptionId,
      work: async () => {
        const connector = await input.storage.getCloudConnector!(
          input.subscriptionId,
          input.connectorId,
          ownerId,
        );
        if (!connector) {
          throw new CloudConnectorExecutionError(
            "Cloud connector was not found.",
            "failed",
            { httpStatus: 404 },
          );
        }
        if (!connector.encryptedSecretJson) {
          throw new CloudConnectorExecutionError(
            `${connector.displayName} has no cloud token configured.`,
            "failed",
            { httpStatus: 404, validationError: true },
          );
        }

        const payload = decryptCloudConnectorSecretPayload({
          connectorId: connector.connectorId,
          encryptedSecretJson: connector.encryptedSecretJson,
          masterKey: input.masterKey,
          ownerId,
          subscriptionId: input.subscriptionId,
        });

        if (payload.kind === "static_token") {
          return {
            accessToken: payload.accessToken,
            connector,
            refreshed: false,
            secretKind: "static_token",
          };
        }

        const nowMs = now();
        const freshNow = isTokenFresh(payload.expiresAt, nowMs, skewMs);
        const alreadyRotatedWhileWaiting =
          connector.secretRevision !== observedSecretRevision && freshNow;

        if (!payload.refreshToken) {
          if (payload.expiresAt && Date.parse(payload.expiresAt) <= nowMs) {
            throw new CloudConnectorExecutionError(
              `${connector.displayName} access token has expired and has no refresh token.`,
              "failed",
              { httpStatus: 401 },
            );
          }
          return {
            accessToken: payload.accessToken,
            connector,
            ...(payload.expiresAt ? { expiresAt: payload.expiresAt } : {}),
            refreshed: false,
            ...(payload.scope ? { scope: payload.scope } : {}),
            secretKind: "oauth_bundle",
          };
        }

        const needsRefresh =
          (input.forceRefresh === true && !alreadyRotatedWhileWaiting) ||
          !freshNow;

        if (!needsRefresh) {
          return {
            accessToken: payload.accessToken,
            connector,
            ...(payload.expiresAt ? { expiresAt: payload.expiresAt } : {}),
            refreshed: false,
            ...(payload.scope ? { scope: payload.scope } : {}),
            secretKind: "oauth_bundle",
          };
        }

        const tokenEndpoint =
          payload.tokenEndpoint ??
          (connector.providerKind !== "remote_mcp"
            ? DEFAULT_PROVIDER_TOKEN_ENDPOINTS[connector.providerKind]
            : undefined);
        if (!tokenEndpoint) {
          throw new CloudConnectorExecutionError(
            `No OAuth tokenEndpoint is configured to refresh ${connector.displayName}.`,
            "failed",
            { httpStatus: 400, validationError: true },
          );
        }

        const form = new URLSearchParams();
        form.set("grant_type", "refresh_token");
        form.set("refresh_token", payload.refreshToken);
        if (payload.clientId) form.set("client_id", payload.clientId);
        if (payload.clientSecret)
          form.set("client_secret", payload.clientSecret);
        if (payload.scope) form.set("scope", payload.scope);

        const res = await safeHttpsFetch(
          tokenEndpoint,
          {
            body: form.toString(),
            headers: {
              Accept: "application/json",
              "Content-Type": "application/x-www-form-urlencoded",
              "User-Agent": "TeyrinCloudConnector/1.0",
            },
            method: "POST",
          },
          input.fetcher,
        );
        const rawText = await readBoundedResponseText(res);
        if (!res.ok) {
          throw new CloudConnectorExecutionError(
            `OAuth token refresh for ${connector.displayName} failed (HTTP ${res.status}).`,
            "failed",
            { httpStatus: 502 },
          );
        }

        let tokenJson: Record<string, unknown>;
        try {
          const parsed = JSON.parse(rawText) as unknown;
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
            throw new Error("Non-object OAuth token response.");
          }
          tokenJson = parsed as Record<string, unknown>;
        } catch {
          throw new CloudConnectorExecutionError(
            `OAuth token endpoint for ${connector.displayName} returned malformed JSON.`,
            "failed",
            { httpStatus: 502 },
          );
        }

        if (
          typeof tokenJson["error"] === "string" &&
          tokenJson["error"].trim()
        ) {
          throw new CloudConnectorExecutionError(
            `OAuth token refresh for ${connector.displayName} was rejected (${tokenJson["error"].trim().slice(0, 60)}).`,
            "failed",
            { httpStatus: 502 },
          );
        }

        const newAccessToken =
          typeof tokenJson["access_token"] === "string"
            ? tokenJson["access_token"].trim()
            : "";
        if (!newAccessToken || containsHeaderBreak(newAccessToken)) {
          throw new CloudConnectorExecutionError(
            `OAuth token endpoint for ${connector.displayName} did not return a valid access_token.`,
            "failed",
            { httpStatus: 502 },
          );
        }

        const rotatedRefreshToken =
          typeof tokenJson["refresh_token"] === "string" &&
          tokenJson["refresh_token"].trim() &&
          !containsHeaderBreak(tokenJson["refresh_token"].trim())
            ? tokenJson["refresh_token"].trim()
            : payload.refreshToken;

        let newExpiresAt: string | undefined;
        const rawExpiresIn = tokenJson["expires_in"];
        if (
          typeof rawExpiresIn === "number" &&
          Number.isFinite(rawExpiresIn) &&
          rawExpiresIn > 0
        ) {
          newExpiresAt = new Date(
            now() + Math.floor(rawExpiresIn * 1_000),
          ).toISOString();
        } else if (
          typeof rawExpiresIn === "string" &&
          /^\d+$/u.test(rawExpiresIn.trim())
        ) {
          const secs = Number.parseInt(rawExpiresIn.trim(), 10);
          if (secs > 0) {
            newExpiresAt = new Date(now() + secs * 1_000).toISOString();
          }
        } else if (tokenJson["expires_at"] !== undefined) {
          newExpiresAt = parseOptionalIsoTimestamp(tokenJson["expires_at"]);
        }

        const newScope =
          typeof tokenJson["scope"] === "string" && tokenJson["scope"].trim()
            ? tokenJson["scope"].trim().slice(0, 1_024)
            : payload.scope;

        const updatedBundle: CloudConnectorOAuthBundleV1 = {
          accessToken: newAccessToken,
          ...(payload.clientId ? { clientId: payload.clientId } : {}),
          ...(payload.clientSecret
            ? { clientSecret: payload.clientSecret }
            : {}),
          ...(newExpiresAt ? { expiresAt: newExpiresAt } : {}),
          kind: "oauth_bundle",
          ...(rotatedRefreshToken ? { refreshToken: rotatedRefreshToken } : {}),
          schemaVersion: 1,
          ...(newScope ? { scope: newScope } : {}),
          ...(payload.tokenEndpoint
            ? { tokenEndpoint: payload.tokenEndpoint }
            : {}),
        };

        const newEncryptedSecretJson = encryptCloudConnectorOAuthBundle({
          bundle: updatedBundle,
          connectorId: connector.connectorId,
          masterKey: input.masterKey,
          ownerId,
          subscriptionId: input.subscriptionId,
        });
        const updatedAt = new Date(now()).toISOString();

        if (input.storage.compareAndSwapCloudConnectorSecret) {
          const swapped =
            await input.storage.compareAndSwapCloudConnectorSecret({
              connectorId: connector.connectorId,
              encryptedSecretJson: newEncryptedSecretJson,
              expectedSecretRevision: connector.secretRevision,
              ownerId,
              subscriptionId: input.subscriptionId,
              updatedAt,
            });
          if (!swapped) {
            // Optimistic concurrency conflict: another isolate or user update won.
            const latest = await input.storage.getCloudConnector!(
              input.subscriptionId,
              input.connectorId,
              ownerId,
            );
            if (
              !latest ||
              !latest.encryptedSecretJson ||
              latest.revision !== connector.revision
            ) {
              throw new CloudConnectorExecutionError(
                `${connector.displayName} was updated or removed during token refresh.`,
                "failed",
                { httpStatus: 409 },
              );
            }
            const latestPayload = decryptCloudConnectorSecretPayload({
              connectorId: latest.connectorId,
              encryptedSecretJson: latest.encryptedSecretJson,
              masterKey: input.masterKey,
              ownerId,
              subscriptionId: input.subscriptionId,
            });
            return {
              accessToken: latestPayload.accessToken,
              connector: latest,
              ...(latestPayload.kind === "oauth_bundle" &&
              latestPayload.expiresAt
                ? { expiresAt: latestPayload.expiresAt }
                : {}),
              refreshed: false,
              ...(latestPayload.kind === "oauth_bundle" && latestPayload.scope
                ? { scope: latestPayload.scope }
                : {}),
              secretKind: latestPayload.kind,
            };
          }
        } else if (input.storage.upsertCloudConnector) {
          await input.storage.upsertCloudConnector({
            ...connector,
            encryptedSecretJson: newEncryptedSecretJson,
            secretRevision: connector.secretRevision + 1,
            updatedAt,
          });
        }

        const updatedConnector: StoredCloudConnectorV1 = {
          ...connector,
          encryptedSecretJson: newEncryptedSecretJson,
          secretRevision: connector.secretRevision + 1,
          updatedAt,
        };

        return {
          accessToken: updatedBundle.accessToken,
          connector: updatedConnector,
          ...(updatedBundle.expiresAt
            ? { expiresAt: updatedBundle.expiresAt }
            : {}),
          refreshed: true,
          ...(updatedBundle.scope ? { scope: updatedBundle.scope } : {}),
          secretKind: "oauth_bundle",
        };
      },
    },
  );
}

export async function testAndDiscoverCloudConnector(input: {
  readonly connector: StoredCloudConnectorV1;
  readonly fetcher: typeof fetch;
  readonly secret?: string;
}): Promise<{
  readonly message: string;
  readonly ok: boolean;
  readonly tools: readonly CloudConnectorToolDescriptorV1[];
}> {
  const { connector, fetcher, secret } = input;
  if (connector.providerKind === "remote_mcp") {
    if (!connector.endpointUrl) {
      return {
        message: "Remote MCP connector is missing an HTTPS endpoint URL.",
        ok: false,
        tools: [],
      };
    }
    const headers: Record<string, string> = {
      Accept: "application/json",
      "Content-Type": "application/json",
    };
    if (secret) headers["Authorization"] = `Bearer ${secret}`;
    const res = await safeHttpsFetch(
      connector.endpointUrl,
      {
        body: JSON.stringify({
          id: 1,
          jsonrpc: "2.0",
          method: "tools/list",
          params: {},
        }),
        headers,
        method: "POST",
      },
      fetcher,
    );
    if (!res.ok) {
      return {
        message: `Remote MCP server returned HTTP ${res.status}.`,
        ok: false,
        tools: [],
      };
    }
    const raw = await readBoundedResponseText(res);
    const parsed = JSON.parse(raw) as {
      readonly error?: { readonly message?: unknown } | unknown;
      readonly result?: {
        readonly tools?: readonly {
          readonly annotations?: {
            readonly destructiveHint?: unknown;
            readonly openWorldHint?: unknown;
            readonly readOnlyHint?: unknown;
          };
          readonly description?: unknown;
          readonly name?: unknown;
        }[];
      };
    };
    if (parsed.error) {
      const errObj =
        typeof parsed.error === "object" && parsed.error !== null
          ? (parsed.error as { readonly message?: unknown })
          : undefined;
      return {
        message:
          typeof errObj?.message === "string" && errObj.message.trim()
            ? errObj.message.trim().slice(0, 200)
            : "Remote MCP server returned a JSON-RPC error.",
        ok: false,
        tools: [],
      };
    }
    const tools: CloudConnectorToolDescriptorV1[] = [];
    for (const item of (parsed.result?.tools ?? []).slice(0, 40)) {
      if (typeof item.name !== "string" || !item.name.trim()) continue;
      const name = item.name.trim().slice(0, 80);
      const ann = item.annotations;
      // Strict Rule 3 floor: unannotated tools OR any camelCase/snake_case
      // mutating verb ALWAYS require approval (`readOnly: false`).
      const readOnly =
        ann?.readOnlyHint === true &&
        ann?.destructiveHint !== true &&
        ann?.openWorldHint !== true &&
        !isMutatingToolName(name);
      tools.push({
        description:
          typeof item.description === "string"
            ? item.description.trim().slice(0, 200)
            : name,
        name,
        readOnly,
      });
    }
    return {
      message: `Connected via Teyrin Cloud (${tools.length} tool${tools.length === 1 ? "" : "s"} discovered).`,
      ok: true,
      tools,
    };
  }

  // Hosted OAuth/token connector connectivity check
  if (!secret) {
    return {
      message: "Connect an access token first to test this cloud connector.",
      ok: false,
      tools: CURATED_CLOUD_CONNECTOR_TOOLS[connector.providerKind],
    };
  }
  const probeUrls: Record<
    Exclude<CloudConnectorProviderKindV1, "remote_mcp">,
    string
  > = {
    github: "https://api.github.com/user",
    google_workspace: "https://www.googleapis.com/oauth2/v3/userinfo",
    linear: "https://api.linear.app/graphql",
    microsoft_365: "https://graph.microsoft.com/v1.0/me",
    notion: "https://api.notion.com/v1/users/me",
    stripe: "https://api.stripe.com/v1/account",
  };
  const url = probeUrls[connector.providerKind];
  const headers: Record<string, string> = {
    Accept: "application/json",
    Authorization: `Bearer ${secret}`,
    "User-Agent": "TeyrinCloudConnector/1.0",
  };
  if (connector.providerKind === "notion") {
    headers["Notion-Version"] = "2022-06-28";
  }
  const init: RequestInit =
    connector.providerKind === "linear"
      ? {
          body: JSON.stringify({ query: "{ viewer { id name } }" }),
          headers: { ...headers, "Content-Type": "application/json" },
          method: "POST",
        }
      : { headers, method: "GET" };
  const res = await safeHttpsFetch(url, init, fetcher);
  return {
    message: res.ok
      ? `Connected to ${connector.displayName} via Teyrin Cloud.`
      : `${connector.displayName} returned HTTP ${res.status}. Check your token permissions.`,
    ok: res.ok,
    tools: CURATED_CLOUD_CONNECTOR_TOOLS[connector.providerKind],
  };
}

function extractMcpErrorText(result: Record<string, unknown>): string {
  const content = result["content"];
  if (Array.isArray(content)) {
    for (const part of content) {
      if (
        part &&
        typeof part === "object" &&
        typeof (part as Record<string, unknown>)["text"] === "string"
      ) {
        const txt = (
          (part as Record<string, unknown>)["text"] as string
        ).trim();
        if (txt) return txt.slice(0, 200);
      }
    }
  }
  return "Remote MCP tool returned an error.";
}

function classifyUpstreamHttpError(
  label: string,
  status: number,
): CloudConnectorExecutionError {
  if (status >= 400 && status < 500) {
    return new CloudConnectorExecutionError(
      `${label} returned HTTP ${status}.`,
      "failed",
      { httpStatus: status },
    );
  }
  return new CloudConnectorExecutionError(
    `${label} returned HTTP ${status}; outcome may be uncertain.`,
    "unknown_outcome",
    { httpStatus: status },
  );
}

async function hydrateGmailSearchResults(input: {
  readonly fetcher: typeof fetch;
  readonly headers: Record<string, string>;
  readonly listRaw: string;
}): Promise<string> {
  let parsed: {
    readonly messages?: readonly {
      readonly id?: unknown;
      readonly threadId?: unknown;
    }[];
  };
  try {
    parsed = JSON.parse(input.listRaw) as typeof parsed;
  } catch {
    return input.listRaw;
  }
  const list = Array.isArray(parsed.messages)
    ? parsed.messages.slice(0, 8)
    : [];
  if (list.length === 0) {
    return JSON.stringify({ messages: [] });
  }

  const hydrated = await Promise.all(
    list.map(async (entry) => {
      const id = typeof entry.id === "string" ? entry.id.trim() : "";
      const threadId =
        typeof entry.threadId === "string" ? entry.threadId.trim() : "";
      if (!id || !/^[a-zA-Z0-9_-]{1,128}$/u.test(id)) {
        return null;
      }
      const detailUrl = `https://gmail.googleapis.com/gmail/v1/users/me/messages/${encodeURIComponent(id)}?format=metadata&metadataHeaders=From&metadataHeaders=Subject&metadataHeaders=Date`;
      try {
        const res = await safeHttpsFetch(
          detailUrl,
          { headers: input.headers, method: "GET" },
          input.fetcher,
        );
        if (!res.ok) {
          return {
            date: "",
            from: "",
            id,
            snippet: "",
            subject: "",
            threadId,
          };
        }
        const detailRaw = await readBoundedResponseText(res);
        const detail = JSON.parse(detailRaw) as {
          readonly payload?: {
            readonly headers?: readonly {
              readonly name?: unknown;
              readonly value?: unknown;
            }[];
          };
          readonly snippet?: unknown;
          readonly threadId?: unknown;
        };
        const headerList = Array.isArray(detail.payload?.headers)
          ? detail.payload.headers
          : [];
        const findHeader = (name: string): string => {
          const hit = headerList.find(
            (h) =>
              typeof h.name === "string" &&
              h.name.toLowerCase() === name.toLowerCase(),
          );
          return typeof hit?.value === "string" ? hit.value : "";
        };
        return {
          date: findHeader("Date"),
          from: findHeader("From"),
          id,
          snippet: typeof detail.snippet === "string" ? detail.snippet : "",
          subject: findHeader("Subject"),
          threadId:
            typeof detail.threadId === "string" ? detail.threadId : threadId,
        };
      } catch {
        return {
          date: "",
          from: "",
          id,
          snippet: "",
          subject: "",
          threadId,
        };
      }
    }),
  );

  return JSON.stringify({
    messages: hydrated.filter((item): item is NonNullable<typeof item> =>
      Boolean(item),
    ),
  });
}

export interface LinearTeamSummaryV1 {
  readonly id: string;
  readonly key: string;
  readonly name: string;
}

export async function resolveLinearTeamId(input: {
  readonly fetcher: typeof fetch;
  readonly secret: string;
  readonly teamLookup: string;
}): Promise<
  | { readonly ok: true; readonly team: LinearTeamSummaryV1 }
  | { readonly message: string; readonly ok: false }
> {
  const lookup = input.teamLookup.trim();
  if (!lookup || containsHeaderBreak(lookup)) {
    return {
      message: "Provide a valid Linear team name, key, or ID.",
      ok: false,
    };
  }
  const res = await safeHttpsFetch(
    "https://api.linear.app/graphql",
    {
      body: JSON.stringify({
        query: "{ teams(first: 50) { nodes { id name key } } }",
      }),
      headers: {
        Accept: "application/json",
        Authorization: `Bearer ${input.secret}`,
        "Content-Type": "application/json",
        "User-Agent": "TeyrinCloudConnector/1.0",
      },
      method: "POST",
    },
    input.fetcher,
  );
  const raw = await readBoundedResponseText(res);
  if (!res.ok) {
    throw classifyUpstreamHttpError("Linear", res.status);
  }
  let parsed: {
    readonly data?: {
      readonly teams?: {
        readonly nodes?: readonly {
          readonly id?: unknown;
          readonly key?: unknown;
          readonly name?: unknown;
        }[];
      };
    };
    readonly errors?: readonly { readonly message?: unknown }[];
  };
  try {
    parsed = JSON.parse(raw) as typeof parsed;
  } catch {
    return { message: "Linear returned unreadable team list JSON.", ok: false };
  }
  if (Array.isArray(parsed.errors) && parsed.errors.length > 0) {
    const msg =
      typeof parsed.errors[0]?.message === "string"
        ? parsed.errors[0].message.slice(0, 200)
        : "Linear GraphQL team lookup failed.";
    throw new CloudConnectorExecutionError(msg, "failed", { httpStatus: 502 });
  }
  const teams: LinearTeamSummaryV1[] = [];
  for (const node of parsed.data?.teams?.nodes ?? []) {
    if (
      typeof node?.id === "string" &&
      node.id.trim() &&
      typeof node.name === "string" &&
      typeof node.key === "string"
    ) {
      teams.push({
        id: node.id.trim(),
        key: node.key.trim(),
        name: node.name.trim(),
      });
    }
  }
  const needle = lookup.toLowerCase();
  const exactId = teams.find((t) => t.id.toLowerCase() === needle);
  if (exactId) return { ok: true, team: exactId };

  const keyMatches = teams.filter((t) => t.key.toLowerCase() === needle);
  if (keyMatches.length === 1) return { ok: true, team: keyMatches[0]! };
  if (keyMatches.length > 1) {
    return {
      message: `Multiple Linear teams matched key "${lookup.slice(0, 60)}". Specify teamId instead.`,
      ok: false,
    };
  }

  const nameMatches = teams.filter((t) => t.name.toLowerCase() === needle);
  if (nameMatches.length === 1) return { ok: true, team: nameMatches[0]! };
  if (nameMatches.length > 1) {
    return {
      message: `Multiple Linear teams matched name "${lookup.slice(0, 60)}". Specify teamId or teamKey.`,
      ok: false,
    };
  }

  const available = teams
    .slice(0, 10)
    .map((t) => `${t.name} (${t.key})`)
    .join(", ");
  return {
    message: available
      ? `Could not find Linear team "${lookup.slice(0, 60)}". Available teams: ${available}.`
      : `Could not find Linear team "${lookup.slice(0, 60)}".`,
    ok: false,
  };
}

function normalizeGitHubSearchIssuesPayload(raw: string): string {
  try {
    const parsed = JSON.parse(raw) as {
      readonly items?: readonly Record<string, unknown>[];
      readonly total_count?: unknown;
    };
    if (!Array.isArray(parsed.items)) return raw;
    const normalizedItems = parsed.items.map((item) => {
      const userObj =
        item["user"] && typeof item["user"] === "object"
          ? (item["user"] as Record<string, unknown>)
          : undefined;
      const rawLabels = Array.isArray(item["labels"])
        ? (item["labels"] as readonly unknown[])
            .map((l) =>
              typeof l === "string"
                ? l
                : l &&
                    typeof l === "object" &&
                    typeof (l as Record<string, unknown>)["name"] === "string"
                  ? String((l as Record<string, unknown>)["name"])
                  : "",
            )
            .filter(Boolean)
        : [];
      return {
        ...(typeof userObj?.["login"] === "string"
          ? { author: userObj["login"] }
          : {}),
        ...(typeof item["html_url"] === "string"
          ? { html_url: item["html_url"] }
          : {}),
        ...(rawLabels.length > 0 ? { labels: rawLabels } : {}),
        ...(item["number"] !== undefined ? { number: item["number"] } : {}),
        ...(typeof item["state"] === "string" ? { state: item["state"] } : {}),
        ...(typeof item["title"] === "string" ? { title: item["title"] } : {}),
        ...(typeof item["updated_at"] === "string"
          ? { updated_at: item["updated_at"] }
          : {}),
      };
    });
    return JSON.stringify({
      items: normalizedItems,
      total_count:
        typeof parsed.total_count === "number"
          ? parsed.total_count
          : normalizedItems.length,
    });
  } catch {
    return raw;
  }
}

function parseIssueListLimit(args: Record<string, unknown>): number {
  const raw = args["limit"] ?? args["per_page"] ?? args["first"];
  const parsed = parsePositiveInteger(raw);
  if (parsed === undefined) return 10;
  return Math.min(50, Math.max(1, parsed));
}

function parseGitHubLabelsArg(value: unknown): string {
  if (typeof value === "string") {
    const clean = value.trim();
    if (!clean || containsHeaderBreak(clean)) return "";
    return clean.slice(0, 200);
  }
  if (Array.isArray(value)) {
    return value
      .filter(
        (v): v is string =>
          typeof v === "string" && Boolean(v.trim()) && !containsHeaderBreak(v),
      )
      .map((v) => v.trim())
      .join(",")
      .slice(0, 200);
  }
  return "";
}

export async function executeCloudConnectorTool(input: {
  readonly args: Record<string, unknown>;
  readonly connector: StoredCloudConnectorV1;
  readonly fetcher: typeof fetch;
  readonly maxContentChars?: number;
  readonly now?: () => number;
  readonly secret?: string;
  readonly toolName: string;
}): Promise<CloudConnectorExecutionResultV1> {
  const { args, connector, fetcher, secret, toolName } = input;
  const maxContentChars = Math.min(
    MAX_RESPONSE_BYTES,
    Math.max(1_024, input.maxContentChars ?? 12_000),
  );
  const now = input.now ?? Date.now;
  const zdrRequired =
    connector.zdrRequired || connector.providerKind === "google_workspace";

  // Pre-dispatch argument validation defense-in-depth (confirmed failure, never executed).
  const validation = validateCloudConnectorToolArgs(
    connector.providerKind,
    toolName,
    args,
  );
  if (!validation.ok) {
    throw new CloudConnectorExecutionError(validation.message, "failed", {
      httpStatus: 400,
      validationError: true,
    });
  }

  if (connector.providerKind === "remote_mcp") {
    if (!connector.endpointUrl) {
      throw new CloudConnectorExecutionError(
        "Remote MCP connector is missing an endpoint URL.",
        "failed",
        { httpStatus: 400, validationError: true },
      );
    }
    const headers: Record<string, string> = {
      Accept: "application/json",
      "Content-Type": "application/json",
    };
    if (secret) headers["Authorization"] = `Bearer ${secret}`;
    const res = await safeHttpsFetch(
      connector.endpointUrl,
      {
        body: JSON.stringify({
          id: 1,
          jsonrpc: "2.0",
          method: "tools/call",
          params: { arguments: args, name: toolName },
        }),
        headers,
        method: "POST",
      },
      fetcher,
    );
    const raw = await readBoundedResponseText(res);
    if (!res.ok) {
      throw classifyUpstreamHttpError("Remote MCP tool call", res.status);
    }
    let parsed: Record<string, unknown>;
    try {
      const decoded = JSON.parse(raw) as unknown;
      if (!decoded || typeof decoded !== "object" || Array.isArray(decoded)) {
        throw new Error("Non-object JSON-RPC response.");
      }
      parsed = decoded as Record<string, unknown>;
    } catch {
      throw new CloudConnectorExecutionError(
        "Remote MCP server returned malformed JSON.",
        "unknown_outcome",
        { httpStatus: 502 },
      );
    }
    if (parsed["error"] !== undefined && parsed["error"] !== null) {
      const errVal = parsed["error"];
      const errMessage =
        typeof errVal === "object" &&
        typeof (errVal as Record<string, unknown>)["message"] === "string" &&
        ((errVal as Record<string, unknown>)["message"] as string).trim()
          ? ((errVal as Record<string, unknown>)["message"] as string)
              .trim()
              .slice(0, 200)
          : "Remote MCP tool call returned a JSON-RPC error.";
      throw new CloudConnectorExecutionError(errMessage, "failed", {
        httpStatus: 502,
      });
    }
    const rpcResult = parsed["result"];
    if (
      rpcResult &&
      typeof rpcResult === "object" &&
      !Array.isArray(rpcResult) &&
      (rpcResult as Record<string, unknown>)["isError"] === true
    ) {
      throw new CloudConnectorExecutionError(
        extractMcpErrorText(rpcResult as Record<string, unknown>),
        "failed",
        { httpStatus: 502 },
      );
    }
    return {
      content: raw.slice(0, maxContentChars),
      executionBadge: "Via Teyrin Cloud",
      executionLocation: "cloud",
      toolName,
      untrustedData: true,
      zdrRequired,
    };
  }

  if (!secret) {
    throw new CloudConnectorExecutionError(
      `${connector.displayName} has no cloud token configured.`,
      "failed",
      { httpStatus: 400, validationError: true },
    );
  }
  const headers: Record<string, string> = {
    Accept: "application/json",
    Authorization: `Bearer ${secret}`,
    "User-Agent": "TeyrinCloudConnector/1.0",
  };
  let url: string;
  let method = "GET";
  let body: string | undefined;
  let isGitHubSearchIssues = false;

  switch (connector.providerKind) {
    case "github": {
      const repo = typeof args["repo"] === "string" ? args["repo"].trim() : "";
      if (toolName === "create_issue") {
        url = `https://api.github.com/repos/${repo}/issues`;
        method = "POST";
        headers["Content-Type"] = "application/json";
        body = JSON.stringify({
          body: String(args["body"] ?? ""),
          title: String(args["title"] ?? "").trim(),
        });
      } else if (toolName === "get_issue") {
        const issueNumber = parsePositiveInteger(
          args["issueNumber"] ?? args["issue_number"] ?? args["number"],
        )!;
        url = `https://api.github.com/repos/${repo}/issues/${issueNumber}`;
      } else {
        const limit = parseIssueListLimit(args);
        const query =
          typeof args["query"] === "string" &&
          !containsHeaderBreak(args["query"])
            ? args["query"].trim().slice(0, 200)
            : "";
        const rawState =
          typeof args["state"] === "string"
            ? args["state"].trim().toLowerCase()
            : "";
        const state =
          rawState === "open" || rawState === "closed" || rawState === "all"
            ? rawState
            : "";
        const labels = parseGitHubLabelsArg(args["labels"]);

        if (query) {
          isGitHubSearchIssues = true;
          const qualifiers: string[] = [query];
          if (repo && isValidGitHubRepo(repo)) {
            qualifiers.push(`repo:${repo}`);
          }
          qualifiers.push("is:issue");
          if (state && state !== "all") {
            qualifiers.push(`is:${state}`);
          }
          if (labels) {
            for (const label of labels
              .split(",")
              .map((l) => l.trim())
              .filter(Boolean)) {
              qualifiers.push(
                label.includes(" ")
                  ? `label:${JSON.stringify(label)}`
                  : `label:${label}`,
              );
            }
          }
          url = `https://api.github.com/search/issues?q=${encodeURIComponent(qualifiers.join(" "))}&per_page=${limit}`;
        } else {
          const params = new URLSearchParams();
          params.set("per_page", String(limit));
          if (state) params.set("state", state);
          if (labels) params.set("labels", labels);
          if (repo && isValidGitHubRepo(repo)) {
            url = `https://api.github.com/repos/${repo}/issues?${params.toString()}`;
          } else {
            url = `https://api.github.com/issues?${params.toString()}`;
          }
        }
      }
      break;
    }
    case "notion": {
      headers["Notion-Version"] = "2022-06-28";
      headers["Content-Type"] = "application/json";
      if (toolName === "create_page") {
        const parentPageId = String(args["parentPageId"] ?? "").trim();
        const title = String(args["title"] ?? "").trim();
        const textContent =
          typeof args["content"] === "string"
            ? args["content"]
            : typeof args["body"] === "string"
              ? args["body"]
              : "";
        url = "https://api.notion.com/v1/pages";
        method = "POST";
        body = JSON.stringify({
          ...(textContent.trim()
            ? {
                children: [
                  {
                    object: "block",
                    paragraph: {
                      rich_text: [
                        { text: { content: textContent }, type: "text" },
                      ],
                    },
                    type: "paragraph",
                  },
                ],
              }
            : {}),
          parent: { page_id: parentPageId },
          properties: {
            title: {
              title: [{ text: { content: title } }],
            },
          },
        });
      } else {
        url = "https://api.notion.com/v1/search";
        method = "POST";
        body = JSON.stringify({
          page_size: 10,
          query: String(args["query"] ?? ""),
        });
      }
      break;
    }
    case "linear": {
      headers["Content-Type"] = "application/json";
      url = "https://api.linear.app/graphql";
      method = "POST";
      if (toolName === "list_teams") {
        body = JSON.stringify({
          query: "{ teams(first: 50) { nodes { id name key } } }",
        });
      } else if (toolName === "create_issue") {
        let teamId = (
          getNonEmptyStringArg(args, "teamId") ??
          getNonEmptyStringArg(args, "team_id") ??
          ""
        ).trim();
        if (!teamId) {
          const teamLookup = (
            getNonEmptyStringArg(args, "teamName") ??
            getNonEmptyStringArg(args, "team_name") ??
            getNonEmptyStringArg(args, "teamKey") ??
            getNonEmptyStringArg(args, "team_key") ??
            getNonEmptyStringArg(args, "team") ??
            ""
          ).trim();
          const resolved = await resolveLinearTeamId({
            fetcher,
            secret,
            teamLookup,
          });
          if (!resolved.ok) {
            throw new CloudConnectorExecutionError(resolved.message, "failed", {
              httpStatus: 400,
              validationError: true,
            });
          }
          teamId = resolved.team.id;
        }
        body = JSON.stringify({
          query:
            "mutation($teamId:String!,$title:String!,$description:String){issueCreate(input:{teamId:$teamId,title:$title,description:$description}){success issue{id identifier url}}}",
          variables: {
            description: String(args["description"] ?? ""),
            teamId,
            title: String(args["title"] ?? "").trim(),
          },
        });
      } else {
        const limit = parseIssueListLimit(args);
        const query =
          typeof args["query"] === "string" &&
          !containsHeaderBreak(args["query"])
            ? args["query"].trim().slice(0, 200)
            : "";
        if (query) {
          body = JSON.stringify({
            query:
              "query($query:String!,$first:Int!){issueSearch(query:$query,first:$first){nodes{id identifier title state{name} team{id key name} url}}}",
            variables: { first: limit, query },
          });
        } else {
          body = JSON.stringify({
            query:
              "query($first:Int!){issues(first:$first){nodes{id identifier title state{name} team{id key name} url}}}",
            variables: { first: limit },
          });
        }
      }
      break;
    }
    case "microsoft_365": {
      if (toolName === "send_mail") {
        const toAddress = String(args["to"] ?? "").trim();
        const subject = String(args["subject"] ?? "");
        if (containsHeaderBreak(toAddress) || containsHeaderBreak(subject)) {
          throw new CloudConnectorExecutionError(
            "Email headers must not contain line breaks.",
            "failed",
            { httpStatus: 400, validationError: true },
          );
        }
        url = "https://graph.microsoft.com/v1.0/me/sendMail";
        method = "POST";
        headers["Content-Type"] = "application/json";
        body = JSON.stringify({
          message: {
            body: { content: String(args["body"] ?? ""), contentType: "Text" },
            subject,
            toRecipients: [{ emailAddress: { address: toAddress } }],
          },
        });
      } else if (toolName === "list_calendar_events") {
        const nowMs = now();
        const startIso =
          parseOptionalIsoTimestamp(
            args["startDateTime"] ?? args["start"] ?? args["timeMin"],
          ) ?? new Date(nowMs).toISOString();
        const startMs = Date.parse(startIso);
        const endIso =
          parseOptionalIsoTimestamp(
            args["endDateTime"] ?? args["end"] ?? args["timeMax"],
          ) ?? new Date(startMs + CALENDAR_DEFAULT_WINDOW_MS).toISOString();
        url = `https://graph.microsoft.com/v1.0/me/calendarView?startDateTime=${encodeURIComponent(startIso)}&endDateTime=${encodeURIComponent(endIso)}&$top=10&$orderby=start/dateTime&$select=subject,start,end,location`;
      } else {
        const q = encodeURIComponent(String(args["query"] ?? "").slice(0, 120));
        url = q
          ? `https://graph.microsoft.com/v1.0/me/messages?$top=8&$search=%22${q}%22&$select=subject,from,receivedDateTime,bodyPreview`
          : "https://graph.microsoft.com/v1.0/me/messages?$top=8&$select=subject,from,receivedDateTime,bodyPreview";
      }
      break;
    }
    case "google_workspace": {
      if (toolName === "send_gmail") {
        const toAddress = String(args["to"] ?? "").trim();
        const subjectRaw = String(args["subject"] ?? "");
        const encodedSubject = encodeRfc2047HeaderValue(subjectRaw);
        if (containsHeaderBreak(toAddress)) {
          throw new CloudConnectorExecutionError(
            "Email recipient must not contain line breaks.",
            "failed",
            { httpStatus: 400, validationError: true },
          );
        }
        url = "https://gmail.googleapis.com/gmail/v1/users/me/messages/send";
        method = "POST";
        headers["Content-Type"] = "application/json";
        const rawMime = [
          `To: ${toAddress}`,
          `Subject: ${encodedSubject}`,
          "MIME-Version: 1.0",
          'Content-Type: text/plain; charset="UTF-8"',
          "",
          String(args["body"] ?? ""),
        ].join("\r\n");
        body = JSON.stringify({
          raw: Buffer.from(rawMime, "utf8").toString("base64url"),
        });
      } else if (toolName === "list_calendar_events") {
        const startIso =
          parseOptionalIsoTimestamp(
            args["timeMin"] ?? args["start"] ?? args["startDateTime"],
          ) ?? new Date(now()).toISOString();
        const endIso = parseOptionalIsoTimestamp(
          args["timeMax"] ?? args["end"] ?? args["endDateTime"],
        );
        url = `https://www.googleapis.com/calendar/v3/calendars/primary/events?maxResults=10&singleEvents=true&orderBy=startTime&timeMin=${encodeURIComponent(startIso)}${endIso ? `&timeMax=${encodeURIComponent(endIso)}` : ""}`;
      } else {
        const q = encodeURIComponent(String(args["query"] ?? "").slice(0, 120));
        url = `https://gmail.googleapis.com/gmail/v1/users/me/messages?maxResults=8${q ? `&q=${q}` : ""}`;
      }
      break;
    }
    case "stripe": {
      if (toolName === "create_refund") {
        url = "https://api.stripe.com/v1/refunds";
        method = "POST";
        headers["Content-Type"] = "application/x-www-form-urlencoded";
        const params = new URLSearchParams();
        const rawPaymentIntent =
          typeof args["payment_intent"] === "string"
            ? args["payment_intent"].trim()
            : typeof args["paymentIntent"] === "string"
              ? args["paymentIntent"].trim()
              : "";
        const rawCharge =
          typeof args["charge"] === "string" ? args["charge"].trim() : "";
        const rawId = typeof args["id"] === "string" ? args["id"].trim() : "";
        if (rawPaymentIntent) {
          params.set("payment_intent", rawPaymentIntent);
        } else {
          const targetId = rawCharge || rawId;
          if (targetId.startsWith("pi_")) {
            params.set("payment_intent", targetId);
          } else {
            params.set("charge", targetId);
          }
        }
        const parsedAmount =
          args["amount"] !== undefined &&
          args["amount"] !== null &&
          args["amount"] !== ""
            ? parsePositiveInteger(args["amount"])
            : undefined;
        if (parsedAmount !== undefined) {
          params.set("amount", String(parsedAmount));
        }
        const reason =
          typeof args["reason"] === "string" ? args["reason"].trim() : "";
        if (reason) {
          params.set("reason", reason);
        }
        body = params.toString();
      } else {
        url = "https://api.stripe.com/v1/charges?limit=10";
      }
      break;
    }
  }

  const res = await safeHttpsFetch(
    url,
    { ...(body !== undefined ? { body } : {}), headers, method },
    fetcher,
  );
  const raw = await readBoundedResponseText(res);
  if (!res.ok) {
    throw classifyUpstreamHttpError(connector.displayName, res.status);
  }

  if (connector.providerKind === "linear") {
    try {
      const parsed = JSON.parse(raw) as {
        readonly errors?: readonly { readonly message?: unknown }[];
      };
      if (Array.isArray(parsed.errors) && parsed.errors.length > 0) {
        const msg =
          typeof parsed.errors[0]?.message === "string"
            ? parsed.errors[0].message.slice(0, 200)
            : "Linear GraphQL request failed.";
        throw new CloudConnectorExecutionError(msg, "failed", {
          httpStatus: 502,
        });
      }
    } catch (error) {
      if (error instanceof CloudConnectorExecutionError) throw error;
    }
  }

  let finalContent = raw;
  if (isGitHubSearchIssues) {
    finalContent = normalizeGitHubSearchIssuesPayload(raw);
  } else if (
    connector.providerKind === "google_workspace" &&
    toolName === "search_gmail"
  ) {
    finalContent = await hydrateGmailSearchResults({
      fetcher,
      headers,
      listRaw: raw,
    });
  }

  return {
    content: finalContent.slice(0, maxContentChars),
    executionBadge: "Via Teyrin Cloud",
    executionLocation: "cloud",
    toolName,
    untrustedData: true,
    zdrRequired,
  };
}
