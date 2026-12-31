import {
  createHash,
  createPublicKey,
  randomBytes,
  timingSafeEqual,
  verify,
  type KeyObject,
} from "node:crypto";

import {
  ensureTable,
  type SqlDatabase,
  type SubscriptionRow,
} from "./store.js";

/**
 * Signing in to a plan with a passkey.
 *
 * The passkey also gives a secret that locks the key to the person's synced
 * chats. That secret goes from the sign-in page straight to the app, sealed to
 * a key only that app holds, and the chats' key arrives here already locked.
 * Nothing kept here can open anybody's chats.
 *
 * A sign-in starts in an app and ends in the same app: the page hands a
 * one-time code back to the device it is open on, and the result is given only
 * for that code together with a secret the app never showed. So a sign-in link
 * sent to somebody else gives the sender nothing.
 */

const SIGN_IN_LIFETIME_MS = 10 * 60_000;
const UNFINISHED_PASSKEY_MS = 24 * 60 * 60_000;
/** As long as synced chats are kept. */
const AFTER_PLAN_ENDS_MS = 30 * 24 * 60 * 60_000;
const MAX_PASSKEYS = 10;
const SECRET = /^[\w-]{43}$/u;
const CREDENTIAL_ID = /^[\w-]{16,1366}$/u;
const HASH = /^[0-9a-f]{64}$/u;
const DEVICES = ["android", "ios", "linux", "mac", "windows"];
const PAGE_PATH = "/v1/passkeys/page/";

const USER_PRESENT = 0x01;
const USER_VERIFIED = 0x04;
const HAS_CREDENTIAL = 0x40;

export interface PasskeyServiceOptionsV1 {
  /** The plan's current subscription, following a customer who subscribed again. */
  readonly currentPlan: (
    subscriptionId: string,
  ) => Promise<SubscriptionRow | null>;
  readonly database: SqlDatabase;
  readonly fromLicence: (
    token: unknown,
  ) => Promise<{ readonly row: SubscriptionRow }>;
  readonly isTooBusy?: (key: string) => Promise<boolean>;
  /** A single-use code that adds a device to the plan. */
  readonly newPlanCode: (row: SubscriptionRow) => Promise<string>;
  readonly now: () => number;
  /** The website the sign-in page is on. */
  readonly origin: string;
  readonly refuse: (status: number, code: string, message: string) => Error;
  readonly rpId: string;
}

interface SignInRow {
  readonly challenge: string;
  readonly expires_at: number;
  readonly owner: string | null;
  readonly subscription_id: string | null;
}

/** As in schema.sql, so the service can be updated before the database is. */
const TABLES = {
  passkey_sign_ins: `CREATE TABLE IF NOT EXISTS passkey_sign_ins (
  id_hash TEXT PRIMARY KEY,
  verifier_hash TEXT NOT NULL,
  challenge TEXT NOT NULL,
  subscription_id TEXT,
  owner TEXT,
  code_hash TEXT,
  credential_id TEXT,
  sealed_secret TEXT,
  expires_at INTEGER NOT NULL
)`,
  passkeys: `CREATE TABLE IF NOT EXISTS passkeys (
  credential_id TEXT PRIMARY KEY,
  subscription_id TEXT NOT NULL,
  owner TEXT NOT NULL,
  public_key TEXT NOT NULL,
  sealed_key TEXT,
  made_on TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  last_used_at INTEGER
)`,
  passkeys_owner: `CREATE INDEX IF NOT EXISTS passkeys_owner
  ON passkeys (subscription_id, owner)`,
};

async function ensurePasskeyTables(database: SqlDatabase): Promise<void> {
  for (const [name, sql] of Object.entries(TABLES)) {
    await ensureTable(database, name, sql);
  }
}

/** Runs every day, and whenever somebody starts a sign-in. */
export async function tidyPasskeys(
  database: SqlDatabase,
  now: number,
): Promise<void> {
  await ensurePasskeyTables(database);
  await database
    .prepare("DELETE FROM passkey_sign_ins WHERE expires_at <= ?")
    .bind(now)
    .run();
  await database
    .prepare(
      "DELETE FROM passkeys WHERE sealed_key IS NULL AND created_at <= ?",
    )
    .bind(now - UNFINISHED_PASSKEY_MS)
    .run();
  // Their synced chats were deleted by then too, unless they subscribed again.
  await database
    .prepare(
      `DELETE FROM passkeys WHERE NOT EXISTS (
         SELECT 1 FROM subscriptions AS theirs
         JOIN subscriptions AS live ON live.customer_id = theirs.customer_id
         WHERE theirs.id = passkeys.subscription_id AND live.paid_through > ?)`,
    )
    .bind(now - AFTER_PLAN_ENDS_MS)
    .run();
}

