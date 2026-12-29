import assert from "node:assert/strict";
import {
  createHash,
  createHmac,
  createSign,
  generateKeyPairSync,
  randomUUID,
  X509Certificate,
  type KeyObject,
} from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { FREE_PLAN_MODELS } from "@teyrin/licensing";

import { billingOptionsFrom, createBillingHandler } from "./index.js";
import {
  APPLE_INTERMEDIATE_EXTENSION_OID,
  APPLE_LEAF_EXTENSION_OID,
} from "./mobile-stores.js";
import {
  DEFAULT_OWNER_ALERT_FROM,
  RESEND_EMAILS_URL,
  buildOwnerAlertEmailPayload,
  buildOwnerAlertWebhookPayload,
  isOwnerAlertConfigured,
  sanitizeOwnerAlert,
  sendOwnerSubscriptionAlert,
  type OwnerSubscriptionAlertV1,
} from "./owner-alerts.js";
import {
  BillingStore,
  type InternalBillingStatsV1,
  type SqlDatabase,
  type SqlStatement,
} from "./store.js";

const DAY_MS = 24 * 60 * 60_000;
const START = Date.UTC(2026, 11, 29, 15, 0, 0);

function sqliteDb(): {
  readonly db: DatabaseSync;
  readonly sqlDb: SqlDatabase;
} {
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
    run: async () => ({
      meta: { changes: Number(db.prepare(sql).run(...values).changes) },
    }),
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

// Minimal DER ASN.1 helpers to mint self-contained Apple StoreKit 2 test x5c chains.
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
function derInt(val: number): Buffer {
  let buf = Buffer.from(
    val.toString(16).length % 2 === 1
      ? `0${val.toString(16)}`
      : val.toString(16),
    "hex",
  );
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
  return derSeq([
    derOidFromString(oid),
    ...(critical ? [derTag(0x01, Buffer.from([0xff]))] : []),
    derTag(0x04, value),
  ]);
}
function derCnName(cn: string): Buffer {
  return derSeq([
    derSet([
      derSeq([
        derOid([0x55, 0x04, 0x03]),
        derTag(0x0c, Buffer.from(cn, "utf8")),
      ]),
    ]),
  ]);
}
function derUtcTime(date: Date): Buffer {
  const pad = (n: number) => String(n).padStart(2, "0");
  return derTag(
    0x17,
    Buffer.from(
      `${pad(date.getUTCFullYear() % 100)}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}Z`,
      "ascii",
    ),
  );
}
function mintTestX509Der(input: {
  readonly extensions: readonly Buffer[];
  readonly issuerCn: string;
  readonly issuerKey: KeyObject;
  readonly notAfter: Date;
  readonly notBefore: Date;
  readonly serial: number;
  readonly subjectCn: string;
  readonly subjectPublicKey: KeyObject;
}): Buffer {
  const sigAlg = derSeq([
    derOid([0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03, 0x02]),
  ]);
  const tbs = derSeq([
    derTag(0xa0, derInt(2)),
    derInt(input.serial),
    sigAlg,
    derCnName(input.issuerCn),
    derSeq([derUtcTime(input.notBefore), derUtcTime(input.notAfter)]),
    derCnName(input.subjectCn),
    input.subjectPublicKey.export({ format: "der", type: "spki" }) as Buffer,
    ...(input.extensions.length > 0
      ? [derTag(0xa3, derSeq(input.extensions))]
      : []),
  ]);
  const signer = createSign("SHA256");
  signer.update(tbs);
  return derSeq([tbs, sigAlg, derBitString(signer.sign(input.issuerKey))]);
}
function base64Url(input: Buffer | string): string {
  return (typeof input === "string" ? Buffer.from(input, "utf8") : input)
    .toString("base64")
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/u, "");
}
function buildAppleChain(nowMs: number) {
  const root = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const inter = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const leaf = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const notBefore = new Date(nowMs - DAY_MS);
  const notAfter = new Date(nowMs + 365 * DAY_MS);
  const caExt = derExtension(
    "2.5.29.19",
    derSeq([derTag(0x01, Buffer.from([0xff]))]),
    true,
  );
  const rootDer = mintTestX509Der({
    extensions: [caExt],
    issuerCn: "Test Apple Root CA - G3",
    issuerKey: root.privateKey,
    notAfter,
    notBefore,
    serial: 1,
    subjectCn: "Test Apple Root CA - G3",
    subjectPublicKey: root.publicKey,
  });
  const interDer = mintTestX509Der({
    extensions: [
      caExt,
      derExtension(
        APPLE_INTERMEDIATE_EXTENSION_OID,
        Buffer.from([0x05, 0x00]),
        false,
      ),
    ],
    issuerCn: "Test Apple Root CA - G3",
    issuerKey: root.privateKey,
    notAfter,
    notBefore,
    serial: 2,
    subjectCn: "Test Apple Intermediate",
    subjectPublicKey: inter.publicKey,
  });
  const leafDer = mintTestX509Der({
    extensions: [
      derExtension(APPLE_LEAF_EXTENSION_OID, Buffer.from([0x05, 0x00]), false),
    ],
    issuerCn: "Test Apple Intermediate",
    issuerKey: inter.privateKey,
    notAfter,
    notBefore,
    serial: 3,
    subjectCn: "Test StoreKit Leaf",
    subjectPublicKey: leaf.publicKey,
  });
  const rootFingerprint = new X509Certificate(rootDer).fingerprint256
    .replaceAll(":", "")
    .toLowerCase();
  return {
    leaf,
    rootFingerprint,
    x5cDers: [leafDer, interDer, rootDer] as const,
  };
}
function signAppleJws(
  leafPrivateKey: KeyObject,
  x5cDers: readonly Buffer[],
  payload: Record<string, unknown>,
): string {
  const header = base64Url(
    JSON.stringify({
      alg: "ES256",
      x5c: x5cDers.map((d) => d.toString("base64")),
    }),
  );
  const signingInput = `${header}.${base64Url(JSON.stringify(payload))}`;
  const signer = createSign("SHA256");
  signer.update(signingInput, "ascii");
  const sig = signer.sign({
    dsaEncoding: "ieee-p1363",
    key: leafPrivateKey,
  });
  return `${signingInput}.${base64Url(sig)}`;
}
function makeGooglePubSub(
  messageId: string,
  payload: Record<string, unknown>,
): Record<string, unknown> {
  return {
    message: {
      data: Buffer.from(JSON.stringify(payload), "utf8").toString("base64"),
      messageId,
    },
  };
}

test("owner-alerts: unconfigured no-op, sandbox filtering, webhook & Resend formatting, redirect manual, and strict zero-PII stripping", async () => {
  const sampleAlert: OwnerSubscriptionAlertV1 = {
    environment: "production",
    event: "plan_changed",
    plan: "pro",
    previousPlan: "professional",
    seats: 1,
    store: "apple",
    timestamp: new Date(START).toISOString(),
  };

  // Unconfigured or unsafe URLs silently no-op.
  assert.equal(isOwnerAlertConfigured(undefined), false);
  assert.equal(isOwnerAlertConfigured({}), false);
  assert.equal(
    isOwnerAlertConfigured({ webhookUrl: "http://insecure.example/hook" }),
    false,
  );
  assert.equal(
    isOwnerAlertConfigured({
      webhookUrl: "https://user:pass@hooks.example/hook",
    }),
    false,
  );
  assert.equal(isOwnerAlertConfigured({ email: "owner@example.com" }), false);
  assert.equal(
    isOwnerAlertConfigured({
      resendApiKey: ["resend", "key", "only"].join("_"),
    }),
    false,
  );

  let called = 0;
  const countingFetch: typeof fetch = async () => {
    called += 1;
    return new Response("ok", { status: 200 });
  };
  await sendOwnerSubscriptionAlert(sampleAlert, undefined, countingFetch);
  await sendOwnerSubscriptionAlert(sampleAlert, {}, countingFetch);
  await sendOwnerSubscriptionAlert(
    { ...sampleAlert, environment: "sandbox" },
    { webhookUrl: "https://hooks.example/alert" },
    countingFetch,
  );
  assert.equal(called, 0);

  // Strict PII stripping: smuggled fields are removed before serialization.
  const smuggledSecret = ["smuggled", "token", "value"].join("_");
  const smuggledJws = ["jws", "header", "payload", "sig"].join(".");
  const tainted = {
    ...sampleAlert,
    customerEmail: "alice@example.com",
    customerId: "cus_test_123",
    customerName: "Alice Example",
    privateNote: smuggledSecret,
    purchaseToken: ["tok", "google", "999"].join("_"),
    signedTransactionInfo: smuggledJws,
    subscriptionId: "sub_test_456",
  } as OwnerSubscriptionAlertV1;
  const clean = sanitizeOwnerAlert(tainted);
  assert.deepEqual(Object.keys(clean).sort(), [
    "environment",
    "event",
    "plan",
    "previousPlan",
    "seats",
    "store",
    "timestamp",
  ]);
  const webhookJson = JSON.stringify(buildOwnerAlertWebhookPayload(tainted));
  const emailJson = JSON.stringify(
    buildOwnerAlertEmailPayload(tainted, { email: "owner@example.com" }),
  );
  for (const forbidden of [
    "alice@example.com",
    "Alice Example",
    "cus_test_123",
    "sub_test_456",
    ["tok", "google", "999"].join("_"),
    smuggledJws,
    smuggledSecret,
  ]) {
    assert.equal(webhookJson.includes(forbidden), false);
    assert.equal(emailJson.includes(forbidden), false);
  }

  // Dual delivery (Webhook + Resend) with redirect: "manual" and timeout AbortSignal.
  const requests: Array<{
    readonly body: Record<string, unknown>;
    readonly headers: Headers;
    readonly redirect: RequestRedirect | undefined;
    readonly signalPresent: boolean;
    readonly url: string;
  }> = [];
  const fakeResendKey = ["resend", "api", "test", "key12345"].join("_");
  await sendOwnerSubscriptionAlert(
    { ...sampleAlert, environment: "sandbox" },
    {
      email: "owner@example.com, cofounder@example.com",
      includeSandbox: true,
      resendApiKey: fakeResendKey,
      webhookUrl: "https://hooks.slack.example/services/T00/B00/XXX",
    },
    async (input, init) => {
      requests.push({
        body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
        headers: new Headers(init?.headers),
        redirect: init?.redirect,
        signalPresent: init?.signal !== undefined,
        url: String(input),
      });
      return new Response(JSON.stringify({ id: "ok" }), { status: 200 });
    },
  );
  assert.equal(requests.length, 2);
  const hookReq = requests.find((r) => r.url.includes("hooks.slack.example"))!;
  const resendReq = requests.find((r) => r.url === RESEND_EMAILS_URL)!;
  assert.equal(hookReq.redirect, "manual");
  assert.equal(hookReq.signalPresent, true);
  assert.equal(hookReq.body["event"], "plan_changed");
  assert.equal(hookReq.body["store"], "apple");
  assert.equal(hookReq.body["plan"], "pro");
  assert.equal(hookReq.body["previousPlan"], "professional");
  assert.equal(hookReq.body["seats"], 1);
  assert.equal(hookReq.body["environment"], "sandbox");
  assert.match(String(hookReq.body["text"]), /Plus -> Pro/u);
  assert.equal(hookReq.body["content"], hookReq.body["text"]);

  assert.equal(resendReq.redirect, "manual");
  assert.equal(resendReq.signalPresent, true);
  assert.equal(
    resendReq.headers.get("Authorization"),
    `Bearer ${fakeResendKey}`,
  );
  assert.equal(resendReq.body["from"], DEFAULT_OWNER_ALERT_FROM);
  assert.deepEqual(resendReq.body["to"], [
    "owner@example.com",
    "cofounder@example.com",
  ]);
  assert.match(String(resendReq.body["subject"]), /Plan changed/u);

  // Best-effort resilience: webhook throwing/302 never blocks Resend or rejects caller.
  let resendDelivered = false;
  await sendOwnerSubscriptionAlert(
    sampleAlert,
    {
      email: "owner@example.com",
      fromEmail: "billing-alerts@teyrin.app",
      resendApiKey: fakeResendKey,
      webhookUrl: "https://failing.webhook.example/hook",
    },
    async (input, init) => {
      const url = String(input);
      if (url.includes("failing.webhook.example")) {
        throw new Error("simulated network timeout");
      }
      const parsed = JSON.parse(String(init?.body ?? "{}")) as { from: string };
      assert.equal(parsed.from, "billing-alerts@teyrin.app");
      resendDelivered = true;
      return new Response("{}", { status: 200 });
    },
  );
  assert.equal(resendDelivered, true);
});

