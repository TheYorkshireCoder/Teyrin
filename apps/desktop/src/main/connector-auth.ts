import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * How each connector signs in, and whether it can yet.
 *
 * Browser sign-in for GitHub, Supabase, Cloudflare and Sentry needs Teyrin to
 * register one OAuth application per provider. That is a vendor action taken
 * once, not something a user should do: it is why Claude can offer "click,
 * sign in, done" and why a product that has not registered cannot.
 *
 * Notion needs no registration because its authorisation server offers dynamic
 * client registration, and Microsoft already has its own delegated flow.
 *
 * Client identifiers are public by design. They are read from the environment
 * so a build can carry them without them living in the repository, and a
 * provider with no identifier reports that plainly rather than quietly
 * dropping the user into a token box.
 */

export type ConnectorSignInV1 =
  | { readonly clientId?: string; readonly kind: "browser" }
  | { readonly kind: "device"; readonly clientId: string }
  | { readonly kind: "dynamic" }
  | { readonly kind: "token"; readonly reason: string }
  | { readonly kind: "unavailable"; readonly reason: string };

export type ConnectorProviderV1 =
  | "cloudflare"
  | "github"
  | "google"
  | "microsoft"
  | "notion"
  | "sentry"
  | "supabase";

/** Environment variable carrying each provider's public client identifier. */
const CLIENT_ID_VARIABLES: Readonly<
  Partial<Record<ConnectorProviderV1, string>>
> = {
  cloudflare: "TEYRIN_CLOUDFLARE_CLIENT_ID",
  github: "TEYRIN_GITHUB_CLIENT_ID",
  google: "TEYRIN_GOOGLE_CLIENT_ID",
  microsoft: "TEYRIN_MICROSOFT_CLIENT_ID",
  sentry: "TEYRIN_SENTRY_CLIENT_ID",
  supabase: "TEYRIN_SUPABASE_CLIENT_ID",
};

/**
 * Main-process-only environment variables for an optional Google Desktop OAuth
 * client secret. Never returned by `connectorSignIn` or sent to the renderer.
 * Teyrin never hardcodes a Google OAuth client secret in source.
 */
export const GOOGLE_OAUTH_CLIENT_SECRET_ENV_VAR = [
  "TEYRIN",
  "GOOGLE",
  "OAUTH",
  "CLIENT",
  "SECRET",
].join("_");

/** Legacy alias supported alongside `TEYRIN_GOOGLE_OAUTH_CLIENT_SECRET`. */
export const GOOGLE_CLIENT_SECRET_ENV_VAR = [
  "TEYRIN",
  "GOOGLE",
  "CLIENT",
  "SECRET",
].join("_");

export const MICROSOFT_TENANT_MODES_V1 = [
  "common",
  "consumers",
  "organizations",
] as const;

export type MicrosoftTenantModeV1 = (typeof MICROSOFT_TENANT_MODES_V1)[number];

export const DEFAULT_MICROSOFT_TENANT_MODE: MicrosoftTenantModeV1 = "common";

export const MICROSOFT_TENANT_ID_ENV_VAR = "TEYRIN_MICROSOFT_TENANT_ID";
export const MICROSOFT_TENANT_MODE_ENV_VAR = "TEYRIN_MICROSOFT_TENANT_MODE";

const MICROSOFT_MSA_CONSUMER_TENANT_ID = "9188040d-6c67-4c5b-b112-36a304b66dad";
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;

const BUNDLED_GOOGLE_OAUTH_FILE = join(__dirname, "google-oauth.json");

function readBundledGoogleClientSecret(
  bundledFilePath: string = BUNDLED_GOOGLE_OAUTH_FILE,
): string | undefined {
  let rawJson: string;
  try {
    rawJson = readFileSync(bundledFilePath, "utf8");
  } catch {
    return undefined;
  }
  try {
    const parsed = JSON.parse(rawJson) as Record<string, unknown>;
    if (
      parsed["schemaVersion"] !== 1 ||
      typeof parsed["clientSecret"] !== "string"
    ) {
      return undefined;
    }
    const secret = parsed["clientSecret"].trim();
    if (
      !secret ||
      secret.length < 4 ||
      secret.length > 512 ||
      /[\s\p{C}]/u.test(secret)
    ) {
      return undefined;
    }
    return secret;
  } catch {
    return undefined;
  }
}

/**
 * Reads an optional Google Desktop OAuth client secret from the environment
 * or, in signed release builds, from the build-time `google-oauth.json` file
 * written by `scripts/write-build-info.mjs`.
 * Checks `TEYRIN_GOOGLE_OAUTH_CLIENT_SECRET` first, then
 * `TEYRIN_GOOGLE_CLIENT_SECRET`, then the bundled release file.
 * Returns `undefined` when unset or blank; throws if an env override is malformed.
 */
