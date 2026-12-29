import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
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
