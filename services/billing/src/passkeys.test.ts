import assert from "node:assert/strict";
import {
  createHash,
  generateKeyPairSync,
  randomBytes,
  randomUUID,
  sign,
  type KeyObject,
} from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { signLicence, verifyLicence } from "@teyrin/licensing";

import worker, { createBillingHandler, type BillingOptions } from "./index.js";
import type { SqlDatabase, SqlStatement } from "./store.js";

const START = Date.parse("2026-12-31T12:00:00.000Z");
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const ORIGIN = "https://teyrin.app";
const { privateKey, publicKey } = generateKeyPairSync("ed25519");

type Json = Record<string, never> & Record<string, unknown>;
const secret = () => randomBytes(32).toString("base64url");
const hash = (value: string) =>
  createHash("sha256").update(value).digest("hex");
const sealed = (label: string) =>
  Buffer.from(label.padEnd(60, ".")).toString("base64url");

function setUp(overrides: Partial<BillingOptions> = {}) {
  const db = new DatabaseSync(":memory:");
  db.exec(readFileSync(new URL("../schema.sql", import.meta.url), "utf8"));
  const statement = (
    sql: string,
    values: readonly (number | string | null)[],
  ): SqlStatement => ({
    all: async <T>() => ({ results: db.prepare(sql).all(...values) as T[] }),
    bind: (...next) => statement(sql, next),
    first: async <T>() =>
      (db.prepare(sql).get(...values) as T | undefined) ?? null,
    run: async () => ({
      meta: { changes: Number(db.prepare(sql).run(...values).changes) },
    }),
  });
  const database: SqlDatabase = {
    batch: async (statements) =>
      Promise.all(statements.map((entry) => entry.run())),
    prepare: (sql) => statement(sql, []),
  };
  const clock = { now: START };
  const handle = createBillingHandler({
    database,
    licencePrivateKey: privateKey,
    now: () => clock.now,
    pricePlans: { price_pro: "professional" },
    stripeSecretKey: "sk_not_used",
    stripeWebhookSecret: "for-tests-only",
    testMode: false,
    ...overrides,
  });
  /** A paid plan with one computer already on it. */
  const subscribe = (id: string, customer: string, seats = 1) => {
    const deviceId = randomUUID();
    const plan = seats > 1 ? "business" : "professional";
    const paidThrough = clock.now + 28 * DAY;
    db.prepare(
      `INSERT INTO subscriptions
         (id, customer_id, plan, seats, status, paid_through, event_at)
       VALUES (?, ?, ?, ?, 'active', ?, '')`,
    ).run(id, customer, plan, seats, paidThrough);
    db.prepare("INSERT INTO devices VALUES (?, ?, ?, 'computer')").run(
      id,
      deviceId,
      clock.now,
    );
    return signLicence(
      {
        deviceId,
        expiresAt: paidThrough,
        issuedAt: clock.now,
        paidThrough,
        plan,
        seats,
        subscriptionId: id,
        v: 1,
      },
      privateKey,
    );
  };
  const post = async (path: string, body: unknown, origin?: string) => {
    const answer = await handle(
      new Request(`https://billing.example${path}`, {
        body: JSON.stringify(body),
        headers: origin ? { Origin: origin } : {},
        method: "POST",
      }),
    );
    return {
      body: (await answer.json()) as Json,
      headers: answer.headers,
      status: answer.status,
    };
  };
  return { clock, database, db, handle, post, subscribe };
}

type Service = ReturnType<typeof setUp>;

