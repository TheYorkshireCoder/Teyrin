import { createHash, randomBytes, randomUUID } from "node:crypto";

import { startLoopbackOAuthReceiver } from "./oauth-callback.js";

const AUTHORISE_ORIGIN = "https://mcp.notion.com";
const AUTHORISE_PATH = "/authorize";
const TOKEN_PATH = "/token";
const REGISTER_PATH = "/register";
const CALLBACK_PATH = "/notion/callback" as const;
const MAX_TOKEN_BYTES = 64 * 1024;
const DEFAULT_TIMEOUT_MS = 5 * 60 * 1_000;

export interface NotionAuthorisationResult {
  readonly accessToken: string;
  /**
   * The workspace the user picked in Notion's own consent screen.
   *
   * Carried out of the exchange so connecting does not have to ask for a page
   * root first: the token already sees exactly what was selected there.
   */
  readonly workspaceId?: string;
  readonly workspaceName?: string;
}

export interface NotionOAuthOptions {
  /** Optional. Omit to register dynamically, which is the normal path. */
  readonly clientId?: string;
  readonly fetchImplementation?: typeof fetch;
  /** Opens the system browser. Injected so the flow is testable. */
  readonly openExternal: (url: string) => Promise<void>;
  readonly timeoutMs?: number;
}

/**
 * Public-client authorisation-code flow with PKCE for Notion's hosted MCP.
 *
 * Public because a desktop application cannot keep a client secret: anything
 * shipped in the package is readable by whoever has the package. PKCE is what
 * makes that safe, so the verifier never leaves this process and the
 * authorisation code alone is useless to anyone who intercepts it.
 *
 * The redirect lands on a loopback listener bound to 127.0.0.1 on an ephemeral
 * port, which exists only for the duration of the flow.
 */
export async function authoriseNotion(
  options: NotionOAuthOptions,
): Promise<NotionAuthorisationResult> {
  const fetchImplementation = options.fetchImplementation ?? fetch;
  const timeoutMs = boundedTimeout(options.timeoutMs ?? DEFAULT_TIMEOUT_MS);

  const verifier = base64Url(randomBytes(32));
  const challenge = base64Url(
    createHash("sha256").update(verifier, "utf8").digest(),
  );
  const state = randomUUID();

  let registeredClientId = "";
  let settle: (value: NotionAuthorisationResult) => void = () => undefined;
  let fail: (error: Error) => void = () => undefined;
  const completed = new Promise<NotionAuthorisationResult>(
    (resolve, reject) => {
      settle = resolve;
      fail = reject;
    },
  );
  // The browser can call back before `openExternal` has even returned, so this
  // promise may settle while nothing is awaiting it yet. Attaching an inert
  // handler now keeps an early failure from surfacing as an unhandled
  // rejection; the real result is still awaited below.
  completed.catch(() => undefined);

  const receiver = await startLoopbackOAuthReceiver({
    host: "127.0.0.1",
    isExpectedTerminalState: (candidate) => candidate === state,
    onStateMismatch: () =>
      fail(new Error("Notion authorisation state did not match.")),
    onCallback: async (input) => {
      try {
        if (input.state !== state) {
          throw new Error("Notion authorisation state did not match.");
        }
        settle(
          await exchange({
            code: input.code,
            clientId: registeredClientId,
            fetchImplementation,
            redirectUri: receiverRedirectUri(),
            verifier,
          }),
        );
      } catch (error) {
        fail(
          error instanceof Error ? error : new Error("Notion exchange failed."),
        );
      }
    },
    path: CALLBACK_PATH,
    port: 0,
  });

  function receiverRedirectUri(): string {
    return receiver.redirectUri;
  }

  const timer = setTimeout(() => {
    fail(new Error("Notion authorisation timed out."));
  }, timeoutMs);

  try {
    // Notion's authorisation server offers dynamic client registration and
    // accepts public clients, so Teyrin registers itself rather than asking
    // anyone to create an integration by hand. Registration happens per flow
    // because the loopback redirect binds an ephemeral port, and a client
    // record is only valid for the exact redirect URI it was registered with.
    registeredClientId =
      options.clientId === undefined
        ? await registerClient({
            fetchImplementation,
            redirectUri: receiver.redirectUri,
          })
        : boundedClientId(options.clientId);
    const clientId = registeredClientId;
    const authorise = new URL(AUTHORISE_PATH, AUTHORISE_ORIGIN);
    authorise.searchParams.set("client_id", clientId);
    authorise.searchParams.set("code_challenge", challenge);
    authorise.searchParams.set("code_challenge_method", "S256");
    authorise.searchParams.set("redirect_uri", receiver.redirectUri);
    authorise.searchParams.set("response_type", "code");
    authorise.searchParams.set("state", state);
    if (authorise.origin !== AUTHORISE_ORIGIN) {
      throw new Error("Notion authorisation URL escaped its approved origin.");
    }
    await options.openExternal(authorise.toString());
    return await completed;
  } finally {
    clearTimeout(timer);
    receiver.close();
  }
}

