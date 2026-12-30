import assert from "node:assert/strict";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import {
  signFreePass,
  signLicence,
  type PaidPlanIdV1,
} from "@teyrin/licensing";

import {
  billingOptionsFrom,
  createBillingHandler,
  type BillingOptions,
} from "./index.js";
import {
  computeSpeechCostMicroUsd,
  computeTranscriptionCostMicroUsd,
  containsSensitiveSecret,
  DEEPINFRA_IMAGES_URL,
  DEEPINFRA_SPEECH_URL,
  DEEPINFRA_TRANSCRIPTIONS_URL,
  IMAGE_ASPECT_RATIOS,
  IMAGE_HOURLY_RATE_LIMIT,
  MAX_AUDIO_DECODED_BYTES,
  type ImageAspectRatioV1,
} from "./media.js";
import { SANDBOX_STORE_ALLOWANCE_MICRO_USD } from "./mobile-stores.js";
import { DAY_MS } from "./models.js";
import { BillingStore, type SqlDatabase, type SqlStatement } from "./store.js";

const START = Date.UTC(2026, 11, 29, 10, 0, 0);
const PAID_THROUGH = START + 30 * DAY_MS;
const { privateKey } = generateKeyPairSync("ed25519");

// Tiny valid 1x1 PNG header bytes (base64) for upstream mock responses.
const SAMPLE_PNG_BYTES = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
]);
const SAMPLE_PNG_B64 = SAMPLE_PNG_BYTES.toString("base64");
const SAMPLE_JPEG_B64 = Buffer.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10,
]).toString("base64");
const SAMPLE_MP3_BYTES = new Uint8Array([0x49, 0x44, 0x33, 0x03, 0x00, 0x00]);
const SAMPLE_WAV_BYTES = new Uint8Array([
  0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x41, 0x56, 0x45,
]);
const SAMPLE_AUDIO_B64 = Buffer.from("synthetic-audio-bytes-1234").toString(
  "base64",
);
const TEST_DEEPINFRA_KEY = ["di", "media", "unit"].join("_");

function createTestDatabase(): {
  readonly raw: DatabaseSync;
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
  let batchQueue: Promise<unknown> = Promise.resolve();
  const sqlDb: SqlDatabase = {
    batch: (statements) => {
      const run = async () => {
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
      };
      const next = batchQueue.then(run, run);
      batchQueue = next.catch(() => undefined);
      return next;
    },
    prepare: (sql) => statement(sql, []),
  };
  return { raw: db, sqlDb };
}

interface TestHarnessOptions {
  readonly allowanceMicroUsd?: number | null;
  readonly customerId?: string;
  readonly fetcher?: typeof fetch;
  readonly includeDeepInfraKey?: boolean;
  readonly isTooBusy?: (key: string) => Promise<boolean>;
  readonly paidThrough?: number;
  readonly plan?: PaidPlanIdV1 | "free";
  readonly status?: string;
  readonly subscriptionId?: string;
}

function setUpMedia(opts: TestHarnessOptions = {}) {
  const { raw, sqlDb } = createTestDatabase();
  const clock = { now: START };
  const subscriptionId = opts.subscriptionId ?? "sub_media_1";
  const customerId = opts.customerId ?? "cus_media_1";
  const plan = opts.plan ?? "pro";
  const status = opts.status ?? "active";
  const paidThrough = opts.paidThrough ?? PAID_THROUGH;
  const allowanceMicroUsd =
    opts.allowanceMicroUsd === undefined ? null : opts.allowanceMicroUsd;
  const deviceId = randomUUID();

  raw
    .prepare(
      `INSERT INTO subscriptions
         (id, claim_hash, customer_id, plan, seats, status, paid_through, event_at, cycle_anchor, allowance_micro_usd)
       VALUES (?, NULL, ?, ?, 1, ?, ?, ?, ?, ?)`,
    )
    .run(
      subscriptionId,
      customerId,
      plan,
      status,
      paidThrough,
      new Date(START).toISOString(),
      START,
      allowanceMicroUsd,
    );
  raw
    .prepare(
      "INSERT INTO devices (subscription_id, device_id, added_at, device_kind) VALUES (?, ?, ?, 'mobile')",
    )
    .run(subscriptionId, deviceId, START);

  const calls: {
    readonly body: unknown;
    readonly headers: Record<string, string>;
    readonly method: string;
    readonly url: string;
  }[] = [];

  const defaultFetcher: typeof fetch = async (input, init) => {
    const url = String(input);
    const headers: Record<string, string> = {};
    if (init?.headers) {
      new Headers(init.headers).forEach((v, k) => {
        headers[k.toLowerCase()] = v;
      });
    }
    calls.push({
      body: init?.body,
      headers,
      method: init?.method ?? "GET",
      url,
    });
    if (url === DEEPINFRA_IMAGES_URL) {
      return new Response(
        JSON.stringify({
          created: Math.floor(clock.now / 1000),
          data: [{ b64_json: SAMPLE_PNG_B64 }],
        }),
        { headers: { "Content-Type": "application/json" }, status: 200 },
      );
    }
    if (url === DEEPINFRA_SPEECH_URL) {
      const parsed = JSON.parse(String(init?.body ?? "{}")) as {
        response_format?: string;
      };
      const isWav = parsed.response_format === "wav";
      return new Response(isWav ? SAMPLE_WAV_BYTES : SAMPLE_MP3_BYTES, {
        headers: {
          "Content-Type": isWav ? "audio/wav" : "audio/mpeg",
        },
        status: 200,
      });
    }
    if (url === DEEPINFRA_TRANSCRIPTIONS_URL) {
      return new Response(
        JSON.stringify({
          duration: 45,
          language: "en",
          text: "Good morning from Durham.",
        }),
        { headers: { "Content-Type": "application/json" }, status: 200 },
      );
    }
    return new Response("not found", { status: 404 });
  };

  const handlerOptions: BillingOptions = {
    database: sqlDb,
    fetcher: opts.fetcher ?? defaultFetcher,
    ...(opts.isTooBusy ? { isTooBusy: opts.isTooBusy } : {}),
    licencePrivateKey: privateKey,
    now: () => clock.now,
    pricePlans: {},
    stripeSecretKey: ["sk", "test", "media"].join("_"),
    stripeWebhookSecret: ["whsec", "media"].join("_"),
    ...(opts.includeDeepInfraKey === false
      ? {}
      : {
          suppliers: {
            deepinfra: { apiKey: TEST_DEEPINFRA_KEY },
            order: ["deepinfra"],
            preferred: "deepinfra",
          },
        }),
    testMode: true,
  };

  const handle = createBillingHandler(handlerOptions);

  const licencePlan: PaidPlanIdV1 = plan === "free" ? "pro" : plan;
  const licence = signLicence(
    {
      deviceId,
      expiresAt: START + 30 * DAY_MS,
      issuedAt: START,
      paidThrough,
      plan: licencePlan,
      seats: 1,
      subscriptionId,
      v: 1,
    },
    privateKey,
  );
  const freePass = signFreePass(
    {
      deviceId: randomUUID(),
      expiresAt: START + 7 * DAY_MS,
      issuedAt: START,
      v: 1,
    },
    privateKey,
  );

  const spentMicroUsd = (): number => {
    const row = raw
      .prepare(
        "SELECT COALESCE(SUM(used), 0) AS total FROM model_spending WHERE subscription_id = ?",
      )
      .get(subscriptionId) as { total: number } | undefined;
    return row?.total ?? 0;
  };
  const openReservations = (): number => {
    const row = raw
      .prepare(
        "SELECT COUNT(*) AS count FROM model_reservations WHERE subscription_id = ?",
      )
      .get(subscriptionId) as { count: number } | undefined;
    return row?.count ?? 0;
  };

  return {
    calls,
    clock,
    deviceId,
    freePass,
    handle,
    licence,
    openReservations,
    raw,
    spentMicroUsd,
    store: new BillingStore(sqlDb),
    subscriptionId,
  };
}