/** A made-up passkey, doing what a phone's security chip does. */
function makePasskey(rsa = false) {
  const pair = rsa
    ? generateKeyPairSync("rsa", { modulusLength: 2_048 })
    : generateKeyPairSync("ec", { namedCurve: "P-256" });
  const id = randomBytes(20);
  const jwk = pair.publicKey.export({ format: "jwk" });
  const keyBytes = Buffer.concat(
    [jwk.x, jwk.y, jwk.n]
      .filter((part) => part !== undefined)
      .map((part) => Buffer.from(part, "base64url")),
  );
  const data = (flags: number, rpId: string, extra = Buffer.alloc(0)) =>
    Buffer.concat([
      createHash("sha256").update(rpId).digest(),
      Buffer.from([flags]),
      Buffer.alloc(4),
      extra,
    ]).toString("base64url");
  const client = (type: string, challenge: unknown, origin: string) =>
    Buffer.from(JSON.stringify({ challenge, origin, type })).toString(
      "base64url",
    );
  return {
    create: (
      challenge: unknown,
      { flags = 0x45, origin = ORIGIN, rpId = "teyrin.app" } = {},
    ) => ({
      authenticatorData: data(
        flags,
        rpId,
        Buffer.concat([Buffer.alloc(16), Buffer.from([0, 20]), id, keyBytes]),
      ),
      clientDataJSON: client("webauthn.create", challenge, origin),
      credentialId: id.toString("base64url"),
      publicKey: (pair.publicKey as KeyObject)
        .export({ format: "der", type: "spki" })
        .toString("base64url"),
    }),
    credentialId: id.toString("base64url"),
    use: (
      challenge: unknown,
      {
        flags = 0x05,
        key = pair.privateKey as KeyObject,
        origin = ORIGIN,
        rpId = "teyrin.app",
      } = {},
    ) => {
      const authenticatorData = data(flags, rpId);
      const clientDataJSON = client("webauthn.get", challenge, origin);
      const signature = sign(
        "sha256",
        Buffer.concat([
          Buffer.from(authenticatorData, "base64url"),
          createHash("sha256")
            .update(Buffer.from(clientDataJSON, "base64url"))
            .digest(),
        ]),
        key,
      ).toString("base64url");
      return {
        authenticatorData,
        clientDataJSON,
        credentialId: id.toString("base64url"),
        signature,
      };
    },
  };
}

type Passkey = ReturnType<typeof makePasskey>;

async function begin(service: Service, licence?: string, ownerProof?: string) {
  const verifier = secret();
  const started = await service.post("/v1/passkeys/start", {
    ...(licence ? { licence, ownerProof } : {}),
    verifierHash: hash(verifier),
  });
  assert.equal(started.status, 200, JSON.stringify(started.body));
  const id = String(started.body["id"]);
  const options = await service.post("/v1/passkeys/page/options", { id });
  assert.equal(options.status, 200);
  return { challenge: options.body["challenge"], id, options, verifier };
}

async function add(
  service: Service,
  licence: string,
  ownerProof: string,
  passkey: Passkey,
) {
  const { challenge, id, verifier } = await begin(service, licence, ownerProof);
  const finished = await service.post("/v1/passkeys/page/finish", {
    id,
    sealedSecret: sealed("for the app"),
    ...passkey.create(challenge),
  });
  assert.equal(finished.status, 200, JSON.stringify(finished.body));
  const collected = await service.post("/v1/passkeys/collect", {
    code: finished.body["code"],
    id,
    verifier,
  });
  assert.deepEqual(collected.body, {
    credentialId: passkey.credentialId,
    sealedSecret: sealed("for the app"),
  });
  const saved = await service.post("/v1/passkeys/save", {
    credentialId: passkey.credentialId,
    licence,
    madeOn: "android",
    ownerProof,
    sealedKey: sealed("locked chats key"),
  });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
}

async function signIn(service: Service, passkey: Passkey) {
  const { challenge, id, verifier } = await begin(service);
  const finished = await service.post("/v1/passkeys/page/finish", {
    id,
    sealedSecret: sealed("for the new app"),
    ...passkey.use(challenge),
  });
  if (finished.status !== 200) return finished;
  return service.post("/v1/passkeys/collect", {
    code: finished.body["code"],
    id,
    verifier,
  });
}

const errorOf = (answer: { readonly body: Json }) =>
  (answer.body["error"] as { code?: string } | undefined)?.code;