/**
 * Registers Teyrin as a public OAuth client (RFC 7591).
 *
 * `token_endpoint_auth_method: "none"` states plainly that this client holds no
 * secret, which is the honest description of a desktop application: anything
 * shipped in the package is readable by whoever has the package. PKCE carries
 * the proof instead.
 */
async function registerClient(input: {
  readonly fetchImplementation: typeof fetch;
  readonly redirectUri: string;
}): Promise<string> {
  const url = new URL(REGISTER_PATH, AUTHORISE_ORIGIN);
  if (url.origin !== AUTHORISE_ORIGIN) {
    throw new Error("Notion registration URL escaped its approved origin.");
  }
  const response = await input.fetchImplementation(url.toString(), {
    body: JSON.stringify({
      application_type: "native",
      client_name: "Teyrin",
      grant_types: ["authorization_code", "refresh_token"],
      redirect_uris: [input.redirectUri],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    }),
    headers: { accept: "application/json", "content-type": "application/json" },
    method: "POST",
    redirect: "manual",
  });
  if (!response.ok) {
    throw new Error("Notion refused Teyrin's client registration.");
  }
  const body = await response.text();
  if (Buffer.byteLength(body, "utf8") > MAX_TOKEN_BYTES) {
    throw new Error("Notion registration response exceeds its permitted size.");
  }
  let value: unknown;
  try {
    value = JSON.parse(body);
  } catch {
    throw new Error("Notion returned an unreadable registration response.");
  }
  const clientId =
    value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)["client_id"]
      : undefined;
  if (typeof clientId !== "string") {
    throw new Error("Notion registration returned no client identifier.");
  }
  return boundedClientId(clientId);
}

async function exchange(input: {
  readonly clientId: string;
  readonly code: string;
  readonly fetchImplementation: typeof fetch;
  readonly redirectUri: string;
  readonly verifier: string;
}): Promise<NotionAuthorisationResult> {
  const url = new URL(TOKEN_PATH, AUTHORISE_ORIGIN);
  if (url.origin !== AUTHORISE_ORIGIN) {
    throw new Error("Notion token URL escaped its approved origin.");
  }
  const response = await input.fetchImplementation(url.toString(), {
    body: new URLSearchParams({
      client_id: input.clientId,
      code: input.code,
      code_verifier: input.verifier,
      grant_type: "authorization_code",
      redirect_uri: input.redirectUri,
    }).toString(),
    headers: {
      accept: "application/json",
      "content-type": "application/x-www-form-urlencoded",
    },
    method: "POST",
    redirect: "manual",
  });
  if (!response.ok) {
    throw new Error("Notion refused the authorisation code.");
  }
  const body = await response.text();
  if (Buffer.byteLength(body, "utf8") > MAX_TOKEN_BYTES) {
    throw new Error("Notion token response exceeds its permitted size.");
  }
  let value: unknown;
  try {
    value = JSON.parse(body);
  } catch {
    throw new Error("Notion returned an unreadable token response.");
  }
  const record =
    value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {};
  const token = record["access_token"];
  if (
    typeof token !== "string" ||
    token.length < 8 ||
    token.length > 4_096 ||
    /\s/u.test(token)
  ) {
    throw new Error("Notion returned an unusable access token.");
  }
  return {
    accessToken: token,
    workspaceId: boundedField(record["workspace_id"], 128),
    workspaceName: boundedField(record["workspace_name"], 240),
  };
}

/** Provider-supplied display text, bounded and stripped of control characters. */
function boundedField(value: unknown, limit: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > limit || /\p{C}/u.test(trimmed)) {
    return undefined;
  }
  return trimmed;
}

function base64Url(value: Buffer): string {
  return value
    .toString("base64")
    .replace(/\+/gu, "-")
    .replace(/\//gu, "_")
    .replace(/=+$/u, "");
}

function boundedClientId(value: string): string {
  if (!/^[A-Za-z0-9._:-]{1,256}$/u.test(value)) {
    throw new TypeError("Notion client id is invalid.");
  }
  return value;
}

function boundedTimeout(value: number): number {
  if (
    !Number.isSafeInteger(value) ||
    value < 1_000 ||
    value > 15 * 60 * 1_000
  ) {
    throw new TypeError("Notion authorisation timeout is invalid.");
  }
  return value;
}
