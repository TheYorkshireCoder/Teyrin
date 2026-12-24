import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { hashInviteToken } from "@teyrin/collab-protocol";
import {
  createCollabRelay,
  startCollabRelayServer,
  type CollabRelay,
  type CollabRelayOptions,
  type RelayLogRecord,
} from "./index.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

const BASE = "https://relay.test";
const disposables: CollabRelay[] = [];

afterEach(() => {
  for (const relay of disposables.splice(0)) relay.dispose();
});

function makeRelay(options: CollabRelayOptions = {}): CollabRelay {
  const relay = createCollabRelay(options);
  disposables.push(relay);
  return relay;
}

interface CallOptions {
  token?: string;
  body?: unknown;
  headers?: Record<string, string>;
}

async function call(
  relay: CollabRelay,
  method: string,
  path: string,
  options: CallOptions = {},
): Promise<{ status: number; json: Json; response: Response }> {
  const headers: Record<string, string> = { ...options.headers };
  if (options.token) headers.authorization = `Bearer ${options.token}`;
  const init: RequestInit = { method, headers };
  if (options.body !== undefined) {
    headers["content-type"] = "application/json";
    init.body = JSON.stringify(options.body);
  }
  const response = await relay.fetch(new Request(`${BASE}${path}`, init));
  const raw = await response.text();
  return {
    status: response.status,
    json: raw ? JSON.parse(raw) : undefined,
    response,
  };
}

async function setup(relay: CollabRelay, hostingMode = "hybrid") {
  const created = await call(relay, "POST", "/api/rooms", {
    body: { name: "Demo", hostDisplayName: "Owner", hostingMode },
  });
  assert.equal(created.status, 201);
  return {
    roomId: created.json.roomId as string,
    hostToken: created.json.hostToken as string,
  };
}

async function invite(
  relay: CollabRelay,
  room: { roomId: string; hostToken: string },
  role: string,
  displayName: string,
) {
  const minted = await call(
    relay,
    "POST",
    `/api/rooms/${room.roomId}/invites`,
    {
      token: room.hostToken,
      body: { role },
    },
  );
  assert.equal(minted.status, 201);
  const joined = await call(relay, "POST", "/api/invites/join", {
    body: { inviteToken: minted.json.inviteToken, displayName },
  });
  assert.equal(joined.status, 200);
  return {
    inviteId: minted.json.inviteId as string,
    inviteToken: minted.json.inviteToken as string,
    sessionToken: joined.json.sessionToken as string,
    memberId: joined.json.member.id as string,
  };
}

const message = (text: string) => ({
  classification: "internal",
  payload: { type: "message.posted", messageId: `m-${text}`, text },
});

test("room sync keeps working 24/7 while the host PC is offline", async () => {
  const relay = makeRelay();
  const room = await setup(relay);
  const editor = await invite(relay, room, "editor", "Alex");
  const viewer = await invite(relay, room, "viewer", "Sam");

  const hostPost = await call(
    relay,
    "POST",
    `/api/rooms/${room.roomId}/events`,
    {
      token: room.hostToken,
      body: message("hello from host"),
    },
  );
  assert.equal(hostPost.status, 201);

  const offline = await call(
    relay,
    "POST",
    `/api/rooms/${room.roomId}/host-status`,
    { token: room.hostToken, body: { status: "offline" } },
  );
  assert.equal(offline.status, 200);

  // Host PC is now offline; the editor keeps chatting, sharing files and artifacts.
  const post = await call(relay, "POST", `/api/rooms/${room.roomId}/events`, {
    token: editor.sessionToken,
    body: {
      ...message("guest message while host is offline"),
      modelLabel: "my-model",
      costUsd: 0.002,
    },
  });
  assert.equal(post.status, 201);
  assert.equal(post.json.event.author.displayName, "Alex");
  assert.equal(post.json.event.author.kind, "collaborator");
  assert.equal(post.json.event.author.modelLabel, "my-model");

  const file = await call(relay, "POST", `/api/rooms/${room.roomId}/events`, {
    token: editor.sessionToken,
    body: {
      classification: "public",
      payload: {
        type: "file.shared",
        fileId: "f1",
        path: "notes.md",
        mediaType: "text/markdown",
        sizeBytes: 5,
        sha256: "a".repeat(64),
        text: "hello",
      },
    },
  });
  assert.equal(file.status, 201);
  const artifact = await call(
    relay,
    "POST",
    `/api/rooms/${room.roomId}/events`,
    {
      token: editor.sessionToken,
      body: {
        classification: "internal",
        payload: {
          type: "artifact.shared",
          artifactId: "a1",
          title: "Plan",
          kind: "markdown",
          content: "# Plan",
        },
      },
    },
  );
  assert.equal(artifact.status, 201);

  // A viewer who was away catches up from the last seq they saw.
  const sync = await call(
    relay,
    "GET",
    `/api/rooms/${room.roomId}/sync?sinceSeq=1`,
    {
      token: viewer.sessionToken,
    },
  );
  assert.equal(sync.status, 200);
  assert.equal(sync.json.hostStatus, "offline");
  assert.deepEqual(
    sync.json.events.map((e: { seq: number }) => e.seq),
    [2, 3, 4, 5],
  );
  assert.equal(sync.json.latestSeq, 5);
  assert.equal(sync.json.hasMore, false);
});

