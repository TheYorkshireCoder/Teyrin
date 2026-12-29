/**
 * Wave 2 Phase D — WebCrypto-Native APNs HTTP/2 Push Sender.
 *
 * Pure Web Standards (`crypto.subtle`, `TextEncoder`, `fetch`) with zero
 * Node-only dependencies so it runs identically on Cloudflare Workers and
 * Node.js 24. Strictly zero-content: only sends fixed generic alert strings
 * plus opaque `{ kind, targetId? }`.
 */

export type ApnsEnvironmentV1 = "production" | "sandbox";

export interface ApnsConfigV1 {
  readonly keyId: string;
  readonly privateKeyPem: string;
  readonly teamId: string;
  readonly topic?: string;
}

export interface ApnsZeroContentPayloadV1 {
  readonly body: string;
  readonly kind: string;
  readonly targetId?: string;
  readonly title: string;
}

export interface ApnsSendInputV1 {
  readonly deviceToken: string;
  readonly environment: ApnsEnvironmentV1;
  readonly payload: ApnsZeroContentPayloadV1;
}

export interface ApnsSendResultV1 {
  readonly ok: boolean;
  readonly reason?: string;
  readonly status?: number;
  readonly unregistered?: boolean;
}

export interface ApnsSenderV1 {
  mintJwt(nowMs?: number): Promise<string>;
  send(input: ApnsSendInputV1): Promise<ApnsSendResultV1>;
}

const APNS_JWT_TTL_MS = 50 * 60 * 1_000;
const APNS_REQUEST_TIMEOUT_MS = 10_000;
const DEFAULT_APNS_TOPIC = "com.teyrin.companion";
const TEXT_ENCODER = new TextEncoder();

function base64UrlEncodeBytes(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary)
    .replace(/\+/gu, "-")
    .replace(/\//gu, "_")
    .replace(/=+$/gu, "");
}

function base64UrlEncodeJson(value: unknown): string {
  return base64UrlEncodeBytes(TEXT_ENCODER.encode(JSON.stringify(value)));
}

function decodePkcs8Pem(pem: string): Uint8Array<ArrayBuffer> {
  const normalized = pem.replace(/\\n/gu, "\n").trim();
  const stripped = normalized
    .replace(/-----(?:BEGIN|END)[^-]+-----/gu, "")
    .replace(/\s+/gu, "");
  if (!stripped) {
    throw new Error("APNs private key PEM is empty.");
  }
  const binary = atob(stripped);
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function isUnregisteredApnsResponse(
  status: number,
  reason: string | undefined,
): boolean {
  if (status === 410) return true;
  return reason === "BadDeviceToken" || reason === "Unregistered";
}

export function createApnsSender(
  config: ApnsConfigV1,
  options?: {
    readonly fetcher?: typeof fetch;
    readonly now?: () => number;
  },
): ApnsSenderV1 {
  const fetcher = options?.fetcher ?? fetch;
  const now = options?.now ?? Date.now;
  const keyId = config.keyId.trim();
  const teamId = config.teamId.trim();
  const topic = config.topic?.trim() || DEFAULT_APNS_TOPIC;

  let cachedCryptoKey: Promise<CryptoKey> | undefined;
  let cachedJwt:
    { readonly expiresAtMs: number; readonly jwt: string } | undefined;

  function getSigningKey(): Promise<CryptoKey> {
    if (!cachedCryptoKey) {
      const der = decodePkcs8Pem(config.privateKeyPem);
      cachedCryptoKey = globalThis.crypto.subtle
        .importKey(
          "pkcs8",
          der,
          { name: "ECDSA", namedCurve: "P-256" },
          false,
          ["sign"],
        )
        .catch((error) => {
          cachedCryptoKey = undefined;
          throw error;
        });
    }
    return cachedCryptoKey;
  }

  async function mintJwt(nowMsOverride?: number): Promise<string> {
    const nowMs = nowMsOverride ?? now();
    if (cachedJwt && nowMs < cachedJwt.expiresAtMs) {
      return cachedJwt.jwt;
    }
    const iat = Math.floor(nowMs / 1_000);
    const headerPart = base64UrlEncodeJson({ alg: "ES256", kid: keyId });
    const payloadPart = base64UrlEncodeJson({ iat, iss: teamId });
    const signingInput = `${headerPart}.${payloadPart}`;
    const key = await getSigningKey();
    // WebCrypto ECDSA returns IEEE P1363 raw (r || s), matching JWS ES256 directly.
    const signatureBuffer = await globalThis.crypto.subtle.sign(
      { hash: "SHA-256", name: "ECDSA" },
      key,
      TEXT_ENCODER.encode(signingInput),
    );
    const signaturePart = base64UrlEncodeBytes(new Uint8Array(signatureBuffer));
    const jwt = `${signingInput}.${signaturePart}`;
    cachedJwt = {
      expiresAtMs: nowMs + APNS_JWT_TTL_MS,
      jwt,
    };
    return jwt;
  }

  async function send(input: ApnsSendInputV1): Promise<ApnsSendResultV1> {
    const deviceToken = input.deviceToken.trim();
    if (!deviceToken || /[\r\n\0\s]/u.test(deviceToken)) {
      return { ok: false, reason: "BadDeviceToken", unregistered: true };
    }
    let jwt: string;
    try {
      jwt = await mintJwt();
    } catch {
      return { ok: false, reason: "apns_signing_failed" };
    }
    const host =
      input.environment === "sandbox"
        ? "https://api.sandbox.push.apple.com"
        : "https://api.push.apple.com";
    const url = `${host}/3/device/${encodeURIComponent(deviceToken)}`;
    const bodyJson = JSON.stringify({
      aps: {
        alert: {
          body: input.payload.body,
          title: input.payload.title,
        },
        sound: "default",
      },
      kind: input.payload.kind,
      ...(input.payload.targetId ? { targetId: input.payload.targetId } : {}),
    });

    let res: Response;
    try {
      res = await fetcher(url, {
        body: bodyJson,
        headers: {
          "apns-priority": "10",
          "apns-push-type": "alert",
          "apns-topic": topic,
          authorization: `bearer ${jwt}`,
          "content-type": "application/json",
        },
        method: "POST",
        redirect: "manual",
        signal: AbortSignal.timeout(APNS_REQUEST_TIMEOUT_MS),
      });
    } catch {
      return { ok: false, reason: "network_error" };
    }

    if (res.status >= 300 && res.status < 400) {
      return { ok: false, reason: "redirect_blocked", status: res.status };
    }
    if (res.ok) {
      return { ok: true, status: res.status };
    }

    let reason: string | undefined;
    try {
      const parsed = (await res.json()) as { readonly reason?: unknown };
      if (typeof parsed.reason === "string" && parsed.reason.trim()) {
        reason = parsed.reason.trim();
      }
    } catch {
      // APNs may return an empty body on some errors.
    }
    if (reason === "ExpiredProviderToken" || res.status === 403) {
      cachedJwt = undefined;
    }
    const unregistered = isUnregisteredApnsResponse(res.status, reason);
    return {
      ok: false,
      ...(reason ? { reason } : {}),
      status: res.status,
      ...(unregistered ? { unregistered: true } : {}),
    };
  }

  return { mintJwt, send };
}
