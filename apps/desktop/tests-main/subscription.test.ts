import assert from "node:assert/strict";
import { createHash, generateKeyPairSync } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import type * as LicensingModule from "@teyrin/licensing" with {
  "resolution-mode": "import",
};

import {
  CLOUD_SEARCH_PASS_FAILURE_COOLDOWN_MS,
  CLOUD_SEARCH_PASS_TIMEOUT_MS,
  SubscriptionRuntime,
} from "../src/main/subscription.js";

let signLicence: (typeof LicensingModule)["signLicence"];
let signFreePass: (typeof LicensingModule)["signFreePass"];
test.before(async () => {
  ({ signFreePass, signLicence } = await import("@teyrin/licensing"));
});

const DAY = 24 * 60 * 60_000;
const START = Date.parse("2027-02-01T00:00:00Z");
const { privateKey, publicKey } = generateKeyPairSync("ed25519");

interface Answer {
  readonly body: unknown;
  readonly status?: number;
}
type Reply = (body: Record<string, string>) => Answer | Promise<Answer>;

async function withRuntime(
  replies: Record<string, Reply>,
  work: (context: {
    readonly asked: string[];
    readonly clock: { now: number };
    readonly file: string;
    readonly opened: string[];
    readonly runtime: SubscriptionRuntime;
  }) => Promise<void>,
  hasChannel = true,
): Promise<void> {
  const folder = mkdtempSync(join(tmpdir(), "teyrin-plan-"));
  const file = join(folder, "secure", "subscription.enc");
  const clock = { now: START };
  const asked: string[] = [];
  const opened: string[] = [];
  try {
    await work({
      asked,
      clock,
      file,
      opened,
      runtime: await SubscriptionRuntime.create({
        channel: hasChannel
          ? {
              publicKeyPem: publicKey
                .export({ format: "pem", type: "spki" })
                .toString(),
              schemaVersion: 1,
              serviceUrl: "https://billing.example",
            }
          : undefined,
        encryption: {
          decryptString: (value) =>
            Buffer.from(value.toString(), "base64").toString(),
          encryptString: (value) =>
            Buffer.from(Buffer.from(value).toString("base64")),
        },
        fetcher: (async (url: URL, init: RequestInit) => {
          const action = url.pathname.replace("/v1/", "");
          asked.push(action);
          const payload = init.body ? JSON.parse(String(init.body)) : {};
          const reply = await replies[action]?.(payload);
          if (!reply) throw new TypeError("fetch failed");
          return Response.json(reply.body, { status: reply.status ?? 200 });
        }) as unknown as typeof fetch,
        file,
        now: () => clock.now,
        openExternal: async (url) => {
          opened.push(url);
        },
      }),
    });
  } finally {
    rmSync(folder, { force: true, recursive: true });
  }
}

function licenceFor(
  deviceId: string,
  change: Partial<LicensingModule.LicenceV1> = {},
  key = privateKey,
): { readonly licence: string } {
  return {
    licence: signLicence(
      {
        deviceId,
        expiresAt: START + 30 * DAY,
        issuedAt: START,
        paidThrough: START + 28 * DAY,
        plan: "professional",
        seats: 1,
        subscriptionId: "sub_1",
        v: 1,
        ...change,
      },
      key,
    ),
  };
}

test("a build without billing has no plans and contacts nobody", async () => {
  await withRuntime(
    {},
    async ({ asked, file, runtime }) => {
      const view = await runtime.refresh(true);
      assert.equal(view.available, false);
      assert.equal(view.planName, "Personal");
      await assert.rejects(
        runtime.subscribe({ plan: "professional", seats: 1 }),
        /no paid plans/u,
      );
      assert.deepEqual(asked, []);
      assert.equal(existsSync(file), false);
    },
    false,
  );
});

test("someone who never subscribes is never reported to the billing service", async () => {
  await withRuntime({}, async ({ asked, file, runtime }) => {
    assert.equal((await runtime.status()).state, "none");
    assert.equal((await runtime.refresh()).state, "none");
    assert.deepEqual(asked, []);
    assert.equal(existsSync(file), false);
  });
});

