import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { computeCollabPayloadDigest } from "@teyrin/collab-protocol";
import type {
  CollabApprovalProposalV1,
  CollabAuthorV1,
  CollabMemberV1,
  CollabRoleV1,
  CollabRoomV1,
  CollabSyncEventV1,
  CollabSyncPayloadV1,
} from "@teyrin/collab-protocol";

import {
  BYOM_NOTICE,
  BYOM_STORAGE_KEY,
  ByomDirectBlockedError,
  ByomKeyStore,
  ByomRelayUnavailableError,
  DIRECT_BLOCKED_MESSAGE,
  buildChatBody,
  buildRoomPrompt,
  extractDelta,
  resolveRoute,
  streamChat,
} from "./byom-client.js";
import type { ByomSettings } from "./byom-client.js";
import {
  BridgeUnsupportedError,
  CollabConnection,
  InviteParseError,
  KeyLeakError,
  SessionRevokedError,
  SessionStore,
  ViewerReadOnlyError,
  applySnapshot,
  buildCommandProposal,
  canPost,
  computePayloadDigest,
  computeStatusPill,
  createSseParser,
  emptyRoomState,
  fetchSnapshot,
  joinInvite,
  newMessagePayload,
  parseInviteInput,
  postHostTool,
  postRoomEvent,
  reduceEvent,
  stripInviteParams,
  TERMINAL_CHAR_CAP,
} from "./collab-client.js";
import type {
  GuestSession,
  RoomSnapshotV1,
  RoomState,
  StorageLike,
} from "./collab-client.js";
import {
  ConnectScreen,
  RoomView,
  inviteHasEndpoint,
  inviteNeedsRelayAddress,
} from "./App.js";
import {
  BYOM_DRAWER_TITLE_ID,
  ByomDrawer,
  describeByomRoute,
  handleModalKeyDown,
} from "./components/ByomDrawer.js";

// --- Fixtures ----------------------------------------------------------------

const ROOM_ID = "room_1";
const RELAY = "https://relay.example.com";
const SECRET_KEY = ["sk", "guest", "SECRET", "1234567890"].join("-");
const TEST_SESSION_VAL = ["tys", "session", "token", "value"].join("_");
const TEST_INVITE_VAL = ["tyi", "abcdefgh1234"].join("_");

const OWNER: CollabAuthorV1 = {
  id: "host_1",
  displayName: "Hana",
  kind: "owner",
  role: "trusted_collaborator",
};
const GUEST: CollabAuthorV1 = {
  id: "mem_1",
  displayName: "Gus",
  kind: "collaborator",
  role: "editor",
};

const ROOM: CollabRoomV1 = {
  version: 1,
  id: ROOM_ID,
  name: "Demo project",
  hostingMode: "hybrid",
  hostStatus: "online",
  owner: OWNER,
  createdAt: "2026-01-01T00:00:00.000Z",
};

function member(role: CollabRoleV1): CollabMemberV1 {
  return {
    id: "mem_1",
    displayName: "Gus",
    kind: "collaborator",
    role,
    joinedAt: "2026-01-01T00:00:00.000Z",
  };
}

function session(role: CollabRoleV1 = "editor"): GuestSession {
  return {
    relay: RELAY,
    roomId: ROOM_ID,
    sessionToken: TEST_SESSION_VAL,
    member: member(role),
    expiresAt: "2999-01-01T00:00:00.000Z",
  };
}

function event(
  seq: number,
  payload: CollabSyncPayloadV1,
  author: CollabAuthorV1 = OWNER,
): CollabSyncEventV1 {
  return {
    version: 1,
    seq,
    roomId: ROOM_ID,
    timestamp: "2026-01-01T00:00:00.000Z",
    author,
    classification: "internal",
    payload,
  };
}

