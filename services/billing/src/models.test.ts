import assert from "node:assert/strict";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import {
  FREE_PLAN_MODELS,
  PLAN_MODELS,
  signFreePass,
  signLicence,
} from "@teyrin/licensing";

import { createBillingHandler } from "./index.js";
import {
  ALLOWANCE_PER_SEAT_BY_PLAN,
  estimateReserve,
  FIVE_HOUR_MS,
  FIVE_HOUR_SHARE,
  FREE_IP_DAILY_BUDGET,
  FREE_MAX_OUTPUT_TOKENS,
  FREE_PASSES_PER_IP_PER_DAY,
  FREE_STARTER_DAILY_BUDGET,
  FREE_STARTER_DAILY_REQUESTS,
  GLOBAL_FREE_DAILY_BUDGET,
  RESERVATION_TTL_MS,
  routesForModel,
} from "./models.js";
import type { SqlDatabase, SqlStatement } from "./store.js";
import {
  orderRoutes,
  runWithFailover,
  type UpstreamSuppliers,
} from "./suppliers.js";

const DAY = 24 * 60 * 60_000;
const START = Date.parse("2027-02-01T00:00:00Z");
const PAID = START + 28 * DAY;
const { privateKey } = generateKeyPairSync("ed25519");
const FLASH = "deepseek-v4.1-flash";
const hello = { messages: [{ content: "Hello", role: "user" }], model: FLASH };

