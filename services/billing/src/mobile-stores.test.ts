import assert from "node:assert/strict";
import {
  createHash,
  createSign,
  generateKeyPairSync,
  X509Certificate,
  type KeyObject,
} from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { verifyLicence } from "@teyrin/licensing";

import { billingOptionsFrom, createBillingHandler } from "./index.js";
import {
  APPLE_INTERMEDIATE_EXTENSION_OID,
  APPLE_LEAF_EXTENSION_OID,
  GOOGLE_OAUTH2_CERTS_URL,
  SANDBOX_STORE_ALLOWANCE_MICRO_USD,
  extractX509ExtensionOids,
  verifyAppleSignedJws,
} from "./mobile-stores.js";
import { ALLOWANCE_PER_SEAT_BY_PLAN } from "./models.js";
import { BillingStore, type SqlDatabase, type SqlStatement } from "./store.js";

const DAY_MS = 24 * 60 * 60_000;

function sqliteDb(options?: {
  readonly failOnSql?: (sql: string) => boolean;
}): { readonly db: DatabaseSync; readonly sqlDb: SqlDatabase } {
  const db = new DatabaseSync(":memory:");
  db.exec(readFileSync(new URL("../schema.sql", import.meta.url), "utf8"));
  const statement = (
    sql: string,
    values: readonly (number | string | null)[],
  ): SqlStatement => ({
    all: async <T>() => ({
      results: db.prepare(sql).all(...values) as T[],
    }),
    bind: (...next) => statement(sql, next),
    first: async <T>() =>
      (db.prepare(sql).get(...values) as T | undefined) ?? null,
    run: async () => {
      if (options?.failOnSql?.(sql)) {
        throw new Error(`Injected SQL failure on: ${sql.slice(0, 48)}`);
      }
      return {
        meta: { changes: Number(db.prepare(sql).run(...values).changes) },
      };
    },
  });
  const sqlDb: SqlDatabase = {
    batch: async (statements) => {
      db.exec("BEGIN IMMEDIATE");
      try {
        const results: { readonly meta: { readonly changes: number } }[] = [];
        for (const stmt of statements) {
          results.push(await stmt.run());
        }
        db.exec("COMMIT");
        return results;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
    prepare: (sql) => statement(sql, []),
  };
  return { db, sqlDb };
}

// Minimal DER ASN.1 helpers to mint real ECDSA P-256 X.509 v3 chains in pure JS.
function derLen(length: number): Buffer {
  if (length < 128) return Buffer.from([length]);
  const bytes: number[] = [];
  let n = length;
  while (n > 0) {
    bytes.unshift(n & 0xff);
    n >>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function derTag(tag: number, content: Buffer): Buffer {
  return Buffer.concat([Buffer.from([tag]), derLen(content.length), content]);
}

function derSeq(items: readonly Buffer[]): Buffer {
  return derTag(0x30, Buffer.concat(items));
}

function derSet(items: readonly Buffer[]): Buffer {
  return derTag(0x31, Buffer.concat(items));
}

function derInt(val: number | Buffer): Buffer {
  let buf =
    typeof val === "number"
      ? Buffer.from(
          val.toString(16).length % 2 === 1
            ? `0${val.toString(16)}`
            : val.toString(16),
          "hex",
        )
      : val;
  if (buf[0]! & 0x80) buf = Buffer.concat([Buffer.from([0x00]), buf]);
  return derTag(0x02, buf);
}

function derBitString(buf: Buffer): Buffer {
  return derTag(0x03, Buffer.concat([Buffer.from([0x00]), buf]));
}

function derOid(bytes: readonly number[]): Buffer {
  return derTag(0x06, Buffer.from(bytes));
}

function derOidFromString(oid: string): Buffer {
  const arcs = oid.split(".").map((n) => Number(n));
  const bytes: number[] = [arcs[0]! * 40 + arcs[1]!];
  for (const arc of arcs.slice(2)) {
    if (arc < 128) {
      bytes.push(arc);
    } else {
      const encoded: number[] = [arc & 0x7f];
      let remaining = arc >> 7;
      while (remaining > 0) {
        encoded.unshift((remaining & 0x7f) | 0x80);
        remaining >>= 7;
      }
      bytes.push(...encoded);
    }
  }
  return derOid(bytes);
}

function derExtension(oid: string, value: Buffer, critical = false): Buffer {
  const parts = [
    derOidFromString(oid),
    ...(critical ? [derTag(0x01, Buffer.from([0xff]))] : []),
    derTag(0x04, value),
  ];
  return derSeq(parts);
}

function basicConstraintsExtension(isCa: boolean): Buffer {
  return derExtension(
    "2.5.29.19",
    isCa ? derSeq([derTag(0x01, Buffer.from([0xff]))]) : derSeq([]),
    true,
  );
}

function appleMarkerExtension(oid: string): Buffer {
  return derExtension(oid, Buffer.from([0x05, 0x00]), false);
}

function derCnName(cn: string | Buffer): Buffer {
  const oidCn = derOid([0x55, 0x04, 0x03]); // 2.5.4.3 commonName
  const utf8 = derTag(
    0x0c,
    typeof cn === "string" ? Buffer.from(cn, "utf8") : cn,
  );
  return derSeq([derSet([derSeq([oidCn, utf8])])]);
}

function derUtcTime(date: Date): Buffer {
  const pad = (n: number) => String(n).padStart(2, "0");
  const yy = pad(date.getUTCFullYear() % 100);
  const mm = pad(date.getUTCMonth() + 1);
  const dd = pad(date.getUTCDate());
  const hh = pad(date.getUTCHours());
  const mi = pad(date.getUTCMinutes());
  const ss = pad(date.getUTCSeconds());
  return derTag(0x17, Buffer.from(`${yy}${mm}${dd}${hh}${mi}${ss}Z`, "ascii"));
}

const OID_ECDSA_SHA256 = derOid([
  0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03, 0x02,
]);

function mintTestX509Der(input: {
  readonly extensions?: readonly Buffer[];
  readonly issuerCn: string | Buffer;
  readonly issuerKey: KeyObject;
  readonly notAfter: Date;
  readonly notBefore: Date;
  readonly serial: number;
  readonly subjectCn: string | Buffer;
  readonly subjectPublicKey: KeyObject;
}): Buffer {
  const spkiDer = input.subjectPublicKey.export({
    format: "der",
    type: "spki",
  }) as Buffer;
  const sigAlg = derSeq([OID_ECDSA_SHA256]);
  const tbsFields: Buffer[] = [
    derTag(0xa0, derInt(2)), // X.509 v3
    derInt(input.serial),
    sigAlg,
    derCnName(input.issuerCn),
    derSeq([derUtcTime(input.notBefore), derUtcTime(input.notAfter)]),
    derCnName(input.subjectCn),
    spkiDer,
  ];
  if (input.extensions && input.extensions.length > 0) {
    tbsFields.push(derTag(0xa3, derSeq(input.extensions)));
  }
  const tbs = derSeq(tbsFields);
  const signer = createSign("SHA256");
  signer.update(tbs);
  const signature = signer.sign(input.issuerKey);
  return derSeq([tbs, sigAlg, derBitString(signature)]);
}

function base64Url(input: Buffer | string): string {
  const buf = typeof input === "string" ? Buffer.from(input, "utf8") : input;
  return buf
    .toString("base64")
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/u, "");
}

function signAppleTestJws(input: {
  readonly leafPrivateKey: KeyObject;
  readonly payload: Record<string, unknown>;
  readonly x5cDers: readonly Buffer[];
}): string {
  const header = base64Url(
    JSON.stringify({
      alg: "ES256",
      x5c: input.x5cDers.map((d) => d.toString("base64")),
    }),
  );
  const payload = base64Url(JSON.stringify(input.payload));
  const signingInput = `${header}.${payload}`;
  const signer = createSign("SHA256");
  signer.update(signingInput, "ascii");
  const sig = signer.sign({
    dsaEncoding: "ieee-p1363",
    key: input.leafPrivateKey,
  });
  return `${signingInput}.${base64Url(sig)}`;
}

function buildTestAppleChain(
  nowMs: number,
  overrides?: {
    readonly extraLeafExtensions?: readonly Buffer[];
    readonly intermediateCa?: boolean;
    readonly intermediateOid?: string | null;
    readonly leafCa?: boolean;
    readonly leafIssuerCn?: string;
    readonly leafOid?: string | null;
    readonly notAfterMs?: number;
    readonly rootCa?: boolean;
  },
) {
  const root = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const intermediate = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const leaf = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const notBefore = new Date(nowMs - DAY_MS);
  const notAfter = new Date(overrides?.notAfterMs ?? nowMs + 365 * DAY_MS);

  const rootExts =
    overrides?.rootCa === false ? [] : [basicConstraintsExtension(true)];
  const rootDer = mintTestX509Der({
    extensions: rootExts,
    issuerCn: "Test Apple Root CA - G3",
    issuerKey: root.privateKey,
    notAfter,
    notBefore,
    serial: 1,
    subjectCn: "Test Apple Root CA - G3",
    subjectPublicKey: root.publicKey,
  });

  const interExts: Buffer[] = [];
  if (overrides?.intermediateCa !== false) {
    interExts.push(basicConstraintsExtension(true));
  }
  const interOid =
    overrides?.intermediateOid === undefined
      ? APPLE_INTERMEDIATE_EXTENSION_OID
      : overrides.intermediateOid;
  if (interOid) {
    interExts.push(appleMarkerExtension(interOid));
  }
  const intermediateDer = mintTestX509Der({
    extensions: interExts,
    issuerCn: "Test Apple Root CA - G3",
    issuerKey: root.privateKey,
    notAfter,
    notBefore,
    serial: 2,
    subjectCn: "Test Apple WWDR Intermediate - G6",
    subjectPublicKey: intermediate.publicKey,
  });

  const leafExts: Buffer[] = [];
  if (overrides?.leafCa === true) {
    leafExts.push(basicConstraintsExtension(true));
  }
  const leafOid =
    overrides?.leafOid === undefined
      ? APPLE_LEAF_EXTENSION_OID
      : overrides.leafOid;
  if (leafOid) {
    leafExts.push(appleMarkerExtension(leafOid));
  }
  if (overrides?.extraLeafExtensions) {
    leafExts.push(...overrides.extraLeafExtensions);
  }
  const leafDer = mintTestX509Der({
    extensions: leafExts,
    issuerCn: overrides?.leafIssuerCn ?? "Test Apple WWDR Intermediate - G6",
    issuerKey: intermediate.privateKey,
    notAfter,
    notBefore,
    serial: 3,
    subjectCn: "Test StoreKit Leaf",
    subjectPublicKey: leaf.publicKey,
  });

  const rootCert = new X509Certificate(rootDer);
  const rootFingerprint = rootCert.fingerprint256
    .replaceAll(":", "")
    .toLowerCase();
  return {
    intermediate,
    intermediateDer,
    leaf,
    leafDer,
    root,
    rootDer,
    rootFingerprint,
    x5cDers: [leafDer, intermediateDer, rootDer] as const,
  };
}

function signGoogleOidcJwt(input: {
  readonly alg?: string;
  readonly kid: string;
  readonly payload: Record<string, unknown>;
  readonly privateKey: KeyObject;
}): string {
  const headerB64 = base64Url(
    JSON.stringify({
      alg: input.alg ?? "RS256",
      kid: input.kid,
      typ: "JWT",
    }),
  );
  const payloadB64 = base64Url(JSON.stringify(input.payload));
  const signingInput = `${headerB64}.${payloadB64}`;
  const signer = createSign("RSA-SHA256");
  signer.update(signingInput, "ascii");
  const sig = signer.sign(input.privateKey);
  return `${signingInput}.${base64Url(sig)}`;
}

function makePubSubBody(
  messageId: string,
  rtdnPayload: Record<string, unknown>,
): Record<string, unknown> {
  return {
    message: {
      data: Buffer.from(JSON.stringify(rtdnPayload), "utf8").toString("base64"),
      messageId,
    },
  };
}

test("Apple x5c verification enforces strict 3-cert chain, CA constraints, issuer linkage, and DER Apple OID extensions", () => {
  const nowMs = Date.UTC(2026, 11, 29, 12, 0, 0);
  const validChain = buildTestAppleChain(nowMs);

  // Valid 3-cert chain extracts exact Apple OIDs and verifies cleanly.
  assert.equal(
    extractX509ExtensionOids(validChain.leafDer).has(APPLE_LEAF_EXTENSION_OID),
    true,
  );
  assert.equal(
    extractX509ExtensionOids(validChain.intermediateDer).has(
      APPLE_INTERMEDIATE_EXTENSION_OID,
    ),
    true,
  );
  const validJws = signAppleTestJws({
    leafPrivateKey: validChain.leaf.privateKey,
    payload: { ok: true },
    x5cDers: validChain.x5cDers,
  });
  assert.deepEqual(
    verifyAppleSignedJws(validJws, {
      nowMs,
      trustedRootFingerprints: [validChain.rootFingerprint],
    }),
    { ok: true },
  );

  // Reject 2-cert chain (must be strictly 3 certs).
  const twoCertJws = signAppleTestJws({
    leafPrivateKey: validChain.leaf.privateKey,
    payload: { ok: true },
    x5cDers: [validChain.leafDer, validChain.rootDer],
  });
  assert.throws(
    () =>
      verifyAppleSignedJws(twoCertJws, {
        nowMs,
        trustedRootFingerprints: [validChain.rootFingerprint],
      }),
    /exactly 3 certificates/u,
  );

  // Reject 4-cert chain (must be strictly 3 certs).
  const fourCertJws = signAppleTestJws({
    leafPrivateKey: validChain.leaf.privateKey,
    payload: { ok: true },
    x5cDers: [
      validChain.leafDer,
      validChain.intermediateDer,
      validChain.intermediateDer,
      validChain.rootDer,
    ],
  });
  assert.throws(
    () =>
      verifyAppleSignedJws(fourCertJws, {
        nowMs,
        trustedRootFingerprints: [validChain.rootFingerprint],
      }),
    /exactly 3 certificates/u,
  );

  // Reject non-Apple leaf cert (missing 1.2.840.113635.100.6.11.1).
  const noLeafOidChain = buildTestAppleChain(nowMs, { leafOid: null });
  const noLeafOidJws = signAppleTestJws({
    leafPrivateKey: noLeafOidChain.leaf.privateKey,
    payload: { ok: true },
    x5cDers: noLeafOidChain.x5cDers,
  });
  assert.throws(
    () =>
      verifyAppleSignedJws(noLeafOidJws, {
        nowMs,
        trustedRootFingerprints: [noLeafOidChain.rootFingerprint],
      }),
    /leaf certificate is missing required Apple App Store OID/u,
  );

  // Reject spoofed leaf cert stuffing raw Apple leaf OID bytes into another extension's extnValue!
  const spoofedExt = derExtension(
    "1.3.6.1.4.1.99999.1",
    derOidFromString(APPLE_LEAF_EXTENSION_OID),
    false,
  );
  const spoofedChain = buildTestAppleChain(nowMs, {
    extraLeafExtensions: [spoofedExt],
    leafOid: null,
  });
  assert.equal(
    spoofedChain.leafDer.includes(derOidFromString(APPLE_LEAF_EXTENSION_OID)),
    true,
    "sanity: raw OID bytes exist inside another extension value",
  );
  assert.equal(
    extractX509ExtensionOids(spoofedChain.leafDer).has(
      APPLE_LEAF_EXTENSION_OID,
    ),
    false,
    "DER extension parser must inspect extnID only, never extnValue bytes",
  );
  assert.throws(
    () =>
      verifyAppleSignedJws(
        signAppleTestJws({
          leafPrivateKey: spoofedChain.leaf.privateKey,
          payload: { ok: true },
          x5cDers: spoofedChain.x5cDers,
        }),
        {
          nowMs,
          trustedRootFingerprints: [spoofedChain.rootFingerprint],
        },
      ),
    /missing required Apple App Store OID/u,
  );

  // Reject non-Apple intermediate cert (missing 1.2.840.113635.100.6.2.1).
  const noInterOidChain = buildTestAppleChain(nowMs, { intermediateOid: null });
  assert.throws(
    () =>
      verifyAppleSignedJws(
        signAppleTestJws({
          leafPrivateKey: noInterOidChain.leaf.privateKey,
          payload: { ok: true },
          x5cDers: noInterOidChain.x5cDers,
        }),
        {
          nowMs,
          trustedRootFingerprints: [noInterOidChain.rootFingerprint],
        },
      ),
    /intermediate certificate is missing required Apple WWDR OID/u,
  );

  // Reject non-CA intermediate chain (BasicConstraints CA:TRUE missing).
  const nonCaInterChain = buildTestAppleChain(nowMs, { intermediateCa: false });
  assert.throws(
    () =>
      verifyAppleSignedJws(
        signAppleTestJws({
          leafPrivateKey: nonCaInterChain.leaf.privateKey,
          payload: { ok: true },
          x5cDers: nonCaInterChain.x5cDers,
        }),
        {
          nowMs,
          trustedRootFingerprints: [nonCaInterChain.rootFingerprint],
        },
      ),
    /intermediate certificate must be a CA/u,
  );

  // Reject leaf cert marked as CA.
  const caLeafChain = buildTestAppleChain(nowMs, { leafCa: true });
  assert.throws(
    () =>
      verifyAppleSignedJws(
        signAppleTestJws({
          leafPrivateKey: caLeafChain.leaf.privateKey,
          payload: { ok: true },
          x5cDers: caLeafChain.x5cDers,
        }),
        {
          nowMs,
          trustedRootFingerprints: [caLeafChain.rootFingerprint],
        },
      ),
    /leaf certificate must not be a CA/u,
  );

  // Reject broken checkIssued (leaf issuer CN does not match intermediate subject CN).
  const badIssuerChain = buildTestAppleChain(nowMs, {
    leafIssuerCn: "Wrong Intermediate CN",
  });
  assert.throws(
    () =>
      verifyAppleSignedJws(
        signAppleTestJws({
          leafPrivateKey: badIssuerChain.leaf.privateKey,
          payload: { ok: true },
          x5cDers: badIssuerChain.x5cDers,
        }),
        {
          nowMs,
          trustedRootFingerprints: [badIssuerChain.rootFingerprint],
        },
      ),
    /not issued by the intermediate/u,
  );

  // Reject expired certificates.
  const expiredChain = buildTestAppleChain(nowMs, {
    notAfterMs: nowMs - 1_000,
  });
  assert.throws(
    () =>
      verifyAppleSignedJws(
        signAppleTestJws({
          leafPrivateKey: expiredChain.leaf.privateKey,
          payload: { ok: true },
          x5cDers: expiredChain.x5cDers,
        }),
        {
          nowMs,
          trustedRootFingerprints: [expiredChain.rootFingerprint],
        },
      ),
    /outside its validity window/u,
  );
});

test("Apple StoreKit 2 verification activates phone, unlocks Desktop via activation code, gates Consumption API, and revokes on REFUND", async () => {
  const nowMs = Date.UTC(2026, 11, 29, 12, 0, 0);
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const apiKeyPair = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const chain = buildTestAppleChain(nowMs);
  const untrustedChain = buildTestAppleChain(nowMs);
  const { sqlDb } = sqliteDb();

  let consumptionCalls = 0;
  let lastConsumptionBody: Record<string, unknown> | undefined;

  const handler = createBillingHandler({
    database: sqlDb,
    fetcher: async (input, init) => {
      const url = String(input);
      if (url.includes("/inApps/v1/transactions/consumption/")) {
        consumptionCalls += 1;
        lastConsumptionBody = JSON.parse(String(init?.body ?? "{}")) as Record<
          string,
          unknown
        >;
        return new Response(null, { status: 202 });
      }
      return new Response("unexpected", { status: 500 });
    },
    licencePrivateKey: privateKey,
    mobileStores: {
      apple: {
        allowSandbox: false,
        apiIssuerId: "issuer-test-123",
        apiKeyId: "KEY1234567",
        apiPrivateKeyPem: apiKeyPair.privateKey.export({
          format: "pem",
          type: "pkcs8",
        }) as string,
        bundleId: "com.teyrin.companion",
        trustedRootFingerprints: [chain.rootFingerprint],
      },
    },
    now: () => nowMs,
    pricePlans: {},
    sandboxAccessKey: "test-sandbox-key",
    stripeSecretKey: "sk_test_123",
    stripeWebhookSecret: "whsec_test_123",
    testMode: true,
  });

  const phoneDeviceId = "11111111-2222-4333-8444-555555555551";
  const macDeviceId = "22222222-3333-4444-8555-666666666662";

  // 1. Untrusted root CA must be rejected:
  const untrustedJws = signAppleTestJws({
    leafPrivateKey: untrustedChain.leaf.privateKey,
    payload: {
      bundleId: "com.teyrin.companion",
      environment: "Production",
      expiresDate: nowMs + 30 * DAY_MS,
      originalTransactionId: "20000001",
      productId: "com.teyrin.sub.plus.monthly",
      purchaseDate: nowMs - 1_000,
      signedDate: nowMs - 1_000,
      transactionId: "20000001",
    },
    x5cDers: untrustedChain.x5cDers,
  });
  const untrustedRes = await handler(
    new Request("https://billing.teyrin.app/v1/store/apple/verify", {
      body: JSON.stringify({
        deviceId: phoneDeviceId,
        signedTransactionInfo: untrustedJws,
      }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    }),
  );
  assert.equal(untrustedRes.status, 400);

  // 2. Sandbox JWS rejected when allowSandbox is explicitly false:
  const sandboxJws = signAppleTestJws({
    leafPrivateKey: chain.leaf.privateKey,
    payload: {
      bundleId: "com.teyrin.companion",
      environment: "Sandbox",
      expiresDate: nowMs + 30 * DAY_MS,
      originalTransactionId: "20000002",
      productId: "com.teyrin.sub.plus.monthly",
      purchaseDate: nowMs - 1_000,
      signedDate: nowMs - 1_000,
      transactionId: "20000002",
    },
    x5cDers: chain.x5cDers,
  });
  const sandboxRes = await handler(
    new Request("https://billing.teyrin.app/v1/store/apple/verify", {
      body: JSON.stringify({
        deviceId: phoneDeviceId,
        signedTransactionInfo: sandboxJws,
      }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    }),
  );
  assert.equal(sandboxRes.status, 400);

  // 3. Valid Production Plus subscription succeeds (with consumptionConsent: false first):
  const validJws = signAppleTestJws({
    leafPrivateKey: chain.leaf.privateKey,
    payload: {
      bundleId: "com.teyrin.companion",
      environment: "Production",
      expiresDate: nowMs + 30 * DAY_MS,
      originalTransactionId: "1000000999",
      productId: "com.teyrin.sub.plus.monthly",
      purchaseDate: nowMs - 5_000,
      signedDate: nowMs - 5_000,
      transactionId: "1000000999",
    },
    x5cDers: chain.x5cDers,
  });
  const okRes = await handler(
    new Request("https://billing.teyrin.app/v1/store/apple/verify", {
      body: JSON.stringify({
        consumptionConsent: false,
        deviceId: phoneDeviceId,
        deviceName: "iPhone 16 Pro",
        signedTransactionInfo: validJws,
      }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    }),
  );
  assert.equal(okRes.status, 200);
  const okBody = (await okRes.json()) as {
    licence: string;
    subscription: {
      environment: string;
      id: string;
      plan: string;
      store: string;
    };
  };
  assert.equal(okBody.subscription.plan, "professional");
  assert.equal(okBody.subscription.store, "apple");
  assert.equal(okBody.subscription.environment, "production");
  const verifiedLic = verifyLicence(okBody.licence, publicKey);
  assert.ok(verifiedLic);
  assert.equal(verifiedLic.plan, "professional");
  assert.equal(verifiedLic.subscriptionId, "apple_1000000999");

  // 4. Phone-first Desktop unlock: phone issues one-time activation code -> Mac activates!
  const codeRes = await handler(
    new Request("https://billing.teyrin.app/v1/activation-codes", {
      body: JSON.stringify({ licence: okBody.licence }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    }),
  );
  assert.equal(codeRes.status, 200);
  const { code } = (await codeRes.json()) as { code: string };
  assert.ok(code.length >= 16);

  const macActivateRes = await handler(
    new Request("https://billing.teyrin.app/v1/activate", {
      body: JSON.stringify({
        code,
        deviceId: macDeviceId,
        deviceKind: "computer",
      }),
      headers: {
        "Content-Type": "application/json",
        "X-Teyrin-Sandbox-Key": "test-sandbox-key",
      },
      method: "POST",
    }),
  );
  assert.equal(macActivateRes.status, 200);
  const macLicBody = (await macActivateRes.json()) as { licence: string };
  const macLic = verifyLicence(macLicBody.licence, publicKey);
  assert.ok(macLic);
  assert.equal(macLic.subscriptionId, "apple_1000000999");
  assert.equal(macLic.plan, "professional");

  // 5. CONSUMPTION_REQUEST respects consumptionConsent = false (sends ZERO Apple API calls):
  const consumptionNoConsentNotif = signAppleTestJws({
    leafPrivateKey: chain.leaf.privateKey,
    payload: {
      data: {
        environment: "Production",
        signedTransactionInfo: validJws,
      },
      notificationType: "CONSUMPTION_REQUEST",
      notificationUUID: "notif-consumption-1",
      signedDate: nowMs,
    },
    x5cDers: chain.x5cDers,
  });
  const c1Res = await handler(
    new Request("https://billing.teyrin.app/v1/webhooks/apple", {
      body: JSON.stringify({ signedPayload: consumptionNoConsentNotif }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    }),
  );
  assert.equal(c1Res.status, 200);
  assert.deepEqual(await c1Res.json(), { consumptionSent: false, ok: true });
  assert.equal(consumptionCalls, 0);

  // Enable consumptionConsent via live sync endpoint, then verify honest Apple payload:
  const consentOnRes = await handler(
    new Request(
      "https://billing.teyrin.app/v1/store/apple/consumption-consent",
      {
        body: JSON.stringify({
          consumptionConsent: true,
          licence: okBody.licence,
        }),
        headers: { "Content-Type": "application/json" },
        method: "POST",
      },
    ),
  );
  assert.equal(consentOnRes.status, 200);
  assert.deepEqual(await consentOnRes.json(), {
    consumptionConsent: true,
    ok: true,
  });

  const consumptionConsentedNotif = signAppleTestJws({
    leafPrivateKey: chain.leaf.privateKey,
    payload: {
      data: {
        environment: "Production",
        signedTransactionInfo: validJws,
      },
      notificationType: "CONSUMPTION_REQUEST",
      notificationUUID: "notif-consumption-2",
      signedDate: nowMs,
    },
    x5cDers: chain.x5cDers,
  });
  const c2Res = await handler(
    new Request("https://billing.teyrin.app/v1/webhooks/apple", {
      body: JSON.stringify({ signedPayload: consumptionConsentedNotif }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    }),
  );
  assert.equal(c2Res.status, 200);
  assert.deepEqual(await c2Res.json(), { consumptionSent: true, ok: true });
  assert.equal(consumptionCalls, 1);
  assert.equal(lastConsumptionBody?.["customerConsented"], true);
  assert.equal(lastConsumptionBody?.["lifetimeDollarsPurchased"], 0);
  assert.equal(lastConsumptionBody?.["lifetimeDollarsRefunded"], 0);
  assert.equal(lastConsumptionBody?.["playTime"], 0);
  assert.equal(lastConsumptionBody?.["userStatus"], 0);
  assert.equal(lastConsumptionBody?.["sampleContentProvided"], false);

  // 6. REFUND webhook revokes immediately & blocks stale JWS replay and renewal:
  const refundNotif = signAppleTestJws({
    leafPrivateKey: chain.leaf.privateKey,
    payload: {
      data: {
        environment: "Production",
        signedTransactionInfo: validJws,
      },
      notificationType: "REFUND",
      notificationUUID: "notif-refund-1",
      signedDate: nowMs + 1_000,
    },
    x5cDers: chain.x5cDers,
  });
  const refundRes = await handler(
    new Request("https://billing.teyrin.app/v1/webhooks/apple", {
      body: JSON.stringify({ signedPayload: refundNotif }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    }),
  );
  assert.equal(refundRes.status, 200);

  // Replaying the refunded JWS must NOT revive the subscription!
  const replayRes = await handler(
    new Request("https://billing.teyrin.app/v1/store/apple/verify", {
      body: JSON.stringify({
        deviceId: phoneDeviceId,
        signedTransactionInfo: validJws,
      }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    }),
  );
  assert.equal(replayRes.status, 410);

  const renewAfterRefund = await handler(
    new Request("https://billing.teyrin.app/v1/renew", {
      body: JSON.stringify({ licence: macLicBody.licence }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    }),
  );
  assert.equal(renewAfterRefund.status, 410);
});

test("Apple Consumption API live opt-out, real period spending lookup, failed Apple delivery honesty, and appAccountToken binding", async () => {
  const nowMs = Date.UTC(2026, 11, 29, 12, 0, 0);
  const { privateKey } = generateKeyPairSync("ed25519");
  const apiKeyPair = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const chain = buildTestAppleChain(nowMs);
  const { db, sqlDb } = sqliteDb();

  let appleConsumptionStatus = 202;
  let consumptionCalls = 0;
  let lastConsumptionBody: Record<string, unknown> | undefined;

  const handler = createBillingHandler({
    database: sqlDb,
    fetcher: async (input, init) => {
      if (String(input).includes("/inApps/v1/transactions/consumption/")) {
        consumptionCalls += 1;
        lastConsumptionBody = JSON.parse(String(init?.body ?? "{}")) as Record<
          string,
          unknown
        >;
        return new Response(null, { status: appleConsumptionStatus });
      }
      return new Response("unexpected", { status: 500 });
    },
    licencePrivateKey: privateKey,
    mobileStores: {
      apple: {
        apiIssuerId: "issuer-test-123",
        apiKeyId: "KEY1234567",
        apiPrivateKeyPem: apiKeyPair.privateKey.export({
          format: "pem",
          type: "pkcs8",
        }) as string,
        bundleId: "com.teyrin.companion",
        trustedRootFingerprints: [chain.rootFingerprint],
      },
    },
    now: () => nowMs,
    pricePlans: {},
    stripeSecretKey: "sk_live_123",
    stripeWebhookSecret: "whsec_live_123",
    testMode: false,
  });

  const deviceA1 = "11111111-aaaa-4333-8444-555555555551";
  const deviceA2 = "11111111-aaaa-4333-8444-555555555552";
  const deviceB = "22222222-bbbb-4333-8444-555555555553";
  const acctA = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const acctB = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  const secretA = ["acct", "secret", "owner", "a", "0123456789abcdef"].join(
    "-",
  );
  const expiresDate = nowMs + 30 * DAY_MS;

  const boundJws = signAppleTestJws({
    leafPrivateKey: chain.leaf.privateKey,
    payload: {
      appAccountToken: acctA,
      bundleId: "com.teyrin.companion",
      environment: "Production",
      expiresDate,
      originalTransactionId: "3000001",
      productId: "com.teyrin.sub.plus.monthly",
      purchaseDate: nowMs - 10_000,
      signedDate: nowMs - 10_000,
      transactionId: "3000001",
    },
    x5cDers: chain.x5cDers,
  });

  // Account mismatch between signed JWS appAccountToken and request appAccountToken is refused (403).
  const conflictRes = await handler(
    new Request("https://billing.teyrin.app/v1/store/apple/verify", {
      body: JSON.stringify({
        appAccountToken: acctB,
        deviceId: deviceB,
        signedTransactionInfo: boundJws,
      }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    }),
  );
  assert.equal(conflictRes.status, 403);

  // Account A activates with consent = true and accountSecret.
  const verifyRes = await handler(
    new Request("https://billing.teyrin.app/v1/store/apple/verify", {
      body: JSON.stringify({
        accountSecret: secretA,
        appAccountToken: acctA,
        consumptionConsent: true,
        deviceId: deviceA1,
        signedTransactionInfo: boundJws,
      }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    }),
  );
  assert.equal(verifyRes.status, 200);
  const { licence } = (await verifyRes.json()) as { licence: string };

  // Plaintext appAccountToken copied from JWS WITHOUT matching accountSecret is refused (403).
  const copiedTokenOnly = await handler(
    new Request("https://billing.teyrin.app/v1/store/apple/verify", {
      body: JSON.stringify({
        appAccountToken: acctA,
        deviceId: deviceA2,
        signedTransactionInfo: boundJws,
      }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    }),
  );
  assert.equal(copiedTokenOnly.status, 403);

  // Second device belonging to the SAME account A WITH matching accountSecret succeeds.
  const secondDeviceSameAcct = await handler(
    new Request("https://billing.teyrin.app/v1/store/apple/verify", {
      body: JSON.stringify({
        accountSecret: secretA,
        appAccountToken: acctA,
        deviceId: deviceA2,
        signedTransactionInfo: boundJws,
      }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    }),
  );
  assert.equal(secondDeviceSameAcct.status, 200);

  // Unrelated account B cannot activate a request-bound receipt (even if JWS had no appAccountToken).
  const unboundJws = signAppleTestJws({
    leafPrivateKey: chain.leaf.privateKey,
    payload: {
      bundleId: "com.teyrin.companion",
      environment: "Production",
      expiresDate,
      originalTransactionId: "3000002",
      productId: "com.teyrin.sub.plus.monthly",
      purchaseDate: nowMs - 10_000,
      signedDate: nowMs - 10_000,
      transactionId: "3000002",
    },
    x5cDers: chain.x5cDers,
  });
  assert.equal(
    (
      await handler(
        new Request("https://billing.teyrin.app/v1/store/apple/verify", {
          body: JSON.stringify({
            appAccountToken: acctA,
            deviceId: deviceA1,
            signedTransactionInfo: unboundJws,
          }),
          headers: { "Content-Type": "application/json" },
          method: "POST",
        }),
      )
    ).status,
    200,
  );
  // Different account B gets 403 account_mismatch.
  const hijackWithOtherAcct = await handler(
    new Request("https://billing.teyrin.app/v1/store/apple/verify", {
      body: JSON.stringify({
        appAccountToken: acctB,
        deviceId: deviceB,
        signedTransactionInfo: unboundJws,
      }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    }),
  );
  assert.equal(hijackWithOtherAcct.status, 403);
  // Omitting appAccountToken on an unrelated device also gets 403 account_mismatch.
  const hijackNoToken = await handler(
    new Request("https://billing.teyrin.app/v1/store/apple/verify", {
      body: JSON.stringify({
        deviceId: deviceB,
        signedTransactionInfo: unboundJws,
      }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    }),
  );
  assert.equal(hijackNoToken.status, 403);

  // Opt-out via POST /v1/store/apple/consumption-consent immediately suppresses CONSUMPTION_REQUEST!
  const optOutRes = await handler(
    new Request(
      "https://billing.teyrin.app/v1/store/apple/consumption-consent",
      {
        body: JSON.stringify({ consumptionConsent: false, licence }),
        headers: { "Content-Type": "application/json" },
        method: "POST",
      },
    ),
  );
  assert.equal(optOutRes.status, 200);
  assert.deepEqual(await optOutRes.json(), {
    consumptionConsent: false,
    ok: true,
  });

  const makeConsumptionNotif = (uuid: string) =>
    signAppleTestJws({
      leafPrivateKey: chain.leaf.privateKey,
      payload: {
        data: { environment: "Production", signedTransactionInfo: boundJws },
        notificationType: "CONSUMPTION_REQUEST",
        notificationUUID: uuid,
        signedDate: nowMs + 1_000,
      },
      x5cDers: chain.x5cDers,
    });

  const afterOptOut = await handler(
    new Request("https://billing.teyrin.app/v1/webhooks/apple", {
      body: JSON.stringify({ signedPayload: makeConsumptionNotif("c-optout") }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    }),
  );
  assert.equal(afterOptOut.status, 200);
  assert.deepEqual(await afterOptOut.json(), {
    consumptionSent: false,
    ok: true,
  });
  assert.equal(consumptionCalls, 0);

  // Opt back in, record real 90% spend at exact period key (`row.paid_through` = expiresDate),
  // and verify consumptionStatus === 3 (Fully consumed) + honest Undeclared fields!
  assert.equal(
    (
      await handler(
        new Request(
          "https://billing.teyrin.app/v1/store/apple/consumption-consent",
          {
            body: JSON.stringify({ consumptionConsent: true, licence }),
            headers: { "Content-Type": "application/json" },
            method: "POST",
          },
        ),
      )
    ).status,
    200,
  );
  db.prepare(
    "INSERT INTO model_spending (subscription_id, period, used) VALUES (?, ?, ?)",
  ).run(
    "apple_3000001",
    expiresDate,
    Math.floor(ALLOWANCE_PER_SEAT_BY_PLAN.professional * 0.9),
  );

  const highSpendRes = await handler(
    new Request("https://billing.teyrin.app/v1/webhooks/apple", {
      body: JSON.stringify({
        signedPayload: makeConsumptionNotif("c-highspend"),
      }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    }),
  );
  assert.equal(highSpendRes.status, 200);
  assert.deepEqual(await highSpendRes.json(), {
    consumptionSent: true,
    ok: true,
  });
  assert.equal(consumptionCalls, 1);
  assert.equal(lastConsumptionBody?.["consumptionStatus"], 3);
  assert.equal(lastConsumptionBody?.["appAccountToken"], acctA);
  assert.equal(lastConsumptionBody?.["lifetimeDollarsPurchased"], 0);
  assert.equal(lastConsumptionBody?.["lifetimeDollarsRefunded"], 0);
  assert.equal(lastConsumptionBody?.["playTime"], 0);
  assert.equal(lastConsumptionBody?.["userStatus"], 0);
  assert.equal(lastConsumptionBody?.["sampleContentProvided"], false);

  // Month 1 (0% spend) vs Month 2 (90% spend): CONSUMPTION_REQUEST for Month 1 must report
  // consumptionStatus: 1 (Month 1 spend), NEVER Month 2's 90% spend!
  const month2Expires = expiresDate + 30 * DAY_MS;
  const month2Jws = signAppleTestJws({
    leafPrivateKey: chain.leaf.privateKey,
    payload: {
      appAccountToken: acctA,
      bundleId: "com.teyrin.companion",
      environment: "Production",
      expiresDate: month2Expires,
      originalTransactionId: "3000001",
      productId: "com.teyrin.sub.plus.monthly",
      purchaseDate: expiresDate,
      signedDate: expiresDate,
      transactionId: "3000001-m2",
    },
    x5cDers: chain.x5cDers,
  });
  assert.equal(
    (
      await handler(
        new Request("https://billing.teyrin.app/v1/store/apple/verify", {
          body: JSON.stringify({
            appAccountToken: acctA,
            deviceId: deviceA1,
            signedTransactionInfo: month2Jws,
          }),
          headers: { "Content-Type": "application/json" },
          method: "POST",
        }),
      )
    ).status,
    200,
  );
  // Clear Month 1 spend (0%) and record 90% spend strictly on Month 2!
  db.prepare(
    "DELETE FROM model_spending WHERE subscription_id = ? AND period = ?",
  ).run("apple_3000001", expiresDate);
  db.prepare(
    "INSERT INTO model_spending (subscription_id, period, used) VALUES (?, ?, ?)",
  ).run(
    "apple_3000001",
    month2Expires,
    Math.floor(ALLOWANCE_PER_SEAT_BY_PLAN.professional * 0.9),
  );

  // CONSUMPTION_REQUEST for Month 1 (boundJws) must report consumptionStatus === 1 (0% spend)!
  const month1ConsumptionRes = await handler(
    new Request("https://billing.teyrin.app/v1/webhooks/apple", {
      body: JSON.stringify({
        signedPayload: makeConsumptionNotif("c-month1-zero"),
      }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    }),
  );
  assert.equal(month1ConsumptionRes.status, 200);
  assert.deepEqual(await month1ConsumptionRes.json(), {
    consumptionSent: true,
    ok: true,
  });
  assert.equal(
    lastConsumptionBody?.["consumptionStatus"],
    1,
    "Month 1 CONSUMPTION_REQUEST must report Month 1 spend (0%), not Month 2 spend",
  );

  // CONSUMPTION_REQUEST for Month 2 (month2Jws) reports consumptionStatus === 3 (90% spend)!
  const month2Notif = signAppleTestJws({
    leafPrivateKey: chain.leaf.privateKey,
    payload: {
      data: { environment: "Production", signedTransactionInfo: month2Jws },
      notificationType: "CONSUMPTION_REQUEST",
      notificationUUID: "c-month2-high",
      signedDate: nowMs + 2_000,
    },
    x5cDers: chain.x5cDers,
  });
  const month2ConsumptionRes = await handler(
    new Request("https://billing.teyrin.app/v1/webhooks/apple", {
      body: JSON.stringify({ signedPayload: month2Notif }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    }),
  );
  assert.equal(month2ConsumptionRes.status, 200);
  assert.equal(lastConsumptionBody?.["consumptionStatus"], 3);

  // When Apple's Consumption API returns HTTP 500, webhook honestly returns consumptionSent: false!
  appleConsumptionStatus = 500;
  const failedAppleRes = await handler(
    new Request("https://billing.teyrin.app/v1/webhooks/apple", {
      body: JSON.stringify({
        signedPayload: makeConsumptionNotif("c-apple500"),
      }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    }),
  );
  assert.equal(failedAppleRes.status, 200);
  assert.deepEqual(await failedAppleRes.json(), {
    consumptionSent: false,
    ok: true,
  });
  assert.equal(consumptionCalls, 4);
});

test("Apple monotonic ordering protects newer active plan from older expired transactions, and REFUND_REVERSED restores only unexpired periods", async () => {
  const startMs = Date.UTC(2026, 11, 29, 12, 0, 0);
  let clockMs = startMs;
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const chain = buildTestAppleChain(startMs);
  const { sqlDb } = sqliteDb();

  const handler = createBillingHandler({
    database: sqlDb,
    licencePrivateKey: privateKey,
    mobileStores: {
      apple: {
        bundleId: "com.teyrin.companion",
        trustedRootFingerprints: [chain.rootFingerprint],
      },
    },
    now: () => clockMs,
    pricePlans: {},
    stripeSecretKey: "sk_live_123",
    stripeWebhookSecret: "whsec_live_123",
    testMode: false,
  });

  const phoneId = "11111111-2222-4333-8444-555555555599";
  const month1Expires = startMs - 2 * DAY_MS;
  const month2Expires = startMs + 28 * DAY_MS;

  const month2Jws = signAppleTestJws({
    leafPrivateKey: chain.leaf.privateKey,
    payload: {
      bundleId: "com.teyrin.companion",
      environment: "Production",
      expiresDate: month2Expires,
      originalTransactionId: "4000001",
      productId: "com.teyrin.sub.pro.monthly",
      purchaseDate: startMs - 2 * DAY_MS,
      signedDate: startMs - 1_000,
      transactionId: "4000002",
    },
    x5cDers: chain.x5cDers,
  });

  // Activate Month 2 (Pro, active).
  const m2Res = await handler(
    new Request("https://billing.teyrin.app/v1/store/apple/verify", {
      body: JSON.stringify({
        deviceId: phoneId,
        signedTransactionInfo: month2Jws,
      }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    }),
  );
  assert.equal(m2Res.status, 200);
  const { licence } = (await m2Res.json()) as { licence: string };

  // Replay an OLDER expired Month 1 JWS (even with a newer signedDate!) -> MUST NOT overwrite Month 2!
  const staleMonth1Jws = signAppleTestJws({
    leafPrivateKey: chain.leaf.privateKey,
    payload: {
      bundleId: "com.teyrin.companion",
      environment: "Production",
      expiresDate: month1Expires,
      originalTransactionId: "4000001",
      productId: "com.teyrin.sub.cloud_sync.monthly",
      purchaseDate: startMs - 32 * DAY_MS,
      signedDate: startMs + 5_000,
      transactionId: "4000001",
    },
    x5cDers: chain.x5cDers,
  });
  const staleVerify = await handler(
    new Request("https://billing.teyrin.app/v1/store/apple/verify", {
      body: JSON.stringify({
        deviceId: phoneId,
        signedTransactionInfo: staleMonth1Jws,
      }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    }),
  );
  assert.equal(staleVerify.status, 410);

  // Delayed EXPIRED webhook for Month 1 must also NOT overwrite active Month 2!
  const staleExpiredNotif = signAppleTestJws({
    leafPrivateKey: chain.leaf.privateKey,
    payload: {
      data: {
        environment: "Production",
        signedTransactionInfo: staleMonth1Jws,
      },
      notificationType: "EXPIRED",
      notificationUUID: "notif-stale-expired-m1",
      signedDate: startMs + 6_000,
    },
    x5cDers: chain.x5cDers,
  });
  const staleWebhookRes = await handler(
    new Request("https://billing.teyrin.app/v1/webhooks/apple", {
      body: JSON.stringify({ signedPayload: staleExpiredNotif }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    }),
  );
  assert.equal(staleWebhookRes.status, 200);
  assert.deepEqual(await staleWebhookRes.json(), { ignored: true, ok: true });

  // Active Month 2 Pro plan is untouched!
  const renewStillActive = await handler(
    new Request("https://billing.teyrin.app/v1/renew", {
      body: JSON.stringify({ licence }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    }),
  );
  assert.equal(renewStillActive.status, 200);
  const renewedLic = verifyLicence(
    ((await renewStillActive.json()) as { licence: string }).licence,
    publicKey,
  );
  assert.equal(renewedLic?.plan, "pro");
  assert.equal(renewedLic?.paidThrough, month2Expires);

  // REFUND revokes Month 2 immediately -> /v1/renew returns 410.
  const refundNotif = signAppleTestJws({
    leafPrivateKey: chain.leaf.privateKey,
    payload: {
      data: { environment: "Production", signedTransactionInfo: month2Jws },
      notificationType: "REFUND",
      notificationUUID: "notif-m2-refund",
      signedDate: startMs + 10_000,
    },
    x5cDers: chain.x5cDers,
  });
  assert.equal(
    (
      await handler(
        new Request("https://billing.teyrin.app/v1/webhooks/apple", {
          body: JSON.stringify({ signedPayload: refundNotif }),
          headers: { "Content-Type": "application/json" },
          method: "POST",
        }),
      )
    ).status,
    200,
  );
  assert.equal(
    (
      await handler(
        new Request("https://billing.teyrin.app/v1/renew", {
          body: JSON.stringify({ licence }),
          headers: { "Content-Type": "application/json" },
          method: "POST",
        }),
      )
    ).status,
    410,
  );

  // REFUND_REVERSED while expiresDate > nowMs clears revocation & restores access!
  const reverseNotif = signAppleTestJws({
    leafPrivateKey: chain.leaf.privateKey,
    payload: {
      data: { environment: "Production", signedTransactionInfo: month2Jws },
      notificationType: "REFUND_REVERSED",
      notificationUUID: "notif-m2-reversed",
      signedDate: startMs + 20_000,
    },
    x5cDers: chain.x5cDers,
  });
  const revRes = await handler(
    new Request("https://billing.teyrin.app/v1/webhooks/apple", {
      body: JSON.stringify({ signedPayload: reverseNotif }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    }),
  );
  assert.equal(revRes.status, 200);
  assert.deepEqual(await revRes.json(), { ok: true, restored: true });

  const renewRestored = await handler(
    new Request("https://billing.teyrin.app/v1/renew", {
      body: JSON.stringify({ licence }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    }),
  );
  assert.equal(renewRestored.status, 200);
  assert.equal(
    verifyLicence(
      ((await renewRestored.json()) as { licence: string }).licence,
      publicKey,
    )?.paidThrough,
    month2Expires,
  );

  // Out-of-order REFUND_REVERSED (T+25s) arriving AFTER a newer REFUND (T+30s) MUST NOT
  // clear revoked_subscriptions or revive the revoked plan!
  const refundNewerNotif = signAppleTestJws({
    leafPrivateKey: chain.leaf.privateKey,
    payload: {
      data: { environment: "Production", signedTransactionInfo: month2Jws },
      notificationType: "REFUND",
      notificationUUID: "notif-m2-refund-newer",
      signedDate: startMs + 30_000,
    },
    x5cDers: chain.x5cDers,
  });
  await handler(
    new Request("https://billing.teyrin.app/v1/webhooks/apple", {
      body: JSON.stringify({ signedPayload: refundNewerNotif }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    }),
  );
  const staleOutOfOrderReverseNotif = signAppleTestJws({
    leafPrivateKey: chain.leaf.privateKey,
    payload: {
      data: { environment: "Production", signedTransactionInfo: month2Jws },
      notificationType: "REFUND_REVERSED",
      notificationUUID: "notif-m2-reversed-out-of-order",
      signedDate: startMs + 25_000,
    },
    x5cDers: chain.x5cDers,
  });
  const oooRevRes = await handler(
    new Request("https://billing.teyrin.app/v1/webhooks/apple", {
      body: JSON.stringify({ signedPayload: staleOutOfOrderReverseNotif }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    }),
  );
  assert.equal(oooRevRes.status, 200);
  assert.deepEqual(await oooRevRes.json(), { ok: true, restored: false });
  assert.equal(
    (
      await handler(
        new Request("https://billing.teyrin.app/v1/renew", {
          body: JSON.stringify({ licence }),
          headers: { "Content-Type": "application/json" },
          method: "POST",
        }),
      )
    ).status,
    410,
    "out-of-order REFUND_REVERSED must not undo a newer REFUND",
  );
  // Also confirm revoked_subscriptions was NOT deleted (replaying month2Jws still stays 410)!
  assert.equal(
    (
      await handler(
        new Request("https://billing.teyrin.app/v1/store/apple/verify", {
          body: JSON.stringify({
            deviceId: phoneId,
            signedTransactionInfo: month2Jws,
          }),
          headers: { "Content-Type": "application/json" },
          method: "POST",
        }),
      )
    ).status,
    410,
  );

  // If REFUND_REVERSED arrives AFTER expiresDate has already passed, it clears revocation
  // without reviving an expired period!
  clockMs = month2Expires + DAY_MS;
  const lateReverseNotif = signAppleTestJws({
    leafPrivateKey: chain.leaf.privateKey,
    payload: {
      data: { environment: "Production", signedTransactionInfo: month2Jws },
      notificationType: "REFUND_REVERSED",
      notificationUUID: "notif-m2-reversed-late",
      signedDate: clockMs,
    },
    x5cDers: chain.x5cDers,
  });
  const lateRevRes = await handler(
    new Request("https://billing.teyrin.app/v1/webhooks/apple", {
      body: JSON.stringify({ signedPayload: lateReverseNotif }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    }),
  );
  assert.equal(lateRevRes.status, 200);
  assert.deepEqual(await lateRevRes.json(), { ok: true, restored: false });
  assert.equal(
    (
      await handler(
        new Request("https://billing.teyrin.app/v1/renew", {
          body: JSON.stringify({ licence }),
          headers: { "Content-Type": "application/json" },
          method: "POST",
        }),
      )
    ).status,
    410,
  );
});

test("Apple App Review Sandbox purchases succeed in live mode (testMode: false) with $0.25 cap, 24h licence, and paid-revenue isolation", async () => {
  const nowMs = Date.UTC(2026, 11, 29, 12, 0, 0);
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const chain = buildTestAppleChain(nowMs);
  const { sqlDb } = sqliteDb();

  // Verify billingOptionsFrom defaults Apple allowSandbox: true even when STRIPE_TEST_MODE = "false"!
  const liveOpts = billingOptionsFrom({
    DB: sqlDb,
    DEEPINFRA_API_KEY: "di_live",
    LICENCE_PRIVATE_KEY: privateKey
      .export({ format: "pem", type: "pkcs8" })
      .toString(),
    MODEL_REQUESTS: { limit: async () => ({ success: true }) },
    MODEL_SUPPLIERS: "deepinfra",
    STRIPE_PRICE_PLANS: '{"price_1":"professional"}',
    STRIPE_SECRET_KEY: "sk_live_123",
    STRIPE_TEST_MODE: "false",
    STRIPE_WEBHOOK_SECRET: "whsec_live_123",
  });
  assert.equal(liveOpts.testMode, false);
  assert.equal(liveOpts.mobileStores?.apple?.allowSandbox, true);

  const handler = createBillingHandler({
    database: sqlDb,
    licencePrivateKey: privateKey,
    mobileStores: {
      apple: {
        bundleId: "com.teyrin.companion",
        trustedRootFingerprints: [chain.rootFingerprint],
      },
    },
    now: () => nowMs,
    pricePlans: {},
    stripeSecretKey: "sk_live_123",
    stripeWebhookSecret: "whsec_live_123",
    testMode: false,
  });

  const reviewerPhone = "11111111-2222-4333-8444-555555555577";
  const paidPhone = "11111111-2222-4333-8444-555555555588";

  const sandboxJws = signAppleTestJws({
    leafPrivateKey: chain.leaf.privateKey,
    payload: {
      bundleId: "com.teyrin.companion",
      environment: "Sandbox",
      expiresDate: nowMs + 30 * DAY_MS,
      originalTransactionId: "5000001",
      productId: "com.teyrin.sub.pro.monthly",
      purchaseDate: nowMs - 1_000,
      signedDate: nowMs - 1_000,
      transactionId: "5000001",
    },
    x5cDers: chain.x5cDers,
  });

  const sbRes = await handler(
    new Request("https://billing.teyrin.app/v1/store/apple/verify", {
      body: JSON.stringify({
        deviceId: reviewerPhone,
        signedTransactionInfo: sandboxJws,
      }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    }),
  );
  assert.equal(sbRes.status, 200);
  const sbBody = (await sbRes.json()) as {
    licence: string;
    subscription: { environment: string; id: string; plan: string };
  };
  assert.equal(sbBody.subscription.environment, "sandbox");
  assert.equal(sbBody.subscription.id, "apple_sandbox_5000001");
  assert.equal(sbBody.subscription.plan, "pro");

  const sbLic = verifyLicence(sbBody.licence, publicKey);
  assert.ok(sbLic);
  assert.equal(
    sbLic.expiresAt - sbLic.issuedAt,
    DAY_MS,
    "sandbox licence must have short 24h lifetime",
  );

  // /v1/renew also enforces 24h licence lifetime on sandbox subscriptions.
  const sbRenew = await handler(
    new Request("https://billing.teyrin.app/v1/renew", {
      body: JSON.stringify({ licence: sbBody.licence }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    }),
  );
  assert.equal(sbRenew.status, 200);
  const sbRenewedLic = verifyLicence(
    ((await sbRenew.json()) as { licence: string }).licence,
    publicKey,
  );
  assert.equal(sbRenewedLic!.expiresAt - sbRenewedLic!.issuedAt, DAY_MS);

  // /v1/usage enforces the $0.25 (250,000 micro-USD) sandbox allowance cap instead of $20 Pro!
  const sbUsageRes = await handler(
    new Request("https://billing.teyrin.app/v1/usage", {
      body: JSON.stringify({ licence: sbBody.licence }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    }),
  );
  assert.equal(sbUsageRes.status, 200);
  const sbUsage = (await sbUsageRes.json()) as {
    monthly: { limitMicroUsd: number };
  };
  assert.equal(
    sbUsage.monthly.limitMicroUsd,
    SANDBOX_STORE_ALLOWANCE_MICRO_USD,
  );

  // A Production purchase with the SAME originalTransactionId stays completely isolated!
  const prodJws = signAppleTestJws({
    leafPrivateKey: chain.leaf.privateKey,
    payload: {
      bundleId: "com.teyrin.companion",
      environment: "Production",
      expiresDate: nowMs + 30 * DAY_MS,
      originalTransactionId: "5000001",
      productId: "com.teyrin.sub.pro.monthly",
      purchaseDate: nowMs - 1_000,
      signedDate: nowMs - 1_000,
      transactionId: "5000001",
    },
    x5cDers: chain.x5cDers,
  });
  const prodRes = await handler(
    new Request("https://billing.teyrin.app/v1/store/apple/verify", {
      body: JSON.stringify({
        deviceId: paidPhone,
        signedTransactionInfo: prodJws,
      }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    }),
  );
  assert.equal(prodRes.status, 200);
  const prodBody = (await prodRes.json()) as {
    licence: string;
    subscription: { environment: string; id: string };
  };
  assert.equal(prodBody.subscription.environment, "production");
  assert.equal(prodBody.subscription.id, "apple_5000001");
  const prodUsage = (await (
    await handler(
      new Request("https://billing.teyrin.app/v1/usage", {
        body: JSON.stringify({ licence: prodBody.licence }),
        headers: { "Content-Type": "application/json" },
        method: "POST",
      }),
    )
  ).json()) as { monthly: { limitMicroUsd: number } };
  assert.equal(prodUsage.monthly.limitMicroUsd, ALLOWANCE_PER_SEAT_BY_PLAN.pro);
});

test("Google Play Billing verification acknowledges pending purchases, restores highest plan, and revokes on RTDN voided purchase", async () => {
  const nowMs = Date.UTC(2026, 11, 29, 12, 0, 0);
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const googleRsa = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const googlePrivatePem = googleRsa.privateKey.export({
    format: "pem",
    type: "pkcs8",
  }) as string;
  const { sqlDb } = sqliteDb();

  let ackCount = 0;
  const handler = createBillingHandler({
    database: sqlDb,
    fetcher: async (input) => {
      const url = String(input);
      if (url === "https://oauth2.googleapis.com/token") {
        return Response.json({ access_token: ["oauth", "tok", "1"].join("-") });
      }
      if (url.includes("/tokens/tok_pro_1")) {
        if (url.endsWith(":acknowledge")) {
          ackCount += 1;
          return new Response(null, { status: 204 });
        }
        return Response.json({
          acknowledgementState: "ACKNOWLEDGEMENT_STATE_PENDING",
          latestOrderId: "GPA.1234-5678-9012-34567",
          lineItems: [
            {
              expiryTime: new Date(nowMs + 30 * DAY_MS).toISOString(),
              productId: "com.teyrin.sub.pro.monthly",
            },
          ],
          subscriptionState: "SUBSCRIPTION_STATE_ACTIVE",
        });
      }
      if (url.includes("/tokens/tok_sync_1")) {
        return Response.json({
          acknowledgementState: "ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED",
          lineItems: [
            {
              expiryTime: new Date(nowMs + 30 * DAY_MS).toISOString(),
              productId: "com.teyrin.sub.cloud_sync.monthly",
            },
          ],
          subscriptionState: "SUBSCRIPTION_STATE_ACTIVE",
        });
      }
      return new Response("not found", { status: 404 });
    },
    licencePrivateKey: privateKey,
    mobileStores: {
      google: {
        packageName: "com.teyrin.companion",
        serviceAccountEmail: "billing@teyrin.iam.gserviceaccount.com",
        serviceAccountPrivateKeyPem: googlePrivatePem,
        webhookSecret: ["play", "rtdn", "sec", "xyz"].join("-"),
      },
    },
    now: () => nowMs,
    pricePlans: {},
    sandboxAccessKey: "test-sandbox-key",
    stripeSecretKey: "sk_test_123",
    stripeWebhookSecret: "whsec_test_123",
    testMode: true,
  });

  const androidDeviceId = "33333333-4444-4555-8666-777777777773";

  // 1. Verify pending Pro purchase -> auto-acknowledges & returns Pro licence:
  const verifyRes = await handler(
    new Request("https://billing.teyrin.app/v1/store/google/verify", {
      body: JSON.stringify({
        deviceId: androidDeviceId,
        deviceName: "Pixel 9",
        productId: "com.teyrin.sub.pro.monthly",
        purchaseToken: "tok_pro_1",
      }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    }),
  );
  assert.equal(verifyRes.status, 200);
  assert.equal(
    ackCount,
    1,
    "Unacknowledged Play purchase must be acknowledged",
  );
  const verifyBody = (await verifyRes.json()) as {
    licence: string;
    subscription: { plan: string; store: string };
  };
  assert.equal(verifyBody.subscription.plan, "pro");
  assert.equal(verifyBody.subscription.store, "google");
  const lic = verifyLicence(verifyBody.licence, publicKey);
  assert.ok(lic);
  assert.equal(lic.plan, "pro");

  // 2. Restore with both Cloud Sync and Pro picks highest active plan (Pro):
  const restoreRes = await handler(
    new Request("https://billing.teyrin.app/v1/store/restore", {
      body: JSON.stringify({
        deviceId: androidDeviceId,
        purchases: [
          {
            productId: "com.teyrin.sub.cloud_sync.monthly",
            purchaseToken: "tok_sync_1",
          },
          {
            productId: "com.teyrin.sub.pro.monthly",
            purchaseToken: "tok_pro_1",
          },
        ],
        store: "google",
      }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    }),
  );
  assert.equal(restoreRes.status, 200);
  const restored = (await restoreRes.json()) as {
    subscription: { plan: string };
  };
  assert.equal(restored.subscription.plan, "pro");

  // 3. Google RTDN rejects missing/bad secret:
  const badSecretRes = await handler(
    new Request("https://billing.teyrin.app/v1/webhooks/google", {
      body: JSON.stringify({ message: { data: "e30=", messageId: "m1" } }),
      headers: {
        "Content-Type": "application/json",
        "X-Teyrin-Webhook-Secret": "wrong-secret",
      },
      method: "POST",
    }),
  );
  assert.equal(badSecretRes.status, 401);

  // 4. Voided purchase RTDN revokes immediately:
  const voidRes = await handler(
    new Request("https://billing.teyrin.app/v1/webhooks/google", {
      body: JSON.stringify(
        makePubSubBody("pubsub-void-1", {
          eventTimeMillis: nowMs + 5_000,
          packageName: "com.teyrin.companion",
          voidedPurchaseNotification: {
            orderId: "GPA.1234-5678-9012-34567",
            productType: 1,
            purchaseToken: "tok_pro_1",
          },
        }),
      ),
      headers: {
        "Content-Type": "application/json",
        "X-Teyrin-Webhook-Secret": ["play", "rtdn", "sec", "xyz"].join("-"),
      },
      method: "POST",
    }),
  );
  assert.equal(voidRes.status, 200);

  const renewAfterVoid = await handler(
    new Request("https://billing.teyrin.app/v1/renew", {
      body: JSON.stringify({ licence: verifyBody.licence }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    }),
  );
  assert.equal(renewAfterVoid.status, 410);
});

test("Google Play RTDN verifies Pub/Sub OIDC JWTs, supports ?token= fallback, and handles renewal (2) & revocation (12) WITHOUT subscriptionId", async () => {
  const nowMs = Date.UTC(2026, 11, 29, 12, 0, 0);
  const nowSec = Math.floor(nowMs / 1_000);
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const publisherRsa = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const oidcRsa = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const wrongOidcRsa = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const oidcJwk = {
    ...(oidcRsa.publicKey.export({ format: "jwk" }) as Record<string, unknown>),
    alg: "RS256",
    kid: "google-key-1",
    use: "sig",
  };
  const { sqlDb } = sqliteDb();

  let currentExpiry = nowMs + 30 * DAY_MS;
  let publisherLookups = 0;

  const pubsubEmail = "pubsub-push@teyrin.iam.gserviceaccount.com";
  const webhookUrl = "https://billing.teyrin.app/v1/webhooks/google";
  const fallbackSecret = ["rtdn", "query", "fallback", "secret"].join("-");

  const handler = createBillingHandler({
    database: sqlDb,
    fetcher: async (input) => {
      const url = String(input);
      if (url === GOOGLE_OAUTH2_CERTS_URL) {
        return Response.json({ keys: [oidcJwk] });
      }
      if (url === "https://oauth2.googleapis.com/token") {
        return Response.json({ access_token: "oauth-tok-rtdn" });
      }
      if (url.includes("/tokens/tok_rtdn_1")) {
        publisherLookups += 1;
        return Response.json({
          acknowledgementState: "ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED",
          lineItems: [
            {
              expiryTime: new Date(currentExpiry).toISOString(),
              productId: "com.teyrin.sub.plus.monthly",
            },
          ],
          subscriptionState: "SUBSCRIPTION_STATE_ACTIVE",
        });
      }
      return new Response("not found", { status: 404 });
    },
    licencePrivateKey: privateKey,
    mobileStores: {
      google: {
        packageName: "com.teyrin.companion",
        pubsubAudience: webhookUrl,
        pubsubServiceAccountEmail: pubsubEmail,
        serviceAccountEmail: "billing@teyrin.iam.gserviceaccount.com",
        serviceAccountPrivateKeyPem: publisherRsa.privateKey.export({
          format: "pem",
          type: "pkcs8",
        }) as string,
        webhookSecret: fallbackSecret,
      },
    },
    now: () => nowMs,
    pricePlans: {},
    stripeSecretKey: "sk_live_123",
    stripeWebhookSecret: "whsec_live_123",
    testMode: false,
  });

  const androidId = "33333333-4444-4555-8666-777777777711";
  const initRes = await handler(
    new Request("https://billing.teyrin.app/v1/store/google/verify", {
      body: JSON.stringify({
        deviceId: androidId,
        purchaseToken: "tok_rtdn_1",
      }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    }),
  );
  assert.equal(initRes.status, 200);
  const { licence } = (await initRes.json()) as { licence: string };
  assert.equal(publisherLookups, 1);

  const validClaims = {
    aud: webhookUrl,
    email: pubsubEmail,
    email_verified: true,
    exp: nowSec + 300,
    iat: nowSec - 10,
    iss: "https://accounts.google.com",
  };

  // Reject invalid OIDC JWT variants (wrong signature, unverified email, wrong email, wrong aud, expired, alg=none).
  const badJwts = [
    signGoogleOidcJwt({
      kid: "google-key-1",
      payload: validClaims,
      privateKey: wrongOidcRsa.privateKey,
    }),
    signGoogleOidcJwt({
      kid: "google-key-1",
      payload: { ...validClaims, email_verified: false },
      privateKey: oidcRsa.privateKey,
    }),
    signGoogleOidcJwt({
      kid: "google-key-1",
      payload: {
        ...validClaims,
        email: "attacker@evil.iam.gserviceaccount.com",
      },
      privateKey: oidcRsa.privateKey,
    }),
    signGoogleOidcJwt({
      kid: "google-key-1",
      payload: { ...validClaims, aud: "https://other.example/webhook" },
      privateKey: oidcRsa.privateKey,
    }),
    signGoogleOidcJwt({
      kid: "google-key-1",
      payload: { ...validClaims, exp: nowSec - 5 },
      privateKey: oidcRsa.privateKey,
    }),
    signGoogleOidcJwt({
      alg: "none",
      kid: "google-key-1",
      payload: validClaims,
      privateKey: oidcRsa.privateKey,
    }),
  ];
  for (const badJwt of badJwts) {
    const res = await handler(
      new Request(webhookUrl, {
        body: JSON.stringify(makePubSubBody("bad-jwt-msg", {})),
        headers: {
          Authorization: `Bearer ${badJwt}`,
          "Content-Type": "application/json",
        },
        method: "POST",
      }),
    );
    assert.equal(res.status, 401);
  }

  // Valid OIDC JWT + renewal notificationType: 2 WITHOUT subscriptionId -> looks up Publisher API and extends paidThrough!
  currentExpiry = nowMs + 60 * DAY_MS;
  const goodJwt = signGoogleOidcJwt({
    kid: "google-key-1",
    payload: validClaims,
    privateKey: oidcRsa.privateKey,
  });
  const renewNotifRes = await handler(
    new Request(webhookUrl, {
      body: JSON.stringify(
        makePubSubBody("rtdn-renew-no-subid", {
          eventTimeMillis: nowMs + 1_000,
          packageName: "com.teyrin.companion",
          subscriptionNotification: {
            notificationType: 2, // SUBSCRIPTION_RENEWED (NO subscriptionId!)
            purchaseToken: "tok_rtdn_1",
          },
        }),
      ),
      headers: {
        Authorization: `Bearer ${goodJwt}`,
        "Content-Type": "application/json",
      },
      method: "POST",
    }),
  );
  assert.equal(renewNotifRes.status, 200);
  assert.deepEqual(await renewNotifRes.json(), { ok: true });
  assert.equal(
    publisherLookups,
    2,
    "renewal without subscriptionId must trigger Publisher lookup",
  );

  const renewedLicRes = await handler(
    new Request("https://billing.teyrin.app/v1/renew", {
      body: JSON.stringify({ licence }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    }),
  );
  assert.equal(renewedLicRes.status, 200);
  assert.equal(
    verifyLicence(
      ((await renewedLicRes.json()) as { licence: string }).licence,
      publicKey,
    )?.paidThrough,
    currentExpiry,
  );

  // Optional ?token= fallback + revocation notificationType: 12 WITHOUT subscriptionId -> revokes immediately & /v1/renew fails (410)!
  const wrongTokenRes = await handler(
    new Request(`${webhookUrl}?token=wrong`, {
      body: JSON.stringify(makePubSubBody("bad-qtok", {})),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    }),
  );
  assert.equal(wrongTokenRes.status, 401);

  const revokeNotifRes = await handler(
    new Request(`${webhookUrl}?token=${encodeURIComponent(fallbackSecret)}`, {
      body: JSON.stringify(
        makePubSubBody("rtdn-revoke-no-subid", {
          eventTimeMillis: nowMs + 2_000,
          packageName: "com.teyrin.companion",
          subscriptionNotification: {
            notificationType: 12, // SUBSCRIPTION_REVOKED (NO subscriptionId!)
            purchaseToken: "tok_rtdn_1",
          },
        }),
      ),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    }),
  );
  assert.equal(revokeNotifRes.status, 200);
  assert.deepEqual(await revokeNotifRes.json(), { ok: true, revoked: true });

  const renewAfterRevoke = await handler(
    new Request("https://billing.teyrin.app/v1/renew", {
      body: JSON.stringify({ licence }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    }),
  );
  assert.equal(
    renewAfterRevoke.status,
    410,
    "/v1/renew must fail with 410 after RTDN revocation without subscriptionId",
  );
});

test("Google Play Account Hold suspends access immediately: active -> grace -> on_hold (denied) -> recovered (restored)", async () => {
  const nowMs = Date.UTC(2026, 11, 29, 12, 0, 0);
  const { privateKey } = generateKeyPairSync("ed25519");
  const googleRsa = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const { sqlDb } = sqliteDb();

  let state = "SUBSCRIPTION_STATE_ACTIVE";
  let expiryMs = nowMs + 30 * DAY_MS;

  const handler = createBillingHandler({
    database: sqlDb,
    fetcher: async (input) => {
      const url = String(input);
      if (url === "https://oauth2.googleapis.com/token") {
        return Response.json({ access_token: "oauth-tok-hold" });
      }
      if (url.includes("/tokens/tok_hold_1")) {
        return Response.json({
          acknowledgementState: "ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED",
          lineItems: [
            {
              expiryTime: new Date(expiryMs).toISOString(),
              productId: "com.teyrin.sub.pro.monthly",
            },
          ],
          subscriptionState: state,
        });
      }
      return new Response("not found", { status: 404 });
    },
    licencePrivateKey: privateKey,
    mobileStores: {
      google: {
        packageName: "com.teyrin.companion",
        serviceAccountEmail: "billing@teyrin.iam.gserviceaccount.com",
        serviceAccountPrivateKeyPem: googleRsa.privateKey.export({
          format: "pem",
          type: "pkcs8",
        }) as string,
        webhookSecret: "hold-secret",
      },
    },
    now: () => nowMs,
    pricePlans: {},
    stripeSecretKey: "sk_live_123",
    stripeWebhookSecret: "whsec_live_123",
    testMode: false,
  });

  const androidId = "33333333-4444-4555-8666-777777777722";
  const verify = () =>
    handler(
      new Request("https://billing.teyrin.app/v1/store/google/verify", {
        body: JSON.stringify({
          deviceId: androidId,
          purchaseToken: "tok_hold_1",
        }),
        headers: { "Content-Type": "application/json" },
        method: "POST",
      }),
    );
  const restore = () =>
    handler(
      new Request("https://billing.teyrin.app/v1/store/restore", {
        body: JSON.stringify({
          deviceId: androidId,
          purchases: [{ purchaseToken: "tok_hold_1" }],
          store: "google",
        }),
        headers: { "Content-Type": "application/json" },
        method: "POST",
      }),
    );
  const renew = (licence: string) =>
    handler(
      new Request("https://billing.teyrin.app/v1/renew", {
        body: JSON.stringify({ licence }),
        headers: { "Content-Type": "application/json" },
        method: "POST",
      }),
    );

  // 1. ACTIVE -> granted (200)
  const activeRes = await verify();
  assert.equal(activeRes.status, 200);
  const { licence } = (await activeRes.json()) as { licence: string };
  assert.equal((await renew(licence)).status, 200);

  // 2. IN_GRACE_PERIOD (even with expiry 1h ago) -> grace allowed (200)
  state = "SUBSCRIPTION_STATE_IN_GRACE_PERIOD";
  expiryMs = nowMs - 60 * 60_000;
  assert.equal((await verify()).status, 200);
  assert.equal((await restore()).status, 200);
  assert.equal((await renew(licence)).status, 200);

  // 3. ON_HOLD (with expiry only 1h ago!) -> DENIED IMMEDIATELY (NO 14-day grace!)
  state = "SUBSCRIPTION_STATE_ON_HOLD";
  expiryMs = nowMs - 60 * 60_000;
  assert.equal(
    (await verify()).status,
    410,
    "direct verify during ON_HOLD must be denied with 410",
  );
  assert.equal(
    (await restore()).status,
    404,
    "restore during ON_HOLD must skip held subscription",
  );
  assert.equal(
    (await renew(licence)).status,
    410,
    "renew during ON_HOLD must be denied with 410",
  );
  const usageDuringHold = await handler(
    new Request("https://billing.teyrin.app/v1/usage", {
      body: JSON.stringify({ licence }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    }),
  );
  assert.equal(
    usageDuringHold.status,
    410,
    "usage/entitlement check during ON_HOLD must be denied with 410",
  );

  // 4. RECOVERED -> RTDN notificationType 1 + verify/restore/renew ALL succeed again (200)!
  state = "SUBSCRIPTION_STATE_ACTIVE";
  expiryMs = nowMs + 30 * DAY_MS;
  const rtdnRecover = await handler(
    new Request("https://billing.teyrin.app/v1/webhooks/google", {
      body: JSON.stringify(
        makePubSubBody("rtdn-recovered-1", {
          eventTimeMillis: nowMs + 1_000,
          packageName: "com.teyrin.companion",
          subscriptionNotification: {
            notificationType: 1, // SUBSCRIPTION_RECOVERED
            purchaseToken: "tok_hold_1",
          },
        }),
      ),
      headers: {
        "Content-Type": "application/json",
        "X-Teyrin-Webhook-Secret": "hold-secret",
      },
      method: "POST",
    }),
  );
  assert.equal(rtdnRecover.status, 200);
  assert.equal((await renew(licence)).status, 200);
  assert.equal((await verify()).status, 200);
  assert.equal((await restore()).status, 200);
});

test("Android plan upgrades/downgrades follow linkedPurchaseToken, preserve original subscriptionId & paired computers, and retire old tokens", async () => {
  const nowMs = Date.UTC(2026, 11, 29, 12, 0, 0);
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const googleRsa = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const { sqlDb } = sqliteDb();

  const acctA = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
  const acctB = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";

  const handler = createBillingHandler({
    database: sqlDb,
    fetcher: async (input) => {
      const url = String(input);
      if (url === "https://oauth2.googleapis.com/token") {
        return Response.json({
          access_token: ["oauth", "tok", "linked"].join("-"),
        });
      }
      if (url.includes("/tokens/tok_v1_plus")) {
        return Response.json({
          acknowledgementState: "ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED",
          lineItems: [
            {
              expiryTime: new Date(nowMs + 30 * DAY_MS).toISOString(),
              productId: "com.teyrin.sub.plus.monthly",
            },
          ],
          subscriptionState: "SUBSCRIPTION_STATE_ACTIVE",
        });
      }
      if (url.includes("/tokens/tok_v2_pro")) {
        return Response.json({
          acknowledgementState: "ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED",
          lineItems: [
            {
              expiryTime: new Date(nowMs + 30 * DAY_MS).toISOString(),
              productId: "com.teyrin.sub.pro.monthly",
            },
          ],
          linkedPurchaseToken: "tok_v1_plus",
          subscriptionState: "SUBSCRIPTION_STATE_ACTIVE",
        });
      }
      if (url.includes("/tokens/tok_v3_sync")) {
        return Response.json({
          acknowledgementState: "ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED",
          lineItems: [
            {
              expiryTime: new Date(nowMs + 30 * DAY_MS).toISOString(),
              productId: "com.teyrin.sub.cloud_sync.monthly",
            },
          ],
          linkedPurchaseToken: "tok_v2_pro",
          subscriptionState: "SUBSCRIPTION_STATE_ACTIVE",
        });
      }
      return new Response("not found", { status: 404 });
    },
    licencePrivateKey: privateKey,
    mobileStores: {
      google: {
        packageName: "com.teyrin.companion",
        serviceAccountEmail: "billing@teyrin.iam.gserviceaccount.com",
        serviceAccountPrivateKeyPem: googleRsa.privateKey.export({
          format: "pem",
          type: "pkcs8",
        }) as string,
        webhookSecret: "linked-secret",
      },
    },
    now: () => nowMs,
    pricePlans: {},
    sandboxAccessKey: "test-sandbox-key",
    stripeSecretKey: "sk_test_123",
    stripeWebhookSecret: "whsec_test_123",
    testMode: true,
  });

  const phoneId = "33333333-4444-4555-8666-777777777733";
  const macId = "44444444-5555-4666-8777-888888888844";

  // 1. Activate initial Plus purchase (tok_v1_plus) bound to acctA and pair a Desktop Mac.
  const v1Res = await handler(
    new Request("https://billing.teyrin.app/v1/store/google/verify", {
      body: JSON.stringify({
        appAccountToken: acctA,
        deviceId: phoneId,
        purchaseToken: "tok_v1_plus",
      }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    }),
  );
  assert.equal(v1Res.status, 200);
  const v1Body = (await v1Res.json()) as {
    licence: string;
    subscription: { id: string; plan: string };
  };
  const originalSubId = v1Body.subscription.id;
  assert.equal(v1Body.subscription.plan, "professional");

  const { code } = (await (
    await handler(
      new Request("https://billing.teyrin.app/v1/activation-codes", {
        body: JSON.stringify({ licence: v1Body.licence }),
        headers: { "Content-Type": "application/json" },
        method: "POST",
      }),
    )
  ).json()) as { code: string };
  const macRes = await handler(
    new Request("https://billing.teyrin.app/v1/activate", {
      body: JSON.stringify({ code, deviceId: macId, deviceKind: "computer" }),
      headers: {
        "Content-Type": "application/json",
        "X-Teyrin-Sandbox-Key": "test-sandbox-key",
      },
      method: "POST",
    }),
  );
  assert.equal(macRes.status, 200);
  const { licence: macLicence } = (await macRes.json()) as { licence: string };

  // 2. Unrelated account B cannot hijack the linked upgrade!
  const hijackUpgrade = await handler(
    new Request("https://billing.teyrin.app/v1/store/google/verify", {
      body: JSON.stringify({
        appAccountToken: acctB,
        deviceId: "55555555-6666-4777-8888-999999999955",
        purchaseToken: "tok_v2_pro",
      }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    }),
  );
  assert.equal(hijackUpgrade.status, 403);

  // 3. Upgrade to Pro (tok_v2_pro with linkedPurchaseToken: tok_v1_plus) keeps originalSubId!
  const v2Res = await handler(
    new Request("https://billing.teyrin.app/v1/store/google/verify", {
      body: JSON.stringify({
        appAccountToken: acctA,
        deviceId: phoneId,
        purchaseToken: "tok_v2_pro",
      }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    }),
  );
  assert.equal(v2Res.status, 200);
  const v2Body = (await v2Res.json()) as {
    licence: string;
    subscription: { id: string; plan: string };
  };
  assert.equal(v2Body.subscription.id, originalSubId);
  assert.equal(v2Body.subscription.plan, "pro");

  // Paired Desktop Mac renews cleanly onto Pro with the SAME subscriptionId!
  const macRenewPro = await handler(
    new Request("https://billing.teyrin.app/v1/renew", {
      body: JSON.stringify({ licence: macLicence }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    }),
  );
  assert.equal(macRenewPro.status, 200);
  const macProLic = verifyLicence(
    ((await macRenewPro.json()) as { licence: string }).licence,
    publicKey,
  );
  assert.equal(macProLic?.subscriptionId, originalSubId);
  assert.equal(macProLic?.plan, "pro");

  // Old tok_v1_plus is RETIRED: direct verify returns 409, delayed RTDN CANCELED is ignored!
  const retiredVerify = await handler(
    new Request("https://billing.teyrin.app/v1/store/google/verify", {
      body: JSON.stringify({
        appAccountToken: acctA,
        deviceId: phoneId,
        purchaseToken: "tok_v1_plus",
      }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    }),
  );
  assert.equal(retiredVerify.status, 409);

  const delayedCancelOld = await handler(
    new Request("https://billing.teyrin.app/v1/webhooks/google", {
      body: JSON.stringify(
        makePubSubBody("rtdn-old-token-canceled", {
          eventTimeMillis: nowMs + 500,
          packageName: "com.teyrin.companion",
          subscriptionNotification: {
            notificationType: 3, // SUBSCRIPTION_CANCELED on retired old token
            purchaseToken: "tok_v1_plus",
          },
        }),
      ),
      headers: {
        "Content-Type": "application/json",
        "X-Teyrin-Webhook-Secret": "linked-secret",
      },
      method: "POST",
    }),
  );
  assert.equal(delayedCancelOld.status, 200);
  assert.deepEqual(await delayedCancelOld.json(), { ignored: true, ok: true });

  // Replacement-triggered SUBSCRIPTION_REVOKED (12) on retired tok_v1_plus MUST NOT revoke active tok_v2_pro!
  const delayedRevokeOld = await handler(
    new Request("https://billing.teyrin.app/v1/webhooks/google", {
      body: JSON.stringify(
        makePubSubBody("rtdn-old-token-revoked", {
          eventTimeMillis: nowMs + 600,
          packageName: "com.teyrin.companion",
          subscriptionNotification: {
            notificationType: 12,
            purchaseToken: "tok_v1_plus",
          },
        }),
      ),
      headers: {
        "Content-Type": "application/json",
        "X-Teyrin-Webhook-Secret": "linked-secret",
      },
      method: "POST",
    }),
  );
  assert.equal(delayedRevokeOld.status, 200);
  assert.deepEqual(await delayedRevokeOld.json(), { ignored: true, ok: true });
  assert.equal(
    (
      await handler(
        new Request("https://billing.teyrin.app/v1/renew", {
          body: JSON.stringify({ licence: macLicence }),
          headers: { "Content-Type": "application/json" },
          method: "POST",
        }),
      )
    ).status,
    200,
    "upgraded subscription must remain active after retired token receives replacement REVOKED",
  );

  // 4. Second plan change (downgrade tok_v2_pro -> tok_v3_sync) STILL keeps originalSubId!
  const v3Res = await handler(
    new Request("https://billing.teyrin.app/v1/store/google/verify", {
      body: JSON.stringify({
        appAccountToken: acctA,
        deviceId: phoneId,
        purchaseToken: "tok_v3_sync",
      }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    }),
  );
  assert.equal(v3Res.status, 200);
  const v3Body = (await v3Res.json()) as {
    subscription: { id: string; plan: string };
  };
  assert.equal(v3Body.subscription.id, originalSubId);
  assert.equal(v3Body.subscription.plan, "cloud_sync");

  // 5. Revoking tok_v3_sync via RTDN resolves originalSubId and revokes Desktop Mac too!
  const revokeLatest = await handler(
    new Request("https://billing.teyrin.app/v1/webhooks/google", {
      body: JSON.stringify(
        makePubSubBody("rtdn-v3-revoked", {
          eventTimeMillis: nowMs + 1_000,
          packageName: "com.teyrin.companion",
          subscriptionNotification: {
            notificationType: 12,
            purchaseToken: "tok_v3_sync",
          },
        }),
      ),
      headers: {
        "Content-Type": "application/json",
        "X-Teyrin-Webhook-Secret": "linked-secret",
      },
      method: "POST",
    }),
  );
  assert.equal(revokeLatest.status, 200);
  assert.equal(
    (
      await handler(
        new Request("https://billing.teyrin.app/v1/renew", {
          body: JSON.stringify({ licence: macLicence }),
          headers: { "Content-Type": "application/json" },
          method: "POST",
        }),
      )
    ).status,
    410,
  );
});

test("Webhook retry safety: Google API 503, DB write failures, and concurrent duplicates never drop retries or double-process", async () => {
  const startMs = Date.UTC(2026, 11, 29, 12, 0, 0);
  let clockMs = startMs;
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const googleRsa = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const chain = buildTestAppleChain(startMs);

  // Part A: Google Play API fails once (503 -> webhook 500), retry succeeds, concurrent duplicate gets 503,
  // and post-completion duplicate returns 200 { duplicate: true } with zero extra lookups.
  let failGoogleLookup = false;
  let blockGoogleLookup: Promise<void> | null = null;
  let releaseGoogleLookup: (() => void) | undefined;
  let googleLookups = 0;
  let googleExpiry = startMs + 30 * DAY_MS;

  const { db: gDb, sqlDb: gSqlDb } = sqliteDb();
  const gHandler = createBillingHandler({
    database: gSqlDb,
    fetcher: async (input) => {
      const url = String(input);
      if (url === "https://oauth2.googleapis.com/token") {
        return Response.json({ access_token: "oauth-retry" });
      }
      if (url.includes("/tokens/tok_retry_1")) {
        googleLookups += 1;
        if (blockGoogleLookup) {
          await blockGoogleLookup;
        }
        if (failGoogleLookup) {
          return new Response("service unavailable", { status: 503 });
        }
        return Response.json({
          acknowledgementState: "ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED",
          lineItems: [
            {
              expiryTime: new Date(googleExpiry).toISOString(),
              productId: "com.teyrin.sub.plus.monthly",
            },
          ],
          subscriptionState: "SUBSCRIPTION_STATE_ACTIVE",
        });
      }
      return new Response("not found", { status: 404 });
    },
    licencePrivateKey: privateKey,
    mobileStores: {
      google: {
        packageName: "com.teyrin.companion",
        serviceAccountEmail: "billing@teyrin.iam.gserviceaccount.com",
        serviceAccountPrivateKeyPem: googleRsa.privateKey.export({
          format: "pem",
          type: "pkcs8",
        }) as string,
        webhookSecret: "retry-secret",
      },
    },
    now: () => clockMs,
    pricePlans: {},
    stripeSecretKey: "sk_live_123",
    stripeWebhookSecret: "whsec_live_123",
    testMode: false,
  });

  const androidId = "33333333-4444-4555-8666-777777777744";
  const { licence: gLicence } = (await (
    await gHandler(
      new Request("https://billing.teyrin.app/v1/store/google/verify", {
        body: JSON.stringify({
          deviceId: androidId,
          purchaseToken: "tok_retry_1",
        }),
        headers: { "Content-Type": "application/json" },
        method: "POST",
      }),
    )
  ).json()) as { licence: string };
  assert.equal(googleLookups, 1);

  // First RTDN renewal delivery fails because Google API returns 503 -> webhook returns 500!
  failGoogleLookup = true;
  googleExpiry = startMs + 60 * DAY_MS;
  const rtdnRenewalReq = () =>
    new Request("https://billing.teyrin.app/v1/webhooks/google", {
      body: JSON.stringify(
        makePubSubBody("msg-retry-1", {
          eventTimeMillis: startMs + 1_000,
          packageName: "com.teyrin.companion",
          subscriptionNotification: {
            notificationType: 2,
            purchaseToken: "tok_retry_1",
          },
        }),
      ),
      headers: {
        "Content-Type": "application/json",
        "X-Teyrin-Webhook-Secret": "retry-secret",
      },
      method: "POST",
    });

  const firstAttempt = await gHandler(rtdnRenewalReq());
  assert.equal(firstAttempt.status, 500);
  assert.equal(googleLookups, 2);

  // Now simulate recovery AND concurrent duplicate delivery of the SAME messageId!
  failGoogleLookup = false;
  blockGoogleLookup = new Promise<void>((resolve) => {
    releaseGoogleLookup = resolve;
  });
  const inflightFirst = gHandler(rtdnRenewalReq());
  // Yield a microtask so inflightFirst inserts `in_progress` and pauses in fetcher.
  await new Promise((r) => setTimeout(r, 10));
  const concurrentDup = await gHandler(rtdnRenewalReq());
  assert.equal(
    concurrentDup.status,
    503,
    "concurrent duplicate while in_progress must return 503 retryable, not 200 duplicate",
  );
  assert.equal(
    googleLookups,
    3,
    "concurrent duplicate must not invoke Google API a second time",
  );

  releaseGoogleLookup?.();
  blockGoogleLookup = null;
  const recoveredAttempt = await inflightFirst;
  assert.equal(recoveredAttempt.status, 200);
  assert.deepEqual(await recoveredAttempt.json(), { ok: true });

  // Renewal actually applied to DB!
  const renewedRes = await gHandler(
    new Request("https://billing.teyrin.app/v1/renew", {
      body: JSON.stringify({ licence: gLicence }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    }),
  );
  assert.equal(renewedRes.status, 200);
  assert.equal(
    verifyLicence(
      ((await renewedRes.json()) as { licence: string }).licence,
      publicKey,
    )?.paidThrough,
    googleExpiry,
  );

  // Third delivery after completion returns 200 { duplicate: true } with zero extra lookups!
  const postCompleteDup = await gHandler(rtdnRenewalReq());
  assert.equal(postCompleteDup.status, 200);
  assert.deepEqual(await postCompleteDup.json(), { duplicate: true, ok: true });
  assert.equal(googleLookups, 3);

  // Stale interrupted `in_progress` row (simulating a hard Worker crash) is reclaimed after lease expiry!
  gDb
    .prepare(
      "INSERT INTO store_webhook_events (store, event_id, status, received_at, updated_at) VALUES ('google', 'msg-stale-crash', 'in_progress', ?, ?)",
    )
    .run(startMs, startMs);
  clockMs = startMs + 65_000;
  googleExpiry = startMs + 90 * DAY_MS;
  const reclaimedRes = await gHandler(
    new Request("https://billing.teyrin.app/v1/webhooks/google", {
      body: JSON.stringify(
        makePubSubBody("msg-stale-crash", {
          eventTimeMillis: clockMs,
          packageName: "com.teyrin.companion",
          subscriptionNotification: {
            notificationType: 2,
            purchaseToken: "tok_retry_1",
          },
        }),
      ),
      headers: {
        "Content-Type": "application/json",
        "X-Teyrin-Webhook-Secret": "retry-secret",
      },
      method: "POST",
    }),
  );
  assert.equal(reclaimedRes.status, 200);
  assert.deepEqual(await reclaimedRes.json(), { ok: true });
  assert.equal(googleLookups, 4);

  // Part B: DB failure once during Apple REFUND webhook -> returns 500 -> redelivered retry succeeds & revokes!
  let failRevokeOnce = true;
  const { sqlDb: appleSqlDb } = sqliteDb({
    failOnSql: (sql) => {
      if (failRevokeOnce && sql.includes("INSERT INTO revoked_subscriptions")) {
        failRevokeOnce = false;
        return true;
      }
      return false;
    },
  });
  const aHandler = createBillingHandler({
    database: appleSqlDb,
    licencePrivateKey: privateKey,
    mobileStores: {
      apple: {
        bundleId: "com.teyrin.companion",
        trustedRootFingerprints: [chain.rootFingerprint],
      },
    },
    now: () => startMs,
    pricePlans: {},
    stripeSecretKey: "sk_live_123",
    stripeWebhookSecret: "whsec_live_123",
    testMode: false,
  });

  const phoneId = "11111111-2222-4333-8444-555555555566";
  const appleJws = signAppleTestJws({
    leafPrivateKey: chain.leaf.privateKey,
    payload: {
      bundleId: "com.teyrin.companion",
      environment: "Production",
      expiresDate: startMs + 30 * DAY_MS,
      originalTransactionId: "6000001",
      productId: "com.teyrin.sub.plus.monthly",
      purchaseDate: startMs - 1_000,
      signedDate: startMs - 1_000,
      transactionId: "6000001",
    },
    x5cDers: chain.x5cDers,
  });
  const { licence: aLicence } = (await (
    await aHandler(
      new Request("https://billing.teyrin.app/v1/store/apple/verify", {
        body: JSON.stringify({
          deviceId: phoneId,
          signedTransactionInfo: appleJws,
        }),
        headers: { "Content-Type": "application/json" },
        method: "POST",
      }),
    )
  ).json()) as { licence: string };

  const refundNotif = signAppleTestJws({
    leafPrivateKey: chain.leaf.privateKey,
    payload: {
      data: { environment: "Production", signedTransactionInfo: appleJws },
      notificationType: "REFUND",
      notificationUUID: "apple-refund-db-retry-1",
      signedDate: startMs + 2_000,
    },
    x5cDers: chain.x5cDers,
  });
  const sendAppleRefund = () =>
    aHandler(
      new Request("https://billing.teyrin.app/v1/webhooks/apple", {
        body: JSON.stringify({ signedPayload: refundNotif }),
        headers: { "Content-Type": "application/json" },
        method: "POST",
      }),
    );

  // First delivery hits DB failure -> 500, subscription is NOT revoked yet, event is NOT marked completed!
  assert.equal((await sendAppleRefund()).status, 500);
  assert.equal(
    (
      await aHandler(
        new Request("https://billing.teyrin.app/v1/renew", {
          body: JSON.stringify({ licence: aLicence }),
          headers: { "Content-Type": "application/json" },
          method: "POST",
        }),
      )
    ).status,
    200,
  );

  // Redelivered retry with SAME notificationUUID succeeds -> revokes subscription!
  const retryRefund = await sendAppleRefund();
  assert.equal(retryRefund.status, 200);
  assert.deepEqual(await retryRefund.json(), { ok: true, revoked: true });
  assert.equal(
    (
      await aHandler(
        new Request("https://billing.teyrin.app/v1/renew", {
          body: JSON.stringify({ licence: aLicence }),
          headers: { "Content-Type": "application/json" },
          method: "POST",
        }),
      )
    ).status,
    410,
  );

  // Third delivery is now idempotently deduplicated.
  const dupRefund = await sendAppleRefund();
  assert.equal(dupRefund.status, 200);
  assert.deepEqual(await dupRefund.json(), { duplicate: true, ok: true });
});

test("Finding 9 (Apple): historical last-month refund preserves active month; current-month and future-renewal refunds revoke immediately", async () => {
  const nowMs = Date.UTC(2026, 11, 29, 12, 0, 0);
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const chain = buildTestAppleChain(nowMs);
  const { db, sqlDb } = sqliteDb();

  const handler = createBillingHandler({
    database: sqlDb,
    licencePrivateKey: privateKey,
    mobileStores: {
      apple: {
        bundleId: "com.teyrin.companion",
        trustedRootFingerprints: [chain.rootFingerprint],
      },
    },
    now: () => nowMs,
    pricePlans: {},
    stripeSecretKey: ["sk", "live", "f9apple"].join("_"),
    stripeWebhookSecret: ["whsec", "live", "f9apple"].join("_"),
    testMode: false,
  });

  const phoneId = "11111111-9999-4333-8444-555555555501";
  const m1Expires = nowMs - 5 * DAY_MS;
  const m2Expires = nowMs + 25 * DAY_MS;
  const m3Expires = nowMs + 55 * DAY_MS;

  const makeTxJws = (
    origTxId: string,
    txId: string,
    expiresDate: number,
    extra: Record<string, unknown> = {},
  ) =>
    signAppleTestJws({
      leafPrivateKey: chain.leaf.privateKey,
      payload: {
        bundleId: "com.teyrin.companion",
        environment: "Production",
        expiresDate,
        originalTransactionId: origTxId,
        productId: "com.teyrin.sub.pro.monthly",
        purchaseDate: expiresDate - 30 * DAY_MS,
        signedDate: nowMs - 1_000,
        transactionId: txId,
        ...extra,
      },
      x5cDers: chain.x5cDers,
    });

  // Activate active Month 2 (tx_m2).
  const m2Jws = makeTxJws("7000001", "7000001-m2", m2Expires);
  const activateRes = await handler(
    new Request("https://billing.teyrin.app/v1/store/apple/verify", {
      body: JSON.stringify({
        deviceId: phoneId,
        signedTransactionInfo: m2Jws,
      }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    }),
  );
  assert.equal(activateRes.status, 200);
  const { licence } = (await activateRes.json()) as { licence: string };

  // 1. REFUND webhook for LAST MONTH (tx_m1) MUST NOT cancel Month 2!
  const m1Jws = makeTxJws("7000001", "7000001-m1", m1Expires);
  const m1RefundNotif = signAppleTestJws({
    leafPrivateKey: chain.leaf.privateKey,
    payload: {
      data: { environment: "Production", signedTransactionInfo: m1Jws },
      notificationType: "REFUND",
      notificationUUID: "notif-f9-apple-m1",
      signedDate: nowMs + 1_000,
    },
    x5cDers: chain.x5cDers,
  });
  const m1RefundRes = await handler(
    new Request("https://billing.teyrin.app/v1/webhooks/apple", {
      body: JSON.stringify({ signedPayload: m1RefundNotif }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    }),
  );
  assert.equal(m1RefundRes.status, 200);
  assert.deepEqual(await m1RefundRes.json(), {
    historicalRefund: true,
    ok: true,
    revoked: false,
  });

  // Active Month 2 still renews cleanly and revoked_subscriptions is empty!
  const renewStillActive = await handler(
    new Request("https://billing.teyrin.app/v1/renew", {
      body: JSON.stringify({ licence }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    }),
  );
  assert.equal(renewStillActive.status, 200);
  assert.equal(
    verifyLicence(
      ((await renewStillActive.json()) as { licence: string }).licence,
      publicKey,
    )?.paidThrough,
    m2Expires,
  );
  const revokedCount = (
    db
      .prepare(
        "SELECT COUNT(*) AS count FROM revoked_subscriptions WHERE subscription_id = ?",
      )
      .get("apple_7000001") as { count: number }
  ).count;
  assert.equal(revokedCount, 0);

  const historyRows = db
    .prepare(
      "SELECT transaction_id, revoked, reason FROM store_refund_history WHERE subscription_id = ?",
    )
    .all("apple_7000001") as {
    reason: string;
    revoked: number;
    transaction_id: string;
  }[];
  assert.equal(historyRows.length, 1);
  assert.equal(historyRows[0]!.transaction_id, "7000001-m1");
  assert.equal(historyRows[0]!.revoked, 0);

  // 2. Client submitting a historical revoked Month 1 JWS (`revocationDate` set) to /verify
  // MUST NOT revoke Month 2 and returns 410 transaction_expired_or_historical with finishTransaction: true!
  const m1RevokedClientJws = makeTxJws("7000001", "7000001-m1", m1Expires, {
    revocationDate: nowMs - DAY_MS,
  });
  const m1ClientVerify = await handler(
    new Request("https://billing.teyrin.app/v1/store/apple/verify", {
      body: JSON.stringify({
        deviceId: phoneId,
        signedTransactionInfo: m1RevokedClientJws,
      }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    }),
  );
  assert.equal(m1ClientVerify.status, 410);
  const m1ClientBody = (await m1ClientVerify.json()) as {
    currentSubscriptionActive?: boolean;
    error: { code: string };
    finishTransaction?: boolean;
    historicalRefund?: boolean;
    transactionId?: string;
  };
  assert.equal(m1ClientBody.error.code, "transaction_expired_or_historical");
  assert.equal(m1ClientBody.finishTransaction, true);
  assert.equal(m1ClientBody.currentSubscriptionActive, true);
  assert.equal(m1ClientBody.historicalRefund, true);
  assert.equal(m1ClientBody.transactionId, "7000001-m1");
  assert.equal(
    (
      await handler(
        new Request("https://billing.teyrin.app/v1/renew", {
          body: JSON.stringify({ licence }),
          headers: { "Content-Type": "application/json" },
          method: "POST",
        }),
      )
    ).status,
    200,
    "Month 2 must still be active after historical revoked transaction hits /verify",
  );

  // 3. REFUND webhook for THIS MONTH (tx_m2) revokes immediately!
  const m2RefundNotif = signAppleTestJws({
    leafPrivateKey: chain.leaf.privateKey,
    payload: {
      data: { environment: "Production", signedTransactionInfo: m2Jws },
      notificationType: "REFUND",
      notificationUUID: "notif-f9-apple-m2",
      signedDate: nowMs + 2_000,
    },
    x5cDers: chain.x5cDers,
  });
  const m2RefundRes = await handler(
    new Request("https://billing.teyrin.app/v1/webhooks/apple", {
      body: JSON.stringify({ signedPayload: m2RefundNotif }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    }),
  );
  assert.equal(m2RefundRes.status, 200);
  assert.deepEqual(await m2RefundRes.json(), { ok: true, revoked: true });
  assert.equal(
    (
      await handler(
        new Request("https://billing.teyrin.app/v1/renew", {
          body: JSON.stringify({ licence }),
          headers: { "Content-Type": "application/json" },
          method: "POST",
        }),
      )
    ).status,
    410,
  );

  // 4. REFUND webhook for a FUTURE RENEWAL (Month 3, expiresDate > current paid_through) revokes & blocks replay!
  const futurePhoneId = "11111111-9999-4333-8444-555555555502";
  const futureM2Jws = makeTxJws("7000002", "7000002-m2", m2Expires);
  const { licence: futureLic } = (await (
    await handler(
      new Request("https://billing.teyrin.app/v1/store/apple/verify", {
        body: JSON.stringify({
          deviceId: futurePhoneId,
          signedTransactionInfo: futureM2Jws,
        }),
        headers: { "Content-Type": "application/json" },
        method: "POST",
      }),
    )
  ).json()) as { licence: string };

  const futureM3Jws = makeTxJws("7000002", "7000002-m3", m3Expires);
  const futureRefundNotif = signAppleTestJws({
    leafPrivateKey: chain.leaf.privateKey,
    payload: {
      data: { environment: "Production", signedTransactionInfo: futureM3Jws },
      notificationType: "REFUND",
      notificationUUID: "notif-f9-apple-m3-future",
      signedDate: nowMs + 3_000,
    },
    x5cDers: chain.x5cDers,
  });
  const futureRefundRes = await handler(
    new Request("https://billing.teyrin.app/v1/webhooks/apple", {
      body: JSON.stringify({ signedPayload: futureRefundNotif }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    }),
  );
  assert.equal(futureRefundRes.status, 200);
  assert.deepEqual(await futureRefundRes.json(), { ok: true, revoked: true });
  assert.equal(
    (
      await handler(
        new Request("https://billing.teyrin.app/v1/renew", {
          body: JSON.stringify({ licence: futureLic }),
          headers: { "Content-Type": "application/json" },
          method: "POST",
        }),
      )
    ).status,
    410,
  );
  assert.equal(
    (
      await handler(
        new Request("https://billing.teyrin.app/v1/store/apple/verify", {
          body: JSON.stringify({
            deviceId: futurePhoneId,
            signedTransactionInfo: futureM3Jws,
          }),
          headers: { "Content-Type": "application/json" },
          method: "POST",
        }),
      )
    ).status,
    410,
  );
});

test("Finding 9 (Google): historical last-month void & retired token void preserve active month; current-month & future-renewal voids revoke", async () => {
  const nowMs = Date.UTC(2026, 11, 29, 12, 0, 0);
  const { privateKey } = generateKeyPairSync("ed25519");
  const googleRsa = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const webhookSecret = ["f9", "google", "void", "secret"].join("-");
  const { db, sqlDb } = sqliteDb();

  let g1OrderId = "GPA.9000-1111-2222-33333";
  let g1Expiry = nowMs + 30 * DAY_MS;
  const g1State = "SUBSCRIPTION_STATE_ACTIVE";

  const handler = createBillingHandler({
    database: sqlDb,
    fetcher: async (input) => {
      const url = String(input);
      if (url === "https://oauth2.googleapis.com/token") {
        return Response.json({
          access_token: ["oauth", "tok", "f9g"].join("-"),
        });
      }
      if (url.includes("/tokens/tok_f9_sub1")) {
        return Response.json({
          acknowledgementState: "ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED",
          latestOrderId: g1OrderId,
          lineItems: [
            {
              expiryTime: new Date(g1Expiry).toISOString(),
              productId: "com.teyrin.sub.pro.monthly",
            },
          ],
          subscriptionState: g1State,
        });
      }
      if (url.includes("/tokens/tok_f9_upgraded")) {
        return Response.json({
          acknowledgementState: "ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED",
          latestOrderId: "GPA.9555-1111-2222-33333",
          lineItems: [
            {
              expiryTime: new Date(nowMs + 30 * DAY_MS).toISOString(),
              productId: "com.teyrin.sub.pro.monthly",
            },
          ],
          linkedPurchaseToken: "tok_f9_old_plan",
          subscriptionState: "SUBSCRIPTION_STATE_ACTIVE",
        });
      }
      if (url.includes("/tokens/tok_f9_old_plan")) {
        return Response.json({
          acknowledgementState: "ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED",
          latestOrderId: "GPA.9444-1111-2222-33333",
          lineItems: [
            {
              expiryTime: new Date(nowMs + 30 * DAY_MS).toISOString(),
              productId: "com.teyrin.sub.plus.monthly",
            },
          ],
          subscriptionState: "SUBSCRIPTION_STATE_ACTIVE",
        });
      }
      if (url.includes("/tokens/tok_f9_future")) {
        return Response.json({
          acknowledgementState: "ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED",
          latestOrderId: "GPA.8000-1111-2222-33333..0",
          lineItems: [
            {
              expiryTime: new Date(nowMs + 25 * DAY_MS).toISOString(),
              productId: "com.teyrin.sub.plus.monthly",
            },
          ],
          subscriptionState: "SUBSCRIPTION_STATE_ACTIVE",
        });
      }
      return new Response("not found", { status: 404 });
    },
    licencePrivateKey: privateKey,
    mobileStores: {
      google: {
        packageName: "com.teyrin.companion",
        serviceAccountEmail: "billing@teyrin.iam.gserviceaccount.com",
        serviceAccountPrivateKeyPem: googleRsa.privateKey.export({
          format: "pem",
          type: "pkcs8",
        }) as string,
        webhookSecret,
      },
    },
    now: () => nowMs,
    pricePlans: {},
    stripeSecretKey: ["sk", "live", "f9g"].join("_"),
    stripeWebhookSecret: ["whsec", "live", "f9g"].join("_"),
    testMode: false,
  });

  const androidId = "33333333-9999-4555-8666-777777777701";

  // 1. Activate Month 1 (GPA.9000-1111-2222-33333), then renew Month 2 (..0).
  const v1 = await handler(
    new Request("https://billing.teyrin.app/v1/store/google/verify", {
      body: JSON.stringify({
        deviceId: androidId,
        purchaseToken: "tok_f9_sub1",
      }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    }),
  );
  assert.equal(v1.status, 200);
  const { licence, subscription } = (await v1.json()) as {
    licence: string;
    subscription: { id: string };
  };

  g1OrderId = "GPA.9000-1111-2222-33333..0";
  g1Expiry = nowMs + 60 * DAY_MS;
  assert.equal(
    (
      await handler(
        new Request("https://billing.teyrin.app/v1/webhooks/google", {
          body: JSON.stringify(
            makePubSubBody("f9-g-renew-m2", {
              eventTimeMillis: nowMs + 500,
              packageName: "com.teyrin.companion",
              subscriptionNotification: {
                notificationType: 2,
                purchaseToken: "tok_f9_sub1",
              },
            }),
          ),
          headers: {
            "Content-Type": "application/json",
            "X-Teyrin-Webhook-Secret": webhookSecret,
          },
          method: "POST",
        }),
      )
    ).status,
    200,
  );

  // Void LAST MONTH (GPA.9000-1111-2222-33333) while Month 2 (..0) is active -> MUST NOT revoke!
  const voidLastMonth = await handler(
    new Request("https://billing.teyrin.app/v1/webhooks/google", {
      body: JSON.stringify(
        makePubSubBody("f9-g-void-m1", {
          eventTimeMillis: nowMs + 1_000,
          packageName: "com.teyrin.companion",
          voidedPurchaseNotification: {
            orderId: "GPA.9000-1111-2222-33333",
            productType: 1,
            purchaseToken: "tok_f9_sub1",
          },
        }),
      ),
      headers: {
        "Content-Type": "application/json",
        "X-Teyrin-Webhook-Secret": webhookSecret,
      },
      method: "POST",
    }),
  );
  assert.equal(voidLastMonth.status, 200);
  assert.deepEqual(await voidLastMonth.json(), {
    historicalRefund: true,
    ok: true,
    revoked: false,
  });
  assert.equal(
    (
      await handler(
        new Request("https://billing.teyrin.app/v1/renew", {
          body: JSON.stringify({ licence }),
          headers: { "Content-Type": "application/json" },
          method: "POST",
        }),
      )
    ).status,
    200,
    "Month 2 must remain active after last month's order is voided",
  );
  const gHist = db
    .prepare(
      "SELECT transaction_id, revoked FROM store_refund_history WHERE subscription_id = ?",
    )
    .all(subscription.id) as { revoked: number; transaction_id: string }[];
  assert.equal(gHist.length, 1);
  assert.equal(gHist[0]!.transaction_id, "GPA.9000-1111-2222-33333");
  assert.equal(gHist[0]!.revoked, 0);

  // Void THIS MONTH (GPA.9000-1111-2222-33333..0) -> revokes immediately!
  const voidThisMonth = await handler(
    new Request("https://billing.teyrin.app/v1/webhooks/google", {
      body: JSON.stringify(
        makePubSubBody("f9-g-void-m2", {
          eventTimeMillis: nowMs + 2_000,
          packageName: "com.teyrin.companion",
          voidedPurchaseNotification: {
            orderId: "GPA.9000-1111-2222-33333..0",
            productType: 1,
            purchaseToken: "tok_f9_sub1",
          },
        }),
      ),
      headers: {
        "Content-Type": "application/json",
        "X-Teyrin-Webhook-Secret": webhookSecret,
      },
      method: "POST",
    }),
  );
  assert.equal(voidThisMonth.status, 200);
  assert.deepEqual(await voidThisMonth.json(), { ok: true, revoked: true });
  assert.equal(
    (
      await handler(
        new Request("https://billing.teyrin.app/v1/renew", {
          body: JSON.stringify({ licence }),
          headers: { "Content-Type": "application/json" },
          method: "POST",
        }),
      )
    ).status,
    410,
  );

  // 2. Voiding a RETIRED Google token (after linkedPurchaseToken upgrade) records historical refund and preserves upgraded plan!
  const upgDevice = "33333333-9999-4555-8666-777777777702";
  assert.equal(
    (
      await handler(
        new Request("https://billing.teyrin.app/v1/store/google/verify", {
          body: JSON.stringify({
            deviceId: upgDevice,
            purchaseToken: "tok_f9_old_plan",
          }),
          headers: { "Content-Type": "application/json" },
          method: "POST",
        }),
      )
    ).status,
    200,
  );
  const upgRes = await handler(
    new Request("https://billing.teyrin.app/v1/store/google/verify", {
      body: JSON.stringify({
        deviceId: upgDevice,
        purchaseToken: "tok_f9_upgraded",
      }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    }),
  );
  assert.equal(upgRes.status, 200);
  const { licence: upgLicence } = (await upgRes.json()) as { licence: string };

  const voidRetired = await handler(
    new Request("https://billing.teyrin.app/v1/webhooks/google", {
      body: JSON.stringify(
        makePubSubBody("f9-g-void-retired", {
          eventTimeMillis: nowMs + 3_000,
          packageName: "com.teyrin.companion",
          voidedPurchaseNotification: {
            orderId: "GPA.9444-1111-2222-33333",
            productType: 1,
            purchaseToken: "tok_f9_old_plan",
          },
        }),
      ),
      headers: {
        "Content-Type": "application/json",
        "X-Teyrin-Webhook-Secret": webhookSecret,
      },
      method: "POST",
    }),
  );
  assert.equal(voidRetired.status, 200);
  assert.deepEqual(await voidRetired.json(), {
    historicalRefund: true,
    ok: true,
    revoked: false,
  });
  assert.equal(
    (
      await handler(
        new Request("https://billing.teyrin.app/v1/renew", {
          body: JSON.stringify({ licence: upgLicence }),
          headers: { "Content-Type": "application/json" },
          method: "POST",
        }),
      )
    ).status,
    200,
  );

  // 3. Voiding a FUTURE renewal order (..1 while DB holds ..0) revokes immediately!
  const futDevice = "33333333-9999-4555-8666-777777777703";
  const { licence: futLicence } = (await (
    await handler(
      new Request("https://billing.teyrin.app/v1/store/google/verify", {
        body: JSON.stringify({
          deviceId: futDevice,
          purchaseToken: "tok_f9_future",
        }),
        headers: { "Content-Type": "application/json" },
        method: "POST",
      }),
    )
  ).json()) as { licence: string };

  const voidFuture = await handler(
    new Request("https://billing.teyrin.app/v1/webhooks/google", {
      body: JSON.stringify(
        makePubSubBody("f9-g-void-future", {
          eventTimeMillis: nowMs + 4_000,
          packageName: "com.teyrin.companion",
          voidedPurchaseNotification: {
            orderId: "GPA.8000-1111-2222-33333..1",
            productType: 1,
            purchaseToken: "tok_f9_future",
          },
        }),
      ),
      headers: {
        "Content-Type": "application/json",
        "X-Teyrin-Webhook-Secret": webhookSecret,
      },
      method: "POST",
    }),
  );
  assert.equal(voidFuture.status, 200);
  assert.deepEqual(await voidFuture.json(), { ok: true, revoked: true });
  assert.equal(
    (
      await handler(
        new Request("https://billing.teyrin.app/v1/renew", {
          body: JSON.stringify({ licence: futLicence }),
          headers: { "Content-Type": "application/json" },
          method: "POST",
        }),
      )
    ).status,
    410,
  );
});

test("Finding 10: genuine expired Apple transactions return 410 with genuineExpired & finishTransaction: true; forged (400) and server errors (500) never do", async () => {
  const nowMs = Date.UTC(2026, 11, 29, 12, 0, 0);
  const { privateKey } = generateKeyPairSync("ed25519");
  const chain = buildTestAppleChain(nowMs);
  const badChain = buildTestAppleChain(nowMs);
  let failDbRead = false;
  const { sqlDb } = sqliteDb({
    failOnSql: () => failDbRead,
  });

  const handler = createBillingHandler({
    database: sqlDb,
    licencePrivateKey: privateKey,
    mobileStores: {
      apple: {
        bundleId: "com.teyrin.companion",
        trustedRootFingerprints: [chain.rootFingerprint],
      },
    },
    now: () => nowMs,
    pricePlans: {},
    stripeSecretKey: ["sk", "live", "f10"].join("_"),
    stripeWebhookSecret: ["whsec", "live", "f10"].join("_"),
    testMode: false,
  });

  const phoneId = "11111111-aaaa-4111-8444-555555555510";

  // 1. Standalone genuine expired renewal -> 410 with genuineExpired: true & finishTransaction: true.
  const standaloneExpiredJws = signAppleTestJws({
    leafPrivateKey: chain.leaf.privateKey,
    payload: {
      bundleId: "com.teyrin.companion",
      environment: "Production",
      expiresDate: nowMs - 2 * DAY_MS,
      originalTransactionId: "8100001",
      productId: "com.teyrin.sub.plus.monthly",
      purchaseDate: nowMs - 32 * DAY_MS,
      signedDate: nowMs - 32 * DAY_MS,
      transactionId: "8100001-exp",
    },
    x5cDers: chain.x5cDers,
  });
  const standaloneRes = await handler(
    new Request("https://billing.teyrin.app/v1/store/apple/verify", {
      body: JSON.stringify({
        deviceId: phoneId,
        signedTransactionInfo: standaloneExpiredJws,
      }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    }),
  );
  assert.equal(standaloneRes.status, 410);
  const standaloneBody = (await standaloneRes.json()) as {
    currentSubscriptionActive?: boolean;
    error: { code: string; message: string };
    finishTransaction?: boolean;
    genuineExpired?: boolean;
    transactionId?: string;
  };
  assert.equal(standaloneBody.error.code, "subscription_ended");
  assert.equal(
    standaloneBody.error.message,
    "This App Store transaction has expired.",
  );
  assert.equal(standaloneBody.genuineExpired, true);
  assert.equal(standaloneBody.finishTransaction, true);
  assert.equal(standaloneBody.transactionId, "8100001-exp");
  assert.equal(standaloneBody.currentSubscriptionActive, undefined);

  // 2. Expired older renewal when a newer active period exists -> includes currentSubscriptionActive: true!
  const activeCurrentJws = signAppleTestJws({
    leafPrivateKey: chain.leaf.privateKey,
    payload: {
      bundleId: "com.teyrin.companion",
      environment: "Production",
      expiresDate: nowMs + 28 * DAY_MS,
      originalTransactionId: "8100002",
      productId: "com.teyrin.sub.pro.monthly",
      purchaseDate: nowMs - 2 * DAY_MS,
      signedDate: nowMs - 1_000,
      transactionId: "8100002-m2",
    },
    x5cDers: chain.x5cDers,
  });
  assert.equal(
    (
      await handler(
        new Request("https://billing.teyrin.app/v1/store/apple/verify", {
          body: JSON.stringify({
            deviceId: phoneId,
            signedTransactionInfo: activeCurrentJws,
          }),
          headers: { "Content-Type": "application/json" },
          method: "POST",
        }),
      )
    ).status,
    200,
  );

  const expiredOldRenewalJws = signAppleTestJws({
    leafPrivateKey: chain.leaf.privateKey,
    payload: {
      bundleId: "com.teyrin.companion",
      environment: "Production",
      expiresDate: nowMs - 3 * DAY_MS,
      originalTransactionId: "8100002",
      productId: "com.teyrin.sub.pro.monthly",
      purchaseDate: nowMs - 33 * DAY_MS,
      signedDate: nowMs - 33 * DAY_MS,
      transactionId: "8100002-m1",
    },
    x5cDers: chain.x5cDers,
  });
  const oldRenewalRes = await handler(
    new Request("https://billing.teyrin.app/v1/store/apple/verify", {
      body: JSON.stringify({
        deviceId: phoneId,
        signedTransactionInfo: expiredOldRenewalJws,
      }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    }),
  );
  assert.equal(oldRenewalRes.status, 410);
  const oldRenewalBody = (await oldRenewalRes.json()) as {
    currentSubscriptionActive?: boolean;
    error: { code: string; message: string };
    finishTransaction?: boolean;
    genuineExpired?: boolean;
    transactionId?: string;
  };
  assert.equal(oldRenewalBody.error.code, "subscription_ended");
  assert.equal(oldRenewalBody.genuineExpired, true);
  assert.equal(oldRenewalBody.finishTransaction, true);
  assert.equal(oldRenewalBody.currentSubscriptionActive, true);
  assert.equal(oldRenewalBody.transactionId, "8100002-m1");

  // 3. Forged/invalid signature expired receipt -> 400 WITHOUT finishTransaction!
  const forgedExpiredJws = signAppleTestJws({
    leafPrivateKey: badChain.leaf.privateKey,
    payload: {
      bundleId: "com.teyrin.companion",
      environment: "Production",
      expiresDate: nowMs - DAY_MS,
      originalTransactionId: "8100003",
      productId: "com.teyrin.sub.plus.monthly",
      purchaseDate: nowMs - 31 * DAY_MS,
      signedDate: nowMs - 31 * DAY_MS,
      transactionId: "8100003-forged",
    },
    x5cDers: badChain.x5cDers,
  });
  const forgedRes = await handler(
    new Request("https://billing.teyrin.app/v1/store/apple/verify", {
      body: JSON.stringify({
        deviceId: phoneId,
        signedTransactionInfo: forgedExpiredJws,
      }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    }),
  );
  assert.equal(forgedRes.status, 400);
  const forgedBody = (await forgedRes.json()) as Record<string, unknown>;
  assert.equal(forgedBody["finishTransaction"], undefined);
  assert.equal(forgedBody["genuineExpired"], undefined);

  // 4. Transient server error (500) -> NEVER sets finishTransaction: true!
  failDbRead = true;
  const serverErrRes = await handler(
    new Request("https://billing.teyrin.app/v1/store/apple/verify", {
      body: JSON.stringify({
        deviceId: phoneId,
        signedTransactionInfo: activeCurrentJws,
      }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    }),
  );
  failDbRead = false;
  assert.equal(serverErrRes.status, 500);
  const serverErrBody = (await serverErrRes.json()) as Record<string, unknown>;
  assert.equal(serverErrBody["finishTransaction"], undefined);
  assert.equal(serverErrBody["genuineExpired"], undefined);
});

test("Finding 11: accountSecret & one-time transferCode stop receipt theft across unrelated phones on Apple & Google while allowing owner's 2nd device and reinstall", async () => {
  const startMs = Date.UTC(2026, 11, 29, 12, 0, 0);
  let clockMs = startMs;
  const { privateKey } = generateKeyPairSync("ed25519");
  const chain = buildTestAppleChain(startMs);
  const googleRsa = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const { sqlDb } = sqliteDb();

  const handler = createBillingHandler({
    database: sqlDb,
    fetcher: async (input) => {
      const url = String(input);
      if (url === "https://oauth2.googleapis.com/token") {
        return Response.json({
          access_token: ["oauth", "tok", "f11"].join("-"),
        });
      }
      if (url.includes("/tokens/tok_f11_bound")) {
        return Response.json({
          acknowledgementState: "ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED",
          externalAccountIdentifiers: {
            obfuscatedExternalAccountId: "11111111-1111-4111-8111-111111111111",
          },
          latestOrderId: "GPA.1100-2222-3333-44444",
          lineItems: [
            {
              expiryTime: new Date(startMs + 30 * DAY_MS).toISOString(),
              productId: "com.teyrin.sub.pro.monthly",
            },
          ],
          subscriptionState: "SUBSCRIPTION_STATE_ACTIVE",
        });
      }
      if (url.includes("/tokens/tok_f11_legacy")) {
        return Response.json({
          acknowledgementState: "ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED",
          latestOrderId: "GPA.1100-2222-3333-55555",
          lineItems: [
            {
              expiryTime: new Date(startMs + 30 * DAY_MS).toISOString(),
              productId: "com.teyrin.sub.plus.monthly",
            },
          ],
          subscriptionState: "SUBSCRIPTION_STATE_ACTIVE",
        });
      }
      return new Response("not found", { status: 404 });
    },
    licencePrivateKey: privateKey,
    mobileStores: {
      apple: {
        bundleId: "com.teyrin.companion",
        trustedRootFingerprints: [chain.rootFingerprint],
      },
      google: {
        packageName: "com.teyrin.companion",
        serviceAccountEmail: "billing@teyrin.iam.gserviceaccount.com",
        serviceAccountPrivateKeyPem: googleRsa.privateKey.export({
          format: "pem",
          type: "pkcs8",
        }) as string,
      },
    },
    now: () => clockMs,
    pricePlans: {},
    stripeSecretKey: ["sk", "live", "f11"].join("_"),
    stripeWebhookSecret: ["whsec", "live", "f11"].join("_"),
    testMode: false,
  });

  const ownerPhone1 = "aaaa1111-1111-4111-8111-111111111101";
  const ownerPhone2 = "aaaa2222-2222-4222-8222-222222222202";
  const ownerReinstall = "aaaa3333-3333-4333-8333-333333333303";
  const strangerPhone = "eeee9999-9999-4999-8999-999999999999";

  const uuid1 = "11111111-1111-4111-8111-111111111111";
  const uuid2 = "22222222-2222-4222-8222-222222222222";
  const ownerSecret = [
    "recovery",
    "derived",
    "secret",
    "0123456789abcdef",
  ].join("-");
  const wrongSecret = ["wrong", "stranger", "secret", "fedcba9876543210"].join(
    "-",
  );

  // --- PART 1: Apple bound subscription with accountSecret ---
  const appleBoundJws = signAppleTestJws({
    leafPrivateKey: chain.leaf.privateKey,
    payload: {
      appAccountToken: uuid1,
      bundleId: "com.teyrin.companion",
      environment: "Production",
      expiresDate: startMs + 30 * DAY_MS,
      originalTransactionId: "9100001",
      productId: "com.teyrin.sub.pro.monthly",
      purchaseDate: startMs - 5_000,
      signedDate: startMs - 5_000,
      transactionId: "9100001",
    },
    x5cDers: chain.x5cDers,
  });

  // Device 1 activates with appAccountToken + accountSecret.
  const d1Res = await handler(
    new Request("https://billing.teyrin.app/v1/store/apple/verify", {
      body: JSON.stringify({
        accountSecret: ownerSecret,
        appAccountToken: uuid1,
        deviceId: ownerPhone1,
        signedTransactionInfo: appleBoundJws,
      }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    }),
  );
  assert.equal(d1Res.status, 200);
  const { licence: d1Licence } = (await d1Res.json()) as { licence: string };

  // Stranger's phone with copied JWS (EVEN reading appAccountToken uuid1 out of the JWS!) is refused 403!
  for (const strangerReq of [
    new Request("https://billing.teyrin.app/v1/store/apple/verify", {
      body: JSON.stringify({
        appAccountToken: uuid1,
        deviceId: strangerPhone,
        signedTransactionInfo: appleBoundJws,
      }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    }),
    new Request("https://billing.teyrin.app/v1/store/apple/verify", {
      body: JSON.stringify({
        accountSecret: wrongSecret,
        appAccountToken: uuid1,
        deviceId: strangerPhone,
        signedTransactionInfo: appleBoundJws,
      }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    }),
    new Request("https://billing.teyrin.app/v1/store/apple/restore", {
      body: JSON.stringify({
        appAccountToken: uuid1,
        deviceId: strangerPhone,
        signedTransactions: [appleBoundJws],
      }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    }),
    new Request("https://billing.teyrin.app/v1/store/restore", {
      body: JSON.stringify({
        appAccountToken: uuid1,
        deviceId: strangerPhone,
        signedTransactions: [appleBoundJws],
        store: "apple",
      }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    }),
  ]) {
    const res = await handler(strangerReq);
    assert.equal(res.status, 403);
    const body = (await res.json()) as {
      error: { code: string; message: string };
    };
    assert.equal(body.error.code, "account_mismatch");
  }

  // Owner's Device 2 with matching accountSecret (even with its own local appAccountToken uuid2!) succeeds!
  const d2SecretRes = await handler(
    new Request("https://billing.teyrin.app/v1/store/apple/verify", {
      body: JSON.stringify({
        accountSecret: ownerSecret,
        appAccountToken: uuid2,
        deviceId: ownerPhone2,
        signedTransactionInfo: appleBoundJws,
      }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    }),
  );
  assert.equal(d2SecretRes.status, 200);

  // --- PART 2: Reinstall on fresh Apple subscription with matching accountSecret restores cleanly ---
  const appleReinstallJws = signAppleTestJws({
    leafPrivateKey: chain.leaf.privateKey,
    payload: {
      appAccountToken: uuid1,
      bundleId: "com.teyrin.companion",
      environment: "Production",
      expiresDate: startMs + 30 * DAY_MS,
      originalTransactionId: "9100002",
      productId: "com.teyrin.sub.plus.monthly",
      purchaseDate: startMs - 5_000,
      signedDate: startMs - 5_000,
      transactionId: "9100002",
    },
    x5cDers: chain.x5cDers,
  });
  assert.equal(
    (
      await handler(
        new Request("https://billing.teyrin.app/v1/store/apple/verify", {
          body: JSON.stringify({
            accountSecret: ownerSecret,
            appAccountToken: uuid1,
            deviceId: ownerPhone1,
            signedTransactionInfo: appleReinstallJws,
          }),
          headers: { "Content-Type": "application/json" },
          method: "POST",
        }),
      )
    ).status,
    200,
  );
  // After reinstall (new deviceId + new local uuid2, same Recovery Key -> same accountSecret):
  const reinstallRes = await handler(
    new Request("https://billing.teyrin.app/v1/store/apple/restore", {
      body: JSON.stringify({
        accountSecret: ownerSecret,
        appAccountToken: uuid2,
        deviceId: ownerReinstall,
        signedTransactions: [appleReinstallJws],
      }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    }),
  );
  assert.equal(reinstallRes.status, 200);

  // --- PART 3: Legacy unbound Apple purchase + one-time device transfer code ---
  const appleLegacyJws = signAppleTestJws({
    leafPrivateKey: chain.leaf.privateKey,
    payload: {
      bundleId: "com.teyrin.companion",
      environment: "Production",
      expiresDate: startMs + 30 * DAY_MS,
      originalTransactionId: "9100003",
      productId: "com.teyrin.sub.plus.monthly",
      purchaseDate: startMs - 5_000,
      signedDate: startMs - 5_000,
      transactionId: "9100003",
    },
    x5cDers: chain.x5cDers,
  });
  const legacyD1 = await handler(
    new Request("https://billing.teyrin.app/v1/store/apple/verify", {
      body: JSON.stringify({
        deviceId: ownerPhone1,
        signedTransactionInfo: appleLegacyJws,
      }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    }),
  );
  assert.equal(legacyD1.status, 200);
  const { licence: legacyLicence } = (await legacyD1.json()) as {
    licence: string;
  };

  // Unknown Device 2 without transferCode is refused 403!
  assert.equal(
    (
      await handler(
        new Request("https://billing.teyrin.app/v1/store/apple/verify", {
          body: JSON.stringify({
            deviceId: ownerPhone2,
            signedTransactionInfo: appleLegacyJws,
          }),
          headers: { "Content-Type": "application/json" },
          method: "POST",
        }),
      )
    ).status,
    403,
  );

  // Device 1 mints a one-time 8-char transfer code via Authorization: Bearer <licence>.
  const mintCodeRes = await handler(
    new Request("https://billing.teyrin.app/v1/store/device-transfer-code", {
      headers: { Authorization: `Bearer ${legacyLicence}` },
      method: "POST",
    }),
  );
  assert.equal(mintCodeRes.status, 200);
  const minted = (await mintCodeRes.json()) as {
    expiresAt: number;
    ok: boolean;
    transferCode: string;
  };
  assert.equal(minted.ok, true);
  assert.match(minted.transferCode, /^[2-9A-HJ-NP-Z]{8}$/u);
  assert.equal(minted.expiresAt, startMs + 10 * 60_000);

  // Also test expired transfer code (after 10 minutes) is rejected!
  const expCodeRes = await handler(
    new Request("https://billing.teyrin.app/v1/store/device-transfer-code", {
      body: JSON.stringify({ licence: d1Licence }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    }),
  );
  assert.equal(expCodeRes.status, 200);
  const expMinted = (await expCodeRes.json()) as { transferCode: string };

  // Device 2 redeems the transfer code on the legacy subscription and binds ownerSecret!
  const d2TransferRes = await handler(
    new Request("https://billing.teyrin.app/v1/store/apple/verify", {
      body: JSON.stringify({
        accountSecret: ownerSecret,
        deviceId: ownerPhone2,
        signedTransactionInfo: appleLegacyJws,
        transferCode: minted.transferCode.toLowerCase(),
      }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    }),
  );
  assert.equal(d2TransferRes.status, 200);

  // Reusing the SAME one-time transfer code on a stranger device fails with 403!
  const reuseCodeRes = await handler(
    new Request("https://billing.teyrin.app/v1/store/apple/verify", {
      body: JSON.stringify({
        deviceId: strangerPhone,
        signedTransactionInfo: appleLegacyJws,
        transferCode: minted.transferCode,
      }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    }),
  );
  assert.equal(reuseCodeRes.status, 403);

  // Advance clock past 10 min -> expMinted is expired -> rejected 403!
  clockMs = startMs + 11 * 60_000;
  const expiredTransferUse = await handler(
    new Request("https://billing.teyrin.app/v1/store/apple/verify", {
      body: JSON.stringify({
        deviceId: strangerPhone,
        signedTransactionInfo: appleBoundJws,
        transferCode: expMinted.transferCode,
      }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    }),
  );
  assert.equal(expiredTransferUse.status, 403);
  clockMs = startMs;

  // --- PART 4: Google Play accountSecret + transferCode enforcement ---
  const g1Res = await handler(
    new Request("https://billing.teyrin.app/v1/store/google/verify", {
      body: JSON.stringify({
        accountSecret: ownerSecret,
        appAccountToken: uuid1,
        deviceId: ownerPhone1,
        purchaseToken: "tok_f11_bound",
      }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    }),
  );
  assert.equal(g1Res.status, 200);

  // Stranger phone with copied purchaseToken & appAccountToken is refused 403 on verify & restore!
  assert.equal(
    (
      await handler(
        new Request("https://billing.teyrin.app/v1/store/google/verify", {
          body: JSON.stringify({
            appAccountToken: uuid1,
            deviceId: strangerPhone,
            purchaseToken: "tok_f11_bound",
          }),
          headers: { "Content-Type": "application/json" },
          method: "POST",
        }),
      )
    ).status,
    403,
  );
  assert.equal(
    (
      await handler(
        new Request("https://billing.teyrin.app/v1/store/google/restore", {
          body: JSON.stringify({
            appAccountToken: uuid1,
            deviceId: strangerPhone,
            purchases: [{ purchaseToken: "tok_f11_bound" }],
          }),
          headers: { "Content-Type": "application/json" },
          method: "POST",
        }),
      )
    ).status,
    403,
  );

  // Owner's Device 2 with matching accountSecret restores cleanly via /v1/store/google/restore!
  assert.equal(
    (
      await handler(
        new Request("https://billing.teyrin.app/v1/store/google/restore", {
          body: JSON.stringify({
            accountSecret: ownerSecret,
            appAccountToken: uuid2,
            deviceId: ownerPhone2,
            purchases: [{ purchaseToken: "tok_f11_bound" }],
          }),
          headers: { "Content-Type": "application/json" },
          method: "POST",
        }),
      )
    ).status,
    200,
  );

  // Legacy unbound Google purchase requires a transferCode from Device 1!
  const gLegacyD1 = await handler(
    new Request("https://billing.teyrin.app/v1/store/google/verify", {
      body: JSON.stringify({
        deviceId: ownerPhone1,
        purchaseToken: "tok_f11_legacy",
      }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    }),
  );
  assert.equal(gLegacyD1.status, 200);
  const { licence: gLegacyLic } = (await gLegacyD1.json()) as {
    licence: string;
  };
  assert.equal(
    (
      await handler(
        new Request("https://billing.teyrin.app/v1/store/google/verify", {
          body: JSON.stringify({
            deviceId: ownerPhone2,
            purchaseToken: "tok_f11_legacy",
          }),
          headers: { "Content-Type": "application/json" },
          method: "POST",
        }),
      )
    ).status,
    403,
  );
  const { transferCode: gTransfer } = (await (
    await handler(
      new Request("https://billing.teyrin.app/v1/store/device-transfer-code", {
        headers: { Authorization: `Bearer ${gLegacyLic}` },
        method: "POST",
      }),
    )
  ).json()) as { transferCode: string };
  assert.equal(
    (
      await handler(
        new Request("https://billing.teyrin.app/v1/store/google/verify", {
          body: JSON.stringify({
            accountSecret: ownerSecret,
            deviceId: ownerPhone2,
            purchaseToken: "tok_f11_legacy",
            transferCode: gTransfer,
          }),
          headers: { "Content-Type": "application/json" },
          method: "POST",
        }),
      )
    ).status,
    200,
  );
});

test("Wave 4 Finding 1A: known device rotates accountSecret on Apple & Google so 2nd phone restores with Recovery Key secret", async () => {
  const startMs = Date.UTC(2026, 11, 29, 13, 0, 0);
  const { privateKey } = generateKeyPairSync("ed25519");
  const chain = buildTestAppleChain(startMs);
  const googleRsa = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const { db, sqlDb } = sqliteDb();

  const handler = createBillingHandler({
    database: sqlDb,
    fetcher: async (input) => {
      const url = String(input);
      if (url === "https://oauth2.googleapis.com/token") {
        return Response.json({
          access_token: ["oauth", "tok", "w4", "rot"].join("-"),
        });
      }
      if (url.includes("/tokens/tok_w4_base")) {
        return Response.json({
          acknowledgementState: "ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED",
          externalAccountIdentifiers: {
            obfuscatedExternalAccountId: "11111111-1111-4111-8111-111111111111",
          },
          latestOrderId: "GPA.4000-1111-2222-33333",
          lineItems: [
            {
              expiryTime: new Date(startMs + 30 * DAY_MS).toISOString(),
              productId: "com.teyrin.sub.plus.monthly",
            },
          ],
          subscriptionState: "SUBSCRIPTION_STATE_ACTIVE",
        });
      }
      if (url.includes("/tokens/tok_w4_up")) {
        return Response.json({
          acknowledgementState: "ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED",
          externalAccountIdentifiers: {
            obfuscatedExternalAccountId: "11111111-1111-4111-8111-111111111111",
          },
          latestOrderId: "GPA.4000-1111-2222-44444",
          lineItems: [
            {
              expiryTime: new Date(startMs + 30 * DAY_MS).toISOString(),
              productId: "com.teyrin.sub.pro.monthly",
            },
          ],
          linkedPurchaseToken: "tok_w4_base",
          subscriptionState: "SUBSCRIPTION_STATE_ACTIVE",
        });
      }
      return new Response("not found", { status: 404 });
    },
    licencePrivateKey: privateKey,
    mobileStores: {
      apple: {
        bundleId: "com.teyrin.companion",
        trustedRootFingerprints: [chain.rootFingerprint],
      },
      google: {
        packageName: "com.teyrin.companion",
        serviceAccountEmail: "billing@teyrin.iam.gserviceaccount.com",
        serviceAccountPrivateKeyPem: googleRsa.privateKey.export({
          format: "pem",
          type: "pkcs8",
        }) as string,
      },
    },
    now: () => startMs,
    pricePlans: {},
    stripeSecretKey: ["sk", "live", "w4rot"].join("_"),
    stripeWebhookSecret: ["whsec", "live", "w4rot"].join("_"),
    testMode: false,
  });

  const phone1 = "11110000-1111-4111-8111-111111111101";
  const phone2 = "22220000-2222-4222-8222-222222222202";
  const stranger = "99990000-9999-4999-8999-999999999909";
  const initialRandomSecret = [
    "initial",
    "random",
    "purchase",
    "0123456789abcdef",
  ].join("-");
  const recoveryKeySecret = [
    "recovery",
    "key",
    "derived",
    "fedcba9876543210",
  ].join("-");
  const expectedRotatedHash = createHash("sha256")
    .update(recoveryKeySecret, "utf8")
    .digest("hex");

  const uuid1 = "11111111-1111-4111-8111-111111111111";

  // --- Apple ---
  const appleJws = signAppleTestJws({
    leafPrivateKey: chain.leaf.privateKey,
    payload: {
      appAccountToken: uuid1,
      bundleId: "com.teyrin.companion",
      environment: "Production",
      expiresDate: startMs + 30 * DAY_MS,
      originalTransactionId: "9400101",
      productId: "com.teyrin.sub.pro.monthly",
      purchaseDate: startMs - 5_000,
      signedDate: startMs - 5_000,
      transactionId: "9400101",
    },
    x5cDers: chain.x5cDers,
  });

  // 1. Phone 1 purchases with an initial random secret before Recovery Key exists.
  const appleBuyRes = await handler(
    new Request("https://billing.teyrin.app/v1/store/apple/verify", {
      body: JSON.stringify({
        accountSecret: initialRandomSecret,
        deviceId: phone1,
        signedTransactionInfo: appleJws,
      }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    }),
  );
  assert.equal(appleBuyRes.status, 200);
  const { subscription: appleSub } = (await appleBuyRes.json()) as {
    subscription: { id: string };
  };

  // Before Phone 1 rotates, Phone 2 with Recovery Key secret fails 403.
  const appleP2Before = await handler(
    new Request("https://billing.teyrin.app/v1/store/apple/restore", {
      body: JSON.stringify({
        accountSecret: recoveryKeySecret,
        deviceId: phone2,
        signedTransactions: [appleJws],
      }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    }),
  );
  assert.equal(appleP2Before.status, 403);

  // 2. Known Phone 1 creates Recovery Key and verifies with recoveryKeySecret -> rotates stored hash!
  const appleRotateRes = await handler(
    new Request("https://billing.teyrin.app/v1/store/apple/verify", {
      body: JSON.stringify({
        accountSecret: recoveryKeySecret,
        deviceId: phone1,
        signedTransactionInfo: appleJws,
      }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    }),
  );
  assert.equal(appleRotateRes.status, 200);

  const appleSecretRow = db
    .prepare(
      "SELECT account_secret_hash FROM store_subscriptions WHERE subscription_id = ?",
    )
    .get(appleSub.id) as { account_secret_hash: string } | undefined;
  assert.equal(appleSecretRow?.account_secret_hash, expectedRotatedHash);

  // 3. Phone 2 now restores cleanly with recoveryKeySecret!
  const appleP2After = await handler(
    new Request("https://billing.teyrin.app/v1/store/apple/restore", {
      body: JSON.stringify({
        accountSecret: recoveryKeySecret,
        deviceId: phone2,
        signedTransactions: [appleJws],
      }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    }),
  );
  assert.equal(appleP2After.status, 200);

  // 4. Stranger trying the discarded initialRandomSecret is still refused 403!
  const appleOldSecretRes = await handler(
    new Request("https://billing.teyrin.app/v1/store/apple/verify", {
      body: JSON.stringify({
        accountSecret: initialRandomSecret,
        deviceId: stranger,
        signedTransactionInfo: appleJws,
      }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    }),
  );
  assert.equal(appleOldSecretRes.status, 403);

  // --- Google (including across linkedPurchaseToken upgrade) ---
  const googleBuyRes = await handler(
    new Request("https://billing.teyrin.app/v1/store/google/verify", {
      body: JSON.stringify({
        accountSecret: initialRandomSecret,
        deviceId: phone1,
        purchaseToken: "tok_w4_base",
      }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    }),
  );
  assert.equal(googleBuyRes.status, 200);
  const { subscription: googleSub } = (await googleBuyRes.json()) as {
    subscription: { id: string };
  };

  // Upgrade via linkedPurchaseToken while still on initialRandomSecret, then rotate on known Phone 1.
  const googleUpgradeRes = await handler(
    new Request("https://billing.teyrin.app/v1/store/google/verify", {
      body: JSON.stringify({
        accountSecret: recoveryKeySecret,
        deviceId: phone1,
        purchaseToken: "tok_w4_up",
      }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    }),
  );
  assert.equal(googleUpgradeRes.status, 200);

  // Every store_subscriptions row for the canonical Google subscription has the rotated hash!
  const googleSecretRows = db
    .prepare(
      "SELECT account_secret_hash FROM store_subscriptions WHERE subscription_id = ?",
    )
    .all(googleSub.id) as { account_secret_hash: string }[];
  assert.equal(googleSecretRows.length, 2);
  for (const r of googleSecretRows) {
    assert.equal(r.account_secret_hash, expectedRotatedHash);
  }

  // Phone 2 restores with recoveryKeySecret -> 200!
  const googleP2After = await handler(
    new Request("https://billing.teyrin.app/v1/store/google/restore", {
      body: JSON.stringify({
        accountSecret: recoveryKeySecret,
        deviceId: phone2,
        purchases: [{ purchaseToken: "tok_w4_up" }],
      }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    }),
  );
  assert.equal(googleP2After.status, 200);

  // Stranger trying old initialRandomSecret -> 403!
  const googleOldSecretRes = await handler(
    new Request("https://billing.teyrin.app/v1/store/google/verify", {
      body: JSON.stringify({
        accountSecret: initialRandomSecret,
        deviceId: stranger,
        purchaseToken: "tok_w4_up",
      }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    }),
  );
  assert.equal(googleOldSecretRes.status, 403);
});

test("Wave 4 Finding 1B: reinstall reclaim (Apple & Google) signs out old phones, preserves Desktop, rotates secret, enforces 3-per-30d cap, and blocks revoked/ordinary stranger restores", async () => {
  const startMs = Date.UTC(2026, 11, 29, 14, 0, 0);
  let clockMs = startMs;
  const { privateKey } = generateKeyPairSync("ed25519");
  const chain = buildTestAppleChain(startMs);
  const googleRsa = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const { db, sqlDb } = sqliteDb();

  let googleState = "SUBSCRIPTION_STATE_ACTIVE";
  const handler = createBillingHandler({
    database: sqlDb,
    fetcher: async (input) => {
      const url = String(input);
      if (url === "https://oauth2.googleapis.com/token") {
        return Response.json({
          access_token: ["oauth", "tok", "w4", "reclaim"].join("-"),
        });
      }
      if (url.includes("/tokens/tok_w4_reclaim")) {
        return Response.json({
          acknowledgementState: "ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED",
          latestOrderId: "GPA.4100-1111-2222-55555",
          lineItems: [
            {
              expiryTime: new Date(clockMs + 30 * DAY_MS).toISOString(),
              productId: "com.teyrin.sub.pro.monthly",
            },
          ],
          subscriptionState: googleState,
        });
      }
      return new Response("not found", { status: 404 });
    },
    licencePrivateKey: privateKey,
    mobileStores: {
      apple: {
        bundleId: "com.teyrin.companion",
        trustedRootFingerprints: [chain.rootFingerprint],
      },
      google: {
        packageName: "com.teyrin.companion",
        serviceAccountEmail: "billing@teyrin.iam.gserviceaccount.com",
        serviceAccountPrivateKeyPem: googleRsa.privateKey.export({
          format: "pem",
          type: "pkcs8",
        }) as string,
      },
    },
    now: () => clockMs,
    pricePlans: {},
    stripeSecretKey: ["sk", "live", "w4reclaim"].join("_"),
    stripeWebhookSecret: ["whsec", "live", "w4reclaim"].join("_"),
    testMode: false,
  });

  const phone1 = "aaaa0001-1111-4111-8111-111111111111";
  const phone2 = "aaaa0002-2222-4222-8222-222222222222";
  const phone2Extra = "aaaa002b-2222-4222-8222-22222222222b";
  const phone3 = "aaaa0003-3333-4333-8333-333333333333";
  const phone4 = "aaaa0004-4444-4444-8444-444444444444";
  const phone5 = "aaaa0005-5555-4555-8555-555555555555";
  const stranger = "eeee9999-9999-4999-8999-999999999999";
  const desktopId = "dddd1111-1111-4111-8111-111111111111";

  const secret1 = ["reclaim", "secret", "one", "0000111122223333"].join("-");
  const secret2 = ["reclaim", "secret", "two", "1111222233334444"].join("-");
  const secret3 = ["reclaim", "secret", "three", "2222333344445555"].join("-");
  const secret4 = ["reclaim", "secret", "four", "3333444455556666"].join("-");
  const secret5 = ["reclaim", "secret", "five", "4444555566667777"].join("-");
  const accountUuid1 = "11111111-1111-4111-8111-111111111111";
  const accountUuid2 = "22222222-2222-4222-8222-222222222222";

  const makeAppleJws = (overrides?: {
    readonly expiresDate?: number;
    readonly originalTransactionId?: string;
    readonly revocationDate?: number;
    readonly transactionId?: string;
  }) =>
    signAppleTestJws({
      leafPrivateKey: chain.leaf.privateKey,
      payload: {
        appAccountToken: accountUuid1,
        bundleId: "com.teyrin.companion",
        environment: "Production",
        expiresDate: overrides?.expiresDate ?? clockMs + 30 * DAY_MS,
        originalTransactionId: overrides?.originalTransactionId ?? "9400201",
        productId: "com.teyrin.sub.pro.monthly",
        purchaseDate: startMs - 5_000,
        ...(overrides?.revocationDate !== undefined
          ? { revocationDate: overrides.revocationDate }
          : {}),
        signedDate: clockMs - 1_000,
        transactionId: overrides?.transactionId ?? "9400201",
      },
      x5cDers: chain.x5cDers,
    });

  // --- PART 1: Apple reclaim lifecycle ---
  const appleJws = makeAppleJws();
  const p1Buy = await handler(
    new Request("https://billing.teyrin.app/v1/store/apple/verify", {
      body: JSON.stringify({
        accountSecret: secret1,
        appAccountToken: accountUuid1,
        deviceId: phone1,
        signedTransactionInfo: appleJws,
      }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    }),
  );
  assert.equal(p1Buy.status, 200);
  const { licence: p1Licence, subscription: appleSub } =
    (await p1Buy.json()) as { licence: string; subscription: { id: string } };

  // Pair a Desktop computer onto the same subscription.
  const actCodeRes = await handler(
    new Request("https://billing.teyrin.app/v1/activation-codes", {
      body: JSON.stringify({ licence: p1Licence }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    }),
  );
  assert.equal(actCodeRes.status, 200);
  const { code: desktopCode } = (await actCodeRes.json()) as { code: string };
  const desktopActRes = await handler(
    new Request("https://billing.teyrin.app/v1/activate", {
      body: JSON.stringify({ code: desktopCode, deviceId: desktopId }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    }),
  );
  assert.equal(desktopActRes.status, 200);
  const { licence: desktopLicence } = (await desktopActRes.json()) as {
    licence: string;
  };

  // Ordinary stranger verify & restore (reclaimDevice omitted/false) MUST still return 403!
  for (const req of [
    new Request("https://billing.teyrin.app/v1/store/apple/verify", {
      body: JSON.stringify({
        accountSecret: secret2,
        deviceId: stranger,
        signedTransactionInfo: appleJws,
      }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    }),
    new Request("https://billing.teyrin.app/v1/store/apple/restore", {
      body: JSON.stringify({
        accountSecret: secret2,
        deviceId: stranger,
        reclaimDevice: false,
        signedTransactions: [appleJws],
      }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    }),
  ]) {
    const res = await handler(req);
    assert.equal(res.status, 403);
    const body = (await res.json()) as { error: { code: string } };
    assert.equal(body.error.code, "account_mismatch");
  }

  // Forged JWS with reclaimDevice: true MUST still fail cryptographic verification (400)!
  const forgedReclaim = await handler(
    new Request("https://billing.teyrin.app/v1/store/apple/reclaim", {
      body: JSON.stringify({
        accountSecret: secret2,
        deviceId: phone2,
        signedTransactionInfo: "not.a.valid.jws",
      }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    }),
  );
  assert.equal(forgedReclaim.status, 400);

  // Reclaim #1 (reinstall via /v1/store/apple/verify with reclaimDevice: true):
  const r1 = await handler(
    new Request("https://billing.teyrin.app/v1/store/apple/verify", {
      body: JSON.stringify({
        accountSecret: secret2,
        appAccountToken: accountUuid2,
        deviceId: phone2,
        reclaimDevice: true,
        signedTransactionInfo: appleJws,
      }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    }),
  );
  assert.equal(r1.status, 200);

  // Verify ONLY phone2 is registered as mobile (count === 1, NOT 2!), while Desktop remains!
  const mobileRows1 = db
    .prepare(
      "SELECT device_id FROM devices WHERE subscription_id = ? AND device_kind = 'mobile'",
    )
    .all(appleSub.id) as { device_id: string }[];
  assert.deepEqual(
    mobileRows1.map((r) => r.device_id),
    [phone2],
  );
  const compRows1 = db
    .prepare(
      "SELECT device_id FROM devices WHERE subscription_id = ? AND COALESCE(device_kind, 'computer') = 'computer'",
    )
    .all(appleSub.id) as { device_id: string }[];
  assert.deepEqual(
    compRows1.map((r) => r.device_id),
    [desktopId],
  );

  // Old Phone 1 licence is immediately signed out (401), while Desktop licence still renews (200)!
  const p1RenewAfterReclaim = await handler(
    new Request("https://billing.teyrin.app/v1/renew", {
      body: JSON.stringify({ licence: p1Licence }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    }),
  );
  assert.equal(p1RenewAfterReclaim.status, 401);
  const desktopRenewAfterReclaim = await handler(
    new Request("https://billing.teyrin.app/v1/renew", {
      body: JSON.stringify({ licence: desktopLicence }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    }),
  );
  assert.equal(desktopRenewAfterReclaim.status, 200);

  // Verify account_secret_hash and app_account_token updated cleanly!
  const storeRowAfterR1 = db
    .prepare(
      "SELECT account_secret_hash, app_account_token FROM store_subscriptions WHERE subscription_id = ?",
    )
    .get(appleSub.id) as {
    account_secret_hash: string;
    app_account_token: string;
  };
  assert.equal(
    storeRowAfterR1.account_secret_hash,
    createHash("sha256").update(secret2, "utf8").digest("hex"),
  );
  assert.equal(storeRowAfterR1.app_account_token, accountUuid2);

  // A 2nd phone (phone2Extra) with the rotated secret2 restores cleanly (now 2 mobile devices).
  assert.equal(
    (
      await handler(
        new Request("https://billing.teyrin.app/v1/store/apple/restore", {
          body: JSON.stringify({
            accountSecret: secret2,
            deviceId: phone2Extra,
            signedTransactions: [appleJws],
          }),
          headers: { "Content-Type": "application/json" },
          method: "POST",
        }),
      )
    ).status,
    200,
  );
  // Stranger with old secret1 is refused 403.
  assert.equal(
    (
      await handler(
        new Request("https://billing.teyrin.app/v1/store/apple/verify", {
          body: JSON.stringify({
            accountSecret: secret1,
            deviceId: stranger,
            signedTransactionInfo: appleJws,
          }),
          headers: { "Content-Type": "application/json" },
          method: "POST",
        }),
      )
    ).status,
    403,
  );

  // Reclaim #2 via explicit alias POST /v1/store/apple/reclaim (removes BOTH phone2 & phone2Extra -> count 1!).
  clockMs += DAY_MS;
  const r2 = await handler(
    new Request("https://billing.teyrin.app/v1/store/apple/reclaim", {
      body: JSON.stringify({
        accountSecret: secret3,
        deviceId: phone3,
        signedTransactionInfo: makeAppleJws(),
      }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    }),
  );
  assert.equal(r2.status, 200);
  const mobileRows2 = db
    .prepare(
      "SELECT device_id FROM devices WHERE subscription_id = ? AND device_kind = 'mobile'",
    )
    .all(appleSub.id) as { device_id: string }[];
  assert.deepEqual(
    mobileRows2.map((r) => r.device_id),
    [phone3],
  );

  // Reclaim #3 via /v1/store/apple/restore with reclaimDevice: true.
  clockMs += DAY_MS;
  const r3 = await handler(
    new Request("https://billing.teyrin.app/v1/store/apple/restore", {
      body: JSON.stringify({
        accountSecret: secret4,
        deviceId: phone4,
        reclaimDevice: true,
        signedTransactions: [makeAppleJws()],
      }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    }),
  );
  assert.equal(r3.status, 200);

  // Reclaim #4 within 30 days MUST be refused 429 reclaim_limit_reached on ALL endpoints!
  clockMs += DAY_MS;
  for (const blockedReq of [
    new Request("https://billing.teyrin.app/v1/store/apple/verify", {
      body: JSON.stringify({
        accountSecret: secret5,
        deviceId: phone5,
        reclaimDevice: true,
        signedTransactionInfo: makeAppleJws(),
      }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    }),
    new Request("https://billing.teyrin.app/v1/store/apple/restore", {
      body: JSON.stringify({
        accountSecret: secret5,
        deviceId: phone5,
        reclaimDevice: true,
        signedTransactions: [makeAppleJws()],
      }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    }),
    new Request("https://billing.teyrin.app/v1/store/restore", {
      body: JSON.stringify({
        accountSecret: secret5,
        deviceId: phone5,
        reclaimDevice: true,
        signedTransactions: [makeAppleJws()],
        store: "apple",
      }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    }),
    new Request("https://billing.teyrin.app/v1/store/apple/reclaim", {
      body: JSON.stringify({
        accountSecret: secret5,
        deviceId: phone5,
        signedTransactions: [makeAppleJws()],
      }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    }),
  ]) {
    const res = await handler(blockedReq);
    assert.equal(res.status, 429);
    const body = (await res.json()) as {
      error: { code: string; message: string };
    };
    assert.equal(body.error.code, "reclaim_limit_reached");
    assert.equal(
      body.error.message,
      "This plan has been moved too many times recently. Please try again later or use a transfer code from a linked device.",
    );
  }

  // Phone 4 and secret4 MUST remain untouched after 429!
  const mobileRowsAfter429 = db
    .prepare(
      "SELECT device_id FROM devices WHERE subscription_id = ? AND device_kind = 'mobile'",
    )
    .all(appleSub.id) as { device_id: string }[];
  assert.deepEqual(
    mobileRowsAfter429.map((r) => r.device_id),
    [phone4],
  );
  const hashAfter429 = db
    .prepare(
      "SELECT account_secret_hash FROM store_subscriptions WHERE subscription_id = ?",
    )
    .get(appleSub.id) as { account_secret_hash: string };
  assert.equal(
    hashAfter429.account_secret_hash,
    createHash("sha256").update(secret4, "utf8").digest("hex"),
  );

  // Advance clock past 30 days from Reclaim #1 -> rolling window frees up, Reclaim #4 succeeds!
  clockMs = startMs + 30 * DAY_MS + 1_000;
  const r4AfterWindow = await handler(
    new Request("https://billing.teyrin.app/v1/store/apple/reclaim", {
      body: JSON.stringify({
        accountSecret: secret5,
        deviceId: phone5,
        signedTransactionInfo: makeAppleJws({
          expiresDate: clockMs + 30 * DAY_MS,
          transactionId: "9400202",
        }),
      }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    }),
  );
  assert.equal(r4AfterWindow.status, 200);

  // Revoked Apple subscription MUST NOT allow reclaim (403 store_purchase_revoked).
  const revokedAppleRes = await handler(
    new Request("https://billing.teyrin.app/v1/store/apple/reclaim", {
      body: JSON.stringify({
        accountSecret: secret1,
        deviceId: stranger,
        signedTransactionInfo: makeAppleJws({
          expiresDate: clockMs + 30 * DAY_MS,
          revocationDate: clockMs - 500,
          transactionId: "9400202",
        }),
      }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    }),
  );
  assert.equal(revokedAppleRes.status, 403);
  assert.equal(
    (await revokedAppleRes.json()).error.code,
    "store_purchase_revoked",
  );

  // --- PART 2: Google Play reclaim lifecycle ---
  clockMs = startMs;
  const gBuy = await handler(
    new Request("https://billing.teyrin.app/v1/store/google/verify", {
      body: JSON.stringify({
        accountSecret: secret1,
        appAccountToken: accountUuid1,
        deviceId: phone1,
        purchaseToken: "tok_w4_reclaim",
      }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    }),
  );
  assert.equal(gBuy.status, 200);
  const { licence: gPhone1Licence, subscription: gSub } =
    (await gBuy.json()) as { licence: string; subscription: { id: string } };

  // Stranger ordinary Google restore is refused 403!
  assert.equal(
    (
      await handler(
        new Request("https://billing.teyrin.app/v1/store/google/restore", {
          body: JSON.stringify({
            accountSecret: secret2,
            deviceId: stranger,
            purchases: [{ purchaseToken: "tok_w4_reclaim" }],
          }),
          headers: { "Content-Type": "application/json" },
          method: "POST",
        }),
      )
    ).status,
    403,
  );

  // Reclaim #1 via /v1/store/google/verify with reclaimDevice: true -> signs out phone1, count stays 1!
  const gr1 = await handler(
    new Request("https://billing.teyrin.app/v1/store/google/verify", {
      body: JSON.stringify({
        accountSecret: secret2,
        appAccountToken: accountUuid2,
        deviceId: phone2,
        purchaseToken: "tok_w4_reclaim",
        reclaimDevice: true,
      }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    }),
  );
  assert.equal(gr1.status, 200);
  assert.equal(
    (
      await handler(
        new Request("https://billing.teyrin.app/v1/renew", {
          body: JSON.stringify({ licence: gPhone1Licence }),
          headers: { "Content-Type": "application/json" },
          method: "POST",
        }),
      )
    ).status,
    401,
  );
  const gMobiles1 = db
    .prepare(
      "SELECT device_id FROM devices WHERE subscription_id = ? AND device_kind = 'mobile'",
    )
    .all(gSub.id) as { device_id: string }[];
  assert.deepEqual(
    gMobiles1.map((r) => r.device_id),
    [phone2],
  );

  // Reclaim #2 via POST /v1/store/google/reclaim (purchases array form).
  const gr2 = await handler(
    new Request("https://billing.teyrin.app/v1/store/google/reclaim", {
      body: JSON.stringify({
        accountSecret: secret3,
        deviceId: phone3,
        purchases: [{ purchaseToken: "tok_w4_reclaim" }],
      }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    }),
  );
  assert.equal(gr2.status, 200);

  // Reclaim #3 via POST /v1/store/restore (store: "google", reclaimDevice: true).
  const gr3 = await handler(
    new Request("https://billing.teyrin.app/v1/store/restore", {
      body: JSON.stringify({
        accountSecret: secret4,
        deviceId: phone4,
        purchases: [{ purchaseToken: "tok_w4_reclaim" }],
        reclaimDevice: true,
        store: "google",
      }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    }),
  );
  assert.equal(gr3.status, 200);

  // Reclaim #4 within 30 days -> 429 reclaim_limit_reached!
  const gr4 = await handler(
    new Request("https://billing.teyrin.app/v1/store/google/reclaim", {
      body: JSON.stringify({
        accountSecret: secret5,
        deviceId: phone5,
        purchaseToken: "tok_w4_reclaim",
      }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    }),
  );
  assert.equal(gr4.status, 429);
  assert.equal((await gr4.json()).error.code, "reclaim_limit_reached");

  // Canceled / on_hold Google subscription MUST refuse reclaim (410) without removing phone4!
  clockMs = startMs + 31 * DAY_MS;
  googleState = "SUBSCRIPTION_STATE_ON_HOLD";
  const gOnHoldReclaim = await handler(
    new Request("https://billing.teyrin.app/v1/store/google/reclaim", {
      body: JSON.stringify({
        accountSecret: secret5,
        deviceId: phone5,
        purchaseToken: "tok_w4_reclaim",
      }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    }),
  );
  assert.equal(gOnHoldReclaim.status, 410);
  const gMobilesAfterHold = db
    .prepare(
      "SELECT device_id FROM devices WHERE subscription_id = ? AND device_kind = 'mobile'",
    )
    .all(gSub.id) as { device_id: string }[];
  assert.deepEqual(
    gMobilesAfterHold.map((r) => r.device_id),
    [phone4],
  );
});

test("Wave 4 Finding 1C & Smaller Point #3: linked Desktop mints transfer code for 2nd phone, and 5 failed guesses trigger 429 lockout and invalidate active codes", async () => {
  const startMs = Date.UTC(2026, 11, 29, 15, 0, 0);
  let clockMs = startMs;
  const { privateKey } = generateKeyPairSync("ed25519");
  const chain = buildTestAppleChain(startMs);
  const googleRsa = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const { db, sqlDb } = sqliteDb();

  const handler = createBillingHandler({
    database: sqlDb,
    fetcher: async (input) => {
      const url = String(input);
      if (url === "https://oauth2.googleapis.com/token") {
        return Response.json({
          access_token: ["oauth", "tok", "w4", "xfer"].join("-"),
        });
      }
      if (url.includes("/tokens/tok_w4_xfer")) {
        return Response.json({
          acknowledgementState: "ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED",
          latestOrderId: "GPA.4200-1111-2222-66666",
          lineItems: [
            {
              expiryTime: new Date(startMs + 30 * DAY_MS).toISOString(),
              productId: "com.teyrin.sub.pro.monthly",
            },
          ],
          subscriptionState: "SUBSCRIPTION_STATE_ACTIVE",
        });
      }
      return new Response("not found", { status: 404 });
    },
    licencePrivateKey: privateKey,
    mobileStores: {
      apple: {
        bundleId: "com.teyrin.companion",
        trustedRootFingerprints: [chain.rootFingerprint],
      },
      google: {
        packageName: "com.teyrin.companion",
        serviceAccountEmail: "billing@teyrin.iam.gserviceaccount.com",
        serviceAccountPrivateKeyPem: googleRsa.privateKey.export({
          format: "pem",
          type: "pkcs8",
        }) as string,
      },
    },
    now: () => clockMs,
    pricePlans: {},
    stripeSecretKey: ["sk", "live", "w4xfer"].join("_"),
    stripeWebhookSecret: ["whsec", "live", "w4xfer"].join("_"),
    testMode: false,
  });

  const phone1 = "bbbb0001-1111-4111-8111-111111111111";
  const phone2 = "bbbb0002-2222-4222-8222-222222222222";
  const stranger = "bbbb9999-9999-4999-8999-999999999999";
  const desktopId = "cccc1111-1111-4111-8111-111111111111";
  const ownerSecret = ["desktop", "xfer", "secret", "0123456789abcdef"].join(
    "-",
  );

  // --- PART 1: Linked Desktop mints transfer code -> 2nd phone activates (Apple) ---
  const appleJws = signAppleTestJws({
    leafPrivateKey: chain.leaf.privateKey,
    payload: {
      bundleId: "com.teyrin.companion",
      environment: "Production",
      expiresDate: startMs + 30 * DAY_MS,
      originalTransactionId: "9400301",
      productId: "com.teyrin.sub.pro.monthly",
      purchaseDate: startMs - 5_000,
      signedDate: startMs - 5_000,
      transactionId: "9400301",
    },
    x5cDers: chain.x5cDers,
  });
  const appleBuy = await handler(
    new Request("https://billing.teyrin.app/v1/store/apple/verify", {
      body: JSON.stringify({
        accountSecret: ownerSecret,
        deviceId: phone1,
        signedTransactionInfo: appleJws,
      }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    }),
  );
  assert.equal(appleBuy.status, 200);
  const { licence: p1Licence, subscription: appleSub } =
    (await appleBuy.json()) as {
      licence: string;
      subscription: { id: string };
    };

  // Pair Desktop computer using an activation code from Phone 1.
  const { code: desktopActCode } = (await (
    await handler(
      new Request("https://billing.teyrin.app/v1/activation-codes", {
        body: JSON.stringify({ licence: p1Licence }),
        headers: { "Content-Type": "application/json" },
        method: "POST",
      }),
    )
  ).json()) as { code: string };
  const desktopAct = await handler(
    new Request("https://billing.teyrin.app/v1/activate", {
      body: JSON.stringify({ code: desktopActCode, deviceId: desktopId }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    }),
  );
  assert.equal(desktopAct.status, 200);
  const { licence: desktopLicence } = (await desktopAct.json()) as {
    licence: string;
  };

  // Linked Desktop mints a transfer code with Authorization: Bearer <desktopLicence> (empty body).
  const desktopMintRes = await handler(
    new Request("https://billing.teyrin.app/v1/store/device-transfer-code", {
      headers: { Authorization: `Bearer ${desktopLicence}` },
      method: "POST",
    }),
  );
  assert.equal(desktopMintRes.status, 200);
  const desktopMinted = (await desktopMintRes.json()) as {
    expiresAt: number;
    ok: boolean;
    transferCode: string;
  };
  assert.equal(desktopMinted.ok, true);
  assert.match(desktopMinted.transferCode, /^[2-9A-HJ-NP-Z]{8}$/u);

  // 2nd phone activates using Desktop's transfer code (without needing accountSecret)!
  const p2Activate = await handler(
    new Request("https://billing.teyrin.app/v1/store/apple/verify", {
      body: JSON.stringify({
        deviceId: phone2,
        signedTransactionInfo: appleJws,
        transferCode: desktopMinted.transferCode,
      }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    }),
  );
  assert.equal(p2Activate.status, 200);

  // --- PART 2: Smaller Point #3 — Rate-limit transfer code guesses (5 allowed, 6th -> 429 & invalidates code) ---
  // Desktop mints a fresh active transfer code (JSON body form).
  const mintForBruteRes = await handler(
    new Request("https://billing.teyrin.app/v1/store/device-transfer-code", {
      body: JSON.stringify({ licence: desktopLicence }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    }),
  );
  assert.equal(mintForBruteRes.status, 200);
  const { transferCode: validActiveCode } = (await mintForBruteRes.json()) as {
    transferCode: string;
  };

  // Make 5 wrong guesses (mix of 8-char and malformed guesses) -> all 5 return 403!
  const wrongGuesses = [
    "22222222",
    "33333333",
    "44444444",
    "BADCODE0",
    "55555555",
  ];
  for (const wrongCode of wrongGuesses) {
    const res = await handler(
      new Request("https://billing.teyrin.app/v1/store/apple/verify", {
        body: JSON.stringify({
          deviceId: stranger,
          signedTransactionInfo: appleJws,
          transferCode: wrongCode,
        }),
        headers: { "Content-Type": "application/json" },
        method: "POST",
      }),
    );
    assert.equal(res.status, 403);
    assert.equal((await res.json()).error.code, "account_mismatch");
  }

  // 6th attempt -> 429 too_many_transfer_attempts AND invalidates validActiveCode!
  const sixthAttempt = await handler(
    new Request("https://billing.teyrin.app/v1/store/apple/verify", {
      body: JSON.stringify({
        deviceId: stranger,
        signedTransactionInfo: appleJws,
        transferCode: "66666666",
      }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    }),
  );
  assert.equal(sixthAttempt.status, 429);
  const sixthBody = (await sixthAttempt.json()) as {
    error: { code: string; message: string };
  };
  assert.equal(sixthBody.error.code, "too_many_transfer_attempts");
  assert.equal(
    sixthBody.error.message,
    "Too many incorrect transfer codes. Wait 15 minutes before trying again.",
  );

  // Confirm validActiveCode was immediately invalidated in store_transfer_codes!
  const validCodeHash = createHash("sha256")
    .update(validActiveCode, "utf8")
    .digest("hex");
  const codeRow = db
    .prepare("SELECT consumed_at FROM store_transfer_codes WHERE code_hash = ?")
    .get(validCodeHash) as { consumed_at: number | null };
  assert.notEqual(codeRow.consumed_at, null);

  // While locked out, even trying validActiveCode via /restore returns 429!
  const lockedRestore = await handler(
    new Request("https://billing.teyrin.app/v1/store/apple/restore", {
      body: JSON.stringify({
        deviceId: stranger,
        signedTransactions: [appleJws],
        transferCode: validActiveCode,
      }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    }),
  );
  assert.equal(lockedRestore.status, 429);
  assert.equal(
    (await lockedRestore.json()).error.code,
    "too_many_transfer_attempts",
  );

  // Meanwhile, the owner's Recovery Key accountSecret is NOT blocked by transfer-code lockout!
  // Remove phone2 first so a mobile slot is free to prove secret-based restore still works.
  db.prepare(
    "DELETE FROM devices WHERE subscription_id = ? AND device_id = ?",
  ).run(appleSub.id, phone2);
  const ownerStillWorks = await handler(
    new Request("https://billing.teyrin.app/v1/store/apple/verify", {
      body: JSON.stringify({
        accountSecret: ownerSecret,
        deviceId: phone2,
        signedTransactionInfo: appleJws,
      }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    }),
  );
  assert.equal(ownerStillWorks.status, 200);

  // Advance 15 minutes + 1s -> lockout clears, old code stays dead, newly minted code works!
  clockMs = startMs + 15 * 60_000 + 1_000;
  db.prepare(
    "DELETE FROM devices WHERE subscription_id = ? AND device_id = ?",
  ).run(appleSub.id, phone2);
  const oldCodeAfterLockout = await handler(
    new Request("https://billing.teyrin.app/v1/store/apple/verify", {
      body: JSON.stringify({
        deviceId: phone2,
        signedTransactionInfo: appleJws,
        transferCode: validActiveCode,
      }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    }),
  );
  assert.equal(oldCodeAfterLockout.status, 403);

  const freshCodeRes = await handler(
    new Request("https://billing.teyrin.app/v1/store/device-transfer-code", {
      headers: { Authorization: `Bearer ${desktopLicence}` },
      method: "POST",
    }),
  );
  assert.equal(freshCodeRes.status, 200);
  const { transferCode: freshCode } = (await freshCodeRes.json()) as {
    transferCode: string;
  };
  const freshRedeem = await handler(
    new Request("https://billing.teyrin.app/v1/store/apple/verify", {
      body: JSON.stringify({
        deviceId: phone2,
        signedTransactionInfo: appleJws,
        transferCode: freshCode,
      }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    }),
  );
  assert.equal(freshRedeem.status, 200);

  // --- PART 3: Same linked-Desktop transfer code + 5-guess lockout on Google Play ---
  clockMs = startMs;
  const gBuy = await handler(
    new Request("https://billing.teyrin.app/v1/store/google/verify", {
      body: JSON.stringify({
        accountSecret: ownerSecret,
        deviceId: phone1,
        purchaseToken: "tok_w4_xfer",
      }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    }),
  );
  assert.equal(gBuy.status, 200);
  const { licence: gP1Lic } = (await gBuy.json()) as { licence: string };
  const { code: gDeskCode } = (await (
    await handler(
      new Request("https://billing.teyrin.app/v1/activation-codes", {
        body: JSON.stringify({ licence: gP1Lic }),
        headers: { "Content-Type": "application/json" },
        method: "POST",
      }),
    )
  ).json()) as { code: string };
  const { licence: gDeskLic } = (await (
    await handler(
      new Request("https://billing.teyrin.app/v1/activate", {
        body: JSON.stringify({ code: gDeskCode, deviceId: desktopId }),
        headers: { "Content-Type": "application/json" },
        method: "POST",
      }),
    )
  ).json()) as { licence: string };
  const { transferCode: gValidCode } = (await (
    await handler(
      new Request("https://billing.teyrin.app/v1/store/device-transfer-code", {
        headers: { Authorization: `Bearer ${gDeskLic}` },
        method: "POST",
      }),
    )
  ).json()) as { transferCode: string };

  for (let i = 0; i < 5; i += 1) {
    const res = await handler(
      new Request("https://billing.teyrin.app/v1/store/google/verify", {
        body: JSON.stringify({
          deviceId: stranger,
          purchaseToken: "tok_w4_xfer",
          transferCode: `7777777${i + 2}`,
        }),
        headers: { "Content-Type": "application/json" },
        method: "POST",
      }),
    );
    assert.equal(res.status, 403);
  }
  const gSixth = await handler(
    new Request("https://billing.teyrin.app/v1/store/google/restore", {
      body: JSON.stringify({
        deviceId: stranger,
        purchases: [{ purchaseToken: "tok_w4_xfer" }],
        transferCode: gValidCode,
      }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    }),
  );
  assert.equal(gSixth.status, 429);
  assert.equal((await gSixth.json()).error.code, "too_many_transfer_attempts");
  const gCodeRow = db
    .prepare("SELECT consumed_at FROM store_transfer_codes WHERE code_hash = ?")
    .get(createHash("sha256").update(gValidCode, "utf8").digest("hex")) as {
    consumed_at: number | null;
  };
  assert.notEqual(gCodeRow.consumed_at, null);
});

test("Wave 5 Smaller Point #3 & Wave 6 Finding 5: 5 simultaneous reclaimMobileDevice / reclaimDevice: true calls let 1 phone win (1 move) and reject 4 with 409 reclaim_in_progress (0 moves)", async () => {
  const startMs = Date.UTC(2026, 11, 29, 16, 0, 0);
  const { privateKey } = generateKeyPairSync("ed25519");
  const chain = buildTestAppleChain(startMs);
  const googleRsa = generateKeyPairSync("rsa", { modulusLength: 2048 });

  // --- PART 1: Adversarial async interleaving stand-in DB (reproducing review stand-in DB) ---
  {
    const db = new DatabaseSync(":memory:");
    db.exec(readFileSync(new URL("../schema.sql", import.meta.url), "utf8"));
    const asyncYield = () =>
      new Promise<void>((resolve) => {
        setImmediate(resolve);
      });
    const makeStmt = (
      sql: string,
      values: readonly (number | string | null)[],
    ): SqlStatement => ({
      all: async <T>() => {
        await asyncYield();
        return { results: db.prepare(sql).all(...values) as T[] };
      },
      bind: (...next) => makeStmt(sql, next),
      first: async <T>() => {
        await asyncYield();
        return (db.prepare(sql).get(...values) as T | undefined) ?? null;
      },
      run: async () => {
        await asyncYield();
        return {
          meta: { changes: Number(db.prepare(sql).run(...values).changes) },
        };
      },
    });
    // Deliberately non-locking batch to prove in-process per-subscription lock prevents interleaving.
    const interleavedDb: SqlDatabase = {
      batch: async (statements) => {
        const results: { readonly meta: { readonly changes: number } }[] = [];
        for (const stmt of statements) {
          results.push(await stmt.run());
        }
        return results;
      },
      prepare: (sql) => makeStmt(sql, []),
    };

    const store = new BillingStore(interleavedDb);
    const subId = "apple_concurrent_reclaim_sub";
    const desktopId = "dddd0000-0000-4000-8000-000000000000";
    const phone0 = "eeee0000-0000-4000-8000-000000000000";

    await store.apply(
      {
        customerId: "apple:9500101",
        eventAt: new Date(startMs).toISOString(),
        id: subId,
        paidThrough: startMs + 30 * DAY_MS,
        plan: "professional",
        priceId: "com.teyrin.sub.plus.monthly",
        seats: 1,
        status: "active",
      },
      { now: startMs },
    );
    await store.upsertStoreSubscription({
      accountSecretHash: createHash("sha256")
        .update("initial-owner-secret-0000", "utf8")
        .digest("hex"),
      environment: "production",
      externalId: "9500101",
      latestTransactionId: "9500101",
      now: startMs,
      productId: "com.teyrin.sub.plus.monthly",
      store: "apple",
      subscriptionId: subId,
    });
    await store.addDevice({
      deviceId: desktopId,
      deviceKind: "computer",
      limit: 3,
      now: startMs,
      subscriptionId: subId,
    });
    await store.addDevice({
      deviceId: phone0,
      deviceKind: "mobile",
      limit: 2,
      now: startMs,
      subscriptionId: subId,
    });

    const racingPhones = [
      "eeee0001-1111-4111-8111-111111111111",
      "eeee0002-2222-4222-8222-222222222222",
      "eeee0003-3333-4333-8333-333333333333",
      "eeee0004-4444-4444-8444-444444444444",
      "eeee0005-5555-4555-8555-555555555555",
    ] as const;

    const outcomes = await Promise.all(
      racingPhones.map((deviceId, idx) =>
        store.reclaimMobileDevice({
          accountSecretHash: createHash("sha256")
            .update(`concurrent-secret-${idx}-0123456789`, "utf8")
            .digest("hex"),
          maxReclaims: 3,
          newDeviceId: deviceId,
          now: startMs + 1_000,
          subscriptionId: subId,
          windowMs: 30 * DAY_MS,
        }),
      ),
    );

    assert.equal(outcomes.filter((r) => r === "ok").length, 1);
    assert.equal(outcomes.filter((r) => r === "in_progress").length, 4);

    const mobileRows = db
      .prepare(
        "SELECT device_id FROM devices WHERE subscription_id = ? AND device_kind = 'mobile'",
      )
      .all(subId) as { device_id: string }[];
    assert.equal(
      mobileRows.length,
      1,
      `Expected strictly 1 mobile device linked, found ${mobileRows.length}`,
    );
    const winningIdx = racingPhones.indexOf(
      mobileRows[0]!.device_id as (typeof racingPhones)[number],
    );
    assert.ok(winningIdx >= 0 && winningIdx < racingPhones.length);

    const desktopRows = db
      .prepare(
        "SELECT device_id FROM devices WHERE subscription_id = ? AND COALESCE(device_kind, 'computer') = 'computer'",
      )
      .all(subId) as { device_id: string }[];
    assert.deepEqual(
      desktopRows.map((r) => r.device_id),
      [desktopId],
    );

    const reclaimCount = db
      .prepare(
        "SELECT COUNT(*) AS count FROM store_device_reclaims WHERE subscription_id = ?",
      )
      .get(subId) as { count: number };
    assert.equal(reclaimCount.count, 1);

    const storedSub = db
      .prepare(
        "SELECT account_secret_hash FROM store_subscriptions WHERE subscription_id = ?",
      )
      .get(subId) as { account_secret_hash: string };
    assert.equal(
      storedSub.account_secret_hash,
      createHash("sha256")
        .update(`concurrent-secret-${winningIdx}-0123456789`, "utf8")
        .digest("hex"),
    );
  }

  // --- PART 2: Full HTTP concurrency on Apple & Google (`reclaimDevice: true`) ---
  {
    const { db, sqlDb } = sqliteDb();
    // Wrap sqlDb with async yields on every query while keeping atomic SQLite transactions for batch().
    const asyncYield = () =>
      new Promise<void>((resolve) => {
        setImmediate(resolve);
      });
    const makeAsyncStmt = (
      sql: string,
      values: readonly (number | string | null)[],
    ): SqlStatement => ({
      all: async <T>() => {
        await asyncYield();
        return sqlDb
          .prepare(sql)
          .bind(...values)
          .all<T>();
      },
      bind: (...next) => makeAsyncStmt(sql, next),
      first: async <T>() => {
        await asyncYield();
        return sqlDb
          .prepare(sql)
          .bind(...values)
          .first<T>();
      },
      run: async () => {
        await asyncYield();
        return sqlDb
          .prepare(sql)
          .bind(...values)
          .run();
      },
    });
    const asyncD1Db: SqlDatabase = {
      batch: async (statements) => {
        await asyncYield();
        db.exec("BEGIN IMMEDIATE");
        try {
          const results: { readonly meta: { readonly changes: number } }[] = [];
          for (const stmt of statements) {
            results.push(await stmt.run());
          }
          db.exec("COMMIT");
          return results;
        } catch (error) {
          db.exec("ROLLBACK");
          throw error;
        }
      },
      prepare: (sql) => makeAsyncStmt(sql, []),
    };

    const handler = createBillingHandler({
      database: asyncD1Db,
      fetcher: async (input) => {
        const url = String(input);
        if (url === "https://oauth2.googleapis.com/token") {
          return Response.json({
            access_token: ["oauth", "tok", "w5", "conc"].join("-"),
          });
        }
        if (url.includes("/tokens/tok_w5_conc")) {
          return Response.json({
            acknowledgementState: "ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED",
            latestOrderId: "GPA.5500-1111-2222-33333",
            lineItems: [
              {
                expiryTime: new Date(startMs + 30 * DAY_MS).toISOString(),
                productId: "com.teyrin.sub.plus.monthly",
              },
            ],
            subscriptionState: "SUBSCRIPTION_STATE_ACTIVE",
          });
        }
        return new Response("not found", { status: 404 });
      },
      licencePrivateKey: privateKey,
      mobileStores: {
        apple: {
          bundleId: "com.teyrin.companion",
          trustedRootFingerprints: [chain.rootFingerprint],
        },
        google: {
          packageName: "com.teyrin.companion",
          serviceAccountEmail: "billing@teyrin.iam.gserviceaccount.com",
          serviceAccountPrivateKeyPem: googleRsa.privateKey.export({
            format: "pem",
            type: "pkcs8",
          }) as string,
        },
      },
      now: () => startMs,
      pricePlans: {},
      stripeSecretKey: ["sk", "live", "w5conc"].join("_"),
      stripeWebhookSecret: ["whsec", "live", "w5conc"].join("_"),
      testMode: false,
    });

    const desktopId = "ffff0000-0000-4000-8000-000000000000";
    const phone0 = "ffff0001-0000-4000-8000-000000000000";
    const racingPhones = [
      "ffff0011-1111-4111-8111-111111111111",
      "ffff0022-2222-4222-8222-222222222222",
      "ffff0033-3333-4333-8333-333333333333",
      "ffff0044-4444-4444-8444-444444444444",
      "ffff0055-5555-4555-8555-555555555555",
    ] as const;

    // Seed Apple subscription + linked desktop.
    const appleJws = signAppleTestJws({
      leafPrivateKey: chain.leaf.privateKey,
      payload: {
        bundleId: "com.teyrin.companion",
        environment: "Production",
        expiresDate: startMs + 30 * DAY_MS,
        originalTransactionId: "9500201",
        productId: "com.teyrin.sub.plus.monthly",
        purchaseDate: startMs - 5_000,
        signedDate: startMs - 5_000,
        transactionId: "9500201",
      },
      x5cDers: chain.x5cDers,
    });
    const initApple = await handler(
      new Request("https://billing.teyrin.app/v1/store/apple/verify", {
        body: JSON.stringify({
          accountSecret: ["w5", "init", "apple", "secret01234567"].join("-"),
          deviceId: phone0,
          signedTransactionInfo: appleJws,
        }),
        headers: { "Content-Type": "application/json" },
        method: "POST",
      }),
    );
    assert.equal(initApple.status, 200);
    const { licence: initAppleLic, subscription: appleSub } =
      (await initApple.json()) as {
        licence: string;
        subscription: { id: string };
      };
    const { code: desktopCode } = (await (
      await handler(
        new Request("https://billing.teyrin.app/v1/activation-codes", {
          body: JSON.stringify({ licence: initAppleLic }),
          headers: { "Content-Type": "application/json" },
          method: "POST",
        }),
      )
    ).json()) as { code: string };
    assert.equal(
      (
        await handler(
          new Request("https://billing.teyrin.app/v1/activate", {
            body: JSON.stringify({ code: desktopCode, deviceId: desktopId }),
            headers: { "Content-Type": "application/json" },
            method: "POST",
          }),
        )
      ).status,
      200,
    );

    // Fire 5 simultaneous Apple reclaimDevice: true requests.
    const appleResponses = await Promise.all(
      racingPhones.map((deviceId, idx) =>
        handler(
          new Request("https://billing.teyrin.app/v1/store/apple/verify", {
            body: JSON.stringify({
              accountSecret: [
                "w5",
                "apple",
                "race",
                String(idx),
                "0123456789",
              ].join("-"),
              deviceId,
              reclaimDevice: true,
              signedTransactionInfo: appleJws,
            }),
            headers: { "Content-Type": "application/json" },
            method: "POST",
          }),
        ),
      ),
    );
    const appleStatuses = appleResponses.map((r) => r.status);
    assert.equal(
      appleStatuses.filter((s) => s === 200).length,
      1,
      `Expected strictly 1 Apple winner, got statuses: ${appleStatuses.join(",")}`,
    );
    assert.equal(
      appleStatuses.filter((s) => s === 409).length,
      4,
      `Expected 4 Apple 409 reclaim_in_progress rejections, got statuses: ${appleStatuses.join(",")}`,
    );

    const appleMobiles = db
      .prepare(
        "SELECT device_id FROM devices WHERE subscription_id = ? AND device_kind = 'mobile'",
      )
      .all(appleSub.id) as { device_id: string }[];
    assert.equal(
      appleMobiles.length,
      1,
      `Expected strictly 1 Apple mobile device linked, got ${appleMobiles.length}`,
    );
    const appleDesktops = db
      .prepare(
        "SELECT device_id FROM devices WHERE subscription_id = ? AND COALESCE(device_kind, 'computer') = 'computer'",
      )
      .all(appleSub.id) as { device_id: string }[];
    assert.deepEqual(
      appleDesktops.map((r) => r.device_id),
      [desktopId],
    );
    const appleReclaims = db
      .prepare(
        "SELECT COUNT(*) AS count FROM store_device_reclaims WHERE subscription_id = ?",
      )
      .get(appleSub.id) as { count: number };
    assert.equal(appleReclaims.count, 1);

    // Verify 1 winner received a valid renewable licence and all 4 losers got 409 reclaim_in_progress.
    const appleBodies = (await Promise.all(
      appleResponses.map((r) => r.json()),
    )) as Array<{
      error?: { code?: string; message?: string };
      licence?: string;
    }>;
    const appleRejected = appleBodies.filter((b) => b.error);
    assert.equal(appleRejected.length, 4);
    for (const rej of appleRejected) {
      assert.equal(rej.error?.code, "reclaim_in_progress");
      assert.equal(
        rej.error?.message,
        "Another device is currently moving this plan. Please try again in a moment.",
      );
    }
    const issuedLicences = appleBodies
      .map((b) => b.licence)
      .filter((lic): lic is string => typeof lic === "string");
    assert.equal(issuedLicences.length, 1);
    const renewRes = await handler(
      new Request("https://billing.teyrin.app/v1/renew", {
        body: JSON.stringify({ licence: issuedLicences[0] }),
        headers: { "Content-Type": "application/json" },
        method: "POST",
      }),
    );
    assert.equal(renewRes.status, 200);

    // Verify account_secret_hash matches the 1 surviving mobile device.
    const winnerAppleIdx = racingPhones.indexOf(
      appleMobiles[0]!.device_id as (typeof racingPhones)[number],
    );
    assert.ok(winnerAppleIdx >= 0);
    const appleSecretRow = db
      .prepare(
        "SELECT account_secret_hash FROM store_subscriptions WHERE subscription_id = ?",
      )
      .get(appleSub.id) as { account_secret_hash: string };
    assert.equal(
      appleSecretRow.account_secret_hash,
      createHash("sha256")
        .update(
          ["w5", "apple", "race", String(winnerAppleIdx), "0123456789"].join(
            "-",
          ),
          "utf8",
        )
        .digest("hex"),
    );

    // Seed Google subscription and fire 5 simultaneous Google reclaimDevice: true requests.
    const initGoogle = await handler(
      new Request("https://billing.teyrin.app/v1/store/google/verify", {
        body: JSON.stringify({
          accountSecret: ["w5", "init", "google", "secret0123456"].join("-"),
          deviceId: phone0,
          purchaseToken: "tok_w5_conc",
        }),
        headers: { "Content-Type": "application/json" },
        method: "POST",
      }),
    );
    assert.equal(initGoogle.status, 200);
    const { subscription: googleSub } = (await initGoogle.json()) as {
      subscription: { id: string };
    };

    const googleResponses = await Promise.all(
      racingPhones.map((deviceId, idx) =>
        handler(
          new Request("https://billing.teyrin.app/v1/store/google/verify", {
            body: JSON.stringify({
              accountSecret: [
                "w5",
                "google",
                "race",
                String(idx),
                "0123456789",
              ].join("-"),
              deviceId,
              purchaseToken: "tok_w5_conc",
              reclaimDevice: true,
            }),
            headers: { "Content-Type": "application/json" },
            method: "POST",
          }),
        ),
      ),
    );
    const googleStatuses = googleResponses.map((r) => r.status);
    assert.equal(
      googleStatuses.filter((s) => s === 200).length,
      1,
      `Expected strictly 1 Google winner, got statuses: ${googleStatuses.join(",")}`,
    );
    assert.equal(
      googleStatuses.filter((s) => s === 409).length,
      4,
      `Expected 4 Google 409 reclaim_in_progress rejections, got statuses: ${googleStatuses.join(",")}`,
    );
    const googleBodies = (await Promise.all(
      googleResponses.map((r) => r.json()),
    )) as Array<{
      error?: { code?: string; message?: string };
      licence?: string;
    }>;
    for (const rej of googleBodies.filter((b) => b.error)) {
      assert.equal(rej.error?.code, "reclaim_in_progress");
      assert.equal(
        rej.error?.message,
        "Another device is currently moving this plan. Please try again in a moment.",
      );
    }

    const googleMobiles = db
      .prepare(
        "SELECT device_id FROM devices WHERE subscription_id = ? AND device_kind = 'mobile'",
      )
      .all(googleSub.id) as { device_id: string }[];
    assert.equal(
      googleMobiles.length,
      1,
      `Expected strictly 1 Google mobile device linked, got ${googleMobiles.length}`,
    );
    const googleReclaims = db
      .prepare(
        "SELECT COUNT(*) AS count FROM store_device_reclaims WHERE subscription_id = ?",
      )
      .get(googleSub.id) as { count: number };
    assert.equal(googleReclaims.count, 1);
  }
});

test("Wave 6 Finding 5: same-phone reclaim (3 sequential & 3 simultaneous) consumes strictly 1 move (0 if already owner), preserves remaining quota, and failed moves never burn quota", async () => {
  const startMs = Date.UTC(2026, 11, 29, 17, 0, 0);
  const { privateKey } = generateKeyPairSync("ed25519");
  const chain = buildTestAppleChain(startMs);
  const googleRsa = generateKeyPairSync("rsa", { modulusLength: 2048 });

  // --- PART 1: Store-level same-phone idempotency, concurrency, and rollback safety ---
  {
    const db = new DatabaseSync(":memory:");
    db.exec(readFileSync(new URL("../schema.sql", import.meta.url), "utf8"));
    const asyncYield = () =>
      new Promise<void>((resolve) => {
        setImmediate(resolve);
      });
    let failNextBatch = false;
    const makeStmt = (
      sql: string,
      values: readonly (number | string | null)[],
    ): SqlStatement => ({
      all: async <T>() => {
        await asyncYield();
        return { results: db.prepare(sql).all(...values) as T[] };
      },
      bind: (...next) => makeStmt(sql, next),
      first: async <T>() => {
        await asyncYield();
        return (db.prepare(sql).get(...values) as T | undefined) ?? null;
      },
      run: async () => {
        await asyncYield();
        return {
          meta: { changes: Number(db.prepare(sql).run(...values).changes) },
        };
      },
    });
    const asyncDb: SqlDatabase = {
      batch: async (statements) => {
        await asyncYield();
        db.exec("BEGIN IMMEDIATE");
        try {
          const results: { readonly meta: { readonly changes: number } }[] = [];
          for (let i = 0; i < statements.length; i += 1) {
            if (failNextBatch && i === 2) {
              failNextBatch = false;
              throw new Error("simulated D1 transient batch failure");
            }
            results.push(await statements[i]!.run());
          }
          db.exec("COMMIT");
          return results;
        } catch (error) {
          db.exec("ROLLBACK");
          throw error;
        }
      },
      prepare: (sql) => makeStmt(sql, []),
    };

    const store = new BillingStore(asyncDb);
    const subId = "apple_w6_same_phone_sub";
    const phone0 = "aaaa0000-0000-4000-8000-000000000000";
    const phone1 = "aaaa0001-1111-4111-8111-111111111111";
    const phone2 = "aaaa0002-2222-4222-8222-222222222222";
    const phone3 = "aaaa0003-3333-4333-8333-333333333333";
    const phone4 = "aaaa0004-4444-4444-8444-444444444444";

    await store.apply(
      {
        customerId: "apple:9600501",
        eventAt: new Date(startMs).toISOString(),
        id: subId,
        paidThrough: startMs + 30 * DAY_MS,
        plan: "professional",
        priceId: "com.teyrin.sub.plus.monthly",
        seats: 1,
        status: "active",
      },
      { now: startMs },
    );
    await store.upsertStoreSubscription({
      accountSecretHash: createHash("sha256")
        .update("phone0-initial-secret-01234567", "utf8")
        .digest("hex"),
      environment: "production",
      externalId: "9600501",
      latestTransactionId: "9600501",
      now: startMs,
      productId: "com.teyrin.sub.plus.monthly",
      store: "apple",
      subscriptionId: subId,
    });
    await store.addDevice({
      deviceId: phone0,
      deviceKind: "mobile",
      limit: 2,
      now: startMs,
      subscriptionId: subId,
    });

    const reclaimCount = () =>
      (
        db
          .prepare(
            "SELECT COUNT(*) AS count FROM store_device_reclaims WHERE subscription_id = ?",
          )
          .get(subId) as { count: number }
      ).count;

    // 1. Phone0 already holds the plan -> consumes 0 moves while updating secret if supplied.
    const rotatedHash0 = createHash("sha256")
      .update("phone0-rotated-secret-01234567", "utf8")
      .digest("hex");
    assert.equal(
      await store.reclaimMobileDevice({
        accountSecretHash: rotatedHash0,
        maxReclaims: 3,
        newDeviceId: phone0,
        now: startMs + 500,
        subscriptionId: subId,
        windowMs: 30 * DAY_MS,
      }),
      "ok",
    );
    assert.equal(reclaimCount(), 0);
    // Retrying with no secret preserves rotatedHash0 instead of wiping it.
    assert.equal(
      await store.reclaimMobileDevice({
        maxReclaims: 3,
        newDeviceId: phone0,
        now: startMs + 600,
        subscriptionId: subId,
        windowMs: 30 * DAY_MS,
      }),
      "ok",
    );
    assert.equal(reclaimCount(), 0);
    assert.equal(
      (
        db
          .prepare(
            "SELECT account_secret_hash FROM store_subscriptions WHERE subscription_id = ?",
          )
          .get(subId) as { account_secret_hash: string }
      ).account_secret_hash,
      rotatedHash0,
    );

    // 2. Failed/aborted batch during move to phone1 burns 0 moves and leaves phone0 linked.
    failNextBatch = true;
    await assert.rejects(
      store.reclaimMobileDevice({
        accountSecretHash: createHash("sha256")
          .update("phone1-failed-secret-01234567", "utf8")
          .digest("hex"),
        maxReclaims: 3,
        newDeviceId: phone1,
        now: startMs + 1_000,
        subscriptionId: subId,
        windowMs: 30 * DAY_MS,
      }),
      /simulated D1 transient batch failure/u,
    );
    assert.equal(reclaimCount(), 0);

    // 3. 3 sequential requests from phone1 -> all return "ok", consume strictly 1 move.
    const hash1 = createHash("sha256")
      .update("phone1-secret-0123456789", "utf8")
      .digest("hex");
    for (let i = 0; i < 3; i += 1) {
      assert.equal(
        await store.reclaimMobileDevice({
          accountSecretHash: hash1,
          maxReclaims: 3,
          newDeviceId: phone1,
          now: startMs + 2_000 + i * 100,
          subscriptionId: subId,
          windowMs: 30 * DAY_MS,
        }),
        "ok",
      );
    }
    assert.equal(reclaimCount(), 1);

    // 4. 3 simultaneous requests from phone2 -> all 3 return "ok", consume strictly 1 move (total = 2).
    const hash2 = createHash("sha256")
      .update("phone2-secret-0123456789", "utf8")
      .digest("hex");
    const simPhone2 = await Promise.all([
      store.reclaimMobileDevice({
        accountSecretHash: hash2,
        maxReclaims: 3,
        newDeviceId: phone2,
        now: startMs + 3_000,
        subscriptionId: subId,
        windowMs: 30 * DAY_MS,
      }),
      store.reclaimMobileDevice({
        accountSecretHash: hash2,
        maxReclaims: 3,
        newDeviceId: phone2,
        now: startMs + 3_001,
        subscriptionId: subId,
        windowMs: 30 * DAY_MS,
      }),
      store.reclaimMobileDevice({
        accountSecretHash: hash2,
        maxReclaims: 3,
        newDeviceId: phone2,
        now: startMs + 3_002,
        subscriptionId: subId,
        windowMs: 30 * DAY_MS,
      }),
    ]);
    assert.deepEqual(simPhone2, ["ok", "ok", "ok"]);
    assert.equal(reclaimCount(), 2);

    // 5. 3rd distinct phone (phone3) succeeds (total = 3), retries from phone3 still succeed (0 extra moves),
    //    and 4th distinct phone (phone4) hits "limit_reached"!
    assert.equal(
      await store.reclaimMobileDevice({
        maxReclaims: 3,
        newDeviceId: phone3,
        now: startMs + 4_000,
        subscriptionId: subId,
        windowMs: 30 * DAY_MS,
      }),
      "ok",
    );
    assert.equal(reclaimCount(), 3);
    assert.equal(
      await store.reclaimMobileDevice({
        maxReclaims: 3,
        newDeviceId: phone3,
        now: startMs + 4_100,
        subscriptionId: subId,
        windowMs: 30 * DAY_MS,
      }),
      "ok",
    );
    assert.equal(reclaimCount(), 3);
    assert.equal(
      await store.reclaimMobileDevice({
        maxReclaims: 3,
        newDeviceId: phone4,
        now: startMs + 5_000,
        subscriptionId: subId,
        windowMs: 30 * DAY_MS,
      }),
      "limit_reached",
    );
    assert.equal(reclaimCount(), 3);
  }

  // --- PART 2: Full HTTP Apple & Google — 3 simultaneous + 3 sequential same-phone reclaims consume strictly 1 move ---
  {
    const { db, sqlDb } = sqliteDb();
    const asyncYield = () =>
      new Promise<void>((resolve) => {
        setImmediate(resolve);
      });
    const makeAsyncStmt = (
      sql: string,
      values: readonly (number | string | null)[],
    ): SqlStatement => ({
      all: async <T>() => {
        await asyncYield();
        return sqlDb
          .prepare(sql)
          .bind(...values)
          .all<T>();
      },
      bind: (...next) => makeAsyncStmt(sql, next),
      first: async <T>() => {
        await asyncYield();
        return sqlDb
          .prepare(sql)
          .bind(...values)
          .first<T>();
      },
      run: async () => {
        await asyncYield();
        return sqlDb
          .prepare(sql)
          .bind(...values)
          .run();
      },
    });
    const asyncD1Db: SqlDatabase = {
      batch: async (statements) => {
        await asyncYield();
        db.exec("BEGIN IMMEDIATE");
        try {
          const results: { readonly meta: { readonly changes: number } }[] = [];
          for (const stmt of statements) {
            results.push(await stmt.run());
          }
          db.exec("COMMIT");
          return results;
        } catch (error) {
          db.exec("ROLLBACK");
          throw error;
        }
      },
      prepare: (sql) => makeAsyncStmt(sql, []),
    };

    const handler = createBillingHandler({
      database: asyncD1Db,
      fetcher: async (input) => {
        const url = String(input);
        if (url === "https://oauth2.googleapis.com/token") {
          return Response.json({
            access_token: ["oauth", "tok", "w6", "same"].join("-"),
          });
        }
        if (url.includes("/tokens/tok_w6_same")) {
          return Response.json({
            acknowledgementState: "ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED",
            latestOrderId: "GPA.6600-1111-2222-33333",
            lineItems: [
              {
                expiryTime: new Date(startMs + 30 * DAY_MS).toISOString(),
                productId: "com.teyrin.sub.plus.monthly",
              },
            ],
            subscriptionState: "SUBSCRIPTION_STATE_ACTIVE",
          });
        }
        return new Response("not found", { status: 404 });
      },
      licencePrivateKey: privateKey,
      mobileStores: {
        apple: {
          bundleId: "com.teyrin.companion",
          trustedRootFingerprints: [chain.rootFingerprint],
        },
        google: {
          packageName: "com.teyrin.companion",
          serviceAccountEmail: "billing@teyrin.iam.gserviceaccount.com",
          serviceAccountPrivateKeyPem: googleRsa.privateKey.export({
            format: "pem",
            type: "pkcs8",
          }) as string,
        },
      },
      now: () => startMs,
      pricePlans: {},
      stripeSecretKey: ["sk", "live", "w6same"].join("_"),
      stripeWebhookSecret: ["whsec", "live", "w6same"].join("_"),
      testMode: false,
    });

    const phone0 = "bbbb0000-0000-4000-8000-000000000000";
    const phoneA = "bbbb0001-1111-4111-8111-111111111111";
    const phoneB = "bbbb0002-2222-4222-8222-222222222222";
    const phoneC = "bbbb0003-3333-4333-8333-333333333333";
    const phoneD = "bbbb0004-4444-4444-8444-444444444444";

    const appleJws = signAppleTestJws({
      leafPrivateKey: chain.leaf.privateKey,
      payload: {
        bundleId: "com.teyrin.companion",
        environment: "Production",
        expiresDate: startMs + 30 * DAY_MS,
        originalTransactionId: "9600601",
        productId: "com.teyrin.sub.plus.monthly",
        purchaseDate: startMs - 5_000,
        signedDate: startMs - 5_000,
        transactionId: "9600601",
      },
      x5cDers: chain.x5cDers,
    });

    // Apple: initial link on phone0.
    const initApple = await handler(
      new Request("https://billing.teyrin.app/v1/store/apple/verify", {
        body: JSON.stringify({
          accountSecret: ["w6", "apple", "phone0", "0123456789"].join("-"),
          deviceId: phone0,
          signedTransactionInfo: appleJws,
        }),
        headers: { "Content-Type": "application/json" },
        method: "POST",
      }),
    );
    assert.equal(initApple.status, 200);
    const { subscription: appleSub } = (await initApple.json()) as {
      subscription: { id: string };
    };

    const countReclaims = (subId: string) =>
      (
        db
          .prepare(
            "SELECT COUNT(*) AS count FROM store_device_reclaims WHERE subscription_id = ?",
          )
          .get(subId) as { count: number }
      ).count;

    // 3 simultaneous Apple reclaim requests from phoneA -> all 3 return 200, strictly 1 move consumed!
    const appleSim = await Promise.all(
      [0, 1, 2].map(() =>
        handler(
          new Request("https://billing.teyrin.app/v1/store/apple/reclaim", {
            body: JSON.stringify({
              accountSecret: ["w6", "apple", "phoneA", "0123456789"].join("-"),
              deviceId: phoneA,
              signedTransactionInfo: appleJws,
            }),
            headers: { "Content-Type": "application/json" },
            method: "POST",
          }),
        ),
      ),
    );
    assert.deepEqual(
      appleSim.map((r) => r.status),
      [200, 200, 200],
    );
    assert.equal(countReclaims(appleSub.id), 1);

    // 3 MORE sequential Apple reclaim requests from phoneA -> all 200, still strictly 1 move!
    for (let i = 0; i < 3; i += 1) {
      const res = await handler(
        new Request("https://billing.teyrin.app/v1/store/apple/verify", {
          body: JSON.stringify({
            accountSecret: ["w6", "apple", "phoneA", "0123456789"].join("-"),
            deviceId: phoneA,
            reclaimDevice: true,
            signedTransactionInfo: appleJws,
          }),
          headers: { "Content-Type": "application/json" },
          method: "POST",
        }),
      );
      assert.equal(res.status, 200);
    }
    assert.equal(countReclaims(appleSub.id), 1);

    // Next 2 distinct moves (phoneB, phoneC) STILL succeed (moves 2 & 3)!
    for (const [phone, label] of [
      [phoneB, "phoneB"],
      [phoneC, "phoneC"],
    ] as const) {
      const res = await handler(
        new Request("https://billing.teyrin.app/v1/store/apple/reclaim", {
          body: JSON.stringify({
            accountSecret: ["w6", "apple", label, "0123456789"].join("-"),
            deviceId: phone,
            signedTransactionInfo: appleJws,
          }),
          headers: { "Content-Type": "application/json" },
          method: "POST",
        }),
      );
      assert.equal(res.status, 200);
    }
    assert.equal(countReclaims(appleSub.id), 3);

    // 4th distinct phone (phoneD) hits 429 reclaim_limit_reached!
    const appleFourth = await handler(
      new Request("https://billing.teyrin.app/v1/store/apple/reclaim", {
        body: JSON.stringify({
          accountSecret: ["w6", "apple", "phoneD", "0123456789"].join("-"),
          deviceId: phoneD,
          signedTransactionInfo: appleJws,
        }),
        headers: { "Content-Type": "application/json" },
        method: "POST",
      }),
    );
    assert.equal(appleFourth.status, 429);
    assert.equal(
      ((await appleFourth.json()) as { error: { code: string } }).error.code,
      "reclaim_limit_reached",
    );

    // Google: same test — 3 simultaneous + 3 sequential from phoneA consume 1 move, next 2 succeed, 4th hits 429!
    const initGoogle = await handler(
      new Request("https://billing.teyrin.app/v1/store/google/verify", {
        body: JSON.stringify({
          accountSecret: ["w6", "google", "phone0", "0123456789"].join("-"),
          deviceId: phone0,
          purchaseToken: "tok_w6_same",
        }),
        headers: { "Content-Type": "application/json" },
        method: "POST",
      }),
    );
    assert.equal(initGoogle.status, 200);
    const { subscription: googleSub } = (await initGoogle.json()) as {
      subscription: { id: string };
    };

    const googleSim = await Promise.all(
      [0, 1, 2].map(() =>
        handler(
          new Request("https://billing.teyrin.app/v1/store/google/reclaim", {
            body: JSON.stringify({
              accountSecret: ["w6", "google", "phoneA", "0123456789"].join("-"),
              deviceId: phoneA,
              purchaseToken: "tok_w6_same",
            }),
            headers: { "Content-Type": "application/json" },
            method: "POST",
          }),
        ),
      ),
    );
    assert.deepEqual(
      googleSim.map((r) => r.status),
      [200, 200, 200],
    );
    assert.equal(countReclaims(googleSub.id), 1);

    for (let i = 0; i < 3; i += 1) {
      const res = await handler(
        new Request("https://billing.teyrin.app/v1/store/google/verify", {
          body: JSON.stringify({
            accountSecret: ["w6", "google", "phoneA", "0123456789"].join("-"),
            deviceId: phoneA,
            purchaseToken: "tok_w6_same",
            reclaimDevice: true,
          }),
          headers: { "Content-Type": "application/json" },
          method: "POST",
        }),
      );
      assert.equal(res.status, 200);
    }
    assert.equal(countReclaims(googleSub.id), 1);

    for (const [phone, label] of [
      [phoneB, "phoneB"],
      [phoneC, "phoneC"],
    ] as const) {
      const res = await handler(
        new Request("https://billing.teyrin.app/v1/store/google/reclaim", {
          body: JSON.stringify({
            accountSecret: ["w6", "google", label, "0123456789"].join("-"),
            deviceId: phone,
            purchaseToken: "tok_w6_same",
          }),
          headers: { "Content-Type": "application/json" },
          method: "POST",
        }),
      );
      assert.equal(res.status, 200);
    }
    assert.equal(countReclaims(googleSub.id), 3);

    const googleFourth = await handler(
      new Request("https://billing.teyrin.app/v1/store/google/reclaim", {
        body: JSON.stringify({
          accountSecret: ["w6", "google", "phoneD", "0123456789"].join("-"),
          deviceId: phoneD,
          purchaseToken: "tok_w6_same",
        }),
        headers: { "Content-Type": "application/json" },
        method: "POST",
      }),
    );
    assert.equal(googleFourth.status, 429);
    assert.equal(
      ((await googleFourth.json()) as { error: { code: string } }).error.code,
      "reclaim_limit_reached",
    );
  }
});

test("Wave 7 Codex Finding 3 / Claude Finding 4: atomic cross-handle / cross-worker reclaimMobileDevice prevents duplicate moves across independent BillingStore & HTTP Worker instances", async () => {
  const startMs = Date.UTC(2026, 11, 29, 18, 0, 0);
  const { privateKey } = generateKeyPairSync("ed25519");
  const chain = buildTestAppleChain(startMs);
  const googleRsa = generateKeyPairSync("rsa", { modulusLength: 2048 });

  const asyncYield = () =>
    new Promise<void>((resolve) => {
      setImmediate(resolve);
    });

  /**
   * Builds a fresh, object-distinct `SqlDatabase` handle backed by a shared
   * `DatabaseSync` instance (simulating separate Cloudflare Worker isolates
   * hitting one D1 SQLite database). Serialises `batch()` execution via a
   * shared promise queue so concurrent reads interleave before batches commit.
   */
  function createSharedSqliteHarness(opts?: {
    readonly legacySchema?: boolean;
    readonly nonTransactionalBatch?: boolean;
  }) {
    const db = new DatabaseSync(":memory:");
    db.exec(readFileSync(new URL("../schema.sql", import.meta.url), "utf8"));
    if (opts?.legacySchema) {
      db.exec("DROP TABLE store_reclaim_leases");
      db.exec("DROP TABLE store_device_reclaims");
      db.exec(`
        CREATE TABLE store_device_reclaims (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          subscription_id TEXT NOT NULL,
          new_device_id TEXT NOT NULL,
          reclaimed_at INTEGER NOT NULL
        );
        CREATE INDEX store_device_reclaims_sub
          ON store_device_reclaims (subscription_id, reclaimed_at);
      `);
    }

    let batchChain = Promise.resolve();

    const createHandle = (): SqlDatabase => {
      const makeStmt = (
        sql: string,
        values: readonly (number | string | null)[],
      ): SqlStatement => ({
        all: async <T>() => {
          await asyncYield();
          return { results: db.prepare(sql).all(...values) as T[] };
        },
        bind: (...next) => makeStmt(sql, next),
        first: async <T>() => {
          await asyncYield();
          return (db.prepare(sql).get(...values) as T | undefined) ?? null;
        },
        run: async () => {
          await asyncYield();
          return {
            meta: { changes: Number(db.prepare(sql).run(...values).changes) },
          };
        },
      });

      const runStmtSync = (stmt: SqlStatement) => stmt.run();

      return {
        batch: async (statements) => {
          if (opts?.nonTransactionalBatch) {
            const results: { readonly meta: { readonly changes: number } }[] =
              [];
            for (const stmt of statements) {
              results.push(await runStmtSync(stmt));
            }
            return results;
          }
          const runOneBatch = async () => {
            await asyncYield();
            db.exec("BEGIN IMMEDIATE");
            try {
              const results: {
                readonly meta: { readonly changes: number };
              }[] = [];
              for (const stmt of statements) {
                results.push(await stmt.run());
              }
              db.exec("COMMIT");
              return results;
            } catch (error) {
              db.exec("ROLLBACK");
              throw error;
            }
          };
          const scheduled = batchChain.then(runOneBatch, runOneBatch);
          batchChain = scheduled.then(
            () => undefined,
            () => undefined,
          );
          return scheduled;
        },
        prepare: (sql) => makeStmt(sql, []),
      };
    };

    return { createHandle, db };
  }

  // --- CASE 1 & 2 (both fresh schema AND legacy unmigrated DB, plus non-transactional stand-in DB):
  //     3 independent BillingStore handles racing for the SAME phone consume strictly 1 move,
  //     including when 2 of 3 moves were ALREADY used (only 1 move remains!) ---
  for (const mode of [
    {
      label: "fresh-schema",
      legacySchema: false,
      nonTransactionalBatch: false,
    },
    {
      label: "legacy-auto-migrate",
      legacySchema: true,
      nonTransactionalBatch: false,
    },
    {
      label: "interleaved-non-tx",
      legacySchema: false,
      nonTransactionalBatch: true,
    },
  ] as const) {
    const { createHandle, db } = createSharedSqliteHarness(mode);
    const seedStore = new BillingStore(createHandle());
    const store1 = new BillingStore(createHandle());
    const store2 = new BillingStore(createHandle());
    const store3 = new BillingStore(createHandle());

    const subId = `apple_w7_same_${mode.label}`;
    const phone0 = "c7000000-0000-4000-8000-000000000000";
    const phoneA = "c7000001-1111-4111-8111-111111111111";
    const phoneB = "c7000002-2222-4222-8222-222222222222";
    const phoneC = "c7000003-3333-4333-8333-333333333333";
    const phoneD = "c7000004-4444-4444-8444-444444444444";

    await seedStore.apply(
      {
        customerId: "apple:9700101",
        eventAt: new Date(startMs).toISOString(),
        id: subId,
        paidThrough: startMs + 30 * DAY_MS,
        plan: "professional",
        priceId: "com.teyrin.sub.plus.monthly",
        seats: 1,
        status: "active",
      },
      { now: startMs },
    );
    const hash0 = createHash("sha256")
      .update("w7-phone0-secret-0123456789", "utf8")
      .digest("hex");
    await seedStore.upsertStoreSubscription({
      accountSecretHash: hash0,
      environment: "production",
      externalId: "9700101",
      latestTransactionId: "9700101",
      now: startMs,
      productId: "com.teyrin.sub.plus.monthly",
      store: "apple",
      subscriptionId: subId,
    });
    await seedStore.addDevice({
      deviceId: phone0,
      deviceKind: "mobile",
      limit: 2,
      now: startMs,
      subscriptionId: subId,
    });

    const countMoves = () =>
      (
        db
          .prepare(
            "SELECT COUNT(*) AS count FROM store_device_reclaims WHERE subscription_id = ?",
          )
          .get(subId) as { count: number }
      ).count;

    // 1. 3 simultaneous reclaims for phoneA across 3 independent BillingStore handles -> all 3 "ok", strictly 1 move!
    const hashA = createHash("sha256")
      .update("w7-phoneA-secret-0123456789", "utf8")
      .digest("hex");
    const outcomesA = await Promise.all([
      store1.reclaimMobileDevice({
        accountSecretHash: hashA,
        maxReclaims: 3,
        newDeviceId: phoneA,
        now: startMs + 1_000,
        subscriptionId: subId,
        windowMs: 30 * DAY_MS,
      }),
      store2.reclaimMobileDevice({
        accountSecretHash: hashA,
        maxReclaims: 3,
        newDeviceId: phoneA,
        now: startMs + 1_001,
        subscriptionId: subId,
        windowMs: 30 * DAY_MS,
      }),
      store3.reclaimMobileDevice({
        // Omit secret on one concurrent retry to verify it never wipes hashA!
        maxReclaims: 3,
        newDeviceId: phoneA,
        now: startMs + 1_002,
        subscriptionId: subId,
        windowMs: 30 * DAY_MS,
      }),
    ]);
    assert.deepEqual(outcomesA, ["ok", "ok", "ok"], `mode=${mode.label}`);
    assert.equal(countMoves(), 1, `Expected 1 move in mode=${mode.label}`);
    assert.equal(
      (
        db
          .prepare(
            "SELECT account_secret_hash FROM store_subscriptions WHERE subscription_id = ?",
          )
          .get(subId) as { account_secret_hash: string }
      ).account_secret_hash,
      hashA,
    );

    // Next distinct phone move (phoneB) succeeds -> move #2 of 3!
    const hashB = createHash("sha256")
      .update("w7-phoneB-secret-0123456789", "utf8")
      .digest("hex");
    assert.equal(
      await store1.reclaimMobileDevice({
        accountSecretHash: hashB,
        maxReclaims: 3,
        newDeviceId: phoneB,
        now: startMs + 2_000,
        subscriptionId: subId,
        windowMs: 30 * DAY_MS,
      }),
      "ok",
    );
    assert.equal(countMoves(), 2);

    // 2. Now 2 of 3 moves are used (ONLY 1 move remains!).
    //    Fire 3 simultaneous reclaims for phoneC across 3 independent BillingStore handles:
    //    ALL 3 must return "ok", total moves = 3, and subsequent move to phoneD returns "limit_reached"!
    const hashC = createHash("sha256")
      .update("w7-phoneC-secret-0123456789", "utf8")
      .digest("hex");
    const outcomesC = await Promise.all([
      store1.reclaimMobileDevice({
        accountSecretHash: hashC,
        maxReclaims: 3,
        newDeviceId: phoneC,
        now: startMs + 3_000,
        subscriptionId: subId,
        windowMs: 30 * DAY_MS,
      }),
      store2.reclaimMobileDevice({
        accountSecretHash: hashC,
        maxReclaims: 3,
        newDeviceId: phoneC,
        now: startMs + 3_001,
        subscriptionId: subId,
        windowMs: 30 * DAY_MS,
      }),
      store3.reclaimMobileDevice({
        maxReclaims: 3,
        newDeviceId: phoneC,
        now: startMs + 3_002,
        subscriptionId: subId,
        windowMs: 30 * DAY_MS,
      }),
    ]);
    assert.deepEqual(
      outcomesC,
      ["ok", "ok", "ok"],
      `Last-move retry failed in mode=${mode.label}`,
    );
    assert.equal(countMoves(), 3);
    assert.equal(
      (
        db
          .prepare(
            "SELECT account_secret_hash FROM store_subscriptions WHERE subscription_id = ?",
          )
          .get(subId) as { account_secret_hash: string }
      ).account_secret_hash,
      hashC,
    );

    // Subsequent distinct move to phoneD returns "limit_reached" and leaves phoneC intact!
    assert.equal(
      await store2.reclaimMobileDevice({
        accountSecretHash: createHash("sha256")
          .update("w7-phoneD-blocked-01234567", "utf8")
          .digest("hex"),
        maxReclaims: 3,
        newDeviceId: phoneD,
        now: startMs + 4_000,
        subscriptionId: subId,
        windowMs: 30 * DAY_MS,
      }),
      "limit_reached",
    );
    assert.equal(countMoves(), 3);
    const remainingMobile = db
      .prepare(
        "SELECT device_id FROM devices WHERE subscription_id = ? AND device_kind = 'mobile'",
      )
      .all(subId) as { device_id: string }[];
    assert.deepEqual(
      remainingMobile.map((r) => r.device_id),
      [phoneC],
    );
    assert.equal(
      (
        db
          .prepare(
            "SELECT account_secret_hash FROM store_subscriptions WHERE subscription_id = ?",
          )
          .get(subId) as { account_secret_hash: string }
      ).account_secret_hash,
      hashC,
    );
  }

  // --- CASE 3: Real later move back to a previous device (phoneA -> phoneB, then phoneB -> phoneA)
  //             DOES record 2 moves properly and updates/preserves account_secret_hash ---
  {
    const { createHandle, db } = createSharedSqliteHarness();
    const storeA = new BillingStore(createHandle());
    const storeB = new BillingStore(createHandle());
    const subId = "apple_w7_ping_pong";
    const phoneA = "d7000001-1111-4111-8111-111111111111";
    const phoneB = "d7000002-2222-4222-8222-222222222222";

    const hashA1 = createHash("sha256")
      .update("phoneA-first-secret-01234567", "utf8")
      .digest("hex");
    const hashB1 = createHash("sha256")
      .update("phoneB-takeover-secret-01234", "utf8")
      .digest("hex");
    const hashA2 = createHash("sha256")
      .update("phoneA-return-secret-0123456", "utf8")
      .digest("hex");

    await storeA.apply(
      {
        customerId: "apple:9700202",
        eventAt: new Date(startMs).toISOString(),
        id: subId,
        paidThrough: startMs + 30 * DAY_MS,
        plan: "professional",
        priceId: "com.teyrin.sub.plus.monthly",
        seats: 1,
        status: "active",
      },
      { now: startMs },
    );
    await storeA.upsertStoreSubscription({
      accountSecretHash: hashA1,
      environment: "production",
      externalId: "9700202",
      latestTransactionId: "9700202",
      now: startMs,
      productId: "com.teyrin.sub.plus.monthly",
      store: "apple",
      subscriptionId: subId,
    });
    await storeA.addDevice({
      deviceId: phoneA,
      deviceKind: "mobile",
      limit: 2,
      now: startMs,
      subscriptionId: subId,
    });

    const getSecretHash = () =>
      (
        db
          .prepare(
            "SELECT account_secret_hash FROM store_subscriptions WHERE subscription_id = ?",
          )
          .get(subId) as { account_secret_hash: string | null }
      ).account_secret_hash;
    const countMoves = () =>
      (
        db
          .prepare(
            "SELECT COUNT(*) AS count FROM store_device_reclaims WHERE subscription_id = ?",
          )
          .get(subId) as { count: number }
      ).count;

    // Move 1: phoneA -> phoneB
    assert.equal(
      await storeB.reclaimMobileDevice({
        accountSecretHash: hashB1,
        maxReclaims: 3,
        newDeviceId: phoneB,
        now: startMs + 10_000,
        subscriptionId: subId,
        windowMs: 30 * DAY_MS,
      }),
      "ok",
    );
    assert.equal(countMoves(), 1);
    assert.equal(getSecretHash(), hashB1);

    // Move 2: phoneB -> phoneA (returning to previous device MUST count as Move #2 and update secret!)
    assert.equal(
      await storeA.reclaimMobileDevice({
        accountSecretHash: hashA2,
        maxReclaims: 3,
        newDeviceId: phoneA,
        now: startMs + 20_000,
        subscriptionId: subId,
        windowMs: 30 * DAY_MS,
      }),
      "ok",
    );
    assert.equal(countMoves(), 2);
    assert.equal(getSecretHash(), hashA2);

    // Same-owner retry on phoneA omitting accountSecretHash preserves hashA2 (0 extra moves)
    assert.equal(
      await storeB.reclaimMobileDevice({
        maxReclaims: 3,
        newDeviceId: phoneA,
        now: startMs + 21_000,
        subscriptionId: subId,
        windowMs: 30 * DAY_MS,
      }),
      "ok",
    );
    assert.equal(countMoves(), 2);
    assert.equal(getSecretHash(), hashA2);

    // Real Move 3: phoneA -> phoneB WITHOUT supplying accountSecretHash wipes phoneA's old hashA2 to null!
    assert.equal(
      await storeB.reclaimMobileDevice({
        maxReclaims: 3,
        newDeviceId: phoneB,
        now: startMs + 30_000,
        subscriptionId: subId,
        windowMs: 30 * DAY_MS,
      }),
      "ok",
    );
    assert.equal(countMoves(), 3);
    assert.equal(getSecretHash(), null);
  }

  // --- CASE 4: 5 independent BillingStore instances AND 5 independent HTTP Worker handlers
  //             racing 5 DIFFERENT phones -> strictly 1 wins ("ok" / 200, 1 move) and 4 return
  //             "in_progress" (409 reclaim_in_progress, 0 extra moves)! ---
  {
    const { createHandle, db } = createSharedSqliteHarness();
    const seedStore = new BillingStore(createHandle());
    const subId = "apple_w7_five_handles";
    const phone0 = "e7000000-0000-4000-8000-000000000000";
    const racingPhones = [
      "e7000001-1111-4111-8111-111111111111",
      "e7000002-2222-4222-8222-222222222222",
      "e7000003-3333-4333-8333-333333333333",
      "e7000004-4444-4444-8444-444444444444",
      "e7000005-5555-4555-8555-555555555555",
    ] as const;

    await seedStore.apply(
      {
        customerId: "apple:9700303",
        eventAt: new Date(startMs).toISOString(),
        id: subId,
        paidThrough: startMs + 30 * DAY_MS,
        plan: "professional",
        priceId: "com.teyrin.sub.plus.monthly",
        seats: 1,
        status: "active",
      },
      { now: startMs },
    );
    await seedStore.upsertStoreSubscription({
      accountSecretHash: createHash("sha256")
        .update("w7-five-init-secret-012345", "utf8")
        .digest("hex"),
      environment: "production",
      externalId: "9700303",
      latestTransactionId: "9700303",
      now: startMs,
      productId: "com.teyrin.sub.plus.monthly",
      store: "apple",
      subscriptionId: subId,
    });
    await seedStore.addDevice({
      deviceId: phone0,
      deviceKind: "mobile",
      limit: 2,
      now: startMs,
      subscriptionId: subId,
    });

    const fiveStores = racingPhones.map(() => new BillingStore(createHandle()));
    const storeOutcomes = await Promise.all(
      racingPhones.map((deviceId, idx) =>
        fiveStores[idx]!.reclaimMobileDevice({
          accountSecretHash: createHash("sha256")
            .update(`w7-five-race-${idx}-0123456789`, "utf8")
            .digest("hex"),
          maxReclaims: 3,
          newDeviceId: deviceId,
          now: startMs + 1_000,
          subscriptionId: subId,
          windowMs: 30 * DAY_MS,
        }),
      ),
    );
    assert.equal(storeOutcomes.filter((r) => r === "ok").length, 1);
    assert.equal(storeOutcomes.filter((r) => r === "in_progress").length, 4);
    assert.equal(
      (
        db
          .prepare(
            "SELECT COUNT(*) AS count FROM store_device_reclaims WHERE subscription_id = ?",
          )
          .get(subId) as { count: number }
      ).count,
      1,
    );
    // Lease row is cleaned up at rest after winner finishes.
    assert.equal(
      (
        db
          .prepare(
            "SELECT COUNT(*) AS count FROM store_reclaim_leases WHERE subscription_id = ?",
          )
          .get(subId) as { count: number }
      ).count,
      0,
    );

    // Regression: if a same-device lease row outlives the poll budget (e.g. slow/degraded D1),
    // reclaimMobileDevice MUST fail closed with "in_progress" and NEVER execute the batch unleased!
    const currentWinner = (
      db
        .prepare(
          "SELECT device_id FROM devices WHERE subscription_id = ? AND device_kind = 'mobile'",
        )
        .get(subId) as { device_id: string }
    ).device_id;
    const candidateSamePhone =
      racingPhones.find((id) => id !== currentWinner) ?? racingPhones[0]!;
    db.prepare(
      `INSERT INTO store_reclaim_leases
         (subscription_id, holder_device_id, lease_token, expires_at)
       VALUES (?, ?, 'held-beyond-poll-budget', ?)`,
    ).run(subId, candidateSamePhone, startMs + 60_000);

    let batchInvocationsWhileUnleased = 0;
    const rawHandle = createHandle();
    const guardedHandle: SqlDatabase = {
      batch: async (stmts) => {
        batchInvocationsWhileUnleased += 1;
        return rawHandle.batch(stmts);
      },
      prepare: (sql) => rawHandle.prepare(sql),
    };
    const unleasedStore = new BillingStore(guardedHandle);
    assert.equal(
      await unleasedStore.reclaimMobileDevice({
        maxReclaims: 3,
        newDeviceId: candidateSamePhone,
        now: startMs + 2_000,
        subscriptionId: subId,
        windowMs: 30 * DAY_MS,
      }),
      "in_progress",
    );
    assert.equal(batchInvocationsWhileUnleased, 0);
    assert.equal(
      (
        db
          .prepare(
            "SELECT COUNT(*) AS count FROM store_device_reclaims WHERE subscription_id = ?",
          )
          .get(subId) as { count: number }
      ).count,
      1,
    );
    db.prepare(
      "DELETE FROM store_reclaim_leases WHERE subscription_id = ?",
    ).run(subId);

    // Full HTTP check across 5 independent `createBillingHandler` servers (simulating 5 Cloudflare Worker isolates)!
    const makeWorkerHandler = () =>
      createBillingHandler({
        database: createHandle(),
        fetcher: async (input) => {
          const url = String(input);
          if (url === "https://oauth2.googleapis.com/token") {
            return Response.json({
              access_token: ["oauth", "tok", "w7", "multi"].join("-"),
            });
          }
          if (url.includes("/tokens/tok_w7_multi")) {
            return Response.json({
              acknowledgementState: "ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED",
              latestOrderId: "GPA.9700-1111-2222-33333",
              lineItems: [
                {
                  expiryTime: new Date(startMs + 30 * DAY_MS).toISOString(),
                  productId: "com.teyrin.sub.plus.monthly",
                },
              ],
              subscriptionState: "SUBSCRIPTION_STATE_ACTIVE",
            });
          }
          return new Response("not found", { status: 404 });
        },
        licencePrivateKey: privateKey,
        mobileStores: {
          apple: {
            bundleId: "com.teyrin.companion",
            trustedRootFingerprints: [chain.rootFingerprint],
          },
          google: {
            packageName: "com.teyrin.companion",
            serviceAccountEmail: "billing@teyrin.iam.gserviceaccount.com",
            serviceAccountPrivateKeyPem: googleRsa.privateKey.export({
              format: "pem",
              type: "pkcs8",
            }) as string,
          },
        },
        now: () => startMs,
        pricePlans: {},
        stripeSecretKey: ["sk", "live", "w7multi"].join("_"),
        stripeWebhookSecret: ["whsec", "live", "w7multi"].join("_"),
        testMode: false,
      });

    const appleJws = signAppleTestJws({
      leafPrivateKey: chain.leaf.privateKey,
      payload: {
        bundleId: "com.teyrin.companion",
        environment: "Production",
        expiresDate: startMs + 30 * DAY_MS,
        originalTransactionId: "9700404",
        productId: "com.teyrin.sub.plus.monthly",
        purchaseDate: startMs - 5_000,
        signedDate: startMs - 5_000,
        transactionId: "9700404",
      },
      x5cDers: chain.x5cDers,
    });

    const initWorker = makeWorkerHandler();
    const initAppleRes = await initWorker(
      new Request("https://billing.teyrin.app/v1/store/apple/verify", {
        body: JSON.stringify({
          accountSecret: ["w7", "http", "phone0", "0123456789"].join("-"),
          deviceId: phone0,
          signedTransactionInfo: appleJws,
        }),
        headers: { "Content-Type": "application/json" },
        method: "POST",
      }),
    );
    assert.equal(initAppleRes.status, 200);
    const { subscription: httpAppleSub } = (await initAppleRes.json()) as {
      subscription: { id: string };
    };

    // 3 simultaneous same-phone HTTP reclaims across 3 separate Worker handlers -> 3 x 200, 1 move!
    const samePhoneHttp = await Promise.all(
      [0, 1, 2].map(() =>
        makeWorkerHandler()(
          new Request("https://billing.teyrin.app/v1/store/apple/reclaim", {
            body: JSON.stringify({
              accountSecret: ["w7", "http", "sameA", "0123456789"].join("-"),
              deviceId: racingPhones[0],
              signedTransactionInfo: appleJws,
            }),
            headers: { "Content-Type": "application/json" },
            method: "POST",
          }),
        ),
      ),
    );
    assert.deepEqual(
      samePhoneHttp.map((r) => r.status),
      [200, 200, 200],
    );
    assert.equal(
      (
        db
          .prepare(
            "SELECT COUNT(*) AS count FROM store_device_reclaims WHERE subscription_id = ?",
          )
          .get(httpAppleSub.id) as { count: number }
      ).count,
      1,
    );

    // 5 simultaneous DIFFERENT-phone HTTP Google reclaims across 5 separate Worker handlers -> 1 x 200, 4 x 409, 1 move!
    const initGoogleRes = await initWorker(
      new Request("https://billing.teyrin.app/v1/store/google/verify", {
        body: JSON.stringify({
          accountSecret: ["w7", "http", "gphone0", "0123456789"].join("-"),
          deviceId: phone0,
          purchaseToken: "tok_w7_multi",
        }),
        headers: { "Content-Type": "application/json" },
        method: "POST",
      }),
    );
    assert.equal(initGoogleRes.status, 200);
    const { subscription: httpGoogleSub } = (await initGoogleRes.json()) as {
      subscription: { id: string };
    };

    const diffPhonesHttp = await Promise.all(
      racingPhones.map((deviceId, idx) =>
        makeWorkerHandler()(
          new Request("https://billing.teyrin.app/v1/store/google/reclaim", {
            body: JSON.stringify({
              accountSecret: [
                "w7",
                "http",
                "grace",
                String(idx),
                "0123456789",
              ].join("-"),
              deviceId,
              purchaseToken: "tok_w7_multi",
            }),
            headers: { "Content-Type": "application/json" },
            method: "POST",
          }),
        ),
      ),
    );
    assert.equal(diffPhonesHttp.filter((r) => r.status === 200).length, 1);
    assert.equal(diffPhonesHttp.filter((r) => r.status === 409).length, 4);
    assert.equal(
      (
        db
          .prepare(
            "SELECT COUNT(*) AS count FROM store_device_reclaims WHERE subscription_id = ?",
          )
          .get(httpGoogleSub.id) as { count: number }
      ).count,
      1,
    );
  }
});