test("POST /v1/images happy path: FLUX schnell & dev, aspect ratios, Bearer & body licence, and immediate usage metering", async () => {
  const { calls, handle, licence, openReservations, spentMicroUsd } =
    setUpMedia();

  // 1. Default flux-schnell + 1:1 via Authorization Bearer header
  const res1 = await handle(
    new Request("https://billing.teyrin.app/v1/images", {
      body: JSON.stringify({
        prompt: "  A watercolour painting of Bamburgh Castle at sunrise  ",
      }),
      headers: {
        Authorization: `Bearer ${licence}`,
        "Content-Type": "application/json",
      },
      method: "POST",
    }),
  );
  assert.equal(res1.status, 200);
  assert.equal(res1.headers.get("Cache-Control"), "no-store");
  const body1 = (await res1.json()) as {
    height: number;
    id: string;
    imageBase64: string;
    mimeType: string;
    model: string;
    ok: boolean;
    usage: { costMicroUsd: number };
    width: number;
  };
  assert.equal(body1.ok, true);
  assert.match(body1.id, /^img_[0-9a-f]{24}$/u);
  assert.equal(body1.model, "flux-schnell");
  assert.equal(body1.mimeType, "image/png");
  assert.equal(body1.imageBase64, SAMPLE_PNG_B64);
  assert.equal(body1.width, 1024);
  assert.equal(body1.height, 1024);
  assert.equal(body1.usage.costMicroUsd, 3_000);
  assert.equal(spentMicroUsd(), 3_000);
  assert.equal(openReservations(), 0);

  // Verify exact DeepInfra payload
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.url, DEEPINFRA_IMAGES_URL);
  assert.equal(
    calls[0]!.headers["authorization"],
    `Bearer ${TEST_DEEPINFRA_KEY}`,
  );
  const sent1 = JSON.parse(String(calls[0]!.body)) as Record<string, unknown>;
  assert.equal(sent1["model"], "black-forest-labs/FLUX-1-schnell");
  assert.equal(
    sent1["prompt"],
    "A watercolour painting of Bamburgh Castle at sunrise",
  );
  assert.equal(sent1["width"], 1024);
  assert.equal(sent1["height"], 1024);
  assert.equal(sent1["size"], "1024x1024");
  assert.equal(sent1["response_format"], "b64_json");

  // 2. flux-dev + 16:9 via JSON body licence (no Authorization header)
  const res2 = await handle(
    new Request("https://billing.teyrin.app/v1/images", {
      body: JSON.stringify({
        aspectRatio: "16:9",
        licence,
        model: "flux-dev",
        prompt: "A wide landscape of the Northumberland coast",
      }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    }),
  );
  assert.equal(res2.status, 200);
  const body2 = (await res2.json()) as {
    height: number;
    model: string;
    ok: boolean;
    usage: { costMicroUsd: number };
    width: number;
  };
  assert.equal(body2.ok, true);
  assert.equal(body2.model, "flux-dev");
  assert.equal(body2.width, 1344);
  assert.equal(body2.height, 768);
  assert.equal(body2.usage.costMicroUsd, 25_000);
  assert.equal(spentMicroUsd(), 28_000);

  const sent2 = JSON.parse(String(calls[1]!.body)) as Record<string, unknown>;
  assert.equal(sent2["model"], "black-forest-labs/FLUX-1-dev");
  assert.equal(sent2["width"], 1344);
  assert.equal(sent2["height"], 768);
  assert.equal(sent2["size"], "1344x768");

  // 3. Check all remaining aspect ratios (4:3, 3:4, 9:16)
  for (const ratio of ["4:3", "3:4", "9:16"] as readonly ImageAspectRatioV1[]) {
    const res = await handle(
      new Request("https://billing.teyrin.app/v1/images", {
        body: JSON.stringify({
          aspectRatio: ratio,
          prompt: `Aspect test ${ratio}`,
        }),
        headers: {
          Authorization: `Bearer ${licence}`,
          "Content-Type": "application/json",
        },
        method: "POST",
      }),
    );
    assert.equal(res.status, 200);
    const json = (await res.json()) as { height: number; width: number };
    assert.equal(json.width, IMAGE_ASPECT_RATIOS[ratio].width);
    assert.equal(json.height, IMAGE_ASPECT_RATIOS[ratio].height);
  }

  // 4. Verify POST /v1/usage immediately reflects the metered image spend
  const usageRes = await handle(
    new Request("https://billing.teyrin.app/v1/usage", {
      body: JSON.stringify({ licence }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    }),
  );
  assert.equal(usageRes.status, 200);
  const usage = (await usageRes.json()) as {
    monthly: { settledMicroUsd: number };
  };
  assert.equal(usage.monthly.settledMicroUsd, 28_000 + 3 * 3_000);
});

test("POST /v1/images detects JPEG mimeType from upstream base64 magic bytes", async () => {
  const { handle, licence } = setUpMedia({
    fetcher: async () =>
      new Response(JSON.stringify({ data: [{ b64_json: SAMPLE_JPEG_B64 }] }), {
        headers: { "Content-Type": "application/json" },
        status: 200,
      }),
  });
  const res = await handle(
    new Request("https://billing.teyrin.app/v1/images", {
      body: JSON.stringify({ prompt: "A cosy Yorkshire cottage in winter" }),
      headers: {
        Authorization: `Bearer ${licence}`,
        "Content-Type": "application/json",
      },
      method: "POST",
    }),
  );
  assert.equal(res.status, 200);
  const json = (await res.json()) as { imageBase64: string; mimeType: string };
  assert.equal(json.mimeType, "image/jpeg");
  assert.equal(json.imageBase64, SAMPLE_JPEG_B64);
});

test("Free-tier gating rejects FreePass, cloud_sync, and free rows with exact 403 and zero upstream calls", async () => {
  // 1. Active FreePass on all three media endpoints
  const h1 = setUpMedia();
  const imgFreePass = await h1.handle(
    new Request("https://billing.teyrin.app/v1/images", {
      body: JSON.stringify({ prompt: "A Robin on a fence post" }),
      headers: {
        Authorization: `Bearer ${h1.freePass}`,
        "Content-Type": "application/json",
      },
      method: "POST",
    }),
  );
  assert.equal(imgFreePass.status, 403);
  assert.deepEqual(await imgFreePass.json(), {
    error: "image_generation_requires_paid_plan",
    message:
      "Image generation is included on Teyrin Plus, Pro, and Business plans.",
  });

  const ttsFreePass = await h1.handle(
    new Request("https://billing.teyrin.app/v1/audio/speech", {
      body: JSON.stringify({ text: "Hello from free tier" }),
      headers: {
        Authorization: `Bearer ${h1.freePass}`,
        "Content-Type": "application/json",
      },
      method: "POST",
    }),
  );
  assert.equal(ttsFreePass.status, 403);
  const ttsFreeBody = (await ttsFreePass.json()) as {
    error: string;
    message: string;
  };
  assert.equal(ttsFreeBody.error, "neural_voice_requires_paid_plan");
  assert.ok(ttsFreeBody.message.length > 0);

  const sttFreePass = await h1.handle(
    new Request("https://billing.teyrin.app/v1/audio/transcriptions", {
      body: JSON.stringify({
        audioBase64: SAMPLE_AUDIO_B64,
        mimeType: "audio/mpeg",
      }),
      headers: {
        Authorization: `Bearer ${h1.freePass}`,
        "Content-Type": "application/json",
      },
      method: "POST",
    }),
  );
  assert.equal(sttFreePass.status, 403);
  const sttFreeBody = (await sttFreePass.json()) as { error: string };
  assert.equal(sttFreeBody.error, "neural_voice_requires_paid_plan");
  assert.equal(h1.calls.length, 0);

  // 2. cloud_sync (sync-only, zero AI allowance) rejected with 403
  const hSync = setUpMedia({ plan: "cloud_sync" });
  const syncImg = await hSync.handle(
    new Request("https://billing.teyrin.app/v1/images", {
      body: JSON.stringify({ prompt: "A cloud over Edinburgh" }),
      headers: {
        Authorization: `Bearer ${hSync.licence}`,
        "Content-Type": "application/json",
      },
      method: "POST",
    }),
  );
  assert.equal(syncImg.status, 403);
  assert.equal(
    ((await syncImg.json()) as { error: string }).error,
    "image_generation_requires_paid_plan",
  );
  assert.equal(hSync.calls.length, 0);

  // 3. Explicit "free" plan row in DB rejected with 403
  const hFreeRow = setUpMedia({ plan: "free" });
  const freeRowImg = await hFreeRow.handle(
    new Request("https://billing.teyrin.app/v1/images", {
      body: JSON.stringify({ prompt: "A free tier attempt" }),
      headers: {
        Authorization: `Bearer ${hFreeRow.licence}`,
        "Content-Type": "application/json",
      },
      method: "POST",
    }),
  );
  assert.equal(freeRowImg.status, 403);
  assert.equal(
    ((await freeRowImg.json()) as { error: string }).error,
    "image_generation_requires_paid_plan",
  );
  assert.equal(hFreeRow.calls.length, 0);
});

test("Licence signature, expiry, revocation, status (on_hold/paused/canceled/expired), and grace period are enforced", async () => {
  // 1. Missing and malformed auth -> 401
  const h = setUpMedia();
  const noAuth = await h.handle(
    new Request("https://billing.teyrin.app/v1/images", {
      body: JSON.stringify({ prompt: "No auth" }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    }),
  );
  assert.equal(noAuth.status, 401);

  const badSig = await h.handle(
    new Request("https://billing.teyrin.app/v1/images", {
      body: JSON.stringify({ prompt: "Bad signature" }),
      headers: {
        Authorization: "Bearer teyrin1.invalid.signature",
        "Content-Type": "application/json",
      },
      method: "POST",
    }),
  );
  assert.equal(badSig.status, 401);

  // 2. Expired licence token -> 401 licence_expired
  const expiredLicence = signLicence(
    {
      deviceId: h.deviceId,
      expiresAt: START - 1_000,
      issuedAt: START - 2 * DAY_MS,
      paidThrough: PAID_THROUGH,
      plan: "pro",
      seats: 1,
      subscriptionId: h.subscriptionId,
      v: 1,
    },
    privateKey,
  );
  const expRes = await h.handle(
    new Request("https://billing.teyrin.app/v1/images", {
      body: JSON.stringify({ prompt: "Expired licence" }),
      headers: {
        Authorization: `Bearer ${expiredLicence}`,
        "Content-Type": "application/json",
      },
      method: "POST",
    }),
  );
  assert.equal(expRes.status, 401);
  assert.equal(
    ((await expRes.json()) as { error: string }).error,
    "licence_expired",
  );

  // 3. Revoked in revoked_subscriptions (even if subscription row is still active) -> 403
  h.raw
    .prepare(
      "INSERT INTO revoked_subscriptions (subscription_id, revoked_through, reason, revoked_at) VALUES (?, ?, 'chargeback', ?)",
    )
    .run(h.subscriptionId, PAID_THROUGH, START);
  const revRes = await h.handle(
    new Request("https://billing.teyrin.app/v1/images", {
      body: JSON.stringify({ prompt: "Revoked subscription" }),
      headers: {
        Authorization: `Bearer ${h.licence}`,
        "Content-Type": "application/json",
      },
      method: "POST",
    }),
  );
  assert.equal(revRes.status, 403);
  assert.equal(
    ((await revRes.json()) as { error: string }).error,
    "subscription_revoked",
  );
  assert.equal(h.calls.length, 0);

  // 4. Denied subscription statuses: on_hold, paused, canceled, expired -> 410
  for (const deniedStatus of ["on_hold", "paused", "canceled", "expired"]) {
    const sub = setUpMedia({ status: deniedStatus });
    const res = await sub.handle(
      new Request("https://billing.teyrin.app/v1/images", {
        body: JSON.stringify({ prompt: `Status ${deniedStatus}` }),
        headers: {
          Authorization: `Bearer ${sub.licence}`,
          "Content-Type": "application/json",
        },
        method: "POST",
      }),
    );
    assert.equal(res.status, 410, `Status ${deniedStatus} must be denied`);
    assert.equal(
      ((await res.json()) as { error: string }).error,
      "subscription_ended",
    );
    assert.equal(sub.calls.length, 0);
  }

  // 5. Grace status (past_due within 14 days of paid_through) -> allowed; after 14 days -> denied
  const grace = setUpMedia({
    paidThrough: START - 2 * DAY_MS,
    status: "past_due",
  });
  const inGraceRes = await grace.handle(
    new Request("https://billing.teyrin.app/v1/images", {
      body: JSON.stringify({ prompt: "Grace period image" }),
      headers: {
        Authorization: `Bearer ${grace.licence}`,
        "Content-Type": "application/json",
      },
      method: "POST",
    }),
  );
  assert.equal(inGraceRes.status, 200);
  grace.clock.now = START + 13 * DAY_MS; // 15 days after paid_through (> 14d grace)
  const afterGraceRes = await grace.handle(
    new Request("https://billing.teyrin.app/v1/images", {
      body: JSON.stringify({ prompt: "Past grace period" }),
      headers: {
        Authorization: `Bearer ${grace.licence}`,
        "Content-Type": "application/json",
      },
      method: "POST",
    }),
  );
  assert.equal(afterGraceRes.status, 410);
});

test("Secret scanner blocks private keys, API keys, tokens, and credentials on images & speech with 400 secret_blocked", async () => {
  const { calls, handle, licence } = setUpMedia();

  // Construct synthetic secret-shaped fixtures dynamically so scan:secrets stays clean.
  const syntheticSecrets = [
    ["-----BEGIN", "RSA PRIVATE", "KEY-----"].join(" "),
    ["sk", "live", "a".repeat(24)].join("_"),
    ["sk", "ant", "b".repeat(24)].join("-"),
    ["ghp", "C".repeat(24)].join("_"),
    ["AKIA", "0123456789ABCDEF"].join(""),
    [
      "eyJhbGciOiJIUzI1NiJ9",
      "eyJzdWIiOiIxMjM0NTY3In0",
      "SflKxwRJSMeKKF2QT4",
    ].join("."),
    `${["api", "key"].join("_")}=${"z".repeat(18)}`,
    `Bearer ${"m".repeat(24)}`,
    `postgres://admin:${"p".repeat(10)}@db.example.com/app`,
  ];

  for (const synthetic of syntheticSecrets) {
    assert.equal(
      containsSensitiveSecret(synthetic),
      true,
      "Secret helper must detect synthetic secret",
    );
    const imgRes = await handle(
      new Request("https://billing.teyrin.app/v1/images", {
        body: JSON.stringify({
          prompt: `Draw a poster containing ${synthetic}`,
        }),
        headers: {
          Authorization: `Bearer ${licence}`,
          "Content-Type": "application/json",
        },
        method: "POST",
      }),
    );
    assert.equal(imgRes.status, 400);
    assert.equal(
      ((await imgRes.json()) as { error: string }).error,
      "secret_blocked",
    );

    const ttsRes = await handle(
      new Request("https://billing.teyrin.app/v1/audio/speech", {
        body: JSON.stringify({ text: `Read aloud ${synthetic}` }),
        headers: {
          Authorization: `Bearer ${licence}`,
          "Content-Type": "application/json",
        },
        method: "POST",
      }),
    );
    assert.equal(ttsRes.status, 400);
    assert.equal(
      ((await ttsRes.json()) as { error: string }).error,
      "secret_blocked",
    );
  }
  assert.equal(
    calls.length,
    0,
    "Secret-blocked inputs must never reach upstream",
  );

  // Benign creative prompt mentioning ordinary words ("secret", "key", "token") MUST succeed.
  const benignRes = await handle(
    new Request("https://billing.teyrin.app/v1/images", {
      body: JSON.stringify({
        prompt:
          "An oil painting of a secret garden with a brass key and a wooden museum token",
      }),
      headers: {
        Authorization: `Bearer ${licence}`,
        "Content-Type": "application/json",
      },
      method: "POST",
    }),
  );
  assert.equal(benignRes.status, 200);
  assert.equal(calls.length, 1);
});

test("POST /v1/images enforces validation, 30 images/hour rate limit, allowance 402, and sandbox $0.25 cap", async () => {
  // 1. Prompt length / model / aspectRatio validation
  const hVal = setUpMedia();
  for (const badBody of [
    { prompt: "   " },
    { prompt: "a".repeat(2_001) },
    { aspectRatio: "21:9", prompt: "valid" },
    { model: "midjourney-v9", prompt: "valid" },
  ]) {
    const res = await hVal.handle(
      new Request("https://billing.teyrin.app/v1/images", {
        body: JSON.stringify(badBody),
        headers: {
          Authorization: `Bearer ${hVal.licence}`,
          "Content-Type": "application/json",
        },
        method: "POST",
      }),
    );
    assert.equal(res.status, 400);
  }
  assert.equal(hVal.calls.length, 0);

  // 2. Per-subscription rate limit: 30 images/hour succeed, #31 returns 429 rate_limited, next hour resets
  const hRate = setUpMedia();
  for (let i = 0; i < IMAGE_HOURLY_RATE_LIMIT; i += 1) {
    const res = await hRate.handle(
      new Request("https://billing.teyrin.app/v1/images", {
        body: JSON.stringify({ prompt: `Image ${i + 1}` }),
        headers: {
          Authorization: `Bearer ${hRate.licence}`,
          "Content-Type": "application/json",
        },
        method: "POST",
      }),
    );
    assert.equal(res.status, 200, `Image #${i + 1} should succeed`);
  }
  const callsBeforeLimit = hRate.calls.length;
  const rateLimitedRes = await hRate.handle(
    new Request("https://billing.teyrin.app/v1/images", {
      body: JSON.stringify({ prompt: "Image #31 over hourly cap" }),
      headers: {
        Authorization: `Bearer ${hRate.licence}`,
        "Content-Type": "application/json",
      },
      method: "POST",
    }),
  );
  assert.equal(rateLimitedRes.status, 429);
  assert.equal(
    ((await rateLimitedRes.json()) as { error: string }).error,
    "rate_limited",
  );
  assert.equal(
    hRate.calls.length,
    callsBeforeLimit,
    "Rate-limited request must make zero upstream calls",
  );

  // Advancing 1 hour resets the hourly window cleanly
  hRate.clock.now += 60 * 60_000;
  const nextHourRes = await hRate.handle(
    new Request("https://billing.teyrin.app/v1/images", {
      body: JSON.stringify({ prompt: "Next hour image" }),
      headers: {
        Authorization: `Bearer ${hRate.licence}`,
        "Content-Type": "application/json",
      },
      method: "POST",
    }),
  );
  assert.equal(nextHourRes.status, 200);

  // 3. Allowance exceeded -> 402 allowance_exceeded with zero upstream calls
  const hLow = setUpMedia({ allowanceMicroUsd: 5_000 });
  const ok1 = await hLow.handle(
    new Request("https://billing.teyrin.app/v1/images", {
      body: JSON.stringify({ prompt: "First 3000 micro-USD image" }),
      headers: {
        Authorization: `Bearer ${hLow.licence}`,
        "Content-Type": "application/json",
      },
      method: "POST",
    }),
  );
  assert.equal(ok1.status, 200);
  assert.equal(hLow.spentMicroUsd(), 3_000);

  const overCap = await hLow.handle(
    new Request("https://billing.teyrin.app/v1/images", {
      body: JSON.stringify({ prompt: "Second image exceeds 5000 cap" }),
      headers: {
        Authorization: `Bearer ${hLow.licence}`,
        "Content-Type": "application/json",
      },
      method: "POST",
    }),
  );
  assert.equal(overCap.status, 402);
  assert.equal(
    ((await overCap.json()) as { error: string }).error,
    "allowance_exceeded",
  );
  assert.equal(hLow.calls.length, 1);
  assert.equal(hLow.spentMicroUsd(), 3_000);

  // 4. Sandbox receipt strictly keeps the $0.25 (250_000 micro-USD) cap even if DB allowance_micro_usd is NULL
  const hSandbox = setUpMedia({
    allowanceMicroUsd: null,
    customerId: "apple_sandbox:orig_123",
    plan: "pro",
    subscriptionId: "apple_sandbox_orig_123",
  });
  for (let i = 0; i < 10; i += 1) {
    const res = await hSandbox.handle(
      new Request("https://billing.teyrin.app/v1/images", {
        body: JSON.stringify({
          model: "flux-dev",
          prompt: `Sandbox flux-dev ${i + 1}`,
        }),
        headers: {
          Authorization: `Bearer ${hSandbox.licence}`,
          "Content-Type": "application/json",
        },
        method: "POST",
      }),
    );
    assert.equal(res.status, 200);
  }
  assert.equal(hSandbox.spentMicroUsd(), SANDBOX_STORE_ALLOWANCE_MICRO_USD);
  const sandboxOver = await hSandbox.handle(
    new Request("https://billing.teyrin.app/v1/images", {
      body: JSON.stringify({
        model: "flux-schnell",
        prompt: "Over $0.25 sandbox cap",
      }),
      headers: {
        Authorization: `Bearer ${hSandbox.licence}`,
        "Content-Type": "application/json",
      },
      method: "POST",
    }),
  );
  assert.equal(sandboxOver.status, 402);
  assert.equal(
    ((await sandboxOver.json()) as { error: string }).error,
    "allowance_exceeded",
  );
  assert.equal(hSandbox.calls.length, 10);
});

test("Upstream errors (500, 302 redirect, network error, bad JSON) NEVER charge allowance or burn rate limits", async () => {
  let mode: "bad_json" | "network" | "ok" | "redirect" | "server_error" =
    "server_error";
  let attempts = 0;
  const { handle, licence, openReservations, spentMicroUsd } = setUpMedia({
    fetcher: async () => {
      attempts += 1;
      if (mode === "server_error") {
        return new Response("upstream down", { status: 503 });
      }
      if (mode === "redirect") {
        return new Response(null, {
          headers: { Location: "https://evil.example.com/steal-key" },
          status: 302,
        });
      }
      if (mode === "network") {
        throw new Error("socket hang up");
      }
      if (mode === "bad_json") {
        return new Response("not-json", { status: 200 });
      }
      return new Response(
        JSON.stringify({ data: [{ b64_json: SAMPLE_PNG_B64 }] }),
        {
          headers: { "Content-Type": "application/json" },
          status: 200,
        },
      );
    },
  });

  for (const failureMode of [
    "server_error",
    "redirect",
    "network",
    "bad_json",
  ] as const) {
    mode = failureMode;
    const res = await handle(
      new Request("https://billing.teyrin.app/v1/images", {
        body: JSON.stringify({ prompt: `Fail test ${failureMode}` }),
        headers: {
          Authorization: `Bearer ${licence}`,
          "Content-Type": "application/json",
        },
        method: "POST",
      }),
    );
    assert.equal(res.status, 502, `Mode ${failureMode} must return 502`);
    assert.equal(
      spentMicroUsd(),
      0,
      `Mode ${failureMode} must charge 0 micro-USD`,
    );
    assert.equal(
      openReservations(),
      0,
      `Mode ${failureMode} must release reservation`,
    );
  }

  // Subsequent recovery succeeds and charges exactly once (no double charge)
  mode = "ok";
  const recovered = await handle(
    new Request("https://billing.teyrin.app/v1/images", {
      body: JSON.stringify({ prompt: "Recovered image" }),
      headers: {
        Authorization: `Bearer ${licence}`,
        "Content-Type": "application/json",
      },
      method: "POST",
    }),
  );
  assert.equal(recovered.status, 200);
  assert.equal(attempts, 5);
  assert.equal(spentMicroUsd(), 3_000);
  assert.equal(openReservations(), 0);
});

test("POST /v1/audio/speech proxies DeepInfra Kokoro-82M, returns raw audio + headers, meters accurately, and enforces guards", async () => {
  const { calls, handle, licence, openReservations, spentMicroUsd } =
    setUpMedia();

  // 1. Default voice bf_emma + mp3 format + 100 micro-USD minimum floor
  const resMp3 = await handle(
    new Request("https://billing.teyrin.app/v1/audio/speech", {
      body: JSON.stringify({ text: "  Hello there, how can I help today?  " }),
      headers: {
        Authorization: `Bearer ${licence}`,
        "Content-Type": "application/json",
      },
      method: "POST",
    }),
  );
  assert.equal(resMp3.status, 200);
  assert.equal(resMp3.headers.get("Content-Type"), "audio/mpeg");
  assert.equal(resMp3.headers.get("Cache-Control"), "no-store");
  assert.equal(resMp3.headers.get("X-Teyrin-Cost-Micro-Usd"), "100");
  const mp3Bytes = new Uint8Array(await resMp3.arrayBuffer());
  assert.deepEqual(mp3Bytes, SAMPLE_MP3_BYTES);
  assert.equal(spentMicroUsd(), 100);
  assert.equal(openReservations(), 0);

  const sentMp3 = JSON.parse(String(calls[0]!.body)) as Record<string, unknown>;
  assert.equal(calls[0]!.url, DEEPINFRA_SPEECH_URL);
  assert.equal(sentMp3["model"], "hexgrad/Kokoro-82M");
  assert.equal(sentMp3["voice"], "bf_emma");
  assert.equal(sentMp3["response_format"], "mp3");
  assert.equal(sentMp3["input"], "Hello there, how can I help today?");

  // 2. Max-length 4000 chars + wav + allowlisted British voice bm_george
  const longText = "a".repeat(4_000);
  const expectedLongCost = computeSpeechCostMicroUsd(longText.length);
  assert.equal(expectedLongCost, 2_480);

  const resWav = await handle(
    new Request("https://billing.teyrin.app/v1/audio/speech", {
      body: JSON.stringify({
        format: "wav",
        text: longText,
        voice: "bm_george",
      }),
      headers: {
        Authorization: `Bearer ${licence}`,
        "Content-Type": "application/json",
      },
      method: "POST",
    }),
  );
  assert.equal(resWav.status, 200);
  assert.equal(resWav.headers.get("Content-Type"), "audio/wav");
  assert.equal(
    resWav.headers.get("X-Teyrin-Cost-Micro-Usd"),
    String(expectedLongCost),
  );
  assert.deepEqual(
    new Uint8Array(await resWav.arrayBuffer()),
    SAMPLE_WAV_BYTES,
  );
  assert.equal(spentMicroUsd(), 100 + expectedLongCost);

  // 3. Invalid inputs (empty text, >4000 chars, unsupported voice, unsupported format) -> 400
  for (const badBody of [
    { text: "   " },
    { text: "x".repeat(4_001) },
    { text: "Hello", voice: "not_a_voice" },
    { format: "flac", text: "Hello" },
  ]) {
    const res = await handle(
      new Request("https://billing.teyrin.app/v1/audio/speech", {
        body: JSON.stringify(badBody),
        headers: {
          Authorization: `Bearer ${licence}`,
          "Content-Type": "application/json",
        },
        method: "POST",
      }),
    );
    assert.equal(res.status, 400);
  }
  assert.equal(calls.length, 2);

  // 4. Allowance exceeded on speech -> 402 allowance_exceeded
  const lowSpeech = setUpMedia({ allowanceMicroUsd: 50 });
  const overSpeech = await lowSpeech.handle(
    new Request("https://billing.teyrin.app/v1/audio/speech", {
      body: JSON.stringify({ text: "Over cap speech" }),
      headers: {
        Authorization: `Bearer ${lowSpeech.licence}`,
        "Content-Type": "application/json",
      },
      method: "POST",
    }),
  );
  assert.equal(overSpeech.status, 402);
  assert.equal(
    ((await overSpeech.json()) as { error: string }).error,
    "allowance_exceeded",
  );
  assert.equal(lowSpeech.calls.length, 0);

  // 5. Upstream failure on speech charges 0
  const failingSpeech = setUpMedia({
    fetcher: async () => new Response("error", { status: 500 }),
  });
  const failRes = await failingSpeech.handle(
    new Request("https://billing.teyrin.app/v1/audio/speech", {
      body: JSON.stringify({ text: "Will fail upstream" }),
      headers: {
        Authorization: `Bearer ${failingSpeech.licence}`,
        "Content-Type": "application/json",
      },
      method: "POST",
    }),
  );
  assert.equal(failRes.status, 502);
  assert.equal(failingSpeech.spentMicroUsd(), 0);
  assert.equal(failingSpeech.openReservations(), 0);
});

test("POST /v1/audio/transcriptions proxies DeepInfra Whisper multipart form, meters accurately, and validates MIME/size", async () => {
  const { calls, handle, licence, openReservations, spentMicroUsd } =
    setUpMedia();

  // 1. Happy path with duration from Whisper (45s -> 0.75 min -> ceil(150) = 150 micro-USD)
  const res = await handle(
    new Request("https://billing.teyrin.app/v1/audio/transcriptions", {
      body: JSON.stringify({
        audioBase64: SAMPLE_AUDIO_B64,
        language: "en-GB",
        mimeType: "audio/m4a",
      }),
      headers: {
        Authorization: `Bearer ${licence}`,
        "Content-Type": "application/json",
      },
      method: "POST",
    }),
  );
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("Cache-Control"), "no-store");
  const body = (await res.json()) as {
    durationSeconds?: number;
    language?: string;
    ok: boolean;
    text: string;
    usage: { costMicroUsd: number };
  };
  assert.equal(body.ok, true);
  assert.equal(body.text, "Good morning from Durham.");
  assert.equal(body.language, "en");
  assert.equal(body.durationSeconds, 45);
  assert.equal(
    body.usage.costMicroUsd,
    computeTranscriptionCostMicroUsd(45 / 60),
  );
  assert.equal(body.usage.costMicroUsd, 150);
  assert.equal(spentMicroUsd(), 150);
  assert.equal(openReservations(), 0);

  // Verify multipart FormData payload sent to DeepInfra Whisper
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.url, DEEPINFRA_TRANSCRIPTIONS_URL);
  assert.ok(calls[0]!.body instanceof FormData);
  const sentForm = calls[0]!.body as FormData;
  assert.equal(sentForm.get("model"), "openai/whisper-large-v3-turbo");
  assert.equal(sentForm.get("language"), "en");
  const sentFile = sentForm.get("file") as File | null;
  assert.ok(sentFile);
  assert.equal(sentFile.name, "audio.m4a");
  assert.equal(sentFile.type, "audio/m4a");

  // 2. All 6 allowlisted MIME types (plus codecs parameter) accepted
  for (const mimeType of [
    "audio/mp4",
    "audio/m4a",
    "audio/mpeg",
    "audio/wav",
    "audio/webm",
    "audio/ogg",
    "audio/webm;codecs=opus",
  ]) {
    const okRes = await handle(
      new Request("https://billing.teyrin.app/v1/audio/transcriptions", {
        body: JSON.stringify({
          audioBase64: SAMPLE_AUDIO_B64,
          mimeType,
        }),
        headers: {
          Authorization: `Bearer ${licence}`,
          "Content-Type": "application/json",
        },
        method: "POST",
      }),
    );
    assert.equal(okRes.status, 200, `MIME type ${mimeType} should be allowed`);
  }

  // 3. Disallowed MIME types & invalid base64 rejected with 400 and zero upstream calls
  const callsBeforeBad = calls.length;
  for (const badPayload of [
    { audioBase64: SAMPLE_AUDIO_B64, mimeType: "video/mp4" },
    { audioBase64: SAMPLE_AUDIO_B64, mimeType: "audio/flac" },
    { audioBase64: SAMPLE_AUDIO_B64, mimeType: "application/octet-stream" },
    { audioBase64: SAMPLE_AUDIO_B64, mimeType: "text/plain" },
    { audioBase64: "not-valid-base64!!!", mimeType: "audio/mpeg" },
    { audioBase64: "", mimeType: "audio/mpeg" },
    {
      audioBase64: SAMPLE_AUDIO_B64,
      language: "english; drop table",
      mimeType: "audio/mpeg",
    },
  ]) {
    const badRes = await handle(
      new Request("https://billing.teyrin.app/v1/audio/transcriptions", {
        body: JSON.stringify(badPayload),
        headers: {
          Authorization: `Bearer ${licence}`,
          "Content-Type": "application/json",
        },
        method: "POST",
      }),
    );
    assert.equal(badRes.status, 400);
  }
  assert.equal(calls.length, callsBeforeBad);

  // 4. Audio exceeding 10 MB decoded is rejected with 413 and zero upstream calls
  const oversizedBytes = Buffer.alloc(MAX_AUDIO_DECODED_BYTES + 1, 0x41);
  const oversizedRes = await handle(
    new Request("https://billing.teyrin.app/v1/audio/transcriptions", {
      body: JSON.stringify({
        audioBase64: oversizedBytes.toString("base64"),
        mimeType: "audio/mpeg",
      }),
      headers: {
        Authorization: `Bearer ${licence}`,
        "Content-Type": "application/json",
      },
      method: "POST",
    }),
  );
  assert.equal(oversizedRes.status, 413);
  assert.equal(
    ((await oversizedRes.json()) as { error: string }).error,
    "audio_too_large",
  );
  assert.equal(calls.length, callsBeforeBad);

  // 5. Fallback metering when Whisper omits duration + upstream failure charges 0
  let failStt = false;
  const sttEdge = setUpMedia({
    fetcher: async () => {
      if (failStt) return new Response("boom", { status: 502 });
      return new Response(JSON.stringify({ text: "Short clip" }), {
        headers: { "Content-Type": "application/json" },
        status: 200,
      });
    },
  });
  failStt = true;
  const failedStt = await sttEdge.handle(
    new Request("https://billing.teyrin.app/v1/audio/transcriptions", {
      body: JSON.stringify({
        audioBase64: SAMPLE_AUDIO_B64,
        mimeType: "audio/ogg",
      }),
      headers: {
        Authorization: `Bearer ${sttEdge.licence}`,
        "Content-Type": "application/json",
      },
      method: "POST",
    }),
  );
  assert.equal(failedStt.status, 502);
  assert.equal(sttEdge.spentMicroUsd(), 0);
  assert.equal(sttEdge.openReservations(), 0);

  failStt = false;
  const okShort = await sttEdge.handle(
    new Request("https://billing.teyrin.app/v1/audio/transcriptions", {
      body: JSON.stringify({
        audioBase64: SAMPLE_AUDIO_B64,
        mimeType: "audio/ogg",
      }),
      headers: {
        Authorization: `Bearer ${sttEdge.licence}`,
        "Content-Type": "application/json",
      },
      method: "POST",
    }),
  );
  assert.equal(okShort.status, 200);
  const shortJson = (await okShort.json()) as {
    durationSeconds?: number;
    text: string;
    usage: { costMicroUsd: number };
  };
  assert.equal(shortJson.text, "Short clip");
  assert.equal(shortJson.durationSeconds, undefined);
  assert.equal(shortJson.usage.costMicroUsd, 100);
  assert.equal(sttEdge.spentMicroUsd(), 100);
});

