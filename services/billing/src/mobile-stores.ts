/**
 * Direct mobile in-app subscription verification (Phase S2.5):
 * - Apple StoreKit 2 JWS verification (ES256 + x5c chain pinned to Apple Root CA - G3)
 * - Apple App Store Server Notifications V2 + optional Consumption Information API
 * - Google Play Billing Android Publisher v3 (`subscriptionsv2.get` + `:acknowledge`)
 * - Google Play Real-Time Developer Notifications (RTDN) & Voided Purchases
 *
 * No RevenueCat or third-party billing SDK: zero extra fee, zero cross-app
 * tracking, and instant revocation on refund/chargeback.
 */

import {
  createHash,
  createPrivateKey,
  createPublicKey,
  createSign,
  timingSafeEqual,
  verify as cryptoVerify,
  X509Certificate,
} from "node:crypto";

import type { PaidPlanIdV1 } from "@teyrin/licensing";

export interface MobileStoreProductSpecV1 {
  readonly displayName: string;
  readonly interval: "monthly";
  readonly monthlyMinorGbp: number;
  readonly plan: PaidPlanIdV1;
  readonly productId: string;
  readonly rank: number;
}

/**
 * Canonical mobile in-app subscription SKUs priced to absorb the 15% Apple Small
 * Business Program / Google Play reduced subscription fee so net revenue matches
 * direct web checkout (£7 / £12 / £30).
 */
export const MOBILE_STORE_PRODUCTS: readonly MobileStoreProductSpecV1[] = [
  {
    displayName: "Cloud Sync",
    interval: "monthly",
    monthlyMinorGbp: 799,
    plan: "cloud_sync",
    productId: "com.teyrin.sub.cloud_sync.monthly",
    rank: 1,
  },
  {
    displayName: "Plus",
    interval: "monthly",
    monthlyMinorGbp: 1399,
    plan: "professional",
    productId: "com.teyrin.sub.plus.monthly",
    rank: 2,
  },
  {
    displayName: "Pro",
    interval: "monthly",
    monthlyMinorGbp: 3499,
    plan: "pro",
    productId: "com.teyrin.sub.pro.monthly",
    rank: 3,
  },
] as const;

export function findMobileStoreProduct(
  productId: string,
): MobileStoreProductSpecV1 | undefined {
  const clean = productId.trim();
  return MOBILE_STORE_PRODUCTS.find((p) => p.productId === clean);
}

export function planRank(plan: PaidPlanIdV1): number {
  switch (plan) {
    case "cloud_sync":
      return 1;
    case "professional":
      return 2;
    case "pro":
      return 3;
    case "business":
      return 4;
  }
}

/**
 * Official Apple Root CA - G3 SHA-256 certificate fingerprint (lowercase hex).
 * All Apple StoreKit 2 & App Store Server Notifications V2 `x5c` chains anchor
 * directly to Apple Root CA - G3.
 */
export const APPLE_ROOT_CA_G3_SHA256 =
  "63343abfb89a6a03ebb57e9b3f5fa7be7c4f5c756f3017b3a8c488c3653e9179";

/** Required Apple App Store leaf marker extension OID in StoreKit 2 / ASN v2 x5c chains. */
export const APPLE_LEAF_EXTENSION_OID = "1.2.840.113635.100.6.11.1";

/** Required Apple WWDR intermediate marker extension OID in StoreKit 2 / ASN v2 x5c chains. */
export const APPLE_INTERMEDIATE_EXTENSION_OID = "1.2.840.113635.100.6.2.1";

/** Official Google OAuth2 / OIDC JWKS endpoint for verifying Pub/Sub push JWTs. */
export const GOOGLE_OAUTH2_CERTS_URL =
  "https://www.googleapis.com/oauth2/v3/certs";

/** Capped monthly allowance (micro-USD, $0.25) for Apple Sandbox / App Review subscriptions. */
export const SANDBOX_STORE_ALLOWANCE_MICRO_USD = 250_000;

export const DEFAULT_MOBILE_BUNDLE_ID = "com.teyrin.companion";

export interface AppleStoreConfigV1 {
  /**
   * Whether Sandbox-environment StoreKit transactions are accepted.
   * Defaults to `true` even in live mode so Apple App Review & TestFlight succeed
   * (with sandbox purchases strictly capped and isolated from paid revenue).
   */
  readonly allowSandbox?: boolean;
  /** Optional App Store Server API credentials for Consumption Information API. */
  readonly apiIssuerId?: string;
  readonly apiKeyId?: string;
  readonly apiPrivateKeyPem?: string;
  readonly bundleId?: string;
  /** Additional or replacement pinned root CA SHA-256 fingerprints (for unit tests). */
  readonly trustedRootFingerprints?: readonly string[];
}

export interface GooglePlayConfigV1 {
  readonly allowSandbox?: boolean;
  readonly packageName?: string;
  /** Expected `aud` claim on Google Pub/Sub OIDC push JWTs (defaults to webhook URL). */
  readonly pubsubAudience?: string;
  /** Optional JWKS endpoint override for Google OIDC verification (defaults to Google's certs URL). */
  readonly pubsubJwksUrl?: string;
  /** Expected service account email on Google Pub/Sub OIDC push JWTs (defaults to serviceAccountEmail). */
  readonly pubsubServiceAccountEmail?: string;
  /** Service account client_email from Google Cloud IAM with Android Publisher access. */
  readonly serviceAccountEmail?: string;
  /** Service account RSA PKCS#8 private key PEM. */
  readonly serviceAccountPrivateKeyPem?: string;
  /** Optional shared secret fallback validated on `?token=`, `X-Teyrin-Webhook-Secret`, or `Authorization: Bearer`. */
  readonly webhookSecret?: string;
}

export interface MobileStoresConfigV1 {
  readonly apple?: AppleStoreConfigV1;
  readonly google?: GooglePlayConfigV1;
}

export interface VerifiedAppleTransactionV1 {
  readonly appAccountToken?: string;
  readonly bundleId: string;
  readonly environment: "production" | "sandbox";
  readonly expiresDate: number;
  readonly originalTransactionId: string;
  readonly plan: PaidPlanIdV1;
  readonly productId: string;
  readonly purchaseDate: number;
  readonly revocationDate?: number;
  readonly signedDate?: number;
  readonly subscriptionId: string;
  readonly transactionId: string;
}

