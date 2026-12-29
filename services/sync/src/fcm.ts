/**
 * Wave 2 Phase D — WebCrypto-Native FCM HTTP v1 Push Sender.
 *
 * Pure Web Standards (`crypto.subtle`, `TextEncoder`, `fetch`) with zero
 * Node-only dependencies so it runs identically on Cloudflare Workers and
 * Node.js 24. Mints RS256 Google service-account JWTs, exchanges them for an
 * OAuth2 bearer token cached for 50 minutes, and sends strictly zero-content
 * push notifications via FCM HTTP v1.
 */

export interface FcmServiceAccountV1 {
  readonly clientEmail: string;
  readonly privateKeyPem: string;
  readonly projectId: string;
  readonly tokenUri: string;
}

export interface FcmZeroContentPayloadV1 {
  readonly body: string;
  readonly kind: string;
  readonly targetId?: string;
  readonly title: string;
}

export interface FcmSendInputV1 {
  readonly deviceToken: string;
  readonly payload: FcmZeroContentPayloadV1;
}

export interface FcmSendResultV1 {
  readonly errorCode?: string;
  readonly ok: boolean;
  readonly status?: number;
  readonly unregistered?: boolean;
}

export interface FcmSenderV1 {
  getAccessToken(nowMs?: number): Promise<string>;
  mintServiceAccountJwt(nowMs?: number): Promise<string>;
  send(input: FcmSendInputV1): Promise<FcmSendResultV1>;
}

const DEFAULT_GOOGLE_OAUTH_ENDPOINT = "https://oauth2.googleapis.com/token";
const FCM_OAUTH_SCOPE = "https://www.googleapis.com/auth/firebase.messaging";
const FCM_TOKEN_CACHE_TTL_MS = 50 * 60 * 1_000;
const FCM_REQUEST_TIMEOUT_MS = 10_000;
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
    throw new Error("FCM service account private key PEM is empty.");
  }
  const binary = atob(stripped);
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function isAllowedGoogleTokenUri(raw: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:") return false;
  if (parsed.username || parsed.password) return false;
  if (parsed.port && parsed.port !== "443") return false;
  const host = parsed.hostname.toLowerCase();
  return (
    host === "oauth2.googleapis.com" ||
    host === "accounts.google.com" ||
    host.endsWith(".googleapis.com")
  );
}

export function parseFcmServiceAccountJson(
  raw: string,
): FcmServiceAccountV1 | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return undefined;
  }
  const obj = parsed as Record<string, unknown>;
  const projectId =
    typeof obj["project_id"] === "string" ? obj["project_id"].trim() : "";
  const clientEmail =
    typeof obj["client_email"] === "string" ? obj["client_email"].trim() : "";
  const privateKeyPem =
    typeof obj["private_key"] === "string" ? obj["private_key"].trim() : "";
  const tokenUri =
    typeof obj["token_uri"] === "string" && obj["token_uri"].trim()
      ? obj["token_uri"].trim()
      : DEFAULT_GOOGLE_OAUTH_ENDPOINT;

  if (
    !/^[a-z0-9][a-z0-9-]{2,62}$/iu.test(projectId) ||
    !clientEmail ||
    !privateKeyPem ||
    !isAllowedGoogleTokenUri(tokenUri)
  ) {
    return undefined;
  }
  return {
    clientEmail,
    privateKeyPem,
    projectId,
    tokenUri,
  };
}

function extractFcmErrorCode(body: unknown): {
  readonly errorCode?: string;
  readonly unregistered: boolean;
} {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { unregistered: false };
  }
  const err = (body as Record<string, unknown>)["error"];
  if (!err || typeof err !== "object" || Array.isArray(err)) {
    return { unregistered: false };
  }
  const errObj = err as Record<string, unknown>;
  const statusStr =
    typeof errObj["status"] === "string" ? errObj["status"].trim() : undefined;
  const details = Array.isArray(errObj["details"]) ? errObj["details"] : [];
  for (const detail of details) {
    if (detail && typeof detail === "object" && !Array.isArray(detail)) {
      const code = (detail as Record<string, unknown>)["errorCode"];
      if (typeof code === "string" && code.trim()) {
        const clean = code.trim();
        return {
          errorCode: clean,
          unregistered: clean === "UNREGISTERED" || clean === "NOT_FOUND",
        };
      }
    }
  }
  return {
    ...(statusStr ? { errorCode: statusStr } : {}),
    unregistered: statusStr === "UNREGISTERED" || statusStr === "NOT_FOUND",
  };
}

