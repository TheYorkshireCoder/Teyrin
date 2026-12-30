import assert from "node:assert/strict";
import {
  createHash,
  createHmac,
  generateKeyPairSync,
  randomUUID,
} from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { verifyLicence } from "@teyrin/licensing";

import {
  billingOptionsFrom,
  createBillingHandler,
  normaliseActivationCode,
  normalizeClientIpBucket,
  type BillingOptions,
} from "./index.js";
import { BillingStore, type SqlDatabase, type SqlStatement } from "./store.js";

const DAY = 24 * 60 * 60_000;
const START = Date.parse("2027-02-01T00:00:00Z");
const SECRET = "for-tests-only";
const SANDBOX_KEY = "test-sandbox-key";
const { privateKey, publicKey } = generateKeyPairSync("ed25519");

/** Real SQL on SQLite, behind the same few methods as Cloudflare D1. */
function database(options?: {
  readonly failOnSql?: (sql: string) => boolean;
}): SqlDatabase {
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
        throw new Error(`Injected SQL failure on: ${sql.slice(0, 40)}`);
      }
      return {
        meta: { changes: Number(db.prepare(sql).run(...values).changes) },
      };
    },
  });
  return {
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
}

function setUp(overrides: Partial<BillingOptions> = {}) {
  const clock = { now: START };
  const sandboxAccessKey =
    "sandboxAccessKey" in overrides ? overrides.sandboxAccessKey : SANDBOX_KEY;
  const handle = createBillingHandler({
    database: database(),
    licencePrivateKey: privateKey,
    models: { run: () => Promise.reject(new Error("not expected")) },
    now: () => clock.now,
    pricePlans: { price_business: "business", price_pro: "professional" },
    ...(sandboxAccessKey !== undefined ? { sandboxAccessKey } : {}),
    stripeSecretKey: "sk_test_only",
    stripeWebhookSecret: SECRET,
    testMode: true,
    ...overrides,
  });
  const post = async (
    path: string,
    body: unknown,
    headers: Record<string, string> = {},
  ) => {
    const authHeaders =
      path === "/v1/activate" || path === "/v1/free-pass"
        ? { "X-Teyrin-Sandbox-Key": SANDBOX_KEY, ...headers }
        : headers;
    const answer = await handle(
      new Request(`https://billing.example${path}`, {
        body: typeof body === "string" ? body : JSON.stringify(body),
        headers: authHeaders,
        method: "POST",
      }),
    );
    return {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      body: (await answer.json()) as any,
      status: answer.status,
    };
  };
  const webhook = (body: unknown, secret = SECRET, at = clock.now) => {
    const raw = JSON.stringify(body);
    const ts = Math.floor(at / 1_000);
    const v1 = createHmac("sha256", secret)
      .update(`${ts}.${raw}`)
      .digest("hex");
    return post("/v1/webhooks/stripe", raw, {
      "Stripe-Signature": `t=${ts},v1=${"0".repeat(64)},v1=${v1}`,
    });
  };
  return { clock, handle, post, webhook };
}

const claim = "c".repeat(43);
const claimHash = createHash("sha256").update(claim).digest("hex");

/** Builds a Stripe Basil (2025+) subscription webhook with item-level periods. */
function event(change: Record<string, unknown> = {}, createdMs = START) {
  const startSec = Math.floor(START / 1_000);
  const endSec = Math.floor((START + 28 * DAY) / 1_000);
  return {
    created: Math.floor(createdMs / 1_000),
    data: {
      object: {
        canceled_at: null,
        customer: "cus_1",
        id: "sub_1",
        items: {
          data: [
            {
              current_period_end: endSec,
              current_period_start: startSec,
              price: { id: "price_pro" },
              quantity: 1,
            },
          ],
        },
        metadata: { teyrin_claim: claimHash },
        status: "active",
        ...change,
      },
    },
    id: "evt_1",
    type: "customer.subscription.updated",
  };
}

test("a Stripe payment (Basil item period and legacy period) becomes a licence", async () => {
  const { post, webhook } = setUp();
  const deviceId = randomUUID();
  const early = await post("/v1/activate", { claim, deviceId });
  assert.equal(early.status, 404);
  assert.equal(early.body.error.code, "not_paid_yet");

  assert.equal((await webhook(event())).status, 200);
  const { body, status } = await post("/v1/activate", { claim, deviceId });
  assert.equal(status, 200);
  const licence = verifyLicence(body.licence, publicKey);
  assert.equal(licence?.plan, "professional");
  assert.equal(licence?.deviceId, deviceId);
  assert.equal(licence?.paidThrough, START + 28 * DAY);
  assert.equal(licence?.expiresAt, START + 30 * DAY);

  // Legacy top-level current_period_end is also accepted.
  const legacyEnd = START + 56 * DAY;
  const legacy = {
    created: Math.floor((START + 1_000) / 1_000),
    data: {
      object: {
        current_period_end: Math.floor(legacyEnd / 1_000),
        current_period_start: Math.floor(START / 1_000),
        customer: "cus_1",
        id: "sub_1",
        items: { data: [{ price: { id: "price_pro" }, quantity: 1 }] },
        metadata: { teyrin_claim: claimHash },
        status: "active",
      },
    },
    id: "evt_legacy",
    type: "customer.subscription.updated",
  };
  assert.equal((await webhook(legacy)).status, 200);
  const renewed = await post("/v1/renew", { licence: body.licence });
  assert.equal(
    verifyLicence(renewed.body.licence, publicKey)?.paidThrough,
    legacyEnd,
  );
});

test("unsigned, altered, stale or oversized Stripe webhooks are refused", async () => {
  const { clock, post, webhook } = setUp();
  assert.equal((await post("/v1/webhooks/stripe", event())).status, 401);
  assert.equal((await webhook(event(), "whsec_other")).status, 401);
  assert.equal(
    (await webhook(event(), SECRET, clock.now - 301_000)).status,
    401,
  );
  assert.equal(
    (await post("/v1/webhooks/stripe", "x".repeat(300 * 1024))).status,
    413,
  );
  const { status } = await post("/v1/activate", {
    claim,
    deviceId: randomUUID(),
  });
  assert.equal(status, 404);
});

test("incomplete subscriptions are ignored and older events do not revive cancelled plans", async () => {
  const { post, webhook } = setUp();
  const deviceId = randomUUID();
  assert.equal((await webhook(event({ status: "incomplete" }))).status, 200);
  assert.equal((await post("/v1/activate", { claim, deviceId })).status, 404);

  await webhook(event());
  const { body } = await post("/v1/activate", { claim, deviceId });
  const cancelled = event(
    {
      canceled_at: Math.floor((START + 2_000) / 1_000),
      status: "canceled",
    },
    START + 2_000,
  );
  await webhook(cancelled);
  await webhook(event({}, START + 1_000));
  const renewed = await post("/v1/renew", { licence: body.licence });
  assert.equal(renewed.status, 410);
});

test("a late payment keeps working for 14 days from the unpaid period", async () => {
  const { clock, post, webhook } = setUp();
  await webhook(event());
  const deviceId = randomUUID();
  const { body } = await post("/v1/activate", { claim, deviceId });
  clock.now = START + 28 * DAY;
  await webhook(
    event(
      {
        items: {
          data: [
            {
              current_period_end: Math.floor((START + 56 * DAY) / 1_000),
              current_period_start: Math.floor((START + 28 * DAY) / 1_000),
              price: { id: "price_pro" },
              quantity: 1,
            },
          ],
        },
        status: "past_due",
      },
      clock.now,
    ),
  );
  const late = await post("/v1/renew", { licence: body.licence });
  const licence = verifyLicence(late.body.licence, publicKey);
  assert.equal(licence?.paidThrough, START + 28 * DAY);
  assert.equal(licence?.expiresAt, START + 42 * DAY);
  clock.now = START + 42 * DAY;
  assert.equal(
    (await post("/v1/renew", { licence: late.body.licence })).status,
    410,
  );
});

test("computers are added with single-use codes, up to the plan's limit", async () => {
  const { clock, post, webhook } = setUp();
  await webhook(event());
  const first = await post("/v1/activate", { claim, deviceId: randomUUID() });
  const { licence } = first.body;
  const newCode = async () =>
    (await post("/v1/activation-codes", { licence })).body.code as string;

  const code = await newCode();
  assert.match(code, /^(?:[2-9A-HJ-NP-Z]{5}-){3}[2-9A-HJ-NP-Z]{5}$/u);
  const second = await post("/v1/activate", {
    code: code.toLowerCase().replaceAll("-", " "),
    deviceId: randomUUID(),
  });
  assert.equal(second.status, 200);
  const again = await post("/v1/activate", { code, deviceId: randomUUID() });
  assert.equal(again.body.error.code, "code_not_valid");

  const old = await newCode();
  clock.now += DAY + 1;
  assert.equal(
    (await post("/v1/activate", { code: old, deviceId: randomUUID() })).status,
    404,
  );

  await post("/v1/activate", { code: await newCode(), deviceId: randomUUID() });
  const fourth = await post("/v1/activate", {
    code: await newCode(),
    deviceId: randomUUID(),
  });
  assert.equal(fourth.body.error.code, "too_many_computers");

  const removed = { licence: second.body.licence };
  assert.equal((await post("/v1/deactivate", removed)).status, 200);
  assert.equal((await post("/v1/renew", removed)).status, 401);
  const replaced = await post("/v1/activate", {
    code: await newCode(),
    deviceId: randomUUID(),
  });
  assert.equal(replaced.status, 200);
});

test("the last computer stays on a paid plan, and can leave once it has ended", async () => {
  const { post, webhook } = setUp();
  await webhook(event());
  const only = await post("/v1/activate", { claim, deviceId: randomUUID() });
  const licence = { licence: only.body.licence };
  const refused = await post("/v1/deactivate", licence);
  assert.equal(refused.status, 409);
  assert.equal(refused.body.error.code, "last_computer");
  assert.equal((await post("/v1/renew", licence)).status, 200);

  const { code } = (await post("/v1/activation-codes", licence)).body;
  const other = await post("/v1/activate", { code, deviceId: randomUUID() });
  assert.equal(other.status, 200);
  const answers = await Promise.all([
    post("/v1/deactivate", licence),
    post("/v1/deactivate", { licence: other.body.licence }),
  ]);
  assert.deepEqual(answers.map((answer) => answer.status).sort(), [200, 409]);

  await webhook(
    event(
      {
        canceled_at: Math.floor((START + 1_000) / 1_000),
        status: "canceled",
      },
      START + 1_000,
    ),
  );
  const left = answers[0]?.status === 409 ? licence : other.body;
  const { status } = await post("/v1/deactivate", { licence: left.licence });
  assert.equal(status, 200);
});

test("two computers cannot both take the last place", async () => {
  const { post, webhook } = setUp();
  await webhook(event());
  const answers = await Promise.all(
    Array.from({ length: 8 }, () =>
      post("/v1/activate", { claim, deviceId: randomUUID() }),
    ),
  );
  assert.equal(answers.filter(({ status }) => status === 200).length, 3);
});

test("seats come from what was bought, and an unknown price is not ignored", async () => {
  const { post, webhook } = setUp();
  const business = {
    items: {
      data: [
        {
          current_period_end: Math.floor((START + 28 * DAY) / 1_000),
          current_period_start: Math.floor(START / 1_000),
          price: { id: "price_business" },
          quantity: 12,
        },
      ],
    },
  };
  await webhook(event(business));
  const { body } = await post("/v1/activate", {
    claim,
    deviceId: randomUUID(),
  });
  assert.equal(verifyLicence(body.licence, publicKey)?.seats, 12);

  const unknown = event({
    id: "sub_2",
    items: {
      data: [
        {
          current_period_end: Math.floor((START + 28 * DAY) / 1_000),
          price: { id: "constructor" },
          quantity: 1,
        },
      ],
    },
  });
  assert.equal((await webhook(unknown)).status, 500);

  // Sibling products on a shared Stripe account (e.g. FieldRadar) have no Teyrin metadata and return 200.
  const foreign = event({
    id: "sub_fieldradar",
    items: {
      data: [
        {
          current_period_end: Math.floor((START + 28 * DAY) / 1_000),
          price: { id: "price_fieldradar_team" },
          quantity: 1,
        },
      ],
    },
    metadata: {},
  });
  assert.equal((await webhook(foreign)).status, 200);
  const teyrinTaggedUnknown = event({
    id: "sub_teyrin_unknown",
    items: {
      data: [
        {
          current_period_end: Math.floor((START + 28 * DAY) / 1_000),
          price: { id: "price_unmapped" },
          quantity: 1,
        },
      ],
    },
    metadata: { teyrin_app: "teyrin" },
  });
  assert.equal((await webhook(teyrinTaggedUnknown)).status, 500);
  assert.equal(
    (await webhook({ data: { object: {} }, type: "customer.created" })).status,
    200,
  );
});

test("fewer seats stops the newest computers renewing, not the first", async () => {
  const { clock, post, webhook } = setUp();
  const seats = (quantity: number, at: number) =>
    event(
      {
        items: {
          data: [
            {
              current_period_end: Math.floor((START + 28 * DAY) / 1_000),
              current_period_start: Math.floor(START / 1_000),
              price: { id: "price_business" },
              quantity,
            },
          ],
        },
      },
      at,
    );
  await webhook(seats(2, START));
  const licences: string[] = [];
  for (let index = 0; index < 4; index += 1) {
    clock.now += 1_000;
    const { body } = await post("/v1/activate", {
      claim,
      deviceId: randomUUID(),
    });
    licences.push(body.licence);
  }
  await webhook(seats(1, clock.now));
  const statuses = [];
  for (const licence of licences) {
    statuses.push((await post("/v1/renew", { licence })).status);
  }
  assert.deepEqual(statuses, [200, 200, 200, 409]);
});

test("paying twice from one link is recorded and still activates", async () => {
  const { post, webhook } = setUp();
  assert.equal((await webhook(event())).status, 200);
  assert.equal((await webhook(event({ id: "sub_2" }))).status, 200);
  const { status } = await post("/v1/activate", {
    claim,
    deviceId: randomUUID(),
  });
  assert.equal(status, 200);
});