function snapshot(
  events: CollabSyncEventV1[],
  overrides: Partial<RoomSnapshotV1> = {},
): RoomSnapshotV1 {
  return {
    room: ROOM,
    members: [member("editor")],
    latestSeq: events.at(-1)?.seq ?? 0,
    hostStatus: "online",
    events,
    hasMore: false,
    ...overrides,
  };
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function sseResponse(chunks: string[]): Response {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
  return new Response(body, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

function memoryStorage(): StorageLike & { dump(): string } {
  const map = new Map<string, string>();
  return {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => void map.set(key, value),
    removeItem: (key) => void map.delete(key),
    dump: () => JSON.stringify([...map.entries()]),
  };
}

interface Call {
  readonly url: string;
  readonly init: RequestInit;
}

function recordingFetch(
  handler: (url: string, init: RequestInit) => Response | Promise<Response>,
): { fetchImpl: typeof fetch; calls: Call[] } {
  const calls: Call[] = [];
  const fetchImpl = (async (
    input: string | URL | Request,
    init?: RequestInit,
  ) => {
    const url = String(input);
    calls.push({ url, init: init ?? {} });
    return handler(url, init ?? {});
  }) as typeof fetch;
  return { fetchImpl, calls };
}

// --- Invite parsing ----------------------------------------------------------

test("parses a full invite link from the query string", () => {
  const link = parseInviteInput(
    "https://guest.example.com/app/?relay=https%3A%2F%2Frelay.example.com%2F&host=https%3A%2F%2Fpc.example.com&room=room_1&token=tyi_abcdefgh1234",
  );
  assert.deepEqual(link, {
    relay: "https://relay.example.com",
    host: "https://pc.example.com",
    room: "room_1",
    token: TEST_INVITE_VAL,
  });
});

test("parses invite details from the URL fragment and bare query text", () => {
  const fromHash = parseInviteInput(
    "https://guest.example.com/#relay=https://relay.example.com&token=tyi_abcdefgh1234",
  );
  assert.equal(fromHash.token, "tyi_abcdefgh1234");
  assert.equal(fromHash.relay, "https://relay.example.com");
  const fromQuery = parseInviteInput("?token=tyi_abcdefgh1234&room=room_9");
  assert.deepEqual(fromQuery, { token: TEST_INVITE_VAL, room: "room_9" });
});

test("accepts a bare token and loopback http, rejects unsafe input", () => {
  assert.deepEqual(parseInviteInput("  tyi_abcdefgh1234 "), {
    token: TEST_INVITE_VAL,
  });
  assert.equal(
    parseInviteInput("?relay=http://127.0.0.1:8787&token=tyi_abcdefgh1234")
      .relay,
    "http://127.0.0.1:8787",
  );
  const bad = [
    "",
    "short",
    "not a token with spaces",
    "?relay=http://evil.example.com&token=tyi_abcdefgh1234",
    "?relay=https://user:pw@relay.example.com&token=tyi_abcdefgh1234",
    "?relay=javascript:alert(1)&token=tyi_abcdefgh1234",
    "https://guest.example.com/",
    "?room=../../etc&token=tyi_abcdefgh1234",
  ];
  for (const input of bad) {
    assert.throws(() => parseInviteInput(input), InviteParseError, input);
  }
});

test("stripInviteParams removes one-time invite details from the address", () => {
  assert.equal(
    stripInviteParams(
      "https://guest.example.com/app?relay=x&token=y&keep=1#token=z&other=2",
    ),
    "/app?keep=1#other=2",
  );
});

// --- BYOM: session-only key --------------------------------------------------

function settings(apiKey = SECRET_KEY): ByomSettings {
  return {
    provider: "openrouter",
    model: "openrouter/auto",
    route: "auto",
    apiKey,
  };
}

test("BYOM key lives only in session storage and is wiped by Clear key", () => {
  const originalDescriptor = Object.getOwnPropertyDescriptor(
    globalThis,
    "localStorage",
  );
  // Prove localStorage is never touched.
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    get() {
      throw new Error("localStorage must not be used for the API key");
    },
  });
  try {
    const storage = memoryStorage();
    const store = new ByomKeyStore(storage);
    store.save(settings());
    assert.ok(storage.dump().includes(SECRET_KEY));
    assert.equal(new ByomKeyStore(storage).load().apiKey, SECRET_KEY);

    store.clearKey();
    assert.equal(store.hasKey(), false);
    assert.equal(store.load().apiKey, "");
    assert.ok(!storage.dump().includes(SECRET_KEY));
    assert.equal(new ByomKeyStore(storage).load().apiKey, "");
    assert.ok(storage.getItem(BYOM_STORAGE_KEY) !== null);

    // No storage at all: RAM only, still works and still clears.
    const ram = new ByomKeyStore(null);
    ram.save(settings());
    assert.equal(ram.load().apiKey, SECRET_KEY);
    ram.clearKey();
    assert.equal(ram.load().apiKey, "");
  } finally {
    if (originalDescriptor) {
      Object.defineProperty(globalThis, "localStorage", originalDescriptor);
    } else {
      Reflect.deleteProperty(globalThis, "localStorage");
    }
  }
});

test("BYOM validates settings and states the privacy notice", () => {
  const store = new ByomKeyStore(null);
  assert.throws(() =>
    store.save({ ...settings(), apiKey: ["has", "space", "inside"].join(" ") }),
  );
  assert.throws(() => store.save({ ...settings(), model: "bad model!" }));
  assert.ok(
    BYOM_NOTICE.includes("never touches the host's PC or relay storage"),
  );
  assert.equal(resolveRoute("openrouter", "auto"), "direct");
  assert.equal(resolveRoute("openai", "auto"), "relay");
  assert.equal(resolveRoute("openai", "direct"), "direct");
});

test("the API key never appears in room payloads, bodies or prompts", async () => {
  const posted: string[] = [];
  const { fetchImpl } = recordingFetch((_url, init) => {
    posted.push(String(init.body));
    const payload = JSON.parse(String(init.body))
      .payload as CollabSyncPayloadV1;
    return json(201, { seq: 1, event: event(1, payload, GUEST) });
  });

  // A normal message is posted and contains no key.
  const ok = await postRoomEvent(
    session(),
    {
      classification: "internal",
      payload: newMessagePayload("hello team"),
      guestKey: SECRET_KEY,
    },
    fetchImpl,
  );
  assert.equal(ok.seq, 1);
  assert.equal(posted.length, 1);
  assert.ok(!posted[0]?.includes(SECRET_KEY));

  // Pasting the key into the chat is blocked before any request is made.
  await assert.rejects(
    postRoomEvent(
      session(),
      {
        classification: "internal",
        payload: newMessagePayload(`my key is ${SECRET_KEY}`),
        guestKey: SECRET_KEY,
      },
      fetchImpl,
    ),
    KeyLeakError,
  );
  assert.equal(posted.length, 1);

  // Prompts built from the room never carry the key either.
  const state = reduceEvent(
    emptyRoomState(),
    event(1, { type: "message.posted", messageId: "m1", text: "hi" }, GUEST),
  );
  const prompt = buildRoomPrompt(state.messages, GUEST.id);
  assert.ok(!JSON.stringify(prompt).includes(SECRET_KEY));
  assert.ok(
    !JSON.stringify(buildChatBody("openrouter", "m", prompt)).includes(
      SECRET_KEY,
    ),
  );
});

test("relay pass-through sends the key only in X-Guest-Api-Key", async () => {
  const frames = [
    `data: ${JSON.stringify({ choices: [{ delta: { content: "Hel" } }] })}\n\n`,
    `data: ${JSON.stringify({ choices: [{ delta: { content: "lo" } }] })}\n\n`,
    "data: [DONE]\n\n",
  ];
  const { fetchImpl, calls } = recordingFetch(() => sseResponse(frames));
  const deltas: string[] = [];
  const result = await streamChat({
    settings: { ...settings(), provider: "openai", model: "gpt-4o-mini" },
    session: session(),
    messages: [{ role: "user", content: "hi" }],
    fetchImpl,
    onDelta: (d) => deltas.push(d),
  });
  assert.equal(result.text, "Hello");
  assert.equal(result.route, "relay");
  assert.deepEqual(deltas, ["Hel", "lo"]);
  assert.equal(calls.length, 1);
  const call = calls[0];
  assert.ok(call);
  assert.equal(call.url, `${RELAY}/api/byom/chat`);
  const headers = call.init.headers as Record<string, string>;
  assert.equal(headers["X-Guest-Api-Key"], SECRET_KEY);
  assert.ok(!String(call.init.body).includes(SECRET_KEY));
  assert.equal(headers.Authorization, "Bearer tys_session_token_value");
});

test("Automatic goes direct and only then falls back to the relay, clearly labelled", async () => {
  // Direct success: the relay is never contacted.
  const direct = recordingFetch(() =>
    sseResponse([
      `data: ${JSON.stringify({ choices: [{ delta: { content: "ok" } }] })}\n\n`,
    ]),
  );
  const first = await streamChat({
    settings: settings(),
    session: session(),
    messages: [{ role: "user", content: "hi" }],
    fetchImpl: direct.fetchImpl,
    onDelta: () => undefined,
  });
  assert.equal(first.route, "direct");
  assert.equal(first.fellBackToRelay, false);
  assert.equal(
    direct.calls[0]?.url,
    "https://openrouter.ai/api/v1/chat/completions",
  );
  assert.ok(!direct.calls.some((c) => c.url.startsWith(RELAY)));

  // Automatic + direct network/CORS failure: labelled relay fallback.
  let attempt = 0;
  const fallback = recordingFetch((url) => {
    attempt += 1;
    if (attempt === 1) throw new TypeError("Failed to fetch");
    assert.ok(url.startsWith(RELAY));
    return sseResponse([
      `data: ${JSON.stringify({ choices: [{ delta: { content: "via relay" } }] })}\n\n`,
    ]);
  });
  const second = await streamChat({
    settings: settings(),
    session: session(),
    messages: [{ role: "user", content: "hi" }],
    fetchImpl: fallback.fetchImpl,
    onDelta: () => undefined,
  });
  assert.equal(second.route, "relay");
  assert.equal(second.fellBackToRelay, true);
  assert.equal(second.text, "via relay");
});

test("explicit Direct fails closed: a CORS or network error never sends the key to the relay", async () => {
  for (const provider of ["openrouter", "openai", "anthropic"] as const) {
    const blocked = recordingFetch(() => {
      throw new TypeError("Failed to fetch");
    });
    let deltas = 0;
    await assert.rejects(
      streamChat({
        settings: {
          ...settings(),
          provider,
          model: "some-model",
          route: "direct",
        },
        session: session(),
        messages: [{ role: "user", content: "hi" }],
        fetchImpl: blocked.fetchImpl,
        onDelta: () => (deltas += 1),
      }),
      (error: Error) => {
        assert.ok(error instanceof ByomDirectBlockedError);
        assert.equal(error.message, DIRECT_BLOCKED_MESSAGE);
        assert.match(error.message, /API key was NOT sent to the relay/);
        assert.match(error.message, /Switch to 'Via relay'/);
        assert.ok(!error.message.includes(SECRET_KEY));
        return true;
      },
    );
    // Exactly one attempt, aimed at the provider; the relay was never called.
    assert.equal(blocked.calls.length, 1, provider);
    assert.ok(!blocked.calls[0]?.url.startsWith(RELAY));
    assert.ok(
      !blocked.calls.some((c) => c.url.includes("/api/byom/chat")),
      "relay pass-through must not be called",
    );
    assert.ok(
      !blocked.calls.some((c) => {
        const headers = (c.init.headers ?? {}) as Record<string, string>;
        return "X-Guest-Api-Key" in headers;
      }),
    );
    assert.equal(deltas, 0);
  }
});

test("Via relay stays explicit; Automatic with no relay fails closed instead of falling back", async () => {
  // Explicit relay goes to the relay pass-through only.
  const viaRelay = recordingFetch(() =>
    sseResponse([
      `data: ${JSON.stringify({ choices: [{ delta: { content: "r" } }] })}\n\n`,
    ]),
  );
  const relayed = await streamChat({
    settings: { ...settings(), route: "relay" },
    session: session(),
    messages: [{ role: "user", content: "hi" }],
    fetchImpl: viaRelay.fetchImpl,
    onDelta: () => undefined,
  });
  assert.equal(relayed.route, "relay");
  assert.equal(relayed.fellBackToRelay, false);
  assert.equal(viaRelay.calls.length, 1);
  assert.equal(viaRelay.calls[0]?.url, `${RELAY}/api/byom/chat`);

  // A PC-Hosted session has no relay: Automatic cannot fall back.
  const hostOnly: GuestSession = {
    host: "http://127.0.0.1:8123",
    roomId: ROOM_ID,
    sessionToken: TEST_SESSION_VAL,
    member: member("editor"),
    expiresAt: "2999-01-01T00:00:00.000Z",
  };
  const blocked = recordingFetch(() => {
    throw new TypeError("Failed to fetch");
  });
  await assert.rejects(
    streamChat({
      settings: settings(),
      session: hostOnly,
      messages: [{ role: "user", content: "hi" }],
      fetchImpl: blocked.fetchImpl,
      onDelta: () => undefined,
    }),
    ByomDirectBlockedError,
  );
  assert.equal(blocked.calls.length, 1);

  // Explicit relay with no relay is a clear error and sends nothing.
  const none = recordingFetch(() => json(200, {}));
  await assert.rejects(
    streamChat({
      settings: { ...settings(), route: "relay" },
      session: hostOnly,
      messages: [{ role: "user", content: "hi" }],
      fetchImpl: none.fetchImpl,
      onDelta: () => undefined,
    }),
    ByomRelayUnavailableError,
  );
  assert.equal(none.calls.length, 0);
});

test("Anthropic bodies and stream deltas are handled; provider errors do not echo bodies", async () => {
  const body = buildChatBody("anthropic", "claude-x", [
    { role: "system", content: "sys" },
    { role: "user", content: "a" },
    { role: "user", content: "b" },
  ]);
  assert.equal(body.system, "sys");
  assert.deepEqual(body.messages, [{ role: "user", content: "a\n\nb" }]);
  assert.equal(
    extractDelta("anthropic", {
      type: "content_block_delta",
      delta: { type: "text_delta", text: "Hi" },
    }),
    "Hi",
  );

  const bad = recordingFetch(() =>
    json(401, { error: { message: `Incorrect API key ${SECRET_KEY}` } }),
  );
  await assert.rejects(
    streamChat({
      settings: settings(),
      session: session(),
      messages: [{ role: "user", content: "hi" }],
      fetchImpl: bad.fetchImpl,
      onDelta: () => undefined,
    }),
    (error: Error) => {
      assert.ok(!error.message.includes(SECRET_KEY));
      assert.match(error.message, /rejected your API key/);
      return true;
    },
  );

  // A relay 401 with the relay's own error code means a revoked session.
  const revoked = recordingFetch(() =>
    json(401, {
      error: { code: "unauthorized", message: "Missing or invalid session." },
    }),
  );
  await assert.rejects(
    streamChat({
      settings: { ...settings(), provider: "openai", model: "gpt" },
      session: session(),
      messages: [{ role: "user", content: "hi" }],
      fetchImpl: revoked.fetchImpl,
      onDelta: () => undefined,
    }),
    SessionRevokedError,
  );
});

// --- Role gating -------------------------------------------------------------

test("viewers cannot post; editors and trusted collaborators can", async () => {
  assert.equal(canPost("viewer"), false);
  assert.equal(canPost("editor"), true);
  assert.equal(canPost("trusted_collaborator"), true);

  const { fetchImpl, calls } = recordingFetch(() => json(500, {}));
  await assert.rejects(
    postRoomEvent(
      session("viewer"),
      { classification: "internal", payload: newMessagePayload("hi") },
      fetchImpl,
    ),
    ViewerReadOnlyError,
  );
  assert.equal(calls.length, 0);

  const editor = recordingFetch((_url, init) => {
    const payload = JSON.parse(String(init.body))
      .payload as CollabSyncPayloadV1;
    return json(201, { seq: 1, event: event(1, payload, GUEST) });
  });
  const posted = await postRoomEvent(
    session("editor"),
    { classification: "internal", payload: newMessagePayload("hi") },
    editor.fetchImpl,
  );
  assert.equal(posted.payload.type, "message.posted");
  assert.equal(editor.calls.length, 1);
});

test("command proposals are pending, attributed to the guest and digest-matched", async () => {
  const payload = await buildCommandProposal(session(), "pnpm test");
  assert.equal(payload.type, "proposal.created");
  if (payload.type !== "proposal.created") return;
  const proposal: CollabApprovalProposalV1 = payload.proposal;
  assert.equal(proposal.status, "pending");
  assert.equal(proposal.actor.id, "mem_1");
  assert.equal(proposal.actor.kind, "collaborator");
  assert.equal(
    proposal.payloadDigest,
    computeCollabPayloadDigest({
      actionKind: "sandbox.command",
      target: "project sandbox",
      preview: { kind: "command", text: "pnpm test" },
    }),
  );
  await assert.rejects(
    buildCommandProposal(session(), "   "),
    InviteParseError,
  );
});

test("browser digest equals the protocol digest", async () => {
  const value = { b: 2, a: { z: [3, 1], y: undefined }, c: "x" };
  assert.equal(
    await computePayloadDigest(value),
    computeCollabPayloadDigest(value),
  );
});

// --- Monotonic reducer -------------------------------------------------------

const PROPOSAL: CollabApprovalProposalV1 = {
  version: 1,
  id: "prop_1",
  roomId: ROOM_ID,
  idempotencyKey: "idem_1",
  payloadDigest: "a".repeat(64),
  actor: GUEST,
  actionKind: "sandbox.command",
  target: "project sandbox",
  preview: { kind: "command", text: "pnpm test" },
  status: "pending",
  createdAt: "2026-01-01T00:00:00.000Z",
};

test("reducer applies every event type in order", () => {
  const events: CollabSyncEventV1[] = [
    event(1, { type: "message.posted", messageId: "m1", text: "hello" }, GUEST),
    event(2, {
      type: "code.diff_updated",
      path: "src/a.ts",
      unifiedDiff: "@@ -1 +1 @@\n-a\n+b",
      checkpointId: "cp1",
    }),
    event(3, {
      type: "terminal.chunk",
      runId: "run1",
      stream: "stdout",
      text: "PASS\n",
    }),
    event(4, { type: "proposal.created", proposal: PROPOSAL }, GUEST),
    event(5, {
      type: "proposal.resolved",
      proposalId: "prop_1",
      status: "approved",
    }),
    event(6, { type: "host.status_changed", status: "paused" }),
    event(7, { type: "run.stopped", runId: "run1", reason: "Stopped by Hana" }),
    event(8, {
      type: "file.shared",
      fileId: "f1",
      path: "README.md",
      mediaType: "text/markdown",
      sizeBytes: 5,
      sha256: "b".repeat(64),
      text: "hello",
    }),
    event(9, {
      type: "artifact.shared",
      artifactId: "a1",
      title: "Plan",
      kind: "markdown",
      content: "# Plan",
    }),
  ];
  const state = events.reduce(reduceEvent, emptyRoomState());
  assert.equal(state.lastSeq, 9);
  assert.equal(state.needsResync, false);
  assert.equal(state.messages[0]?.text, "hello");
  assert.equal(state.messages[0]?.author.kind, "collaborator");
  assert.equal(state.diffs[0]?.path, "src/a.ts");
  assert.equal(state.diffs[0]?.checkpointId, "cp1");
  assert.equal(state.terminals[0]?.chunks[0]?.text, "PASS\n");
  assert.equal(state.terminals[0]?.stopped, true);
  assert.equal(state.proposals[0]?.status, "approved");
  assert.equal(state.proposals[0]?.resolvedBy?.displayName, "Hana");
  assert.equal(state.hostStatus, "paused");
  assert.equal(state.stops[0]?.reason, "Stopped by Hana");
  assert.equal(state.files[0]?.text, "hello");
  assert.equal(state.artifacts[0]?.title, "Plan");
});

test("reducer ignores duplicates, flags gaps and drops foreign rooms", () => {
  const e1 = event(1, { type: "message.posted", messageId: "m1", text: "one" });
  const e2 = event(2, { type: "message.posted", messageId: "m2", text: "two" });
  const e4 = event(4, {
    type: "message.posted",
    messageId: "m4",
    text: "four",
  });
  let state = reduceEvent(emptyRoomState(), e1);

  assert.equal(reduceEvent(state, e1), state, "duplicate is a no-op");

  const gapped = reduceEvent(state, e4);
  assert.equal(gapped.needsResync, true);
  assert.equal(gapped.lastSeq, 1);
  assert.equal(gapped.messages.length, 1, "gapped event is not applied");

  state = reduceEvent(gapped, e2);
  assert.equal(state.lastSeq, 2);
  assert.equal(state.needsResync, false);

  const foreign: CollabSyncEventV1 = { ...e2, seq: 3, roomId: "other_room" };
  assert.equal(reduceEvent(state, foreign), state);
});

test("reducer caps terminal output and ignores unknown proposal resolutions", () => {
  let state = emptyRoomState();
  const big = "x".repeat(60_000);
  for (let seq = 1; seq <= 6; seq += 1) {
    state = reduceEvent(
      state,
      event(seq, {
        type: "terminal.chunk",
        runId: "r",
        stream: "stderr",
        text: big,
      }),
    );
  }
  const run = state.terminals[0];
  assert.ok(run);
  assert.ok(run.chars <= TERMINAL_CHAR_CAP);
  assert.equal(run.truncated, true);

  const after = reduceEvent(
    state,
    event(7, {
      type: "proposal.resolved",
      proposalId: "nope",
      status: "denied",
    }),
  );
  assert.equal(after.proposals.length, 0);
  assert.equal(after.lastSeq, 7);
});

test("snapshots apply in order and set the host status from the relay", () => {
  const events = [
    event(1, { type: "host.status_changed", status: "paused" }),
    event(2, { type: "message.posted", messageId: "m1", text: "hi" }),
  ];
  const state = applySnapshot(
    emptyRoomState(),
    snapshot(events, { hostStatus: "paused" }),
  );
  assert.equal(state.lastSeq, 2);
  assert.equal(state.hostStatus, "paused");
  assert.equal(state.room?.name, "Demo project");
  // Re-applying the same snapshot changes nothing.
  assert.deepEqual(
    applySnapshot(state, snapshot(events, { hostStatus: "paused" })).messages,
    state.messages,
  );
});

// --- Status pill -------------------------------------------------------------

test("status pill shows Cloud Sync and the three PC Live states", () => {
  const base = { hasHostLink: true, bridgeReachable: null } as const;
  assert.equal(
    computeStatusPill({
      hostingMode: "cloud",
      hostStatus: "online",
      hasHostLink: false,
      bridgeReachable: null,
    }).label,
    "Cloud Sync",
  );
  assert.equal(
    computeStatusPill({ ...base, hostingMode: "hybrid", hostStatus: "online" })
      .label,
    "PC Live Online",
  );
  assert.equal(
    computeStatusPill({ ...base, hostingMode: "hybrid", hostStatus: "paused" })
      .label,
    "PC Live Paused",
  );
  assert.equal(
    computeStatusPill({ ...base, hostingMode: "hybrid", hostStatus: "offline" })
      .label,
    "PC Live Offline",
  );
  assert.equal(
    computeStatusPill({
      hostingMode: "hybrid",
      hostStatus: "online",
      hasHostLink: true,
      bridgeReachable: false,
    }).label,
    "PC Live Offline",
  );
});

// --- SSE parser --------------------------------------------------------------

test("SSE parser handles split chunks, CRLF, comments and multi-line data", () => {
  const frames: { id?: string; event: string; data: string }[] = [];
  const parser = createSseParser((f) => frames.push(f));
  parser.push(": connected\r\n\r\nid: 1\nevent: sy");
  parser.push('nc\ndata: {"a":');
  parser.push("1}\n\ndata: line1\ndata: line2\n\n");
  parser.flush();
  assert.deepEqual(frames, [
    { id: "1", event: "sync", data: '{"a":1}' },
    { id: "1", event: "message", data: "line1\nline2" },
  ]);
});

// --- 401 / revocation --------------------------------------------------------

test("joining with a revoked or unknown invite fails closed on 401", async () => {
  const { fetchImpl } = recordingFetch(() =>
    json(401, { error: { code: "invalid_invite", message: "no" } }),
  );
  await assert.rejects(
    joinInvite(
      { relay: RELAY, token: TEST_INVITE_VAL, displayName: "Gus" },
      fetchImpl,
    ),
    SessionRevokedError,
  );
});

test("joining stores nothing the relay did not send and checks the room id", async () => {
  const good = recordingFetch(() =>
    json(200, {
      sessionToken: "tys_new",
      member: member("viewer"),
      expiresAt: "2999-01-01T00:00:00.000Z",
      snapshot: snapshot([]),
    }),
  );
  const result = await joinInvite(
    {
      relay: RELAY,
      room: ROOM_ID,
      token: TEST_INVITE_VAL,
      displayName: "  Gus  ",
    },
    good.fetchImpl,
  );
  assert.equal(result.session.member.role, "viewer");
  assert.equal(result.session.sessionToken, "tys_new");
  const sent = JSON.parse(String(good.calls[0]?.init.body));
  assert.deepEqual(sent, {
    inviteToken: TEST_INVITE_VAL,
    displayName: "Gus",
  });

  await assert.rejects(
    joinInvite(
      {
        relay: RELAY,
        room: "different",
        token: TEST_INVITE_VAL,
        displayName: "Gus",
      },
      good.fetchImpl,
    ),
    /does not match/,
  );
});

test("a 401 on sync stops the connection immediately with no retries", async () => {
  const { fetchImpl, calls } = recordingFetch(() =>
    json(401, { error: { code: "unauthorized" } }),
  );
  let revoked = 0;
  const connection = new CollabConnection({
    session: session(),
    fetchImpl,
    getLastSeq: () => 0,
    onSnapshot: () => assert.fail("no snapshot expected"),
    onEvent: () => assert.fail("no event expected"),
    onLink: () => undefined,
    onRevoked: () => (revoked += 1),
    onFatal: (message) => assert.fail(message),
    sleep: async () => undefined,
  });
  await connection.start();
  assert.equal(revoked, 1);
  assert.equal(calls.length, 1);
});

test("a 401 on the event stream after revocation stops the connection", async () => {
  let streamCalls = 0;
  const { fetchImpl } = recordingFetch((url) => {
    if (url.includes("/sync")) return json(200, snapshot([]));
    streamCalls += 1;
    return json(401, { error: { code: "unauthorized" } });
  });
  let revoked = 0;
  const connection = new CollabConnection({
    session: session(),
    fetchImpl,
    getLastSeq: () => 0,
    onSnapshot: () => undefined,
    onEvent: () => assert.fail("no event expected"),
    onLink: () => undefined,
    onRevoked: () => (revoked += 1),
    onFatal: (message) => assert.fail(message),
    sleep: async () => undefined,
  });
  await connection.start();
  assert.equal(revoked, 1);
  assert.equal(streamCalls, 1);
});

test("the connection catches up, streams in order and reconnects after a drop", async () => {
  const messageEvent = (seq: number) =>
    event(seq, {
      type: "message.posted",
      messageId: `m${seq}`,
      text: `t${seq}`,
    });
  const streamUrls: string[] = [];
  let streamCount = 0;
  const { fetchImpl, calls } = recordingFetch((url) => {
    if (url.includes("/sync")) {
      // Like the real relay: only events after `sinceSeq`.
      const since = Number(new URL(url).searchParams.get("sinceSeq"));
      return json(
        200,
        snapshot(since === 0 ? [messageEvent(1)] : [], { latestSeq: 1 }),
      );
    }
    streamUrls.push(url);
    streamCount += 1;
    if (streamCount === 1) {
      return sseResponse([
        `id: 2\nevent: sync\ndata: ${JSON.stringify(messageEvent(2))}\n\n`,
      ]);
    }
    return sseResponse([
      `id: 2\nevent: sync\ndata: ${JSON.stringify(messageEvent(2))}\n\n`,
      `id: 3\nevent: sync\ndata: ${JSON.stringify(messageEvent(3))}\n\n`,
    ]);
  });

  let state: RoomState = emptyRoomState();
  const connection = new CollabConnection({
    session: session(),
    fetchImpl,
    getLastSeq: () => state.lastSeq,
    onSnapshot: (s) => {
      state = applySnapshot(state, s);
    },
    onEvent: (e) => {
      state = reduceEvent(state, e);
      if (e.seq === 3) connection.stop();
    },
    onLink: () => undefined,
    onRevoked: () => assert.fail("not revoked"),
    onFatal: (message) => assert.fail(message),
    sleep: async () => undefined,
  });
  await connection.start();
  assert.equal(state.lastSeq, 3);
  assert.deepEqual(
    state.messages.map((m) => m.id),
    ["m1", "m2", "m3"],
  );
  assert.ok(streamUrls[0]?.endsWith("sinceSeq=1"));
  assert.ok(streamUrls[1]?.endsWith("sinceSeq=2"));
  for (const call of calls) {
    const headers = call.init.headers as Record<string, string>;
    assert.equal(headers.Authorization, "Bearer tys_session_token_value");
    assert.equal(call.init.credentials, "omit");
  }
});

test("a stored session is dropped when it has expired or is malformed", () => {
  const storage = memoryStorage();
  const store = new SessionStore(storage);
  store.save(session());
  assert.equal(store.load()?.roomId, ROOM_ID);
  assert.equal(store.load(Date.parse("3000-01-01"))?.roomId, undefined);
  assert.equal(store.load(), null, "expired session was cleared");
  storage.setItem("teyrin.collab.session.v1", "{not json");
  assert.equal(store.load(), null);
});

// --- PC-Hosted invite links (no relay=) ----------------------------------------

const HOST = "http://127.0.0.1:48123";

/** The room the PC bridge sends: the full protocol room, plus extra fields. */
function hostSnapshot(events: CollabSyncEventV1[]) {
  return {
    ...snapshot(events, { latestSeq: events.at(-1)?.seq ?? 0 }),
    room: { ...ROOM, hostingMode: "pc_live" as const },
    you: { memberId: "mem_1", role: "editor" },
    pendingProposals: [],
  };
}

test("a PC-Hosted link with host= and no relay= parses and joins the live bridge directly", async () => {
  // Exactly the shape `buildInviteLink` produces for `pc_live`.
  const fragment = new URLSearchParams({
    host: HOST,
    room: ROOM_ID,
    token: TEST_INVITE_VAL,
  });
  const link = `${HOST}/#${fragment.toString()}`;
  const parsed = parseInviteInput(link);
  assert.deepEqual(
    { ...parsed },
    {
      host: HOST,
      room: ROOM_ID,
      token: TEST_INVITE_VAL,
    },
  );
  assert.equal(parsed.relay, undefined);

  const messageEvent = (seq: number) =>
    event(seq, {
      type: "message.posted",
      messageId: `m${seq}`,
      text: `t${seq}`,
    });
  const { fetchImpl, calls } = recordingFetch((url, init) => {
    const path = new URL(url).pathname;
    if (path === "/api/collab/join") {
      return json(200, {
        sessionToken: "tys_hostsession",
        member: member("editor"),
        expiresAt: "2999-01-01T00:00:00.000Z",
        snapshot: hostSnapshot([messageEvent(1)]),
      });
    }
    if (path === `/api/collab/rooms/${ROOM_ID}/sync`) {
      return json(200, hostSnapshot([]));
    }
    if (path === `/api/collab/rooms/${ROOM_ID}/events`) {
      if (init.method === "POST") {
        const body = JSON.parse(String(init.body));
        return json(201, {
          seq: 3,
          event: event(3, body.payload as CollabSyncPayloadV1, GUEST),
        });
      }
      return sseResponse([
        `id: 2\nevent: sync\ndata: ${JSON.stringify(messageEvent(2))}\n\n`,
      ]);
    }
    if (path === `/api/collab/rooms/${ROOM_ID}/tools`) {
      return json(202, {
        version: 1,
        requestId: "req_1",
        status: "pending_approval",
        proposalId: "prop_1",
      });
    }
    return json(404, { error: { code: "not_found" } });
  });

  // Join straight to the bridge: no relay is contacted or required.
  const joined = await joinInvite(
    {
      ...(parsed.relay ? { relay: parsed.relay } : {}),
      ...(parsed.host ? { host: parsed.host } : {}),
      ...(parsed.room ? { room: parsed.room } : {}),
      token: parsed.token ?? "",
      displayName: "Gus",
    },
    fetchImpl,
  );
  assert.equal(calls[0]?.url, `${HOST}/api/collab/join`);
  assert.deepEqual(JSON.parse(String(calls[0]?.init.body)), {
    inviteToken: TEST_INVITE_VAL,
    displayName: "Gus",
    roomId: ROOM_ID,
  });
  assert.equal(joined.session.relay, undefined);
  assert.equal(joined.session.host, HOST);
  assert.equal(joined.session.member.role, "editor");
  assert.equal(joined.snapshot.room.hostingMode, "pc_live");

  // The session survives a reload even though it has no relay.
  const storage = memoryStorage();
  new SessionStore(storage).save(joined.session);
  assert.equal(new SessionStore(storage).load()?.host, HOST);

  // Chat posts go to the bridge's events endpoint.
  const posted = await postRoomEvent(
    joined.session,
    {
      classification: "internal",
      payload: newMessagePayload("hello host"),
      guestKey: SECRET_KEY,
    },
    fetchImpl,
  );
  assert.equal(posted.seq, 3);

  // Tool requests go to the bridge's tools endpoint; the host decides.
  const tool = await postHostTool(
    joined.session,
    { tool: "git.push", arguments: { branch: "collab/x" } },
    fetchImpl,
  );
  assert.equal(tool.status, "pending_approval");
  assert.equal(tool.proposalId, "prop_1");

  // Catch-up (sync) and SSE both use the bridge routes.
  let state: RoomState = applySnapshot(emptyRoomState(), joined.snapshot);
  const connection = new CollabConnection({
    session: joined.session,
    fetchImpl,
    getLastSeq: () => state.lastSeq,
    onSnapshot: (s) => {
      state = applySnapshot(state, s);
    },
    onEvent: (e) => {
      state = reduceEvent(state, e);
      connection.stop();
    },
    onLink: () => undefined,
    onRevoked: () => assert.fail("not revoked"),
    onFatal: (message) => assert.fail(message),
    sleep: async () => undefined,
  });
  await connection.start();
  assert.equal(state.lastSeq, 2);
  assert.deepEqual(
    state.messages.map((m) => m.id),
    ["m1", "m2"],
  );

  const paths = calls.map((c) => new URL(c.url).pathname);
  assert.ok(paths.includes(`/api/collab/rooms/${ROOM_ID}/sync`));
  assert.ok(paths.includes(`/api/collab/rooms/${ROOM_ID}/events`));
  assert.ok(paths.every((p) => p.startsWith("/api/collab/")));
  assert.ok(calls.every((c) => c.url.startsWith(HOST)));
  const sse = calls.find(
    (c) =>
      new URL(c.url).pathname.endsWith("/events") && c.init.method !== "POST",
  );
  assert.ok(sse?.url.endsWith("events?sinceSeq=1"));
  for (const call of calls.slice(1)) {
    const headers = call.init.headers as Record<string, string>;
    assert.equal(headers.Authorization, "Bearer tys_hostsession");
    assert.equal(call.init.credentials, "omit");
  }
  assert.ok(!calls.some((c) => String(c.init.body ?? "").includes(SECRET_KEY)));
});

test("a PC-Hosted guest sees revocation (401) and a paused host cleanly", async () => {
  const host: GuestSession = {
    host: HOST,
    roomId: ROOM_ID,
    sessionToken: TEST_SESSION_VAL,
    member: member("editor"),
    expiresAt: "2999-01-01T00:00:00.000Z",
  };
  let revoked = 0;
  const gone = recordingFetch(() =>
    json(401, { error: { code: "invalid_session" } }),
  );
  await new CollabConnection({
    session: host,
    fetchImpl: gone.fetchImpl,
    getLastSeq: () => 0,
    onSnapshot: () => assert.fail("no snapshot expected"),
    onEvent: () => assert.fail("no event expected"),
    onLink: () => undefined,
    onRevoked: () => (revoked += 1),
    onFatal: (message) => assert.fail(message),
    sleep: async () => undefined,
  }).start();
  assert.equal(revoked, 1);
  assert.equal(gone.calls.length, 1);
  assert.ok(gone.calls[0]?.url.startsWith(`${HOST}/api/collab/rooms/`));

  const paused = recordingFetch(() =>
    json(503, { error: { code: "host_paused", message: "paused" } }),
  );
  await assert.rejects(
    joinInvite(
      { host: HOST, token: TEST_INVITE_VAL, displayName: "Gus" },
      paused.fetchImpl,
    ),
    /paused live collaboration/,
  );

  // Nothing to connect to at all is refused before any request.
  const none = recordingFetch(() => json(200, {}));
  await assert.rejects(
    joinInvite({ token: TEST_INVITE_VAL, displayName: "Gus" }, none.fetchImpl),
    InviteParseError,
  );
  assert.equal(none.calls.length, 0);
});

test("a PC-Hosted link only carries chat; proposals and stop events need a relay room", async () => {
  const host: GuestSession = {
    host: HOST,
    roomId: ROOM_ID,
    sessionToken: TEST_SESSION_VAL,
    member: member("editor"),
    expiresAt: "2999-01-01T00:00:00.000Z",
  };
  const { fetchImpl, calls } = recordingFetch(() => json(500, {}));
  await assert.rejects(
    postRoomEvent(
      host,
      {
        classification: "internal",
        payload: await buildCommandProposal(host, "npm test"),
      },
      fetchImpl,
    ),
    BridgeUnsupportedError,
  );
  await assert.rejects(
    postHostTool(session(), { tool: "code.test" }, fetchImpl),
    BridgeUnsupportedError,
  );
  assert.equal(calls.length, 0);
});

test("a Hybrid link joins and syncs through the relay and keeps the host for live status", async () => {
  const { fetchImpl, calls } = recordingFetch((url) => {
    if (url.endsWith("/api/invites/join")) {
      return json(200, {
        sessionToken: ["tys", "relaysession"].join("_"),
        member: member("editor"),
        expiresAt: "2999-01-01T00:00:00.000Z",
        snapshot: snapshot([]),
      });
    }
    return json(200, snapshot([]));
  });
  const parsed = parseInviteInput(
    `${RELAY}/#${new URLSearchParams({
      relay: RELAY,
      host: HOST,
      room: ROOM_ID,
      token: TEST_INVITE_VAL,
    }).toString()}`,
  );
  const joined = await joinInvite(
    {
      ...(parsed.relay ? { relay: parsed.relay } : {}),
      ...(parsed.host ? { host: parsed.host } : {}),
      ...(parsed.room ? { room: parsed.room } : {}),
      token: parsed.token ?? "",
      displayName: "Gus",
    },
    fetchImpl,
  );
  assert.equal(calls[0]?.url, `${RELAY}/api/invites/join`);
  assert.equal(joined.session.relay, RELAY);
  assert.equal(joined.session.host, HOST);
  const snap = await fetchSnapshot(joined.session, 0, fetchImpl);
  assert.equal(snap.hostStatus, "online");
  assert.equal(calls[1]?.url, `${RELAY}/api/rooms/${ROOM_ID}/sync?sinceSeq=0`);
  assert.equal(
    computeStatusPill({
      hostingMode: "hybrid",
      hostStatus: "paused",
      hasHostLink: true,
      bridgeReachable: true,
    }).label,
    "PC Live Paused",
  );
});

// --- UI design review regressions (U2, U7, W20, W21, W22) --------------------

function mockFocusable(name: string, log: string[]) {
  return {
    name,
    focus() {
      log.push(name);
    },
  };
}

function mockKeyEvent(key: string, shiftKey = false) {
  let prevented = false;
  let stopped = false;
  return {
    key,
    shiftKey,
    preventDefault() {
      prevented = true;
    },
    stopPropagation() {
      stopped = true;
    },
    get prevented() {
      return prevented;
    },
    get stopped() {
      return stopped;
    },
  };
}

function renderRoom(
  overrides: Partial<Parameters<typeof RoomView>[0]> = {},
): string {
  const byomStore = new ByomKeyStore(null);
  const pill = computeStatusPill({
    hostingMode: "hybrid",
    hostStatus: "online",
    hasHostLink: true,
    bridgeReachable: true,
  });
  return renderToStaticMarkup(
    createElement(RoomView, {
      session: session(),
      room: applySnapshot(emptyRoomState(), snapshot([])),
      link: "live",
      pill,
      tab: "chat",
      theme: "light",
      byom: byomStore.load(),
      byomStore,
      drawerOpen: false,
      draft: "",
      streaming: null,
      notice: null,
      stoppable: false,
      onTabChange: () => undefined,
      onToggleTheme: () => undefined,
      onOpenDrawer: () => undefined,
      onCloseDrawer: () => undefined,
      onByomChange: () => undefined,
      onDraftChange: () => undefined,
      onSend: () => undefined,
      onStop: () => undefined,
      onLeave: () => undefined,
      onDismissNotice: () => undefined,
      onPropose: async () => undefined,
      ...overrides,
    }),
  );
}

test("U2: modal focus trap contains Tab/Shift+Tab and closes on Escape", () => {
  const focusLog: string[] = [];
  const first = mockFocusable("close", focusLog);
  const middle = mockFocusable("provider", focusLog);
  const last = mockFocusable("save", focusLog);
  const focusables = [first, middle, last];

  // Tab from heading (not in tabbable list) focuses the first interactive control.
  const fromHeading = mockKeyEvent("Tab");
  assert.equal(
    handleModalKeyDown(fromHeading, focusables, null, () =>
      assert.fail("should not close"),
    ),
    true,
  );
  assert.equal(fromHeading.prevented, true);
  assert.deepEqual(focusLog, ["close"]);

  // Tab on a middle control lets browser advance naturally.
  const onMiddle = mockKeyEvent("Tab");
  assert.equal(
    handleModalKeyDown(onMiddle, focusables, middle, () =>
      assert.fail("should not close"),
    ),
    false,
  );
  assert.equal(onMiddle.prevented, false);

  // Tab on the last control wraps cleanly back to the first control.
  const wrapForward = mockKeyEvent("Tab");
  assert.equal(
    handleModalKeyDown(wrapForward, focusables, last, () =>
      assert.fail("should not close"),
    ),
    true,
  );
  assert.equal(wrapForward.prevented, true);
  assert.deepEqual(focusLog, ["close", "close"]);

  // Shift+Tab on the first control wraps cleanly to the last control.
  const wrapBackward = mockKeyEvent("Tab", true);
  assert.equal(
    handleModalKeyDown(wrapBackward, focusables, first, () =>
      assert.fail("should not close"),
    ),
    true,
  );
  assert.equal(wrapBackward.prevented, true);
  assert.deepEqual(focusLog, ["close", "close", "save"]);

  // Shift+Tab immediately from the heading wraps to the last control.
  const shiftFromHeading = mockKeyEvent("Tab", true);
  assert.equal(
    handleModalKeyDown(shiftFromHeading, focusables, null, () =>
      assert.fail("should not close"),
    ),
    true,
  );
  assert.equal(shiftFromHeading.prevented, true);
  assert.deepEqual(focusLog, ["close", "close", "save", "save"]);

  // Escape closes the drawer and stops propagation.
  let closed = 0;
  const escape = mockKeyEvent("Escape");
  assert.equal(
    handleModalKeyDown(escape, focusables, middle, () => {
      closed += 1;
    }),
    true,
  );
  assert.equal(closed, 1);
  assert.equal(escape.prevented, true);
  assert.equal(escape.stopped, true);
});

test("U2: open ByomDrawer renders modal dialog semantics and marks background shell inert", () => {
  const closedHtml = renderRoom({ drawerOpen: false });
  assert.ok(!closedHtml.includes('role="dialog"'));
  assert.ok(!closedHtml.includes("inert"));
  assert.ok(closedHtml.includes('aria-haspopup="dialog"'));
  assert.ok(closedHtml.includes('aria-expanded="false"'));

  const openHtml = renderRoom({ drawerOpen: true });
  assert.match(
    openHtml,
    /<div class="shell"[^>]*inert=""[^>]*aria-hidden="true"/,
  );
  assert.ok(openHtml.includes('role="dialog"'));
  assert.ok(openHtml.includes('aria-modal="true"'));
  assert.ok(openHtml.includes(`aria-labelledby="${BYOM_DRAWER_TITLE_ID}"`));
  assert.ok(
    openHtml.includes(`<h2 id="${BYOM_DRAWER_TITLE_ID}" tabindex="-1">`),
  );
  assert.ok(openHtml.includes('class="drawer-backdrop"'));
  // The drawer layer must be rendered outside the inert .shell container.
  const shellIndex = openHtml.indexOf('<div class="shell"');
  const dialogIndex = openHtml.indexOf('<div class="drawer-layer">');
  const shellCloseBeforeDialog = openHtml.lastIndexOf("</div>", dialogIndex);
  assert.ok(shellIndex >= 0 && dialogIndex > shellIndex);
  assert.ok(shellCloseBeforeDialog > shellIndex);
});

test("U7: BYOM route explanations distinguish request handling from browser-session storage", () => {
  const directOpenRouter = describeByomRoute("openrouter", "direct");
  assert.match(
    directOpenRouter.handling,
    /straight from your browser to OpenRouter/i,
  );
  assert.match(directOpenRouter.handling, /Neither the host PC nor the relay/i);
  assert.match(directOpenRouter.retention, /browser session/i);
  assert.match(directOpenRouter.retention, /close this tab/i);

  const relayOpenAi = describeByomRoute("openai", "relay");
  assert.match(relayOpenAi.handling, /room&#x27;s relay|room's relay/i);
  assert.match(relayOpenAi.handling, /OpenAI/);
  assert.match(relayOpenAi.handling, /without storing or retaining/i);
  assert.match(relayOpenAi.retention, /Never saved by the host PC/i);

  const autoOpenRouter = describeByomRoute("openrouter", "auto");
  assert.match(autoOpenRouter.handling, /straight to OpenRouter first/i);
  assert.match(autoOpenRouter.handling, /falls back to the room's relay/i);

  const autoOpenAi = describeByomRoute("openai", "auto");
  assert.match(autoOpenAi.handling, /blocks direct browser requests/i);
  assert.match(autoOpenAi.handling, /through the room's relay to OpenAI/i);

  // Rendered drawer keeps key entry optional and places route explanation beside selector.
  const store = new ByomKeyStore(null);
  store.save({
    ...settings(""),
    provider: "openai",
    model: "gpt-4o-mini",
    route: "relay",
  });
  const html = renderToStaticMarkup(
    createElement(ByomDrawer, {
      open: true,
      store,
      onClose: () => undefined,
      onChange: () => undefined,
    }),
  );
  assert.match(html, /Optional for ordinary room chat/i);
  assert.match(html, /API key <em class="muted">\(optional\)<\/em>/);
  assert.match(html, /Who handles requests:/);
  assert.match(html, /Where your key is stored:/);
  assert.match(html, /without storing or retaining it/i);
});

test("W20: guest join screen hides relay URL until a bare token requires it", () => {
  assert.equal(inviteNeedsRelayAddress(""), false);
  assert.equal(
    inviteNeedsRelayAddress(
      `https://guest.example.com/#relay=${encodeURIComponent(RELAY)}&token=${TEST_INVITE_VAL}`,
    ),
    false,
  );
  assert.equal(
    inviteHasEndpoint(
      `https://guest.example.com/#relay=${encodeURIComponent(RELAY)}&token=${TEST_INVITE_VAL}`,
    ),
    true,
  );
  assert.equal(
    inviteNeedsRelayAddress(
      `${HOST}/#host=${encodeURIComponent(HOST)}&token=${TEST_INVITE_VAL}`,
    ),
    false,
  );
  assert.equal(inviteNeedsRelayAddress(TEST_INVITE_VAL), true);
  assert.equal(
    inviteNeedsRelayAddress(`?token=${TEST_INVITE_VAL}&room=room_9`),
    true,
  );
  assert.equal(inviteNeedsRelayAddress("not a valid invite"), false);

  const blankHtml = renderToStaticMarkup(
    createElement(ConnectScreen, {
      initialInvite: "",
      initialName: "",
      onJoin: async () => undefined,
    }),
  );
  assert.ok(!blankHtml.includes('id="connect-relay-url"'));
  assert.ok(blankHtml.includes("Need to enter a custom relay URL?"));

  const fullLinkHtml = renderToStaticMarkup(
    createElement(ConnectScreen, {
      initialInvite: `https://guest.example.com/#relay=${encodeURIComponent(RELAY)}&token=${TEST_INVITE_VAL}`,
      initialName: "Gus",
      onJoin: async () => undefined,
    }),
  );
  assert.ok(!fullLinkHtml.includes('id="connect-relay-url"'));
  assert.ok(!fullLinkHtml.includes("Need to enter a custom relay URL?"));

  const bareTokenHtml = renderToStaticMarkup(
    createElement(ConnectScreen, {
      initialInvite: TEST_INVITE_VAL,
      initialName: "Gus",
      onJoin: async () => undefined,
    }),
  );
  assert.ok(bareTokenHtml.includes('id="connect-relay-url"'));
  assert.match(bareTokenHtml, /bare token/i);
});

test("W21: joined room header hides Stop while idle and displays Stop during active runs", () => {
  const idleHtml = renderRoom({ stoppable: false });
  assert.ok(idleHtml.includes("<h1>Demo project</h1>"));
  assert.ok(!idleHtml.includes("btn--stop"));
  assert.ok(idleHtml.includes('class="topbar__secondary"'));

  const activeHtml = renderRoom({ stoppable: true, streaming: "Thinking…" });
  assert.ok(activeHtml.includes("btn--stop"));
  assert.match(activeHtml, />Stop<\/button>/);
});

test("W22: empty Files and Artifacts panels explain who shares items into the room", () => {
  const filesHtml = renderRoom({ tab: "files" });
  assert.match(
    filesHtml,
    /No files have been shared yet\.\s*The host shares project files from Teyrin into this room/i,
  );
  assert.match(
    filesHtml,
    /No artifacts have been shared yet\.\s*The host shares documents, plans, and other artifacts from Teyrin into this room/i,
  );
});