test("Media endpoints inherit DEEPINFRA_API_KEY via billingOptionsFrom(env) and fail cleanly with 503 when unconfigured", async () => {
  const unconfigured = setUpMedia({ includeDeepInfraKey: false });
  for (const [path, payload] of [
    ["/v1/images", { prompt: "A lighthouse" }],
    ["/v1/audio/speech", { text: "Hello" }],
    [
      "/v1/audio/transcriptions",
      { audioBase64: SAMPLE_AUDIO_B64, mimeType: "audio/mpeg" },
    ],
  ] as const) {
    const res = await unconfigured.handle(
      new Request(`https://billing.teyrin.app${path}`, {
        body: JSON.stringify(payload),
        headers: {
          Authorization: `Bearer ${unconfigured.licence}`,
          "Content-Type": "application/json",
        },
        method: "POST",
      }),
    );
    assert.equal(res.status, 503);
    assert.equal(
      ((await res.json()) as { error: string }).error,
      "media_unconfigured",
    );
  }

  // Verify billingOptionsFrom wires env.DEEPINFRA_API_KEY cleanly to media endpoints
  const { raw, sqlDb } = createTestDatabase();
  const deviceId = randomUUID();
  raw
    .prepare(
      `INSERT INTO subscriptions
         (id, claim_hash, customer_id, plan, seats, status, paid_through, event_at, cycle_anchor)
       VALUES ('sub_env_1', NULL, 'cus_env_1', 'pro', 1, 'active', ?, ?, ?)`,
    )
    .run(PAID_THROUGH, new Date(START).toISOString(), START);
  raw
    .prepare(
      "INSERT INTO devices (subscription_id, device_id, added_at) VALUES ('sub_env_1', ?, ?)",
    )
    .run(deviceId, START);

  const envOptions = billingOptionsFrom({
    DB: sqlDb,
    DEEPINFRA_API_KEY: TEST_DEEPINFRA_KEY,
    LICENCE_PRIVATE_KEY: privateKey
      .export({ format: "pem", type: "pkcs8" })
      .toString(),
    MODEL_REQUESTS: { limit: async () => ({ success: true }) },
    MODEL_SUPPLIERS: "deepinfra",
    STRIPE_PRICE_PLANS: '{"price_pro":"pro"}',
    STRIPE_SECRET_KEY: ["sk", "test", "env"].join("_"),
    STRIPE_TEST_MODE: "true",
    STRIPE_WEBHOOK_SECRET: ["whsec", "env"].join("_"),
  });

  let seenAuthHeader = "";
  const handleFromEnv = createBillingHandler({
    ...envOptions,
    fetcher: async (_input, init) => {
      seenAuthHeader = new Headers(init?.headers).get("Authorization") ?? "";
      return new Response(
        JSON.stringify({ data: [{ b64_json: SAMPLE_PNG_B64 }] }),
        { headers: { "Content-Type": "application/json" }, status: 200 },
      );
    },
    now: () => START,
  });

  const envLicence = signLicence(
    {
      deviceId,
      expiresAt: START + 30 * DAY_MS,
      issuedAt: START,
      paidThrough: PAID_THROUGH,
      plan: "pro",
      seats: 1,
      subscriptionId: "sub_env_1",
      v: 1,
    },
    privateKey,
  );
  const envRes = await handleFromEnv(
    new Request("https://billing.teyrin.app/v1/images", {
      body: JSON.stringify({ prompt: "Env wired image" }),
      headers: {
        Authorization: `Bearer ${envLicence}`,
        "Content-Type": "application/json",
      },
      method: "POST",
    }),
  );
  assert.equal(envRes.status, 200);
  assert.equal(seenAuthHeader, `Bearer ${TEST_DEEPINFRA_KEY}`);
});

