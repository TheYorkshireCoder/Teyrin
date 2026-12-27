import { THIS_COMPUTER } from "../../utils/platform-copy";
import { type PersonalCalendarAccountView } from "./CalendarAccountDrawer";
import { mergeConnectorDirectory } from "./connector-directory-data";
import { type PersonalMailAccountView } from "./PersonalMailDrawer";

export type ConnectorAuthAvailability =
  "manual_setup" | "ready" | "requires_registered_app";

export interface ExtendedConnectorEntry extends ConnectorDirectoryEntryView {
  readonly authAvailability?: ConnectorAuthAvailability;
  readonly hiddenByDefault?: boolean;
  readonly oneClickSupported?: boolean;
  readonly verifiedByTeyrin?: boolean;
}

export function describeGitHubAttention(
  github: DeveloperGitHubStateView | undefined,
  account: ConnectionSummaryView | undefined,
): string | undefined {
  if (
    github?.discovery.state === "reauthorise" ||
    github?.account?.state === "reauthorisation_required" ||
    github?.account?.connectionStatus === "needs_reauthorisation" ||
    account?.lifecycle === "reconnect_required"
  ) {
    return "GitHub sign-in expired or needs permission — click Manage to reconnect.";
  }
  if (github?.discovery.state === "install_app") {
    return "GitHub App not installed on your account — click Manage to grant access.";
  }
  if (github?.discovery.state === "select_repositories") {
    return "No repositories shared with Teyrin — click Manage to choose repositories.";
  }
  if (github && github.discovery.exposedRepositoryCount === 0) {
    return "Signed in, but no repositories are visible — click Manage to grant access.";
  }
  if (github && github.discovery.readableRepositoryCount === 0) {
    return "Signed in, but no repository is enabled yet — click Manage to approve one.";
  }
  if (
    github?.discovery.state === "degraded" ||
    account?.lifecycle === "degraded"
  ) {
    return "Could not refresh GitHub repository access — click Manage to inspect or reconnect.";
  }
  return undefined;
}

export interface ExtendedGoogleOAuthStatus extends GoogleOAuthConfigStatusView {
  readonly includedServices?: readonly string[];
  readonly readyForSignIn?: boolean;
  readonly setupGuidance?: string;
  readonly testingModeNotice?: string;
}

export interface ClaudeCliMcpConnectorView {
  readonly name: string;
  readonly status: string;
  readonly transport?: string;
}

export interface ClaudeCliMcpStateView {
  readonly cliInstalled: boolean;
  readonly complianceNotice: string;
  readonly connectors: readonly ClaudeCliMcpConnectorView[];
  readonly enabled: boolean;
  readonly error?: string;
}

export interface ClaudeCliMcpBridge {
  readonly getClaudeCliMcp?: () => Promise<ClaudeCliMcpStateView>;
  readonly setClaudeCliMcp?: (
    enabled: boolean,
  ) => Promise<ClaudeCliMcpStateView>;
}

export const DEFAULT_CLAUDE_CLI_MCP_NOTICE = `Uses your unmodified local claude CLI interactively on ${THIS_COMPUTER} for personal use. Teyrin never extracts OAuth tokens, never runs Claude CLI connectors unattended, on schedules, or for shared guests, and routes write or send permissions through Teyrin's approval cards.`;

export const INITIAL_CLAUDE_CLI_MCP_STATE: ClaudeCliMcpStateView = {
  cliInstalled: false,
  complianceNotice: DEFAULT_CLAUDE_CLI_MCP_NOTICE,
  connectors: [],
  enabled: false,
};

export function getClaudeCliMcpBridge(): ClaudeCliMcpBridge | undefined {
  return (
    window.teyrin as { readonly connectors?: ClaudeCliMcpBridge } | undefined
  )?.connectors;
}

export function claudeConnectorStatusTone(
  status: string,
): "neutral" | "ok" | "warn" {
  const lower = status.trim().toLowerCase();
  if (
    lower === "connected" ||
    lower === "ready" ||
    lower === "ok" ||
    lower === "active"
  ) {
    return "ok";
  }
  if (
    lower.includes("error") ||
    lower.includes("fail") ||
    lower.includes("auth") ||
    lower.includes("offline")
  ) {
    return "warn";
  }
  return "neutral";
}

export const REQUIRES_REGISTERED_APP_IDS = new Set([
  "slack",
  "hubspot",
  "asana",
]);