test("SSE streams live events and replays missed ones", async () => {
  const relay = makeRelay();
  const room = await setup(relay, "cloud");
  const viewer = await invite(relay, room, "viewer", "Sam");
  await call(relay, "POST", `/api/rooms/${room.roomId}/events`, {
    token: room.hostToken,
    body: message("before"),
  });

  const response = await relay.fetch(
    new Request(`${BASE}/api/rooms/${room.roomId}/events?sinceSeq=0`, {
      headers: { authorization: `Bearer ${viewer.sessionToken}` },
    }),
  );
  assert.equal(response.status, 200);
  assert.match(
    response.headers.get("content-type") ?? "",
    /text\/event-stream/,
  );
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let seen = "";
  const readUntil = async (needle: string) => {
    while (!seen.includes(needle)) {
      const { value, done } = await reader.read();
      assert.equal(done, false, "stream ended early");
      seen += decoder.decode(value);
    }
  };
  await readUntil('"text":"before"');
  await call(relay, "POST", `/api/rooms/${room.roomId}/events`, {
    token: room.hostToken,
    body: message("live"),
  });
  await readUntil('"text":"live"');
  assert.match(seen, /id: 2\nevent: sync/);
  await reader.cancel();
});

test("revoking an invite fails the guest closed with 401 immediately", async () => {
  const relay = makeRelay();
  const room = await setup(relay);
  const guest = await invite(relay, room, "editor", "Alex");
  const other = await invite(relay, room, "editor", "Other");

  const stream = await relay.fetch(
    new Request(`${BASE}/api/rooms/${room.roomId}/events`, {
      headers: { authorization: `Bearer ${guest.sessionToken}` },
    }),
  );
  const reader = stream.body!.getReader();
  await reader.read();

  const ok = await call(relay, "GET", `/api/rooms/${room.roomId}/sync`, {
    token: guest.sessionToken,
  });
  assert.equal(ok.status, 200);

  const revoked = await call(
    relay,
    "POST",
    `/api/rooms/${room.roomId}/invites/${guest.inviteId}/revoke`,
    { token: room.hostToken },
  );
  assert.equal(revoked.status, 200);

  for (const [method, path, body] of [
    ["GET", `/api/rooms/${room.roomId}/sync`, undefined],
    ["GET", `/api/rooms/${room.roomId}/events`, undefined],
    ["POST", `/api/rooms/${room.roomId}/events`, message("nope")],
  ] as const) {
    const denied = await call(relay, method, path, {
      token: guest.sessionToken,
      body,
    });
    assert.equal(denied.status, 401, `${method} ${path}`);
  }
  const rejoin = await call(relay, "POST", "/api/invites/join", {
    body: { inviteToken: guest.inviteToken, displayName: "Alex again" },
  });
  assert.equal(rejoin.status, 401);

  // The live stream the guest had open was closed by the revoke.
  const drain = await reader.read();
  assert.equal(drain.done, true);

  // Other guests are unaffected.
  const still = await call(relay, "GET", `/api/rooms/${room.roomId}/sync`, {
    token: other.sessionToken,
  });
  assert.equal(still.status, 200);
});

