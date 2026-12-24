/**
 * Stateless, zero-storage BYOM proxy.
 *
 * Guests whose browsers cannot call a model provider directly send their own
 * API key in the ephemeral `X-Guest-Api-Key` header. The key is used for one
 * upstream request and then forgotten: it is never stored, logged, echoed back
 * or forwarded anywhere except the allowlisted provider.
 */

export type ByomProviderId = "openrouter" | "openai" | "anthropic" | "google";

interface ByomProviderSpec {
  readonly url: string;
  readonly auth: "bearer" | "x-api-key";
}

/** The only hosts the proxy will ever contact. */
export const BYOM_PROVIDERS: Readonly<
  Record<ByomProviderId, ByomProviderSpec>
> = Object.freeze({
  openrouter: {
    url: "https://openrouter.ai/api/v1/chat/completions",
    auth: "bearer",
  },
  openai: {
    url: "https://api.openai.com/v1/chat/completions",
    auth: "bearer",
  },
  anthropic: {
    url: "https://api.anthropic.com/v1/messages",
    auth: "x-api-key",
  },
  google: {
    url: "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions",
    auth: "bearer",
  },
});

export const GUEST_API_KEY_HEADER = "x-guest-api-key";

/** Metadata-only log record. It never contains keys, prompts or replies. */
export interface RelayLogRecord {
  readonly kind: "byom";
  readonly provider: string;
  readonly status: number;
}

export interface RelayHttpOptions {
  /** Origins allowed by CORS. Omit to allow any origin (tokens are not cookies). */
  readonly allowedOrigins?: readonly string[];
  readonly maxBodyBytes?: number;
}

export interface ByomProxyOptions extends RelayHttpOptions {
  readonly fetchImpl?: typeof fetch;
  readonly upstreamTimeoutMs?: number;
  readonly logger?: (record: RelayLogRecord) => void;
}

export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "HttpError";
  }
}

const CORS_ALLOW_HEADERS =
  "Authorization, Content-Type, Last-Event-ID, X-Guest-Api-Key, X-Relay-Admin-Key";

export function securityHeaders(
  request: Request | undefined,
  options: RelayHttpOptions,
): Headers {
  const headers = new Headers({
    "Content-Security-Policy":
      "default-src 'none'; frame-ancestors 'none'; base-uri 'none'",
    "X-Content-Type-Options": "nosniff",
    "Cache-Control": "no-store",
    "Referrer-Policy": "no-referrer",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": CORS_ALLOW_HEADERS,
    "Access-Control-Max-Age": "600",
    Vary: "Origin",
  });
  const origin = request?.headers.get("origin");
  if (options.allowedOrigins === undefined) {
    headers.set("Access-Control-Allow-Origin", "*");
  } else if (origin && options.allowedOrigins.includes(origin)) {
    headers.set("Access-Control-Allow-Origin", origin);
  }
  return headers;
}

export function jsonResponse(
  request: Request | undefined,
  options: RelayHttpOptions,
  status: number,
  body: unknown,
): Response {
  const headers = securityHeaders(request, options);
  headers.set("Content-Type", "application/json; charset=utf-8");
  return new Response(JSON.stringify(body), { status, headers });
}

export function errorResponse(
  request: Request | undefined,
  options: RelayHttpOptions,
  error: HttpError,
): Response {
  return jsonResponse(request, options, error.status, {
    error: { code: error.code, message: error.message },
  });
}

/** Reads a JSON request body, refusing anything over `maxBytes`. */
export async function readJsonBody(
  request: Request,
  maxBytes: number,
): Promise<unknown> {
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new HttpError(413, "payload_too_large", "Request body is too large.");
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  if (request.body) {
    const reader = request.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new HttpError(
          413,
          "payload_too_large",
          "Request body is too large.",
        );
      }
      chunks.push(value);
    }
  }
  if (total === 0) {
    throw new HttpError(400, "invalid_json", "A JSON body is required.");
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return JSON.parse(new TextDecoder().decode(bytes)) as unknown;
  } catch {
    throw new HttpError(400, "invalid_json", "Request body is not valid JSON.");
  }
}

function isProvider(value: unknown): value is ByomProviderId {
  return (
    typeof value === "string" &&
    Object.prototype.hasOwnProperty.call(BYOM_PROVIDERS, value)
  );
}

/**
 * Forwards one chat request. The caller (the relay) must already have
 * authenticated the room session; this function only deals with the model call.
 */
export async function handleByomChat(
  request: Request,
  options: ByomProxyOptions,
): Promise<Response> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const apiKey = request.headers.get(GUEST_API_KEY_HEADER);
  if (!apiKey || apiKey.length < 8 || apiKey.length > 512) {
    throw new HttpError(
      400,
      "missing_guest_key",
      "Send your own provider key in the X-Guest-Api-Key header.",
    );
  }
  const parsed = await readJsonBody(
    request,
    options.maxBodyBytes ?? 4 * 1024 * 1024,
  );
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new HttpError(400, "invalid_request", "Body must be an object.");
  }
  const { provider, body } = parsed as { provider?: unknown; body?: unknown };
  if (!isProvider(provider)) {
    throw new HttpError(
      400,
      "provider_not_allowed",
      "Provider must be one of: openrouter, openai, anthropic, google.",
    );
  }
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    throw new HttpError(400, "invalid_request", "body must be an object.");
  }

  const spec = BYOM_PROVIDERS[provider];
  const upstreamHeaders: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: request.headers.get("accept") ?? "application/json",
  };
  if (spec.auth === "bearer") {
    upstreamHeaders.Authorization = `Bearer ${apiKey}`;
  } else {
    upstreamHeaders["x-api-key"] = apiKey;
    upstreamHeaders["anthropic-version"] = "2023-06-01";
  }

  const signals: AbortSignal[] = [
    AbortSignal.timeout(options.upstreamTimeoutMs ?? 120_000),
  ];
  if (request.signal) signals.push(request.signal);

  let upstream: Response;
  try {
    upstream = await fetchImpl(spec.url, {
      method: "POST",
      headers: upstreamHeaders,
      body: JSON.stringify(body),
      redirect: "error",
      signal: AbortSignal.any(signals),
    });
  } catch {
    options.logger?.({ kind: "byom", provider, status: 502 });
    throw new HttpError(
      502,
      "upstream_unreachable",
      "The model provider could not be reached.",
    );
  }

  const status =
    upstream.status >= 200 && upstream.status < 500 ? upstream.status : 502;
  options.logger?.({ kind: "byom", provider, status });
  const headers = securityHeaders(request, options);
  headers.set(
    "Content-Type",
    upstream.headers.get("content-type") ?? "application/json",
  );
  return new Response(upstream.body, { status, headers });
}