export const CONNECTIONS_CACHE_STORAGE_KEY = "teyrin:connections-cache:v1";
export const LIVE_PROBE_TIMEOUT_MS = 3_000;
export const FORCE_PROBE_TIMEOUT_MS = 8_000;
export const CLAUDE_CLI_MCP_PROBE_TIMEOUT_MS = 13_000;
export const SECRET_PATTERN =
  /\b(?:Bearer\s+\S+|sk-[A-Za-z0-9_-]{10,}|gh[pousr]_[A-Za-z0-9]{10,}|AIza[A-Za-z0-9_-]{10,}|xox[baprs]-[A-Za-z0-9-]+|eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,})\b/iu;

export interface CachedMcpServerSummaryV1 {
  readonly enabled: boolean;
  readonly id: string;
  readonly name: string;
  readonly status: McpServerView["status"];
  readonly target: string;
  readonly toolCount: number;
  readonly transport: "http" | "stdio";
}

export interface ConnectionsSummaryCacheV1 {
  readonly cachedAt: string;
  readonly connectedIds: readonly string[];
  readonly identities: Readonly<Record<string, string>>;
  readonly mcpServers: readonly CachedMcpServerSummaryV1[];
  readonly needsAttentionIds: readonly string[];
  readonly version: 1;
}

export function sanitizeCachedDisplayLabel(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const cleaned = value
    .replace(/[\p{C}]+/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
  if (!cleaned || SECRET_PATTERN.test(cleaned)) return undefined;
  return cleaned.length > 120 ? cleaned.slice(0, 120) : cleaned;
}

export function sanitizeCachedMcpTarget(
  target: string,
  transport: "http" | "stdio",
): string {
  if (transport === "stdio") return "local";
  try {
    const parsed = new URL(target);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return "remote";
    }
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return "remote";
  }
}

export function readConnectionsCache(): ConnectionsSummaryCacheV1 | null {
  try {
    if (typeof window === "undefined" || !window.localStorage) return null;
    const raw = window.localStorage.getItem(CONNECTIONS_CACHE_STORAGE_KEY);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    const rec = parsed as Record<string, unknown>;
    if (rec["version"] !== 1 || typeof rec["cachedAt"] !== "string") {
      return null;
    }
    if (!Number.isFinite(Date.parse(rec["cachedAt"]))) return null;
    const connectedIds = Array.isArray(rec["connectedIds"])
      ? rec["connectedIds"].filter(
          (id): id is string =>
            typeof id === "string" && id.length > 0 && id.length <= 80,
        )
      : [];
    const needsAttentionIds = Array.isArray(rec["needsAttentionIds"])
      ? rec["needsAttentionIds"].filter(
          (id): id is string =>
            typeof id === "string" && id.length > 0 && id.length <= 80,
        )
      : [];
    const identities: Record<string, string> = {};
    if (
      rec["identities"] &&
      typeof rec["identities"] === "object" &&
      !Array.isArray(rec["identities"])
    ) {
      for (const [key, val] of Object.entries(
        rec["identities"] as Record<string, unknown>,
      )) {
        const safe = sanitizeCachedDisplayLabel(val);
        if (key.length > 0 && key.length <= 80 && safe) {
          identities[key] = safe;
        }
      }
    }
    const mcpServers: CachedMcpServerSummaryV1[] = [];
    if (Array.isArray(rec["mcpServers"])) {
      for (const item of rec["mcpServers"]) {
        if (!item || typeof item !== "object" || Array.isArray(item)) continue;
        const s = item as Record<string, unknown>;
        const id = sanitizeCachedDisplayLabel(s["id"]);
        const name = sanitizeCachedDisplayLabel(s["name"]);
        const transport =
          s["transport"] === "http" || s["transport"] === "stdio"
            ? s["transport"]
            : null;
        const status =
          s["status"] === "error" ||
          s["status"] === "off" ||
          s["status"] === "ready" ||
          s["status"] === "needs_reauth" ||
          s["status"] === "waiting"
            ? s["status"]
            : "ready";
        if (!id || !name || !transport || typeof s["enabled"] !== "boolean") {
          continue;
        }
        const target =
          typeof s["target"] === "string"
            ? sanitizeCachedMcpTarget(s["target"], transport)
            : transport === "stdio"
              ? "local"
              : "remote";
        const toolCount =
          typeof s["toolCount"] === "number" &&
          Number.isFinite(s["toolCount"]) &&
          s["toolCount"] >= 0
            ? Math.min(200, Math.floor(s["toolCount"]))
            : 0;
        mcpServers.push({
          enabled: s["enabled"],
          id,
          name,
          status,
          target,
          toolCount,
          transport,
        });
      }
    }
    return {
      cachedAt: rec["cachedAt"],
      connectedIds,
      identities,
      mcpServers,
      needsAttentionIds,
      version: 1,
    };
  } catch {
    return null;
  }
}