test("expired invites and unknown tokens fail closed", async () => {
  let clock = Date.parse("2026-11-27T00:00:00Z");
  const relay = makeRelay({ now: () => clock });
  const room = await setup(relay);
  const minted = await call(
    relay,
    "POST",
    `/api/rooms/${room.roomId}/invites`,
    {
      token: room.hostToken,
      body: { role: "viewer", expiresInSeconds: 3600 },
    },
  );
  const joined = await call(relay, "POST", "/api/invites/join", {
    body: { inviteToken: minted.json.inviteToken, displayName: "Sam" },
  });
  assert.equal(joined.status, 200);
  clock += 3601 * 1000;
  const expired = await call(relay, "GET", `/api/rooms/${room.roomId}/sync`, {
    token: joined.json.sessionToken,
  });
  assert.equal(expired.status, 401);
  const rejoin = await call(relay, "POST", "/api/invites/join", {
    body: { inviteToken: minted.json.inviteToken, displayName: "Sam" },
  });
  assert.equal(rejoin.status, 401);
  // The stored hash is not itself a credential.
  const hashJoin = await call(relay, "POST", "/api/invites/join", {
    body: {
      inviteToken: hashInviteToken(minted.json.inviteToken),
      displayName: "Sam",
    },
  });
  assert.equal(hashJoin.status, 401);
  const none = await call(relay, "GET", `/api/rooms/${room.roomId}/sync`);
  assert.equal(none.status, 401);
  const bad = await call(relay, "GET", `/api/rooms/${room.roomId}/sync`, {
    token: "tys_made_up",
  });
  assert.equal(bad.status, 401);
});

test("session tokens only work in their own room", async () => {
  const relay = makeRelay();
  const a = await setup(relay);
  const b = await setup(relay);
  const guest = await invite(relay, a, "editor", "Alex");
  const cross = await call(relay, "GET", `/api/rooms/${b.roomId}/sync`, {
    token: guest.sessionToken,
  });
  assert.equal(cross.status, 401);
  const crossHost = await call(
    relay,
    "POST",
    `/api/rooms/${b.roomId}/invites`,
    {
      token: a.hostToken,
      body: { role: "viewer" },
    },
  );
  assert.equal(crossHost.status, 401);
});

test("viewers cannot write and guests cannot use host-only actions", async () => {
  const relay = makeRelay();
  const room = await setup(relay);
  const viewer = await invite(relay, room, "viewer", "Sam");
  const editor = await invite(relay, room, "editor", "Alex");
  const trusted = await invite(relay, room, "trusted_collaborator", "Pat");

  const denied = await call(relay, "POST", `/api/rooms/${room.roomId}/events`, {
    token: viewer.sessionToken,
    body: message("viewer write"),
  });
  assert.equal(denied.status, 403);

  for (const guest of [viewer, editor, trusted]) {
    const status = await call(
      relay,
      "POST",
      `/api/rooms/${room.roomId}/host-status`,
      { token: guest.sessionToken, body: { status: "online" } },
    );
    assert.equal(status.status, 403);
    const inv = await call(relay, "POST", `/api/rooms/${room.roomId}/invites`, {
      token: guest.sessionToken,
      body: { role: "editor" },
    });
    assert.equal(inv.status, 403);
    const revoke = await call(
      relay,
      "POST",
      `/api/rooms/${room.roomId}/invites/${editor.inviteId}/revoke`,
      { token: guest.sessionToken },
    );
    assert.equal(revoke.status, 403);
  }

  // Even a trusted collaborator cannot approve proposals or fake host status.
  for (const payload of [
    { type: "proposal.resolved", proposalId: "p1", status: "approved" },
    { type: "host.status_changed", status: "online" },
  ]) {
    const res = await call(relay, "POST", `/api/rooms/${room.roomId}/events`, {
      token: trusted.sessionToken,
      body: { classification: "internal", payload },
    });
    assert.equal(res.status, 403, payload.type);
  }

  const proposal = (actorId: string, status = "pending") => ({
    classification: "internal",
    payload: {
      type: "proposal.created",
      proposal: {
        version: 1,
        id: "p1",
        roomId: room.roomId,
        idempotencyKey: "idem-1",
        payloadDigest: "b".repeat(64),
        actor: {
          id: actorId,
          displayName: "Alex",
          kind: "collaborator",
          role: "editor",
        },
        actionKind: "git.push",
        target: "teyrin/demo#collab/x",
        preview: { kind: "command", text: "git push origin collab/x" },
        status,
        createdAt: "2026-11-27T00:00:00.000Z",
      },
    },
  });
  const spoofed = await call(
    relay,
    "POST",
    `/api/rooms/${room.roomId}/events`,
    {
      token: editor.sessionToken,
      body: proposal(trusted.memberId),
    },
  );
  assert.equal(spoofed.status, 403);
  const preApproved = await call(
    relay,
    "POST",
    `/api/rooms/${room.roomId}/events`,
    {
      token: editor.sessionToken,
      body: proposal(editor.memberId, "approved"),
    },
  );
  assert.equal(preApproved.status, 403);
  const legit = await call(relay, "POST", `/api/rooms/${room.roomId}/events`, {
    token: editor.sessionToken,
    body: proposal(editor.memberId),
  });
  assert.equal(legit.status, 201);

  const resolved = await call(
    relay,
    "POST",
    `/api/rooms/${room.roomId}/events`,
    {
      token: room.hostToken,
      body: {
        classification: "internal",
        payload: {
          type: "proposal.resolved",
          proposalId: "p1",
          status: "approved",
        },
      },
    },
  );
  assert.equal(resolved.status, 201);
});

