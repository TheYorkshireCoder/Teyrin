import assert from "node:assert/strict";
import {
  createCipheriv,
  createECDH,
  createHash,
  hkdfSync,
  randomBytes,
} from "node:crypto";
import test from "node:test";

import {
  PasskeySignInV1,
  type PasskeySignInOptionsV1,
} from "../src/main/passkey-sign-in.js";

// The page and server are tested for real in tests/ui/sign-in-page.spec.ts.
// Here they are played by hand, to try what a real one would not do.

const ID = "a".repeat(43);

type Ask = PasskeySignInOptionsV1["ask"];

function visit(ask: Ask, change: Partial<PasskeySignInOptionsV1> = {}) {
  let opened!: (request: URLSearchParams) => void;
  const request = new Promise<URLSearchParams>((done) => (opened = done));
  const app = new PasskeySignInV1({
    ask,
    openExternal: async (url) => {
      assert.ok(url.startsWith("https://teyrin.app/sign-in/#"));
      opened(new URLSearchParams(new URL(url).hash.slice(1)));
    },
    platform: "win32",
    ...change,
  });
  return { app, request };
}

const comeBack = async (request: URLSearchParams, state = ID) =>
  (
    await fetch(
      `http://127.0.0.1:${request.get("to")}/passkey?code=the-code&state=${state}`,
    )
  ).status;

/** What the page does with a passkey's secret. */
function seal(secret: Buffer, request: URLSearchParams): string {
  const page = createECDH("prime256v1");
  const mine = page.generateKeys();
  const key = Buffer.from(
    hkdfSync(
      "sha256",
      page.computeSecret(Buffer.from(request.get("key")!, "base64url")),
      Buffer.alloc(32),
      `teyrin-passkey-handoff-v1\n${ID}`,
      32,
    ),
  );
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  return Buffer.concat([
    mine,
    iv,
    cipher.update(secret),
    cipher.final(),
    cipher.getAuthTag(),
  ]).toString("base64url");
}

test("the server is told only what it needs, and never the chats' key", async () => {
  const { generateSyncRecoveryKey } = await import("@teyrin/cloud-sync");
  const recoveryKey = generateSyncRecoveryKey();
  const secret = randomBytes(32);
  const asked: [string, Record<string, unknown>, boolean][] = [];
  const { app, request } = visit(async (action, body, withLicence) => {
    asked.push([action, body, withLicence]);
    if (action === "start") return { id: ID };
    if (action === "collect")
      return {
        credentialId: "the-passkey",
        sealedSecret: seal(secret, await request),
      };
    return { saved: true };
  });
  const adding = app.add(recoveryKey);
  assert.equal(await comeBack(await request), 200);
  await adding;
  assert.deepEqual(
    asked.map(([action, , withLicence]) => [action, withLicence]),
    [
      ["start", true],
      ["collect", false],
      ["save", true],
    ],
  );
  const [[, start], [, collect], [, save]] = asked as [
    (typeof asked)[0],
    (typeof asked)[0],
    (typeof asked)[0],
  ];
  assert.equal(
    start["verifierHash"],
    createHash("sha256").update(String(collect["verifier"])).digest("hex"),
  );
  assert.equal(save["madeOn"], "windows");
  const told = JSON.stringify([...asked, [...(await request)]]);
  for (const kept of [
    recoveryKey,
    recoveryKey.replaceAll("-", ""),
    secret.toString("base64url"),
  ]) {
    assert.ok(!told.includes(kept));
  }
  assert.ok(
    ![...(await request).values()].includes(String(collect["verifier"])),
  );
});

test("a passkey that can't open the chats still brings the plan", async () => {
  const { lockRecoveryKey, generateSyncRecoveryKey } =
    await import("@teyrin/cloud-sync");
  const sealedKey = lockRecoveryKey(
    generateSyncRecoveryKey(),
    randomBytes(32),
    "the-passkey",
  );
  for (const sealsSecret of [true, false]) {
    const { app, request } = visit(async (action) =>
      action === "start"
        ? { id: ID }
        : {
            activationCode: "THE-CODE",
            credentialId: "the-passkey",
            sealedKey,
            // Not the secret this key was locked with.
            ...(sealsSecret
              ? { sealedSecret: seal(randomBytes(32), await request) }
              : {}),
          },
    );
    const signingIn = app.signIn();
    await comeBack(await request);
    assert.deepEqual(await signingIn, { activationCode: "THE-CODE" });
  }
});

test("another sign-in's answer is ignored, and the server's reason is shown", async () => {
  const { app, request } = visit(async (action) => {
    if (action === "start") return { id: ID };
    throw new Error("This sign-in has expired.");
  });
  const signingIn = assert.rejects(app.signIn(), /has expired/u);
  const opened = await request;
  assert.equal(await comeBack(opened, "b".repeat(43)), 400);
  assert.equal(await comeBack(opened), 400);
  await signingIn;
  await assert.rejects(comeBack(opened));
});

test("a wait ends when cancelled, replaced, out of time or never opened", async () => {
  const ask: Ask = async () => ({ id: ID });
  const cancelled = visit(ask);
  const first = assert.rejects(cancelled.app.signIn(), /cancelled/u);
  await cancelled.request;
  cancelled.app.cancel();
  await first;

  const twice = visit(ask);
  const replaced = assert.rejects(twice.app.signIn(), /cancelled/u);
  await twice.request;
  const second = assert.rejects(twice.app.signIn(), /cancelled/u);
  await replaced;
  await new Promise((done) => setTimeout(done, 50));
  twice.app.cancel();
  await second;

  const late = visit(ask, { waitMs: 20 });
  // The wait must not keep Teyrin open by itself, so this test does.
  const open = setTimeout(() => undefined, 5_000);
  await assert.rejects(late.app.signIn(), /too long/u);
  clearTimeout(open);

  const noBrowser = visit(ask, {
    openExternal: async () => {
      throw new Error("No browser.");
    },
  });
  await assert.rejects(noBrowser.app.signIn(), /No browser/u);
});