test("Voice endpoints enforce revocation, Google sandbox $0.25 cap, allowance 402, and concurrent cap safety", async () => {
  // 1. Revoked subscription blocked on both speech and transcriptions with 403
  const hRev = setUpMedia();
  hRev.raw
    .prepare(
      "INSERT INTO revoked_subscriptions (subscription_id, revoked_through, reason, revoked_at) VALUES (?, ?, 'google_voided_purchase', ?)",
    )
    .run(hRev.subscriptionId, PAID_THROUGH, START);
  for (const [path, payload] of [
    ["/v1/audio/speech", { text: "Revoked speech" }],
    [
      "/v1/audio/transcriptions",
      { audioBase64: SAMPLE_AUDIO_B64, mimeType: "audio/mpeg" },
    ],
  ] as const) {
    const res = await hRev.handle(
      new Request(`https://billing.teyrin.app${path}`, {
        body: JSON.stringify(payload),
        headers: {
          Authorization: `Bearer ${hRev.licence}`,
          "Content-Type": "application/json",
        },
        method: "POST",
      }),
    );
    assert.equal(res.status, 403);
    assert.equal(
      ((await res.json()) as { error: string }).error,
      "subscription_revoked",
    );
  }
  assert.equal(hRev.calls.length, 0);

  // 2. Google Play sandbox store_subscriptions record clamps allowance to $0.25 even if DB allowance_micro_usd is NULL
  const hGoogleSb = setUpMedia({
    allowanceMicroUsd: null,
    customerId: "google:ext_sb_1",
    plan: "pro",
    subscriptionId: "gplay_sandbox_1",
  });
  hGoogleSb.raw
    .prepare(
      `INSERT INTO store_subscriptions
         (store, external_id, subscription_id, product_id, environment, consumption_consent, created_at, updated_at)
       VALUES ('google', 'ext_sb_1', 'gplay_sandbox_1', 'com.teyrin.sub.pro.monthly', 'sandbox', 0, ?, ?)`,
    )
    .run(START, START);
  // Pre-fill spending for the active allowance period to 249_950 micro-USD (50 below $0.25 sandbox cap)
  const usageRes = await hGoogleSb.handle(
    new Request("https://billing.teyrin.app/v1/usage", {
      body: JSON.stringify({ licence: hGoogleSb.licence }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    }),
  );
  assert.equal(usageRes.status, 200);
  const {
    monthly: { resetsAt: activePeriod },
  } = (await usageRes.json()) as { monthly: { resetsAt: number } };
  hGoogleSb.raw
    .prepare(
      "INSERT INTO model_spending (subscription_id, period, used) VALUES ('gplay_sandbox_1', ?, ?)",
    )
    .run(activePeriod, SANDBOX_STORE_ALLOWANCE_MICRO_USD - 50);

  const sttOverSandbox = await hGoogleSb.handle(
    new Request("https://billing.teyrin.app/v1/audio/transcriptions", {
      body: JSON.stringify({
        audioBase64: SAMPLE_AUDIO_B64,
        mimeType: "audio/wav",
      }),
      headers: {
        Authorization: `Bearer ${hGoogleSb.licence}`,
        "Content-Type": "application/json",
      },
      method: "POST",
    }),
  );
  assert.equal(sttOverSandbox.status, 402);
  assert.equal(
    ((await sttOverSandbox.json()) as { error: string }).error,
    "allowance_exceeded",
  );
  assert.equal(hGoogleSb.calls.length, 0);

  // 3. Concurrent image requests racing for the last 3_000 micro-USD allow exactly one
  let releaseUpstream: (() => void) | undefined;
  const upstreamGate = new Promise<void>((resolve) => {
    releaseUpstream = resolve;
  });
  let inFlight = 0;
  const hRace = setUpMedia({
    allowanceMicroUsd: 3_000,
    fetcher: async () => {
      inFlight += 1;
      await upstreamGate;
      return new Response(
        JSON.stringify({ data: [{ b64_json: SAMPLE_PNG_B64 }] }),
        { headers: { "Content-Type": "application/json" }, status: 200 },
      );
    },
  });
  const p1 = hRace.handle(
    new Request("https://billing.teyrin.app/v1/images", {
      body: JSON.stringify({ prompt: "Concurrent image 1" }),
      headers: {
        Authorization: `Bearer ${hRace.licence}`,
        "Content-Type": "application/json",
      },
      method: "POST",
    }),
  );
  const p2 = hRace.handle(
    new Request("https://billing.teyrin.app/v1/images", {
      body: JSON.stringify({ prompt: "Concurrent image 2" }),
      headers: {
        Authorization: `Bearer ${hRace.licence}`,
        "Content-Type": "application/json",
      },
      method: "POST",
    }),
  );
  await new Promise((resolve) => setTimeout(resolve, 10));
  releaseUpstream?.();
  const [r1, r2] = await Promise.all([p1, p2]);
  const statuses = [r1.status, r2.status].sort((a, b) => a - b);
  assert.deepEqual(statuses, [200, 402]);
  assert.equal(inFlight, 1);
  assert.equal(hRace.spentMicroUsd(), 3_000);
  assert.equal(hRace.openReservations(), 0);
});

test("Smaller Point #3: deterministic 400/500 media failures roll back cost to 0 while AbortError/TimeoutError/ECONNRESET/504/408 retain reserved cost", async () => {
  type FailureKind =
    | "abort"
    | "econnreset"
    | "http_400"
    | "http_408"
    | "http_500"
    | "http_504"
    | "timeout";

  let currentFailure: FailureKind = "http_500";
  const makeFetcher = (): typeof fetch => async () => {
    switch (currentFailure) {
      case "http_400":
        return new Response("bad prompt", { status: 400 });
      case "http_500":
        return new Response("internal error", { status: 500 });
      case "http_504":
        return new Response("gateway timeout", { status: 504 });
      case "http_408":
        return new Response("request timeout", { status: 408 });
      case "abort":
        throw new DOMException("The operation was aborted.", "AbortError");
      case "timeout":
        throw new DOMException("The operation timed out.", "TimeoutError");
      case "econnreset":
        throw Object.assign(new Error("read ECONNRESET"), {
          code: "ECONNRESET",
        });
    }
  };

  // 1. Images (/v1/images): flux-schnell reserves 3_000 micro-USD.
  const img = setUpMedia({ fetcher: makeFetcher() });
  for (const det of ["http_400", "http_500"] as const) {
    currentFailure = det;
    const res = await img.handle(
      new Request("https://billing.teyrin.app/v1/images", {
        body: JSON.stringify({ prompt: `Deterministic ${det}` }),
        headers: {
          Authorization: `Bearer ${img.licence}`,
          "Content-Type": "application/json",
        },
        method: "POST",
      }),
    );
    assert.equal(res.status, det === "http_400" ? 400 : 502);
    assert.equal(
      img.spentMicroUsd(),
      0,
      `Deterministic ${det} must roll back cost to 0`,
    );
    assert.equal(img.openReservations(), 0);
  }

  let expectedImgSpend = 0;
  for (const ambig of [
    "abort",
    "timeout",
    "econnreset",
    "http_504",
    "http_408",
  ] as const) {
    currentFailure = ambig;
    const res = await img.handle(
      new Request("https://billing.teyrin.app/v1/images", {
        body: JSON.stringify({ prompt: `Timeout ${ambig}` }),
        headers: {
          Authorization: `Bearer ${img.licence}`,
          "Content-Type": "application/json",
        },
        method: "POST",
      }),
    );
    assert.equal(res.status, 504, `Ambiguous ${ambig} must return 504`);
    const body = (await res.json()) as {
      costRecorded?: boolean;
      error: string;
      message: string;
    };
    assert.equal(body.error, "upstream_timeout");
    assert.equal(body.costRecorded, true);
    assert.ok(body.message.length > 0);
    expectedImgSpend += 3_000;
    assert.equal(
      img.spentMicroUsd(),
      expectedImgSpend,
      `Ambiguous ${ambig} must retain reserved image cost`,
    );
    assert.equal(img.openReservations(), 0);
  }

  // 2. Speech (/v1/audio/speech): reserves 100 micro-USD for short text.
  const speech = setUpMedia({ fetcher: makeFetcher() });
  currentFailure = "http_500";
  const speech500 = await speech.handle(
    new Request("https://billing.teyrin.app/v1/audio/speech", {
      body: JSON.stringify({ text: "Deterministic speech failure" }),
      headers: {
        Authorization: `Bearer ${speech.licence}`,
        "Content-Type": "application/json",
      },
      method: "POST",
    }),
  );
  assert.equal(speech500.status, 502);
  assert.equal(speech.spentMicroUsd(), 0);

  currentFailure = "abort";
  const speechAbort = await speech.handle(
    new Request("https://billing.teyrin.app/v1/audio/speech", {
      body: JSON.stringify({ text: "Ambiguous speech abort" }),
      headers: {
        Authorization: `Bearer ${speech.licence}`,
        "Content-Type": "application/json",
      },
      method: "POST",
    }),
  );
  assert.equal(speechAbort.status, 504);
  const speechAbortBody = (await speechAbort.json()) as {
    costRecorded?: boolean;
    error: string;
  };
  assert.equal(speechAbortBody.error, "upstream_timeout");
  assert.equal(speechAbortBody.costRecorded, true);
  assert.equal(speech.spentMicroUsd(), 100);
  assert.equal(speech.openReservations(), 0);

  // 3. Transcriptions (/v1/audio/transcriptions): reserves 100 micro-USD for short clip.
  const stt = setUpMedia({ fetcher: makeFetcher() });
  currentFailure = "http_500";
  const stt500 = await stt.handle(
    new Request("https://billing.teyrin.app/v1/audio/transcriptions", {
      body: JSON.stringify({
        audioBase64: SAMPLE_AUDIO_B64,
        mimeType: "audio/mpeg",
      }),
      headers: {
        Authorization: `Bearer ${stt.licence}`,
        "Content-Type": "application/json",
      },
      method: "POST",
    }),
  );
  assert.equal(stt500.status, 502);
  assert.equal(stt.spentMicroUsd(), 0);

  currentFailure = "http_504";
  const stt504 = await stt.handle(
    new Request("https://billing.teyrin.app/v1/audio/transcriptions", {
      body: JSON.stringify({
        audioBase64: SAMPLE_AUDIO_B64,
        mimeType: "audio/mpeg",
      }),
      headers: {
        Authorization: `Bearer ${stt.licence}`,
        "Content-Type": "application/json",
      },
      method: "POST",
    }),
  );
  assert.equal(stt504.status, 504);
  const stt504Body = (await stt504.json()) as {
    costRecorded?: boolean;
    error: string;
  };
  assert.equal(stt504Body.error, "upstream_timeout");
  assert.equal(stt504Body.costRecorded, true);
  assert.equal(stt.spentMicroUsd(), 100);
  assert.equal(stt.openReservations(), 0);
});