test("restricted and private content is refused with 403", async () => {
  const relay = makeRelay();
  const room = await setup(relay);
  const editor = await invite(relay, room, "editor", "Alex");
  for (const token of [editor.sessionToken, room.hostToken]) {
    for (const classification of ["restricted", "confidential", "private"]) {
      const res = await call(
        relay,
        "POST",
        `/api/rooms/${room.roomId}/events`,
        {
          token,
          body: { ...message("secret"), classification },
        },
      );
      assert.equal(res.status, 403, classification);
      assert.equal(res.json.error.code, "classification_blocked");
    }
  }
  const missing = await call(
    relay,
    "POST",
    `/api/rooms/${room.roomId}/events`,
    {
      token: editor.sessionToken,
      body: { payload: message("x").payload },
    },
  );
  assert.equal(missing.status, 400);
  const sync = await call(relay, "GET", `/api/rooms/${room.roomId}/sync`, {
    token: editor.sessionToken,
  });
  assert.equal(sync.json.latestSeq, 0);
});

test("malformed input is rejected cleanly", async () => {
  const relay = makeRelay({ maxBodyBytes: 1000 });
  const room = await setup(relay);
  const bad = await call(relay, "POST", `/api/rooms/${room.roomId}/events`, {
    token: room.hostToken,
    body: { classification: "internal", payload: { type: "gmail.read" } },
  });
  assert.equal(bad.status, 400);
  const unprotected = await call(relay, "POST", "/api/rooms", {
    body: {
      name: "Bad",
      grants: { personalConnectorsAllowed: true },
    },
  });
  assert.equal(unprotected.status, 400);
  const huge = await call(relay, "POST", `/api/rooms/${room.roomId}/events`, {
    token: room.hostToken,
    body: message("x".repeat(5000)),
  });
  assert.equal(huge.status, 413);
  const unknown = await call(relay, "GET", "/api/nothing");
  assert.equal(unknown.status, 404);
  const grants = await call(relay, "POST", "/api/rooms", {
    body: {
      name: "Good",
      grants: {
        github: {
          repository: "teyrin/demo",
          allowedBranchGlobs: ["collab/*"],
          protectDefaultBranch: true,
        },
        personalConnectorsAllowed: false,
      },
    },
  });
  assert.equal(grants.status, 201);
  assert.equal(grants.json.room.grants.github.repository, "teyrin/demo");
});