test("the billing portal link comes from Stripe with Teyrin's portal config and only for a known computer", async () => {
  const calls: { readonly body: string; readonly url: string }[] = [];
  const { post, webhook } = setUp({
    fetcher: (async (url: string, init: RequestInit) => {
      calls.push({ body: String(init.body ?? ""), url });
      return Response.json({
        url: "https://billing.stripe.com/p/session/test_1",
      });
    }) as unknown as typeof fetch,
    portalConfiguration: "bpc_teyrin_1",
  });
  assert.equal((await post("/v1/portal", { licence: "nope" })).status, 401);
  await webhook(event());
  const { body } = await post("/v1/activate", {
    claim,
    deviceId: randomUUID(),
  });
  const answer = await post("/v1/portal", { licence: body.licence });
  assert.equal(answer.body.url, "https://billing.stripe.com/p/session/test_1");
  assert.equal(calls.length, 1);
  assert.equal(
    calls[0]!.url,
    "https://api.stripe.com/v1/billing_portal/sessions",
  );
  assert.match(calls[0]!.body, /customer=cus_1/u);
  assert.match(calls[0]!.body, /configuration=bpc_teyrin_1/u);
});

test("GET /subscribe renders a script-free form and POST /subscribe redirects to Stripe Checkout", async () => {
  const calls: { readonly body: string; readonly url: string }[] = [];
  const { handle } = setUp({
    fetcher: (async (url: string, init: RequestInit) => {
      calls.push({ body: String(init.body ?? ""), url });
      return Response.json({
        url: "https://checkout.stripe.com/c/pay/cs_test_1",
      });
    }) as unknown as typeof fetch,
  });
  const get = (query: string) =>
    handle(
      new Request(`https://billing.example/subscribe?${query}`, {
        headers: { "X-Teyrin-Sandbox-Key": SANDBOX_KEY },
      }),
    );
  const page = await get(`plan=professional&claim=${claimHash}`);
  const html = await page.text();
  assert.equal(page.status, 200);
  assert.doesNotMatch(html, /<script/iu);
  assert.match(html, /form method="POST" action="\/subscribe"/u);
  assert.match(
    page.headers.get("Content-Security-Policy") ?? "",
    /form-action 'self' https:\/\/checkout\.stripe\.com/u,
  );
  for (const bad of [
    `plan=personal&claim=${claimHash}`,
    `plan=professional&seats=2&claim=${claimHash}`,
    `plan=business&seats=0&claim=${claimHash}`,
    "plan=professional&claim=%3Cscript%3E",
  ]) {
    assert.equal((await get(bad)).status, 400);
  }

  const submitted = await handle(
    new Request("https://billing.example/subscribe", {
      body: new URLSearchParams({
        claim: claimHash,
        interval: "monthly",
        key: SANDBOX_KEY,
        plan: "professional",
        seats: "1",
      }).toString(),
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      method: "POST",
    }),
  );
  assert.equal(submitted.status, 303);
  assert.equal(
    submitted.headers.get("Location"),
    "https://checkout.stripe.com/c/pay/cs_test_1",
  );
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.url, "https://api.stripe.com/v1/checkout/sessions");
  assert.match(calls[0]!.body, /line_items%5B0%5D%5Bprice%5D=price_pro/u);
});

test("activation codes and Stripe settings are read strictly, including key-mode guards", () => {
  assert.equal(normaliseActivationCode("abcde-fghjk-mnpqr-stuvw")?.length, 20);
  assert.equal(normaliseActivationCode("ABCDE-FGHIJ-KLMNO-PQRST"), undefined);
  assert.throws(
    () => billingOptionsFrom({} as never),
    /Not set: LICENCE_PRIVATE_KEY/u,
  );
  const env = {
    AI: { run: () => Promise.reject(new Error("not expected")) },
    DB: database(),
    LICENCE_PRIVATE_KEY: privateKey
      .export({ format: "pem", type: "pkcs8" })
      .toString(),
    MODEL_REQUESTS: { limit: async () => ({ success: true }) },
    MODEL_SUPPLIERS: "cloudflare",
    STRIPE_PRICE_PLANS: '{"price_1":"professional"}',
    STRIPE_SECRET_KEY: "sk_test_123",
    STRIPE_TEST_MODE: "no",
    STRIPE_WEBHOOK_SECRET: "whsec_123",
  };
  assert.equal(billingOptionsFrom(env).testMode, true);
  assert.throws(() =>
    billingOptionsFrom({ ...env, STRIPE_TEST_MODE: "false" }),
  );
  assert.throws(() =>
    billingOptionsFrom({
      ...env,
      STRIPE_SECRET_KEY: "sk_live_123",
      STRIPE_TEST_MODE: "true",
    }),
  );
  assert.throws(() =>
    billingOptionsFrom({
      ...env,
      STRIPE_SECRET_KEY: "rk_test_123",
      STRIPE_TEST_MODE: "false",
    }),
  );
  assert.throws(() =>
    billingOptionsFrom({
      ...env,
      STRIPE_SECRET_KEY: "rk_live_123",
      STRIPE_TEST_MODE: "true",
    }),
  );
  assert.equal(
    billingOptionsFrom({
      ...env,
      STRIPE_SECRET_KEY: "rk_live_123",
      STRIPE_TEST_MODE: "false",
    }).testMode,
    false,
  );
  assert.throws(() =>
    billingOptionsFrom({ ...env, STRIPE_PRICE_PLANS: '{"price_1":"go"}' }),
  );
  assert.throws(() => billingOptionsFrom({ ...env, AI: undefined }));
});

test("only suppliers approved in MODEL_SUPPLIERS are used, whatever keys are set", () => {
  const env = {
    AI: { run: () => Promise.reject(new Error("not expected")) },
    DB: database(),
    DEEPINFRA_API_KEY: "di_test",
    FIREWORKS_API_KEY: "fw_test",
    LICENCE_PRIVATE_KEY: privateKey
      .export({ format: "pem", type: "pkcs8" })
      .toString(),
    MODEL_REQUESTS: { limit: async () => ({ success: true }) },
    MODEL_SUPPLIERS: "deepinfra",
    STRIPE_PRICE_PLANS: '{"price_1":"professional"}',
    STRIPE_SECRET_KEY: "sk_test_123",
    STRIPE_TEST_MODE: "true",
    STRIPE_WEBHOOK_SECRET: "whsec_123",
  };
  assert.deepEqual(billingOptionsFrom(env).suppliers, {
    deepinfra: { apiKey: "di_test" },
    order: ["deepinfra"],
    preferred: "deepinfra",
  });
  const both = billingOptionsFrom({
    ...env,
    MODEL_SUPPLIERS: "fireworks, deepinfra",
  }).suppliers;
  assert.deepEqual(both?.order, ["fireworks", "deepinfra"]);
  assert.equal(both?.preferred, "fireworks");
  assert.equal(both?.cloudflare, undefined);
  assert.ok(both?.deepinfra && both.fireworks);
  const custom = billingOptionsFrom({
    ...env,
    MODEL_SUPPLIERS: "cloudflare, deepinfra, fireworks, deepinfra",
  }).suppliers;
  assert.deepEqual(custom?.order, ["cloudflare", "deepinfra", "fireworks"]);
  assert.equal(custom?.preferred, "cloudflare");
  for (const wrong of ["", "deepinfra,openai", undefined]) {
    assert.throws(
      () => billingOptionsFrom({ ...env, MODEL_SUPPLIERS: wrong as string }),
      /approved suppliers/u,
    );
  }
  assert.throws(
    () => billingOptionsFrom({ ...env, DEEPINFRA_API_KEY: "" }),
    /has its key/u,
  );
  assert.throws(
    () =>
      billingOptionsFrom({
        ...env,
        FIREWORKS_API_KEY: "",
        MODEL_SUPPLIERS: "fireworks, deepinfra",
      }),
    /has its key/u,
  );
});

test("GET /v1/plans returns only configured plans, intervals, free models, and top-up availability", async () => {
  const cfOnly = setUp({
    pricePlans: {
      price_plus_m: "professional",
      price_plus_y: "professional:annual",
      price_pro_m: "pro",
      price_topup_10: "topup:8000000",
    },
  });
  const cfRes = await cfOnly.handle(
    new Request("https://billing.example/v1/plans"),
  );
  assert.equal(cfRes.status, 200);
  const cfBody = (await cfRes.json()) as {
    freeModels: string[];
    freeModelsAvailable: boolean;
    plans: { id: string; intervals: string[]; models: string[] }[];
    topUpAvailable: boolean;
  };
  assert.equal(cfBody.freeModelsAvailable, false);
  assert.deepEqual(cfBody.freeModels, []);
  assert.deepEqual(cfBody.plans[0]?.models, ["deepseek-v4.1-flash", "glm-5.3"]);

  const { handle } = setUp({
    pricePlans: {
      price_plus_m: "professional",
      price_plus_y: "professional:annual",
      price_pro_m: "pro",
      price_topup_10: "topup:8000000",
    },
    suppliers: { deepinfra: { apiKey: "di_test" } },
  });
  const res = await handle(new Request("https://billing.example/v1/plans"));
  assert.equal(res.status, 200);
  const body = (await res.json()) as {
    freeModels: string[];
    freeModelsAvailable: boolean;
    plans: { id: string; intervals: string[]; models: string[] }[];
    topUpAvailable: boolean;
  };
  assert.equal(body.freeModelsAvailable, true);
  assert.equal(body.topUpAvailable, true);
  assert.deepEqual(body.freeModels, ["nemotron-3.5-lightning-free"]);
  // DeepInfra alone serves the whole plan.
  assert.deepEqual(body.plans[0]?.models, [
    "deepseek-v4.1-flash",
    "glm-5.3",
    "kimi-k3.1-pro",
    "nemotron-3.5-lightning-free",
  ]);
  assert.deepEqual(
    body.plans.map((p) => ({ id: p.id, intervals: p.intervals })),
    [
      { id: "professional", intervals: ["annual", "monthly"] },
      { id: "pro", intervals: ["monthly"] },
    ],
  );
});

test("top-up checkout, cumulative partial refunds, and dispute clawbacks work end to end", async () => {
  const { handle, post, webhook } = setUp({
    fetcher: (async () =>
      Response.json({
        url: "https://checkout.stripe.com/c/pay/cs_topup_1",
      })) as unknown as typeof fetch,
    pricePlans: {
      price_plus_m: "professional",
      price_plus_y: "professional:annual",
      price_topup_10: "topup:8000000",
    },
  });
  await webhook(
    event({
      items: {
        data: [
          {
            current_period_end: Math.floor((START + 28 * DAY) / 1_000),
            current_period_start: Math.floor(START / 1_000),
            price: { id: "price_plus_m" },
            quantity: 1,
          },
        ],
      },
    }),
  );
  const { body } = await post("/v1/activate", {
    claim,
    deviceId: randomUUID(),
  });
  const topUpUrlRes = await post("/v1/top-up-url", { licence: body.licence });
  assert.equal(topUpUrlRes.status, 200);
  const topUpUrl = new URL(topUpUrlRes.body.url as string);
  const page = await handle(new Request(topUpUrl.href));
  assert.equal(page.status, 200);
  assert.match(await page.text(), /form method="POST" action="\/top-up"/u);

  const submitted = await handle(
    new Request("https://billing.example/top-up", {
      body: new URLSearchParams({
        exp: topUpUrl.searchParams.get("exp") ?? "",
        sig: topUpUrl.searchParams.get("sig") ?? "",
        sub: topUpUrl.searchParams.get("sub") ?? "",
      }).toString(),
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      method: "POST",
    }),
  );
  assert.equal(submitted.status, 303);
  assert.equal(
    submitted.headers.get("Location"),
    "https://checkout.stripe.com/c/pay/cs_topup_1",
  );

  // Completed Stripe payment checkout credits $8.00 once even when replayed.
  const checkoutDone = {
    data: {
      object: {
        amount_total: 1000,
        id: "cs_topup_1",
        metadata: {
          teyrin_topup_micro_usd: "8000000",
          teyrin_topup_sub: "sub_1",
        },
        mode: "payment",
        payment_intent: "pi_topup_1",
        payment_status: "paid",
      },
    },
    id: "evt_topup_done",
    type: "checkout.session.completed",
  };
  assert.equal((await webhook(checkoutDone)).status, 200);
  assert.equal((await webhook(checkoutDone)).status, 200);
  assert.equal(
    (await post("/v1/usage", { licence: body.licence })).body.topUpBalanceUsd,
    8,
  );

  // £1 cumulative partial refund removes $0.80 -> $7.20.
  const partial1 = {
    data: {
      object: {
        amount: 1000,
        amount_refunded: 100,
        id: "ch_topup_1",
        payment_intent: "pi_topup_1",
      },
    },
    id: "evt_ref_1",
    type: "charge.refunded",
  };
  assert.equal((await webhook(partial1)).status, 200);
  assert.equal((await webhook(partial1)).status, 200);
  assert.equal(
    (await post("/v1/usage", { licence: body.licence })).body.topUpBalanceUsd,
    7.2,
  );

  // £3 cumulative refund removes only the extra £2 ($1.60) -> $5.60.
  const partial2 = {
    data: {
      object: {
        amount: 1000,
        amount_refunded: 300,
        id: "ch_topup_1",
        payment_intent: "pi_topup_1",
      },
    },
    id: "evt_ref_2",
    type: "charge.refunded",
  };
  assert.equal((await webhook(partial2)).status, 200);
  assert.equal(
    (await post("/v1/usage", { licence: body.licence })).body.topUpBalanceUsd,
    5.6,
  );

  // Dispute clears the remaining balance cleanly to $0.00.
  const dispute = {
    data: {
      object: {
        id: "dp_topup_1",
        payment_intent: "pi_topup_1",
      },
    },
    id: "evt_dispute",
    type: "charge.dispute.created",
  };
  assert.equal((await webhook(dispute)).status, 200);
  assert.equal((await webhook(dispute)).status, 200);
  assert.equal(
    (await post("/v1/usage", { licence: body.licence })).body.topUpBalanceUsd,
    0,
  );
});