for (const rsa of [false, true]) {
  test(`a passkey puts a new device on the plan and hands it the locked key (${rsa ? "RSA" : "P-256"})`, async () => {
    const service = setUp();
    const licence = service.subscribe("sub_1", "cus_1");
    const passkey = makePasskey(rsa);
    await add(service, licence, secret(), passkey);
    const signedIn = await signIn(service, passkey);
    assert.equal(signedIn.status, 200, JSON.stringify(signedIn.body));
    assert.equal(signedIn.body["sealedKey"], sealed("locked chats key"));
    assert.equal(signedIn.body["sealedSecret"], sealed("for the new app"));

    const deviceId = randomUUID();
    const code = signedIn.body["activationCode"];
    const activated = await service.post("/v1/activate", { code, deviceId });
    const mine = verifyLicence(activated.body["licence"], publicKey);
    assert.equal(mine?.subscriptionId, "sub_1");
    assert.equal(mine?.deviceId, deviceId);
    const again = await service.post("/v1/activate", {
      code,
      deviceId: randomUUID(),
    });
    assert.equal(errorOf(again), "code_not_valid");
  });
}

test("a sign-in link sent to somebody else gives the sender nothing", async () => {
  const service = setUp();
  const passkey = makePasskey();
  await add(service, service.subscribe("sub_1", "cus_1"), secret(), passkey);
  // The sender starts it, and the other person approves with their passkey.
  const { challenge, id, verifier } = await begin(service);
  const finished = await service.post("/v1/passkeys/page/finish", {
    id,
    sealedSecret: sealed("x"),
    ...passkey.use(challenge),
  });
  assert.equal(finished.status, 200);
  // The code went to the other person's device, so the sender can only guess.
  const guess = { code: secret(), id, verifier };
  assert.equal(
    errorOf(await service.post("/v1/passkeys/collect", guess)),
    "sign_in_expired",
  );
  // A bad app that catches the code has no verifier.
  const caught = { code: finished.body["code"], id, verifier: secret() };
  assert.equal(
    errorOf(await service.post("/v1/passkeys/collect", caught)),
    "sign_in_expired",
  );
  const right = { code: finished.body["code"], id, verifier };
  assert.equal((await service.post("/v1/passkeys/collect", right)).status, 200);
  assert.equal(
    errorOf(await service.post("/v1/passkeys/collect", right)),
    "sign_in_expired",
  );
});

test("a passkey answer that is forged, borrowed or unchecked is refused", async () => {
  const service = setUp();
  const passkey = makePasskey();
  await add(service, service.subscribe("sub_1", "cus_1"), secret(), passkey);
  const stranger = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const { challenge, id } = await begin(service);
  const attempts: readonly [string, object, string][] = [
    [
      "another key",
      passkey.use(challenge, { key: stranger.privateKey }),
      "passkey_unknown",
    ],
    [
      "a passkey not on a plan",
      makePasskey().use(challenge),
      "passkey_unknown",
    ],
    ["an old challenge", passkey.use(secret()), "bad_request"],
    [
      "another website",
      passkey.use(challenge, { origin: "https://teyrin.example" }),
      "bad_request",
    ],
    [
      "another site's passkey",
      passkey.use(challenge, { rpId: "teyrin.example" }),
      "bad_request",
    ],
    [
      "nobody checked it was them",
      passkey.use(challenge, { flags: 0x01 }),
      "bad_request",
    ],
    ["making, not using", passkey.create(challenge), "bad_request"],
    ["nothing at all", {}, "bad_request"],
  ];
  for (const [what, answer, code] of attempts) {
    const refused = await service.post("/v1/passkeys/page/finish", {
      id,
      ...answer,
    });
    assert.equal(errorOf(refused), code, what);
  }
  // None of that used up the real person's turn.
  const real = await service.post("/v1/passkeys/page/finish", {
    id,
    ...passkey.use(challenge),
  });
  assert.equal(real.status, 200);
  const replay = await service.post("/v1/passkeys/page/finish", {
    id,
    ...passkey.use(challenge),
  });
  assert.equal(errorOf(replay), "sign_in_expired");
});