export interface VerifiedAppleNotificationV1 {
  readonly environment: "production" | "sandbox";
  readonly notificationType: string;
  readonly notificationUUID: string;
  readonly signedDate: number;
  readonly subtype?: string;
  readonly transaction?: VerifiedAppleTransactionV1;
}

export interface VerifiedGoogleSubscriptionV1 {
  readonly acknowledged: boolean;
  readonly appAccountToken?: string;
  readonly environment: "production" | "sandbox";
  readonly expiryTimeMs: number;
  readonly externalId: string;
  readonly linkedExternalId?: string;
  readonly linkedPurchaseToken?: string;
  readonly orderId?: string;
  readonly plan: PaidPlanIdV1;
  readonly productId: string;
  readonly status: "active" | "canceled" | "on_hold" | "past_due" | "paused";
  readonly subscriptionId: string;
  readonly subscriptionState: string;
}

export interface GoogleJwkV1 {
  readonly alg?: string;
  readonly e?: string;
  readonly kid?: string;
  readonly kty?: string;
  readonly n?: string;
  readonly use?: string;
}

export interface GoogleJwksCache {
  expiresAt: number;
  keys: readonly GoogleJwkV1[];
}

function normalizeFingerprint(raw: string): string {
  return raw.replaceAll(":", "").trim().toLowerCase();
}

function decodeBase64Url(segment: string): Buffer {
  if (!/^[A-Za-z0-9_-]+$/u.test(segment)) {
    throw new Error("Invalid base64url segment.");
  }
  const padded = segment + "=".repeat((4 - (segment.length % 4)) % 4);
  return Buffer.from(
    padded.replaceAll("-", "+").replaceAll("_", "/"),
    "base64",
  );
}

function encodeBase64Url(input: Buffer | string): string {
  const buf = typeof input === "string" ? Buffer.from(input, "utf8") : input;
  return buf
    .toString("base64")
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/u, "");
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

export function appleSubscriptionId(
  originalTransactionId: string,
  environment: "production" | "sandbox" = "production",
): string {
  const prefix = environment === "sandbox" ? "apple_sandbox_" : "apple_";
  const clean = originalTransactionId.replace(/[^a-zA-Z0-9_-]/gu, "");
  if (clean.length >= 1 && clean.length <= 64) {
    return `${prefix}${clean}`;
  }
  return `${prefix}${sha256Hex(originalTransactionId).slice(0, 32)}`;
}

export function appleStoreExternalId(
  originalTransactionId: string,
  environment: "production" | "sandbox",
): string {
  return environment === "sandbox"
    ? `sandbox:${originalTransactionId}`
    : originalTransactionId;
}

export function googleSubscriptionId(purchaseToken: string): string {
  return `google_${sha256Hex(purchaseToken).slice(0, 32)}`;
}

interface DerElement {
  readonly contentEnd: number;
  readonly contentStart: number;
  readonly nextOffset: number;
  readonly tag: number;
}

function readDerElement(
  buf: Buffer,
  offset: number,
  limit: number,
): DerElement {
  if (offset + 2 > limit) {
    throw new Error("Truncated DER element header.");
  }
  const tag = buf[offset]!;
  // Reject multi-byte high-tag-number form (unused in standard X.509 headers).
  if ((tag & 0x1f) === 0x1f) {
    throw new Error("Unsupported DER high-tag-number encoding.");
  }
  const lenByte = buf[offset + 1]!;
  let length = 0;
  let contentStart = offset + 2;
  if ((lenByte & 0x80) === 0) {
    length = lenByte;
  } else {
    const count = lenByte & 0x7f;
    if (count === 0 || count > 4 || offset + 2 + count > limit) {
      throw new Error("Invalid DER length encoding.");
    }
    // Enforce minimal DER length encoding (no leading zero length octets).
    if (buf[offset + 2]! === 0) {
      throw new Error("Non-canonical DER length encoding.");
    }
    for (let i = 0; i < count; i += 1) {
      length = (length << 8) | buf[offset + 2 + i]!;
    }
    if (length < 128) {
      throw new Error("Non-canonical long-form DER length.");
    }
    contentStart = offset + 2 + count;
  }
  const contentEnd = contentStart + length;
  if (contentEnd > limit) {
    throw new Error("DER element exceeds container bounds.");
  }
  return { contentEnd, contentStart, nextOffset: contentEnd, tag };
}

function decodeDerOid(buf: Buffer, start: number, end: number): string {
  if (start >= end) {
    throw new Error("Empty DER OBJECT IDENTIFIER.");
  }
  const subIds: number[] = [];
  let cursor = start;
  while (cursor < end) {
    let value = 0;
    let firstArcByte = true;
    for (;;) {
      if (cursor >= end) {
        throw new Error("Truncated DER OID arc.");
      }
      const byte = buf[cursor]!;
      cursor += 1;
      // DER requires minimal base-128 representation: first byte cannot be 0x80.
      if (firstArcByte && byte === 0x80) {
        throw new Error("Non-canonical DER OID arc.");
      }
      firstArcByte = false;
      value = value * 128 + (byte & 0x7f);
      if (!Number.isSafeInteger(value)) {
        throw new Error("DER OID arc overflow.");
      }
      if ((byte & 0x80) === 0) break;
    }
    subIds.push(value);
  }
  const first = subIds[0]!;
  const arcs: number[] =
    first < 40
      ? [0, first, ...subIds.slice(1)]
      : first < 80
        ? [1, first - 40, ...subIds.slice(1)]
        : [2, first - 80, ...subIds.slice(1)];
  return arcs.join(".");
}

/**
 * Strictly parses an X.509 v3 DER certificate's TBSCertificate `[3] EXPLICIT`
 * Extensions sequence and returns all declared extension OIDs.
 * Never scans raw certificate bytes (so OID bytes in Subject/SAN cannot spoof extensions).
 */
