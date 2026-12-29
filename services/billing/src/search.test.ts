import assert from "node:assert/strict";
import { createHash, generateKeyPairSync } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { signFreePass, signLicence } from "@teyrin/licensing";

import { createBillingHandler } from "./index.js";
import { BillingStore, type SqlDatabase, type SqlStatement } from "./store.js";

function sqliteDb(): SqlDatabase {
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
  return {
    batch: async (statements) => {
      const results: { readonly meta: { readonly changes: number } }[] = [];
      for (const stmt of statements) {
        results.push(await stmt.run());
      }
      return results;
    },
    prepare: (sql) => statement(sql, []),
  };
}

test("POST /v1/search enforces auth, active subscriptions, daily caps, refunds on failure, and proxies Brave cleanly", async () => {
  const { privateKey } = generateKeyPairSync("ed25519");
  const nowMs = Date.UTC(2026, 11, 28, 12, 0, 0);
  const freePass = signFreePass(
    {
      deviceId: "11111111-2222-4333-8444-555555555555",
      expiresAt: nowMs + 86_400_000,
      issuedAt: nowMs,
      v: 1,
    },
    privateKey,
  );

  // Unconfigured deployment returns clean 503 search_unconfigured:
  const unconfigured = createBillingHandler({
    database: sqliteDb(),
    licencePrivateKey: privateKey,
    now: () => nowMs,
    pricePlans: {},
    stripeSecretKey: "sk_test_123",
    stripeWebhookSecret: "whsec_test_123",
    testMode: true,
  });

  const noAuthRes = await unconfigured(
    new Request("https://billing.teyrin.app/v1/search", {
      body: JSON.stringify({ query: "Gibside opening hours" }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    }),
  );
  assert.equal(noAuthRes.status, 401);

  const unconfRes = await unconfigured(
    new Request("https://billing.teyrin.app/v1/search", {
      body: JSON.stringify({ query: "Gibside opening hours" }),
      headers: {
        Authorization: `Bearer ${freePass}`,
        "Content-Type": "application/json",
      },
      method: "POST",
    }),
  );
  assert.equal(unconfRes.status, 503);
  const unconfJson = (await unconfRes.json()) as { error?: { code?: string } };
  assert.equal(unconfJson.error?.code, "search_unconfigured");

  // Configured Brave deployment backed by real SQLite enforces:
  // 1. Cancelled subscription refused with 403 and zero upstream calls.
  // 2. Free pass daily cap (15 ok, 16th refused 429 with zero upstream calls).
  // 3. Upstream Brave outage refunds the daily quota slot.
  const db = sqliteDb();
  const store = new BillingStore(db);
  await store.apply({
    customerId: "cus_canceled",
    eventAt: new Date(nowMs - 200 * 86_400_000).toISOString(),
    id: "sub_canceled_1",
    paidThrough: nowMs - 200 * 86_400_000,
    plan: "pro",
    seats: 1,
    status: "canceled",
  });
  await store.addDevice({
    deviceId: "22222222-3333-4444-8555-666666666666",
    limit: 3,
    now: nowMs - 201 * 86_400_000,
    subscriptionId: "sub_canceled_1",
  });
  const canceledLicence = signLicence(
    {
      deviceId: "22222222-3333-4444-8555-666666666666",
      expiresAt: nowMs + 86_400_000,
      issuedAt: nowMs - 201 * 86_400_000,
      paidThrough: nowMs - 200 * 86_400_000,
      plan: "pro",
      seats: 1,
      subscriptionId: "sub_canceled_1",
      v: 1,
    },
    privateKey,
  );

  let upstreamCalls = 0;
  let forceFailUpstream = false;
  const configured = createBillingHandler({
    database: db,
    fetcher: async (input) => {
      upstreamCalls += 1;
      if (forceFailUpstream) {
        return new Response("upstream down", { status: 502 });
      }
      const url = String(input);
      if (url.startsWith("https://api.search.brave.com/res/v1/web/search")) {
        return new Response(
          JSON.stringify({
            web: {
              results: [
                {
                  description: "Open 10am-4pm daily.",
                  title: "Cragside | National Trust",
                  url: "https://www.nationaltrust.org.uk/visit/north-east/cragside",
                },
                {
                  description: "Should be skipped because not HTTPS.",
                  title: "Insecure",
                  url: "http://insecure.example.com",
                },
              ],
            },
          }),
          { headers: { "content-type": "application/json" }, status: 200 },
        );
      }
      return new Response(
        JSON.stringify({
          results: [
            {
              source: "National Trust",
              thumbnail: { src: "https://images.example.com/cragside.jpg" },
              title: "Cragside avenue",
              url: "https://www.nationaltrust.org.uk/visit/north-east/cragside",
            },
            {
              thumbnail: { src: "http://insecure.example.com/bad.jpg" },
              title: "Bad scheme",
            },
          ],
        }),
        { headers: { "content-type": "application/json" }, status: 200 },
      );
    },
    licencePrivateKey: privateKey,
    now: () => nowMs,
    pricePlans: {},
    search: { braveApiKey: "brave_test_key" },
    stripeSecretKey: "sk_test_123",
    stripeWebhookSecret: "whsec_test_123",
    testMode: true,
  });

  // 1. Cancelled plan must be rejected BEFORE any upstream search call:
  const canceledRes = await configured(
    new Request("https://billing.teyrin.app/v1/search", {
      body: JSON.stringify({ query: "Cragside" }),
      headers: {
        Authorization: `Bearer ${canceledLicence}`,
        "Content-Type": "application/json",
      },
      method: "POST",
    }),
  );
  assert.equal(canceledRes.status, 410);
  const canceledJson = (await canceledRes.json()) as {
    error?: { code?: string; message?: string };
  };
  assert.equal(canceledJson.error?.code, "subscription_ended");
  assert.equal(upstreamCalls, 0, "Cancelled plan must make zero paid calls");

  // 2. Upstream outage refunds quota so user still gets full 15 successful searches:
  forceFailUpstream = true;
  const failedRes = await configured(
    new Request("https://billing.teyrin.app/v1/search", {
      body: JSON.stringify({ query: "Cragside" }),
      headers: {
        Authorization: `Bearer ${freePass}`,
        "Content-Type": "application/json",
      },
      method: "POST",
    }),
  );
  assert.equal(failedRes.status, 503);
  forceFailUpstream = false;

  // 3. First search returns normalised results & HTTPS-only images:
  const okRes = await configured(
    new Request("https://billing.teyrin.app/v1/search", {
      body: JSON.stringify({
        includeImages: true,
        maxResults: 4,
        query: "Cragside",
      }),
      headers: {
        Authorization: `Bearer ${freePass}`,
        "Content-Type": "application/json",
      },
      method: "POST",
    }),
  );
  assert.equal(okRes.status, 200);
  const body = (await okRes.json()) as {
    images: { url: string }[];
    provider: string;
    results: { url: string }[];
  };
  assert.equal(body.provider, "brave");
  assert.equal(body.results.length, 1);
  assert.equal(
    body.results[0]?.url,
    "https://www.nationaltrust.org.uk/visit/north-east/cragside",
  );
  assert.equal(body.images.length, 1);
  assert.equal(body.images[0]?.url, "https://images.example.com/cragside.jpg");

  // 4. Exhaust remaining 14 free daily searches -> 16th refused with 429 & zero upstream calls:
  for (let i = 0; i < 14; i += 1) {
    const res = await configured(
      new Request("https://billing.teyrin.app/v1/search", {
        body: JSON.stringify({ query: `Cragside ${i}` }),
        headers: {
          Authorization: `Bearer ${freePass}`,
          "Content-Type": "application/json",
        },
        method: "POST",
      }),
    );
    assert.equal(res.status, 200, `Search ${i + 2} should succeed`);
  }
  const callsBeforeCap = upstreamCalls;
  const cappedRes = await configured(
    new Request("https://billing.teyrin.app/v1/search", {
      body: JSON.stringify({ query: "Over daily limit" }),
      headers: {
        Authorization: `Bearer ${freePass}`,
        "Content-Type": "application/json",
      },
      method: "POST",
    }),
  );
  assert.equal(cappedRes.status, 429);
  assert.equal(
    upstreamCalls,
    callsBeforeCap,
    "Search #16 over daily limit must make zero paid upstream calls",
  );
});

test("POST /v1/search and /v1/fetch respect mobile device pools independently of computer slots", async () => {
  const { privateKey } = generateKeyPairSync("ed25519");
  const nowMs = Date.UTC(2026, 11, 29, 9, 0, 0);
  const db = sqliteDb();
  const store = new BillingStore(db);

  // Plus plan: 2 computers + 2 mobile devices per seat
  await store.apply({
    customerId: "cus_mobile_pool",
    eventAt: new Date(nowMs - 1_000).toISOString(),
    id: "sub_mobile_pool_1",
    paidThrough: nowMs + 30 * 86_400_000,
    plan: "professional",
    seats: 1,
    status: "active",
  });
  // Fill both computer slots first:
  await store.addDevice({
    deviceId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1",
    deviceKind: "computer",
    limit: 2,
    now: nowMs,
    subscriptionId: "sub_mobile_pool_1",
  });
  await store.addDevice({
    deviceId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2",
    deviceKind: "computer",
    limit: 2,
    now: nowMs,
    subscriptionId: "sub_mobile_pool_1",
  });
  // Add a mobile phone slot:
  const mobileDeviceId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1";
  await store.addDevice({
    deviceId: mobileDeviceId,
    deviceKind: "mobile",
    limit: 2,
    now: nowMs,
    subscriptionId: "sub_mobile_pool_1",
  });

  const mobileLicence = signLicence(
    {
      deviceId: mobileDeviceId,
      expiresAt: nowMs + 86_400_000,
      issuedAt: nowMs,
      paidThrough: nowMs + 30 * 86_400_000,
      plan: "professional",
      seats: 1,
      subscriptionId: "sub_mobile_pool_1",
      v: 1,
    },
    privateKey,
  );

  const handler = createBillingHandler({
    database: db,
    fetcher: async (input) => {
      const url = String(input);
      if (url.startsWith("https://api.search.brave.com/")) {
        return new Response(
          JSON.stringify({
            web: {
              results: [
                {
                  description: "Beamish open 10am to 4pm.",
                  title: "Beamish Museum",
                  url: "https://www.beamish.org.uk/plan-your-visit/",
                },
              ],
            },
          }),
          { headers: { "content-type": "application/json" }, status: 200 },
        );
      }
      return new Response(
        "<html><head><title>Beamish &amp; Co</title><style>.x{color:red}</style></head>" +
          "<body><script>alert(1)</script><h1>Plan your visit</h1><p>Open 10am&ndash;4pm daily.</p></body></html>",
        {
          headers: { "content-type": "text/html; charset=utf-8" },
          status: 200,
        },
      );
    },
    licencePrivateKey: privateKey,
    now: () => nowMs,
    pricePlans: {},
    search: { braveApiKey: "brave_test_key" },
    stripeSecretKey: "sk_test_123",
    stripeWebhookSecret: "whsec_test_123",
    testMode: true,
  });

  const searchRes = await handler(
    new Request("https://billing.teyrin.app/v1/search", {
      body: JSON.stringify({ query: "Beamish opening times" }),
      headers: {
        Authorization: `Bearer ${mobileLicence}`,
        "Content-Type": "application/json",
      },
      method: "POST",
    }),
  );
  assert.equal(searchRes.status, 200);

  const fetchRes = await handler(
    new Request("https://billing.teyrin.app/v1/fetch", {
      body: JSON.stringify({
        url: "https://www.beamish.org.uk/plan-your-visit/?utm_source=google&fbclid=abc&day=today",
      }),
      headers: {
        Authorization: `Bearer ${mobileLicence}`,
        "Content-Type": "application/json",
      },
      method: "POST",
    }),
  );
  assert.equal(fetchRes.status, 200);
  const fetched = (await fetchRes.json()) as {
    finalUrl: string;
    text: string;
    title: string;
    untrustedData: boolean;
    url: string;
  };
  assert.equal(fetched.title, "Beamish & Co");
  assert.equal(fetched.untrustedData, true);
  assert.equal(
    fetched.url,
    "https://www.beamish.org.uk/plan-your-visit/?day=today",
  );
  assert.ok(fetched.text.includes("Plan your visit"));
  assert.ok(fetched.text.includes("Open 10am–4pm daily."));
  assert.ok(!fetched.text.includes("alert(1)"));
  assert.ok(!fetched.text.includes("color:red"));
});

test("POST /v1/fetch blocks SSRF targets, non-HTTPS URLs, credentials, and private redirects", async () => {
  const { privateKey } = generateKeyPairSync("ed25519");
  const nowMs = Date.UTC(2026, 11, 29, 9, 0, 0);
  const freePass = signFreePass(
    {
      deviceId: "cccccccc-cccc-4ccc-8ccc-ccccccccccc1",
      expiresAt: nowMs + 86_400_000,
      issuedAt: nowMs,
      v: 1,
    },
    privateKey,
  );

  let outboundFetches = 0;
  const handler = createBillingHandler({
    database: sqliteDb(),
    fetcher: async (input) => {
      outboundFetches += 1;
      if (String(input).includes("evil-redirect.example.com")) {
        return new Response(null, {
          headers: { location: "https://169.254.169.254/latest/meta-data/" },
          status: 302,
        });
      }
      return new Response("ok", { status: 200 });
    },
    licencePrivateKey: privateKey,
    now: () => nowMs,
    pricePlans: {},
    stripeSecretKey: "sk_test_123",
    stripeWebhookSecret: "whsec_test_123",
    testMode: true,
  });

  const blockedUrls = [
    "http://example.com/page",
    "https://localhost/admin",
    "https://127.0.0.1/secret",
    "https://10.0.0.1/internal",
    "https://172.16.0.5/internal",
    "https://192.168.1.1/router",
    "https://169.254.169.254/latest/meta-data/",
    "https://[::1]/secret",
    "https://[fe80::1]/secret",
    "https://[::ffff:127.0.0.1]/secret",
    "https://user:pass@example.com/private",
    "https://printer.local/status",
    "https://example.com:8443/custom-port",
  ];

  for (const url of blockedUrls) {
    const res = await handler(
      new Request("https://billing.teyrin.app/v1/fetch", {
        body: JSON.stringify({ url }),
        headers: {
          Authorization: `Bearer ${freePass}`,
          "Content-Type": "application/json",
        },
        method: "POST",
      }),
    );
    assert.equal(res.status, 400, `Expected 400 for blocked URL ${url}`);
  }
  assert.equal(
    outboundFetches,
    0,
    "Blocked SSRF URLs must never trigger outbound network requests",
  );

  // Redirect to cloud metadata IP must also be rejected and never fetched:
  const redirectRes = await handler(
    new Request("https://billing.teyrin.app/v1/fetch", {
      body: JSON.stringify({ url: "https://evil-redirect.example.com/start" }),
      headers: {
        Authorization: `Bearer ${freePass}`,
        "Content-Type": "application/json",
      },
      method: "POST",
    }),
  );
  assert.equal(redirectRes.status, 400);
  assert.equal(
    outboundFetches,
    1,
    "Must NOT follow redirect into 169.254.169.254",
  );
});

function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

test("POST /v1/search & /v1/fetch isolate free global search pool from paid subscribers", async () => {
  const { privateKey } = generateKeyPairSync("ed25519");
  const nowMs = Date.UTC(2026, 11, 29, 10, 0, 0);
  const dayKey = Math.floor(nowMs / 86_400_000);
  const db = sqliteDb();
  const store = new BillingStore(db);

  await store.apply({
    customerId: "cus_paid_search",
    eventAt: new Date(nowMs - 1_000).toISOString(),
    id: "sub_paid_search_1",
    paidThrough: nowMs + 30 * 86_400_000,
    plan: "professional",
    seats: 1,
    status: "active",
  });
  const paidDeviceId = "dddddddd-dddd-4ddd-8ddd-ddddddddddd1";
  await store.addDevice({
    deviceId: paidDeviceId,
    deviceKind: "computer",
    limit: 2,
    now: nowMs,
    subscriptionId: "sub_paid_search_1",
  });
  const paidLicence = signLicence(
    {
      deviceId: paidDeviceId,
      expiresAt: nowMs + 86_400_000,
      issuedAt: nowMs,
      paidThrough: nowMs + 30 * 86_400_000,
      plan: "professional",
      seats: 1,
      subscriptionId: "sub_paid_search_1",
      v: 1,
    },
    privateKey,
  );

  const freePassA = signFreePass(
    {
      deviceId: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1",
      expiresAt: nowMs + 86_400_000,
      issuedAt: nowMs,
      v: 1,
    },
    privateKey,
  );
  const freePassB = signFreePass(
    {
      deviceId: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee2",
      expiresAt: nowMs + 86_400_000,
      issuedAt: nowMs,
      v: 1,
    },
    privateKey,
  );

  // Pre-fill 999 of 1,000 daily slots in the free global cloud search pool.
  const freeGlobalHash = sha256Hex("search:global:free");
  const prefill = await store.reserveFreeSpending({
    dayKey,
    maxBudget: 1_000 * 5_000,
    maxRequests: 1_000,
    recordDailyTotal: false,
    reserve: 999 * 5_000,
    subjectHash: freeGlobalHash,
  });
  assert.equal(prefill.ok, true);

  let failSearchUpstream = true;
  let upstreamCalls = 0;
  const handler = createBillingHandler({
    database: db,
    fetcher: async (input) => {
      upstreamCalls += 1;
      if (String(input).startsWith("https://api.search.brave.com/")) {
        if (failSearchUpstream) {
          return new Response("upstream error", { status: 502 });
        }
        return new Response(
          JSON.stringify({
            web: {
              results: [
                {
                  description: "Open daily.",
                  title: "Lindisfarne Priory",
                  url: "https://www.english-heritage.org.uk/visit/places/lindisfarne-priory/",
                },
              ],
            },
          }),
          { headers: { "content-type": "application/json" }, status: 200 },
        );
      }
      return new Response(
        "<html><title>Lindisfarne</title><body>Open</body></html>",
        {
          headers: { "content-type": "text/html; charset=utf-8" },
          status: 200,
        },
      );
    },
    licencePrivateKey: privateKey,
    now: () => nowMs,
    pricePlans: {},
    search: { braveApiKey: "brave_test_key" },
    stripeSecretKey: "sk_test_123",
    stripeWebhookSecret: "whsec_test_123",
    testMode: true,
  });

  // 1. Upstream outage refunds the last free global slot instead of burning it:
  const refundedRes = await handler(
    new Request("https://billing.teyrin.app/v1/search", {
      body: JSON.stringify({ query: "Lindisfarne" }),
      headers: {
        Authorization: `Bearer ${freePassA}`,
        "Content-Type": "application/json",
      },
      method: "POST",
    }),
  );
  assert.equal(refundedRes.status, 503);

  // 2. The refunded 1,000th free global slot now succeeds (200):
  failSearchUpstream = false;
  const lastFreeOk = await handler(
    new Request("https://billing.teyrin.app/v1/search", {
      body: JSON.stringify({ query: "Lindisfarne" }),
      headers: {
        Authorization: `Bearer ${freePassA}`,
        "Content-Type": "application/json",
      },
      method: "POST",
    }),
  );
  assert.equal(lastFreeOk.status, 200);

  // 3. Free global pool is now exhausted: a fresh free-pass device is refused with 429
  //    and search_free_global_limit (zero upstream calls), for both /v1/search & /v1/fetch.
  const callsAtFreeCap = upstreamCalls;
  const freeRefusedSearch = await handler(
    new Request("https://billing.teyrin.app/v1/search", {
      body: JSON.stringify({ query: "Bamburgh Castle" }),
      headers: {
        Authorization: `Bearer ${freePassB}`,
        "Content-Type": "application/json",
      },
      method: "POST",
    }),
  );
  assert.equal(freeRefusedSearch.status, 429);
  const freeRefusedJson = (await freeRefusedSearch.json()) as {
    error?: { code?: string };
  };
  assert.equal(freeRefusedJson.error?.code, "search_free_global_limit");

  const freeRefusedFetch = await handler(
    new Request("https://billing.teyrin.app/v1/fetch", {
      body: JSON.stringify({
        url: "https://www.english-heritage.org.uk/visit/places/lindisfarne-priory/",
      }),
      headers: {
        Authorization: `Bearer ${freePassB}`,
        "Content-Type": "application/json",
      },
      method: "POST",
    }),
  );
  assert.equal(freeRefusedFetch.status, 429);
  const freeFetchJson = (await freeRefusedFetch.json()) as {
    error?: { code?: string };
  };
  assert.equal(freeFetchJson.error?.code, "search_free_global_limit");
  assert.equal(
    upstreamCalls,
    callsAtFreeCap,
    "Refused free-global-capped requests must make zero upstream calls",
  );

  // 4. Paid subscriber on the exact same day is completely unaffected (200 on both /v1/search & /v1/fetch):
  const paidSearchOk = await handler(
    new Request("https://billing.teyrin.app/v1/search", {
      body: JSON.stringify({ query: "Bamburgh Castle" }),
      headers: {
        Authorization: `Bearer ${paidLicence}`,
        "Content-Type": "application/json",
      },
      method: "POST",
    }),
  );
  assert.equal(paidSearchOk.status, 200);

  const paidFetchOk = await handler(
    new Request("https://billing.teyrin.app/v1/fetch", {
      body: JSON.stringify({
        url: "https://www.english-heritage.org.uk/visit/places/lindisfarne-priory/",
      }),
      headers: {
        Authorization: `Bearer ${paidLicence}`,
        "Content-Type": "application/json",
      },
      method: "POST",
    }),
  );
  assert.equal(paidFetchOk.status, 200);

  // 5. Exhausting the separate paid global pool refuses paid callers cleanly (503) without touching free pool.
  const paidGlobalHash = sha256Hex("search:global:paid");
  const paidPrefill = await store.reserveFreeSpending({
    dayKey,
    maxBudget: 2_500 * 5_000,
    maxRequests: 2_500,
    recordDailyTotal: false,
    reserve: 2_498 * 5_000,
    subjectHash: paidGlobalHash,
  });
  assert.equal(paidPrefill.ok, true);

  const paidCapped = await handler(
    new Request("https://billing.teyrin.app/v1/search", {
      body: JSON.stringify({ query: "Alnwick Garden" }),
      headers: {
        Authorization: `Bearer ${paidLicence}`,
        "Content-Type": "application/json",
      },
      method: "POST",
    }),
  );
  assert.equal(paidCapped.status, 503);
  const paidCappedJson = (await paidCapped.json()) as {
    error?: { code?: string };
  };
  assert.equal(paidCappedJson.error?.code, "search_daily_budget_exhausted");
});
