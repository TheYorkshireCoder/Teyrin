import {
  createHash,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

import type * as CompanionProtocolModule from "@teyrin/companion-protocol" with {
  "resolution-mode": "import",
};
import type {
  CompanionDeviceSummaryV1,
  CompanionPairResponseV1,
  CompanionQrPairingPayloadV1,
} from "@teyrin/companion-protocol" with { "resolution-mode": "import" };

const PAIRING_TTL_MS = 2 * 60 * 1_000;
/** A link has to be sent to the phone and pasted, so it gets longer. */
const PAIRING_LINK_TTL_MS = 10 * 60 * 1_000;
const MAX_PAIRING_ATTEMPTS = 5;
const LAST_SEEN_FLUSH_INTERVAL_MS = 60 * 1_000;
const TOKEN_ROTATION_GRACE_MS = 60_000;

interface StoredCompanionDeviceV1 {
  readonly deviceId: string;
  readonly deviceName: string;
  readonly platform: "android" | "ios";
  readonly pairedAt: string;
  lastSeenAt: string;
  revoked: boolean;
  tokenHash: string;
  expiresAt?: string;
}

interface CompanionVaultPayloadV1 {
  readonly version: 1;
  readonly hostSalt: string;
  readonly devices: StoredCompanionDeviceV1[];
}

interface ActivePairingSessionV1 {
  readonly codeHash: Buffer;
  readonly expiresAtMs: number;
  readonly hostName: string;
  readonly includeCloudHandoff: boolean;
  failedAttempts: number;
}

export interface CompanionPairingIssueResultV1 {
  readonly payload: CompanionQrPairingPayloadV1;
  readonly uri: string;
  readonly qrPath: string;
  readonly qrViewBoxSize: number;
  readonly expiresAt: string;
}

export interface CompanionAuthStoreOptionsV1 {
  readonly vaultPath: string;
  readonly encrypt: (plaintext: Buffer) => Buffer;
  readonly decrypt: (ciphertext: Buffer) => Buffer;
  readonly now?: () => Date;
}

export class CompanionAuthStoreV1 {
  readonly #encrypt: (plaintext: Buffer) => Buffer;
  readonly #now: () => Date;
  readonly #protocol: typeof CompanionProtocolModule;
  readonly #vaultPath: string;
  #activePairing?: ActivePairingSessionV1;
  #lastFlushByDevice = new Map<string, number>();
  #rotationGraceByDevice = new Map<
    string,
    { readonly previousTokenHash: string; readonly graceUntilMs: number }
  >();
  #persistQueue: Promise<void> = Promise.resolve();
  #vault: CompanionVaultPayloadV1;

  private constructor(
    options: CompanionAuthStoreOptionsV1,
    protocol: typeof CompanionProtocolModule,
    vault: CompanionVaultPayloadV1,
  ) {
    this.#vaultPath = options.vaultPath;
    this.#encrypt = options.encrypt;
    this.#now = options.now ?? (() => new Date());
    this.#protocol = protocol;
    this.#vault = vault;
  }

  public static async create(
    options: CompanionAuthStoreOptionsV1,
  ): Promise<CompanionAuthStoreV1> {
    const protocol = await import("@teyrin/companion-protocol");
    let vault: CompanionVaultPayloadV1 | undefined;
    let fileMissing = false;
    try {
      const ciphertext = await readFile(options.vaultPath);
      const plaintext = options.decrypt(ciphertext).toString("utf8");
      const parsed = JSON.parse(plaintext) as Partial<CompanionVaultPayloadV1>;
      if (
        parsed.version === 1 &&
        typeof parsed.hostSalt === "string" &&
        parsed.hostSalt.length >= 16 &&
        Array.isArray(parsed.devices)
      ) {
        vault = {
          version: 1,
          hostSalt: parsed.hostSalt,
          devices: parsed.devices.filter(isStoredDevice),
        };
      } else {
        throw new Error("Paired phone store format is invalid.");
      }
    } catch (error) {
      if (
        error &&
        typeof error === "object" &&
        "code" in error &&
        (error as { code?: unknown }).code === "ENOENT"
      ) {
        fileMissing = true;
      } else {
        // Never overwrite an existing paired-phone store on a temporary
        // keychain lock or decryption/read failure; leave it intact on disk so
        // the next attempt recovers all paired phones cleanly.
        const detail =
          error instanceof Error && error.message
            ? error.message
            : "Keychain or disk unlock failed.";
        throw new Error(
          `Could not unlock paired phone store without risking data loss: ${detail}`,
          { cause: error },
        );
      }
    }
    const store = new CompanionAuthStoreV1(
      options,
      protocol,
      vault ?? {
        version: 1,
        hostSalt: randomBytes(32).toString("hex"),
        devices: [],
      },
    );
    if (fileMissing) {
      await store.#persist();
    }
    return store;
  }

  public getHostFingerprint(): string {
    return (
      "sha256_" +
      createHash("sha256")
        .update(this.#vault.hostSalt, "utf8")
        .digest("hex")
        .slice(0, 24)
    );
  }

  public issuePairingSession(
    serverUrl: string,
    hostName: string,
    /** For the hosted link: the certificate the phone must insist on. */
    fingerprint = this.getHostFingerprint(),
    optionsOrAsLink:
      | boolean
      | {
          readonly asLink?: boolean;
          readonly includeCloudHandoff?: boolean;
        } = false,
  ): CompanionPairingIssueResultV1 {
    const asLink =
      typeof optionsOrAsLink === "boolean"
        ? optionsOrAsLink
        : optionsOrAsLink.asLink === true;
    const includeCloudHandoff =
      !asLink &&
      typeof optionsOrAsLink !== "boolean" &&
      optionsOrAsLink.includeCloudHandoff === true;
    const pairingCode = `pair_${randomBytes(24).toString("base64url")}`;
    const expiresAtMs =
      this.#now().getTime() + (asLink ? PAIRING_LINK_TTL_MS : PAIRING_TTL_MS);
    const expiresAt = new Date(expiresAtMs).toISOString();
    const payload: CompanionQrPairingPayloadV1 = {
      version: 1,
      serverUrl,
      pairingCode,
      hostName: shortHostName(hostName),
      fingerprint,
      expiresAt,
    };
    const uri = this.#protocol.encodePairingUri(payload);
    const { size, modules } = this.#protocol.encodeQrMatrix(uri);
    const quietZone = 4;
    const parts: string[] = [];
    for (let r = 0; r < size; r += 1) {
      for (let c = 0; c < size; c += 1) {
        if (modules[r]![c]) {
          parts.push(`M${c + quietZone},${r + quietZone}h1v1h-1z`);
        }
      }
    }
    this.#activePairing = {
      codeHash: sha256Buffer(pairingCode),
      expiresAtMs,
      hostName,
      includeCloudHandoff,
      failedAttempts: 0,
    };
    return {
      payload,
      uri,
      qrPath: parts.join(""),
      qrViewBoxSize: size + quietZone * 2,
      expiresAt,
    };
  }

  public async exchangePairingCode(
    input: unknown,
    options?: { readonly expiresAt?: string },
  ): Promise<CompanionPairResponseV1> {
    const request = this.#protocol.validatePairRequest(input);
    const session = this.#activePairing;
    if (!session) {
      throw new TypeError("No active pairing code. Generate a new QR code.");
    }
    if (this.#now().getTime() > session.expiresAtMs) {
      this.#activePairing = undefined;
      throw new TypeError("Pairing code expired. Generate a new QR code.");
    }
    const candidateHash = sha256Buffer(request.pairingCode);
    if (!timingSafeEqual(candidateHash, session.codeHash)) {
      session.failedAttempts += 1;
      if (session.failedAttempts >= MAX_PAIRING_ATTEMPTS) {
        this.#activePairing = undefined;
      }
      throw new TypeError("Pairing code is invalid.");
    }

    const { hostName, includeCloudHandoff } = session;

    // Consume pairing code atomically on first successful use.
    this.#activePairing = undefined;

    const rawToken = `tyc_${randomBytes(32).toString("base64url")}`;
    const nowIso = this.#now().toISOString();
    const normalizedExpiresAt =
      options?.expiresAt !== undefined
        ? normalizeExpiresAt(options.expiresAt)
        : undefined;
    const deviceId = `dev_${randomUUID()}`;
    const device: StoredCompanionDeviceV1 = {
      deviceId,
      deviceName: request.deviceName,
      platform: request.platform,
      pairedAt: nowIso,
      lastSeenAt: nowIso,
      revoked: false,
      tokenHash: sha256Hex(rawToken),
      ...(normalizedExpiresAt !== undefined
        ? { expiresAt: normalizedExpiresAt }
        : {}),
    };
    this.#vault.devices.push(device);
    await this.#persist();

    return {
      deviceId,
      accessToken: rawToken,
      hostName,
      protocolVersion: this.#protocol.COMPANION_PROTOCOL_VERSION,
      ...(includeCloudHandoff ? { cloudHandoffReady: true } : {}),
    };
  }

  public getTokenExpiresAt(deviceId: string): string | undefined {
    const target = this.#vault.devices.find(
      (device) => device.deviceId === deviceId && !device.revoked,
    );
    return target?.expiresAt;
  }

  public async rotateDeviceToken(
    deviceId: string,
    expiresAt: string,
  ): Promise<{ readonly accessToken: string; readonly expiresAt: string }> {
    const target = this.#vault.devices.find(
      (device) => device.deviceId === deviceId && !device.revoked,
    );
    if (!target) {
      throw new TypeError("Companion device is unavailable or revoked.");
    }
    const normalizedExpiresAt = normalizeExpiresAt(expiresAt);
    const accessToken = `tyc_${randomBytes(32).toString("base64url")}`;
    const nextTokenHash = sha256Hex(accessToken);
    const previousTokenHash = target.tokenHash;
    const previousExpiresAt = target.expiresAt;
    const previousLastSeenAt = target.lastSeenAt;
    target.tokenHash = nextTokenHash;
    target.expiresAt = normalizedExpiresAt;
    target.lastSeenAt = this.#now().toISOString();
    try {
      await this.#persist();
    } catch (error) {
      target.tokenHash = previousTokenHash;
      if (previousExpiresAt === undefined) {
        delete target.expiresAt;
      } else {
        target.expiresAt = previousExpiresAt;
      }
      target.lastSeenAt = previousLastSeenAt;
      throw error;
    }
    this.#rotationGraceByDevice.set(deviceId, {
      previousTokenHash,
      graceUntilMs: this.#now().getTime() + TOKEN_ROTATION_GRACE_MS,
    });
    return {
      accessToken,
      expiresAt: normalizedExpiresAt,
    };
  }

  public authenticateBearer(
    authHeader: string | undefined,
  ): CompanionDeviceSummaryV1 | null {
    if (typeof authHeader !== "string") return null;
    const match = /^Bearer\s+([^\s]+)$/iu.exec(authHeader.trim());
    if (!match) return null;
    const candidateBuffer = Buffer.from(sha256Hex(match[1]!), "hex");

    let matched: StoredCompanionDeviceV1 | undefined;
    for (const device of this.#vault.devices) {
      if (device.revoked) continue;
      const storedBuffer = Buffer.from(device.tokenHash, "hex");
      if (
        storedBuffer.length === candidateBuffer.length &&
        timingSafeEqual(storedBuffer, candidateBuffer)
      ) {
        matched = device;
      }
    }
    const nowMs = this.#now().getTime();
    if (!matched) {
      for (const [deviceId, grace] of this.#rotationGraceByDevice.entries()) {
        if (nowMs > grace.graceUntilMs) {
          this.#rotationGraceByDevice.delete(deviceId);
          continue;
        }
        const device = this.#vault.devices.find(
          (entry) => entry.deviceId === deviceId && !entry.revoked,
        );
        if (!device) {
          this.#rotationGraceByDevice.delete(deviceId);
          continue;
        }
        const graceBuffer = Buffer.from(grace.previousTokenHash, "hex");
        if (
          graceBuffer.length === candidateBuffer.length &&
          timingSafeEqual(graceBuffer, candidateBuffer)
        ) {
          matched = device;
        }
      }
    }
    if (!matched) return null;

    matched.lastSeenAt = new Date(nowMs).toISOString();
    const lastFlushed = this.#lastFlushByDevice.get(matched.deviceId) ?? 0;
    if (nowMs - lastFlushed >= LAST_SEEN_FLUSH_INTERVAL_MS) {
      this.#lastFlushByDevice.set(matched.deviceId, nowMs);
      void this.#persist().catch(() => undefined);
    }

    return toDeviceSummary(matched);
  }

  public listDevices(): readonly CompanionDeviceSummaryV1[] {
    return this.#vault.devices.map(toDeviceSummary);
  }

  public async revokeDevice(deviceId: string): Promise<boolean> {
    const target = this.#vault.devices.find(
      (device) => device.deviceId === deviceId && !device.revoked,
    );
    if (!target) return false;
    target.revoked = true;
    this.#rotationGraceByDevice.delete(deviceId);
    await this.#persist();
    return true;
  }

  #persist(): Promise<void> {
    const run = this.#persistQueue.then(async () => {
      await mkdir(dirname(this.#vaultPath), { recursive: true });
      const plaintext = Buffer.from(JSON.stringify(this.#vault), "utf8");
      const ciphertext = this.#encrypt(plaintext);
      const tempPath = `${this.#vaultPath}.${randomUUID()}.tmp`;
      await writeFile(tempPath, ciphertext);
      await rename(tempPath, this.#vaultPath);
    });
    this.#persistQueue = run.catch(() => undefined);
    return run;
  }
}

/**
 * A long computer name would not fit in the code. The phone gets the full
 * name once it has paired.
 */
function shortHostName(hostName: string): string {
  let short = hostName;
  while (encodeURIComponent(short).length > 24) {
    short = [...short].slice(0, -1).join("");
  }
  return short.trim() || "Computer";
}

function toDeviceSummary(
  device: StoredCompanionDeviceV1,
): CompanionDeviceSummaryV1 {
  return {
    deviceId: device.deviceId,
    deviceName: device.deviceName,
    platform: device.platform,
    pairedAt: device.pairedAt,
    lastSeenAt: device.lastSeenAt,
    revoked: device.revoked,
  };
}

function isStoredDevice(value: unknown): value is StoredCompanionDeviceV1 {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record["deviceId"] === "string" &&
    typeof record["deviceName"] === "string" &&
    (record["platform"] === "android" || record["platform"] === "ios") &&
    typeof record["pairedAt"] === "string" &&
    typeof record["lastSeenAt"] === "string" &&
    typeof record["revoked"] === "boolean" &&
    typeof record["tokenHash"] === "string" &&
    /^[a-f0-9]{64}$/u.test(record["tokenHash"]) &&
    (record["expiresAt"] === undefined ||
      (typeof record["expiresAt"] === "string" &&
        Number.isFinite(Date.parse(record["expiresAt"]))))
  );
}

function normalizeExpiresAt(value: string): string {
  const parsedMs = Date.parse(value);
  if (!Number.isFinite(parsedMs)) {
    throw new TypeError("Companion token expiry timestamp is invalid.");
  }
  return new Date(parsedMs).toISOString();
}

function sha256Buffer(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}