test("room creation can require an admin key", async () => {
  const relay = makeRelay({ roomCreationKey: "admin-secret" });
  const denied = await call(relay, "POST", "/api/rooms", {
    body: { name: "X" },
  });
  assert.equal(denied.status, 401);
  const ok = await call(relay, "POST", "/api/rooms", {
    body: { name: "X" },
    headers: { "x-relay-admin-key": "admin-secret" },
  });
  assert.equal(ok.status, 201);
});

test("responses carry strict CSP and CORS headers", async () => {
  const relay = makeRelay({ allowedOrigins: ["https://guest.example"] });
  const allowed = await call(relay, "OPTIONS", "/api/byom/chat", {
    headers: { origin: "https://guest.example" },
  });
  assert.equal(allowed.status, 204);
  assert.equal(
    allowed.response.headers.get("access-control-allow-origin"),
    "https://guest.example",
  );
  assert.match(
    allowed.response.headers.get("access-control-allow-headers") ?? "",
    /X-Guest-Api-Key/i,
  );
  assert.match(
    allowed.response.headers.get("content-security-policy") ?? "",
    /default-src 'none'/,
  );
  assert.equal(
    allowed.response.headers.get("x-content-type-options"),
    "nosniff",
  );
  const denied = await call(relay, "OPTIONS", "/api/byom/chat", {
    headers: { origin: "https://evil.example" },
  });
  assert.equal(
    denied.response.headers.get("access-control-allow-origin"),
    null,
  );
});

// --- BYOM proxy ----------------------------------------------------------------

const GUEST_KEY = "sk-guest-ephemeral-0123456789";

function spyOutput() {
  const captured: string[] = [];
  const names = ["log", "info", "warn", "error", "debug"] as const;
  const originals = names.map((name) => console[name]);
  for (const name of names) {
    console[name] = (...args: unknown[]) => {
      captured.push(args.map(String).join(" "));
    };
  }
  const stdout = process.stdout.write.bind(process.stdout);
  return {
    captured,
    restore() {
      names.forEach((name, i) => {
        console[name] = originals[i] as never;
      });
      process.stdout.write = stdout;
    },
  };
}

test("BYOM proxy forwards the guest key once and never stores or logs it", async () => {
  const upstreamCalls: { url: string; init: RequestInit }[] = [];
  const logs: RelayLogRecord[] = [];
  const relay = makeRelay({
    logger: (record) => logs.push(record),
    fetchImpl: (async (url: string, init: RequestInit) => {
      upstreamCalls.push({ url, init });
      return new Response(JSON.stringify({ choices: [{ text: "pong" }] }), {
        status: 200,
        headers: { "content-type": "application/json", "set-cookie": "a=b" },
      });
    }) as unknown as typeof fetch,
  });
  const room = await setup(relay);
  const viewer = await invite(relay, room, "viewer", "Sam");
  const spy = spyOutput();
  let result;
  try {
    result = await call(relay, "POST", "/api/byom/chat", {
      token: viewer.sessionToken,
      headers: {
        "x-guest-api-key": GUEST_KEY,
        origin: "https://guest.example",
      },
      body: {
        provider: "openrouter",
        body: { model: "m", messages: [{ role: "user", content: "ping" }] },
      },
    });
  } finally {
    spy.restore();
  }
  assert.equal(result.status, 200);
  assert.deepEqual(result.json, { choices: [{ text: "pong" }] });
  assert.equal(upstreamCalls.length, 1);
  assert.equal(
    upstreamCalls[0]?.url,
    "https://openrouter.ai/api/v1/chat/completions",
  );
  const sent = upstreamCalls[0]?.init.headers as Record<string, string>;
  assert.equal(sent.Authorization, `Bearer ${GUEST_KEY}`);
  assert.equal(upstreamCalls[0]?.init.redirect, "error");
  // The relay session token never goes upstream.
  assert.ok(!JSON.stringify(upstreamCalls[0]).includes(viewer.sessionToken));

  // The key appears nowhere in the response, logs, console output or room state.
  assert.ok(!JSON.stringify([...result.response.headers]).includes(GUEST_KEY));
  assert.equal(result.response.headers.get("set-cookie"), null);
  assert.ok(!JSON.stringify(logs).includes(GUEST_KEY));
  assert.deepEqual(logs, [
    { kind: "byom", provider: "openrouter", status: 200 },
  ]);
  assert.ok(!spy.captured.join("\n").includes(GUEST_KEY));
  const sync = await call(relay, "GET", `/api/rooms/${room.roomId}/sync`, {
    token: viewer.sessionToken,
  });
  assert.ok(!JSON.stringify(sync.json).includes(GUEST_KEY));
  assert.match(
    result.response.headers.get("content-security-policy") ?? "",
    /default-src 'none'/,
  );
  assert.equal(result.response.headers.get("access-control-allow-origin"), "*");
});