export function extractX509ExtensionOids(der: Buffer): ReadonlySet<string> {
  const certSeq = readDerElement(der, 0, der.length);
  if (certSeq.tag !== 0x30 || certSeq.nextOffset !== der.length) {
    throw new Error("Malformed X.509 DER Certificate envelope.");
  }
  const tbs = readDerElement(der, certSeq.contentStart, certSeq.contentEnd);
  if (tbs.tag !== 0x30) {
    throw new Error("Malformed X.509 DER TBSCertificate.");
  }

  let cursor = tbs.contentStart;
  const end = tbs.contentEnd;

  // Version MUST be explicit [0] INTEGER 2 (X.509 v3) to carry extensions.
  const versionWrap = readDerElement(der, cursor, end);
  if (versionWrap.tag !== 0xa0) {
    return new Set();
  }
  const versionInt = readDerElement(
    der,
    versionWrap.contentStart,
    versionWrap.contentEnd,
  );
  if (
    versionInt.tag !== 0x02 ||
    versionInt.nextOffset !== versionWrap.contentEnd ||
    versionInt.contentEnd - versionInt.contentStart !== 1 ||
    der[versionInt.contentStart] !== 2
  ) {
    return new Set();
  }
  cursor = versionWrap.nextOffset;

  // Required TBSCertificate fields before extensions:
  // serialNumber (0x02), signature (0x30), issuer (0x30),
  // validity (0x30), subject (0x30), subjectPublicKeyInfo (0x30).
  const expectedTags = [0x02, 0x30, 0x30, 0x30, 0x30, 0x30] as const;
  for (const expectedTag of expectedTags) {
    const field = readDerElement(der, cursor, end);
    if (field.tag !== expectedTag) {
      throw new Error("Unexpected X.509 TBSCertificate field structure.");
    }
    cursor = field.nextOffset;
  }

  // Optional issuerUniqueID [1] (0x81) and subjectUniqueID [2] (0x82).
  if (cursor < end && der[cursor] === 0x81) {
    cursor = readDerElement(der, cursor, end).nextOffset;
  }
  if (cursor < end && der[cursor] === 0x82) {
    cursor = readDerElement(der, cursor, end).nextOffset;
  }

  if (cursor === end) {
    return new Set();
  }

  // [3] EXPLICIT Extensions ::= SEQUENCE OF Extension
  const extWrap = readDerElement(der, cursor, end);
  if (extWrap.tag !== 0xa3 || extWrap.nextOffset !== end) {
    throw new Error("Malformed X.509 extensions container.");
  }
  const extSeq = readDerElement(der, extWrap.contentStart, extWrap.contentEnd);
  if (extSeq.tag !== 0x30 || extSeq.nextOffset !== extWrap.contentEnd) {
    throw new Error("Malformed X.509 Extensions SEQUENCE.");
  }

  const oids = new Set<string>();
  let extCursor = extSeq.contentStart;
  while (extCursor < extSeq.contentEnd) {
    const ext = readDerElement(der, extCursor, extSeq.contentEnd);
    if (ext.tag !== 0x30) {
      throw new Error("Malformed X.509 Extension element.");
    }
    const oidEl = readDerElement(der, ext.contentStart, ext.contentEnd);
    if (oidEl.tag !== 0x06) {
      throw new Error("X.509 Extension missing extnID OID.");
    }
    const oid = decodeDerOid(der, oidEl.contentStart, oidEl.contentEnd);
    let innerCursor = oidEl.nextOffset;
    // Optional critical BOOLEAN (0x01)
    if (innerCursor < ext.contentEnd && der[innerCursor] === 0x01) {
      innerCursor = readDerElement(der, innerCursor, ext.contentEnd).nextOffset;
    }
    // Required extnValue OCTET STRING (0x04)
    const valEl = readDerElement(der, innerCursor, ext.contentEnd);
    if (valEl.tag !== 0x04 || valEl.nextOffset !== ext.contentEnd) {
      throw new Error("Malformed X.509 Extension value.");
    }
    oids.add(oid);
    extCursor = ext.nextOffset;
  }
  return oids;
}

/**
 * Verifies a compact ES256 JWS signed with an `x5c` certificate chain
 * following Apple's App Store Server Library verification rules:
 * - Strictly 3 X.509 v3 certificates: `[leaf, intermediate, root]`
 * - Validity window check on all 3 certificates
 * - CA constraints: `!leaf.ca`, `intermediate.ca === true`, `root.ca === true`
 * - Issuer & cryptographic chain verification: `leaf -> intermediate -> root`
 * - Apple OID extensions verified via strict DER extension parsing:
 *   `1.2.840.113635.100.6.11.1` on leaf and `1.2.840.113635.100.6.2.1` on intermediate
 * - Root pinned to Apple Root CA - G3 SHA-256 fingerprint
 * - ES256 signature verified with leaf public key
 */