test("test mode fails closed with 403 unless the matching access key is sent", async () => {
  const closed = setUp({ sandboxAccessKey: undefined });
  for (const req of [
    new Request(
      `https://billing.example/subscribe?plan=professional&claim=${claimHash}`,
    ),
    new Request("https://billing.example/subscribe", {
      body: new URLSearchParams({
        claim: claimHash,
        interval: "monthly",
        plan: "professional",
        seats: "1",
      }).toString(),
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      method: "POST",
    }),
    new Request("https://billing.example/v1/free-pass", {
      body: JSON.stringify({ deviceId: randomUUID() }),
      method: "POST",
    }),
    new Request("https://billing.example/v1/activate", {
      body: JSON.stringify({ claim, deviceId: randomUUID() }),
      method: "POST",
    }),
  ]) {
    const res = await closed.handle(req);
    assert.equal(res.status, 403);
    assert.equal(
      ((await res.json()) as { error: { code: string } }).error.code,
      "sandbox_closed",
    );
  }
});

test("public billing info page, result pages and robots.txt answer over HTTPS without scripts", async () => {
  const closed = setUp({ sandboxAccessKey: undefined });
  const root = await closed.handle(new Request("https://billing.example/"));
  assert.equal(root.status, 200);
  const html = await root.text();
  for (const snippet of [
    "FIELDRADAR LTD",
    "Stripe",
    "£12/month",
    "£30/month",
    "Extra AI Credit — £10 one-off",
    "https://teyrin.app/terms",
    "https://teyrin.app/refunds",
    "https://teyrin.app/privacy",
  ]) {
    assert.ok(html.includes(snippet), `missing ${snippet}`);
  }
  assert.doesNotMatch(html, /<script|paddle|wholesale|\$8|\$6\.50|\$20/iu);

  const rootHead = await closed.handle(
    new Request("https://billing.example/", { method: "HEAD" }),
  );
  assert.equal(rootHead.status, 200);
  assert.equal(await rootHead.text(), "");

  const robots = await closed.handle(
    new Request("https://billing.example/robots.txt"),
  );
  assert.equal(robots.status, 200);
  assert.match(await robots.text(), /Allow: \//u);

  const done = await closed.handle(
    new Request("https://billing.example/checkout-done?kind=subscription"),
  );
  assert.equal(done.status, 200);
  assert.match(await done.text(), /Payment received/u);

  const cancelled = await closed.handle(
    new Request("https://billing.example/checkout-cancelled"),
  );
  assert.equal(cancelled.status, 200);
  assert.match(await cancelled.text(), /Checkout cancelled/u);

  const bareSubscribe = await closed.handle(
    new Request("https://billing.example/subscribe"),
  );
  assert.equal(bareSubscribe.status, 200);
  assert.doesNotMatch(await bareSubscribe.text(), /<script/iu);
});

test("chat returns 502 without reserving spending when no supplier is configured", async () => {
  const { handle, post, webhook } = setUp({ models: undefined, suppliers: {} });
  await webhook(event());
  const { body } = await post("/v1/activate", {
    claim,
    deviceId: randomUUID(),
  });
  const res = await handle(
    new Request("https://billing.example/v1/chat/completions", {
      body: JSON.stringify({
        messages: [{ content: "Hello", role: "user" }],
        model: "deepseek-v4.1-flash",
      }),
      headers: {
        Authorization: `Bearer ${body.licence as string}`,
        "Content-Type": "application/json",
      },
      method: "POST",
    }),
  );
  assert.equal(res.status, 502);
  const err = (await res.json()) as { error: { code: string } };
  assert.equal(err.error.code, "provider_unavailable");
  const usage = await post("/v1/usage", { licence: body.licence });
  assert.equal(usage.body.usedPercent, 0);
});

test("top-up checkout CSP allows Stripe redirect, and async delayed payments credit once paid", async () => {
  const { handle, post, webhook } = setUp({
    pricePlans: {
      price_plus_m: "professional",
      price_topup_10: "topup:8000000",
    },
  });
  await webhook(
    event({
      items: {
        data: [
          {
            current_period_end: Math.floor((START + 30 * DAY) / 1_000),
            current_period_start: Math.floor(START / 1_000),
            price: { id: "price_plus_m" },
            quantity: 1,
          },
        ],
      },
    }),
  );
  const { body } = await post("/v1/activate", {
    claim,
    deviceId: randomUUID(),
  });
  const topUpUrl = await post("/v1/top-up-url", { licence: body.licence });
  assert.equal(topUpUrl.status, 200);
  const page = await handle(new Request(topUpUrl.body.url as string));
  assert.equal(page.status, 200);
  assert.match(
    page.headers.get("Content-Security-Policy") ?? "",
    /form-action 'self' https:\/\/checkout\.stripe\.com/u,
  );

  // Delayed payment method starts unpaid -> credits $0.
  assert.equal(
    (
      await webhook({
        data: {
          object: {
            amount_total: 1000,
            id: "cs_async_1",
            metadata: {
              teyrin_topup_micro_usd: "8000000",
              teyrin_topup_sub: "sub_1",
            },
            mode: "payment",
            payment_intent: "pi_async_1",
            payment_status: "unpaid",
          },
        },
        id: "evt_async_pending",
        type: "checkout.session.completed",
      })
    ).status,
    200,
  );
  assert.equal(
    (await post("/v1/usage", { licence: body.licence })).body.topUpBalanceUsd,
    0,
  );

  // Once delayed payment settles, async_payment_succeeded credits $8.00 idempotently.
  const settled = {
    data: {
      object: {
        amount_total: 1000,
        id: "cs_async_1",
        metadata: {
          teyrin_topup_micro_usd: "8000000",
          teyrin_topup_sub: "sub_1",
        },
        mode: "payment",
        payment_intent: "pi_async_1",
        payment_status: "paid",
      },
    },
    id: "evt_async_paid",
    type: "checkout.session.async_payment_succeeded",
  };
  assert.equal((await webhook(settled)).status, 200);
  assert.equal((await webhook(settled)).status, 200);
  assert.equal(
    (await post("/v1/usage", { licence: body.licence })).body.topUpBalanceUsd,
    8,
  );

  // Stripe du_ dispute prefix also claws back top-up credit (without ending the plan).
  assert.equal(
    (
      await webhook({
        created: Math.floor((START + DAY) / 1_000),
        data: {
          object: {
            id: "du_topup_1",
            payment_intent: "pi_async_1",
          },
        },
        id: "evt_du_topup",
        type: "charge.dispute.created",
      })
    ).status,
    200,
  );
  const afterDispute = await post("/v1/usage", { licence: body.licence });
  assert.equal(afterDispute.status, 200);
  assert.equal(afterDispute.body.topUpBalanceUsd, 0);
});

test("full subscription refunds and du_ disputes (linked via invoice.paid) end the plan and block stale revivals", async () => {
  const { clock, post, webhook } = setUp({
    pricePlans: {
      price_plus_m: "professional",
    },
  });
  await webhook(
    event({
      items: {
        data: [
          {
            current_period_end: Math.floor((START + 30 * DAY) / 1_000),
            current_period_start: Math.floor(START / 1_000),
            price: { id: "price_plus_m" },
            quantity: 1,
          },
        ],
      },
    }),
  );
  // Link invoice payment_intent + charge ID using Basil invoice.paid shape.
  assert.equal(
    (
      await webhook({
        created: Math.floor(START / 1_000),
        data: {
          object: {
            customer: "cus_1",
            id: "in_1",
            lines: {
              data: [
                {
                  period: { end: Math.floor((START + 30 * DAY) / 1_000) },
                },
              ],
            },
            parent: { subscription_details: { subscription: "sub_1" } },
            payments: {
              data: [
                {
                  payment: {
                    charge: "ch_sub_1",
                    payment_intent: "pi_sub_1",
                  },
                },
              ],
            },
          },
        },
        id: "evt_inv_1",
        type: "invoice.paid",
      })
    ).status,
    200,
  );
  const { body } = await post("/v1/activate", {
    claim,
    deviceId: randomUUID(),
  });
  assert.equal(
    (await post("/v1/usage", { licence: body.licence })).status,
    200,
  );

  // Partial refund on subscription leaves it active.
  clock.now = START + 2 * DAY;
  assert.equal(
    (
      await webhook({
        created: Math.floor(clock.now / 1_000),
        data: {
          object: {
            amount: 1200,
            amount_refunded: 200,
            customer: "cus_1",
            id: "ch_sub_1",
            payment_intent: "pi_sub_1",
          },
        },
        id: "evt_sub_partial_ref",
        type: "charge.refunded",
      })
    ).status,
    200,
  );
  assert.equal(
    (await post("/v1/usage", { licence: body.licence })).status,
    200,
  );

  // Late du_ dispute with only charge ID (no customer field!) ends the subscription immediately.
  clock.now = START + 10 * DAY;
  assert.equal(
    (
      await webhook({
        created: Math.floor(clock.now / 1_000),
        data: {
          object: {
            charge: "ch_sub_1",
            id: "du_sub_late_1",
          },
        },
        id: "evt_sub_du_dispute",
        type: "charge.dispute.created",
      })
    ).status,
    200,
  );
  const revoked = await post("/v1/usage", { licence: body.licence });
  assert.equal(revoked.status, 410);
  assert.equal(revoked.body.error.code, "subscription_ended");

  // Stale active update for the same refunded billing period must NOT revive access.
  clock.now = START + 11 * DAY;
  await webhook(
    event(
      {
        items: {
          data: [
            {
              current_period_end: Math.floor((START + 30 * DAY) / 1_000),
              current_period_start: Math.floor(START / 1_000),
              price: { id: "price_plus_m" },
              quantity: 1,
            },
          ],
        },
      },
      clock.now,
    ),
  );
  assert.equal(
    (await post("/v1/usage", { licence: body.licence })).status,
    410,
  );

  // A genuinely new future billing cycle re-enables access cleanly.
  clock.now = START + 35 * DAY;
  await webhook(
    event(
      {
        items: {
          data: [
            {
              current_period_end: Math.floor((START + 65 * DAY) / 1_000),
              current_period_start: Math.floor((START + 35 * DAY) / 1_000),
              price: { id: "price_plus_m" },
              quantity: 1,
            },
          ],
        },
      },
      clock.now,
    ),
  );
  assert.equal(
    (await post("/v1/usage", { licence: body.licence })).status,
    200,
  );
});

test("switching monthly, annual, Plus and Pro mid-month preserves cycle_anchor and never resets spending", async () => {
  let charge = 5_000_000;
  const { clock, handle, post, webhook } = setUp({
    models: {
      run: async () =>
        new Response(
          [
            `data: ${JSON.stringify({
              choices: [{ delta: { content: "OK" } }],
              usage: {
                cached_tokens: 0,
                completion_tokens: 0,
                prompt_tokens: 0,
              },
            })}`,
            "data: [DONE]",
          ].join("\n\n") + "\n\n",
        ),
    },
    pricePlans: {
      price_plus_m: "professional",
      price_plus_y: "professional:annual",
      price_pro_m: "pro",
    },
    suppliers: {
      fireworks: { apiKey: "fw_test" },
    },
    fetcher: (async () =>
      new Response(
        `data: ${JSON.stringify({
          choices: [{ delta: { content: "OK" } }],
          usage: {
            completion_tokens: Math.round(charge / 0.2),
            prompt_tokens: 0,
          },
        })}\n\ndata: [DONE]\n\n`,
        { headers: { "Content-Type": "text/event-stream" }, status: 200 },
      )) as unknown as typeof fetch,
  });

  await webhook(
    event({
      items: {
        data: [
          {
            current_period_end: Math.floor((START + 30 * DAY) / 1_000),
            current_period_start: Math.floor(START / 1_000),
            price: { id: "price_plus_m" },
            quantity: 1,
          },
        ],
      },
    }),
  );
  const { body } = await post("/v1/activate", {
    claim,
    deviceId: randomUUID(),
  });
  const callChat = async (maxTokens = 100) => {
    const res = await handle(
      new Request("https://billing.example/v1/chat/completions", {
        body: JSON.stringify({
          max_tokens: maxTokens,
          messages: [{ content: "Hi", role: "user" }],
          model: "deepseek-v4.1-flash",
        }),
        headers: {
          Authorization: `Bearer ${body.licence as string}`,
          "Content-Type": "application/json",
        },
        method: "POST",
      }),
    );
    if (res.ok) await res.text();
    return res;
  };

  // Spend ~$1.00 on Plus Monthly (weekly cap on Plus is ~$1.95).
  charge = 1_000_000;
  assert.equal((await callChat()).status, 200);
  const beforeSwitch = await post("/v1/usage", { licence: body.licence });
  const initialPct = beforeSwitch.body.usedPercent as number;
  assert.ok(initialPct > 0);

  // Switch Plus Monthly -> Plus Yearly 7 days later: spending must NOT reset!
  clock.now = START + 7 * DAY;
  await webhook(
    event(
      {
        items: {
          data: [
            {
              current_period_end: Math.floor((START + 372 * DAY) / 1_000),
              current_period_start: Math.floor(clock.now / 1_000),
              price: { id: "price_plus_y" },
              quantity: 1,
            },
          ],
        },
      },
      clock.now,
    ),
  );
  const afterYearly = await post("/v1/usage", { licence: body.licence });
  assert.equal(afterYearly.body.usedPercent, initialPct);
  assert.equal(afterYearly.body.resetsAt, beforeSwitch.body.resetsAt);

  // Switch back to Plus Monthly 7 days later: still same anchor and spent percentage!
  clock.now = START + 14 * DAY;
  await webhook(
    event(
      {
        items: {
          data: [
            {
              current_period_end: Math.floor((START + 44 * DAY) / 1_000),
              current_period_start: Math.floor(clock.now / 1_000),
              price: { id: "price_plus_m" },
              quantity: 1,
            },
          ],
        },
      },
      clock.now,
    ),
  );
  const afterBackToMonthly = await post("/v1/usage", { licence: body.licence });
  assert.equal(afterBackToMonthly.body.usedPercent, initialPct);
  assert.equal(afterBackToMonthly.body.resetsAt, beforeSwitch.body.resetsAt);

  // Upgrade to Pro: existing ~$1.00 spend stays counted against Pro's larger monthly allowance!
  await webhook(
    event(
      {
        items: {
          data: [
            {
              current_period_end: Math.floor((START + 44 * DAY) / 1_000),
              current_period_start: Math.floor(clock.now / 1_000),
              price: { id: "price_pro_m" },
              quantity: 1,
            },
          ],
        },
      },
      clock.now + 1_000,
    ),
  );
  const afterPro = await post("/v1/usage", { licence: body.licence });
  assert.ok((afterPro.body.usedPercent as number) > 0);
  assert.ok((afterPro.body.usedPercent as number) < initialPct);
  assert.equal(afterPro.body.resetsAt, beforeSwitch.body.resetsAt);
});

test("Finding 7: out-of-order top-up refunds never cancel the base plan and reconcile credit accurately across orderings", async () => {
  const topUpSession = (pi: string, subId = "sub_1") => ({
    created: Math.floor((START + DAY) / 1_000),
    data: {
      object: {
        amount_total: 1000,
        customer: "cus_1",
        id: `cs_${pi}`,
        metadata: {
          teyrin_topup_micro_usd: "8000000",
          teyrin_topup_sub: subId,
        },
        mode: "payment",
        payment_intent: pi,
        payment_status: "paid",
      },
    },
    id: `evt_topup_${pi}`,
    type: "checkout.session.completed",
  });
  const topUpRefund = (
    pi: string,
    ch: string,
    refunded: number,
    total = 1000,
  ) => ({
    created: Math.floor((START + 2 * DAY) / 1_000),
    data: {
      object: {
        amount: total,
        amount_refunded: refunded,
        customer: "cus_1",
        id: ch,
        payment_intent: pi,
      },
    },
    id: `evt_ref_${ch}_${refunded}`,
    type: "charge.refunded",
  });

  // Case A: Full top-up refund arrives BEFORE the top-up checkout event.
  // Base subscription MUST stay active AND top-up balance MUST end at $0.
  for (const order of [
    ["refund_first", "paid_second"],
    ["paid_first", "refund_second"],
    ["refund_first", "paid_second", "dup_refund", "dup_paid"],
  ] as const) {
    const { post, webhook } = setUp({
      pricePlans: {
        price_plus_m: "professional",
        price_topup_10: "topup:8000000",
      },
    });
    await webhook(
      event({
        items: {
          data: [
            {
              current_period_end: Math.floor((START + 30 * DAY) / 1_000),
              current_period_start: Math.floor(START / 1_000),
              price: { id: "price_plus_m" },
              quantity: 1,
            },
          ],
        },
      }),
    );
    const { body } = await post("/v1/activate", {
      claim,
      deviceId: randomUUID(),
    });
    for (const step of order) {
      if (
        step === "refund_first" ||
        step === "refund_second" ||
        step === "dup_refund"
      ) {
        assert.equal(
          (await webhook(topUpRefund("pi_tu_1", "ch_tu_1", 1000))).status,
          200,
        );
      } else {
        assert.equal((await webhook(topUpSession("pi_tu_1"))).status, 200);
      }
    }
    const usage = await post("/v1/usage", { licence: body.licence });
    assert.equal(usage.status, 200, order.join(","));
    assert.equal(usage.body.topUpBalanceUsd, 0, order.join(","));
  }

  // Case B: Out-of-order dispute for one of TWO subscriptions on the same customer
  // only revokes the exact refunded subscription once its invoice link arrives.
  const { post, webhook } = setUp({
    pricePlans: { price_plus_m: "professional" },
  });
  const claim2 = "d".repeat(43);
  const claimHash2 = createHash("sha256").update(claim2).digest("hex");
  await webhook(
    event({
      id: "sub_1",
      items: {
        data: [
          {
            current_period_end: Math.floor((START + 30 * DAY) / 1_000),
            current_period_start: Math.floor(START / 1_000),
            price: { id: "price_plus_m" },
            quantity: 1,
          },
        ],
      },
    }),
  );
  await webhook(
    event({
      id: "sub_2",
      items: {
        data: [
          {
            current_period_end: Math.floor((START + 60 * DAY) / 1_000),
            current_period_start: Math.floor(START / 1_000),
            price: { id: "price_plus_m" },
            quantity: 1,
          },
        ],
      },
      metadata: { teyrin_claim: claimHash2 },
    }),
  );
  const lic1 = (await post("/v1/activate", { claim, deviceId: randomUUID() }))
    .body.licence;
  const lic2 = (
    await post("/v1/activate", { claim: claim2, deviceId: randomUUID() })
  ).body.licence;

  // Dispute for sub_1's charge arrives BEFORE sub_1's invoice.paid link.
  // Neither subscription should be revoked blindly yet.
  await webhook({
    created: Math.floor((START + 3 * DAY) / 1_000),
    data: {
      object: {
        charge: "ch_only_sub1",
        customer: "cus_1",
        id: "du_early_1",
        payment_intent: "pi_only_sub1",
      },
    },
    id: "evt_dispute_early",
    type: "charge.dispute.created",
  });
  assert.equal((await post("/v1/usage", { licence: lic1 })).status, 200);
  assert.equal((await post("/v1/usage", { licence: lic2 })).status, 200);

  // Now invoice.paid links pi_only_sub1 to sub_1 -> ONLY sub_1 is revoked; sub_2 stays active!
  await webhook({
    created: Math.floor((START + 4 * DAY) / 1_000),
    data: {
      object: {
        customer: "cus_1",
        id: "in_only_sub1",
        parent: { subscription_details: { subscription: "sub_1" } },
        payments: {
          data: [
            {
              payment: {
                charge: "ch_only_sub1",
                payment_intent: "pi_only_sub1",
              },
            },
          ],
        },
      },
    },
    id: "evt_inv_late",
    type: "invoice.paid",
  });
  assert.equal((await post("/v1/usage", { licence: lic1 })).status, 410);
  assert.equal((await post("/v1/usage", { licence: lic2 })).status, 200);
});

test("Finding 8: injected SQL failures roll back atomic batches so retries converge to exact balances and counters", async () => {
  // 1. Fail on top_up_transactions insert (after top_up_credits update in batch) -> full rollback!
  let failNext = true;
  const topUpDb = database({
    failOnSql: (sql) => {
      if (failNext && sql.includes("INSERT INTO top_up_transactions")) {
        failNext = false;
        return true;
      }
      return false;
    },
  });
  const topUpStore = new BillingStore(topUpDb);
  await assert.rejects(() =>
    topUpStore.applyTopUp({
      amount: 8_000_000,
      now: START,
      subscriptionId: "sub_1",
      transactionId: "pi_atomic_1",
    }),
  );
  assert.equal(await topUpStore.topUpBalance("sub_1"), 0);
  // Replay succeeds and credits once; second replay is idempotent no-op.
  assert.equal(
    await topUpStore.applyTopUp({
      amount: 8_000_000,
      now: START,
      subscriptionId: "sub_1",
      transactionId: "pi_atomic_1",
    }),
    true,
  );
  assert.equal(
    await topUpStore.applyTopUp({
      amount: 8_000_000,
      now: START,
      subscriptionId: "sub_1",
      transactionId: "pi_atomic_1",
    }),
    false,
  );
  assert.equal(await topUpStore.topUpBalance("sub_1"), 8_000_000);

  // 2. Fail on clawBackTopUp second write -> full rollback, then clean replay.
  let failClaw = true;
  const clawDb = database({
    failOnSql: (sql) => {
      if (failClaw && sql.includes("INSERT INTO top_up_refunds")) {
        failClaw = false;
        return true;
      }
      return false;
    },
  });
  const clawStore = new BillingStore(clawDb);
  await clawStore.applyTopUp({
    amount: 8_000_000,
    now: START,
    subscriptionId: "sub_1",
    transactionId: "pi_atomic_2",
  });
  await assert.rejects(() =>
    clawStore.clawBackTopUp({
      adjustmentId: "adj_1",
      now: START + 1000,
      transactionId: "pi_atomic_2",
      type: "full",
    }),
  );
  assert.equal(await clawStore.topUpBalance("sub_1"), 8_000_000);
  assert.equal(
    await clawStore.clawBackTopUp({
      adjustmentId: "adj_1",
      now: START + 1000,
      transactionId: "pi_atomic_2",
      type: "full",
    }),
    true,
  );
  assert.equal(await clawStore.topUpBalance("sub_1"), 0);

  // 3. Fail between monthly spending and window spending inside settleReservation -> full rollback!
  let failWindow = true;
  const settleDb = database({
    failOnSql: (sql) => {
      if (
        failWindow &&
        sql.includes("model_window_spending") &&
        sql.includes("'week'")
      ) {
        failWindow = false;
        return true;
      }
      return false;
    },
  });
  const settleStore = new BillingStore(settleDb);
  await assert.rejects(() =>
    settleStore.settleReservation({
      cost: 100,
      fiveHourKey: 10,
      now: START,
      period: 1,
      reservationId: "res_atomic_1",
      source: "plan",
      subscriptionId: "sub_1",
      weekKey: 2,
    }),
  );
  assert.equal(await settleStore.spending("sub_1", 1), 0);
  assert.equal(await settleStore.windowSpending("sub_1", "5h", 10), 0);
  assert.equal(await settleStore.windowSpending("sub_1", "week", 2), 0);

  // Replay twice -> exact 100 across monthly, 5h, and weekly counters.
  for (let i = 0; i < 2; i += 1) {
    await settleStore.settleReservation({
      cost: 100,
      fiveHourKey: 10,
      now: START,
      period: 1,
      reservationId: "res_atomic_1",
      source: "plan",
      subscriptionId: "sub_1",
      weekKey: 2,
    });
  }
  assert.equal(await settleStore.spending("sub_1", 1), 100);
  assert.equal(await settleStore.windowSpending("sub_1", "5h", 10), 100);
  assert.equal(await settleStore.windowSpending("sub_1", "week", 2), 100);
});

test("B03 & B06: unused top-up credit carries over on fresh checkout, rejects foreign customer, claws back late refunds, and honours monthly-only flag", async () => {
  const db = database();
  const { handle, webhook } = setUp({
    annualPlansEnabled: false,
    database: db,
    pricePlans: {
      price_plus: "professional",
      price_plus_annual: "professional:annual",
      price_topup: "topup:8000000",
    },
  });

  // 1. Monthly-only launch flag removes annual intervals from /v1/plans and rejects annual /subscribe.
  const plansRes = await handle(
    new Request("https://billing.example/v1/plans"),
  );
  const plansBody = (await plansRes.json()) as {
    readonly plans: readonly {
      readonly id: string;
      readonly intervals: readonly string[];
    }[];
  };
  for (const plan of plansBody.plans) {
    assert.deepEqual(plan.intervals, ["monthly"]);
  }
  const annualCheckout = await handle(
    new Request(
      `https://billing.example/subscribe?plan=professional&interval=annual&claim=${"a".repeat(64)}&key=${SANDBOX_KEY}`,
    ),
  );
  assert.equal(annualCheckout.status, 400);

  // 2. Customer 1 subscribes (sub_old), buys $8 top-up, cancels sub_old.
  await webhook({
    created: Math.floor(START / 1_000),
    data: {
      object: {
        customer: "cus_carry_1",
        id: "sub_old",
        items: {
          data: [
            {
              current_period_end: Math.floor((START + 30 * DAY) / 1_000),
              current_period_start: Math.floor(START / 1_000),
              price: { id: "price_plus" },
              quantity: 1,
            },
          ],
        },
        metadata: { teyrin_app: "teyrin", teyrin_claim: "1".repeat(64) },
        status: "active",
      },
    },
    id: "evt_b03_sub_old",
    type: "customer.subscription.created",
  });
  await webhook({
    created: Math.floor((START + 1_000) / 1_000),
    data: {
      object: {
        amount_total: 1000,
        id: "cs_b03_topup",
        metadata: {
          teyrin_topup_micro_usd: "8000000",
          teyrin_topup_sub: "sub_old",
        },
        mode: "payment",
        payment_intent: "pi_b03_topup",
        payment_status: "paid",
      },
    },
    id: "evt_b03_topup",
    type: "checkout.session.completed",
  });
  await webhook({
    created: Math.floor((START + 2_000) / 1_000),
    data: {
      object: {
        canceled_at: Math.floor((START + 2_000) / 1_000),
        customer: "cus_carry_1",
        id: "sub_old",
        items: {
          data: [
            {
              current_period_end: Math.floor((START + 30 * DAY) / 1_000),
              current_period_start: Math.floor(START / 1_000),
              price: { id: "price_plus" },
              quantity: 1,
            },
          ],
        },
        metadata: { teyrin_app: "teyrin" },
        status: "canceled",
      },
    },
    id: "evt_b03_cancel",
    type: "customer.subscription.deleted",
  });

  // 3. A DIFFERENT customer starts a subscription -> MUST NOT inherit cus_carry_1's $8.
  await webhook({
    created: Math.floor((START + 3_000) / 1_000),
    data: {
      object: {
        customer: "cus_stranger",
        id: "sub_stranger",
        items: {
          data: [
            {
              current_period_end: Math.floor((START + 30 * DAY) / 1_000),
              current_period_start: Math.floor(START / 1_000),
              price: { id: "price_plus" },
              quantity: 1,
            },
          ],
        },
        metadata: { teyrin_app: "teyrin", teyrin_claim: "2".repeat(64) },
        status: "active",
      },
    },
    id: "evt_b03_stranger",
    type: "customer.subscription.created",
  });
  const store = new BillingStore(db);
  assert.equal(await store.topUpBalance("sub_stranger"), 0);
  assert.equal(await store.topUpBalance("sub_old"), 8_000_000);

  // 4. Original customer starts a fresh checkout (sub_new) -> $8 transfers ONCE.
  const subNewEvent = {
    created: Math.floor((START + 4_000) / 1_000),
    data: {
      object: {
        customer: "cus_carry_1",
        id: "sub_new",
        items: {
          data: [
            {
              current_period_end: Math.floor((START + 35 * DAY) / 1_000),
              current_period_start: Math.floor((START + 4_000) / 1_000),
              price: { id: "price_plus" },
              quantity: 1,
            },
          ],
        },
        metadata: { teyrin_app: "teyrin", teyrin_claim: "3".repeat(64) },
        status: "active",
      },
    },
    id: "evt_b03_sub_new",
    type: "customer.subscription.created",
  };
  await webhook(subNewEvent);
  await webhook(subNewEvent); // Duplicate replay must stay idempotent!
  assert.equal(await store.topUpBalance("sub_old"), 0);
  assert.equal(await store.topUpBalance("sub_new"), 8_000_000);

  // 5. Late full refund of the original top-up payment follows the transfer link and claws back from sub_new!
  await webhook({
    created: Math.floor((START + 5_000) / 1_000),
    data: {
      object: {
        amount: 1000,
        amount_refunded: 1000,
        customer: "cus_carry_1",
        id: "ch_b03_topup",
        payment_intent: "pi_b03_topup",
        refunded: true,
      },
    },
    id: "evt_b03_late_refund",
    type: "charge.refunded",
  });
  assert.equal(await store.topUpBalance("sub_new"), 0);
});

test("E07 & E08: partial out-of-order top-up refund, unknown pending refund visibility, and revokeSubscriptionByCharge rollback", async () => {
  const db = database();
  const { webhook } = setUp({
    database: db,
    pricePlans: {
      price_plus: "professional",
      price_topup: "topup:8000000",
    },
  });

  // 1. Out-of-order partial top-up refund arrives BEFORE checkout -> exact partial clawback.
  await webhook({
    created: Math.floor((START + 1_000) / 1_000),
    data: {
      object: {
        amount: 1000,
        amount_refunded: 250,
        customer: "cus_part",
        id: "ch_part_1",
        payment_intent: "pi_part_1",
      },
    },
    id: "evt_part_ref_first",
    type: "charge.refunded",
  });
  // Before payment arrives, pending_refunds holds the unresolved adjustment.
  const pendingRows = await db
    .prepare("SELECT adjustment_id, payment_intent FROM pending_refunds")
    .all<{ adjustment_id: string; payment_intent: string }>();
  assert.equal(pendingRows.results.length, 1);
  assert.equal(pendingRows.results[0]?.payment_intent, "pi_part_1");

  await webhook({
    created: Math.floor((START + 2_000) / 1_000),
    data: {
      object: {
        amount_total: 1000,
        customer: "cus_part",
        id: "cs_part_1",
        metadata: {
          teyrin_topup_micro_usd: "8000000",
          teyrin_topup_sub: "sub_part",
        },
        mode: "payment",
        payment_intent: "pi_part_1",
        payment_status: "paid",
      },
    },
    id: "evt_part_paid_second",
    type: "checkout.session.completed",
  });
  const store = new BillingStore(db);
  assert.equal(await store.topUpBalance("sub_part"), 6_000_000);

  // Unknown payment refund stays visible in pending_refunds without revoking anything.
  await webhook({
    created: Math.floor((START + 3_000) / 1_000),
    data: {
      object: {
        amount: 1200,
        amount_refunded: 1200,
        customer: "cus_unknown",
        id: "ch_unknown_never",
        payment_intent: "pi_unknown_never",
        refunded: true,
      },
    },
    id: "evt_unknown_ref",
    type: "charge.refunded",
  });
  const stillPending = await db
    .prepare("SELECT payment_intent FROM pending_refunds")
    .all<{ payment_intent: string }>();
  assert.ok(
    stillPending.results.some((r) => r.payment_intent === "pi_unknown_never"),
  );

  // 2. E08: Fault injection on revokeSubscriptionByCharge rolls back cleanly, then converges on replay.
  let failRevokeUpdate = true;
  const revDb = database({
    failOnSql: (sql) => {
      if (failRevokeUpdate && sql.includes("UPDATE subscriptions")) {
        failRevokeUpdate = false;
        return true;
      }
      return false;
    },
  });
  const revStore = new BillingStore(revDb);
  await revStore.apply({
    customerId: "cus_r",
    eventAt: new Date(START).toISOString(),
    id: "sub_r",
    paidThrough: START + 30 * DAY,
    plan: "professional",
    seats: 1,
    status: "active",
  });
  await revStore.recordChargeLink({
    chargeId: "ch_r",
    customerId: "cus_r",
    now: START,
    paymentIntent: "pi_r",
    subscriptionId: "sub_r",
  });
  await assert.rejects(() =>
    revStore.revokeSubscriptionByCharge({
      chargeId: "ch_r",
      eventAt: new Date(START + 1000).toISOString(),
      now: START + 1000,
      paymentIntent: "pi_r",
      reason: "test_rev",
    }),
  );
  assert.equal((await revStore.byId("sub_r"))?.status, "active");
  const revRow = await revDb
    .prepare("SELECT COUNT(*) AS n FROM revoked_subscriptions")
    .first<{ n: number }>();
  assert.equal(revRow?.n, 0);
  // Replay succeeds atomically.
  assert.deepEqual(
    await revStore.revokeSubscriptionByCharge({
      chargeId: "ch_r",
      eventAt: new Date(START + 1000).toISOString(),
      now: START + 1000,
      paymentIntent: "pi_r",
      reason: "test_rev",
    }),
    ["sub_r"],
  );
  assert.equal((await revStore.byId("sub_r"))?.status, "canceled");
});

test("Stripe Basil / Managed Payments invoice-linked refunds revoke subscription without expanded payments", async () => {
  const db = database();
  const stripeDeletes: string[] = [];
  const { webhook } = setUp({
    database: db,
    fetcher: async (input, init) => {
      if (init?.method === "DELETE") {
        stripeDeletes.push(String(input));
        return new Response(
          JSON.stringify({ id: "sub_basil", status: "canceled" }),
          {
            headers: { "Content-Type": "application/json" },
            status: 200,
          },
        );
      }
      throw new Error(`Unexpected fetch: ${String(input)}`);
    },
    pricePlans: { price_plus: "professional" },
  });

  // 1. Subscription created + Basil invoice.paid (no payment_intent/payments.data expanded!)
  await webhook({
    created: Math.floor(START / 1_000),
    data: {
      object: {
        customer: "cus_basil",
        id: "sub_basil",
        items: {
          data: [
            {
              current_period_end: Math.floor((START + 30 * DAY) / 1_000),
              current_period_start: Math.floor(START / 1_000),
              price: { id: "price_plus" },
              quantity: 1,
            },
          ],
        },
        metadata: { teyrin_app: "teyrin", teyrin_claim: "a".repeat(64) },
        status: "active",
      },
    },
    id: "evt_basil_sub",
    type: "customer.subscription.created",
  });
  await webhook({
    created: Math.floor((START + 1_000) / 1_000),
    data: {
      object: {
        customer: "cus_basil",
        id: "in_basil_1",
        lines: {
          data: [
            {
              period: { end: Math.floor((START + 30 * DAY) / 1_000) },
            },
          ],
        },
        parent: { subscription_details: { subscription: "sub_basil" } },
      },
    },
    id: "evt_basil_inv",
    type: "invoice.paid",
  });
  // 2. charge.succeeded links pi_ & ch_ to in_basil_1 (propagating sub_basil)
  await webhook({
    created: Math.floor((START + 2_000) / 1_000),
    data: {
      object: {
        customer: "cus_basil",
        id: "ch_basil_1",
        invoice: "in_basil_1",
        payment_intent: "pi_basil_1",
      },
    },
    id: "evt_basil_chg",
    type: "charge.succeeded",
  });
  // 3. Full refund arrives WITHOUT customer.subscription.deleted -> must revoke immediately!
  await webhook({
    created: Math.floor((START + 3_000) / 1_000),
    data: {
      object: {
        amount: 1200,
        amount_refunded: 1200,
        customer: "cus_basil",
        id: "ch_basil_1",
        invoice: "in_basil_1",
        payment_intent: "pi_basil_1",
      },
    },
    id: "evt_basil_ref",
    type: "charge.refunded",
  });

  const store = new BillingStore(db);
  assert.equal((await store.byId("sub_basil"))?.status, "canceled");
  const pending = await db
    .prepare("SELECT COUNT(*) AS n FROM pending_refunds")
    .first<{ n: number }>();
  assert.equal(pending?.n, 0);
});

test("B03: returning subscriber reuses verified Stripe customer ID and transfers $8 top-up credit once (with late-refund clawback)", async () => {
  const db = database();
  const stripePosts: { body: string; path: string }[] = [];
  const fetcher: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url.endsWith("/checkout/sessions")) {
      stripePosts.push({
        body: String(init?.body ?? ""),
        path: "/checkout/sessions",
      });
      return new Response(
        JSON.stringify({ url: "https://checkout.stripe.com/c/pay/cs_resub" }),
        { status: 200 },
      );
    }
    throw new Error(`Unexpected fetch: ${url}`);
  };
  const deviceId = "11111111-1111-4111-8111-111111111111";
  const { clock, handle, webhook } = setUp({
    database: db,
    fetcher,
    pricePlans: {
      price_pro: "professional",
      price_topup: "topup:8000000",
    },
    testMode: false,
  });

  // 1. Original subscription under cus_returning + activate device
  const claim1 = "a".repeat(43);
  const claimHash1 = createHash("sha256").update(claim1).digest("hex");
  await webhook({
    created: Math.floor(START / 1_000),
    data: {
      object: {
        customer: "cus_returning",
        id: "sub_old_1",
        items: {
          data: [
            {
              current_period_end: Math.floor((START + 30 * DAY) / 1_000),
              current_period_start: Math.floor(START / 1_000),
              price: { id: "price_pro" },
              quantity: 1,
            },
          ],
        },
        metadata: { teyrin_app: "teyrin", teyrin_claim: claimHash1 },
        status: "active",
      },
    },
    id: "evt_b03_sub1",
    type: "customer.subscription.created",
  });
  const act1 = await handle(
    new Request("https://billing.example/v1/activate", {
      body: JSON.stringify({ claim: claim1, deviceId }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    }),
  );
  assert.equal(act1.status, 200);
  const { licence: oldLicence } = (await act1.json()) as { licence: string };

  // 2. Buy $8 top-up credit on sub_old_1
  await webhook({
    created: Math.floor((START + 1_000) / 1_000),
    data: {
      object: {
        amount_total: 1000,
        customer: "cus_returning",
        id: "cs_topup_b03",
        metadata: {
          teyrin_topup_micro_usd: "8000000",
          teyrin_topup_sub: "sub_old_1",
        },
        mode: "payment",
        payment_intent: "pi_topup_b03",
        payment_status: "paid",
      },
    },
    id: "evt_b03_topup",
    type: "checkout.session.completed",
  });

  // 3. Cancel old subscription
  await webhook({
    created: Math.floor((START + 2_000) / 1_000),
    data: {
      object: {
        customer: "cus_returning",
        id: "sub_old_1",
        items: {
          data: [
            {
              current_period_end: Math.floor((START + 30 * DAY) / 1_000),
              current_period_start: Math.floor(START / 1_000),
              price: { id: "price_pro" },
              quantity: 1,
            },
          ],
        },
        metadata: { teyrin_app: "teyrin", teyrin_claim: claimHash1 },
        status: "canceled",
      },
    },
    id: "evt_b03_cancel",
    type: "customer.subscription.deleted",
  });
  void clock;

  // 4. Returning subscriber requests signed resubscribe URL using ended licence
  const claim2 = "b".repeat(43);
  const claimHash2 = createHash("sha256").update(claim2).digest("hex");
  const resubRes = await handle(
    new Request("https://billing.example/v1/resubscribe-url", {
      body: JSON.stringify({
        claim: claimHash2,
        interval: "monthly",
        licence: oldLicence,
        plan: "professional",
        seats: 1,
      }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    }),
  );
  assert.equal(resubRes.status, 200);
  const { url: resubUrl } = (await resubRes.json()) as { url: string };
  const parsedResub = new URL(resubUrl);
  assert.equal(parsedResub.pathname, "/subscribe");
  assert.equal(parsedResub.searchParams.get("prev"), "sub_old_1");

  // Tampered prev parameter must fail closed (400)
  const tampered = new URL(resubUrl);
  tampered.searchParams.set("prev", "sub_other");
  assert.equal((await handle(new Request(tampered.href))).status, 400);

  // GET /subscribe renders confirmation page with hidden prev/exp/sig fields
  const confirmRes = await handle(new Request(resubUrl));
  assert.equal(confirmRes.status, 200);
  const confirmHtml = await confirmRes.text();
  assert.match(confirmHtml, /name="prev" value="sub_old_1"/u);

  // POST /subscribe passes verified customer=cus_returning to Stripe Checkout
  const form = new URLSearchParams({
    claim: claimHash2,
    exp: parsedResub.searchParams.get("exp")!,
    interval: "monthly",
    plan: "professional",
    prev: parsedResub.searchParams.get("prev")!,
    seats: "1",
    sig: parsedResub.searchParams.get("sig")!,
  });
  const postRes = await handle(
    new Request("https://billing.example/subscribe", {
      body: form.toString(),
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      method: "POST",
    }),
  );
  assert.equal(postRes.status, 303);
  assert.equal(stripePosts.length, 1);
  const sentParams = new URLSearchParams(stripePosts[0]!.body);
  assert.equal(sentParams.get("customer"), "cus_returning");

  // 5. Stripe creates new subscription on cus_returning; $8 transfers once (idempotent on replay)
  const newSubEvt = {
    created: Math.floor((START + 5_000) / 1_000),
    data: {
      object: {
        customer: "cus_returning",
        id: "sub_new_2",
        items: {
          data: [
            {
              current_period_end: Math.floor((START + 30 * DAY) / 1_000),
              current_period_start: Math.floor((START + 5_000) / 1_000),
              price: { id: "price_pro" },
              quantity: 1,
            },
          ],
        },
        metadata: { teyrin_app: "teyrin", teyrin_claim: claimHash2 },
        status: "active",
      },
    },
    id: "evt_b03_sub2",
    type: "customer.subscription.created",
  };
  await webhook(newSubEvt);
  await webhook(newSubEvt); // duplicate replay

  const store = new BillingStore(db);
  assert.equal(await store.topUpBalance("sub_old_1"), 0);
  assert.equal(await store.topUpBalance("sub_new_2"), 8_000_000);

  // 6. Late refund on old top-up follows the transfer chain and leaves $0 spendable credit
  await webhook({
    created: Math.floor((START + 6_000) / 1_000),
    data: {
      object: {
        amount: 1000,
        amount_refunded: 1000,
        customer: "cus_returning",
        id: "ch_topup_b03",
        payment_intent: "pi_topup_b03",
      },
    },
    id: "evt_b03_topup_refund",
    type: "charge.refunded",
  });
  assert.equal(await store.topUpBalance("sub_old_1"), 0);
  assert.equal(await store.topUpBalance("sub_new_2"), 0);
});

test("B04: fixed 5-hour UTC and Monday 00:00 UTC weekly windows reset cleanly at boundaries without refilling monthly allowance", async () => {
  const db = database();
  // Sunday 2026-12-27 23:59:59.999Z -> 1ms before Monday 00:00:00.000Z
  const mondayUtc = Date.UTC(2026, 11, 28, 0, 0, 0, 0);
  const deviceId = "22222222-2222-4222-8222-222222222222";
  const { clock, handle, webhook } = setUp({
    database: db,
    testMode: false,
  });
  clock.now = mondayUtc - 1;
  const claim = "d".repeat(43);
  const claimHash = createHash("sha256").update(claim).digest("hex");
  await webhook({
    created: Math.floor((mondayUtc - 5 * DAY) / 1_000),
    data: {
      object: {
        customer: "cus_b04",
        id: "sub_b04",
        items: {
          data: [
            {
              current_period_end: Math.floor((mondayUtc + 25 * DAY) / 1_000),
              current_period_start: Math.floor((mondayUtc - 5 * DAY) / 1_000),
              price: { id: "price_pro" },
              quantity: 1,
            },
          ],
        },
        metadata: { teyrin_app: "teyrin", teyrin_claim: claimHash },
        status: "active",
      },
    },
    id: "evt_b04_sub",
    type: "customer.subscription.created",
  });
  const act = await handle(
    new Request("https://billing.example/v1/activate", {
      body: JSON.stringify({ claim, deviceId }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    }),
  );
  const { licence } = (await act.json()) as { licence: string };

  // Record spending 1ms before Monday 00:00 UTC
  const FIVE_HOURS = 5 * 60 * 60 * 1_000;
  const fiveHourKeyBefore = Math.floor(clock.now / FIVE_HOURS);
  const weekKeyBefore = Math.floor((clock.now + 3 * DAY) / (7 * DAY));
  const monthlyPeriod = Date.UTC(2027, 0, 23, 0, 0, 0, 0);
  const store = new BillingStore(db);
  await store.settleReservation({
    cost: 500_000,
    fiveHourKey: fiveHourKeyBefore,
    now: clock.now,
    period: monthlyPeriod,
    reservationId: "res_b04",
    source: "plan",
    subscriptionId: "sub_b04",
    weekKey: weekKeyBefore,
  });

  const beforeRes = await handle(
    new Request("https://billing.example/v1/usage", {
      body: JSON.stringify({ licence }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    }),
  );
  const before = (await beforeRes.json()) as {
    fiveHour: { settledMicroUsd: number; resetsAt: number };
    monthly: { settledMicroUsd: number };
    weekly: { settledMicroUsd: number; resetsAt: number };
  };
  assert.equal(before.weekly.resetsAt, mondayUtc);
  assert.equal(before.weekly.settledMicroUsd, 500_000);
  assert.equal(before.monthly.settledMicroUsd, 500_000);

  // Advance 1ms to Monday 00:00:00.000Z: weekly resets to 0, monthly stays 500_000!
  clock.now = mondayUtc;
  const atMondayRes = await handle(
    new Request("https://billing.example/v1/usage", {
      body: JSON.stringify({ licence }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    }),
  );
  const atMonday = (await atMondayRes.json()) as typeof before;
  assert.equal(atMonday.weekly.settledMicroUsd, 0);
  assert.equal(atMonday.weekly.resetsAt, mondayUtc + 7 * DAY);
  assert.equal(atMonday.monthly.settledMicroUsd, 500_000);

  // Advance to next 5-hour boundary: 5h resets to 0, monthly STILL stays 500_000!
  clock.now = before.fiveHour.resetsAt;
  const atFiveHourRes = await handle(
    new Request("https://billing.example/v1/usage", {
      body: JSON.stringify({ licence }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    }),
  );
  const atFiveHour = (await atFiveHourRes.json()) as typeof before;
  assert.equal(atFiveHour.fiveHour.settledMicroUsd, 0);
  assert.equal(atFiveHour.monthly.settledMicroUsd, 500_000);
});

test("Finding 3: refunding Month 1 never cuts off paid Month 2, current-month full refund cancels in Stripe, and winning a dispute restores access", async () => {
  const db = database();
  const deletedSubs: string[] = [];
  const { clock, handle, webhook } = setUp({
    database: db,
    fetcher: async (input, init) => {
      if (init?.method === "DELETE") {
        deletedSubs.push(String(input));
        return new Response(
          JSON.stringify({ id: "sub_m2", status: "canceled" }),
          { headers: { "Content-Type": "application/json" }, status: 200 },
        );
      }
      throw new Error(`Unexpected fetch: ${String(input)}`);
    },
    pricePlans: { price_plus: "professional" },
  });
  const m1Start = Math.floor(START / 1_000);
  const m1End = Math.floor((START + 30 * DAY) / 1_000);
  const m2End = Math.floor((START + 60 * DAY) / 1_000);

  // Month 1 paid
  await webhook({
    created: m1Start,
    data: {
      object: {
        customer: "cus_m2",
        id: "in_m1",
        lines: { data: [{ period: { end: m1End, start: m1Start } }] },
        parent: { subscription_details: { subscription: "sub_m2" } },
        payment_intent: "pi_m1",
      },
    },
    id: "evt_in_m1",
    type: "invoice.paid",
  });
  await webhook({
    created: m1Start + 1,
    data: {
      object: {
        customer: "cus_m2",
        id: "ch_m1",
        invoice: "in_m1",
        payment_intent: "pi_m1",
      },
    },
    id: "evt_ch_m1",
    type: "charge.succeeded",
  });
  await webhook({
    created: m1Start + 2,
    data: {
      object: {
        customer: "cus_m2",
        id: "sub_m2",
        items: {
          data: [
            {
              current_period_end: m1End,
              current_period_start: m1Start,
              price: { id: "price_plus" },
              quantity: 1,
            },
          ],
        },
        metadata: { teyrin_claim: "a".repeat(64) },
        status: "active",
      },
    },
    id: "evt_sub_m1",
    type: "customer.subscription.created",
  });

  // Advance to Month 2 and pay Month 2
  clock.now = START + 31 * DAY;
  await webhook({
    created: m1End + 60,
    data: {
      object: {
        customer: "cus_m2",
        id: "in_m2",
        lines: { data: [{ period: { end: m2End, start: m1End } }] },
        parent: { subscription_details: { subscription: "sub_m2" } },
        payment_intent: "pi_m2",
      },
    },
    id: "evt_in_m2",
    type: "invoice.paid",
  });
  await webhook({
    created: m1End + 61,
    data: {
      object: {
        customer: "cus_m2",
        id: "ch_m2",
        invoice: "in_m2",
        payment_intent: "pi_m2",
      },
    },
    id: "evt_ch_m2",
    type: "charge.succeeded",
  });
  await webhook({
    created: m1End + 62,
    data: {
      object: {
        customer: "cus_m2",
        id: "sub_m2",
        items: {
          data: [
            {
              current_period_end: m2End,
              current_period_start: m1End,
              price: { id: "price_plus" },
              quantity: 1,
            },
          ],
        },
        status: "active",
      },
    },
    id: "evt_sub_m2",
    type: "customer.subscription.updated",
  });

  // Refund Month 1 in full -> customer ALREADY paid for Month 2, so plan MUST stay active & NOT cancel in Stripe!
  await webhook({
    created: m1End + 120,
    data: {
      object: {
        amount: 1200,
        amount_refunded: 1200,
        customer: "cus_m2",
        id: "ch_m1",
        invoice: "in_m1",
        payment_intent: "pi_m1",
        refunded: true,
      },
    },
    id: "evt_ref_m1",
    type: "charge.refunded",
  });
  const store = new BillingStore(db);
  assert.equal((await store.byId("sub_m2"))?.status, "active");
  assert.deepEqual(deletedSubs, []);

  // Open a dispute on Month 2 -> revokes access; then WIN dispute -> restores access!
  await webhook({
    created: m1End + 180,
    data: {
      object: {
        charge: "ch_m2",
        customer: "cus_m2",
        id: "du_win_1",
        payment_intent: "pi_m2",
      },
    },
    id: "evt_disp_open",
    type: "charge.dispute.created",
  });
  assert.equal((await store.byId("sub_m2"))?.status, "canceled");

  await webhook({
    created: m1End + 240,
    data: {
      object: {
        charge: "ch_m2",
        customer: "cus_m2",
        id: "du_win_1",
        payment_intent: "pi_m2",
        status: "won",
      },
    },
    id: "evt_disp_won",
    type: "charge.dispute.closed",
  });
  assert.equal((await store.byId("sub_m2"))?.status, "active");

  // Full refund on CURRENT Month 2 -> revokes access AND cancels subscription in Stripe!
  await webhook({
    created: m1End + 300,
    data: {
      object: {
        amount: 1200,
        amount_refunded: 1200,
        customer: "cus_m2",
        id: "ch_m2",
        invoice: "in_m2",
        payment_intent: "pi_m2",
        refunded: true,
      },
    },
    id: "evt_ref_m2",
    type: "charge.refunded",
  });
  assert.equal((await store.byId("sub_m2"))?.status, "canceled");
  assert.deepEqual(deletedSubs, [
    "https://api.stripe.com/v1/subscriptions/sub_m2",
  ]);

  // Also verify removed computer is rejected on POST /v1/resubscribe-url
  const deviceId = randomUUID();
  await store.addDevice({
    deviceId,
    limit: 3,
    now: clock.now,
    subscriptionId: "sub_m2",
  });
  await store.removeDevice("sub_m2", deviceId);
  const { licence } = (await (
    await handle(
      new Request("https://billing.example/v1/activate", {
        body: JSON.stringify({ claim: "x", deviceId }),
        headers: { "Content-Type": "application/json" },
        method: "POST",
      }),
    )
  ).json()) as { licence?: string };
  assert.equal(licence, undefined);
});

test("Finding 4: failed renewal in 14-day grace period keeps remaining paid allowance and NEVER unlocks a fresh unpaid month", async () => {
  const db = database();
  const { clock, handle, webhook } = setUp({
    database: db,
    pricePlans: { price_pro: "pro" },
    testMode: false,
  });
  const claim = "g".repeat(43);
  const claimHash = createHash("sha256").update(claim).digest("hex");
  const periodStartSec = Math.floor(START / 1_000);
  const periodEndMs = Date.UTC(2027, 2, 1, 0, 0, 0);
  const periodEndSec = Math.floor(periodEndMs / 1_000);
  await webhook({
    created: periodStartSec,
    data: {
      object: {
        customer: "cus_grace",
        id: "sub_grace",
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
        metadata: { teyrin_claim: claimHash },
        status: "active",
      },
    },
    id: "evt_grace_sub",
    type: "customer.subscription.created",
  });
  const deviceId = randomUUID();
  const actRes = await handle(
    new Request("https://billing.example/v1/activate", {
      body: JSON.stringify({ claim, deviceId }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    }),
  );
  const { licence } = (await actRes.json()) as { licence: string };

  // Spend $19.95 of the $20 Pro monthly allowance during paid Month 1.
  const store = new BillingStore(db);
  const paidUsage = (await (
    await handle(
      new Request("https://billing.example/v1/usage", {
        body: JSON.stringify({ licence }),
        headers: { "Content-Type": "application/json" },
        method: "POST",
      }),
    )
  ).json()) as { monthly: { resetsAt: number } };
  await db
    .prepare(
      "INSERT INTO model_spending (subscription_id, period, used) VALUES (?, ?, ?)",
    )
    .bind("sub_grace", paidUsage.monthly.resetsAt, 19_950_000)
    .run();

  // Renewal fails on Mar 1 -> Stripe sends past_due; clock moves 2 days into the 14-day grace window.
  clock.now = periodEndMs + 2 * DAY;
  await webhook({
    created: periodEndSec + 60,
    data: {
      object: {
        customer: "cus_grace",
        id: "sub_grace",
        items: {
          data: [
            {
              current_period_end: Math.floor(
                Date.UTC(2027, 3, 1, 0, 0, 0) / 1_000,
              ),
              current_period_start: periodEndSec,
              price: { id: "price_pro" },
              quantity: 1,
            },
          ],
        },
        status: "past_due",
      },
    },
    id: "evt_grace_past_due",
    type: "customer.subscription.updated",
  });
  const graceUsageRes = await handle(
    new Request("https://billing.example/v1/usage", {
      body: JSON.stringify({ licence }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    }),
  );
  assert.equal(graceUsageRes.status, 200);
  const graceUsage = (await graceUsageRes.json()) as {
    monthly: { remainingMicroUsd: number; settledMicroUsd: number };
  };
  // Must still reflect Month 1's $19.95 spent (only $0.05 left) — NEVER a fresh $20 month!
  assert.equal(graceUsage.monthly.settledMicroUsd, 19_950_000);
  assert.equal(graceUsage.monthly.remainingMicroUsd, 50_000);
  assert.ok(await store.byId("sub_grace"));
});

test("Finding 5: IPv6 addresses in the same /64 home prefix share one free-starter connection limit", async () => {
  assert.equal(
    normalizeClientIpBucket("2001:db8:abcd:1234::1"),
    "v6:2001:0db8:abcd:1234/64",
  );
  assert.equal(
    normalizeClientIpBucket("2001:0DB8:ABCD:1234:9999:8888:7777:6666"),
    "v6:2001:0db8:abcd:1234/64",
  );
  assert.equal(normalizeClientIpBucket("::ffff:203.0.113.5"), "203.0.113.5");
  assert.equal(normalizeClientIpBucket("203.0.113.5"), "203.0.113.5");

  const { handle } = setUp({
    pricePlans: { price_plus: "professional" },
    testMode: false,
  });
  // Mint free passes from distinct IPv6 host addresses inside the SAME /64 prefix -> hits per-connection cap (3)!
  const statuses: number[] = [];
  for (let i = 1; i <= 4; i += 1) {
    const res = await handle(
      new Request("https://billing.example/v1/free-pass", {
        body: JSON.stringify({ deviceId: randomUUID() }),
        headers: {
          "CF-Connecting-IP": `2001:db8:abcd:1234::${i.toString(16)}`,
          "Content-Type": "application/json",
        },
        method: "POST",
      }),
    );
    statuses.push(res.status);
  }
  assert.deepEqual(statuses, [200, 200, 200, 429]);
});

test("Item C (Issue 3): legacy NULL period_end charge looks up Stripe before revoking, backfills period_end, and never cancels a Month-2 subscriber", async () => {
  const stripeCalls: Array<{ method: string; url: string }> = [];
  const month1StartSec = Math.floor(Date.UTC(2027, 0, 1, 0, 0, 0) / 1_000);
  const month1EndSec = Math.floor(Date.UTC(2027, 1, 1, 0, 0, 0) / 1_000);
  const month2EndSec = Math.floor(Date.UTC(2027, 2, 1, 0, 0, 0) / 1_000);
  let failStripeLookup = false;

  const db = database();
  const { clock, handle, webhook } = setUp({
    database: db,
    fetcher: async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = init?.method ?? "GET";
      stripeCalls.push({ method, url });
      if (method === "GET" && url.includes("/charges/ch_legacy_m1")) {
        if (failStripeLookup) {
          return new Response(JSON.stringify({ error: "boom" }), {
            status: 500,
          });
        }
        return new Response(
          JSON.stringify({
            id: "ch_legacy_m1",
            invoice: {
              id: "in_legacy_m1",
              lines: { data: [{ period: { end: month1EndSec } }] },
            },
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ id: "sub_legacy_ok" }), {
        status: 200,
      });
    },
    pricePlans: { price_plus: "professional" },
    testMode: false,
  });
  clock.now = Date.UTC(2027, 1, 5, 12, 0, 0);

  // Customer is active on Month 2 (paid through Mar 1).
  await webhook({
    created: month1EndSec + 10,
    data: {
      object: {
        customer: "cus_legacy",
        id: "sub_legacy",
        items: {
          data: [
            {
              current_period_end: month2EndSec,
              current_period_start: month1EndSec,
              price: { id: "price_plus" },
              quantity: 1,
            },
          ],
        },
        status: "active",
      },
    },
    id: "evt_legacy_sub_m2",
    type: "customer.subscription.updated",
  });

  // Simulate a legacy Month-1 charge row saved BEFORE `period_end` column existed (period_end = NULL).
  await db
    .prepare(
      "INSERT INTO subscription_charges (payment_key, subscription_id, customer_id, created_at, period_end) VALUES (?, ?, ?, ?, NULL)",
    )
    .bind("ch_legacy_m1", "sub_legacy", "cus_legacy", month1StartSec * 1_000)
    .run();

  // 1. If Stripe lookup temporarily fails while customer is active, return 503 for safe retry without revoking!
  failStripeLookup = true;
  const retryRes = await webhook({
    created: Math.floor(clock.now / 1_000),
    data: {
      object: {
        amount: 1200,
        amount_refunded: 1200,
        customer: "cus_legacy",
        id: "ch_legacy_m1",
      },
    },
    id: "evt_legacy_refund_retry",
    type: "charge.refunded",
  });
  assert.equal(retryRes.status, 503);
  const store = new BillingStore(db);
  assert.equal((await store.byId("sub_legacy"))?.status, "active");
  assert.equal(
    stripeCalls.some((c) => c.method === "DELETE"),
    false,
  );

  // 2. Once Stripe lookup succeeds, it sees Month 1 period_end < Month 2 paid_through -> backfills D1, keeps active, zero DELETE!
  failStripeLookup = false;
  const okRes = await webhook({
    created: Math.floor(clock.now / 1_000) + 10,
    data: {
      object: {
        amount: 1200,
        amount_refunded: 1200,
        customer: "cus_legacy",
        id: "ch_legacy_m1",
      },
    },
    id: "evt_legacy_refund_ok",
    type: "charge.refunded",
  });
  assert.equal(okRes.status, 200);
  assert.equal((await store.byId("sub_legacy"))?.status, "active");
  assert.equal(
    stripeCalls.some((c) => c.method === "DELETE"),
    false,
  );
  const backfilled = await db
    .prepare(
      "SELECT period_end FROM subscription_charges WHERE payment_key = ?",
    )
    .bind("ch_legacy_m1")
    .first<{ period_end: number | null }>();
  assert.equal(backfilled?.period_end, month1EndSec * 1_000);
  assert.ok(handle);
});

test("0.10.13 Issue 10: timeouts, dropped connections, and Basil /invoice_payments lookups never revoke active Month-2 subscribers", async () => {
  const month1StartSec = Math.floor(Date.UTC(2027, 0, 1, 0, 0, 0) / 1_000);
  const month1EndSec = Math.floor(Date.UTC(2027, 1, 1, 0, 0, 0) / 1_000);
  const month2EndSec = Math.floor(Date.UTC(2027, 2, 1, 0, 0, 0) / 1_000);

  let mode: "timeout" | "network" | "empty" | "basil-charge" | "basil-pi" =
    "timeout";
  const seenUrls: string[] = [];

  const db = database();
  const { clock, webhook } = setUp({
    database: db,
    fetcher: async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = init?.method ?? "GET";
      seenUrls.push(`${method} ${url}`);
      if (mode === "timeout") {
        throw new DOMException(
          "The operation was aborted due to timeout",
          "TimeoutError",
        );
      }
      if (mode === "network") {
        throw new TypeError("fetch failed");
      }
      if (mode === "empty") {
        // Basil charge has no `charge.invoice`, and invoice_payments is empty -> unknown period must STILL fail-safe 503!
        if (url.includes("/invoice_payments")) {
          return new Response(JSON.stringify({ data: [] }), { status: 200 });
        }
        return new Response(JSON.stringify({ id: "ch_basil_m1" }), {
          status: 200,
        });
      }
      if (mode === "basil-charge") {
        if (
          url.includes("/invoice_payments") &&
          url.includes("payment[charge]=ch_basil_m1")
        ) {
          return new Response(
            JSON.stringify({
              data: [
                {
                  invoice: {
                    id: "in_basil_m1",
                    lines: { data: [{ period: { end: month1EndSec } }] },
                  },
                },
              ],
            }),
            { status: 200 },
          );
        }
      }
      if (mode === "basil-pi") {
        if (
          url.includes("/invoice_payments") &&
          url.includes("payment[payment_intent]=pi_basil_m1")
        ) {
          return new Response(
            JSON.stringify({
              data: [
                {
                  invoice: {
                    id: "in_basil_pi_m1",
                    lines: { data: [{ period: { end: month1EndSec } }] },
                  },
                },
              ],
            }),
            { status: 200 },
          );
        }
      }
      return new Response(JSON.stringify({}), { status: 404 });
    },
    pricePlans: { price_plus: "professional" },
    testMode: false,
  });
  clock.now = Date.UTC(2027, 1, 5, 12, 0, 0);

  // Active Month-2 subscriber.
  await webhook({
    created: month1EndSec + 10,
    data: {
      object: {
        customer: "cus_basil_i10",
        id: "sub_basil_i10",
        items: {
          data: [
            {
              current_period_end: month2EndSec,
              current_period_start: month1EndSec,
              price: { id: "price_plus" },
              quantity: 1,
            },
          ],
        },
        status: "active",
      },
    },
    id: "evt_i10_sub",
    type: "customer.subscription.updated",
  });
  await db
    .prepare(
      "INSERT INTO subscription_charges (payment_key, subscription_id, customer_id, created_at, period_end) VALUES (?, ?, ?, ?, NULL)",
    )
    .bind(
      "ch_basil_m1",
      "sub_basil_i10",
      "cus_basil_i10",
      month1StartSec * 1_000,
    )
    .run();
  await db
    .prepare(
      "INSERT INTO subscription_charges (payment_key, subscription_id, customer_id, created_at, period_end) VALUES (?, ?, ?, ?, NULL)",
    )
    .bind(
      "pi_basil_m1",
      "sub_basil_i10",
      "cus_basil_i10",
      month1StartSec * 1_000,
    )
    .run();

  const store = new BillingStore(db);

  // 1. TimeoutError -> 503, subscription remains active!
  mode = "timeout";
  const r1 = await webhook({
    created: Math.floor(clock.now / 1_000),
    data: {
      object: {
        amount: 1200,
        amount_refunded: 1200,
        customer: "cus_basil_i10",
        id: "ch_basil_m1",
      },
    },
    id: "evt_i10_timeout",
    type: "charge.refunded",
  });
  assert.equal(r1.status, 503);
  assert.equal((await store.byId("sub_basil_i10"))?.status, "active");

  // 2. Dropped connection TypeError -> 503, subscription remains active!
  mode = "network";
  const r2 = await webhook({
    created: Math.floor(clock.now / 1_000) + 1,
    data: {
      object: {
        amount: 1200,
        amount_refunded: 1200,
        customer: "cus_basil_i10",
        id: "ch_basil_m1",
      },
    },
    id: "evt_i10_network",
    type: "charge.refunded",
  });
  assert.equal(r2.status, 503);
  assert.equal((await store.byId("sub_basil_i10"))?.status, "active");

  // 3. Undetermined period_end -> 503 fail-safe, NEVER revokes active subscriber!
  mode = "empty";
  const r3 = await webhook({
    created: Math.floor(clock.now / 1_000) + 2,
    data: {
      object: {
        amount: 1200,
        amount_refunded: 1200,
        customer: "cus_basil_i10",
        id: "ch_basil_m1",
      },
    },
    id: "evt_i10_empty",
    type: "charge.refunded",
  });
  assert.equal(r3.status, 503);
  assert.equal((await store.byId("sub_basil_i10"))?.status, "active");

  // 4. Basil /v1/invoice_payments lookup by charge -> resolves Month 1, keeps Month 2 active!
  mode = "basil-charge";
  const r4 = await webhook({
    created: Math.floor(clock.now / 1_000) + 3,
    data: {
      object: {
        amount: 1200,
        amount_refunded: 1200,
        customer: "cus_basil_i10",
        id: "ch_basil_m1",
      },
    },
    id: "evt_i10_basil_ch",
    type: "charge.refunded",
  });
  assert.equal(r4.status, 200);
  assert.equal((await store.byId("sub_basil_i10"))?.status, "active");

  // 5. Basil /v1/invoice_payments lookup by payment_intent -> resolves Month 1, keeps Month 2 active!
  mode = "basil-pi";
  const r5 = await webhook({
    created: Math.floor(clock.now / 1_000) + 4,
    data: {
      object: {
        id: "dp_basil_m1",
        payment_intent: "pi_basil_m1",
      },
    },
    id: "evt_i10_basil_pi",
    type: "charge.dispute.created",
  });
  assert.equal(r5.status, 200);
  assert.equal((await store.byId("sub_basil_i10"))?.status, "active");
  assert.equal(
    seenUrls.some((u) => u.startsWith("DELETE ")),
    false,
  );
});

test("0.10.14 Finding 5: if legacy /charges?expand[]=invoice is rejected (400), lookup carries on to payment_intent and succeeds", async () => {
  const month1StartSec = Math.floor(Date.UTC(2027, 0, 1, 0, 0, 0) / 1_000);
  const month1EndSec = Math.floor(Date.UTC(2027, 1, 1, 0, 0, 0) / 1_000);
  const month2EndSec = Math.floor(Date.UTC(2027, 2, 1, 0, 0, 0) / 1_000);
  const db = database();
  const { clock, webhook } = setUp({
    database: db,
    fetcher: async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      if (
        url.includes("/invoice_payments") &&
        url.includes("payment[charge]=ch_f5_m1")
      ) {
        return new Response(JSON.stringify({ data: [] }), { status: 200 });
      }
      if (url.includes("/charges/ch_f5_m1")) {
        // Stripe Basil rejects removed `expand[]=invoice` with HTTP 400!
        return new Response(
          JSON.stringify({ error: { message: "Cannot expand invoice" } }),
          { status: 400 },
        );
      }
      if (
        url.includes("/invoice_payments") &&
        url.includes("payment[payment_intent]=pi_f5_m1")
      ) {
        return new Response(
          JSON.stringify({
            data: [
              {
                invoice: {
                  id: "in_f5_m1",
                  lines: { data: [{ period: { end: month1EndSec } }] },
                },
              },
            ],
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({}), { status: 404 });
    },
    pricePlans: { price_plus: "professional" },
    testMode: false,
  });
  clock.now = Date.UTC(2027, 1, 5, 12, 0, 0);
  await webhook({
    created: month1EndSec + 10,
    data: {
      object: {
        customer: "cus_f5",
        id: "sub_f5",
        items: {
          data: [
            {
              current_period_end: month2EndSec,
              current_period_start: month1EndSec,
              price: { id: "price_plus" },
              quantity: 1,
            },
          ],
        },
        status: "active",
      },
    },
    id: "evt_f5_sub",
    type: "customer.subscription.updated",
  });
  await db
    .prepare(
      "INSERT INTO subscription_charges (payment_key, subscription_id, customer_id, created_at, period_end) VALUES (?, ?, ?, ?, NULL)",
    )
    .bind("ch_f5_m1", "sub_f5", "cus_f5", month1StartSec * 1_000)
    .run();

  const res = await webhook({
    created: Math.floor(clock.now / 1_000),
    data: {
      object: {
        amount: 1200,
        amount_refunded: 1200,
        customer: "cus_f5",
        id: "ch_f5_m1",
        payment_intent: "pi_f5_m1",
      },
    },
    id: "evt_f5_ref",
    type: "charge.refunded",
  });
  assert.equal(res.status, 200);
  const store = new BillingStore(db);
  assert.equal((await store.byId("sub_f5"))?.status, "active");
});

test("cloud_sync plan activates on 3 computers, allows free model, blocks paid models & top-ups, and reports 0% monthly usage", async () => {
  const { handle, post, webhook } = setUp({
    pricePlans: {
      price_plus_m: "professional",
      price_sync_m: "cloud_sync",
      price_topup: "topup:8000000",
    },
    suppliers: {
      deepinfra: { apiKey: "test-key" },
      order: ["deepinfra"],
      preferred: "deepinfra",
    },
  });

  const manifestRes = await handle(
    new Request("https://billing.example/v1/plans"),
  );
  assert.equal(manifestRes.status, 200);
  const manifestBody = (await manifestRes.json()) as {
    plans: {
      computersPerSeat: number;
      id: string;
      models: string[];
      name: string;
    }[];
  };
  const syncPlan = manifestBody.plans.find((p) => p.id === "cloud_sync");
  assert.equal(syncPlan?.name, "Cloud Sync");
  assert.equal(syncPlan?.computersPerSeat, 3);
  assert.deepEqual(syncPlan?.models, ["nemotron-3.5-lightning-free"]);

  await webhook(
    event({
      items: {
        data: [
          {
            current_period_end: Math.floor((START + 30 * DAY) / 1_000),
            current_period_start: Math.floor(START / 1_000),
            price: { id: "price_sync_m" },
            quantity: 1,
          },
        ],
      },
    }),
  );

  const activated = await post("/v1/activate", {
    claim,
    deviceId: randomUUID(),
  });
  assert.equal(activated.status, 200);
  const licence = String(activated.body.licence);

  const usageRes = await post("/v1/usage", { licence });
  assert.equal(usageRes.status, 200);
  assert.equal(usageRes.body.planId, "cloud_sync");
  assert.equal(usageRes.body.usedPercent, 0);
  assert.equal(usageRes.body.limitingWindow, "none");

  const paidChat = await handle(
    new Request("https://billing.example/v1/chat/completions", {
      body: JSON.stringify({
        messages: [{ content: "hi", role: "user" }],
        model: "deepseek-v4.1-flash",
      }),
      headers: {
        Authorization: `Bearer ${licence}`,
        "Content-Type": "application/json",
      },
      method: "POST",
    }),
  );
  assert.equal(paidChat.status, 403);
  const paidErr = (await paidChat.json()) as {
    error: { code: string; message: string };
  };
  assert.equal(paidErr.error.code, "plan_required");
  assert.equal(
    paidErr.error.message,
    "Cloud Sync includes encrypted multi-computer sync and the included daily free model. Upgrade to Plus or Pro in Settings to include paid hosted models.",
  );
  assert.doesNotMatch(paidErr.error.message, /\$0\.05/u);

  for (const path of ["/v1/audio/speech", "/v1/audio/transcriptions"]) {
    const mediaRes = await handle(
      new Request(`https://billing.example${path}`, {
        body: JSON.stringify({}),
        headers: {
          Authorization: `Bearer ${licence}`,
          "Content-Type": "application/json",
        },
        method: "POST",
      }),
    );
    assert.equal(mediaRes.status, 403);
    const mediaErr = (await mediaRes.json()) as {
      error: string;
      message: string;
    };
    assert.equal(mediaErr.error, "neural_voice_requires_paid_plan");
    assert.equal(
      mediaErr.message,
      "Enhanced neural voice is included on Teyrin Plus, Pro, and Business plans.",
    );
    assert.doesNotMatch(mediaErr.message, /Max, and Team/u);
  }

  const imageRes = await handle(
    new Request("https://billing.example/v1/images", {
      body: JSON.stringify({}),
      headers: {
        Authorization: `Bearer ${licence}`,
        "Content-Type": "application/json",
      },
      method: "POST",
    }),
  );
  assert.equal(imageRes.status, 403);
  const imageErr = (await imageRes.json()) as {
    error: string;
    message: string;
  };
  assert.equal(imageErr.error, "image_generation_requires_paid_plan");
  assert.equal(
    imageErr.message,
    "Image generation is included on Teyrin Plus, Pro, and Business plans.",
  );
  assert.doesNotMatch(imageErr.message, /Max, and Team/u);

  const topUpRes = await post("/v1/top-up-url", { licence });
  assert.equal(topUpRes.status, 403);
});

test("companion mobile devices get 2 dedicated slots per seat alongside computer slots", async () => {
  const { post, webhook } = setUp({
    pricePlans: { price_plus_m: "professional" },
  });
  await webhook(
    event({
      items: {
        data: [
          {
            current_period_end: Math.floor((START + 30 * DAY) / 1_000),
            current_period_start: Math.floor(START / 1_000),
            price: { id: "price_plus_m" },
            quantity: 1,
          },
        ],
      },
    }),
  );

  // Fill all 3 computer slots on Plus.
  const c1 = await post("/v1/activate", { claim, deviceId: randomUUID() });
  assert.equal(c1.status, 200);
  const c1Licence = String(c1.body.licence);
  for (let i = 0; i < 2; i += 1) {
    const codeRes = await post("/v1/activation-codes", { licence: c1Licence });
    assert.equal(codeRes.status, 200);
    const act = await post("/v1/activate", {
      code: codeRes.body.code,
      deviceId: randomUUID(),
    });
    assert.equal(act.status, 200);
  }
  // 4th computer is rejected.
  const extraCompCode = await post("/v1/activation-codes", {
    licence: c1Licence,
  });
  const c4 = await post("/v1/activate", {
    code: extraCompCode.body.code,
    deviceId: randomUUID(),
  });
  assert.equal(c4.status, 409);

  // Two companion mobile phones still activate cleanly alongside the 3 computers!
  const mobileLicences: string[] = [];
  for (let i = 0; i < 2; i += 1) {
    const codeRes = await post("/v1/activation-codes", { licence: c1Licence });
    const act = await post("/v1/activate", {
      code: codeRes.body.code,
      deviceId: randomUUID(),
      deviceKind: "mobile",
    });
    assert.equal(act.status, 200);
    mobileLicences.push(String(act.body.licence));
  }
  // Mobile renewals succeed against the mobile limit.
  const renewMobile = await post("/v1/renew", { licence: mobileLicences[0] });
  assert.equal(renewMobile.status, 200);

  // 3rd companion phone is rejected cleanly.
  const thirdPhoneCode = await post("/v1/activation-codes", {
    licence: c1Licence,
  });
  const m3 = await post("/v1/activate", {
    code: thirdPhoneCode.body.code,
    deviceId: randomUUID(),
    deviceKind: "mobile",
  });
  assert.equal(m3.status, 409);
});

test("Finding 3: GET /v1/internal/subscriptions/:subscriptionId/status enforces internal secret and reports active, grace, expired, canceled, on_hold, and refunded states", async () => {
  const internalSecret = ["sync", "billing", "internal", "test", "secret"].join(
    "-",
  );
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
        for (const stmt of statements) results.push(await stmt.run());
        db.exec("COMMIT");
        return results;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
    prepare: (sql) => statement(sql, []),
  };

  // Verify billingOptionsFrom wires SYNC_BILLING_INTERNAL_SECRET cleanly.
  const fromEnv = billingOptionsFrom({
    DB: sqlDb,
    DEEPINFRA_API_KEY: ["di", "internal", "test"].join("_"),
    LICENCE_PRIVATE_KEY: privateKey
      .export({ format: "pem", type: "pkcs8" })
      .toString(),
    MODEL_REQUESTS: { limit: async () => ({ success: true }) },
    MODEL_SUPPLIERS: "deepinfra",
    STRIPE_PRICE_PLANS: '{"price_pro":"professional"}',
    STRIPE_SECRET_KEY: ["sk", "test", "internal"].join("_"),
    STRIPE_TEST_MODE: "true",
    STRIPE_WEBHOOK_SECRET: ["whsec", "test", "internal"].join("_"),
    SYNC_BILLING_INTERNAL_SECRET: internalSecret,
  });
  assert.equal(fromEnv.internalSyncSecret, internalSecret);

  const nowMs = START;
  const insertSub = (id: string, status: string, paidThrough: number) => {
    db.prepare(
      `INSERT INTO subscriptions
         (id, claim_hash, customer_id, plan, seats, status, paid_through, event_at)
       VALUES (?, NULL, ?, 'professional', 1, ?, ?, ?)`,
    ).run(id, `cus_${id}`, status, paidThrough, new Date(nowMs).toISOString());
  };

  insertSub("sub_active", "active", nowMs + 10 * DAY);
  insertSub("sub_active_grace_20m", "active", nowMs - 20 * 60_000);
  insertSub("sub_active_grace_expired", "active", nowMs - 14 * DAY);
  insertSub("sub_past_due_20m", "past_due", nowMs - 20 * 60_000);
  insertSub("sub_grace_ok", "past_due", nowMs - 5 * DAY);
  insertSub("sub_grace_expired", "past_due", nowMs - 15 * DAY);
  insertSub("sub_canceled", "canceled", nowMs + 10 * DAY);
  insertSub("sub_on_hold", "on_hold", nowMs + 10 * DAY);
  insertSub("sub_paused", "paused", nowMs + 10 * DAY);
  insertSub("sub_status_expired", "expired", nowMs + 10 * DAY);
  insertSub("sub_refunded", "active", nowMs + 10 * DAY);
  db.prepare(
    `INSERT INTO revoked_subscriptions (subscription_id, revoked_through, reason, revoked_at)
     VALUES ('sub_refunded', ?, 'refund', ?)`,
  ).run(nowMs + 10 * DAY, nowMs);

  // 1. Unconfigured internalSyncSecret fails closed with 404.
  const unconfiguredHandler = createBillingHandler({
    database: sqlDb,
    licencePrivateKey: privateKey,
    now: () => nowMs,
    pricePlans: {},
    stripeSecretKey: ["sk", "test", "internal"].join("_"),
    stripeWebhookSecret: SECRET,
    testMode: true,
  });
  const unconfiguredRes = await unconfiguredHandler(
    new Request(
      "https://billing.example/v1/internal/subscriptions/sub_active/status",
      {
        headers: { Authorization: `Bearer ${internalSecret}` },
        method: "GET",
      },
    ),
  );
  assert.equal(unconfiguredRes.status, 404);

  // 2. Configured secret rejects missing/wrong Authorization header with 401.
  const handler = createBillingHandler({
    database: sqlDb,
    internalSyncSecret: internalSecret,
    licencePrivateKey: privateKey,
    now: () => nowMs,
    pricePlans: {},
    stripeSecretKey: ["sk", "test", "internal"].join("_"),
    stripeWebhookSecret: SECRET,
    testMode: true,
  });
  const check = async (subId: string, token?: string) => {
    const res = await handler(
      new Request(
        `https://billing.example/v1/internal/subscriptions/${encodeURIComponent(subId)}/status`,
        {
          headers: token ? { Authorization: `Bearer ${token}` } : {},
          method: "GET",
        },
      ),
    );
    return {
      body: (await res.json()) as {
        active: boolean;
        inGrace: boolean;
        paidThrough: number;
        plan: string | null;
        revoked: boolean;
        status: string;
        subscriptionId: string;
      },
      status: res.status,
    };
  };

  assert.equal((await check("sub_active")).status, 401);
  assert.equal((await check("sub_active", "wrong-secret")).status, 401);

  // 3. Unknown subscription returns 404 with active: false.
  const missing = await check("sub_unknown", internalSecret);
  assert.equal(missing.status, 404);
  assert.equal(missing.body.active, false);

  // 4. Active subscription -> active: true, inGrace: false, revoked: false.
  const activeRes = await check("sub_active", internalSecret);
  assert.equal(activeRes.status, 200);
  assert.deepEqual(activeRes.body, {
    active: true,
    inGrace: false,
    paidThrough: nowMs + 10 * DAY,
    plan: "professional",
    revoked: false,
    status: "active",
    subscriptionId: "sub_active",
  });

  // 5. Finding 4: active status 20 minutes after paidThrough stays active within 14-day renewal grace!
  const activeGrace20m = await check("sub_active_grace_20m", internalSecret);
  assert.equal(activeGrace20m.status, 200);
  assert.equal(activeGrace20m.body.active, true);
  assert.equal(activeGrace20m.body.inGrace, true);
  assert.equal(activeGrace20m.body.revoked, false);
  assert.equal(activeGrace20m.body.status, "active");

  // 5b. Active status once the 14-day renewal grace expires -> active: false, inGrace: false!
  const activeGraceExp = await check(
    "sub_active_grace_expired",
    internalSecret,
  );
  assert.equal(activeGraceExp.status, 200);
  assert.equal(activeGraceExp.body.active, false);
  assert.equal(activeGraceExp.body.inGrace, false);
  assert.equal(activeGraceExp.body.revoked, false);

  // 6. past_due 20 min and 5 days after paidThrough -> active: true, inGrace: true!
  const pastDue20m = await check("sub_past_due_20m", internalSecret);
  assert.equal(pastDue20m.status, 200);
  assert.equal(pastDue20m.body.active, true);
  assert.equal(pastDue20m.body.inGrace, true);
  assert.equal(pastDue20m.body.revoked, false);
  assert.equal(pastDue20m.body.status, "past_due");

  const graceOkRes = await check("sub_grace_ok", internalSecret);
  assert.equal(graceOkRes.status, 200);
  assert.equal(graceOkRes.body.active, true);
  assert.equal(graceOkRes.body.inGrace, true);
  assert.equal(graceOkRes.body.revoked, false);
  assert.equal(graceOkRes.body.status, "past_due");

  // 7. past_due past 14-day grace -> active: false, inGrace: false!
  const graceExpRes = await check("sub_grace_expired", internalSecret);
  assert.equal(graceExpRes.status, 200);
  assert.equal(graceExpRes.body.active, false);
  assert.equal(graceExpRes.body.inGrace, false);

  // 8. canceled -> active: false immediately!
  const canceledRes = await check("sub_canceled", internalSecret);
  assert.equal(canceledRes.status, 200);
  assert.equal(canceledRes.body.active, false);
  assert.equal(canceledRes.body.inGrace, false);
  assert.equal(canceledRes.body.status, "canceled");

  // 9. on_hold, paused, and expired -> active: false immediately!
  for (const endedSub of ["sub_on_hold", "sub_paused", "sub_status_expired"]) {
    const res = await check(endedSub, internalSecret);
    assert.equal(res.status, 200);
    assert.equal(res.body.active, false);
    assert.equal(res.body.inGrace, false);
  }

  // 10. Refunded/revoked -> active: false, revoked: true (even if status row says active)!
  const refundedRes = await check("sub_refunded", internalSecret);
  assert.equal(refundedRes.status, 200);
  assert.equal(refundedRes.body.active, false);
  assert.equal(refundedRes.body.inGrace, false);
  assert.equal(refundedRes.body.revoked, true);
});