test("subscribing opens a page that never sees the claim, then collects the licence", async () => {
  let paid = false;
  let claim = "";
  await withRuntime(
    {
      activate: (body) => {
        claim = body["claim"]!;
        return paid
          ? { body: licenceFor(body["deviceId"]!) }
          : {
              body: { error: { code: "not_paid_yet", message: "Not yet." } },
              status: 404,
            };
      },
    },
    async ({ file, opened, runtime }) => {
      const input = { plan: "professional", seats: 1 };
      assert.equal((await runtime.subscribe(input)).state, "waiting");
      assert.equal((await runtime.refresh()).state, "waiting");
      const url = new URL(opened[0]!);
      assert.equal(
        url.origin + url.pathname,
        "https://billing.example/subscribe",
      );
      assert.equal(
        url.searchParams.get("claim"),
        createHash("sha256").update(claim).digest("hex"),
      );
      assert.doesNotMatch(opened[0]!, new RegExp(claim, "u"));
      // Trying again keeps the same claim, so an earlier payment is found.
      await runtime.subscribe(input);
      assert.equal(opened[1], opened[0]);

      paid = true;
      const view = await runtime.refresh();
      assert.equal(view.state, "active");
      assert.equal(view.planName, "Plus");
      assert.doesNotMatch(JSON.stringify(view), /teyrin1\./u);
      assert.doesNotMatch(readFileSync(file, "utf8"), /teyrin1\./u);
      await assert.rejects(runtime.subscribe(input), /already has a plan/u);
    },
  );
});

test("a licence for another computer or signed by someone else is refused", async () => {
  const stranger = generateKeyPairSync("ed25519").privateKey;
  for (const answer of [
    (deviceId: string) => licenceFor(deviceId, {}, stranger),
    () => licenceFor("5d0c1f0e-6f5a-4a51-9b0e-3a3c1b0f7a11"),
    () => ({ licence: "teyrin1.x.y" }),
    () => ({}),
  ]) {
    await withRuntime(
      { activate: (body) => ({ body: answer(body["deviceId"]!) }) },
      async ({ runtime }) => {
        await assert.rejects(
          runtime.activateWithCode("ABCDE"),
          /not signed by Teyrin/u,
        );
        assert.equal((await runtime.status()).state, "none");
      },
    );
  }
});