export function verifyAppleSignedJws<T extends Record<string, unknown>>(
  compactJws: string,
  options: {
    readonly nowMs: number;
    readonly trustedRootFingerprints?: readonly string[];
  },
): T {
  if (typeof compactJws !== "string" || compactJws.length > 65_536) {
    throw new Error("Invalid Apple signed JWS payload.");
  }
  const parts = compactJws.trim().split(".");
  if (parts.length !== 3) {
    throw new Error("Malformed Apple JWS structure.");
  }
  const [headerB64, payloadB64, sigB64] = parts as [string, string, string];
  const header = JSON.parse(decodeBase64Url(headerB64).toString("utf8")) as {
    readonly alg?: unknown;
    readonly x5c?: unknown;
  };
  if (header.alg !== "ES256") {
    throw new Error("Unsupported Apple JWS signing algorithm.");
  }
  if (
    !Array.isArray(header.x5c) ||
    header.x5c.length !== 3 ||
    !header.x5c.every(
      (c): c is string => typeof c === "string" && c.length > 32,
    )
  ) {
    throw new Error(
      "Apple x5c certificate chain must contain exactly 3 certificates.",
    );
  }

  const [leafCert, intermediateCert, rootCert] = header.x5c.map((derB64) => {
    const der = Buffer.from(derB64, "base64");
    return new X509Certificate(der);
  }) as [X509Certificate, X509Certificate, X509Certificate];

  // Verify validity window for every certificate in the chain.
  for (const cert of [leafCert, intermediateCert, rootCert]) {
    const fromMs = Date.parse(cert.validFrom);
    const toMs = Date.parse(cert.validTo);
    if (
      !Number.isFinite(fromMs) ||
      !Number.isFinite(toMs) ||
      options.nowMs < fromMs ||
      options.nowMs > toMs
    ) {
      throw new Error(
        "Apple certificate in x5c chain is outside its validity window.",
      );
    }
  }

  // Enforce CA constraints per Apple App Store Server Library rules.
  if (leafCert.ca) {
    throw new Error("Apple x5c leaf certificate must not be a CA.");
  }
  if (!intermediateCert.ca) {
    throw new Error("Apple x5c intermediate certificate must be a CA.");
  }
  if (!rootCert.ca) {
    throw new Error("Apple x5c root certificate must be a CA.");
  }

  // Verify issuer/subject linkage AND cryptographic signatures across all 3 certs.
  if (
    !leafCert.checkIssued(intermediateCert) ||
    !leafCert.verify(intermediateCert.publicKey)
  ) {
    throw new Error(
      "Apple x5c leaf certificate was not issued by the intermediate certificate.",
    );
  }
  if (
    !intermediateCert.checkIssued(rootCert) ||
    !intermediateCert.verify(rootCert.publicKey)
  ) {
    throw new Error(
      "Apple x5c intermediate certificate was not issued by the root certificate.",
    );
  }
  if (!rootCert.checkIssued(rootCert) || !rootCert.verify(rootCert.publicKey)) {
    throw new Error("Apple x5c root certificate is not self-signed.");
  }

  // Verify Apple-specific X.509 v3 OID extensions from parsed DER extensions.
  const leafOids = extractX509ExtensionOids(leafCert.raw);
  if (!leafOids.has(APPLE_LEAF_EXTENSION_OID)) {
    throw new Error(
      "Apple x5c leaf certificate is missing required Apple App Store OID extension.",
    );
  }
  const intermediateOids = extractX509ExtensionOids(intermediateCert.raw);
  if (!intermediateOids.has(APPLE_INTERMEDIATE_EXTENSION_OID)) {
    throw new Error(
      "Apple x5c intermediate certificate is missing required Apple WWDR OID extension.",
    );
  }

  // Pin root certificate against trusted Apple Root CA SHA-256 fingerprint(s).
  const trusted = new Set(
    (options.trustedRootFingerprints &&
    options.trustedRootFingerprints.length > 0
      ? options.trustedRootFingerprints
      : [APPLE_ROOT_CA_G3_SHA256]
    ).map(normalizeFingerprint),
  );
  const rootFp = normalizeFingerprint(rootCert.fingerprint256);
  if (!trusted.has(rootFp)) {
    throw new Error(
      "Apple x5c chain does not anchor to a trusted Apple Root CA.",
    );
  }

  // Verify ES256 signature over `<header>.<payload>` using leaf cert's public key.
  const signingInput = Buffer.from(`${headerB64}.${payloadB64}`, "ascii");
  const signature = decodeBase64Url(sigB64);
  if (signature.length !== 64) {
    throw new Error("Invalid ES256 signature length.");
  }
  const ok = cryptoVerify(
    "sha256",
    signingInput,
    { dsaEncoding: "ieee-p1363", key: leafCert.publicKey },
    signature,
  );
  if (!ok) {
    throw new Error("Apple JWS cryptographic signature is invalid.");
  }

  const payload = JSON.parse(decodeBase64Url(payloadB64).toString("utf8"));
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new Error("Apple JWS payload must be a JSON object.");
  }
  return payload as T;
}

function parseAppleEnvironment(raw: unknown): "production" | "sandbox" {
  if (raw === undefined || raw === null) return "production";
  if (typeof raw !== "string") {
    throw new Error("Invalid App Store environment value.");
  }
  const clean = raw.trim().toLowerCase();
  if (clean === "production") return "production";
  if (clean === "sandbox" || clean === "xcode") return "sandbox";
  throw new Error(`Unrecognised App Store environment: ${raw}`);
}

export function verifyAppleTransactionJws(
  signedTransactionInfo: string,
  config: AppleStoreConfigV1,
  nowMs: number,
): VerifiedAppleTransactionV1 {
  const payload = verifyAppleSignedJws<Record<string, unknown>>(
    signedTransactionInfo,
    {
      nowMs,
      ...(config.trustedRootFingerprints
        ? { trustedRootFingerprints: config.trustedRootFingerprints }
        : {}),
    },
  );
  const expectedBundleId = config.bundleId?.trim() || DEFAULT_MOBILE_BUNDLE_ID;
  const bundleId =
    typeof payload["bundleId"] === "string" ? payload["bundleId"].trim() : "";
  if (bundleId !== expectedBundleId) {
    throw new Error("App Store transaction belongs to a different bundle ID.");
  }

  const environment = parseAppleEnvironment(payload["environment"]);
  if (environment === "sandbox" && config.allowSandbox === false) {
    throw new Error(
      "Sandbox App Store transactions are not accepted in this configuration.",
    );
  }

  const productId =
    typeof payload["productId"] === "string" ? payload["productId"].trim() : "";
  const spec = findMobileStoreProduct(productId);
  if (!spec) {
    throw new Error(
      `Unrecognised App Store subscription product: ${productId}`,
    );
  }

  const originalTransactionId =
    typeof payload["originalTransactionId"] === "string"
      ? payload["originalTransactionId"].trim()
      : "";
  const transactionId =
    typeof payload["transactionId"] === "string"
      ? payload["transactionId"].trim()
      : originalTransactionId;
  if (!originalTransactionId) {
    throw new Error("Missing originalTransactionId in App Store transaction.");
  }

  const expiresDate =
    typeof payload["expiresDate"] === "number" &&
    Number.isFinite(payload["expiresDate"])
      ? payload["expiresDate"]
      : 0;
  const signedDate =
    typeof payload["signedDate"] === "number" &&
    Number.isFinite(payload["signedDate"])
      ? payload["signedDate"]
      : undefined;
  const purchaseDate =
    typeof payload["purchaseDate"] === "number" &&
    Number.isFinite(payload["purchaseDate"])
      ? payload["purchaseDate"]
      : (signedDate ?? 0);
  const revocationDate =
    typeof payload["revocationDate"] === "number" &&
    Number.isFinite(payload["revocationDate"])
      ? payload["revocationDate"]
      : undefined;
  const appAccountToken =
    typeof payload["appAccountToken"] === "string" &&
    payload["appAccountToken"].trim().length > 0 &&
    payload["appAccountToken"].trim().length <= 128
      ? payload["appAccountToken"].trim().toLowerCase()
      : undefined;

  return {
    ...(appAccountToken ? { appAccountToken } : {}),
    bundleId,
    environment,
    expiresDate,
    originalTransactionId,
    plan: spec.plan,
    productId: spec.productId,
    purchaseDate,
    ...(revocationDate !== undefined ? { revocationDate } : {}),
    ...(signedDate !== undefined ? { signedDate } : {}),
    subscriptionId: appleSubscriptionId(originalTransactionId, environment),
    transactionId,
  };
}