interface PasskeyRow {
  readonly created_at: number;
  readonly credential_id: string;
  readonly last_used_at: number | null;
  readonly made_on: string;
  readonly public_key: string;
  readonly sealed_key: string | null;
  readonly subscription_id: string;
}

type Body = Readonly<Record<string, unknown>>;

export class PasskeyServiceV1 {
  readonly #options: PasskeyServiceOptionsV1;

  constructor(options: PasskeyServiceOptionsV1) {
    this.#options = options;
  }

  /** Undefined when the request is not about passkeys. */
  async handle(
    key: string,
    clientBucket: string,
    read: () => Promise<Body>,
  ): Promise<Body | undefined> {
    if (!key.startsWith("POST /v1/passkeys/")) return undefined;
    await ensurePasskeyTables(this.#options.database);
    switch (key) {
      case "POST /v1/passkeys/start":
        await this.#pace(clientBucket);
        return this.#start(await read());
      case "POST /v1/passkeys/page/options":
        return this.#pageOptions(await read());
      case "POST /v1/passkeys/page/finish":
        await this.#pace(clientBucket);
        return this.#pageFinish(await read());
      case "POST /v1/passkeys/collect":
        return this.#collect(await read());
      case "POST /v1/passkeys/save":
        return this.#save(await read());
      case "POST /v1/passkeys/list":
        return this.#list(await read());
      case "POST /v1/passkeys/remove":
        return this.#remove(await read());
      default:
        return undefined;
    }
  }

  /** The sign-in page is on another address, and may call only its own two paths. */
  pageHeaders(request: Request): Readonly<Record<string, string>> | undefined {
    if (!new URL(request.url).pathname.startsWith(PAGE_PATH)) return undefined;
    if (request.headers.get("Origin") !== this.#options.origin) return {};
    return {
      "Access-Control-Allow-Headers": "Content-Type",
      "Access-Control-Allow-Methods": "POST",
      "Access-Control-Allow-Origin": this.#options.origin,
      "Access-Control-Max-Age": "600",
      Vary: "Origin",
    };
  }

  async #pace(clientBucket: string): Promise<void> {
    if (await this.#options.isTooBusy?.(`passkey:${sha256Hex(clientBucket)}`)) {
      throw this.#options.refuse(
        429,
        "busy",
        "Too many tries. Wait a minute and try again.",
      );
    }
  }