function sse(...chunks: unknown[]): Response {
  const text = chunks
    .map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`)
    .join("");
  return new Response(`${text}data: [DONE]\n\n`, {
    headers: { "Content-Type": "text/event-stream" },
  });
}
const reply = (usage?: unknown) =>
  sse(
    { choices: [{ delta: { content: "Hi there" }, index: 0 }] },
    { choices: [], ...(usage ? { usage } : {}) },
  );

const SANDBOX_KEY = "test-sandbox-key";

function setUp(options?: {
  readonly answer?: () => Promise<Response> | Response;
  readonly fetcher?: typeof fetch;
  readonly plan?: "business" | "pro" | "professional";
  readonly pricePlans?: Readonly<Record<string, string>>;
  readonly sandboxAccessKey?: string;
  readonly suppliers?: UpstreamSuppliers;
  readonly supplierStartTimeoutMs?: number;
  readonly withFireworksMock?: boolean;
}) {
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
  const database: SqlDatabase = {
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
  const deviceId = randomUUID();
  const plan = options?.plan ?? "professional";
  db.prepare(
    "INSERT INTO subscriptions (id, claim_hash, customer_id, plan, seats, status, paid_through, event_at, cycle_anchor) VALUES ('sub_1', NULL, 'ctm_1', ?, 1, 'active', ?, '', NULL)",
  ).run(plan, PAID);
  db.prepare(
    "INSERT INTO devices (subscription_id, device_id, added_at) VALUES ('sub_1', ?, ?)",
  ).run(deviceId, START);

  const state = { busy: false, now: START };
  const sent: {
    readonly input: Record<string, unknown>;
    readonly model: string;
    readonly options: { readonly extraHeaders: Record<string, string> };
    readonly supplier?: string;
  }[] = [];
  const work: Promise<unknown>[] = [];
  const answer = options?.answer ?? (() => reply());
  const cloudflareMock = {
    run: async (
      model: string,
      input: Record<string, unknown>,
      reqOptions: { readonly extraHeaders: Record<string, string> },
    ) => {
      sent.push({ input, model, options: reqOptions, supplier: "cloudflare" });
      return answer();
    },
  };
  const fetcher: typeof fetch | undefined =
    options?.fetcher ??
    (options?.withFireworksMock
      ? ((async (_url: string, init?: RequestInit) => {
          const parsed = JSON.parse(String(init?.body ?? "{}")) as Record<
            string,
            unknown
          >;
          sent.push({
            input: parsed,
            model: String(parsed["model"] ?? ""),
            options: { extraHeaders: {} },
            supplier: "fireworks",
          });
          return answer();
        }) as unknown as typeof fetch)
      : undefined);
  const suppliers: UpstreamSuppliers | undefined =
    options?.suppliers ??
    (options?.withFireworksMock
      ? {
          cloudflare: cloudflareMock,
          fireworks: { apiKey: "fw_test" },
          preferred: "cloudflare",
        }
      : undefined);
  const handle = createBillingHandler({
    database,
    ...(fetcher ? { fetcher } : {}),
    isTooBusy: async () => state.busy,
    licencePrivateKey: privateKey,
    ...(suppliers ? { suppliers } : { models: cloudflareMock }),
    ...(options?.supplierStartTimeoutMs !== undefined
      ? { supplierStartTimeoutMs: options.supplierStartTimeoutMs }
      : {}),
    now: () => state.now,
    pricePlans: options?.pricePlans ?? {},
    sandboxAccessKey: options?.sandboxAccessKey ?? SANDBOX_KEY,
    stripeSecretKey: "sk_test_mock",
    stripeWebhookSecret: "whsec_test",
    testMode: true,
  });
  const licence = signLicence(
    {
      deviceId,
      expiresAt: START + 30 * DAY,
      issuedAt: START,
      paidThrough: PAID,
      plan,
      seats: 1,
      subscriptionId: "sub_1",
      v: 1,
    },
    privateKey,
  );
  const ask = (
    body: unknown = hello,
    token = licence,
    headers: Record<string, string> = {},
  ) =>
    handle(
      new Request("https://billing.example/v1/chat/completions", {
        body: JSON.stringify(body),
        headers: { Authorization: `Bearer ${token}`, ...headers },
        method: "POST",
      }),
      (promise) => work.push(promise),
    );
  const refusal = async (response: Response) =>
    ((await response.json()) as { error: { code: string } }).error.code;
  const settled = () => Promise.all(work);
  const used = () =>
    (
      db.prepare("SELECT SUM(used) AS used FROM model_spending").get() as {
        used: number | null;
      }
    ).used ?? 0;
  const setUsed = (value: number) =>
    db
      .prepare("INSERT OR REPLACE INTO model_spending VALUES ('sub_1', ?, ?)")
      .run(PAID, value);
  const setTopUp = (balance: number) =>
    db
      .prepare("INSERT OR REPLACE INTO top_up_credits VALUES ('sub_1', ?)")
      .run(balance);
  const topUpBalance = () =>
    (
      db
        .prepare(
          "SELECT balance FROM top_up_credits WHERE subscription_id = 'sub_1'",
        )
        .get() as { balance: number } | undefined
    )?.balance ?? 0;
  const usage = async (body: unknown = { licence }) =>
    (await (
      await handle(
        new Request("https://billing.example/v1/usage", {
          body: JSON.stringify(body),
          method: "POST",
        }),
      )
    ).json()) as {
      fiveHourUsedPercent?: number;
      freeUsedPercent?: number;
      mode?: string;
      resetsAt: number;
      topUpBalanceUsd?: number;
      usedPercent: number;
      weeklyUsedPercent?: number;
    };
  return {
    ask,
    db,
    deviceId,
    handle,
    licence,
    refusal,
    sent,
    setTopUp,
    setUsed,
    settled,
    state,
    topUpBalance,
    usage,
    used,
  };
}

test("a reply passes through unchanged and costs what the supplier reports", async () => {
  const { ask, sent, settled, used } = setUp({
    answer: () =>
      reply({
        completion_tokens: 1_000,
        prompt_tokens: 10_000,
        prompt_tokens_details: { cached_tokens: 8_000 },
      }),
  });
  const answer = await ask({ ...hello, prompt_cache_key: "chat 1" });
  assert.equal(answer.status, 200);
  const text = await answer.text();
  assert.match(text, /Hi there/u);
  assert.match(text, /\[DONE\]/u);
  await settled();
  // Cloudflare fallback: 2,000 at $0.30, 8,000 at $0.006 and 1,000 at $1.20 a million.
  assert.equal(used(), 600 + 48 + 1_200);
  assert.match(sent[0]!.model, /^@cf\/deepseek-ai\//u);
  const session = sent[0]!.options.extraHeaders["x-session-affinity"];
  assert.match(session!, /^[0-9a-f]{64}$/u);
});

test("Fireworks primary fails over to DeepInfra and Cloudflare and bills at the winning price", async () => {
  const calls: string[] = [];
  const { ask, settled, used } = setUp({
    fetcher: (async (url: string) => {
      calls.push(url);
      if (url.includes("fireworks.ai")) {
        return new Response("overloaded", { status: 503 });
      }
      if (url.includes("deepinfra.com")) {
        return reply({
          completion_tokens: 1_000,
          prompt_tokens: 10_000,
          prompt_tokens_details: { cached_tokens: 0 },
        });
      }
      return new Response("unexpected", { status: 500 });
    }) as unknown as typeof fetch,
    suppliers: {
      deepinfra: { apiKey: "di_test" },
      fireworks: { apiKey: "fw_test" },
      preferred: "fireworks",
    },
  });
  const answer = await ask();
  assert.equal(answer.status, 200);
  await answer.text();
  await settled();
  assert.equal(calls.length, 2);
  assert.match(calls[0]!, /fireworks\.ai/u);
  assert.match(calls[1]!, /deepinfra\.com/u);
  // DeepInfra DeepSeek V4.1 Flash: 10,000 * $0.098 + 1,000 * $0.294 = 980 + 294 = 1,274.
  assert.equal(used(), 1_274);
});

test("DeepInfra is asked only for models it offers, by their exact names", () => {
  const names = PLAN_MODELS.map((id) => [
    id,
    routesForModel(id).find(({ supplier }) => supplier === "deepinfra")
      ?.upstream,
  ]);
  assert.deepEqual(Object.fromEntries(names), {
    "deepseek-v4.1-flash": "deepseek-ai/DeepSeek-V4.1-Flash-1214",
    "glm-5.3": "zai-org/GLM-5.3",
    "kimi-k3.1-pro": "moonshotai/Kimi-K3.1-Pro",
    "nemotron-3.5-lightning-free": "nvidia/NVIDIA-Nemotron-3.5-Lightning",
  });
});

test("a supplier on its own is asked once more when it is briefly busy", async () => {
  for (const [statuses, expected] of [
    [[503, 200], 200],
    [[429, 429], 429],
    [[400], 400],
  ] as const) {
    const left: number[] = [...statuses];
    const { ask, settled } = setUp({
      fetcher: (async (url: string) => {
        assert.match(url, /deepinfra\.com/u);
        const status = left.shift();
        return status === 200 ? reply() : new Response("busy", { status });
      }) as unknown as typeof fetch,
      suppliers: { deepinfra: { apiKey: "di_test" }, preferred: "deepinfra" },
    });
    const answer = await ask();
    await answer.text();
    await settled();
    assert.equal(answer.status, expected, String(statuses));
    assert.equal(left.length, 0);
  }

  // A transient network drop on a lone supplier is also retried once.
  let attempts = 0;
  const recovered = setUp({
    fetcher: (async () => {
      attempts += 1;
      if (attempts === 1) throw new TypeError("fetch failed");
      return reply();
    }) as unknown as typeof fetch,
    suppliers: { deepinfra: { apiKey: "di_test" }, preferred: "deepinfra" },
  });
  const recoveredAnswer = await recovered.ask();
  await recoveredAnswer.text();
  await recovered.settled();
  assert.equal(recoveredAnswer.status, 200);
  assert.equal(attempts, 2);

  // Redirect responses are never retried.
  let redirectAttempts = 0;
  const redirected = setUp({
    fetcher: (async () => {
      redirectAttempts += 1;
      return new Response(null, {
        headers: { Location: "https://evil.example" },
        status: 302,
      });
    }) as unknown as typeof fetch,
    suppliers: { deepinfra: { apiKey: "di_test" }, preferred: "deepinfra" },
  });
  assert.equal((await redirected.ask()).status, 502);
  assert.equal(redirectAttempts, 1);

  // Finding 9: mixed HTTP 503 + transport failure (and reverse) MUST cap at 2 calls total, never 3!
  let mixed1Attempts = 0;
  const mixed1 = setUp({
    fetcher: (async () => {
      mixed1Attempts += 1;
      if (mixed1Attempts === 1) return new Response("busy", { status: 503 });
      if (mixed1Attempts === 2) throw new TypeError("fetch failed");
      return reply();
    }) as unknown as typeof fetch,
    suppliers: { deepinfra: { apiKey: "di_test" }, preferred: "deepinfra" },
  });
  assert.equal((await mixed1.ask()).status, 502);
  assert.equal(mixed1Attempts, 2);

  let mixed2Attempts = 0;
  const mixed2 = setUp({
    fetcher: (async () => {
      mixed2Attempts += 1;
      if (mixed2Attempts === 1) throw new TypeError("fetch failed");
      if (mixed2Attempts === 2) return new Response("busy", { status: 503 });
      return reply();
    }) as unknown as typeof fetch,
    suppliers: { deepinfra: { apiKey: "di_test" }, preferred: "deepinfra" },
  });
  assert.equal((await mixed2.ask()).status, 502);
  assert.equal(mixed2Attempts, 2);
});

test("orderRoutes honours a custom multi-supplier order", () => {
  const ordered = orderRoutes(routesForModel("deepseek-v4.1-flash"), {
    cloudflare: {
      run: () => Promise.reject(new Error("unused")),
    },
    deepinfra: { apiKey: "di_test" },
    fireworks: { apiKey: "fw_test" },
    order: ["cloudflare", "deepinfra", "fireworks"],
    preferred: "cloudflare",
  });
  assert.deepEqual(
    ordered.map((r) => r.supplier),
    ["cloudflare", "deepinfra", "fireworks"],
  );
});

test("Fireworks uses manual redirects and rejects 3xx redirects without forwarding credentials", async () => {
  const seenRedirects: (RequestRedirect | undefined)[] = [];
  const calls: string[] = [];
  let cancelled = false;
  const { ask } = setUp({
    fetcher: (async (url: string, init?: RequestInit) => {
      seenRedirects.push(init?.redirect);
      calls.push(url);
      return new Response(
        new ReadableStream({
          cancel() {
            cancelled = true;
          },
        }),
        { headers: { Location: "https://evil.example/steal" }, status: 302 },
      );
    }) as unknown as typeof fetch,
    suppliers: {
      fireworks: { apiKey: "fw_test" },
      preferred: "fireworks",
    },
  });
  const answer = await ask({ ...hello, model: "nemotron-3.5-lightning-free" });
  assert.equal(answer.status, 502);
  assert.deepEqual(seenRedirects, ["manual"]);
  assert.equal(calls.length, 1);
  assert.equal(cancelled, true);
});

test("every model in the plan routes to its exact upstream model and never silently substitutes", async () => {
  const { ask, refusal, sent } = setUp({ withFireworksMock: true });
  for (const model of PLAN_MODELS) {
    const answer = await ask({ ...hello, model });
    assert.equal(answer.status, 200, model);
    await answer.text();
  }
  const byModel = new Map(PLAN_MODELS.map((m, i) => [m, sent[i]!.model]));
  assert.equal(
    byModel.get("nemotron-3.5-lightning-free"),
    "accounts/fireworks/models/nemotron-lightning-3p5-30b-a3b",
  );
  assert.equal(
    byModel.get("kimi-k3.1-pro"),
    "accounts/fireworks/models/kimi-k3p1-pro",
  );
  for (const model of ["@cf/zai-org/glm-5.3", "constructor", undefined, 3]) {
    const answer = await ask({ ...hello, model });
    assert.equal(answer.status, 400);
    assert.equal(await refusal(answer), "bad_request");
  }
  assert.equal(sent.length, PLAN_MODELS.length);

  // With Cloudflare only, Fireworks/DeepInfra-only models refuse with 502 instead of substituting.
  const cfOnly = setUp();
  for (const model of ["kimi-k3.1-pro", "nemotron-3.5-lightning-free"]) {
    const answer = await cfOnly.ask({ ...hello, model });
    assert.equal(answer.status, 502, model);
    assert.equal(await cfOnly.refusal(answer), "provider_unavailable");
  }
  assert.equal(cfOnly.sent.length, 0);
});

test("only a current plan on a registered computer is served", async () => {
  const { ask, db, refusal, sent, state } = setUp();
  assert.equal((await ask(hello, "not-a-licence")).status, 401);
  state.now = PAID + 15 * DAY;
  assert.equal(await refusal(await ask()), "subscription_ended");
  state.now = START;
  db.exec("DELETE FROM devices");
  assert.equal(await refusal(await ask()), "not_recognised");
  assert.equal(sent.length, 0);
});

test("monthly allowance, clamped final reserve, pacing caps, and top-up overflow all work together", async () => {
  const {
    ask,
    db,
    licence,
    refusal,
    sent,
    setTopUp,
    setUsed,
    settled,
    state,
    topUpBalance,
    usage,
  } = setUp({
    answer: () =>
      reply({
        completion_tokens: 100,
        prompt_tokens: 1_000,
      }),
    withFireworksMock: true,
  });

  // Near the monthly limit (only 2,000 left): clamped reservation shrinks max_completion_tokens so it cannot overshoot.
  setUsed(ALLOWANCE_PER_SEAT_BY_PLAN.professional - 2_000);
  const last = await ask();
  assert.equal(last.status, 200);
  await last.text();
  await settled();
  const cappedMax = sent[0]!.input["max_completion_tokens"] as number;
  assert.ok(cappedMax > 0 && cappedMax < 2_000, String(cappedMax));
  // Small positive remaining balance never reports 100% used.
  assert.equal((await usage()).usedPercent, 99);

  // At 100%, paid models refuse with 402 allowance_used...
  setUsed(ALLOWANCE_PER_SEAT_BY_PLAN.professional);
  const refused = await ask();
  assert.equal(refused.status, 402);
  assert.equal(await refusal(refused), "allowance_used");
  // ...while always-free models keep working seamlessly!
  const overflow = await ask({ ...hello, model: FREE_PLAN_MODELS[0] });
  assert.equal(overflow.status, 200);
  await overflow.text();
  await settled();

  // Adding prepaid top-up credit does NOT silently spend it without explicit consent!
  setTopUp(500_000);
  const refusedWithoutConsent = await ask();
  assert.equal(refusedWithoutConsent.status, 402);
  assert.equal(await refusal(refusedWithoutConsent), "allowance_used");
  assert.equal(topUpBalance(), 500_000);

  // With explicit capped consent headers, paid models continue within the cap.
  const paidWithTopUp = await ask(hello, licence, {
    "X-Teyrin-TopUp-Cap-MicroUsd": "200000",
    "X-Teyrin-TopUp-Consent-Id": "consent_abc1234567890",
    "X-Teyrin-TopUp-Expires-At": String(state.now + 3600_000),
  });
  assert.equal(paidWithTopUp.status, 200);
  await paidWithTopUp.text();
  await settled();
  assert.ok(topUpBalance() < 500_000);
  assert.ok(((await usage()).topUpBalanceUsd ?? 0) > 0);

  // A new billing period resets the monthly allowance.
  db.prepare("UPDATE subscriptions SET paid_through = ?").run(PAID + 28 * DAY);
  state.now = START + FIVE_HOUR_MS;
  assert.equal((await ask()).status, 200);
  assert.ok(sent.length >= 4);
});

test("5-hour pacing cap turns away bursts and resets in the next window", async () => {
  const { ask, db, refusal, state, usage } = setUp({ withFireworksMock: true });
  const fiveHourLimit = Math.ceil(
    ALLOWANCE_PER_SEAT_BY_PLAN.professional * FIVE_HOUR_SHARE,
  );
  const fiveHourKey = Math.floor(state.now / FIVE_HOUR_MS);
  db.prepare(
    "INSERT INTO model_window_spending VALUES ('sub_1', '5h', ?, ?)",
  ).run(fiveHourKey, fiveHourLimit);

  const blocked = await ask();
  assert.equal(blocked.status, 429);
  assert.equal(await refusal(blocked), "window_limit_reached");
  assert.equal((await usage()).fiveHourUsedPercent, 100);

  // Always-free model still works during a 5-hour pace limit.
  assert.equal(
    (await ask({ ...hello, model: FREE_PLAN_MODELS[0] })).status,
    200,
  );

  // Next 5-hour window resumes normal access.
  state.now += FIVE_HOUR_MS;
  assert.equal((await ask()).status, 200);
});

test("expired reservations release automatically after TTL, while late replies still settle once", async () => {
  const { ask, db, settled, state, used } = setUp({
    answer: () => reply({ completion_tokens: 1_000, prompt_tokens: 1_000 }),
  });
  db.prepare(
    "INSERT INTO model_reservations (id, subscription_id, period, amount, source, expires_at) VALUES ('stale_1', 'sub_1', ?, ?, 'plan', ?)",
  ).run(PAID, ALLOWANCE_PER_SEAT_BY_PLAN.professional, state.now - 1);
  const first = await ask();
  assert.equal(first.status, 200);
  await first.text();
  const stale = db
    .prepare("SELECT id FROM model_reservations WHERE id = 'stale_1'")
    .get();
  assert.equal(stale, undefined);

  // Even if a reply finishes after the 10-minute TTL purged its reservation row, it is still charged once.
  let releaseStream: (() => void) | undefined;
  const slow = setUp({
    answer: () =>
      new Response(
        new ReadableStream({
          start(controller) {
            void new Promise<void>((resolve) => {
              releaseStream = resolve;
            }).then(() => {
              controller.enqueue(
                new TextEncoder().encode(
                  `data: ${JSON.stringify({ choices: [{ delta: { content: "slow" } }], usage: { completion_tokens: 1_000, prompt_tokens: 10_000 } })}\n\ndata: [DONE]\n\n`,
                ),
              );
              controller.close();
            });
          },
        }),
      ),
  });
  const slowRes = await slow.ask();
  assert.equal(slowRes.status, 200);
  // Advance past TTL and purge the reservation row before the stream completes.
  slow.state.now += RESERVATION_TTL_MS + 1_000;
  slow.db
    .prepare("DELETE FROM model_reservations WHERE expires_at <= ?")
    .run(slow.state.now);
  releaseStream?.();
  await slowRes.text();
  await slow.settled();
  // Cloudflare DeepSeek V4.1 Flash: 10,000 * $0.30 + 1,000 * $1.20 = 4,200 micro-USD.
  assert.equal(slow.used(), 4_200);

  // Wait for the earlier fast reply too, then verify an unexpired reservation blocks excess spend.
  await settled();
  assert.ok(used() > 0);
  db.prepare(
    "INSERT INTO model_reservations (id, subscription_id, period, amount, source, expires_at) VALUES ('live_1', 'sub_1', ?, ?, 'plan', ?)",
  ).run(
    PAID,
    ALLOWANCE_PER_SEAT_BY_PLAN.professional,
    state.now + RESERVATION_TTL_MS,
  );
  assert.equal((await ask()).status, 402);
});

test("Pro plan provides its larger monthly allowance", async () => {
  const { ask, setUsed, usage } = setUp({ plan: "pro" });
  setUsed(ALLOWANCE_PER_SEAT_BY_PLAN.professional);
  assert.ok((await usage()).usedPercent < 50);
  assert.equal((await ask()).status, 200);
});

test("annual subscriptions reset their monthly allowance each calendar month", async () => {
  const { ask, db, refusal, state, usage } = setUp();
  const annualPaidThrough = Date.parse("2028-02-01T00:00:00Z");
  const monthOneEnd = Date.parse("2027-03-01T00:00:00Z");
  const monthTwoEnd = Date.parse("2027-04-01T00:00:00Z");
  db.prepare(
    "UPDATE subscriptions SET paid_through = ? WHERE id = 'sub_1'",
  ).run(annualPaidThrough);
  assert.equal((await usage()).resetsAt, monthOneEnd);

  db.prepare(
    "INSERT OR REPLACE INTO model_spending VALUES ('sub_1', ?, ?)",
  ).run(monthOneEnd, ALLOWANCE_PER_SEAT_BY_PLAN.professional);
  const blocked = await ask();
  assert.equal(blocked.status, 402);
  assert.equal(await refusal(blocked), "allowance_used");

  state.now = monthOneEnd + 1_000;
  const nextMonthUsage = await usage();
  assert.equal(nextMonthUsage.resetsAt, monthTwoEnd);
  assert.equal(nextMonthUsage.usedPercent, 0);
  assert.equal((await ask()).status, 200);

  // Month 11 (43 days before paidThrough) resets at 2028-01-01, never jumping to paidThrough early.
  state.now = annualPaidThrough - 43 * DAY;
  assert.equal((await usage()).resetsAt, Date.parse("2028-01-01T00:00:00Z"));

  // Month 12 starts on 2028-01-01 and resets at paidThrough (2028-02-01).
  state.now = Date.parse("2028-01-01T00:00:00Z");
  assert.equal((await usage()).resetsAt, annualPaidThrough);
});

test("free pass enforces IP mint limit, IP spend cap, global daily cap, and output ceiling", async () => {
  const { ask, db, handle, refusal, sent, settled, state, usage } = setUp({
    answer: () => reply({ completion_tokens: 50, prompt_tokens: 100 }),
    withFireworksMock: true,
  });
  const mint = (deviceId: string, ip: string) =>
    handle(
      new Request("https://billing.example/v1/free-pass", {
        body: JSON.stringify({ deviceId }),
        headers: {
          "CF-Connecting-IP": ip,
          "X-Teyrin-Sandbox-Key": SANDBOX_KEY,
        },
        method: "POST",
      }),
    );

  // Same IP can mint up to FREE_PASSES_PER_IP_PER_DAY passes, then gets 429 free_pass_limit.
  let firstPass = "";
  for (let i = 0; i < FREE_PASSES_PER_IP_PER_DAY; i += 1) {
    const r = await mint(randomUUID(), "198.51.100.1");
    assert.equal(r.status, 200);
    const data = (await r.json()) as { freePass: string };
    if (i === 0) firstPass = data.freePass;
  }
  const fourth = await mint(randomUUID(), "198.51.100.1");
  assert.equal(fourth.status, 429);
  assert.equal(await refusal(fourth), "free_pass_limit");

  // Free models clamp max_completion_tokens to FREE_MAX_OUTPUT_TOKENS.
  const ok = await ask(
    { ...hello, max_tokens: 32_000, model: FREE_PLAN_MODELS[0] },
    firstPass,
    { "CF-Connecting-IP": "198.51.100.1" },
  );
  assert.equal(ok.status, 200);
  await ok.text();
  await settled();
  assert.equal(sent[0]!.input["max_completion_tokens"], FREE_MAX_OUTPUT_TOKENS);

  // Paid models are refused for a free pass.
  const denied = await ask({ ...hello, model: FLASH }, firstPass, {
    "CF-Connecting-IP": "198.51.100.1",
  });
  assert.equal(denied.status, 403);
  assert.equal(await refusal(denied), "plan_required");

  // Rotating deviceIds cannot bypass the IP daily spend cap.
  const { createHash } = await import("node:crypto");
  const dayKey = Math.floor(state.now / DAY);
  const ipHash = createHash("sha256")
    .update("ip:198.51.100.1", "utf8")
    .digest("hex");
  db.prepare("INSERT OR REPLACE INTO free_spending VALUES (?, ?, ?, 1)").run(
    ipHash,
    dayKey,
    FREE_IP_DAILY_BUDGET,
  );
  const ipBlocked = await ask(
    { ...hello, model: FREE_PLAN_MODELS[0] },
    firstPass,
    { "CF-Connecting-IP": "198.51.100.1" },
  );
  assert.equal(ipBlocked.status, 429);
  assert.equal(await refusal(ipBlocked), "free_ip_daily_limit");

  // Exhausting the global free daily budget stops anonymous free users without blocking paying subscribers.
  const otherPassRes = await mint(randomUUID(), "203.0.113.5");
  const { freePass: otherPass } = (await otherPassRes.json()) as {
    freePass: string;
  };
  const globalHash = createHash("sha256")
    .update("global:free", "utf8")
    .digest("hex");
  db.prepare("INSERT OR REPLACE INTO free_spending VALUES (?, ?, ?, 1)").run(
    globalHash,
    dayKey,
    GLOBAL_FREE_DAILY_BUDGET,
  );
  const globalBlocked = await ask(
    { ...hello, model: FREE_PLAN_MODELS[0] },
    otherPass,
    { "CF-Connecting-IP": "203.0.113.5" },
  );
  assert.equal(globalBlocked.status, 429);
  assert.equal(await refusal(globalBlocked), "free_shared_pool_exhausted");

  // Insert a stale row from 3 days earlier (beyond the 2-day IP-hash retention limit) and confirm a paying subscriber's overflow request succeeds AND prunes it.
  const staleHash = createHash("sha256")
    .update("ip:stale-test", "utf8")
    .digest("hex");
  db.prepare("INSERT OR REPLACE INTO free_spending VALUES (?, ?, 500, 1)").run(
    staleHash,
    dayKey - 3,
  );
  const paidOverflow = await ask({ ...hello, model: FREE_PLAN_MODELS[0] });
  assert.equal(paidOverflow.status, 200);
  await paidOverflow.text();
  await settled();
  const staleRow = db
    .prepare("SELECT subject_hash FROM free_spending WHERE subject_hash = ?")
    .get(staleHash);
  assert.equal(staleRow, undefined);

  // Usage endpoint works for active pass; expired pass returns 401.
  const fpUsage = await usage({ freePass: firstPass });
  assert.equal(fpUsage.mode, "free");
  assert.ok((fpUsage.freeUsedPercent ?? 0) > 0);
  const expiredPass = signFreePass(
    {
      deviceId: randomUUID(),
      expiresAt: state.now - 1_000,
      issuedAt: state.now - 10_000,
      v: 1,
    },
    privateKey,
  );
  assert.equal(
    (await ask({ ...hello, model: FREE_PLAN_MODELS[0] }, expiredPass)).status,
    401,
  );
});

test("free pass enforces daily request cap and shrinks max_completion_tokens when budget is tight", async () => {
  const { ask, db, handle, refusal, sent, settled, state } = setUp({
    answer: () => reply({ completion_tokens: 50, prompt_tokens: 100 }),
    withFireworksMock: true,
  });
  const devId = randomUUID();
  const fpRes = await handle(
    new Request("https://billing.example/v1/free-pass", {
      body: JSON.stringify({ deviceId: devId }),
      headers: {
        "CF-Connecting-IP": "198.51.100.9",
        "X-Teyrin-Sandbox-Key": SANDBOX_KEY,
      },
      method: "POST",
    }),
  );
  const { freePass } = (await fpRes.json()) as { freePass: string };

  // When remaining free budget is tiny (500 micro-USD), max_completion_tokens shrinks to fit inside it.
  const { createHash } = await import("node:crypto");
  const dayKey = Math.floor(state.now / DAY);
  const devHash = createHash("sha256")
    .update(`dev:${devId}`, "utf8")
    .digest("hex");
  db.prepare("INSERT OR REPLACE INTO free_spending VALUES (?, ?, ?, 1)").run(
    devHash,
    dayKey,
    FREE_STARTER_DAILY_BUDGET - 500,
  );
  const shrunk = await ask(
    { ...hello, max_tokens: 4_096, model: FREE_PLAN_MODELS[0] },
    freePass,
    { "CF-Connecting-IP": "198.51.100.9" },
  );
  assert.equal(shrunk.status, 200);
  await shrunk.text();
  await settled();
  const shrunkMax = sent[0]!.input["max_completion_tokens"] as number;
  assert.ok(shrunkMax >= 128 && shrunkMax < 4_096, String(shrunkMax));

  // Reaching the daily request limit stops further free requests until tomorrow.
  db.prepare("INSERT OR REPLACE INTO free_spending VALUES (?, ?, 0, ?)").run(
    devHash,
    dayKey,
    FREE_STARTER_DAILY_REQUESTS,
  );
  const capped = await ask({ ...hello, model: FREE_PLAN_MODELS[0] }, freePass, {
    "CF-Connecting-IP": "198.51.100.9",
  });
  assert.equal(capped.status, 429);
  assert.equal(await refusal(capped), "free_daily_limit");

  // Estimate reserve no longer caps output tokens at 8,192.
  const fullReserve = estimateReserve(
    { images: 0, maxOutput: 32_000, promptBytes: 0 },
    { cached: 0, input: 0, output: 1 },
  );
  assert.equal(fullReserve, 32_000);
});

test("a failed request costs nothing and does not repeat the supplier's words", async () => {
  for (const [status, expected] of [
    [400, 400],
    [429, 429],
    [500, 502],
  ] as const) {
    const { ask, settled, used } = setUp({
      answer: () => new Response("supplier account 12345", { status }),
    });
    const answer = await ask();
    assert.equal(answer.status, expected);
    assert.doesNotMatch(await answer.text(), /12345/u);
    await settled();
    assert.equal(used(), 0);
  }
  const broken = setUp({ answer: () => Promise.reject(new Error("no route")) });
  assert.equal((await broken.ask()).status, 502);
  assert.equal(broken.used(), 0);
});

test("a stopped or broken reply is still paid for", async () => {
  const words = "x".repeat(4_000);
  const endless = () =>
    new Response(
      new ReadableStream({
        pull(controller) {
          controller.enqueue(
            new TextEncoder().encode(
              `data: ${JSON.stringify({ choices: [{ delta: { content: words } }] })}\n\n`,
            ),
          );
        },
      }),
    );
  const stopped = setUp({ answer: endless });
  const reader = (await stopped.ask()).body!.getReader();
  await reader.read();
  await reader.cancel();
  await stopped.settled();
  // About 1,000 tokens or more were written before Stop, at $1.20 a million.
  assert.ok(stopped.used() >= 1_200 && stopped.used() < 10_000);

  const silent = setUp({ answer: () => reply() });
  await (await silent.ask()).text();
  await silent.settled();
  assert.ok(silent.used() > 0);
});

test("a client can't raise the bill, exceed context silently, or make the service fetch anything", async () => {
  const { ask, refusal, sent } = setUp({ withFireworksMock: true });
  const answer = await ask({
    ...hello,
    max_tokens: 9_999_999,
    metadata: { a: "b" },
    n: 50,
    reasoning_effort: "max",
    stream: false,
    tool_choice: "auto",
  });
  await answer.text();
  const { input } = sent[0]!;
  assert.equal(input["max_completion_tokens"], 32_000);
  assert.equal(input["stream"], true);
  for (const key of ["metadata", "n", "reasoning_effort", "tool_choice"]) {
    assert.equal(key in input, false, key);
  }
  const med = await ask({ ...hello, reasoning_effort: "medium" });
  await med.text();
  assert.equal(sent[1]!.input["reasoning_effort"], "medium");

  // Oversized prompt is refused as 400 request_too_large, never 402 allowance_used.
  const huge = await ask({
    messages: [{ content: "a".repeat(900_000), role: "user" }],
    model: FREE_PLAN_MODELS[0],
  });
  assert.equal(huge.status, 400);
  assert.equal(await refusal(huge), "request_too_large");

  const picture = (url: string, model = FLASH) =>
    ask({
      messages: [
        {
          content: [{ image_url: { url }, type: "image_url" }],
          role: "user",
        },
      ],
      model,
    });
  const data = "data:image/png;base64,AAAA";
  assert.equal((await picture("https://example.com/a.png")).status, 400);
  assert.equal((await picture(data, "glm-5.3")).status, 400);
  assert.equal((await picture(data, "kimi-k3.1-pro")).status, 200);
  assert.equal((await picture(data)).status, 200);
});

test("too many requests in a minute are turned away before any cost", async () => {
  const { ask, refusal, sent, state, used } = setUp();
  state.busy = true;
  const answer = await ask();
  assert.equal(answer.status, 429);
  assert.equal(await refusal(answer), "busy");
  assert.equal(sent.length + used(), 0);
});

test("B01, B02, B05, E09 & DeepInfra cache key: exact balances, consent cap race, distinct free errors, failover cost guard", async () => {
  // 1. Small positive remaining balance NEVER reports 100% used.
  const b01 = setUp({ withFireworksMock: true });
  b01.setUsed(ALLOWANCE_PER_SEAT_BY_PLAN.professional - 5_000); // $0.005 left
  const b01Usage = (await b01.usage()) as {
    readonly monthly?: { readonly remainingMicroUsd: number };
    readonly schemaVersion?: number;
    readonly usedPercent: number;
  };
  assert.equal(b01Usage.schemaVersion, 2);
  assert.equal(b01Usage.usedPercent, 99);
  assert.equal(b01Usage.monthly?.remainingMicroUsd, 5_000);

  // 2. Concurrent requests against a $0.05 prepaid consent cap never exceed the cap.
  const b02 = setUp({
    answer: () => reply({ completion_tokens: 100, prompt_tokens: 1_000 }),
    withFireworksMock: true,
  });
  b02.setUsed(ALLOWANCE_PER_SEAT_BY_PLAN.professional);
  b02.setTopUp(8_000_000);
  const consentHeaders = {
    "X-Teyrin-TopUp-Cap-MicroUsd": "50000",
    "X-Teyrin-TopUp-Consent-Id": "consent_cap_race_0001",
    "X-Teyrin-TopUp-Expires-At": String(b02.state.now + 3600_000),
  };
  const r1 = await b02.ask(hello, b02.licence, consentHeaders);
  const r2 = await b02.ask(hello, b02.licence, consentHeaders);
  await Promise.all([r1.text(), r2.text()]);
  await b02.settled();
  assert.ok(r1.status === 200 || r2.status === 200);
  assert.ok(
    8_000_000 - b02.topUpBalance() <= 50_000,
    "settled prepaid spend must never exceed consent cap",
  );

  // 3. Shared free daily pool exhaustion reports free_shared_pool_exhausted (not personal limit).
  const b05 = setUp({ withFireworksMock: true });
  const { createHash } = await import("node:crypto");
  const dayKey = Math.floor(b05.state.now / DAY);
  const globalHash = createHash("sha256")
    .update("global:free", "utf8")
    .digest("hex");
  b05.db
    .prepare("INSERT INTO free_spending VALUES (?, ?, ?, 10)")
    .run(globalHash, dayKey, GLOBAL_FREE_DAILY_BUDGET);
  const freePass = signFreePass(
    {
      deviceId: b05.deviceId,
      expiresAt: b05.state.now + DAY,
      issuedAt: b05.state.now,
      v: 1,
    },
    privateKey,
  );
  const poolRefused = await b05.ask(
    { ...hello, model: FREE_PLAN_MODELS[0] },
    freePass,
  );
  assert.equal(poolRefused.status, 429);
  assert.equal(await b05.refusal(poolRefused), "free_shared_pool_exhausted");

  // 4. DeepInfra receives prompt_cache_key for repeated-context savings, and
  //    expensive Cloudflare backup route is filtered out when primary is cheaper DeepInfra.
  const capturedBodies: Record<string, unknown>[] = [];
  let cfCalls = 0;
  const di = setUp({
    answer: () => {
      cfCalls += 1;
      return reply({ completion_tokens: 10, prompt_tokens: 100 });
    },
    fetcher: async (_url, init) => {
      capturedBodies.push(
        JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
      );
      return new Response("upstream busy", { status: 503 });
    },
    suppliers: {
      cloudflare: {
        run: async () => {
          cfCalls += 1;
          return reply({ completion_tokens: 10, prompt_tokens: 100 });
        },
      },
      deepinfra: { apiKey: "di-test" },
      order: ["deepinfra", "cloudflare"],
      preferred: "deepinfra",
    },
  });
  const diRes = await di.ask();
  assert.equal(diRes.status, 502);
  assert.equal(
    cfCalls,
    0,
    "must not fail over to 3-4x pricier Cloudflare route",
  );
  assert.equal(typeof capturedBodies[0]?.["prompt_cache_key"], "string");
});

test("E09: non-retryable 4xx on lone supplier stops at 1 attempt and partial SSE failure never retries", async () => {
  let calls400 = 0;
  const badReq = setUp({
    fetcher: async () => {
      calls400 += 1;
      return new Response("invalid", { status: 400 });
    },
    suppliers: {
      deepinfra: { apiKey: "di-test" },
      order: ["deepinfra"],
      preferred: "deepinfra",
    },
  });
  const res400 = await badReq.ask();
  assert.equal(res400.status, 400);
  assert.equal(calls400, 1);

  let streamCalls = 0;
  const partialStream = setUp({
    fetcher: async () => {
      streamCalls += 1;
      return new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(
              new TextEncoder().encode(
                `data: ${JSON.stringify({ choices: [{ delta: { content: "partial" } }] })}\n\n`,
              ),
            );
            controller.error(new Error("dropped mid-stream"));
          },
        }),
        { headers: { "Content-Type": "text/event-stream" }, status: 200 },
      );
    },
    suppliers: {
      deepinfra: { apiKey: "di-test" },
      order: ["deepinfra"],
      preferred: "deepinfra",
    },
  });
  const resStream = await partialStream.ask();
  assert.equal(resStream.status, 200);
  await resStream.text().catch(() => undefined);
  await partialStream.settled();
  assert.equal(streamCalls, 1);
});

test("POST /v1/chat/completions cleanly passes OpenAI tool-calling loops and vision image_url parts for deepseek-v4.1-flash and kimi-k3.1-pro", async () => {
  const sampleTools = [
    {
      function: {
        description: "Search public web pages with a short sanitised query.",
        name: "web_search",
        parameters: {
          properties: { query: { type: "string" } },
          required: ["query"],
          type: "object",
        },
      },
      type: "function",
    },
    {
      function: {
        description: "Check weather forecast for a named place.",
        name: "weather_check",
        parameters: {
          properties: {
            location: { type: "string" },
            tomorrow: { type: "boolean" },
          },
          required: ["location"],
          type: "object",
        },
      },
      type: "function",
    },
  ];
  const jpegDataUrl = "data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/";

  for (const model of ["deepseek-v4.1-flash", "kimi-k3.1-pro"] as const) {
    const toolCallStream = () =>
      sse(
        {
          choices: [
            {
              delta: {
                role: "assistant",
                tool_calls: [
                  {
                    function: {
                      arguments: '{"location":"Gibside","tomorrow":true}',
                      name: "weather_check",
                    },
                    id: "call_weather_1",
                    index: 0,
                    type: "function",
                  },
                ],
              },
              finish_reason: null,
              index: 0,
            },
          ],
        },
        {
          choices: [{ delta: {}, finish_reason: "tool_calls", index: 0 }],
          usage: { completion_tokens: 40, prompt_tokens: 500 },
        },
      );

    const { ask, sent, settled, used } = setUp({
      answer: toolCallStream,
      withFireworksMock: true,
    });

    const multiStepMessages = [
      { content: "You are a helpful mobile assistant.", role: "system" },
      {
        content: [
          {
            text: "What is in this screenshot and what is the weather?",
            type: "text",
          },
          {
            image_url: { detail: "high", url: jpegDataUrl },
            type: "image_url",
          },
        ],
        role: "user",
      },
      {
        content: null,
        role: "assistant",
        tool_calls: [
          {
            function: {
              arguments: '{"query":"Back Market MacBook Air M2 price UK"}',
              name: "web_search",
            },
            id: "call_search_1",
            type: "function",
          },
        ],
      },
      {
        content: JSON.stringify({
          results: [{ snippet: "£629 refurbished", title: "MacBook Air M2" }],
        }),
        name: "web_search",
        role: "tool",
        tool_call_id: "call_search_1",
      },
    ];

    const res = await ask({
      messages: multiStepMessages,
      model,
      parallel_tool_calls: true,
      tool_choice: "auto",
      tools: sampleTools,
    });
    assert.equal(res.status, 200, model);
    const bodyText = await res.text();
    assert.match(bodyText, /call_weather_1/u);
    assert.match(bodyText, /weather_check/u);
    assert.match(bodyText, /"finish_reason":"tool_calls"/u);
    await settled();
    assert.ok(used() > 0, `${model} should settle usage cost`);

    const forwarded = sent[0]!.input;
    assert.deepEqual(forwarded["tools"], sampleTools);
    assert.equal(forwarded["tool_choice"], "auto");
    assert.equal(forwarded["parallel_tool_calls"], true);
    assert.deepEqual(forwarded["messages"], multiStepMessages);

    // Function-specific object tool_choice is also preserved intact.
    const forcedChoice = {
      function: { name: "weather_check" },
      type: "function",
    };
    const resForced = await ask({
      messages: multiStepMessages,
      model,
      tool_choice: forcedChoice,
      tools: sampleTools,
    });
    assert.equal(resForced.status, 200, `${model} forced tool_choice`);
    await resForced.text();
    await settled();
    assert.deepEqual(sent[1]!.input["tool_choice"], forcedChoice);
  }

  // Validation rejects malformed tool messages, invalid tool specs, and empty image data URLs.
  const { ask, refusal } = setUp({ withFireworksMock: true });
  const missingToolCallId = await ask({
    messages: [
      { content: "hi", role: "user" },
      { content: "result", role: "tool" },
    ],
    model: FLASH,
    tools: sampleTools,
  });
  assert.equal(missingToolCallId.status, 400);
  assert.equal(await refusal(missingToolCallId), "bad_request");

  const badTools = await ask({
    messages: [{ content: "hi", role: "user" }],
    model: FLASH,
    tools: ["not-an-object"],
  });
  assert.equal(badTools.status, 400);

  const emptyBase64Img = await ask({
    messages: [
      {
        content: [
          { image_url: { url: "data:image/png;base64," }, type: "image_url" },
        ],
        role: "user",
      },
    ],
    model: FLASH,
  });
  assert.equal(emptyBase64Img.status, 400);
});

test("a supplier that never starts is given up on, and a slow stream is not", async () => {
  const both: UpstreamSuppliers = {
    deepinfra: { apiKey: "di_test", baseUrl: "https://deepinfra.test/" },
    fireworks: { apiKey: "fw_test", baseUrl: "https://fireworks.test/" },
  };
  const routes = [
    { supplier: "fireworks", upstream: "one" },
    { supplier: "deepinfra", upstream: "two" },
  ] as unknown as Parameters<typeof runWithFailover>[0];
  let calls = 0;
  let aborted = false;
  const fetcher = (async (url: string, init: RequestInit) => {
    calls += 1;
    if (url.includes("fireworks")) {
      init.signal?.addEventListener("abort", () => (aborted = true));
      return new Promise<Response>(() => {});
    }
    return new Response(
      new ReadableStream({
        start(controller) {
          setTimeout(() => {
            controller.enqueue(new TextEncoder().encode("late words"));
            controller.close();
          }, 60);
        },
      }),
    );
  }) as unknown as typeof fetch;
  const result = await runWithFailover(routes, {}, "s", both, fetcher, 20);
  assert.equal(result.route.supplier, "deepinfra");
  assert.equal(await result.response.text(), "late words");
  assert.equal(aborted, true);

  calls = 0;
  await assert.rejects(
    runWithFailover(
      routes.slice(0, 1),
      {},
      "s",
      { fireworks: both.fireworks! },
      fetcher,
      20,
    ),
    /timed out/u,
  );
  assert.equal(calls, 1);
});

test("POST /v1/chat/completions maps supplier timeout to 504 and transport error to 502 with reservation released", async () => {
  const hanging = setUp({
    fetcher: (async (_url: string, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () =>
          reject(new Error("aborted")),
        );
      })) as unknown as typeof fetch,
    suppliers: { deepinfra: { apiKey: "di_test" } },
    supplierStartTimeoutMs: 20,
  });
  const timeoutRes = await hanging.ask(hello);
  await hanging.settled();
  assert.equal(timeoutRes.status, 504);
  assert.equal(await hanging.refusal(timeoutRes), "supplier_timeout");
  assert.equal(
    (
      hanging.db
        .prepare("SELECT COUNT(*) AS count FROM model_reservations")
        .get() as { count: number }
    ).count,
    0,
  );
  assert.equal(hanging.used(), 0);

  const down = setUp({
    fetcher: (async () => {
      throw new TypeError("fetch failed");
    }) as unknown as typeof fetch,
    suppliers: { deepinfra: { apiKey: "di_test" } },
    supplierStartTimeoutMs: 20,
  });
  const downRes = await down.ask(hello);
  await down.settled();
  assert.equal(downRes.status, 502);
  assert.equal(await down.refusal(downRes), "supplier_unavailable");
  assert.equal(
    (
      down.db
        .prepare("SELECT COUNT(*) AS count FROM model_reservations")
        .get() as { count: number }
    ).count,
    0,
  );
  assert.equal(down.used(), 0);
});