test("a new passkey must describe its own key, and works only once saved", async () => {
  const service = setUp();
  const licence = service.subscribe("sub_1", "cus_1");
  const passkey = makePasskey();
  const { challenge, id } = await begin(service, licence, secret());
  const swapped = await service.post("/v1/passkeys/page/finish", {
    id,
    ...passkey.create(challenge),
    publicKey: makePasskey().create(challenge).publicKey,
  });
  assert.equal(errorOf(swapped), "bad_request");
  const made = await service.post("/v1/passkeys/page/finish", {
    id,
    ...passkey.create(challenge),
  });
  assert.equal(made.status, 200);
  assert.equal(errorOf(await signIn(service, passkey)), "passkey_unknown");
  // One nobody finished is cleared away.
  service.clock.now += 25 * 60 * MINUTE;
  await begin(service);
  assert.equal(
    service.db.prepare("SELECT COUNT(*) AS n FROM passkeys").get()?.["n"],
    0,
  );
});

test("a sign-in lasts ten minutes, and adding a passkey needs a plan", async () => {
  const service = setUp();
  const { id } = await begin(service);
  service.clock.now += 10 * MINUTE;
  assert.equal(
    errorOf(await service.post("/v1/passkeys/page/options", { id })),
    "sign_in_expired",
  );
  for (const licence of ["not a licence", ""]) {
    const refused = await service.post("/v1/passkeys/start", {
      licence,
      ownerProof: secret(),
      verifierHash: hash("x"),
    });
    assert.equal(errorOf(refused), "not_recognised");
  }
});

test("passkeys follow somebody who subscribes again, and stop with the plan", async () => {
  const service = setUp();
  const passkey = makePasskey();
  const proof = secret();
  await add(service, service.subscribe("sub_old", "cus_1"), proof, passkey);
  const end = service.db.prepare(
    "UPDATE subscriptions SET status = 'canceled' WHERE id = ?",
  );
  end.run("sub_old");
  assert.equal(errorOf(await signIn(service, passkey)), "subscription_ended");

  // Again with the same payment account: nothing to do.
  service.subscribe("sub_new", "cus_1");
  assert.equal((await signIn(service, passkey)).status, 200);

  // Or somewhere else, such as on the phone: their signed-in device tells us.
  end.run("sub_new");
  const elsewhere = service.subscribe("store_1", "apple:1");
  const mine = { licence: elsewhere, ownerProof: proof };
  const listed = await service.post("/v1/passkeys/list", mine);
  const [only] = listed.body["passkeys"] as Record<string, unknown>[];
  assert.equal(only?.["credentialId"], passkey.credentialId);
  assert.equal(only["madeOn"], "android");
  assert.ok(!JSON.stringify(listed.body).includes("sealed"));
  assert.equal((await signIn(service, passkey)).status, 200);
});

test("passkeys go 30 days after a plan ends, unless it was taken up again", async (t) => {
  const service = setUp();
  const [gone, back] = [makePasskey(), makePasskey()];
  await add(service, service.subscribe("sub_1", "cus_1"), secret(), gone);
  await add(service, service.subscribe("sub_2", "cus_2"), secret(), back);
  service.clock.now += 57 * DAY;
  service.subscribe("sub_3", "cus_2");
  const kept = async () => {
    // As the daily clean-up does it, with nobody signing in.
    t.mock.timers.reset();
    t.mock.timers.enable({ apis: ["Date"], now: service.clock.now });
    const work: Promise<unknown>[] = [];
    worker.scheduled(
      {},
      { DB: service.database },
      { waitUntil: (job) => void work.push(job) },
    );
    await Promise.all(work);
    return service.db
      .prepare("SELECT credential_id FROM passkeys ORDER BY created_at")
      .all()
      .map((row) => row["credential_id"]);
  };
  assert.equal((await kept()).length, 2);
  service.clock.now += 2 * DAY;
  assert.deepEqual(await kept(), [back.credentialId]);
  assert.equal((await signIn(service, back)).status, 200);
});