export function writeConnectionsCache(cache: ConnectionsSummaryCacheV1): void {
  try {
    if (typeof window === "undefined" || !window.localStorage) return;
    window.localStorage.setItem(
      CONNECTIONS_CACHE_STORAGE_KEY,
      JSON.stringify(cache),
    );
  } catch {
    // Ignore storage quota or restricted-mode errors.
  }
}

export function withProbeTimeout<T>(
  promise: Promise<T> | undefined,
  timeoutMs: number,
): Promise<T | undefined> {
  if (!promise) return Promise.resolve(undefined);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), timeoutMs);
  });
  return Promise.race([promise.catch(() => undefined), timeoutPromise]).finally(
    () => {
      if (timer !== undefined) clearTimeout(timer);
    },
  );
}

export function normalizeUrlForMatch(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.origin.toLowerCase()}${parsed.pathname.replace(/\/+$/u, "").toLowerCase()}`;
  } catch {
    return url.trim().toLowerCase().replace(/\/+$/u, "");
  }
}

export function mergeDirectoryWithAvailability(
  remote?: readonly ExtendedConnectorEntry[],
): readonly ExtendedConnectorEntry[] {
  const baseMerged = mergeConnectorDirectory(remote);
  const remoteById = new Map<string, ExtendedConnectorEntry>();
  if (remote) {
    for (const item of remote) {
      remoteById.set(item.id, item);
    }
  }
  return baseMerged.map((entry): ExtendedConnectorEntry => {
    const remoteEntry = remoteById.get(entry.id);
    const fallbackRequiresApp = REQUIRES_REGISTERED_APP_IDS.has(entry.id);
    const authAvailability =
      remoteEntry?.authAvailability ??
      (fallbackRequiresApp ? "requires_registered_app" : undefined);
    const hiddenByDefault =
      remoteEntry?.hiddenByDefault ??
      (authAvailability === "requires_registered_app" ? true : undefined);
    return {
      ...entry,
      ...(remoteEntry?.authHint ? { authHint: remoteEntry.authHint } : {}),
      ...(authAvailability !== undefined ? { authAvailability } : {}),
      ...(hiddenByDefault !== undefined ? { hiddenByDefault } : {}),
      ...(remoteEntry?.oneClickSupported !== undefined
        ? { oneClickSupported: remoteEntry.oneClickSupported }
        : {}),
      ...(remoteEntry?.verifiedByTeyrin !== undefined
        ? { verifiedByTeyrin: remoteEntry.verifiedByTeyrin }
        : {}),
    };
  });
}

export const CATEGORY_GROUP_LABELS: Readonly<Record<string, string>> = {
  mail_calendar: "Mail & calendar",
  productivity: "Work & tasks",
  knowledge: "Files & notes",
  design_data: "Design, marketing & analytics",
  developer: "Developer & deploys",
  finance_crm: "Sales, CRM & payments",
};

/**
 * With no search or filter, the long directory reads in groups: what most
 * people connect first, then each area. A search or filter shows one list.
 */
export function groupAvailableEntries<
  T extends { readonly entry: ExtendedConnectorEntry },
>(
  items: readonly T[],
  grouped: boolean,
): readonly {
  readonly id: string;
  readonly items: readonly T[];
  readonly label?: string;
}[] {
  if (!grouped) return items.length > 0 ? [{ id: "all", items }] : [];
  const popular = items.filter((item) => item.entry.popular);
  const groups: { id: string; items: T[]; label?: string }[] = [];
  if (popular.length > 0)
    groups.push({ id: "popular", items: [...popular], label: "Popular" });
  for (const [category, label] of Object.entries(CATEGORY_GROUP_LABELS)) {
    const inCategory = items.filter(
      (item) => !item.entry.popular && item.entry.category === category,
    );
    if (inCategory.length > 0)
      groups.push({ id: category, items: inCategory, label });
  }
  const rest = items.filter(
    (item) =>
      !item.entry.popular && !(item.entry.category in CATEGORY_GROUP_LABELS),
  );
  if (rest.length > 0) groups.push({ id: "other", items: rest, label: "More" });
  return groups;
}

export function isHiddenCustomAppEntry(entry: ExtendedConnectorEntry): boolean {
  return (
    entry.hiddenByDefault === true ||
    entry.authAvailability === "requires_registered_app"
  );
}

export const PERSONAL_CALENDARS_ENTRY: ExtendedConnectorEntry = {
  id: "personal_calendars",
  name: "Calendars (iCloud / Outlook / ICS)",
  tagline:
    "Connect iCloud, Outlook.com, Fastmail CalDAV, or any .ics calendar feed.",
  description:
    "Attach unlimited personal, family, and work calendars using CalDAV or secret iCal (.ics) links stored encrypted on your device.",
  category: "mail_calendar",
  logoKey: "google_calendar",
  kind: "builtin",
  popular: true,
  docsUrl: "https://appleid.apple.com/account/manage",
  authHint:
    "Add iCloud Calendar, Outlook.com ICS, Fastmail CalDAV, or any .ics feed URL.",
};

export function formatMcpHost(target: string): string {
  try {
    const parsed = new URL(target);
    return parsed.hostname || target;
  } catch {
    return target;
  }
}

export function formatCalendarsSummary(
  calendars: readonly PersonalCalendarAccountView[],
  googleIdentity?: string,
): string {
  const names: string[] = [];
  if (googleIdentity) names.push(googleIdentity);
  for (const cal of calendars) {
    if (!names.includes(cal.label)) names.push(cal.label);
  }
  if (names.length === 0) return "";
  const countLabel =
    names.length === 1 ? "1 calendar" : `${names.length} calendars`;
  const preview =
    names.length <= 2
      ? names.join(", ")
      : `${names.slice(0, 2).join(", ")} +${names.length - 2} more`;
  return `${countLabel} · ${preview}`;
}

export const LIFECYCLE_LABELS: Readonly<
  Record<ConnectorLifecycleView, string>
> = {
  authenticating: "Signing in",
  connectable: "Available",
  connected_no_resources: "Choose items",
  degraded: "Needs attention",
  ready: "Connected",
  reconnect_required: "Reconnect needed",
  revoked: "Disconnected",
  selecting_resources: "Choosing items",
  stale: "Refresh needed",
  syncing: "Syncing",
  unavailable: "Unavailable",
};

export function isConnectorProvider(
  value: string,
): value is ConnectorProviderView {
  return [
    "cloudflare",
    "github",
    "google",
    "microsoft",
    "notion",
    "sentry",
    "supabase",
  ].includes(value);
}

export function resolveBuiltInProvider(
  entryId: string,
): ConnectorProviderView | undefined {
  if (
    entryId === "gmail" ||
    entryId === "google_calendar" ||
    entryId === "google_drive"
  ) {
    return "google";
  }
  return isConnectorProvider(entryId) ? entryId : undefined;
}

export function findMatchingMcpServer(
  entry: ConnectorDirectoryEntryView,
  servers: readonly McpServerView[],
): McpServerView | undefined {
  if (entry.kind === "builtin" && !entry.endpointUrl) return undefined;
  const entryName = entry.name.trim().toLowerCase();
  const entryUrl = entry.endpointUrl?.trim().toLowerCase();
  return servers.find((server) => {
    const serverName = server.name.trim().toLowerCase();
    const serverTarget = server.target.trim().toLowerCase();
    if (serverName === entryName || serverName === entry.id.toLowerCase()) {
      return true;
    }
    if (entryUrl && serverTarget === entryUrl) return true;
    return false;
  });
}

export function formatAccountsSummary(
  accounts: readonly PersonalMailAccountView[],
  googleIdentity?: string,
): string {
  const emails: string[] = [];
  if (googleIdentity) emails.push(googleIdentity);
  for (const acc of accounts) {
    if (!emails.includes(acc.email)) emails.push(acc.email);
  }
  if (emails.length === 0) return "";
  const countLabel =
    emails.length === 1 ? "1 account" : `${emails.length} accounts`;
  const preview =
    emails.length <= 2
      ? emails.join(", ")
      : `${emails.slice(0, 2).join(", ")} +${emails.length - 2} more`;
  return `${countLabel} · ${preview}`;
}