test("BYOM proxy handles each allowlisted provider and refuses others", async () => {
  const urls: string[] = [];
  const headersSeen: Record<string, string>[] = [];
  const relay = makeRelay({
    fetchImpl: (async (url: string, init: RequestInit) => {
      urls.push(url);
      headersSeen.push(init.headers as Record<string, string>);
      return new Response("{}", { status: 200 });
    }) as unknown as typeof fetch,
  });
  const room = await setup(relay);
  const post = (provider: unknown, key: string | null = GUEST_KEY) =>
    call(relay, "POST", "/api/byom/chat", {
      token: room.hostToken,
      headers: key ? { "x-guest-api-key": key } : {},
      body: { provider, body: { model: "m" } },
    });

  for (const provider of ["openrouter", "openai", "anthropic", "google"]) {
    assert.equal((await post(provider)).status, 200, provider);
  }
  assert.deepEqual(urls, [
    "https://openrouter.ai/api/v1/chat/completions",
    "https://api.openai.com/v1/chat/completions",
    "https://api.anthropic.com/v1/messages",
    "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions",
  ]);
  assert.equal(headersSeen[2]?.["x-api-key"], GUEST_KEY);
  assert.equal(headersSeen[2]?.Authorization, undefined);

  const before = urls.length;
  for (const provider of [
    "evil",
    "http://169.254.169.254",
    "__proto__",
    "",
    5,
  ]) {
    assert.equal((await post(provider)).status, 400, String(provider));
  }
  assert.equal((await post("openai", null)).status, 400);
  assert.equal(urls.length, before, "no upstream call for refused requests");
});

test("BYOM proxy requires a live room session", async () => {
  let called = 0;
  const relay = makeRelay({
    fetchImpl: (async () => {
      called += 1;
      return new Response("{}");
    }) as unknown as typeof fetch,
  });
  const room = await setup(relay);
  const guest = await invite(relay, room, "viewer", "Sam");
  const request = (token?: string) =>
    call(relay, "POST", "/api/byom/chat", {
      ...(token ? { token } : {}),
      headers: { "x-guest-api-key": GUEST_KEY },
      body: { provider: "openai", body: { model: "m" } },
    });
  assert.equal((await request()).status, 401);
  assert.equal((await request("tys_unknown")).status, 401);
  assert.equal((await request(guest.sessionToken)).status, 200);
  await call(
    relay,
    "POST",
    `/api/rooms/${room.roomId}/invites/${guest.inviteId}/revoke`,
    { token: room.hostToken },
  );
  assert.equal((await request(guest.sessionToken)).status, 401);
  assert.equal(called, 1);
});

test("BYOM proxy reports upstream failure without leaking the key", async () => {
  const relay = makeRelay({
    fetchImpl: (async () => {
      throw new Error(`connect failed for key ${GUEST_KEY}`);
    }) as unknown as typeof fetch,
  });
  const room = await setup(relay);
  const res = await call(relay, "POST", "/api/byom/chat", {
    token: room.hostToken,
    headers: { "x-guest-api-key": GUEST_KEY },
    body: { provider: "openai", body: { model: "m" } },
  });
  assert.equal(res.status, 502);
  assert.ok(!JSON.stringify(res.json).includes(GUEST_KEY));
});

// --- Real HTTP server ---------------------------------------------------------

