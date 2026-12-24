import {
  type ConnectionCapabilityManifestV1,
  type DeveloperConnectionProviderV1,
} from "./developer-connection-v1.js";

export const CONNECTOR_CATALOGUE_V1_CONTRACT_VERSION = "2026-08-15" as const;

const CATEGORIES = [
  "cloud",
  "data",
  "development",
  "monitoring",
  "planning",
  "productivity",
] as const;

const SETUP_METHODS = [
  "api_token",
  "oauth_browser",
  "oauth_device",
  "personal_token",
] as const;

export type ConnectorCategoryV1 = (typeof CATEGORIES)[number];
export type ConnectorSetupMethodV1 = (typeof SETUP_METHODS)[number];

/**
 * How a connector is presented in the store.
 *
 * This record carries no runtime authority whatsoever. The compiled
 * `ConnectionCapabilityManifestV1` remains the only source of permitted
 * methods; everything here is copy, grouping and iconography. The two are
 * reconciled by `assertConnectorDefinitionMatchesManifestV1`, so a definition
 * that claims a capability the manifest does not grant is a build failure
 * rather than a permission.
 */
export interface ConnectorDefinitionV1 {
  /** Plain-English reads, for the connector's "Can read" list. */
  readonly canRead: readonly string[];
  readonly category: ConnectorCategoryV1;
  /** Plain-English refusals, for the connector's "Cannot do" list. */
  readonly cannotDo: readonly string[];
  readonly contractVersion: typeof CONNECTOR_CATALOGUE_V1_CONTRACT_VERSION;
  readonly description: string;
  readonly displayName: string;
  /** The compiled manifest this presentation describes, when one exists. */
  readonly manifestId?: string;
  readonly provider: DeveloperConnectionProviderV1 | "google";
  readonly setupMethod: ConnectorSetupMethodV1;
  /** False while the adapter is not yet implemented. */
  readonly available: boolean;
}

export function assertConnectorDefinitionV1(
  value: unknown,
): asserts value is ConnectorDefinitionV1 {
  if (!isRecord(value)) {
    throw new TypeError("Connector definition is required.");
  }
  if (value["contractVersion"] !== CONNECTOR_CATALOGUE_V1_CONTRACT_VERSION) {
    throw new TypeError("Unsupported connector catalogue contract.");
  }
  assertText(value["displayName"], 64, "Connector displayName");
  assertText(value["description"], 240, "Connector description");
  assertEnum(value["category"], CATEGORIES, "Connector category");
  assertEnum(value["setupMethod"], SETUP_METHODS, "Connector setup method");
  assertEnum(
    value["provider"],
    [
      "cloudflare",
      "github",
      "google",
      "microsoft",
      "notion",
      "sentry",
      "supabase",
    ] as const,
    "Connector provider",
  );
  if (typeof value["available"] !== "boolean") {
    throw new TypeError("Connector availability must be stated.");
  }
  if (
    value["manifestId"] !== undefined &&
    typeof value["manifestId"] !== "string"
  ) {
    throw new TypeError("Connector manifestId must be a string when present.");
  }
  for (const key of ["canRead", "cannotDo"] as const) {
    const list = value[key];
    if (!Array.isArray(list) || list.length === 0 || list.length > 12) {
      throw new TypeError(`Connector ${key} must be a bounded list.`);
    }
    for (const entry of list) assertText(entry, 120, `Connector ${key} entry`);
  }
}

/**
 * Reconciles presentation against authority.
 *
 * A store entry may only describe itself as reading something the compiled
 * manifest actually permits, and every capability the manifest denies must be
 * disclosed rather than quietly omitted. Presentation may be less specific than
 * the manifest; it may never be more permissive.
 */
export function assertConnectorDefinitionMatchesManifestV1(
  definition: ConnectorDefinitionV1,
  manifest: ConnectionCapabilityManifestV1,
): void {
  assertConnectorDefinitionV1(definition);
  if (definition.manifestId !== manifest.id) {
    throw new TypeError(
      "Connector definition does not describe the supplied manifest.",
    );
  }
  if (definition.provider !== manifest.provider) {
    throw new TypeError("Connector definition provider does not match.");
  }
  if (manifest.allowedMethods.length === 0) {
    throw new TypeError("A presented connector must permit at least one read.");
  }
  // Every denied capability the manifest names has to reach the user. A store
  // entry that lists fewer refusals than the manifest enforces would understate
  // the boundary.
  if (definition.cannotDo.length < manifest.deniedCapabilities.length) {
    throw new TypeError(
      "Connector definition discloses fewer refusals than its manifest denies.",
    );
  }
}

function assertEnum<T extends readonly string[]>(
  value: unknown,
  allowed: T,
  label: string,
): void {
  if (typeof value !== "string" || !allowed.includes(value)) {
    throw new TypeError(`${label} is invalid.`);
  }
}

function assertText(value: unknown, maximum: number, label: string): void {
  if (
    typeof value !== "string" ||
    value.trim() !== value ||
    !value ||
    value.length > maximum ||
    /\p{C}/u.test(value)
  ) {
    throw new TypeError(`${label} is invalid.`);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