test("a plan works offline, then renews when it is due", async () => {
  let online = false;
  let deviceId = "";
  await withRuntime(
    {
      activate: (body) => {
        deviceId = body["deviceId"]!;
        return { body: licenceFor(deviceId) };
      },
      get renew(): Reply | undefined {
        return online
          ? () => ({
              body: licenceFor(deviceId, {
                expiresAt: START + 58 * DAY,
                issuedAt: START + 29 * DAY,
                paidThrough: START + 56 * DAY,
              }),
            })
          : undefined;
      },
    } as Record<string, Reply>,
    async ({ asked, clock, runtime }) => {
      await runtime.activateWithCode("ABCDE");
      clock.now = START + 2 * DAY;
      await runtime.refresh();
      assert.deepEqual(asked, ["activate"]);

      clock.now = START + 29 * DAY;
      await assert.rejects(runtime.refresh(), /couldn't reach/u);
      assert.equal((await runtime.status()).state, "grace");
      online = true;
      assert.equal((await runtime.refresh()).state, "active");

      clock.now = START + 90 * DAY;
      const ended = await runtime.status();
      assert.equal(ended.state, "ended");
      assert.equal(ended.planName, "Personal");
    },
  );
});

test("only Stripe's own billing page is opened", async () => {
  let url = "https://billing.stripe.com/p/session/test_1";
  await withRuntime(
    {
      activate: (body) => ({ body: licenceFor(body["deviceId"]!) }),
      portal: () => ({ body: { url } }),
    },
    async ({ opened, runtime }) => {
      await assert.rejects(runtime.openBilling(), /no plan/u);
      await runtime.activateWithCode("ABCDE");
      await runtime.openBilling();
      assert.deepEqual(opened, [url]);
      for (const bad of [
        "https://stripe.com.evil.example/",
        "https://evilstripe.com/",
        "http://billing.stripe.com/",
        "file:///etc/passwd",
      ]) {
        url = bad;
        await assert.rejects(runtime.openBilling(), /not one Teyrin trusts/u);
      }
      assert.equal(opened.length, 1);
    },
  );
});

test("removing a computer forgets the licence even if it was already removed", async () => {
  await withRuntime(
    {
      activate: (body) => ({ body: licenceFor(body["deviceId"]!) }),
      deactivate: () => ({
        body: { error: { code: "not_recognised", message: "Unknown." } },
        status: 401,
      }),
    },
    async ({ runtime }) => {
      await runtime.activateWithCode("ABCDE");
      assert.equal((await runtime.removeComputer()).state, "none");
    },
  );
});

test("a chat gets the plan's models and proof only while the plan is current", async () => {
  let answer: unknown = { resetsAt: START + 28 * DAY, usedPercent: 40 };
  await withRuntime(
    {
      activate: (body) => ({ body: licenceFor(body["deviceId"]!) }),
      usage: () => ({ body: answer }),
    },
    async ({ clock, runtime }) => {
      assert.equal(runtime.current(), undefined);
      await assert.rejects(runtime.licence(), /no plan/u);
      await runtime.activateWithCode("ABCDE");
      assert.deepEqual(runtime.current(), {
        endpoint: "https://billing.example/v1/chat/completions",
        models: [
          "deepseek-v4.1-flash",
          "glm-5.3",
          "kimi-k3.1-pro",
          "nemotron-3.5-lightning-free",
        ],
      });
      assert.match(await runtime.licence(), /^teyrin1\./u);
      assert.deepEqual(await runtime.usage(), answer);
      for (const bad of [{}, { resetsAt: START, usedPercent: 101 }]) {
        answer = bad;
        await assert.rejects(runtime.usage(), /can't use/u);
      }
      clock.now = START + 60 * DAY;
      assert.equal(runtime.current(), undefined);
    },
  );
});

test("a chat does not wait for a renewal that is taking its time", async () => {
  let finish: ((answer: Answer) => void) | undefined;
  await withRuntime(
    {
      activate: (body) => ({ body: licenceFor(body["deviceId"]!) }),
      renew: () => new Promise<Answer>((resolve) => (finish = resolve)),
    },
    async ({ runtime }) => {
      await runtime.activateWithCode("ABCDE");
      let renewed = false;
      const renewal = runtime
        .refresh(true)
        .catch(() => undefined)
        .then(() => (renewed = true));
      assert.match(await runtime.licence(), /^teyrin1\./u);
      assert.equal(renewed, false);
      while (!renewed) {
        finish?.({ body: {}, status: 500 });
        await new Promise((resolve) => setImmediate(resolve));
      }
      await renewal;
    },
  );
});

test("free starter models require opt-in, verify signature, and never call billing unprompted", async () => {
  await withRuntime(
    {
      "free-pass": (body) => ({
        body: {
          freePass: signFreePass(
            {
              deviceId: body["deviceId"]!,
              expiresAt: START + 7 * DAY,
              issuedAt: START,
              v: 1,
            },
            privateKey,
          ),
        },
      }),
      plans: () => ({
        body: {
          freeModels: ["nemotron-3.5-lightning-free"],
          freeModelsAvailable: true,
          plans: [
            {
              computersPerSeat: 3,
              id: "professional",
              intervals: ["annual", "monthly"],
              maxSeats: 1,
              models: ["deepseek-v4.1-flash"],
              name: "Plus",
              summary: "Plus summary",
            },
          ],
          topUpAvailable: true,
        },
      }),
      usage: () => ({
        body: {
          freeResetsAt: START + DAY,
          freeUsedPercent: 10,
          mode: "free",
          resetsAt: START + DAY,
          usedPercent: 10,
        },
      }),
    },
    async ({ asked, opened, runtime }) => {
      assert.equal(runtime.available, true);
      assert.equal(runtime.current(), undefined);
      assert.deepEqual(asked, []);

      const enabled = await runtime.setFreeModelsEnabled(true);
      assert.equal(enabled.freeModelsEnabled, true);
      assert.deepEqual(runtime.current(), {
        endpoint: "https://billing.example/v1/chat/completions",
        models: ["nemotron-3.5-lightning-free"],
      });
      assert.match(await runtime.licence(), /^teyrinf1\./u);
      assert.equal((await runtime.usage()).mode, "free");

      const catalog = await runtime.plans();
      assert.equal(catalog.topUpAvailable, true);
      assert.equal(catalog.plans[0]?.id, "professional");

      await runtime.subscribe({
        interval: "annual",
        plan: "pro",
        seats: 1,
      });
      assert.match(opened[0]!, /plan=pro.*interval=annual/u);

      const disabled = await runtime.setFreeModelsEnabled(false);
      assert.equal(disabled.freeModelsEnabled, undefined);
      assert.equal(runtime.current(), undefined);
    },
  );
});

test("top-up only opens trusted addresses on the billing service origin", async () => {
  let url = "https://billing.example/top-up?sub=sub_1&exp=9999999999&sig=abc";
  await withRuntime(
    {
      activate: (body) => ({ body: licenceFor(body["deviceId"]!) }),
      "top-up-url": () => ({ body: { url } }),
    },
    async ({ opened, runtime }) => {
      await runtime.activateWithCode("ABCDE");
      await runtime.topUp();
      assert.deepEqual(opened, [url]);
      url = "https://evil.example/top-up?sub=sub_1";
      await assert.rejects(runtime.topUp(), /not one Teyrin trusts/u);
      assert.equal(opened.length, 1);
    },
  );
});

test("B03: returning subscriber uses signed resubscribe URL and fails closed on 409, 503, and 404", async () => {
  let resubscribeMode:
    "active_409" | "not_recognised_404" | "ok" | "unavailable_503" =
    "unavailable_503";
  let renewed = false;
  await withRuntime(
    {
      activate: (body) => ({ body: licenceFor(body["deviceId"]!) }),
      renew: (body) => {
        if (resubscribeMode === "active_409") {
          renewed = true;
          return {
            body: {
              licence: signLicence(
                {
                  deviceId: body["deviceId"] ?? "dev",
                  expiresAt: START + 140 * DAY,
                  issuedAt: START + 100 * DAY,
                  paidThrough: START + 130 * DAY,
                  plan: "professional",
                  seats: 1,
                  subscriptionId: "sub_1",
                  v: 1,
                },
                privateKey,
              ),
            },
          };
        }
        return {
          body: {
            error: {
              code: "subscription_ended",
              message: "Subscription ended.",
            },
          },
          status: 403,
        };
      },
      "resubscribe-url": (body) => {
        if (resubscribeMode === "unavailable_503") {
          return {
            body: {
              error: {
                code: "provider_unavailable",
                message: "Temporarily unavailable.",
              },
            },
            status: 503,
          };
        }
        if (resubscribeMode === "not_recognised_404") {
          return {
            body: {
              error: {
                code: "not_recognised",
                message: "Previous subscription not found.",
              },
            },
            status: 404,
          };
        }
        if (resubscribeMode === "active_409") {
          return {
            body: {
              error: {
                code: "already_active",
                message: "Still active.",
              },
            },
            status: 409,
          };
        }
        return {
          body: {
            url: `https://billing.example/subscribe?plan=${body["plan"]}&seats=${body["seats"]}&claim=${body["claim"]}&prev=sub_1&exp=9999999999&sig=valid`,
          },
        };
      },
    },
    async ({ clock, opened, runtime }) => {
      await runtime.activateWithCode("ABCDE");
      // Move clock past paidThrough and confirm ended so previousLicence is saved.
      clock.now = START + 60 * DAY;
      const ended = await runtime.refresh(true);
      assert.equal(ended.state, "none");

      // 1. 503 unavailable -> fails closed, does NOT open ordinary /subscribe, state stays "none"
      resubscribeMode = "unavailable_503";
      await assert.rejects(
        runtime.subscribe({ plan: "professional", seats: 1 }),
        /couldn't reach the billing service.*not opened/u,
      );
      assert.equal(opened.length, 0);
      assert.equal((await runtime.status()).state, "none");

      // 2. 404 not_recognised -> fails closed with support guidance, does NOT open /subscribe
      resubscribeMode = "not_recognised_404";
      await assert.rejects(
        runtime.subscribe({ plan: "professional", seats: 1 }),
        /hello@teyrin\.app/u,
      );
      assert.equal(opened.length, 0);
      assert.equal((await runtime.status()).state, "none");

      // 3. 200 signed URL -> opens signed returning-subscriber URL with prev/sig
      resubscribeMode = "ok";
      const waiting = await runtime.subscribe({
        plan: "professional",
        seats: 1,
      });
      assert.equal(waiting.state, "waiting");
      assert.equal(opened.length, 1);
      assert.match(opened[0]!, /prev=sub_1.*sig=valid/u);

      // 4. 409 already_active -> does NOT open checkout, refreshes active licence
      resubscribeMode = "active_409";
      await assert.rejects(
        runtime.subscribe({ plan: "professional", seats: 1 }),
        /still active.*Manage billing/u,
      );
      assert.equal(opened.length, 1);
      assert.equal(renewed, true);
    },
  );
});

test("Finding 9: toggling free starter models on and off after a plan ends preserves previousLicence for resubscription", async () => {
  let resubscribeCalled = 0;
  await withRuntime(
    {
      activate: (body) => ({ body: licenceFor(body["deviceId"]!) }),
      "free-pass": (body) => ({
        body: {
          freePass: signFreePass(
            {
              deviceId: body["deviceId"]!,
              expiresAt: START + 100 * DAY,
              issuedAt: START + 60 * DAY,
              v: 1,
            },
            privateKey,
          ),
        },
      }),
      renew: () => ({
        body: {
          error: {
            code: "subscription_ended",
            message: "Subscription ended.",
          },
        },
        status: 403,
      }),
      "resubscribe-url": (body) => {
        resubscribeCalled += 1;
        return {
          body: {
            url: `https://billing.example/subscribe?plan=${body["plan"]}&seats=${body["seats"]}&claim=${body["claim"]}&prev=sub_1&exp=9999999999&sig=kept`,
          },
        };
      },
    },
    async ({ clock, opened, runtime }) => {
      await runtime.activateWithCode("ABCDE");
      clock.now = START + 60 * DAY;
      await runtime.refresh(true);

      // Toggle free starter models ON, then OFF
      await runtime.setFreeModelsEnabled(true);
      await runtime.setFreeModelsEnabled(false);

      // Resubscribing MUST still use resubscribe-url with previousLicence intact!
      await runtime.subscribe({ plan: "professional", seats: 1 });
      assert.equal(resubscribeCalled, 1);
      assert.match(opened[0]!, /prev=sub_1.*sig=kept/u);
    },
  );
});

test("Finding 1: createDeviceTransferCode mints a single-use phone transfer code using Bearer licence auth", async () => {
  const seenRequests: {
    readonly auth: string | null;
    readonly method: string;
    readonly path: string;
  }[] = [];
  const folder = mkdtempSync(join(tmpdir(), "teyrin-transfer-code-"));
  const file = join(folder, "secure", "subscription.enc");
  let mode: "bad_shape" | "error_403" | "ok" = "ok";
  const expiresAt = START + 15 * 60_000;
  try {
    const runtime = await SubscriptionRuntime.create({
      channel: {
        publicKeyPem: publicKey
          .export({ format: "pem", type: "spki" })
          .toString(),
        schemaVersion: 1,
        serviceUrl: "https://billing.example",
      },
      encryption: {
        decryptString: (value) =>
          Buffer.from(value.toString(), "base64").toString(),
        encryptString: (value) =>
          Buffer.from(Buffer.from(value).toString("base64")),
      },
      fetcher: (async (url: URL, init?: RequestInit) => {
        const headers = new Headers(init?.headers);
        seenRequests.push({
          auth: headers.get("Authorization"),
          method: init?.method ?? "GET",
          path: url.pathname,
        });
        if (url.pathname === "/v1/activate") {
          const body = JSON.parse(String(init?.body ?? "{}")) as {
            readonly deviceId: string;
          };
          return Response.json(licenceFor(body.deviceId));
        }
        if (url.pathname === "/v1/store/device-transfer-code") {
          if (mode === "error_403") {
            return Response.json(
              {
                error: {
                  code: "not_recognised",
                  message: "This computer is not linked to an active plan.",
                },
              },
              { status: 403 },
            );
          }
          if (mode === "bad_shape") {
            return Response.json({ ok: true, transferCode: "!!" });
          }
          return Response.json({
            expiresAt,
            ok: true,
            transferCode: "abcd2345",
          });
        }
        return Response.json({ error: { code: "not_found" } }, { status: 404 });
      }) as unknown as typeof fetch,
      file,
      now: () => START,
      openExternal: async () => undefined,
    });

    // Without a paid plan, fails locally without contacting billing.
    await assert.rejects(runtime.createDeviceTransferCode(), /no plan/u);
    assert.equal(seenRequests.length, 0);

    // Activate this computer on the plan, then mint a transfer code.
    await runtime.activateWithCode("ABCDE");
    const issued = await runtime.createDeviceTransferCode();
    assert.equal(issued.transferCode, "ABCD2345");
    assert.equal(issued.expiresAt, expiresAt);
    const transferReq = seenRequests.find(
      (r) => r.path === "/v1/store/device-transfer-code",
    );
    assert.ok(transferReq);
    assert.equal(transferReq.method, "POST");
    assert.match(transferReq.auth ?? "", /^Bearer \S+/u);

    // Billing refusal surfaces the safe error message.
    mode = "error_403";
    await assert.rejects(
      runtime.createDeviceTransferCode(),
      /not linked to an active plan/u,
    );

    // Malformed payload is rejected safely.
    mode = "bad_shape";
    await assert.rejects(
      runtime.createDeviceTransferCode(),
      /answer Teyrin can't use/u,
    );
  } finally {
    rmSync(folder, { force: true, recursive: true });
  }
});

test("Wave 9 Finding 1: cloudSearchAccess() is strictly opt-in, enforces 1.5s timeout, and applies 10-min failure cooldown", async () => {
  assert.equal(CLOUD_SEARCH_PASS_TIMEOUT_MS, 1_500);
  assert.equal(CLOUD_SEARCH_PASS_FAILURE_COOLDOWN_MS, 10 * 60_000);

  // 1. Fresh install (nothing turned on): 0 billing requests!
  await withRuntime(
    {
      "free-pass": () => {
        throw new Error("Must never contact billing on fresh install");
      },
    },
    async ({ asked, file, runtime }) => {
      assert.equal(await runtime.cloudSearchAccess(), undefined);
      assert.equal(await runtime.cloudSearchAccess(), undefined);
      assert.deepEqual(asked, []);
      assert.equal(existsSync(file), false);
    },
  );

  // 2. Free Starter turned on, then turned off (and even with an older cached freePass on disk): 0 billing requests!
  {
    const folder = mkdtempSync(join(tmpdir(), "teyrin-cloudsearch-off-"));
    const file = join(folder, "secure", "subscription.enc");
    const asked: string[] = [];
    const enc = {
      decryptString: (value: Buffer) =>
        Buffer.from(value.toString(), "base64").toString(),
      encryptString: (value: string) =>
        Buffer.from(Buffer.from(value).toString("base64")),
    };
    try {
      const runtime = await SubscriptionRuntime.create({
        channel: {
          publicKeyPem: publicKey
            .export({ format: "pem", type: "spki" })
            .toString(),
          schemaVersion: 1,
          serviceUrl: "https://billing.example",
        },
        encryption: enc,
        fetcher: (async (url: URL, init?: RequestInit) => {
          const action = url.pathname.replace("/v1/", "");
          asked.push(action);
          const payload = init?.body
            ? (JSON.parse(String(init.body)) as { deviceId: string })
            : { deviceId: "dev" };
          if (action === "free-pass") {
            return Response.json({
              freePass: signFreePass(
                {
                  deviceId: payload.deviceId,
                  expiresAt: START + 7 * DAY,
                  issuedAt: START,
                  v: 1,
                },
                privateKey,
              ),
            });
          }
          return Response.json({}, { status: 404 });
        }) as unknown as typeof fetch,
        file,
        now: () => START,
        openExternal: async () => undefined,
      });

      await runtime.setFreeModelsEnabled(true);
      assert.equal(asked.length, 1);
      const enabledAccess = await runtime.cloudSearchAccess();
      assert.ok(enabledAccess);
      assert.equal(asked.length, 1);

      await runtime.setFreeModelsEnabled(false);
      asked.length = 0;
      assert.equal(await runtime.cloudSearchAccess(), undefined);
      assert.deepEqual(asked, []);

      // Even if a legacy saved state has an active freePass with freeModelsEnabled=false, NEVER return it or call billing!
      const rawSaved = JSON.parse(
        enc.decryptString(readFileSync(file)),
      ) as Record<string, unknown>;
      rawSaved["freePass"] = enabledAccess.bearerToken;
      rawSaved["freeModelsEnabled"] = false;
      const { writeFileSync } = await import("node:fs");
      writeFileSync(file, enc.encryptString(JSON.stringify(rawSaved)));
      assert.equal(await runtime.cloudSearchAccess(), undefined);
      assert.deepEqual(asked, []);
    } finally {
      rmSync(folder, { force: true, recursive: true });
    }
  }

  // 3. Free Starter turned on, billing refuses across 4 searches: contacts billing 1 time only (next 3 hit 10-min cooldown)!
  {
    const folder = mkdtempSync(join(tmpdir(), "teyrin-cloudsearch-cooldown-"));
    const file = join(folder, "secure", "subscription.enc");
    const clock = { now: START };
    let freePassCalls = 0;
    let shouldRefuse = false;
    try {
      const runtime = await SubscriptionRuntime.create({
        channel: {
          publicKeyPem: publicKey
            .export({ format: "pem", type: "spki" })
            .toString(),
          schemaVersion: 1,
          serviceUrl: "https://billing.example",
        },
        encryption: {
          decryptString: (value) =>
            Buffer.from(value.toString(), "base64").toString(),
          encryptString: (value) =>
            Buffer.from(Buffer.from(value).toString("base64")),
        },
        fetcher: (async (url: URL, init?: RequestInit) => {
          const action = url.pathname.replace("/v1/", "");
          const payload = init?.body
            ? (JSON.parse(String(init.body)) as { deviceId: string })
            : { deviceId: "dev" };
          if (action === "free-pass") {
            freePassCalls += 1;
            if (shouldRefuse) {
              return Response.json(
                { error: { code: "rate_limited", message: "Busy." } },
                { status: 429 },
              );
            }
            return Response.json({
              freePass: signFreePass(
                {
                  deviceId: payload.deviceId,
                  expiresAt: START + 10_000,
                  issuedAt: START,
                  v: 1,
                },
                privateKey,
              ),
            });
          }
          if (action === "activate") {
            return Response.json(licenceFor(payload.deviceId));
          }
          return Response.json({}, { status: 404 });
        }) as unknown as typeof fetch,
        file,
        now: () => clock.now,
        openExternal: async () => undefined,
      });

      await runtime.setFreeModelsEnabled(true);
      assert.equal(freePassCalls, 1);

      // Advance clock past short freePass expiry so cloudSearchAccess must mint again, and make billing refuse:
      clock.now = START + 20_000;
      shouldRefuse = true;
      freePassCalls = 0;

      for (let i = 0; i < 4; i += 1) {
        assert.equal(await runtime.cloudSearchAccess(), undefined);
      }
      assert.equal(
        freePassCalls,
        1,
        "Billing refusal must trigger 10-minute cooldown after 1 attempt",
      );

      // After 10-minute cooldown elapses, billing may be tried again; if paid plan is activated, returns immediately!
      clock.now += CLOUD_SEARCH_PASS_FAILURE_COOLDOWN_MS + 1;
      shouldRefuse = false;
      const recovered = await runtime.cloudSearchAccess();
      assert.ok(recovered);
      assert.equal(freePassCalls, 2);

      // Paid licence always bypasses cooldown and returns with 0 billing calls:
      clock.now += 20_000;
      shouldRefuse = true;
      assert.equal(await runtime.cloudSearchAccess(), undefined);
      await runtime.activateWithCode("ABCDE");
      const paidAccess = await runtime.cloudSearchAccess();
      assert.ok(paidAccess);
      assert.match(paidAccess.bearerToken, /^teyrin1\./u);
    } finally {
      rmSync(folder, { force: true, recursive: true });
    }
  }

  // 4. Free Starter turned on, billing stalls: first search returns <= 2s (1.5s cap), second search loses 0ms & 0 calls!
  {
    const folder = mkdtempSync(join(tmpdir(), "teyrin-cloudsearch-stall-"));
    const file = join(folder, "secure", "subscription.enc");
    const clock = { now: START };
    let freePassCalls = 0;
    let stallBilling = false;
    try {
      const runtime = await SubscriptionRuntime.create({
        channel: {
          publicKeyPem: publicKey
            .export({ format: "pem", type: "spki" })
            .toString(),
          schemaVersion: 1,
          serviceUrl: "https://billing.example",
        },
        encryption: {
          decryptString: (value) =>
            Buffer.from(value.toString(), "base64").toString(),
          encryptString: (value) =>
            Buffer.from(Buffer.from(value).toString("base64")),
        },
        fetcher: (async (url: URL, init?: RequestInit) => {
          const action = url.pathname.replace("/v1/", "");
          const payload = init?.body
            ? (JSON.parse(String(init.body)) as { deviceId: string })
            : { deviceId: "dev" };
          if (action === "free-pass") {
            freePassCalls += 1;
            if (stallBilling) {
              // Deliberately ignore AbortSignal too, verifying SubscriptionRuntime's strict timeout wrapper!
              return new Promise<Response>(() => undefined);
            }
            return Response.json({
              freePass: signFreePass(
                {
                  deviceId: payload.deviceId,
                  expiresAt: START + 10_000,
                  issuedAt: START,
                  v: 1,
                },
                privateKey,
              ),
            });
          }
          return Response.json({}, { status: 404 });
        }) as unknown as typeof fetch,
        file,
        now: () => clock.now,
        openExternal: async () => undefined,
      });

      await runtime.setFreeModelsEnabled(true);
      clock.now = START + 20_000;
      stallBilling = true;
      freePassCalls = 0;

      const t0 = performance.now();
      const first = await runtime.cloudSearchAccess();
      const firstElapsedMs = performance.now() - t0;
      assert.equal(first, undefined);
      assert.equal(freePassCalls, 1);
      assert.ok(
        firstElapsedMs <= 2_000,
        `Stalled billing must cap within 1.5s (<= 2000ms), took ${Math.round(firstElapsedMs)}ms`,
      );

      const t1 = performance.now();
      const second = await runtime.cloudSearchAccess();
      const secondElapsedMs = performance.now() - t1;
      assert.equal(second, undefined);
      assert.equal(freePassCalls, 1);
      assert.ok(
        secondElapsedMs < 100,
        `Cooldown search must return immediately with 0ms lost, took ${Math.round(secondElapsedMs)}ms`,
      );
    } finally {
      rmSync(folder, { force: true, recursive: true });
    }
  }
});