test("the Node server works over real HTTP, including live SSE and revoke", async (t) => {
  let server: Awaited<ReturnType<typeof startCollabRelayServer>>;
  try {
    server = await startCollabRelayServer({ port: 0 });
  } catch (error: unknown) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === "EPERM" || code === "EACCES") {
      t.skip("Offline kernel sandbox forbids loopback TCP listeners (EPERM).");
      return;
    }
    throw error;
  }
  try {
    const api = async (
      method: string,
      path: string,
      token?: string,
      body?: unknown,
    ) => {
      const res = await fetch(`${server.url}${path}`, {
        method,
        headers: {
          ...(token ? { authorization: `Bearer ${token}` } : {}),
          ...(body ? { "content-type": "application/json" } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      return { status: res.status, json: (await res.json()) as Json };
    };
    const created = await api("POST", "/api/rooms", undefined, {
      name: "HTTP",
    });
    const { roomId, hostToken } = created.json;
    const minted = await api(
      "POST",
      `/api/rooms/${roomId}/invites`,
      hostToken,
      {
        role: "editor",
      },
    );
    const joined = await api("POST", "/api/invites/join", undefined, {
      inviteToken: minted.json.inviteToken,
      displayName: "Alex",
    });
    const guestToken = joined.json.sessionToken as string;

    const live = await fetch(`${server.url}/api/rooms/${roomId}/events`, {
      headers: { authorization: `Bearer ${guestToken}` },
    });
    assert.equal(live.status, 200);
    const reader = live.body!.getReader();
    const decoder = new TextDecoder();
    let seen = "";
    const readUntil = async (needle: string) => {
      while (!seen.includes(needle)) {
        const { value, done } = await reader.read();
        assert.equal(done, false);
        seen += decoder.decode(value);
      }
    };
    await readUntil("connected");
    await api(
      "POST",
      `/api/rooms/${roomId}/events`,
      hostToken,
      message("over the wire"),
    );
    await readUntil("over the wire");
    await api(
      "POST",
      `/api/rooms/${roomId}/invites/${minted.json.inviteId}/revoke`,
      hostToken,
    );
    const end = await reader.read();
    assert.equal(end.done, true);
    const denied = await api("GET", `/api/rooms/${roomId}/sync`, guestToken);
    assert.equal(denied.status, 401);
  } finally {
    await server.close();
  }
});

test("the relay caps rooms, history, open streams and invites", async () => {
  const relay = makeRelay({
    maxRooms: 1,
    maxEventsPerRoom: 2,
    maxStreamsPerRoom: 1,
    maxInvitesPerRoom: 1,
  });
  const room = await setup(relay);
  const second = await call(relay, "POST", "/api/rooms", {
    body: { name: "Another", hostDisplayName: "Owner" },
  });
  assert.equal(second.status, 503);
  assert.match(JSON.stringify(second.json), /relay_full/u);

  const statuses: number[] = [];
  for (const text of ["a", "b", "c", "d"]) {
    const posted = await call(
      relay,
      "POST",
      `/api/rooms/${room.roomId}/events`,
      { token: room.hostToken, body: message(text) },
    );
    statuses.push(posted.status);
  }
  assert.equal(statuses.at(-1), 507);

  const first = await relay.fetch(
    new Request(`${BASE}/api/rooms/${room.roomId}/events`, {
      headers: { authorization: `Bearer ${room.hostToken}` },
    }),
  );
  assert.equal(first.status, 200);
  const extra = await call(relay, "GET", `/api/rooms/${room.roomId}/events`, {
    token: room.hostToken,
  });
  assert.equal(extra.status, 429);
  await first.body?.cancel();

  const minted = await call(
    relay,
    "POST",
    `/api/rooms/${room.roomId}/invites`,
    { token: room.hostToken, body: { role: "viewer" } },
  );
  assert.equal(minted.status, 201);
  const tooMany = await call(
    relay,
    "POST",
    `/api/rooms/${room.roomId}/invites`,
    { token: room.hostToken, body: { role: "viewer" } },
  );
  assert.equal(tooMany.status, 429);
  await call(
    relay,
    "POST",
    `/api/rooms/${room.roomId}/invites/${minted.json.inviteId}/revoke`,
    { token: room.hostToken, body: {} },
  );
  const afterRevoke = await call(
    relay,
    "POST",
    `/api/rooms/${room.roomId}/invites`,
    { token: room.hostToken, body: { role: "viewer" } },
  );
  assert.equal(afterRevoke.status, 201, "a revoked invite frees its slot");
});