export function verifyAppleServerNotificationV2(
  signedPayload: string,
  config: AppleStoreConfigV1,
  nowMs: number,
): VerifiedAppleNotificationV1 {
  const outer = verifyAppleSignedJws<Record<string, unknown>>(signedPayload, {
    nowMs,
    ...(config.trustedRootFingerprints
      ? { trustedRootFingerprints: config.trustedRootFingerprints }
      : {}),
  });
  const notificationType =
    typeof outer["notificationType"] === "string"
      ? outer["notificationType"].trim()
      : "";
  const notificationUUID =
    typeof outer["notificationUUID"] === "string"
      ? outer["notificationUUID"].trim()
      : "";
  if (!notificationType || !notificationUUID) {
    throw new Error("Invalid App Store Server Notification V2 envelope.");
  }
  let subtype =
    typeof outer["subtype"] === "string" ? outer["subtype"].trim() : undefined;
  const data = outer["data"] as Record<string, unknown> | undefined;
  if (
    !subtype &&
    notificationType.toUpperCase() === "DID_CHANGE_RENEWAL_STATUS" &&
    typeof data?.["signedRenewalInfo"] === "string"
  ) {
    try {
      const renewalInfo = verifyAppleSignedJws<Record<string, unknown>>(
        data["signedRenewalInfo"],
        {
          nowMs,
          ...(config.trustedRootFingerprints
            ? { trustedRootFingerprints: config.trustedRootFingerprints }
            : {}),
        },
      );
      if (renewalInfo["autoRenewStatus"] === 1) {
        subtype = "AUTO_RENEW_ENABLED";
      } else if (renewalInfo["autoRenewStatus"] === 0) {
        subtype = "AUTO_RENEW_DISABLED";
      }
    } catch {
      // Optional fallback only when outer subtype was omitted.
    }
  }
  const environment = parseAppleEnvironment(data?.["environment"]);
  if (environment === "sandbox" && config.allowSandbox === false) {
    throw new Error("Sandbox App Store notification rejected.");
  }
  let transaction: VerifiedAppleTransactionV1 | undefined;
  if (typeof data?.["signedTransactionInfo"] === "string") {
    transaction = verifyAppleTransactionJws(
      data["signedTransactionInfo"],
      config,
      nowMs,
    );
    if (transaction.environment !== environment) {
      throw new Error(
        "App Store notification environment does not match signedTransactionInfo.",
      );
    }
  }
  const signedDate =
    typeof outer["signedDate"] === "number" &&
    Number.isFinite(outer["signedDate"])
      ? outer["signedDate"]
      : (transaction?.signedDate ?? transaction?.purchaseDate ?? 0);
  return {
    environment,
    notificationType,
    notificationUUID,
    signedDate,
    ...(subtype ? { subtype } : {}),
    ...(transaction ? { transaction } : {}),
  };
}

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

/**
 * Submits Apple App Store Server API Consumption Information on a
 * `CONSUMPTION_REQUEST` webhook, strictly gated by explicit owner consent and
 * reporting ONLY substantiated coarse account/usage fields (using Apple's `0`
 * = Undeclared for every unsubstantiated metric and zero prompt/chat content).
 */
export async function sendAppleConsumptionInformation(input: {
  readonly accountCreatedAtMs: number;
  readonly appAccountToken?: string;
  readonly config: AppleStoreConfigV1;
  readonly environment: "production" | "sandbox";
  readonly fetcher: typeof fetch;
  readonly nowMs: number;
  readonly transactionId: string;
  readonly usedAllowanceRatio: number;
}): Promise<boolean> {
  const { apiIssuerId, apiKeyId, apiPrivateKeyPem, bundleId } = input.config;
  if (!apiIssuerId || !apiKeyId || !apiPrivateKeyPem) return false;

  const iat = Math.floor(input.nowMs / 1_000);
  const headerB64 = encodeBase64Url(
    JSON.stringify({ alg: "ES256", kid: apiKeyId, typ: "JWT" }),
  );
  const payloadB64 = encodeBase64Url(
    JSON.stringify({
      aud: "appstoreconnect-v1",
      bid: bundleId?.trim() || DEFAULT_MOBILE_BUNDLE_ID,
      exp: iat + 300,
      iat,
      iss: apiIssuerId,
    }),
  );
  const signingInput = `${headerB64}.${payloadB64}`;
  const key = createPrivateKey(apiPrivateKeyPem);
  const signer = createSign("SHA256");
  signer.update(signingInput, "ascii");
  const sig = signer.sign({ dsaEncoding: "ieee-p1363", key });
  const jwt = `${signingInput}.${encodeBase64Url(sig)}`;

  const host =
    input.environment === "sandbox"
      ? "https://api.storekit-sandbox.itunes.apple.com"
      : "https://api.storekit.itunes.apple.com";
  const tenureDays = Math.max(
    0,
    Math.floor((input.nowMs - input.accountCreatedAtMs) / 86_400_000),
  );
  // Apple ConsumptionRequest accountTenure enum:
  // 1: 0-3d, 2: 3-10d, 3: 10-30d, 4: 30-90d, 5: 90-180d, 6: 180-365d, 7: >365d.
  const accountTenure =
    tenureDays <= 3
      ? 1
      : tenureDays <= 10
        ? 2
        : tenureDays <= 30
          ? 3
          : tenureDays <= 90
            ? 4
            : tenureDays <= 180
              ? 5
              : tenureDays <= 365
                ? 6
                : 7;
  const consumptionStatus =
    input.usedAllowanceRatio >= 0.85
      ? 3 // Fully consumed
      : input.usedAllowanceRatio > 0.05
        ? 2 // Partially consumed
        : 1; // Not consumed

  const body: Record<string, unknown> = {
    accountTenure,
    ...(input.appAccountToken && UUID_RE.test(input.appAccountToken)
      ? { appAccountToken: input.appAccountToken }
      : {}),
    consumptionStatus,
    customerConsented: true,
    deliveryStatus: 0,
    lifetimeDollarsPurchased: 0, // Undeclared (not tracked across Apple IDs)
    lifetimeDollarsRefunded: 0, // Undeclared (not tracked across Apple IDs)
    platform: 1,
    playTime: 0, // Undeclared (active screen/play time is not tracked)
    sampleContentProvided: false,
    userStatus: 0, // Undeclared
  };

  const res = await input.fetcher(
    `${host}/inApps/v1/transactions/consumption/${encodeURIComponent(input.transactionId)}`,
    {
      body: JSON.stringify(body),
      headers: {
        Authorization: `Bearer ${jwt}`,
        "Content-Type": "application/json",
      },
      method: "PUT",
      signal: AbortSignal.timeout(10_000),
    },
  );
  return res.ok;
}