export function createFcmSender(
  serviceAccount: FcmServiceAccountV1,
  options?: {
    readonly fetcher?: typeof fetch;
    readonly now?: () => number;
  },
): FcmSenderV1 {
  const fetcher = options?.fetcher ?? fetch;
  const now = options?.now ?? Date.now;

  let cachedCryptoKey: Promise<CryptoKey> | undefined;
  let cachedBearer:
    { readonly accessToken: string; readonly expiresAtMs: number } | undefined;
  let inFlightTokenExchange: Promise<string> | undefined;

  function getSigningKey(): Promise<CryptoKey> {
    if (!cachedCryptoKey) {
      const der = decodePkcs8Pem(serviceAccount.privateKeyPem);
      cachedCryptoKey = globalThis.crypto.subtle
        .importKey(
          "pkcs8",
          der,
          { hash: "SHA-256", name: "RSASSA-PKCS1-v1_5" },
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

  async function mintServiceAccountJwt(
    nowMsOverride?: number,
  ): Promise<string> {
    const nowMs = nowMsOverride ?? now();
    const iat = Math.floor(nowMs / 1_000);
    const exp = iat + 3_600;
    const headerPart = base64UrlEncodeJson({ alg: "RS256", typ: "JWT" });
    const claimsPart = base64UrlEncodeJson({
      aud: serviceAccount.tokenUri,
      exp,
      iat,
      iss: serviceAccount.clientEmail,
      scope: FCM_OAUTH_SCOPE,
    });
    const signingInput = `${headerPart}.${claimsPart}`;
    const key = await getSigningKey();
    const signatureBuffer = await globalThis.crypto.subtle.sign(
      "RSASSA-PKCS1-v1_5",
      key,
      TEXT_ENCODER.encode(signingInput),
    );
    const signaturePart = base64UrlEncodeBytes(new Uint8Array(signatureBuffer));
    return `${signingInput}.${signaturePart}`;
  }

  async function exchangeToken(nowMs: number): Promise<string> {
    const assertion = await mintServiceAccountJwt(nowMs);
    const form = new URLSearchParams();
    form.set("grant_type", "urn:ietf:params:oauth:grant-type:jwt-bearer");
    form.set("assertion", assertion);

    const res = await fetcher(serviceAccount.tokenUri, {
      body: form.toString(),
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
      },
      method: "POST",
      redirect: "manual",
      signal: AbortSignal.timeout(FCM_REQUEST_TIMEOUT_MS),
    });
    if (res.status >= 300 && res.status < 400) {
      throw new Error(
        `FCM OAuth token endpoint returned HTTP ${res.status} redirect, which is blocked.`,
      );
    }
    if (!res.ok) {
      throw new Error(`FCM OAuth token exchange failed (HTTP ${res.status}).`);
    }
    const parsed = (await res.json()) as {
      readonly access_token?: unknown;
      readonly expires_in?: unknown;
    };
    const accessToken =
      typeof parsed.access_token === "string" ? parsed.access_token.trim() : "";
    if (!accessToken || /[\r\n\0]/u.test(accessToken)) {
      throw new Error(
        "FCM OAuth token endpoint returned an invalid access token.",
      );
    }
    const rawExpiresIn =
      typeof parsed.expires_in === "number" &&
      Number.isFinite(parsed.expires_in)
        ? parsed.expires_in
        : 3_600;
    const ttlMs = Math.min(
      FCM_TOKEN_CACHE_TTL_MS,
      Math.max(60_000, Math.floor((rawExpiresIn - 120) * 1_000)),
    );
    cachedBearer = {
      accessToken,
      expiresAtMs: nowMs + ttlMs,
    };
    return accessToken;
  }

  async function getAccessToken(nowMsOverride?: number): Promise<string> {
    const nowMs = nowMsOverride ?? now();
    if (cachedBearer && nowMs < cachedBearer.expiresAtMs) {
      return cachedBearer.accessToken;
    }
    if (!inFlightTokenExchange) {
      inFlightTokenExchange = exchangeToken(nowMs).finally(() => {
        inFlightTokenExchange = undefined;
      });
    }
    return inFlightTokenExchange;
  }

  async function send(input: FcmSendInputV1): Promise<FcmSendResultV1> {
    const deviceToken = input.deviceToken.trim();
    if (!deviceToken || /[\r\n\0]/u.test(deviceToken)) {
      return { errorCode: "UNREGISTERED", ok: false, unregistered: true };
    }
    let bearerToken: string;
    try {
      bearerToken = await getAccessToken();
    } catch {
      return { errorCode: "oauth_exchange_failed", ok: false };
    }

    const url = `https://fcm.googleapis.com/v1/projects/${encodeURIComponent(serviceAccount.projectId)}/messages:send`;
    const data: Record<string, string> = {
      kind: input.payload.kind,
      ...(input.payload.targetId ? { targetId: input.payload.targetId } : {}),
    };
    const bodyJson = JSON.stringify({
      message: {
        android: {
          priority: "HIGH",
        },
        data,
        notification: {
          body: input.payload.body,
          title: input.payload.title,
        },
        token: deviceToken,
      },
    });

    let res: Response;
    try {
      res = await fetcher(url, {
        body: bodyJson,
        headers: {
          Authorization: `Bearer ${bearerToken}`,
          "Content-Type": "application/json",
        },
        method: "POST",
        redirect: "manual",
        signal: AbortSignal.timeout(FCM_REQUEST_TIMEOUT_MS),
      });
    } catch {
      return { errorCode: "network_error", ok: false };
    }

    if (res.status >= 300 && res.status < 400) {
      return {
        errorCode: "redirect_blocked",
        ok: false,
        status: res.status,
      };
    }
    if (res.ok) {
      return { ok: true, status: res.status };
    }
    if (res.status === 401) {
      cachedBearer = undefined;
    }

    let parsedBody: unknown;
    try {
      parsedBody = await res.json();
    } catch {
      parsedBody = undefined;
    }
    const { errorCode, unregistered } = extractFcmErrorCode(parsedBody);
    const isUnregistered = res.status === 404 || unregistered;
    return {
      ...(errorCode ? { errorCode } : {}),
      ok: false,
      status: res.status,
      ...(isUnregistered ? { unregistered: true } : {}),
    };
  }

  return { getAccessToken, mintServiceAccountJwt, send };
}