export function readGoogleClientSecret(
  environment: NodeJS.ProcessEnv = process.env,
  options?: { readonly bundledFilePath?: string },
): string | undefined {
  const raw =
    nonBlankEnv(environment[GOOGLE_OAUTH_CLIENT_SECRET_ENV_VAR]) ??
    nonBlankEnv(environment[GOOGLE_CLIENT_SECRET_ENV_VAR]);
  if (raw !== undefined) {
    if (raw.length < 4 || raw.length > 512 || /[\s\p{C}]/u.test(raw)) {
      throw new TypeError(
        "The configured Google OAuth client secret is not a usable value.",
      );
    }
    return raw;
  }
  return readBundledGoogleClientSecret(options?.bundledFilePath);
}

/**
 * Normalises a Microsoft Entra tenant selector (`common`, `consumers`,
 * `organizations`, or a tenant UUID). Returns `undefined` when invalid.
 */
export function normalizeMicrosoftTenantId(value: string): string | undefined {
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  const lowered = trimmed.toLowerCase();
  if (
    lowered === "common" ||
    lowered === "consumers" ||
    lowered === "organizations"
  ) {
    return lowered;
  }
  if (UUID_PATTERN.test(trimmed)) {
    return trimmed;
  }
  return undefined;
}

export function isValidMicrosoftTenantId(value: string): boolean {
  return normalizeMicrosoftTenantId(value) !== undefined;
}

/**
 * Whether a Microsoft Entra tenant selector permits personal Outlook / Hotmail
 * Microsoft accounts (`common` or `consumers`).
 */
export function supportsPersonalMicrosoftAccounts(tenantId: string): boolean {
  const normalized = normalizeMicrosoftTenantId(tenantId)?.toLowerCase();
  return (
    normalized === "common" ||
    normalized === "consumers" ||
    normalized === MICROSOFT_MSA_CONSUMER_TENANT_ID
  );
}

/**
 * Whether a Microsoft Entra tenant selector targets personal Microsoft accounts
 * exclusively (where organisational SharePoint Online is unavailable).
 */
export function isConsumersOnlyMicrosoftTenant(tenantId: string): boolean {
  const normalized = normalizeMicrosoftTenantId(tenantId)?.toLowerCase();
  return (
    normalized === "consumers" ||
    normalized === MICROSOFT_MSA_CONSUMER_TENANT_ID
  );
}

/**
 * Reads Microsoft OAuth configuration from environment variables.
 * When `TEYRIN_MICROSOFT_CLIENT_ID` is set without an explicit tenant ID,
 * defaults to `"common"` so both personal Outlook/Hotmail accounts and
 * work/school Entra accounts can sign in.
 */
export function resolveMicrosoftEnvConfiguration(
  environment: NodeJS.ProcessEnv = process.env,
): { readonly clientId: string; readonly tenantId: string } | undefined {
  const clientId = environment["TEYRIN_MICROSOFT_CLIENT_ID"]?.trim();
  if (!clientId || !UUID_PATTERN.test(clientId)) return undefined;
  const rawTenant =
    nonBlankEnv(environment[MICROSOFT_TENANT_ID_ENV_VAR]) ??
    nonBlankEnv(environment[MICROSOFT_TENANT_MODE_ENV_VAR]);
  if (rawTenant === undefined) {
    return { clientId, tenantId: DEFAULT_MICROSOFT_TENANT_MODE };
  }
  const tenantId = normalizeMicrosoftTenantId(rawTenant);
  if (!tenantId) return undefined;
  return { clientId, tenantId };
}

/** A deployment override must never silently fall back to a different app. */
export function resolveMicrosoftDesktopConfiguration(
  saved: { readonly clientId: string; readonly tenantId: string } | undefined,
  environment: NodeJS.ProcessEnv = process.env,
) {
  if (saved) return { ...saved, source: "custom" as const };
  if (
    [
      "TEYRIN_MICROSOFT_CLIENT_ID",
      MICROSOFT_TENANT_ID_ENV_VAR,
      MICROSOFT_TENANT_MODE_ENV_VAR,
    ].some((key) => nonBlankEnv(environment[key]))
  ) {
    const config = resolveMicrosoftEnvConfiguration(environment);
    return config ? { ...config, source: "env" as const } : undefined;
  }
  const clientId = REGISTERED_CLIENT_IDS.microsoft;
  if (!clientId || !UUID_PATTERN.test(clientId)) return undefined;
  return { clientId, source: "builtin" as const, tenantId: "organizations" };
}