test("billingOptionsFrom parses OWNER_ALERT_* and ADMIN_STATS_SECRET environment bindings", () => {
  const { privateKey } = generateKeyPairSync("ed25519");
  const { sqlDb } = sqliteDb();
  const parsed = billingOptionsFrom({
    ADMIN_STATS_SECRET: ["admin", "stats", "secret", "01"].join("_"),
    DB: sqlDb,
    DEEPINFRA_API_KEY: ["deepinfra", "key", "test"].join("_"),
    LICENCE_PRIVATE_KEY: privateKey.export({
      format: "pem",
      type: "pkcs8",
    }) as string,
    MODEL_REQUESTS: { limit: async () => ({ success: true }) },
    MODEL_SUPPLIERS: "deepinfra",
    OWNER_ALERT_EMAIL: "owner@teyrin.app",
    OWNER_ALERT_FROM: "noreply@teyrin.app",
    OWNER_ALERT_INCLUDE_SANDBOX: "true",
    OWNER_ALERT_WEBHOOK_URL: "https://ntfy.example/teyrin-alerts",
    RESEND_API_KEY: ["resend", "key", "test", "99"].join("_"),
    STRIPE_PRICE_PLANS: JSON.stringify({ price_plus: "professional" }),
    STRIPE_SECRET_KEY: ["sk", "live", "envtest"].join("_"),
    STRIPE_TEST_MODE: "false",
    STRIPE_WEBHOOK_SECRET: ["whsec", "live", "envtest"].join("_"),
    SYNC_BILLING_INTERNAL_SECRET: ["sync", "internal", "secret", "01"].join(
      "_",
    ),
  });
  assert.equal(
    parsed.adminStatsSecret,
    ["admin", "stats", "secret", "01"].join("_"),
  );
  assert.equal(parsed.ownerAlerts?.email, "owner@teyrin.app");
  assert.equal(parsed.ownerAlerts?.fromEmail, "noreply@teyrin.app");
  assert.equal(parsed.ownerAlerts?.includeSandbox, true);
  assert.equal(
    parsed.ownerAlerts?.webhookUrl,
    "https://ntfy.example/teyrin-alerts",
  );
  assert.equal(
    parsed.ownerAlerts?.resendApiKey,
    ["resend", "key", "test", "99"].join("_"),
  );
});