test("the service makes its own tables when the database is older", async () => {
  const service = setUp();
  service.db.exec("DROP TABLE passkeys; DROP TABLE passkey_sign_ins;");
  const passkey = makePasskey();
  await add(service, service.subscribe("sub_1", "cus_1"), secret(), passkey);
  assert.equal((await signIn(service, passkey)).status, 200);
});

test("people on one team plan can't see or remove each other's passkeys", async () => {
  const service = setUp();
  const licence = service.subscribe("sub_1", "cus_1", 2);
  const [mine, theirs] = [secret(), secret()];
  const [myPasskey, theirPasskey] = [makePasskey(), makePasskey()];
  await add(service, licence, mine, myPasskey);
  await add(service, licence, theirs, theirPasskey);
  const listed = await service.post("/v1/passkeys/list", {
    licence,
    ownerProof: mine,
  });
  assert.equal((listed.body["passkeys"] as unknown[]).length, 1);
  const wrong = await service.post("/v1/passkeys/remove", {
    credentialId: theirPasskey.credentialId,
    licence,
    ownerProof: mine,
  });
  assert.deepEqual(wrong.body, { removed: 0 });
  const all = await service.post("/v1/passkeys/remove", {
    licence,
    ownerProof: mine,
  });
  assert.deepEqual(all.body, { removed: 1 });
  assert.equal(errorOf(await signIn(service, myPasskey)), "passkey_unknown");
  assert.equal((await signIn(service, theirPasskey)).status, 200);
});

test("the server keeps no secret it could use", async () => {
  const service = setUp();
  const proof = secret();
  const passkey = makePasskey();
  await add(service, service.subscribe("sub_1", "cus_1"), proof, passkey);
  const { id, verifier } = await begin(service);
  const kept = JSON.stringify([
    service.db.prepare("SELECT * FROM passkeys").all(),
    service.db.prepare("SELECT * FROM passkey_sign_ins").all(),
  ]);
  for (const value of [proof, id, verifier]) assert.ok(!kept.includes(value));
});

test("only Teyrin's own page may call the page's two paths", async () => {
  const service = setUp();
  const ask = (path: string, origin: string) =>
    service.handle(
      new Request(`https://billing.example${path}`, {
        headers: { Origin: origin },
        method: "OPTIONS",
      }),
    );
  const allowed = await ask("/v1/passkeys/page/finish", ORIGIN);
  assert.equal(allowed.status, 204);
  assert.equal(allowed.headers.get("access-control-allow-origin"), ORIGIN);
  for (const [path, origin] of [
    ["/v1/passkeys/page/finish", "https://teyrin.example"],
    ["/v1/passkeys/collect", ORIGIN],
    ["/v1/activate", ORIGIN],
  ] as const) {
    const refused = await ask(path, origin);
    assert.equal(refused.headers.get("access-control-allow-origin"), null);
  }
  // The page can read a refusal too, so it can say what went wrong.
  const refusal = await service.post(
    "/v1/passkeys/page/options",
    { id: secret() },
    ORIGIN,
  );
  assert.equal(refusal.status, 410);
  assert.equal(refusal.headers.get("access-control-allow-origin"), ORIGIN);
});

test("too many tries from one place have to wait", async () => {
  const keys: string[] = [];
  const service = setUp({
    isTooBusy: async (key) => {
      keys.push(key);
      return true;
    },
  });
  const answer = await service.post("/v1/passkeys/start", {
    verifierHash: hash("x"),
  });
  assert.equal(answer.status, 429);
  assert.match(keys[0]!, /^passkey:[0-9a-f]{64}$/u);
});