/**
 * Exchanges a Google Cloud service-account RS256 JWT for an Android Publisher
 * OAuth2 access token.
 */
async function getGooglePublisherAccessToken(
  config: GooglePlayConfigV1,
  fetcher: typeof fetch,
  nowMs: number,
): Promise<string> {
  if (!config.serviceAccountEmail || !config.serviceAccountPrivateKeyPem) {
    throw new Error("Google Play Billing verification is not configured.");
  }
  const iat = Math.floor(nowMs / 1_000);
  const headerB64 = encodeBase64Url(
    JSON.stringify({ alg: "RS256", typ: "JWT" }),
  );
  const claimB64 = encodeBase64Url(
    JSON.stringify({
      aud: "https://oauth2.googleapis.com/token",
      exp: iat + 300,
      iat,
      iss: config.serviceAccountEmail,
      scope: "https://www.googleapis.com/auth/androidpublisher",
    }),
  );
  const signingInput = `${headerB64}.${claimB64}`;
  const signer = createSign("RSA-SHA256");
  signer.update(signingInput, "ascii");
  const sig = signer.sign(createPrivateKey(config.serviceAccountPrivateKeyPem));
  const assertion = `${signingInput}.${encodeBase64Url(sig)}`;

  const body = new URLSearchParams({
    assertion,
    grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
  }).toString();

  const res = await fetcher("https://oauth2.googleapis.com/token", {
    body,
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    method: "POST",
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) {
    throw new Error(`Google OAuth token exchange failed (${res.status}).`);
  }
  const json = (await res.json()) as { readonly access_token?: unknown };
  if (typeof json.access_token !== "string" || !json.access_token) {
    throw new Error("Google OAuth token response missing access_token.");
  }
  return json.access_token;
}

/**
 * Verifies a Google Play subscription purchase token via Android Publisher v3
 * (`subscriptionsv2.get`) and acknowledges pending active purchases so Google
 * never auto-refunds after 72 hours.
 */
export async function verifyGooglePlaySubscription(input: {
  readonly allowSandbox?: boolean;
  readonly config: GooglePlayConfigV1;
  readonly expectedProductId?: string;
  readonly fetcher: typeof fetch;
  readonly nowMs: number;
  readonly purchaseToken: string;
}): Promise<VerifiedGoogleSubscriptionV1> {
  const token = input.purchaseToken.trim();
  if (!token || token.length > 1_024) {
    throw new Error("Invalid Google Play purchase token.");
  }
  const packageName =
    input.config.packageName?.trim() || DEFAULT_MOBILE_BUNDLE_ID;
  const accessToken = await getGooglePublisherAccessToken(
    input.config,
    input.fetcher,
    input.nowMs,
  );

  const getUrl = `https://androidpublisher.googleapis.com/androidpublisher/v3/applications/${encodeURIComponent(packageName)}/purchases/subscriptionsv2/tokens/${encodeURIComponent(token)}`;
  const res = await input.fetcher(getUrl, {
    headers: { Authorization: `Bearer ${accessToken}` },
    method: "GET",
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) {
    throw new Error(`Google Play subscription lookup failed (${res.status}).`);
  }

  const data = (await res.json()) as {
    readonly acknowledgementState?: string;
    readonly externalAccountIdentifiers?: {
      readonly externalAccountId?: string;
      readonly obfuscatedExternalAccountId?: string;
    };
    readonly latestOrderId?: string;
    readonly lineItems?: readonly {
      readonly expiryTime?: string;
      readonly productId?: string;
    }[];
    readonly linkedPurchaseToken?: string;
    readonly subscriptionState?: string;
    readonly testPurchase?: Record<string, unknown>;
  };

  const isSandbox = Boolean(data.testPurchase);
  if (isSandbox && !input.allowSandbox) {
    throw new Error(
      "Google Play test purchases are not accepted in live mode.",
    );
  }

  const firstItem = data.lineItems?.[0];
  const productId = firstItem?.productId?.trim() ?? "";
  const spec = findMobileStoreProduct(productId);
  if (!spec) {
    throw new Error(
      `Unrecognised Google Play subscription product: ${productId}`,
    );
  }
  if (
    input.expectedProductId &&
    input.expectedProductId.trim() !== spec.productId
  ) {
    throw new Error("Google Play productId does not match verified purchase.");
  }

  const expiryTimeMs = firstItem?.expiryTime
    ? Date.parse(firstItem.expiryTime)
    : 0;
  if (!Number.isFinite(expiryTimeMs) || expiryTimeMs <= 0) {
    throw new Error("Google Play subscription response missing expiryTime.");
  }

  // Google Play distinguishes IN_GRACE_PERIOD (entitlement continues during payment retry)
  // from ON_HOLD (entitlement MUST be suspended immediately until payment recovers).
  const state = data.subscriptionState ?? "SUBSCRIPTION_STATE_UNSPECIFIED";
  let status: "active" | "canceled" | "on_hold" | "past_due" | "paused";
  if (state === "SUBSCRIPTION_STATE_ACTIVE") {
    status = "active";
  } else if (state === "SUBSCRIPTION_STATE_IN_GRACE_PERIOD") {
    status = "past_due";
  } else if (state === "SUBSCRIPTION_STATE_ON_HOLD") {
    status = "on_hold";
  } else if (state === "SUBSCRIPTION_STATE_PAUSED") {
    status = "paused";
  } else if (
    state === "SUBSCRIPTION_STATE_CANCELED" &&
    expiryTimeMs > input.nowMs
  ) {
    // Auto-renew turned off, but the subscriber still has paid time remaining.
    status = "active";
  } else {
    status = "canceled";
  }

  let acknowledged =
    data.acknowledgementState === "ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED";
  if (
    !acknowledged &&
    (state === "SUBSCRIPTION_STATE_ACTIVE" ||
      state === "SUBSCRIPTION_STATE_IN_GRACE_PERIOD")
  ) {
    const ackUrl = `https://androidpublisher.googleapis.com/androidpublisher/v3/applications/${encodeURIComponent(packageName)}/purchases/subscriptions/${encodeURIComponent(spec.productId)}/tokens/${encodeURIComponent(token)}:acknowledge`;
    const ackRes = await input.fetcher(ackUrl, {
      body: JSON.stringify({}),
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json",
      },
      method: "POST",
      signal: AbortSignal.timeout(10_000),
    });
    if (ackRes.ok) acknowledged = true;
  }

  const externalId = sha256Hex(token);
  const linkedPurchaseToken =
    typeof data.linkedPurchaseToken === "string" &&
    data.linkedPurchaseToken.trim().length > 0 &&
    data.linkedPurchaseToken.trim().length <= 1_024
      ? data.linkedPurchaseToken.trim()
      : undefined;
  const linkedExternalId = linkedPurchaseToken
    ? sha256Hex(linkedPurchaseToken)
    : undefined;
  const rawAccountId =
    data.externalAccountIdentifiers?.obfuscatedExternalAccountId ??
    data.externalAccountIdentifiers?.externalAccountId;
  const appAccountToken =
    typeof rawAccountId === "string" &&
    rawAccountId.trim().length > 0 &&
    rawAccountId.trim().length <= 128
      ? rawAccountId.trim().toLowerCase()
      : undefined;

  return {
    acknowledged,
    ...(appAccountToken ? { appAccountToken } : {}),
    environment: isSandbox ? "sandbox" : "production",
    expiryTimeMs,
    externalId,
    ...(linkedExternalId ? { linkedExternalId } : {}),
    ...(linkedPurchaseToken ? { linkedPurchaseToken } : {}),
    ...(typeof data.latestOrderId === "string"
      ? { orderId: data.latestOrderId }
      : {}),
    plan: spec.plan,
    productId: spec.productId,
    status,
    subscriptionId: googleSubscriptionId(token),
    subscriptionState: state,
  };
}

export function isValidGoogleWebhookSecret(
  provided: string | null,
  expected: string | undefined,
): boolean {
  if (!provided || !expected) return false;
  const cleanProvided = provided.replace(/^Bearer\s+/iu, "").trim();
  const a = Buffer.from(cleanProvided, "utf8");
  const b = Buffer.from(expected.trim(), "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

const GOOGLE_JWKS_CACHE_TTL_MS = 5 * 60_000;

async function fetchGoogleJwks(
  jwksUrl: string,
  fetcher: typeof fetch,
): Promise<readonly GoogleJwkV1[]> {
  const res = await fetcher(jwksUrl, {
    headers: { Accept: "application/json" },
    method: "GET",
    redirect: "manual",
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) {
    throw new Error(`Failed to fetch Google OIDC certs (${res.status}).`);
  }
  const body = (await res.json()) as { readonly keys?: unknown };
  if (!Array.isArray(body.keys)) {
    throw new Error("Invalid Google OIDC JWKS payload.");
  }
  return body.keys.filter(
    (k): k is GoogleJwkV1 => typeof k === "object" && k !== null,
  );
}

/**
 * Verifies a Google Cloud Pub/Sub OIDC push JWT (`Authorization: Bearer <jwt>`)
 * against Google's published OIDC JWKS certs: RS256 signature, issuer, audience,
 * expiry/not-before, `email_verified === true`, and configured service account email.
 */
export async function verifyGooglePubSubOidcJwt(input: {
  readonly expectedAudience: string;
  readonly expectedEmail: string;
  readonly fetcher: typeof fetch;
  readonly jwksCache?: GoogleJwksCache;
  readonly jwksUrl?: string;
  readonly nowMs: number;
  readonly token: string;
}): Promise<boolean> {
  try {
    const clean = input.token.trim();
    if (!clean || clean.length > 16_384) return false;
    const parts = clean.split(".");
    if (parts.length !== 3) return false;
    const [headerB64, payloadB64, sigB64] = parts as [string, string, string];

    const header = JSON.parse(decodeBase64Url(headerB64).toString("utf8")) as {
      readonly alg?: unknown;
      readonly kid?: unknown;
    };
    if (
      header.alg !== "RS256" ||
      typeof header.kid !== "string" ||
      header.kid.trim().length === 0
    ) {
      return false;
    }

    const payload = JSON.parse(
      decodeBase64Url(payloadB64).toString("utf8"),
    ) as Record<string, unknown>;
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      return false;
    }

    const iss = payload["iss"];
    if (
      iss !== "https://accounts.google.com" &&
      iss !== "accounts.google.com"
    ) {
      return false;
    }
    if (payload["aud"] !== input.expectedAudience) {
      return false;
    }
    if (payload["email_verified"] !== true) {
      return false;
    }
    const email =
      typeof payload["email"] === "string"
        ? payload["email"].trim().toLowerCase()
        : "";
    if (!email || email !== input.expectedEmail.trim().toLowerCase()) {
      return false;
    }

    const nowSec = Math.floor(input.nowMs / 1_000);
    const exp = payload["exp"];
    if (typeof exp !== "number" || !Number.isFinite(exp) || nowSec >= exp) {
      return false;
    }
    if (payload["nbf"] !== undefined) {
      const nbf = payload["nbf"];
      if (
        typeof nbf !== "number" ||
        !Number.isFinite(nbf) ||
        nowSec < nbf - 60
      ) {
        return false;
      }
    }
    if (payload["iat"] !== undefined) {
      const iat = payload["iat"];
      if (
        typeof iat !== "number" ||
        !Number.isFinite(iat) ||
        iat > nowSec + 300
      ) {
        return false;
      }
    }

    const jwksUrl = input.jwksUrl?.trim() || GOOGLE_OAUTH2_CERTS_URL;
    const findKey = (keys: readonly GoogleJwkV1[]) =>
      keys.find(
        (k) =>
          k.kid === header.kid &&
          k.kty === "RSA" &&
          typeof k.n === "string" &&
          typeof k.e === "string" &&
          (k.use === undefined || k.use === "sig") &&
          (k.alg === undefined || k.alg === "RS256"),
      );

    let keys: readonly GoogleJwkV1[];
    let usedFreshFetch = false;
    if (input.jwksCache && input.jwksCache.expiresAt > input.nowMs) {
      keys = input.jwksCache.keys;
    } else {
      keys = await fetchGoogleJwks(jwksUrl, input.fetcher);
      usedFreshFetch = true;
      if (input.jwksCache) {
        input.jwksCache.keys = keys;
        input.jwksCache.expiresAt = input.nowMs + GOOGLE_JWKS_CACHE_TTL_MS;
      }
    }

    let jwk = findKey(keys);
    if (!jwk && !usedFreshFetch) {
      // Key may have rotated since cache was populated; refresh once.
      keys = await fetchGoogleJwks(jwksUrl, input.fetcher);
      if (input.jwksCache) {
        input.jwksCache.keys = keys;
        input.jwksCache.expiresAt = input.nowMs + GOOGLE_JWKS_CACHE_TTL_MS;
      }
      jwk = findKey(keys);
    }
    if (!jwk) return false;

    const publicKey = createPublicKey({ format: "jwk", key: jwk });
    const signingInput = Buffer.from(`${headerB64}.${payloadB64}`, "ascii");
    const signature = decodeBase64Url(sigB64);
    return cryptoVerify("sha256", signingInput, publicKey, signature);
  } catch {
    return false;
  }
}

export interface ParsedGoogleRtdnV1 {
  readonly eventTimeMillis: number;
  readonly messageId: string;
  readonly packageName: string;
  readonly subscriptionNotification?: {
    readonly notificationType: number;
    readonly purchaseToken: string;
    readonly subscriptionId?: string;
  };
  readonly voidedPurchaseNotification?: {
    readonly orderId: string;
    readonly productType: number;
    readonly purchaseToken: string;
  };
}

export function parseGoogleRtdnPubSubBody(
  body: Record<string, unknown>,
): ParsedGoogleRtdnV1 | null {
  const message = body["message"] as Record<string, unknown> | undefined;
  const dataB64 = typeof message?.["data"] === "string" ? message["data"] : "";
  const messageId =
    typeof message?.["messageId"] === "string"
      ? message["messageId"].trim()
      : "";
  if (!dataB64 || !messageId) return null;

  let decoded: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(
      Buffer.from(dataB64, "base64").toString("utf8"),
    );
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    decoded = parsed as Record<string, unknown>;
  } catch {
    return null;
  }

  const packageName =
    typeof decoded["packageName"] === "string"
      ? decoded["packageName"].trim()
      : "";
  const eventTimeMillis = Number(decoded["eventTimeMillis"] ?? 0) || Date.now();
  const subRaw = decoded["subscriptionNotification"] as
    Record<string, unknown> | undefined;
  const voidRaw = decoded["voidedPurchaseNotification"] as
    Record<string, unknown> | undefined;

  // Per Google Play RTDN specification, `subscriptionNotification` guarantees
  // `purchaseToken` and `notificationType`; `subscriptionId` is optional.
  const subToken =
    typeof subRaw?.["purchaseToken"] === "string"
      ? subRaw["purchaseToken"].trim()
      : "";
  const subProductId =
    typeof subRaw?.["subscriptionId"] === "string" &&
    subRaw["subscriptionId"].trim().length > 0
      ? subRaw["subscriptionId"].trim()
      : undefined;
  const subscriptionNotification =
    subRaw &&
    subToken.length > 0 &&
    typeof subRaw["notificationType"] === "number" &&
    Number.isInteger(subRaw["notificationType"])
      ? {
          notificationType: subRaw["notificationType"],
          purchaseToken: subToken,
          ...(subProductId ? { subscriptionId: subProductId } : {}),
        }
      : undefined;

  const voidToken =
    typeof voidRaw?.["purchaseToken"] === "string"
      ? voidRaw["purchaseToken"].trim()
      : "";
  const voidedPurchaseNotification =
    voidRaw && voidToken.length > 0
      ? {
          orderId:
            typeof voidRaw["orderId"] === "string"
              ? voidRaw["orderId"].trim()
              : "",
          productType:
            typeof voidRaw["productType"] === "number"
              ? voidRaw["productType"]
              : 1,
          purchaseToken: voidToken,
        }
      : undefined;

  return {
    eventTimeMillis,
    messageId,
    packageName,
    ...(subscriptionNotification ? { subscriptionNotification } : {}),
    ...(voidedPurchaseNotification ? { voidedPurchaseNotification } : {}),
  };
}

/**
 * Parses Google Play subscription order IDs (`GPA.xxxx` for initial charge,
 * `GPA.xxxx..0`, `GPA.xxxx..1`, ... for subsequent renewals) so historical
 * voids can be distinguished cleanly from future renewal voids.
 */
export function parseGoogleOrderSequence(orderId: string): {
  readonly base: string;
  readonly seq: number;
} | null {
  const trimmed = orderId.trim();
  if (!trimmed) return null;
  const match = /^(.+?)\.\.(\d+)$/u.exec(trimmed);
  if (match) {
    const seq = Number(match[2]!);
    if (!Number.isSafeInteger(seq)) return null;
    return { base: match[1]!, seq };
  }
  return { base: trimmed, seq: -1 };
}