test("Instant owner alerts fire across Stripe, Apple, and Google without duplicates or PII leaks, and never block webhooks", async () => {
  let clockMs = START;
  const { privateKey } = generateKeyPairSync("ed25519");
  const appleChain = buildAppleChain(START);
  const googleRsa = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const { sqlDb } = sqliteDb();

  const stripeSecret = ["sk", "live", "alertstest"].join("_");
  const stripeWhSecret = ["whsec", "live", "alertstest"].join("_");
  const googleWhSecret = ["gwh", "live", "alertstest"].join("_");
  const webhookUrl = "https://alerts.owner.example/hook";
  const resendKey = ["resend", "live", "alertstest"].join("_");

  const deliveredWebhookAlerts: Record<string, unknown>[] = [];
  const deliveredEmails: Record<string, unknown>[] = [];
  let failAlertDelivery = false;

  let googleTokenResponses: Record<
    string,
    {
      readonly expiryTimeMs: number;
      readonly linkedPurchaseToken?: string;
      readonly orderId: string;
      readonly productId: string;
      readonly state: string;
      readonly testPurchase?: Record<string, unknown>;
    }
  > = {
    tok_g_plus: {
      expiryTimeMs: START + 30 * DAY_MS,
      orderId: "GPA.7000-1111-2222-00001",
      productId: "com.teyrin.sub.plus.monthly",
      state: "SUBSCRIPTION_STATE_ACTIVE",
    },
    tok_g_pro: {
      expiryTimeMs: START + 30 * DAY_MS,
      linkedPurchaseToken: "tok_g_plus",
      orderId: "GPA.7000-1111-2222-00002",
      productId: "com.teyrin.sub.pro.monthly",
      state: "SUBSCRIPTION_STATE_ACTIVE",
    },
    tok_g_sandbox: {
      expiryTimeMs: START + 30 * DAY_MS,
      orderId: "GPA.7000-9999-9999-00001",
      productId: "com.teyrin.sub.plus.monthly",
      state: "SUBSCRIPTION_STATE_ACTIVE",
      testPurchase: {},
    },
  };

  const handler = createBillingHandler({
    database: sqlDb,
    fetcher: async (input, init) => {
      const url = String(input);
      if (url === webhookUrl) {
        if (failAlertDelivery) {
          return new Response("upstream down", { status: 500 });
        }
        deliveredWebhookAlerts.push(
          JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
        );
        return new Response("ok", { status: 200 });
      }
      if (url === RESEND_EMAILS_URL) {
        if (failAlertDelivery) {
          throw new Error("resend unreachable");
        }
        deliveredEmails.push(
          JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
        );
        return new Response(JSON.stringify({ id: "email_1" }), { status: 200 });
      }
      if (url.startsWith("https://api.stripe.com/v1/subscriptions/")) {
        return Response.json({ id: "sub_s1", status: "canceled" });
      }
      if (url === "https://oauth2.googleapis.com/token") {
        return Response.json({
          access_token: ["oauth", "tok", "alerts", "test"].join("-"),
        });
      }
      const tokenMatch = /\/tokens\/([^/:?]+)/u.exec(url);
      if (tokenMatch) {
        const spec = googleTokenResponses[tokenMatch[1]!];
        if (spec) {
          return Response.json({
            acknowledgementState: "ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED",
            latestOrderId: spec.orderId,
            lineItems: [
              {
                expiryTime: new Date(spec.expiryTimeMs).toISOString(),
                productId: spec.productId,
              },
            ],
            ...(spec.linkedPurchaseToken
              ? { linkedPurchaseToken: spec.linkedPurchaseToken }
              : {}),
            subscriptionState: spec.state,
            ...(spec.testPurchase ? { testPurchase: spec.testPurchase } : {}),
          });
        }
      }
      return new Response("not found", { status: 404 });
    },
    licencePrivateKey: privateKey,
    mobileStores: {
      apple: {
        allowSandbox: true,
        bundleId: "com.teyrin.companion",
        trustedRootFingerprints: [appleChain.rootFingerprint],
      },
      google: {
        allowSandbox: true,
        packageName: "com.teyrin.companion",
        serviceAccountEmail: "billing@teyrin.iam.gserviceaccount.com",
        serviceAccountPrivateKeyPem: googleRsa.privateKey.export({
          format: "pem",
          type: "pkcs8",
        }) as string,
        webhookSecret: googleWhSecret,
      },
    },
    now: () => clockMs,
    ownerAlerts: {
      email: "owner@teyrin.app",
      resendApiKey: resendKey,
      webhookUrl,
    },
    pricePlans: {
      price_business: "business",
      price_plus: "professional",
      price_pro: "pro",
    },
    stripeSecretKey: stripeSecret,
    stripeWebhookSecret: stripeWhSecret,
    testMode: false,
  });

  const call = async (request: Request) => {
    const pending: Promise<unknown>[] = [];
    const response = await handler(request, (work) => {
      pending.push(work);
    });
    await Promise.all(pending);
    return response;
  };

  const stripeWebhook = (body: unknown) => {
    const raw = JSON.stringify(body);
    const ts = Math.floor(clockMs / 1_000);
    const sig = createHmac("sha256", stripeWhSecret)
      .update(`${ts}.${raw}`)
      .digest("hex");
    return call(
      new Request("https://billing.teyrin.app/v1/webhooks/stripe", {
        body: raw,
        headers: {
          "Content-Type": "application/json",
          "Stripe-Signature": `t=${ts},v1=${sig}`,
        },
        method: "POST",
      }),
    );
  };

  // --- 1. STRIPE: subscribe -> duplicate/renewal (0) -> upgrade -> refund (no dup cancel) -> separate cancel ---
  const claim = "a".repeat(43);
  const claimHash = createHash("sha256").update(claim).digest("hex");
  const stripeSubEvent = (
    subId: string,
    overrides: Record<string, unknown> = {},
  ) => ({
    created: Math.floor(clockMs / 1_000),
    data: {
      object: {
        canceled_at: null,
        customer: `cus_${subId}`,
        id: subId,
        items: {
          data: [
            {
              current_period_end: Math.floor((clockMs + 30 * DAY_MS) / 1_000),
              current_period_start: Math.floor(clockMs / 1_000),
              price: { id: "price_plus" },
              quantity: 1,
            },
          ],
        },
        metadata: { teyrin_app: "teyrin", teyrin_claim: claimHash },
        status: "active",
        ...overrides,
      },
    },
    id: `evt_${subId}_${clockMs}`,
    type: "customer.subscription.updated",
  });

  assert.equal((await stripeWebhook(stripeSubEvent("sub_s1"))).status, 200);
  assert.equal(deliveredWebhookAlerts.length, 1);
  assert.equal(deliveredEmails.length, 1);
  assert.equal(deliveredWebhookAlerts[0]!["event"], "subscribed");
  assert.equal(deliveredWebhookAlerts[0]!["store"], "stripe");
  assert.equal(deliveredWebhookAlerts[0]!["plan"], "professional");
  assert.equal(deliveredWebhookAlerts[0]!["seats"], 1);
  assert.equal(deliveredWebhookAlerts[0]!["environment"], "production");

  // Duplicate webhook + activation + monthly renewal -> ZERO new alerts!
  assert.equal((await stripeWebhook(stripeSubEvent("sub_s1"))).status, 200);
  assert.equal(
    (
      await call(
        new Request("https://billing.teyrin.app/v1/activate", {
          body: JSON.stringify({ claim, deviceId: randomUUID() }),
          headers: { "Content-Type": "application/json" },
          method: "POST",
        }),
      )
    ).status,
    200,
  );
  clockMs += 30 * DAY_MS;
  assert.equal((await stripeWebhook(stripeSubEvent("sub_s1"))).status, 200);
  assert.equal(deliveredWebhookAlerts.length, 1);

  // Upgrade Plus -> Pro on Stripe -> 1 plan_changed alert with previousPlan!
  clockMs += 1_000;
  assert.equal(
    (
      await stripeWebhook(
        stripeSubEvent("sub_s1", {
          items: {
            data: [
              {
                current_period_end: Math.floor((clockMs + 30 * DAY_MS) / 1_000),
                current_period_start: Math.floor(clockMs / 1_000),
                price: { id: "price_pro" },
                quantity: 1,
              },
            ],
          },
        }),
      )
    ).status,
    200,
  );
  assert.equal(deliveredWebhookAlerts.length, 2);
  assert.equal(deliveredWebhookAlerts[1]!["event"], "plan_changed");
  assert.equal(deliveredWebhookAlerts[1]!["previousPlan"], "professional");
  assert.equal(deliveredWebhookAlerts[1]!["plan"], "pro");

  // Link invoice charge then send full refund -> 1 refunded alert!
  assert.equal(
    (
      await stripeWebhook({
        created: Math.floor(clockMs / 1_000),
        data: {
          object: {
            charge: "ch_s1",
            customer: "cus_sub_s1",
            id: "in_s1",
            payment_intent: "pi_s1",
            period_end: Math.floor((clockMs + 30 * DAY_MS) / 1_000),
            subscription: "sub_s1",
          },
        },
        id: "evt_inv_s1",
        type: "invoice.paid",
      })
    ).status,
    200,
  );
  clockMs += 1_000;
  assert.equal(
    (
      await stripeWebhook({
        created: Math.floor(clockMs / 1_000),
        data: {
          object: {
            amount: 3000,
            amount_refunded: 3000,
            customer: "cus_sub_s1",
            id: "ch_s1",
            invoice: "in_s1",
            payment_intent: "pi_s1",
          },
        },
        id: "evt_ref_s1",
        type: "charge.refunded",
      })
    ).status,
    200,
  );
  assert.equal(deliveredWebhookAlerts.length, 3);
  assert.equal(deliveredWebhookAlerts[2]!["event"], "refunded");
  assert.equal(deliveredWebhookAlerts[2]!["store"], "stripe");
  assert.equal(deliveredWebhookAlerts[2]!["plan"], "pro");

  // Follow-up customer.subscription.deleted after refund MUST NOT emit a duplicate canceled alert!
  clockMs += 1_000;
  assert.equal(
    (
      await stripeWebhook(
        stripeSubEvent("sub_s1", {
          canceled_at: Math.floor(clockMs / 1_000),
          items: {
            data: [
              {
                current_period_end: Math.floor((clockMs + 30 * DAY_MS) / 1_000),
                price: { id: "price_pro" },
                quantity: 1,
              },
            ],
          },
          status: "canceled",
        }),
      )
    ).status,
    200,
  );
  assert.equal(deliveredWebhookAlerts.length, 3);

  // Separate Business subscription (5 seats) subscribe + cancel + non-blocking alert failure!
  clockMs += 1_000;
  assert.equal(
    (
      await stripeWebhook(
        stripeSubEvent("sub_s2", {
          items: {
            data: [
              {
                current_period_end: Math.floor((clockMs + 30 * DAY_MS) / 1_000),
                current_period_start: Math.floor(clockMs / 1_000),
                price: { id: "price_business" },
                quantity: 5,
              },
            ],
          },
        }),
      )
    ).status,
    200,
  );
  assert.equal(deliveredWebhookAlerts.length, 4);
  assert.equal(deliveredWebhookAlerts[3]!["event"], "subscribed");
  assert.equal(deliveredWebhookAlerts[3]!["plan"], "business");
  assert.equal(deliveredWebhookAlerts[3]!["seats"], 5);

  clockMs += 1_000;
  assert.equal(
    (
      await stripeWebhook(
        stripeSubEvent("sub_s2", {
          canceled_at: Math.floor(clockMs / 1_000),
          items: {
            data: [
              {
                current_period_end: Math.floor((clockMs + 30 * DAY_MS) / 1_000),
                price: { id: "price_business" },
                quantity: 5,
              },
            ],
          },
          status: "canceled",
        }),
      )
    ).status,
    200,
  );
  assert.equal(deliveredWebhookAlerts.length, 5);
  assert.equal(deliveredWebhookAlerts[4]!["event"], "canceled");
  assert.equal(deliveredWebhookAlerts[4]!["store"], "stripe");

  // Alert endpoint failing MUST NOT fail the Stripe webhook response (still 200)!
  failAlertDelivery = true;
  clockMs += 1_000;
  assert.equal(
    (await stripeWebhook(stripeSubEvent("sub_s3_fail_alert"))).status,
    200,
  );
  failAlertDelivery = false;

  // --- 2. APPLE: first verify -> webhook SUBSCRIBED/renew/restore (0) -> upgrade -> cancel -> refund; sandbox ignored ---
  const appleDevice1 = randomUUID();
  const appleSecret = ["apple", "alert", "secret", "0123456789"].join("-");
  const makeAppleTx = (overrides: Record<string, unknown> = {}) =>
    signAppleJws(appleChain.leaf.privateKey, appleChain.x5cDers, {
      bundleId: "com.teyrin.companion",
      environment: "Production",
      expiresDate: clockMs + 30 * DAY_MS,
      originalTransactionId: "9600101",
      productId: "com.teyrin.sub.plus.monthly",
      purchaseDate: clockMs - 5_000,
      signedDate: clockMs - 1_000,
      transactionId: "9600101",
      ...overrides,
    });
  const makeAppleNotif = (
    notificationUUID: string,
    notificationType: string,
    signedTransactionInfo: string,
    environment = "Production",
  ) =>
    signAppleJws(appleChain.leaf.privateKey, appleChain.x5cDers, {
      data: {
        bundleId: "com.teyrin.companion",
        environment,
        signedTransactionInfo,
      },
      notificationType,
      notificationUUID,
      signedDate: clockMs,
    });

  // Sandbox Apple verify -> ignored by default (0 alerts)!
  assert.equal(
    (
      await call(
        new Request("https://billing.teyrin.app/v1/store/apple/verify", {
          body: JSON.stringify({
            accountSecret: appleSecret,
            deviceId: randomUUID(),
            signedTransactionInfo: makeAppleTx({
              environment: "Sandbox",
              originalTransactionId: "9600999",
              transactionId: "9600999",
            }),
          }),
          headers: { "Content-Type": "application/json" },
          method: "POST",
        }),
      )
    ).status,
    200,
  );
  assert.equal(deliveredWebhookAlerts.length, 5);

  // Production Apple first verify -> 1 subscribed alert!
  const applePlusTx = makeAppleTx();
  assert.equal(
    (
      await call(
        new Request("https://billing.teyrin.app/v1/store/apple/verify", {
          body: JSON.stringify({
            accountSecret: appleSecret,
            deviceId: appleDevice1,
            signedTransactionInfo: applePlusTx,
          }),
          headers: { "Content-Type": "application/json" },
          method: "POST",
        }),
      )
    ).status,
    200,
  );
  assert.equal(deliveredWebhookAlerts.length, 6);
  assert.equal(deliveredWebhookAlerts[5]!["event"], "subscribed");
  assert.equal(deliveredWebhookAlerts[5]!["store"], "apple");
  assert.equal(deliveredWebhookAlerts[5]!["plan"], "professional");

  // Follow-up SUBSCRIBED webhook + repeat restore + DID_RENEW -> ZERO duplicate alerts!
  assert.equal(
    (
      await call(
        new Request("https://billing.teyrin.app/v1/webhooks/apple", {
          body: JSON.stringify({
            signedPayload: makeAppleNotif(
              "uuid-apple-sub-1",
              "SUBSCRIBED",
              applePlusTx,
            ),
          }),
          headers: { "Content-Type": "application/json" },
          method: "POST",
        }),
      )
    ).status,
    200,
  );
  assert.equal(
    (
      await call(
        new Request("https://billing.teyrin.app/v1/store/apple/restore", {
          body: JSON.stringify({
            accountSecret: appleSecret,
            deviceId: appleDevice1,
            signedTransactions: [applePlusTx],
          }),
          headers: { "Content-Type": "application/json" },
          method: "POST",
        }),
      )
    ).status,
    200,
  );
  clockMs += 30 * DAY_MS;
  assert.equal(
    (
      await call(
        new Request("https://billing.teyrin.app/v1/webhooks/apple", {
          body: JSON.stringify({
            signedPayload: makeAppleNotif(
              "uuid-apple-renew-1",
              "DID_RENEW",
              makeAppleTx({ transactionId: "9600102" }),
            ),
          }),
          headers: { "Content-Type": "application/json" },
          method: "POST",
        }),
      )
    ).status,
    200,
  );
  assert.equal(deliveredWebhookAlerts.length, 6);

  // Apple webhook upgrade Plus -> Pro -> 1 plan_changed alert!
  clockMs += 1_000;
  const appleProTx = makeAppleTx({
    productId: "com.teyrin.sub.pro.monthly",
    transactionId: "9600103",
  });
  assert.equal(
    (
      await call(
        new Request("https://billing.teyrin.app/v1/webhooks/apple", {
          body: JSON.stringify({
            signedPayload: makeAppleNotif(
              "uuid-apple-upg-1",
              "DID_CHANGE_RENEWAL_PREF",
              appleProTx,
            ),
          }),
          headers: { "Content-Type": "application/json" },
          method: "POST",
        }),
      )
    ).status,
    200,
  );
  assert.equal(deliveredWebhookAlerts.length, 7);
  assert.equal(deliveredWebhookAlerts[6]!["event"], "plan_changed");
  assert.equal(deliveredWebhookAlerts[6]!["store"], "apple");
  assert.equal(deliveredWebhookAlerts[6]!["previousPlan"], "professional");
  assert.equal(deliveredWebhookAlerts[6]!["plan"], "pro");

  // Apple EXPIRED webhook -> 1 canceled alert!
  clockMs += 31 * DAY_MS;
  assert.equal(
    (
      await call(
        new Request("https://billing.teyrin.app/v1/webhooks/apple", {
          body: JSON.stringify({
            signedPayload: makeAppleNotif(
              "uuid-apple-exp-1",
              "EXPIRED",
              makeAppleTx({
                expiresDate: clockMs - 1_000,
                productId: "com.teyrin.sub.pro.monthly",
                transactionId: "9600103",
              }),
            ),
          }),
          headers: { "Content-Type": "application/json" },
          method: "POST",
        }),
      )
    ).status,
    200,
  );
  assert.equal(deliveredWebhookAlerts.length, 8);
  assert.equal(deliveredWebhookAlerts[7]!["event"], "canceled");
  assert.equal(deliveredWebhookAlerts[7]!["store"], "apple");

  // Apple REFUND webhook -> 1 refunded alert (and duplicate UUID -> 0)!
  clockMs += 1_000;
  const refundPayload = makeAppleNotif(
    "uuid-apple-ref-1",
    "REFUND",
    makeAppleTx({
      expiresDate: clockMs + 10 * DAY_MS,
      originalTransactionId: "9600201",
      productId: "com.teyrin.sub.pro.monthly",
      transactionId: "9600201",
    }),
  );
  assert.equal(
    (
      await call(
        new Request("https://billing.teyrin.app/v1/webhooks/apple", {
          body: JSON.stringify({ signedPayload: refundPayload }),
          headers: { "Content-Type": "application/json" },
          method: "POST",
        }),
      )
    ).status,
    200,
  );
  assert.equal(
    (
      await call(
        new Request("https://billing.teyrin.app/v1/webhooks/apple", {
          body: JSON.stringify({ signedPayload: refundPayload }),
          headers: { "Content-Type": "application/json" },
          method: "POST",
        }),
      )
    ).status,
    200,
  );
  assert.equal(deliveredWebhookAlerts.length, 9);
  assert.equal(deliveredWebhookAlerts[8]!["event"], "refunded");
  assert.equal(deliveredWebhookAlerts[8]!["store"], "apple");

  // --- 3. GOOGLE: first verify -> RTDN renew/restore (0) -> linked upgrade -> cancel -> refund; sandbox ignored ---
  clockMs = START;
  const googleDevice1 = randomUUID();
  const googleSecret = ["google", "alert", "secret", "0123456789"].join("-");

  // Sandbox Google testPurchase -> ignored by default!
  assert.equal(
    (
      await call(
        new Request("https://billing.teyrin.app/v1/store/google/verify", {
          body: JSON.stringify({
            accountSecret: googleSecret,
            deviceId: randomUUID(),
            purchaseToken: "tok_g_sandbox",
          }),
          headers: { "Content-Type": "application/json" },
          method: "POST",
        }),
      )
    ).status,
    200,
  );
  assert.equal(deliveredWebhookAlerts.length, 9);

  // Production Google first verify -> 1 subscribed alert!
  assert.equal(
    (
      await call(
        new Request("https://billing.teyrin.app/v1/store/google/verify", {
          body: JSON.stringify({
            accountSecret: googleSecret,
            deviceId: googleDevice1,
            purchaseToken: "tok_g_plus",
          }),
          headers: { "Content-Type": "application/json" },
          method: "POST",
        }),
      )
    ).status,
    200,
  );
  assert.equal(deliveredWebhookAlerts.length, 10);
  assert.equal(deliveredWebhookAlerts[9]!["event"], "subscribed");
  assert.equal(deliveredWebhookAlerts[9]!["store"], "google");
  assert.equal(deliveredWebhookAlerts[9]!["plan"], "professional");

  // Follow-up RTDN PURCHASED (4), RENEWED (2), and repeat restore -> ZERO duplicates!
  for (const [msgId, notifType] of [
    ["g-msg-purchased-1", 4],
    ["g-msg-renewed-1", 2],
  ] as const) {
    assert.equal(
      (
        await call(
          new Request("https://billing.teyrin.app/v1/webhooks/google", {
            body: JSON.stringify(
              makeGooglePubSub(msgId, {
                packageName: "com.teyrin.companion",
                subscriptionNotification: {
                  notificationType: notifType,
                  purchaseToken: "tok_g_plus",
                  subscriptionId: "com.teyrin.sub.plus.monthly",
                },
              }),
            ),
            headers: {
              "Content-Type": "application/json",
              "X-Teyrin-Webhook-Secret": googleWhSecret,
            },
            method: "POST",
          }),
        )
      ).status,
      200,
    );
  }
  assert.equal(
    (
      await call(
        new Request("https://billing.teyrin.app/v1/store/google/restore", {
          body: JSON.stringify({
            accountSecret: googleSecret,
            deviceId: googleDevice1,
            purchases: [{ purchaseToken: "tok_g_plus" }],
          }),
          headers: { "Content-Type": "application/json" },
          method: "POST",
        }),
      )
    ).status,
    200,
  );
  assert.equal(deliveredWebhookAlerts.length, 10);

  // Google RTDN upgrade via linkedPurchaseToken -> 1 plan_changed alert!
  assert.equal(
    (
      await call(
        new Request("https://billing.teyrin.app/v1/webhooks/google", {
          body: JSON.stringify(
            makeGooglePubSub("g-msg-upgrade-1", {
              packageName: "com.teyrin.companion",
              subscriptionNotification: {
                notificationType: 4,
                purchaseToken: "tok_g_pro",
                subscriptionId: "com.teyrin.sub.pro.monthly",
              },
            }),
          ),
          headers: {
            "Content-Type": "application/json",
            "X-Teyrin-Webhook-Secret": googleWhSecret,
          },
          method: "POST",
        }),
      )
    ).status,
    200,
  );
  assert.equal(deliveredWebhookAlerts.length, 11);
  assert.equal(deliveredWebhookAlerts[10]!["event"], "plan_changed");
  assert.equal(deliveredWebhookAlerts[10]!["store"], "google");
  assert.equal(deliveredWebhookAlerts[10]!["previousPlan"], "professional");
  assert.equal(deliveredWebhookAlerts[10]!["plan"], "pro");

  // Retired old token CANCELED/REVOKED -> ZERO alerts!
  assert.equal(
    (
      await call(
        new Request("https://billing.teyrin.app/v1/webhooks/google", {
          body: JSON.stringify(
            makeGooglePubSub("g-msg-old-revoked-1", {
              packageName: "com.teyrin.companion",
              subscriptionNotification: {
                notificationType: 12,
                purchaseToken: "tok_g_plus",
                subscriptionId: "com.teyrin.sub.plus.monthly",
              },
            }),
          ),
          headers: {
            "Content-Type": "application/json",
            "X-Teyrin-Webhook-Secret": googleWhSecret,
          },
          method: "POST",
        }),
      )
    ).status,
    200,
  );
  assert.equal(deliveredWebhookAlerts.length, 11);

  // Active Google SUBSCRIPTION_CANCELED (type 3, cancel at period end) -> 1 canceled alert!
  googleTokenResponses = {
    ...googleTokenResponses,
    tok_g_pro: {
      expiryTimeMs: START + 30 * DAY_MS,
      orderId: "GPA.7000-1111-2222-00002",
      productId: "com.teyrin.sub.pro.monthly",
      state: "SUBSCRIPTION_STATE_CANCELED",
    },
  };
  assert.equal(
    (
      await call(
        new Request("https://billing.teyrin.app/v1/webhooks/google", {
          body: JSON.stringify(
            makeGooglePubSub("g-msg-cancel-1", {
              packageName: "com.teyrin.companion",
              subscriptionNotification: {
                notificationType: 3,
                purchaseToken: "tok_g_pro",
                subscriptionId: "com.teyrin.sub.pro.monthly",
              },
            }),
          ),
          headers: {
            "Content-Type": "application/json",
            "X-Teyrin-Webhook-Secret": googleWhSecret,
          },
          method: "POST",
        }),
      )
    ).status,
    200,
  );
  assert.equal(deliveredWebhookAlerts.length, 12);
  assert.equal(deliveredWebhookAlerts[11]!["event"], "canceled");
  assert.equal(deliveredWebhookAlerts[11]!["store"], "google");

  // Active Google voidedPurchaseNotification -> 1 refunded alert!
  assert.equal(
    (
      await call(
        new Request("https://billing.teyrin.app/v1/webhooks/google", {
          body: JSON.stringify(
            makeGooglePubSub("g-msg-void-1", {
              packageName: "com.teyrin.companion",
              voidedPurchaseNotification: {
                orderId: "GPA.7000-1111-2222-00002",
                productType: 1,
                purchaseToken: "tok_g_pro",
              },
            }),
          ),
          headers: {
            "Content-Type": "application/json",
            "X-Teyrin-Webhook-Secret": googleWhSecret,
          },
          method: "POST",
        }),
      )
    ).status,
    200,
  );
  assert.equal(deliveredWebhookAlerts.length, 13);
  assert.equal(deliveredWebhookAlerts[12]!["event"], "refunded");
  assert.equal(deliveredWebhookAlerts[12]!["store"], "google");

  // Privacy invariant audit across EVERY delivered webhook & email alert!
  const allSerialized = JSON.stringify({
    emails: deliveredEmails,
    webhooks: deliveredWebhookAlerts,
  });
  for (const sensitive of [
    "cus_sub_s1",
    "sub_s1",
    "sub_s2",
    "9600101",
    "tok_g_plus",
    "tok_g_pro",
    appleDevice1,
    googleDevice1,
    appleSecret,
    googleSecret,
    stripeSecret,
    stripeWhSecret,
    googleWhSecret,
    resendKey,
  ]) {
    assert.equal(
      allSerialized.includes(sensitive),
      false,
      `Sensitive value leaked into owner alert payload: ${sensitive}`,
    );
  }
});