/**
 * Resolves the effective Entra tenant authority for a Microsoft sign-in flow,
 * allowing an optional per-sign-in `common` / `consumers` / `organizations`
 * mode override while preserving configured work/school tenants by default.
 */
export function resolveMicrosoftSignInTenant(
  configuredTenantId: string,
  overrideMode?: MicrosoftTenantModeV1,
): string {
  if (overrideMode !== undefined) {
    const normalizedOverride = normalizeMicrosoftTenantId(overrideMode);
    if (
      normalizedOverride !== "common" &&
      normalizedOverride !== "consumers" &&
      normalizedOverride !== "organizations"
    ) {
      throw new TypeError(
        "Microsoft tenant mode must be 'common', 'consumers', or 'organizations'.",
      );
    }
    return normalizedOverride;
  }
  const normalized = normalizeMicrosoftTenantId(configuredTenantId);
  if (!normalized) {
    throw new TypeError(
      "Microsoft Tenant ID must be a UUID or 'common' / 'organizations' / 'consumers'.",
    );
  }
  return normalized;
}

function nonBlankEnv(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * Public client identifiers for applications Teyrin has registered.
 *
 * These are not secrets. A public OAuth client is defined by having no secret,
 * which is why the device flow and PKCE exist, so the identifier ships with the
 * application exactly as it does for any desktop app offering browser sign-in.
 * The environment still wins, so a fork or a test build can use its own.
 */
const REGISTERED_CLIENT_IDS: Readonly<
  Partial<Record<ConnectorProviderV1, string>>
> = {
  // Teyrin Desktop, a GitHub App rather than an OAuth App. Repository access
  // is controlled by its installation, not by a scope on this identifier, so
  // the value is public by design. See ADR 0034.
  github: "Iv23lilyK773Mt4WDLgW",
  // Teyrin Desktop in Google Cloud: an installed public client. It has no
  // client secret; the loopback authorisation-code flow is protected by PKCE.
  google:
    "783903680599-a9iptv0olfstc4vml78sjfdt4o54hiqe.apps.googleusercontent.com",
  // Teyrin Desktop in Entra ID: a public client with no secret, registered for
  // any organisational directory so a person signs in with their own work or
  // school account rather than registering an application of their own first.
  // Authorisation is PKCE on a loopback redirect, so the identifier is public
  // exactly as the GitHub one is.
  microsoft: "aebb4ecb-bfd0-475b-bf96-cb3f31c2aa2b",
};

/**
 * Where a person installs the app on their own account.
 *
 * Public and fixed: it names the app, not the user, and the choice of which
 * repositories to share is made on GitHub's screen rather than in Teyrin.
 */
export const GITHUB_APP_INSTALL_URL =
  "https://github.com/apps/teyrin-desktop/installations/new";

const PENDING_REGISTRATION =
  "Teyrin has not registered an application with this provider yet, so browser sign-in is not available. Connecting with a token still works.";

export function connectorSignIn(
  provider: ConnectorProviderV1,
  environment: NodeJS.ProcessEnv = process.env,
): ConnectorSignInV1 {
  if (provider === "microsoft") return { kind: "browser" };
  if (provider === "notion") return { kind: "dynamic" };

  const variable = CLIENT_ID_VARIABLES[provider];
  const clientId =
    (variable ? environment[variable]?.trim() : undefined) ||
    REGISTERED_CLIENT_IDS[provider];
  if (!clientId) {
    return { kind: "token", reason: PENDING_REGISTRATION };
  }
  if (!/^[A-Za-z0-9._:-]{1,256}$/.test(clientId)) {
    return {
      kind: "unavailable",
      reason:
        "The configured client identifier for this provider is not a usable value.",
    };
  }
  // GitHub's device flow is the right browser sign-in for a desktop app: the
  // user authorises in a browser they already trust, and no secret is needed.
  if (provider === "github") return { clientId, kind: "device" };
  return { clientId, kind: "browser" };
}

/** The providers a build can currently sign into through a browser. */
export function browserSignInProviders(
  environment: NodeJS.ProcessEnv = process.env,
): readonly ConnectorProviderV1[] {
  return (
    [
      "cloudflare",
      "github",
      "google",
      "microsoft",
      "notion",
      "sentry",
      "supabase",
    ] as const
  ).filter((provider) => {
    const method = connectorSignIn(provider, environment).kind;
    return method === "browser" || method === "device" || method === "dynamic";
  });
}