  #bad(message = "The request is not valid."): Error {
    return this.#options.refuse(400, "bad_request", message);
  }

  #expired(): Error {
    return this.#options.refuse(
      410,
      "sign_in_expired",
      "This sign-in has expired or was already used. Start again in Teyrin.",
    );
  }

  /** With a licence, adds a passkey to its plan. Without one, signs in. */
  async #start(body: Body): Promise<Body> {
    const { database, now } = this.#options;
    const verifierHash = body["verifierHash"];
    if (typeof verifierHash !== "string" || !HASH.test(verifierHash)) {
      throw this.#bad();
    }
    let subscriptionId: string | null = null;
    let owner: string | null = null;
    if (body["licence"] !== undefined) {
      const { row } = await this.#options.fromLicence(body["licence"]);
      const current = await this.#currentPlan(row.id);
      owner = await this.#owner(body, current);
      if ((await this.#passkeysOf(current.id, owner)).length >= MAX_PASSKEYS) {
        throw this.#options.refuse(
          409,
          "too_many_passkeys",
          `You can have ${MAX_PASSKEYS} passkeys. Remove one you no longer use first.`,
        );
      }
      subscriptionId = current.id;
    }
    await tidyPasskeys(database, now());
    const id = newSecret();
    const expiresAt = now() + SIGN_IN_LIFETIME_MS;
    await database
      .prepare(
        `INSERT INTO passkey_sign_ins
           (id_hash, verifier_hash, challenge, subscription_id, owner, expires_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        sha256Hex(id),
        verifierHash,
        newSecret(),
        subscriptionId,
        owner,
        expiresAt,
      )
      .run();
    return { expiresAt, id };
  }

  async #pageOptions(body: Body): Promise<Body> {
    const signIn = await this.#openSignIn(body["id"]);
    const { rpId } = this.#options;
    if (!signIn.subscription_id || !signIn.owner) {
      return { challenge: signIn.challenge, purpose: "use", rpId };
    }
    const existing = await this.#passkeysOf(
      signIn.subscription_id,
      signIn.owner,
    );
    return {
      challenge: signIn.challenge,
      // The same passwords app isn't asked to keep two for one person.
      exclude: existing.map((passkey) => passkey.credential_id),
      purpose: "add",
      rpId,
      userId: createHash("sha256")
        .update(`teyrin-passkey-user-v1:${signIn.owner}`)
        .digest("base64url"),
    };
  }

  async #pageFinish(body: Body): Promise<Body> {
    const { database, now } = this.#options;
    const signIn = await this.#openSignIn(body["id"]);
    const credentialId = body["credentialId"];
    if (typeof credentialId !== "string" || !CREDENTIAL_ID.test(credentialId)) {
      throw this.#bad();
    }
    // Sealed for the app on the page. Kept only until the app collects it.
    const sealedSecret = this.#sealed(body["sealedSecret"], true);
    const clientData = this.#bytes(body["clientDataJSON"], 4_096);
    const authenticatorData = this.#bytes(body["authenticatorData"], 4_096);
    const adding = signIn.subscription_id !== null && signIn.owner !== null;
    this.#checkCeremony(
      clientData,
      authenticatorData,
      signIn.challenge,
      adding ? "webauthn.create" : "webauthn.get",
    );
    let publicKey = "";
    if (adding) {
      const spki = this.#bytes(body["publicKey"], 1_024);
      const key = readPublicKey(spki);
      if (
        !key ||
        !describesCredential(
          authenticatorData,
          Buffer.from(credentialId, "base64url"),
          key,
        )
      ) {
        throw this.#bad("That passkey can't be used with Teyrin.");
      }
      publicKey = spki.toString("base64url");
    } else {
      const passkey = await this.#passkey(credentialId);
      const key =
        passkey?.sealed_key &&
        readPublicKey(Buffer.from(passkey.public_key, "base64url"));
      if (
        !key ||
        !isSignedBy(
          key,
          authenticatorData,
          clientData,
          this.#bytes(body["signature"], 1_024),
        )
      ) {
        throw this.#options.refuse(
          404,
          "passkey_unknown",
          "Teyrin doesn't know this passkey. It may have been removed from your plan. Try another, or use a code from a device that is already signed in.",
        );
      }
    }
    const code = newSecret();
    const claimed = await database
      .prepare(
        `UPDATE passkey_sign_ins
         SET code_hash = ?, credential_id = ?, sealed_secret = ?
         WHERE id_hash = ? AND code_hash IS NULL AND expires_at > ?`,
      )
      .bind(
        sha256Hex(code),
        credentialId,
        sealedSecret,
        sha256Hex(String(body["id"])),
        now(),
      )
      .run();
    if (claimed.meta.changes !== 1) throw this.#expired();
    if (adding) {
      const added = await database
        .prepare(
          `INSERT INTO passkeys
             (credential_id, subscription_id, owner, public_key, created_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT DO NOTHING`,
        )
        .bind(
          credentialId,
          signIn.subscription_id,
          signIn.owner,
          publicKey,
          now(),
        )
        .run();
      if (added.meta.changes !== 1) {
        throw this.#options.refuse(
          409,
          "passkey_exists",
          "This passkey is already on a plan.",
        );
      }
    }
    return { code };
  }

  /** Only the app that started, once its own device has brought the code back. */
  async #collect(body: Body): Promise<Body> {
    const { id, verifier, code } = body;
    if (![id, verifier, code].every(isSecret)) throw this.#bad();
    const result = await this.#options.database
      .prepare(
        `DELETE FROM passkey_sign_ins
         WHERE id_hash = ? AND verifier_hash = ? AND code_hash = ? AND expires_at > ?
         RETURNING credential_id, sealed_secret, subscription_id`,
      )
      .bind(
        sha256Hex(String(id)),
        sha256Hex(String(verifier)),
        sha256Hex(String(code)),
        this.#options.now(),
      )
      .first<{
        credential_id: string;
        sealed_secret: string | null;
        subscription_id: string | null;
      }>();
    if (!result) throw this.#expired();
    const answer = {
      credentialId: result.credential_id,
      ...(result.sealed_secret ? { sealedSecret: result.sealed_secret } : {}),
    };
    if (result.subscription_id) return answer;
    const passkey = await this.#passkey(result.credential_id);
    if (!passkey?.sealed_key) throw this.#expired();
    const row = await this.#currentPlan(passkey.subscription_id);
    await this.#options.database
      .prepare(
        "UPDATE passkeys SET last_used_at = ?, subscription_id = ? WHERE credential_id = ?",
      )
      .bind(this.#options.now(), row.id, passkey.credential_id)
      .run();
    return {
      ...answer,
      activationCode: await this.#options.newPlanCode(row),
      sealedKey: passkey.sealed_key,
    };
  }

  /** The passkey starts working once the locked key to the chats is here. */
  async #save(body: Body): Promise<Body> {
    const { row } = await this.#options.fromLicence(body["licence"]);
    const current = await this.#currentPlan(row.id);
    const owner = await this.#owner(body, current);
    const madeOn = body["madeOn"];
    const sealedKey = this.#sealed(body["sealedKey"], false);
    if (
      typeof body["credentialId"] !== "string" ||
      typeof madeOn !== "string" ||
      !DEVICES.includes(madeOn)
    ) {
      throw this.#bad();
    }
    const saved = await this.#options.database
      .prepare(
        `UPDATE passkeys SET sealed_key = ?, made_on = ?
         WHERE credential_id = ? AND subscription_id = ? AND owner = ?
           AND sealed_key IS NULL`,
      )
      .bind(sealedKey, madeOn, body["credentialId"], current.id, owner)
      .run();
    if (saved.meta.changes !== 1) throw this.#expired();
    return { saved: true };
  }

  async #list(body: Body): Promise<Body> {
    const { row } = await this.#options.fromLicence(body["licence"]);
    const current = await this.#currentPlan(row.id);
    const passkeys = await this.#passkeysOf(
      current.id,
      await this.#owner(body, current),
    );
    return {
      passkeys: passkeys.map((passkey) => ({
        addedAt: passkey.created_at,
        credentialId: passkey.credential_id,
        ...(passkey.last_used_at ? { lastUsedAt: passkey.last_used_at } : {}),
        madeOn: passkey.made_on,
      })),
    };
  }

  /** One passkey, or all of them when the chats get a new key. */
  async #remove(body: Body): Promise<Body> {
    const { row } = await this.#options.fromLicence(body["licence"]);
    const owner = await this.#owner(body, row);
    const { credentialId } = body;
    if (credentialId !== undefined && typeof credentialId !== "string") {
      throw this.#bad();
    }
    const removed = await this.#options.database
      .prepare(
        `DELETE FROM passkeys WHERE subscription_id = ? AND owner = ?
         AND (? IS NULL OR credential_id = ?)`,
      )
      .bind(row.id, owner, credentialId ?? null, credentialId ?? null)
      .run();
    return { removed: removed.meta.changes };
  }

  async #currentPlan(subscriptionId: string): Promise<SubscriptionRow> {
    const row = await this.#options.currentPlan(subscriptionId);
    if (!row) {
      throw this.#options.refuse(
        410,
        "subscription_ended",
        "This subscription has ended.",
      );
    }
    return row;
  }

  async #passkey(credentialId: string): Promise<PasskeyRow | null> {
    return this.#options.database
      .prepare("SELECT * FROM passkeys WHERE credential_id = ?")
      .bind(credentialId)
      .first<PasskeyRow>();
  }

  async #passkeysOf(
    subscriptionId: string,
    owner: string,
  ): Promise<readonly PasskeyRow[]> {
    const { results } = await this.#options.database
      .prepare(
        `SELECT * FROM passkeys
         WHERE subscription_id = ? AND owner = ? AND sealed_key IS NOT NULL
         ORDER BY created_at`,
      )
      .bind(subscriptionId, owner)
      .all<PasskeyRow>();
    return results;
  }

  async #openSignIn(id: unknown): Promise<SignInRow> {
    if (!isSecret(id)) throw this.#expired();
    const row = await this.#options.database
      .prepare(
        `SELECT challenge, expires_at, owner, subscription_id
         FROM passkey_sign_ins WHERE id_hash = ? AND code_hash IS NULL`,
      )
      .bind(sha256Hex(id))
      .first<SignInRow>();
    if (!row || row.expires_at <= this.#options.now()) throw this.#expired();
    return row;
  }

  /**
   * Proof, made from the key to somebody's chats, that these passkeys are
   * theirs. It keeps people on one team plan apart, and lets the passkeys
   * follow a person who subscribes again somewhere else.
   */
  async #owner(body: Body, current: SubscriptionRow): Promise<string> {
    const proof = body["ownerProof"];
    if (!isSecret(proof)) throw this.#bad();
    const owner = sha256Hex(proof);
    await this.#options.database
      .prepare(
        "UPDATE passkeys SET subscription_id = ? WHERE owner = ? AND subscription_id <> ?",
      )
      .bind(current.id, owner, current.id)
      .run();
    return owner;
  }

  #sealed(value: unknown, optional: true): string | null;
  #sealed(value: unknown, optional: false): string;
  #sealed(value: unknown, optional: boolean): string | null {
    if (optional && value === undefined) return null;
    if (typeof value !== "string" || !/^[\w-]{40,1000}$/u.test(value)) {
      throw this.#bad();
    }
    return value;
  }

  #bytes(value: unknown, limit: number): Buffer {
    if (
      typeof value !== "string" ||
      value.length > limit * 2 ||
      !/^[\w-]+$/u.test(value)
    ) {
      throw this.#bad();
    }
    return Buffer.from(value, "base64url");
  }

  /** Made for this sign-in, on Teyrin's own page, by a person who was checked. */
  #checkCeremony(
    clientData: Buffer,
    authenticatorData: Buffer,
    challenge: string,
    type: "webauthn.create" | "webauthn.get",
  ): void {
    let said: Record<string, unknown>;
    try {
      said = JSON.parse(clientData.toString("utf8")) as Record<string, unknown>;
    } catch {
      throw this.#bad();
    }
    const flags = authenticatorData[32] ?? 0;
    const needed = USER_PRESENT | USER_VERIFIED;
    if (
      said?.["type"] !== type ||
      said["origin"] !== this.#options.origin ||
      said["crossOrigin"] === true ||
      typeof said["challenge"] !== "string" ||
      !sameText(said["challenge"], challenge) ||
      authenticatorData.length < 37 ||
      !timingSafeEqual(
        authenticatorData.subarray(0, 32),
        createHash("sha256").update(this.#options.rpId).digest(),
      ) ||
      (flags & needed) !== needed
    ) {
      throw this.#bad("That passkey could not be checked. Try again.");
    }
  }
}

function isSecret(value: unknown): value is string {
  return typeof value === "string" && SECRET.test(value);
}

function newSecret(): string {
  return randomBytes(32).toString("base64url");
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function sameText(left: string, right: string): boolean {
  return timingSafeEqual(
    Buffer.from(sha256Hex(left)),
    Buffer.from(sha256Hex(right)),
  );
}

/** The two kinds the page asks for: P-256, and RSA for older Windows PCs. */
function readPublicKey(spki: Buffer): KeyObject | undefined {
  try {
    const key = createPublicKey({ format: "der", key: spki, type: "spki" });
    const { crv, kty, n } = key.export({ format: "jwk" });
    if (kty === "EC" && crv === "P-256") return key;
    if (kty === "RSA" && Buffer.from(n ?? "", "base64url").length >= 256) {
      return key;
    }
  } catch {
    // Not a key.
  }
  return undefined;
}

/** The authenticator's own record names this credential and holds this key. */
function describesCredential(
  authenticatorData: Buffer,
  credentialId: Buffer,
  key: KeyObject,
): boolean {
  if (((authenticatorData[32] ?? 0) & HAS_CREDENTIAL) === 0) return false;
  if (authenticatorData.length < 55) return false;
  const length = authenticatorData.readUInt16BE(53);
  if (
    length !== credentialId.length ||
    !authenticatorData.subarray(55, 55 + length).equals(credentialId)
  ) {
    return false;
  }
  const keyPart = authenticatorData.subarray(55 + length);
  const jwk = key.export({ format: "jwk" });
  return (jwk.kty === "EC" ? [jwk.x, jwk.y] : [jwk.n]).every(
    (part) => part && keyPart.includes(Buffer.from(part, "base64url")),
  );
}

function isSignedBy(
  key: KeyObject,
  authenticatorData: Buffer,
  clientData: Buffer,
  signature: Buffer,
): boolean {
  try {
    return verify(
      "sha256",
      Buffer.concat([
        authenticatorData,
        createHash("sha256").update(clientData).digest(),
      ]),
      key,
      signature,
    );
  } catch {
    return false;
  }
}