test("GET /v1/internal/stats enforces 404/401/200 gating and returns strictly non-PII aggregate counts across stores & 7d free tier", async () => {
  const { privateKey } = generateKeyPairSync("ed25519");
  const { db, sqlDb } = sqliteDb();
  const nowMs = START;
  const syncSecret = ["sync", "internal", "stats", "secret", "01"].join("_");
  const adminSecret = ["admin", "only", "stats", "secret", "02"].join("_");

  // 1. Unconfigured secrets -> 404 Not Found.
  const unconfigured = createBillingHandler({
    database: sqlDb,
    licencePrivateKey: privateKey,
    now: () => nowMs,
    pricePlans: {},
    stripeSecretKey: ["sk", "live", "stats"].join("_"),
    stripeWebhookSecret: ["whsec", "live", "stats"].join("_"),
    testMode: false,
  });
  assert.equal(
    (
      await unconfigured(
        new Request("https://billing.teyrin.app/v1/internal/stats", {
          headers: { Authorization: `Bearer ${syncSecret}` },
          method: "GET",
        }),
      )
    ).status,
    404,
  );

  // 2. Configured handler -> 401 on missing/wrong secret; 200 with either SYNC_BILLING_INTERNAL_SECRET or ADMIN_STATS_SECRET.
  const handler = createBillingHandler({
    adminStatsSecret: adminSecret,
    database: sqlDb,
    internalSyncSecret: syncSecret,
    licencePrivateKey: privateKey,
    now: () => nowMs,
    pricePlans: {},
    stripeSecretKey: ["sk", "live", "stats"].join("_"),
    stripeWebhookSecret: ["whsec", "live", "stats"].join("_"),
    testMode: false,
  });

  assert.equal(
    (
      await handler(
        new Request("https://billing.teyrin.app/v1/internal/stats", {
          method: "GET",
        }),
      )
    ).status,
    401,
  );
  assert.equal(
    (
      await handler(
        new Request("https://billing.teyrin.app/v1/internal/stats", {
          headers: { Authorization: "Bearer wrong-secret" },
          method: "GET",
        }),
      )
    ).status,
    401,
  );

  // Seed diverse subscriptions: active Stripe (Plus 1 seat, Business 4 seats), active Apple (Pro 1 seat),
  // active Google (Cloud Sync 1 seat, with 2 store_subscriptions tokens — 1 retired + 1 active — to prove no double count!),
  // plus canceled Stripe, expired Stripe, revoked Apple, and sandbox Apple (all MUST be excluded!).
  const insertSub = db.prepare(
    `INSERT INTO subscriptions
       (id, claim_hash, customer_id, plan, seats, status, paid_through, event_at)
     VALUES (?, NULL, ?, ?, ?, ?, ?, ?)`,
  );
  const eventAt = new Date(nowMs).toISOString();
  insertSub.run(
    "sub_stripe_plus",
    "cus_stripe_1",
    "professional",
    1,
    "active",
    nowMs + 20 * DAY_MS,
    eventAt,
  );
  insertSub.run(
    "sub_stripe_biz",
    "cus_stripe_2",
    "business",
    4,
    "past_due",
    nowMs - 2 * DAY_MS, // inside 14-day grace window -> active!
    eventAt,
  );
  insertSub.run(
    "sub_stripe_canceled",
    "cus_stripe_3",
    "pro",
    1,
    "canceled",
    nowMs + 20 * DAY_MS,
    eventAt,
  );
  insertSub.run(
    "sub_stripe_expired",
    "cus_stripe_4",
    "professional",
    1,
    "active",
    nowMs - 20 * DAY_MS, // beyond 14-day grace -> inactive!
    eventAt,
  );
  insertSub.run(
    "apple_prod_pro",
    "apple:orig_1",
    "pro",
    1,
    "active",
    nowMs + 20 * DAY_MS,
    eventAt,
  );
  insertSub.run(
    "apple_prod_revoked",
    "apple:orig_2",
    "pro",
    1,
    "active",
    nowMs + 20 * DAY_MS,
    eventAt,
  );
  insertSub.run(
    "apple_sandbox_test",
    "apple_sandbox:orig_3",
    "pro",
    1,
    "active",
    nowMs + 20 * DAY_MS,
    eventAt,
  );
  insertSub.run(
    "google_prod_sync",
    "google:ext_1",
    "cloud_sync",
    1,
    "active",
    nowMs + 20 * DAY_MS,
    eventAt,
  );

  const insertStore = db.prepare(
    `INSERT INTO store_subscriptions
       (store, external_id, subscription_id, product_id, environment, retired_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  insertStore.run(
    "apple",
    "orig_1",
    "apple_prod_pro",
    "com.teyrin.sub.pro.monthly",
    "production",
    null,
    nowMs,
    nowMs,
  );
  insertStore.run(
    "apple",
    "sandbox:orig_3",
    "apple_sandbox_test",
    "com.teyrin.sub.pro.monthly",
    "sandbox",
    null,
    nowMs,
    nowMs,
  );
  // Two store rows (retired + current) for ONE Google subscription -> must count as 1, not 2!
  insertStore.run(
    "google",
    "ext_old_1",
    "google_prod_sync",
    "com.teyrin.sub.cloud_sync.monthly",
    "production",
    nowMs - 1_000,
    nowMs - 5_000,
    nowMs,
  );
  insertStore.run(
    "google",
    "ext_new_1",
    "google_prod_sync",
    "com.teyrin.sub.cloud_sync.monthly",
    "production",
    null,
    nowMs,
    nowMs,
  );

  db.prepare(
    `INSERT INTO revoked_subscriptions (subscription_id, revoked_through, reason, revoked_at)
     VALUES (?, ?, 'refund', ?)`,
  ).run("apple_prod_revoked", nowMs + 30 * DAY_MS, nowMs);

  const insertDev = db.prepare(
    `INSERT INTO devices (subscription_id, device_id, added_at, device_kind)
     VALUES (?, ?, ?, ?)`,
  );
  const devIds = {
    activeComp1: randomUUID(),
    activeComp2: randomUUID(),
    activeCompLegacyNull: randomUUID(),
    activeMob1: randomUUID(),
    activeMob2: randomUUID(),
    canceledComp: randomUUID(),
    sandboxMob: randomUUID(),
  };
  insertDev.run("sub_stripe_plus", devIds.activeComp1, nowMs, "computer");
  insertDev.run("sub_stripe_biz", devIds.activeCompLegacyNull, nowMs, null);
  insertDev.run("apple_prod_pro", devIds.activeComp2, nowMs, "computer");
  insertDev.run("apple_prod_pro", devIds.activeMob1, nowMs, "mobile");
  insertDev.run("google_prod_sync", devIds.activeMob2, nowMs, "mobile");
  // Inactive / sandbox devices MUST NOT be counted in activeDevices!
  insertDev.run("sub_stripe_canceled", devIds.canceledComp, nowMs, "computer");
  insertDev.run("apple_sandbox_test", devIds.sandboxMob, nowMs, "mobile");

  // Seed hash-free free_daily_totals rows across 7-day window + stale 8-day-old row,
  // plus recent hashed free_spending rows to prove zero hashes leak into /v1/internal/stats.
  const todayKey = Math.floor(nowMs / DAY_MS);
  const globalFreeHash = createHash("sha256")
    .update("global:free", "utf8")
    .digest("hex");
  const devHash1 = createHash("sha256").update("dev:free-1").digest("hex");
  const insertFree = db.prepare(
    `INSERT INTO free_spending (subject_hash, day_key, used, requests)
     VALUES (?, ?, ?, ?)`,
  );
  insertFree.run(devHash1, todayKey, 100, 4);
  insertFree.run(globalFreeHash, todayKey, 200, 4);

  const insertDailyTotal = db.prepare(
    `INSERT INTO free_daily_totals (day_key, requests, unique_subjects)
     VALUES (?, ?, ?)`,
  );
  insertDailyTotal.run(todayKey, 4, 1);
  insertDailyTotal.run(todayKey - 2, 3, 1);
  insertDailyTotal.run(todayKey - 6, 2, 1); // edge of 7d window -> included!
  insertDailyTotal.run(todayKey - 7, 99, 50); // outside 7d window (day 8) -> excluded!

  // Query with ADMIN_STATS_SECRET and SYNC_BILLING_INTERNAL_SECRET -> identical exact aggregate output!
  for (const token of [adminSecret, syncSecret]) {
    const res = await handler(
      new Request("https://billing.teyrin.app/v1/internal/stats", {
        headers: { Authorization: `Bearer ${token}` },
        method: "GET",
      }),
    );
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("Cache-Control"), "no-store");
    const rawText = await res.text();
    const stats = JSON.parse(rawText) as InternalBillingStatsV1;

    assert.deepEqual(stats.activeSubscriptionsByPlanAndStore, {
      business: { apple: 0, google: 0, stripe: 1, total: 1 },
      cloud_sync: { apple: 0, google: 1, stripe: 0, total: 1 },
      pro: { apple: 1, google: 0, stripe: 0, total: 1 },
      professional: { apple: 0, google: 0, stripe: 1, total: 1 },
    });
    assert.equal(stats.totalActiveSeats, 7);
    assert.deepEqual(stats.activeDevices, {
      computer: 3,
      mobile: 2,
      total: 5,
    });
    assert.equal(stats.freeTierUniqueSubjects7d, 3);
    assert.equal(stats.freeTierRequests7d, 9);
    assert.equal(stats.generatedAt, new Date(nowMs).toISOString());

    // Strict privacy check: zero IDs, hashes, or customer references in response!
    for (const forbidden of [
      "sub_stripe_plus",
      "cus_stripe_1",
      "apple_prod_pro",
      "google_prod_sync",
      devIds.activeComp1,
      devIds.activeMob1,
      devHash1,
      globalFreeHash,
    ]) {
      assert.equal(rawText.includes(forbidden), false);
    }
  }
});

test("Wave 6 Finding 6: free_spending prunes IP/device hashes strictly after 2 days while hash-free free_daily_totals powers 7-day /v1/internal/stats", async () => {
  const { privateKey } = generateKeyPairSync("ed25519");
  const { db, sqlDb } = sqliteDb();
  const store = new BillingStore(sqlDb);
  const adminSecret = ["admin", "w6", "privacy", "secret", "01"].join("_");

  // Simulate days 69 (>30d), 93 (outside 7d), 95, 97, 99, and 100.
  let currentDayKey = 69;
  const handler = createBillingHandler({
    adminStatsSecret: adminSecret,
    database: sqlDb,
    licencePrivateKey: privateKey,
    now: () => currentDayKey * DAY_MS + 12 * 60 * 60_000,
    pricePlans: {},
    stripeSecretKey: ["sk", "live", "w6priv"].join("_"),
    stripeWebhookSecret: ["whsec", "live", "w6priv"].join("_"),
    testMode: false,
  });

  const makeGuards = (dayKey: number, deviceTag: string, ipTag: string) => [
    {
      dayKey,
      maxBudget: 50_000,
      maxRequests: 20,
      reserve: 1_000,
      subjectHash: createHash("sha256")
        .update(`dev:${deviceTag}`)
        .digest("hex"),
    },
    {
      dayKey,
      maxBudget: 100_000,
      maxRequests: 50,
      reserve: 1_000,
      subjectHash: createHash("sha256").update(`ip:${ipTag}`).digest("hex"),
    },
    {
      dayKey,
      maxBudget: 1_000_000,
      maxRequests: 10_000,
      reserve: 1_000,
      subjectHash: createHash("sha256").update("global:free").digest("hex"),
    },
  ];

  // Day 69: >30 days before day 100 -> must be pruned from BOTH free_spending and free_daily_totals!
  assert.equal(
    (await store.reserveFreeSpendingMulti(makeGuards(69, "d69", "ip69"))).ok,
    true,
  );
  // Day 93: 7 days before day 100 (outside 7-day window [94..100]).
  assert.equal(
    (await store.reserveFreeSpendingMulti(makeGuards(93, "d93", "ip93"))).ok,
    true,
  );
  // Day 95: 2 requests from same device (1 unique subject, 2 requests) + 1 from second device (total: 3 req, 2 subj).
  assert.equal(
    (await store.reserveFreeSpendingMulti(makeGuards(95, "d95a", "ip95a"))).ok,
    true,
  );
  assert.equal(
    (await store.reserveFreeSpendingMulti(makeGuards(95, "d95a", "ip95a"))).ok,
    true,
  );
  assert.equal(
    (await store.reserveFreeSpendingMulti(makeGuards(95, "d95b", "ip95b"))).ok,
    true,
  );
  // Day 97 (3 days before day 100): 2 requests from 2 devices.
  assert.equal(
    (await store.reserveFreeSpendingMulti(makeGuards(97, "d97a", "ip97a"))).ok,
    true,
  );
  assert.equal(
    (await store.reserveFreeSpendingMulti(makeGuards(97, "d97b", "ip97b"))).ok,
    true,
  );
  // Day 99 (1 day before day 100): 1 request from 1 device + 1 rejected multi-guard (must NOT increment totals!).
  assert.equal(
    (await store.reserveFreeSpendingMulti(makeGuards(99, "d99a", "ip99a"))).ok,
    true,
  );
  const blockedGuards = [
    ...makeGuards(99, "d99_blocked", "ip99_blocked").slice(0, 1),
    {
      dayKey: 99,
      maxBudget: 500,
      maxRequests: 1,
      minReserve: 1_000,
      reason: "free_ip_daily_limit",
      reserve: 1_000,
      subjectHash: createHash("sha256").update("ip:blocked").digest("hex"),
    },
  ];
  assert.equal((await store.reserveFreeSpendingMulti(blockedGuards)).ok, false);

  // Advance to day 100 and make 1 free request (plus 1 repeat from same device -> 2 req, 1 unique subject on day 100).
  currentDayKey = 100;
  assert.equal(
    (await store.reserveFreeSpendingMulti(makeGuards(100, "d100a", "ip100a")))
      .ok,
    true,
  );
  assert.equal(
    (await store.reserveFreeSpendingMulti(makeGuards(100, "d100a", "ip100a")))
      .ok,
    true,
  );

  // 1. Verify free_spending rows for days 69, 93, 95, AND 97 (3+ days old) are ALL GONE!
  const remainingSpendingDays = (
    db
      .prepare("SELECT DISTINCT day_key FROM free_spending ORDER BY day_key")
      .all() as { day_key: number }[]
  ).map((r) => r.day_key);
  assert.deepEqual(remainingSpendingDays, [99, 100]);

  // 2. Verify free_daily_totals pruned day 69 (>30 days old) and contains strictly integer columns (ZERO hashes/PII)!
  const columns = (
    db.prepare("PRAGMA table_info(free_daily_totals)").all() as {
      name: string;
      type: string;
    }[]
  ).map((c) => `${c.name}:${c.type}`);
  assert.deepEqual(columns, [
    "day_key:INTEGER",
    "requests:INTEGER",
    "unique_subjects:INTEGER",
  ]);
  const dailyRows = (
    db
      .prepare(
        "SELECT day_key, requests, unique_subjects FROM free_daily_totals ORDER BY day_key",
      )
      .all() as { day_key: number; requests: number; unique_subjects: number }[]
  ).map((row) => ({
    day_key: row.day_key,
    requests: row.requests,
    unique_subjects: row.unique_subjects,
  }));
  assert.deepEqual(dailyRows, [
    { day_key: 93, requests: 1, unique_subjects: 1 },
    { day_key: 95, requests: 3, unique_subjects: 2 },
    { day_key: 97, requests: 2, unique_subjects: 2 },
    { day_key: 99, requests: 1, unique_subjects: 1 },
    { day_key: 100, requests: 2, unique_subjects: 1 },
  ]);

  // 3. Verify GET /v1/internal/stats on day 100 reports accurate 7-day totals (days 94..100 -> 95, 97, 99, 100)!
  const statsRes = await handler(
    new Request("https://billing.teyrin.app/v1/internal/stats", {
      headers: { Authorization: `Bearer ${adminSecret}` },
      method: "GET",
    }),
  );
  assert.equal(statsRes.status, 200);
  const stats = (await statsRes.json()) as InternalBillingStatsV1;
  // Requests: day95(3) + day97(2) + day99(1) + day100(2) = 8 (day93 excluded; no 3x multi-guard inflation!).
  assert.equal(stats.freeTierRequests7d, 8);
  // Daily unique subjects across days 95..100: 2 + 2 + 1 + 1 = 6.
  assert.equal(stats.freeTierUniqueSubjects7d, 6);

  // 3b. End-to-end HTTP /v1/free-pass + /v1/chat/completions on day 100:
  //     minting a free pass must NOT inflate free_daily_totals, and a free chat
  //     request (3 guards: device + IP + global) increments requests by 1 (not 3!).
  let failUpstream = false;
  const sseBody =
    'data: {"choices":[{"delta":{"content":"Hi"}}]}\n\n' +
    'data: {"choices":[],"usage":{"prompt_tokens":10,"completion_tokens":5}}\n\n' +
    "data: [DONE]\n\n";
  const httpHandler = createBillingHandler({
    adminStatsSecret: adminSecret,
    database: sqlDb,
    fetcher: async () =>
      failUpstream
        ? new Response("upstream down", { status: 500 })
        : new Response(sseBody, {
            headers: { "Content-Type": "text/event-stream" },
            status: 200,
          }),
    licencePrivateKey: privateKey,
    now: () => currentDayKey * DAY_MS + 12 * 60 * 60_000,
    pricePlans: {},
    stripeSecretKey: ["sk", "live", "w6privhttp"].join("_"),
    stripeWebhookSecret: ["whsec", "live", "w6privhttp"].join("_"),
    suppliers: {
      deepinfra: { apiKey: ["deepinfra", "w6", "test", "key"].join("_") },
    },
    testMode: false,
  });
  const callHttp = async (request: Request) => {
    const pending: Promise<unknown>[] = [];
    const response = await httpHandler(request, (work) => {
      pending.push(work);
    });
    const text = await response.text();
    await Promise.all(pending);
    return { response, text };
  };
  const httpDeviceId = randomUUID();
  const fpRes = await callHttp(
    new Request("https://billing.teyrin.app/v1/free-pass", {
      body: JSON.stringify({ deviceId: httpDeviceId }),
      headers: {
        "CF-Connecting-IP": "198.51.100.77",
        "Content-Type": "application/json",
      },
      method: "POST",
    }),
  );
  assert.equal(fpRes.response.status, 200);
  const { freePass } = JSON.parse(fpRes.text) as { freePass: string };
  // Minting free pass must NOT bump freeTierRequests7d!
  const afterMintStats = (await (
    await httpHandler(
      new Request("https://billing.teyrin.app/v1/internal/stats", {
        headers: { Authorization: `Bearer ${adminSecret}` },
        method: "GET",
      }),
    )
  ).json()) as InternalBillingStatsV1;
  assert.equal(afterMintStats.freeTierRequests7d, 8);
  assert.equal(afterMintStats.freeTierUniqueSubjects7d, 6);

  // One successful free chat -> +1 request, +1 unique subject (NOT +3 for device+IP+global!).
  const chat1 = await callHttp(
    new Request("https://billing.teyrin.app/v1/chat/completions", {
      body: JSON.stringify({
        messages: [{ content: "Hello", role: "user" }],
        model: FREE_PLAN_MODELS[0],
      }),
      headers: {
        Authorization: `Bearer ${freePass}`,
        "CF-Connecting-IP": "198.51.100.77",
        "Content-Type": "application/json",
      },
      method: "POST",
    }),
  );
  assert.equal(chat1.response.status, 200);
  const afterChat1Stats = (await (
    await httpHandler(
      new Request("https://billing.teyrin.app/v1/internal/stats", {
        headers: { Authorization: `Bearer ${adminSecret}` },
        method: "GET",
      }),
    )
  ).json()) as InternalBillingStatsV1;
  assert.equal(afterChat1Stats.freeTierRequests7d, 9);
  assert.equal(afterChat1Stats.freeTierUniqueSubjects7d, 7);

  // Second free chat from SAME device on day 100 -> +1 request, +0 unique subjects!
  const chat2 = await callHttp(
    new Request("https://billing.teyrin.app/v1/chat/completions", {
      body: JSON.stringify({
        messages: [{ content: "Again", role: "user" }],
        model: FREE_PLAN_MODELS[0],
      }),
      headers: {
        Authorization: `Bearer ${freePass}`,
        "CF-Connecting-IP": "198.51.100.77",
        "Content-Type": "application/json",
      },
      method: "POST",
    }),
  );
  assert.equal(chat2.response.status, 200);
  const afterChat2Stats = (await (
    await httpHandler(
      new Request("https://billing.teyrin.app/v1/internal/stats", {
        headers: { Authorization: `Bearer ${adminSecret}` },
        method: "GET",
      }),
    )
  ).json()) as InternalBillingStatsV1;
  assert.equal(afterChat2Stats.freeTierRequests7d, 10);
  assert.equal(afterChat2Stats.freeTierUniqueSubjects7d, 7);

  // Failed upstream free chat -> refunded back to 10 requests!
  failUpstream = true;
  const failedChat = await callHttp(
    new Request("https://billing.teyrin.app/v1/chat/completions", {
      body: JSON.stringify({
        messages: [{ content: "Fail", role: "user" }],
        model: FREE_PLAN_MODELS[0],
      }),
      headers: {
        Authorization: `Bearer ${freePass}`,
        "CF-Connecting-IP": "198.51.100.77",
        "Content-Type": "application/json",
      },
      method: "POST",
    }),
  );
  assert.equal(failedChat.response.status, 502);
  const afterFailStats = (await (
    await httpHandler(
      new Request("https://billing.teyrin.app/v1/internal/stats", {
        headers: { Authorization: `Bearer ${adminSecret}` },
        method: "GET",
      }),
    )
  ).json()) as InternalBillingStatsV1;
  assert.equal(afterFailStats.freeTierRequests7d, 10);

  // 4. Verify safe handling when free_daily_totals is empty OR missing on a legacy DB (auto-migrates cleanly!).
  const legacy = sqliteDb();
  legacy.db.exec("DROP TABLE free_daily_totals");
  const legacyHandler = createBillingHandler({
    adminStatsSecret: adminSecret,
    database: legacy.sqlDb,
    licencePrivateKey: privateKey,
    now: () => 100 * DAY_MS,
    pricePlans: {},
    stripeSecretKey: ["sk", "live", "w6legacy"].join("_"),
    stripeWebhookSecret: ["whsec", "live", "w6legacy"].join("_"),
    testMode: false,
  });
  const emptyStatsRes = await legacyHandler(
    new Request("https://billing.teyrin.app/v1/internal/stats", {
      headers: { Authorization: `Bearer ${adminSecret}` },
      method: "GET",
    }),
  );
  assert.equal(emptyStatsRes.status, 200);
  const emptyStats = (await emptyStatsRes.json()) as InternalBillingStatsV1;
  assert.equal(emptyStats.freeTierRequests7d, 0);
  assert.equal(emptyStats.freeTierUniqueSubjects7d, 0);
});

test("Wave 6 Smaller Points #1 & #2: atomic owner-alert dedup (concurrent Stripe, repeated Google cancel), Stripe immediate cancel_at_period_end, and zero-PII unpaid alerts", async () => {
  let clockMs = START;
  const { privateKey } = generateKeyPairSync("ed25519");
  const googleRsa = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const { db, sqlDb } = sqliteDb();

  // Drop owner_alert_events upfront to prove auto-migration (`CREATE TABLE IF NOT EXISTS`) on existing DBs!
  db.exec("DROP TABLE owner_alert_events");

  // Wrap sqlDb with async yields so concurrent webhooks genuinely race before DB commit.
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
  const asyncDb: SqlDatabase = {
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

  const stripeSecret = ["sk", "live", "w6alerts"].join("_");
  const stripeWhSecret = ["whsec", "live", "w6alerts"].join("_");
  const googleWhSecret = ["gwh", "live", "w6alerts"].join("_");
  const resendKey = ["resend", "live", "w6alerts"].join("_");
  const webhookUrl = "https://alerts.owner.example/w6-hook";

  const webhookAlerts: Record<string, unknown>[] = [];
  const emailAlerts: Record<string, unknown>[] = [];

  let googleState = "SUBSCRIPTION_STATE_ACTIVE";
  const googleExpiryMs = START + 30 * DAY_MS;

  const handler = createBillingHandler({
    database: asyncDb,
    fetcher: async (input, init) => {
      const url = String(input);
      if (url === webhookUrl) {
        webhookAlerts.push(
          JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
        );
        return new Response("ok", { status: 200 });
      }
      if (url === RESEND_EMAILS_URL) {
        emailAlerts.push(
          JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
        );
        return new Response(JSON.stringify({ id: "email_w6" }), {
          status: 200,
        });
      }
      if (url === "https://oauth2.googleapis.com/token") {
        return Response.json({
          access_token: ["oauth", "tok", "w6", "alerts"].join("-"),
        });
      }
      if (url.includes("/tokens/tok_g_w6_cancel")) {
        return Response.json({
          acknowledgementState: "ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED",
          latestOrderId: "GPA.8800-1111-2222-00001",
          lineItems: [
            {
              expiryTime: new Date(googleExpiryMs).toISOString(),
              productId: "com.teyrin.sub.plus.monthly",
            },
          ],
          subscriptionState: googleState,
        });
      }
      return new Response("not found", { status: 404 });
    },
    licencePrivateKey: privateKey,
    mobileStores: {
      google: {
        allowSandbox: true,
        packageName: "com.teyrin.companion",
        serviceAccountEmail: "billing@teyrin.iam.gserviceaccount.com",
        serviceAccountPrivateKeyPem: googleRsa.privateKey.export({
          format: "pem",
          type: "pkcs8",
        }) as string,
        webhookSecret: googleWhSecret,
      },
    },
    now: () => clockMs,
    ownerAlerts: {
      email: "owner@teyrin.app",
      resendApiKey: resendKey,
      webhookUrl,
    },
    pricePlans: {
      price_plus: "professional",
      price_pro: "pro",
    },
    stripeSecretKey: stripeSecret,
    stripeWebhookSecret: stripeWhSecret,
    testMode: false,
  });

  const call = async (request: Request) => {
    const pending: Promise<unknown>[] = [];
    const response = await handler(request, (work) => {
      pending.push(work);
    });
    await Promise.all(pending);
    return response;
  };

  const signStripe = (body: unknown) => {
    const raw = JSON.stringify(body);
    const ts = Math.floor(clockMs / 1_000);
    const sig = createHmac("sha256", stripeWhSecret)
      .update(`${ts}.${raw}`)
      .digest("hex");
    return new Request("https://billing.teyrin.app/v1/webhooks/stripe", {
      body: raw,
      headers: {
        "Content-Type": "application/json",
        "Stripe-Signature": `t=${ts},v1=${sig}`,
      },
      method: "POST",
    });
  };

  // --- 1. Three CONCURRENT copies of the same Stripe subscription.created event -> strictly 1 "New subscriber" alert! ---
  const periodStartSec = Math.floor(clockMs / 1_000);
  const periodEndSec = Math.floor((clockMs + 30 * DAY_MS) / 1_000);
  const createdEvent = {
    created: periodStartSec,
    data: {
      object: {
        cancel_at_period_end: false,
        canceled_at: null,
        customer: "cus_w6_race_1",
        id: "sub_w6_race_1",
        items: {
          data: [
            {
              current_period_end: periodEndSec,
              current_period_start: periodStartSec,
              price: { id: "price_plus" },
              quantity: 1,
            },
          ],
        },
        metadata: { teyrin_app: "teyrin" },
        status: "active",
      },
    },
    id: "evt_w6_sub_created_1",
    type: "customer.subscription.created",
  };
  const raceResponses = await Promise.all([
    call(signStripe(createdEvent)),
    call(signStripe({ ...createdEvent, id: "evt_w6_sub_created_2" })),
    call(signStripe({ ...createdEvent, id: "evt_w6_sub_created_3" })),
  ]);
  assert.deepEqual(
    raceResponses.map((r) => r.status),
    [200, 200, 200],
  );
  assert.equal(webhookAlerts.length, 1);
  assert.equal(emailAlerts.length, 1);
  assert.equal(webhookAlerts[0]!["event"], "subscribed");
  assert.match(String(webhookAlerts[0]!["title"]), /New subscriber/u);

  // --- 2. Stripe customer.subscription.updated with cancel_at_period_end: true -> immediate "Subscription canceled",
  //        and subsequent customer.subscription.deleted weeks later at period end -> 0 duplicate alerts! ---
  clockMs += 5 * DAY_MS;
  const cancelClickSec = Math.floor(clockMs / 1_000);
  const cancelAtEndEvent = {
    created: cancelClickSec,
    data: {
      object: {
        cancel_at_period_end: true,
        canceled_at: cancelClickSec,
        customer: "cus_w6_race_1",
        id: "sub_w6_race_1",
        items: {
          data: [
            {
              current_period_end: periodEndSec,
              current_period_start: periodStartSec,
              price: { id: "price_plus" },
              quantity: 1,
            },
          ],
        },
        metadata: { teyrin_app: "teyrin" },
        status: "active",
      },
    },
    id: "evt_w6_cancel_at_end_1",
    type: "customer.subscription.updated",
  };
  assert.equal((await call(signStripe(cancelAtEndEvent))).status, 200);
  assert.equal(webhookAlerts.length, 2);
  assert.equal(webhookAlerts[1]!["event"], "canceled");
  assert.equal(webhookAlerts[1]!["store"], "stripe");
  assert.match(String(webhookAlerts[1]!["title"]), /Subscription canceled/u);

  // Duplicate cancel_at_period_end update -> 0 extras!
  assert.equal(
    (
      await call(
        signStripe({ ...cancelAtEndEvent, id: "evt_w6_cancel_at_end_2" }),
      )
    ).status,
    200,
  );
  assert.equal(webhookAlerts.length, 2);

  // 25 days later: period ends -> Stripe sends customer.subscription.deleted (canceled_at is day 5, current_period_end is day 30) -> 0 duplicates!
  clockMs += 25 * DAY_MS;
  assert.equal(
    (
      await call(
        signStripe({
          created: Math.floor(clockMs / 1_000),
          data: {
            object: {
              cancel_at_period_end: true,
              canceled_at: cancelClickSec,
              customer: "cus_w6_race_1",
              ended_at: periodEndSec,
              id: "sub_w6_race_1",
              items: {
                data: [
                  {
                    current_period_end: periodEndSec,
                    current_period_start: periodStartSec,
                    price: { id: "price_plus" },
                    quantity: 1,
                  },
                ],
              },
              metadata: { teyrin_app: "teyrin" },
              status: "canceled",
            },
          },
          id: "evt_w6_sub_deleted_period_end",
          type: "customer.subscription.deleted",
        }),
      )
    ).status,
    200,
  );
  assert.equal(webhookAlerts.length, 2);

  // --- 3. Subscription transitioning to status: "unpaid" -> strictly 1 zero-PII "Subscription unpaid" alert (duplicate & concurrent send 0 extras)! ---
  clockMs = START;
  const unpaidStartSec = Math.floor(clockMs / 1_000);
  const unpaidEndSec = Math.floor((clockMs + 30 * DAY_MS) / 1_000);
  assert.equal(
    (
      await call(
        signStripe({
          created: unpaidStartSec,
          data: {
            object: {
              customer: "cus_w6_unpaid_1",
              id: "sub_w6_unpaid_1",
              items: {
                data: [
                  {
                    current_period_end: unpaidEndSec,
                    current_period_start: unpaidStartSec,
                    price: { id: "price_pro" },
                    quantity: 1,
                  },
                ],
              },
              metadata: { teyrin_app: "teyrin" },
              status: "active",
            },
          },
          id: "evt_w6_unpaid_init",
          type: "customer.subscription.created",
        }),
      )
    ).status,
    200,
  );
  assert.equal(webhookAlerts.length, 3);
  assert.equal(webhookAlerts[2]!["event"], "subscribed");

  clockMs += 31 * DAY_MS;
  const unpaidEvent = {
    created: Math.floor(clockMs / 1_000),
    data: {
      object: {
        customer: "cus_w6_unpaid_1",
        id: "sub_w6_unpaid_1",
        items: {
          data: [
            {
              current_period_end: Math.floor((clockMs + 30 * DAY_MS) / 1_000),
              current_period_start: unpaidEndSec,
              price: { id: "price_pro" },
              quantity: 1,
            },
          ],
        },
        metadata: { teyrin_app: "teyrin" },
        status: "unpaid",
      },
    },
    id: "evt_w6_unpaid_1",
    type: "customer.subscription.updated",
  };
  // Fire 2 concurrent + 1 sequential duplicate unpaid webhook -> strictly 1 "Subscription unpaid" alert!
  const unpaidRace = await Promise.all([
    call(signStripe(unpaidEvent)),
    call(signStripe({ ...unpaidEvent, id: "evt_w6_unpaid_2" })),
  ]);
  assert.deepEqual(
    unpaidRace.map((r) => r.status),
    [200, 200],
  );
  assert.equal(
    (await call(signStripe({ ...unpaidEvent, id: "evt_w6_unpaid_3" }))).status,
    200,
  );
  assert.equal(webhookAlerts.length, 4);
  assert.equal(emailAlerts.length, 4);
  assert.equal(webhookAlerts[3]!["event"], "unpaid");
  assert.equal(webhookAlerts[3]!["store"], "stripe");
  assert.equal(webhookAlerts[3]!["plan"], "pro");
  assert.match(String(webhookAlerts[3]!["title"]), /Subscription unpaid/u);
  assert.match(String(emailAlerts[3]!["subject"]), /Subscription unpaid/u);
  assert.match(String(emailAlerts[3]!["text"]), /Event: unpaid/u);

  // --- 4. Repeated Google RTDN cancellation notifications (different messageIds + later EXPIRED) -> strictly 1 "Subscription canceled" alert! ---
  clockMs = START;
  const googleDevice = randomUUID();
  assert.equal(
    (
      await call(
        new Request("https://billing.teyrin.app/v1/store/google/verify", {
          body: JSON.stringify({
            accountSecret: ["google", "w6", "cancel", "secret0123456"].join(
              "-",
            ),
            deviceId: googleDevice,
            purchaseToken: "tok_g_w6_cancel",
          }),
          headers: { "Content-Type": "application/json" },
          method: "POST",
        }),
      )
    ).status,
    200,
  );
  assert.equal(webhookAlerts.length, 5);
  assert.equal(webhookAlerts[4]!["event"], "subscribed");

  googleState = "SUBSCRIPTION_STATE_CANCELED";
  const sendGoogleRtdn = (messageId: string, notificationType: number) =>
    call(
      new Request("https://billing.teyrin.app/v1/webhooks/google", {
        body: JSON.stringify(
          makeGooglePubSub(messageId, {
            packageName: "com.teyrin.companion",
            subscriptionNotification: {
              notificationType,
              purchaseToken: "tok_g_w6_cancel",
              subscriptionId: "com.teyrin.sub.plus.monthly",
            },
          }),
        ),
        headers: {
          "Content-Type": "application/json",
          "X-Teyrin-Webhook-Secret": googleWhSecret,
        },
        method: "POST",
      }),
    );

  // 2 concurrent + 1 sequential duplicate SUBSCRIPTION_CANCELED (type 3) with distinct Pub/Sub messageIds -> strictly 1 canceled alert!
  const gCancelRace = await Promise.all([
    sendGoogleRtdn("g-w6-cancel-msg-1", 3),
    sendGoogleRtdn("g-w6-cancel-msg-2", 3),
  ]);
  assert.deepEqual(
    gCancelRace.map((r) => r.status),
    [200, 200],
  );
  assert.equal((await sendGoogleRtdn("g-w6-cancel-msg-3", 3)).status, 200);
  assert.equal(webhookAlerts.length, 6);
  assert.equal(webhookAlerts[5]!["event"], "canceled");
  assert.equal(webhookAlerts[5]!["store"], "google");

  // Later at period end, Google sends SUBSCRIPTION_EXPIRED (type 13) for the same period -> 0 duplicate alerts!
  clockMs = googleExpiryMs + 1_000;
  googleState = "SUBSCRIPTION_STATE_EXPIRED";
  assert.equal((await sendGoogleRtdn("g-w6-expired-msg-1", 13)).status, 200);
  assert.equal(webhookAlerts.length, 6);

  // --- 5. Verify 90-day retention pruning in owner_alert_events ---
  const store = new BillingStore(sqlDb);
  const oldTime = START - 95 * DAY_MS;
  assert.equal(
    await store.claimOwnerAlertEvent("stale:dedup:key", oldTime),
    true,
  );
  assert.equal(
    await store.claimOwnerAlertEvent("fresh:dedup:key", START),
    true,
  );
  assert.equal(
    await store.claimOwnerAlertEvent("fresh:dedup:key", START + 1_000),
    false,
  );
  const staleRow = db
    .prepare("SELECT dedup_key FROM owner_alert_events WHERE dedup_key = ?")
    .get("stale:dedup:key");
  assert.equal(staleRow, undefined);

  // --- 6. Strict zero-PII audit across ALL delivered webhook and email alerts! ---
  const serialized = JSON.stringify({
    emails: emailAlerts,
    webhooks: webhookAlerts,
  });
  for (const forbidden of [
    "cus_w6_race_1",
    "sub_w6_race_1",
    "cus_w6_unpaid_1",
    "sub_w6_unpaid_1",
    "tok_g_w6_cancel",
    googleDevice,
    stripeSecret,
    stripeWhSecret,
    googleWhSecret,
    resendKey,
    "GPA.8800-1111-2222-00001",
  ]) {
    assert.equal(
      serialized.includes(forbidden),
      false,
      `PII or secret leaked into Wave 6 owner alert payload: ${forbidden}`,
    );
  }
});

test("Wave 7 Claude Smaller Point #5: cancel -> uncancel/restart -> second cancel in the same billing period sends a 2nd canceled alert across Stripe, Google Play, and Apple", async () => {
  let clockMs = START;
  const { privateKey } = generateKeyPairSync("ed25519");
  const appleChain = buildAppleChain(START);
  const googleRsa = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const { db, sqlDb } = sqliteDb();

  // Direct BillingStore.clearOwnerAlertEvent verification (including auto-migration safety).
  const directStore = new BillingStore(sqlDb);
  assert.equal(
    await directStore.claimOwnerAlertEvent("test:sub:canceled:100", START),
    true,
  );
  assert.equal(
    await directStore.claimOwnerAlertEvent(
      "test:sub:canceled:100",
      START + 100,
    ),
    false,
  );
  await directStore.clearOwnerAlertEvent("test:sub:canceled:100");
  assert.equal(
    await directStore.claimOwnerAlertEvent(
      "test:sub:canceled:100",
      START + 200,
    ),
    true,
  );

  // Async-yielding DB wrapper so concurrent webhook deliveries race genuinely.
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
  const asyncDb: SqlDatabase = {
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

  const stripeSecret = ["sk", "live", "w7recancel"].join("_");
  const stripeWhSecret = ["whsec", "live", "w7recancel"].join("_");
  const googleWhSecret = ["gwh", "live", "w7recancel"].join("_");
  const resendKey = ["resend", "live", "w7recancel"].join("_");
  const webhookUrl = "https://alerts.owner.example/w7-hook";

  const webhookAlerts: Record<string, unknown>[] = [];
  const emailAlerts: Record<string, unknown>[] = [];

  let googleState = "SUBSCRIPTION_STATE_ACTIVE";
  const periodEndMs = START + 30 * DAY_MS;

  const handler = createBillingHandler({
    database: asyncDb,
    fetcher: async (input, init) => {
      const url = String(input);
      if (url === webhookUrl) {
        webhookAlerts.push(
          JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
        );
        return new Response("ok", { status: 200 });
      }
      if (url === RESEND_EMAILS_URL) {
        emailAlerts.push(
          JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
        );
        return new Response(JSON.stringify({ id: "email_w7" }), {
          status: 200,
        });
      }
      if (url === "https://oauth2.googleapis.com/token") {
        return Response.json({
          access_token: ["oauth", "tok", "w7", "recancel"].join("-"),
        });
      }
      if (url.includes("/tokens/tok_g_w7_rc")) {
        return Response.json({
          acknowledgementState: "ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED",
          latestOrderId: "GPA.9700-1111-2222-00001",
          lineItems: [
            {
              expiryTime: new Date(periodEndMs).toISOString(),
              productId: "com.teyrin.sub.plus.monthly",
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
        allowSandbox: true,
        bundleId: "com.teyrin.companion",
        trustedRootFingerprints: [appleChain.rootFingerprint],
      },
      google: {
        allowSandbox: true,
        packageName: "com.teyrin.companion",
        serviceAccountEmail: "billing@teyrin.iam.gserviceaccount.com",
        serviceAccountPrivateKeyPem: googleRsa.privateKey.export({
          format: "pem",
          type: "pkcs8",
        }) as string,
        webhookSecret: googleWhSecret,
      },
    },
    now: () => clockMs,
    ownerAlerts: {
      email: "owner@teyrin.app",
      resendApiKey: resendKey,
      webhookUrl,
    },
    pricePlans: {
      price_plus: "professional",
      price_pro: "pro",
    },
    stripeSecretKey: stripeSecret,
    stripeWebhookSecret: stripeWhSecret,
    testMode: false,
  });

  const call = async (request: Request) => {
    const pending: Promise<unknown>[] = [];
    const response = await handler(request, (work) => {
      pending.push(work);
    });
    await Promise.all(pending);
    return response;
  };

  const signStripe = (body: unknown) => {
    const raw = JSON.stringify(body);
    const ts = Math.floor(clockMs / 1_000);
    const sig = createHmac("sha256", stripeWhSecret)
      .update(`${ts}.${raw}`)
      .digest("hex");
    return new Request("https://billing.teyrin.app/v1/webhooks/stripe", {
      body: raw,
      headers: {
        "Content-Type": "application/json",
        "Stripe-Signature": `t=${ts},v1=${sig}`,
      },
      method: "POST",
    });
  };

  const periodStartSec = Math.floor(START / 1_000);
  const periodEndSec = Math.floor(periodEndMs / 1_000);

  // --- 1. STRIPE A: 3 simultaneous cancel_at_period_end: true + later deleted (NO uncancel) -> strictly 1 canceled alert! ---
  assert.equal(
    (
      await call(
        signStripe({
          created: periodStartSec,
          data: {
            object: {
              cancel_at_period_end: false,
              canceled_at: null,
              customer: "cus_w7_no_uncancel",
              id: "sub_w7_no_uncancel",
              items: {
                data: [
                  {
                    current_period_end: periodEndSec,
                    current_period_start: periodStartSec,
                    price: { id: "price_plus" },
                    quantity: 1,
                  },
                ],
              },
              metadata: { teyrin_app: "teyrin" },
              status: "active",
            },
          },
          id: "evt_w7_nouncancel_created",
          type: "customer.subscription.created",
        }),
      )
    ).status,
    200,
  );
  assert.equal(webhookAlerts.length, 1);
  assert.equal(webhookAlerts[0]!["event"], "subscribed");

  clockMs = START + 2 * DAY_MS;
  const firstCancelSec = Math.floor(clockMs / 1_000);
  const stripeCancelBase = {
    created: firstCancelSec,
    data: {
      object: {
        cancel_at_period_end: true,
        canceled_at: firstCancelSec,
        customer: "cus_w7_no_uncancel",
        id: "sub_w7_no_uncancel",
        items: {
          data: [
            {
              current_period_end: periodEndSec,
              current_period_start: periodStartSec,
              price: { id: "price_plus" },
              quantity: 1,
            },
          ],
        },
        metadata: { teyrin_app: "teyrin" },
        status: "active",
      },
    },
    type: "customer.subscription.updated",
  };
  const concurrentCancels = await Promise.all([
    call(signStripe({ ...stripeCancelBase, id: "evt_w7_cc_1" })),
    call(signStripe({ ...stripeCancelBase, id: "evt_w7_cc_2" })),
    call(signStripe({ ...stripeCancelBase, id: "evt_w7_cc_3" })),
  ]);
  assert.deepEqual(
    concurrentCancels.map((r) => r.status),
    [200, 200, 200],
  );
  assert.equal(webhookAlerts.length, 2);
  assert.equal(webhookAlerts[1]!["event"], "canceled");

  // Out-of-order stale older active event (created < firstCancelSec) MUST NOT clear the cancel dedup key!
  assert.equal(
    (
      await call(
        signStripe({
          created: periodStartSec + 60,
          data: {
            object: {
              cancel_at_period_end: false,
              canceled_at: null,
              customer: "cus_w7_no_uncancel",
              id: "sub_w7_no_uncancel",
              items: {
                data: [
                  {
                    current_period_end: periodEndSec,
                    current_period_start: periodStartSec,
                    price: { id: "price_plus" },
                    quantity: 1,
                  },
                ],
              },
              metadata: { teyrin_app: "teyrin" },
              status: "active",
            },
          },
          id: "evt_w7_stale_active",
          type: "customer.subscription.updated",
        }),
      )
    ).status,
    200,
  );
  assert.equal(webhookAlerts.length, 2);

  // Period end customer.subscription.deleted (NO uncancel in between) -> 0 duplicate alerts!
  clockMs = periodEndMs;
  assert.equal(
    (
      await call(
        signStripe({
          created: periodEndSec,
          data: {
            object: {
              cancel_at_period_end: true,
              canceled_at: firstCancelSec,
              customer: "cus_w7_no_uncancel",
              ended_at: periodEndSec,
              id: "sub_w7_no_uncancel",
              items: {
                data: [
                  {
                    current_period_end: periodEndSec,
                    current_period_start: periodStartSec,
                    price: { id: "price_plus" },
                    quantity: 1,
                  },
                ],
              },
              metadata: { teyrin_app: "teyrin" },
              status: "canceled",
            },
          },
          id: "evt_w7_nouncancel_deleted",
          type: "customer.subscription.deleted",
        }),
      )
    ).status,
    200,
  );
  assert.equal(webhookAlerts.length, 2);

  // --- 2. STRIPE B: cancel (1st alert) -> uncancel (0 alerts) -> cancel AGAIN in same period (2nd alert!) -> deleted at period end (0 duplicates) ---
  clockMs = START;
  assert.equal(
    (
      await call(
        signStripe({
          created: periodStartSec,
          data: {
            object: {
              cancel_at_period_end: false,
              canceled_at: null,
              customer: "cus_w7_recancel",
              id: "sub_w7_recancel",
              items: {
                data: [
                  {
                    current_period_end: periodEndSec,
                    current_period_start: periodStartSec,
                    price: { id: "price_pro" },
                    quantity: 1,
                  },
                ],
              },
              metadata: { teyrin_app: "teyrin" },
              status: "active",
            },
          },
          id: "evt_w7_rc_created",
          type: "customer.subscription.created",
        }),
      )
    ).status,
    200,
  );
  assert.equal(webhookAlerts.length, 3);
  assert.equal(webhookAlerts[2]!["event"], "subscribed");

  // 1st cancel on Day 3 -> Alert #4 ("canceled")
  clockMs = START + 3 * DAY_MS;
  const rcCancel1Sec = Math.floor(clockMs / 1_000);
  assert.equal(
    (
      await call(
        signStripe({
          created: rcCancel1Sec,
          data: {
            object: {
              cancel_at_period_end: true,
              canceled_at: rcCancel1Sec,
              customer: "cus_w7_recancel",
              id: "sub_w7_recancel",
              items: {
                data: [
                  {
                    current_period_end: periodEndSec,
                    current_period_start: periodStartSec,
                    price: { id: "price_pro" },
                    quantity: 1,
                  },
                ],
              },
              metadata: { teyrin_app: "teyrin" },
              status: "active",
            },
          },
          id: "evt_w7_rc_cancel_1",
          type: "customer.subscription.updated",
        }),
      )
    ).status,
    200,
  );
  assert.equal(webhookAlerts.length, 4);
  assert.equal(webhookAlerts[3]!["event"], "canceled");
  assert.equal(webhookAlerts[3]!["store"], "stripe");
  assert.equal(webhookAlerts[3]!["plan"], "pro");

  // Uncancel on Day 6 (cancel_at_period_end: false) -> 0 alerts emitted!
  clockMs = START + 6 * DAY_MS;
  const rcUncancelSec = Math.floor(clockMs / 1_000);
  assert.equal(
    (
      await call(
        signStripe({
          created: rcUncancelSec,
          data: {
            object: {
              cancel_at_period_end: false,
              canceled_at: null,
              customer: "cus_w7_recancel",
              id: "sub_w7_recancel",
              items: {
                data: [
                  {
                    current_period_end: periodEndSec,
                    current_period_start: periodStartSec,
                    price: { id: "price_pro" },
                    quantity: 1,
                  },
                ],
              },
              metadata: { teyrin_app: "teyrin" },
              status: "active",
            },
          },
          id: "evt_w7_rc_uncancel",
          type: "customer.subscription.updated",
        }),
      )
    ).status,
    200,
  );
  assert.equal(webhookAlerts.length, 4);

  // 2nd cancel on Day 10 in the SAME billing period (3 concurrent deliveries) -> sends strictly 1 NEW (2nd!) "Subscription canceled" alert!
  clockMs = START + 10 * DAY_MS;
  const rcCancel2Sec = Math.floor(clockMs / 1_000);
  const rcCancel2Base = {
    created: rcCancel2Sec,
    data: {
      object: {
        cancel_at_period_end: true,
        canceled_at: rcCancel2Sec,
        customer: "cus_w7_recancel",
        id: "sub_w7_recancel",
        items: {
          data: [
            {
              current_period_end: periodEndSec,
              current_period_start: periodStartSec,
              price: { id: "price_pro" },
              quantity: 1,
            },
          ],
        },
        metadata: { teyrin_app: "teyrin" },
        status: "active",
      },
    },
    type: "customer.subscription.updated",
  };
  await Promise.all([
    call(signStripe({ ...rcCancel2Base, id: "evt_w7_rc_cancel_2a" })),
    call(signStripe({ ...rcCancel2Base, id: "evt_w7_rc_cancel_2b" })),
    call(signStripe({ ...rcCancel2Base, id: "evt_w7_rc_cancel_2c" })),
  ]);
  assert.equal(webhookAlerts.length, 5);
  assert.equal(emailAlerts.length, 5);
  assert.equal(webhookAlerts[4]!["event"], "canceled");
  assert.equal(webhookAlerts[4]!["store"], "stripe");
  assert.equal(webhookAlerts[4]!["plan"], "pro");
  assert.match(String(webhookAlerts[4]!["title"]), /Subscription canceled/u);

  // Period end customer.subscription.deleted after 2nd cancel -> 0 duplicate alerts!
  clockMs = periodEndMs;
  assert.equal(
    (
      await call(
        signStripe({
          created: periodEndSec,
          data: {
            object: {
              cancel_at_period_end: true,
              canceled_at: rcCancel2Sec,
              customer: "cus_w7_recancel",
              ended_at: periodEndSec,
              id: "sub_w7_recancel",
              items: {
                data: [
                  {
                    current_period_end: periodEndSec,
                    current_period_start: periodStartSec,
                    price: { id: "price_pro" },
                    quantity: 1,
                  },
                ],
              },
              metadata: { teyrin_app: "teyrin" },
              status: "canceled",
            },
          },
          id: "evt_w7_rc_deleted_end",
          type: "customer.subscription.deleted",
        }),
      )
    ).status,
    200,
  );
  assert.equal(webhookAlerts.length, 5);

  // --- 3. GOOGLE PLAY: cancel (type 3 -> 1st alert) -> restart (type 7 -> 0 alerts) -> cancel AGAIN (type 3 -> 2nd alert) -> expired (type 13 -> 0 duplicates) ---
  clockMs = START;
  googleState = "SUBSCRIPTION_STATE_ACTIVE";
  const googleDevice = randomUUID();
  assert.equal(
    (
      await call(
        new Request("https://billing.teyrin.app/v1/store/google/verify", {
          body: JSON.stringify({
            accountSecret: ["google", "w7", "recancel", "secret01234"].join(
              "-",
            ),
            deviceId: googleDevice,
            purchaseToken: "tok_g_w7_rc",
          }),
          headers: { "Content-Type": "application/json" },
          method: "POST",
        }),
      )
    ).status,
    200,
  );
  assert.equal(webhookAlerts.length, 6);
  assert.equal(webhookAlerts[5]!["event"], "subscribed");

  const sendGoogleRtdn = (messageId: string, notificationType: number) =>
    call(
      new Request("https://billing.teyrin.app/v1/webhooks/google", {
        body: JSON.stringify(
          makeGooglePubSub(messageId, {
            packageName: "com.teyrin.companion",
            subscriptionNotification: {
              notificationType,
              purchaseToken: "tok_g_w7_rc",
              subscriptionId: "com.teyrin.sub.plus.monthly",
            },
          }),
        ),
        headers: {
          "Content-Type": "application/json",
          "X-Teyrin-Webhook-Secret": googleWhSecret,
        },
        method: "POST",
      }),
    );

  // 1st Google cancel (SUBSCRIPTION_CANCELED = 3) -> 1st Google canceled alert
  clockMs = START + 2 * DAY_MS;
  googleState = "SUBSCRIPTION_STATE_CANCELED";
  assert.equal((await sendGoogleRtdn("g-w7-cancel-1", 3)).status, 200);
  assert.equal(webhookAlerts.length, 7);
  assert.equal(webhookAlerts[6]!["event"], "canceled");
  assert.equal(webhookAlerts[6]!["store"], "google");

  // Google restart (SUBSCRIPTION_RESTARTED = 7, SUBSCRIPTION_STATE_ACTIVE) -> 0 alerts
  clockMs = START + 5 * DAY_MS;
  googleState = "SUBSCRIPTION_STATE_ACTIVE";
  assert.equal((await sendGoogleRtdn("g-w7-restart-1", 7)).status, 200);
  assert.equal(webhookAlerts.length, 7);

  // 2nd Google cancel in the SAME billing period -> 2nd Google canceled alert!
  clockMs = START + 9 * DAY_MS;
  googleState = "SUBSCRIPTION_STATE_CANCELED";
  assert.equal((await sendGoogleRtdn("g-w7-cancel-2", 3)).status, 200);
  assert.equal(webhookAlerts.length, 8);
  assert.equal(webhookAlerts[7]!["event"], "canceled");
  assert.equal(webhookAlerts[7]!["store"], "google");

  // Period end SUBSCRIPTION_EXPIRED (13) without another restart -> 0 duplicate alerts!
  clockMs = periodEndMs + 1_000;
  googleState = "SUBSCRIPTION_STATE_EXPIRED";
  assert.equal((await sendGoogleRtdn("g-w7-expired-end", 13)).status, 200);
  assert.equal(webhookAlerts.length, 8);

  // --- 4. APPLE APP STORE: DID_CHANGE_RENEWAL_STATUS AUTO_RENEW_DISABLED (1st alert) -> AUTO_RENEW_ENABLED (0 alerts) -> AUTO_RENEW_DISABLED (2nd alert) -> EXPIRED (0 duplicates) ---
  clockMs = START;
  const appleDevice = randomUUID();
  const makeAppleTx = (signedDateMs: number) =>
    signAppleJws(appleChain.leaf.privateKey, appleChain.x5cDers, {
      bundleId: "com.teyrin.companion",
      environment: "Production",
      expiresDate: periodEndMs,
      originalTransactionId: "9700901",
      productId: "com.teyrin.sub.plus.monthly",
      purchaseDate: START - 5_000,
      signedDate: signedDateMs,
      transactionId: "9700901",
    });
  const sendAppleNotif = (
    uuid: string,
    notificationType: string,
    subtype?: string,
  ) =>
    call(
      new Request("https://billing.teyrin.app/v1/webhooks/apple", {
        body: JSON.stringify({
          signedPayload: signAppleJws(
            appleChain.leaf.privateKey,
            appleChain.x5cDers,
            {
              data: {
                bundleId: "com.teyrin.companion",
                environment: "Production",
                signedTransactionInfo: makeAppleTx(clockMs),
              },
              notificationType,
              notificationUUID: uuid,
              signedDate: clockMs,
              ...(subtype ? { subtype } : {}),
            },
          ),
        }),
        headers: { "Content-Type": "application/json" },
        method: "POST",
      }),
    );

  assert.equal(
    (
      await call(
        new Request("https://billing.teyrin.app/v1/store/apple/verify", {
          body: JSON.stringify({
            accountSecret: ["apple", "w7", "recancel", "secret012345"].join(
              "-",
            ),
            deviceId: appleDevice,
            signedTransactionInfo: makeAppleTx(START - 1_000),
          }),
          headers: { "Content-Type": "application/json" },
          method: "POST",
        }),
      )
    ).status,
    200,
  );
  assert.equal(webhookAlerts.length, 9);
  assert.equal(webhookAlerts[8]!["event"], "subscribed");

  clockMs = START + 2 * DAY_MS;
  assert.equal(
    (
      await sendAppleNotif(
        "apple-w7-cancel-1",
        "DID_CHANGE_RENEWAL_STATUS",
        "AUTO_RENEW_DISABLED",
      )
    ).status,
    200,
  );
  assert.equal(webhookAlerts.length, 10);
  assert.equal(webhookAlerts[9]!["event"], "canceled");
  assert.equal(webhookAlerts[9]!["store"], "apple");

  clockMs = START + 4 * DAY_MS;
  assert.equal(
    (
      await sendAppleNotif(
        "apple-w7-reenable-1",
        "DID_CHANGE_RENEWAL_STATUS",
        "AUTO_RENEW_ENABLED",
      )
    ).status,
    200,
  );
  assert.equal(webhookAlerts.length, 10);

  clockMs = START + 8 * DAY_MS;
  assert.equal(
    (
      await sendAppleNotif(
        "apple-w7-cancel-2",
        "DID_CHANGE_RENEWAL_STATUS",
        "AUTO_RENEW_DISABLED",
      )
    ).status,
    200,
  );
  assert.equal(webhookAlerts.length, 11);
  assert.equal(webhookAlerts[10]!["event"], "canceled");
  assert.equal(webhookAlerts[10]!["store"], "apple");

  clockMs = periodEndMs + 1_000;
  assert.equal(
    (await sendAppleNotif("apple-w7-expired", "EXPIRED")).status,
    200,
  );
  assert.equal(webhookAlerts.length, 11);

  // Strict zero-PII audit across all Wave 7 alerts!
  const serialized = JSON.stringify({
    emails: emailAlerts,
    webhooks: webhookAlerts,
  });
  for (const forbidden of [
    "cus_w7_no_uncancel",
    "sub_w7_no_uncancel",
    "cus_w7_recancel",
    "sub_w7_recancel",
    "tok_g_w7_rc",
    "9700901",
    googleDevice,
    appleDevice,
    stripeSecret,
    stripeWhSecret,
    googleWhSecret,
    resendKey,
  ]) {
    assert.equal(
      serialized.includes(forbidden),
      false,
      `PII or secret leaked into Wave 7 owner alert payload: ${forbidden}`,
    );
  }
});
