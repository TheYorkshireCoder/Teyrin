import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import {
  BIG_FILE,
  PLAN_FILE,
  PROJECT,
  startShare,
  waitFor,
  type Share,
} from "./collab-share-fixture.js";

const ORIGIN = "http://localhost:4199";

let share: Share;
before(async () => {
  share = await startShare(ORIGIN);
});
after(() => share?.stop());

const link = () => import("@teyrin/companion-protocol/link");
const channelCode = () => import("@teyrin/collab-protocol/share-link");

interface Answer {
  readonly body: Buffer;
  readonly status: number;
}

/** The least a guest's page has to do. The page itself is tested in a browser. */
async function openGuest(invite: string) {
  const wire = await link();
  const code = await channelCode();
  const parts = new URLSearchParams(new URL(invite).hash.slice(1));
  const linkId = parts.get("link")!;
  const handshake = await code.startShareHandshake({
    fingerprint: parts.get("key")!,
    linkId,
  });
  const Socket = WebSocket as unknown as new (
    url: string,
    options: { readonly headers: Record<string, string> },
  ) => WebSocket;
  const socket = new Socket(`ws://${share.relay.host}/v1/guest/${linkId}`, {
    headers: { Origin: ORIGIN },
  });
  socket.binaryType = "arraybuffer";
  const write = (bytes: Uint8Array) => {
    for (let at = 0; at < bytes.length; at += wire.LINK_MAX_CHUNK_BYTES) {
      socket.send(
        wire.encodePhoneFrame(
          wire.LINK_FRAME_DATA,
          bytes.subarray(at, at + wire.LINK_MAX_CHUNK_BYTES),
        ),
      );
    }
  };
  const answers = new Map<
    number,
    { chunks: Uint8Array[]; done: (answer: Answer) => void; status: number }
  >();
  let channel: Awaited<ReturnType<typeof handshake.finish>> | undefined;
  let early = Buffer.alloc(0);
  let ready = () => undefined as void;
  const isReady = new Promise<void>((resolve) => {
    ready = resolve;
  });
  let isClosed = false;
  const closed = new Promise<number>((resolve) =>
    socket.addEventListener("close", ({ code: reason }) => {
      isClosed = true;
      resolve(reason);
    }),
  );
  let turn = Promise.resolve();
  const receive = async (data: ArrayBuffer) => {
    const frame = wire.decodePhoneFrame(new Uint8Array(data))!;
    if (frame.type !== wire.LINK_FRAME_DATA) return;
    socket.send(
      wire.encodePhoneFrame(
        wire.LINK_FRAME_CREDIT,
        wire.encodeCredit(frame.payload.length),
      ),
    );
    let bytes = frame.payload;
    if (!channel) {
      early = Buffer.concat([early, bytes]);
      if (early.length < code.SHARE_REPLY_BYTES) return;
      channel = await handshake.finish(
        early.subarray(0, code.SHARE_REPLY_BYTES),
        write,
      );
      ready();
      bytes = early.subarray(code.SHARE_REPLY_BYTES);
    }
    for (const { payload, request, type } of await channel.receive(bytes)) {
      const answer = answers.get(request)!;
      if (type === code.SHARE_HEAD) {
        answer.status = (
          JSON.parse(Buffer.from(payload).toString()) as { status: number }
        ).status;
      } else if (type === code.SHARE_DATA) {
        answer.chunks.push(payload);
      } else {
        answer.done({
          body: Buffer.concat(answer.chunks),
          status: type === code.SHARE_END ? answer.status : 0,
        });
      }
    }
  };
  socket.addEventListener("message", ({ data }) => {
    turn = turn.then(() => receive(data as ArrayBuffer));
  });
  await new Promise((resolve) => socket.addEventListener("open", resolve));
  write(handshake.hello);
  await isReady;
  let next = 1;
  const ask = (
    method: string,
    path: string,
    options: { readonly body?: unknown; readonly token?: string } = {},
  ): Promise<Answer> => {
    const id = next++;
    return new Promise((done) => {
      answers.set(id, { chunks: [], done, status: 0 });
      void closed.then(() => done({ body: Buffer.alloc(0), status: 0 }));
      const headers = {
        "content-type": "application/json",
        ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
      };
      void channel!.send(
        code.SHARE_HEAD,
        id,
        Buffer.from(JSON.stringify({ headers, method, path })),
      );
      if (options.body !== undefined) {
        void channel!.sendData(id, Buffer.from(JSON.stringify(options.body)));
      }
      void channel!.send(code.SHARE_END, id);
    });
  };
  const json = async (...input: Parameters<typeof ask>) => {
    const { body, status } = await ask(...input);
    return { json: JSON.parse(body.toString() || "null"), status };
  };
  const join = async (displayName: string) => {
    const { json: joined, status } = await json("POST", "/api/collab/join", {
      body: { displayName, inviteToken: parts.get("token") },
    });
    assert.equal(status, 200);
    const token = joined.sessionToken as string;
    const room = `/api/collab/rooms/${parts.get("room")}`;
    return {
      get: (path: string) => json("GET", `${room}/${path}`, { token }),
      file: (id: string) => ask("GET", `${room}/items/files/${id}`, { token }),
      post: (path: string, body: unknown) =>
        json("POST", `${room}/${path}`, { body, token }),
    };
  };
  return {
    ask,
    close: () => socket.close(1000),
    closed,
    isClosed: () => isClosed,
    join,
    json,
  };
}

const everything = { excluded: [], included: [], newItems: true };

function choose(shared: {
  readonly excluded: readonly string[];
  readonly included: readonly string[];
  readonly newItems: boolean;
}) {
  return share.host.createOrUpdateShare({
    hostingMode: "pc_live",
    projectId: PROJECT,
    projectName: "Kitchen",
    shared,
  });
}

async function invite(role: "editor" | "viewer" = "editor") {
  const { link: address } = await share.host.createInvite({
    expiresInHours: 24,
    projectId: PROJECT,
    role,
  });
  await waitFor(() => share.link.state === "online", "the link is up");
  return address;
}

const ids = (answer: { json: { items: { id: string }[] } }) =>
  answer.json.items.map(({ id }) => id);

test("nothing is connected until something is shared", async () => {
  assert.equal(share.link.state, "off");
  assert.equal(share.host.getServerAddress(), null);
  await choose(everything);
  await share.link.sync();
  assert.equal(share.link.state, "off", "choosing isn't inviting");
  const address = new URL(await invite());
  assert.equal(address.origin + address.pathname, "https://teyrin.app/share/");
  assert.equal(address.search, "", "nothing secret where a server sees it");
});

test("a guest reads what was shared, from anywhere, and nothing else", async () => {
  await choose({ excluded: ["chat_budget"], included: [], newItems: true });
  const guest = await openGuest(await invite());
  const sam = await guest.join("Sam");
  assert.deepEqual(ids(await sam.get("items")), [
    "chat_quotes",
    "artifact_plan",
  ]);
  const chat = await sam.get("items/chats/chat_quotes");
  assert.match(chat.json.messages[1].content, /Oakley/u);
  assert.deepEqual((await sam.file("artifact_plan")).body, PLAN_FILE);

  share.read.length = 0;
  // A chat kept back, the document made in it, and a file never ticked.
  assert.equal((await sam.get("items/chats/chat_budget")).status, 404);
  assert.equal((await sam.file("artifact_budget")).status, 404);
  assert.equal((await sam.file("file_photos")).status, 404);
  // Asking for one kind of thing as the other doesn't get round it.
  assert.equal((await sam.get("items/chats/artifact_plan")).status, 404);
  assert.deepEqual(share.read, []);

  // The owner's next choice applies at once, to people already here.
  await choose({
    excluded: ["chat_quotes"],
    included: ["file_photos"],
    newItems: false,
  });
  assert.deepEqual(ids(await sam.get("items")), ["file_photos"]);
  assert.equal((await sam.get("items/chats/chat_quotes")).status, 404);
  const photos = await sam.file("file_photos");
  assert.ok(photos.body.equals(BIG_FILE), "a large file arrives whole");
  guest.close();
});

test("a chat started later is shared only if the owner said so", async () => {
  const later = {
    id: "chat_later",
    kind: "chat" as const,
    title: "Later",
    updatedAt: "2026-12-31T09:00:00.000Z",
  };
  await choose({ excluded: [], included: ["chat_quotes"], newItems: false });
  const guest = await openGuest(await invite());
  const sam = await guest.join("Sam");
  share.items.push(later);
  try {
    assert.deepEqual(ids(await sam.get("items")), ["chat_quotes"]);
    await choose({ excluded: [], included: ["chat_quotes"], newItems: true });
    assert.ok(ids(await sam.get("items")).includes("chat_later"));
  } finally {
    share.items.pop();
    guest.close();
  }
});

test("secrets in a chat are taken out before it leaves", async () => {
  await choose(everything);
  const guest = await openGuest(await invite());
  const sam = await guest.join("Sam");
  const before = share.chats["chat_quotes"]!;
  const secret = ["ghp", "abcdefghijklmnopqrstuvwxyz0123456789"].join("_");
  share.chats["chat_quotes"] = `Use ${secret} to sign in.`;
  const { json } = await sam.get("items/chats/chat_quotes");
  share.chats["chat_quotes"] = before;
  assert.doesNotMatch(JSON.stringify(json), /ghp_/u);
  guest.close();
});

test("the owner and guests write to each other", async () => {
  await choose(everything);
  const guest = await openGuest(await invite());
  const sam = await guest.join("Sam");
  const said = { payload: { text: "Oak looks good", type: "message.posted" } };
  assert.equal((await sam.post("events", said)).status, 201);
  const view = () => share.host.getState(PROJECT)!;
  assert.equal(view().share.unreadMessages, 1);
  assert.deepEqual(
    view().messages.map(({ authorName, fromOwner, text }) => [
      authorName,
      fromOwner,
      text,
    ]),
    [["Sam", false, "Oak looks good"]],
  );
  share.host.markMessagesRead(PROJECT);
  assert.equal(view().share.unreadMessages, 0);
  share.host.postOwnerMessage(PROJECT, "Ordering it today");
  assert.equal(view().share.unreadMessages, 0, "their own isn't news");
  assert.match(
    JSON.stringify((await sam.get("sync?sinceSeq=0")).json.events),
    /Ordering it today/u,
  );

  const reader = await openGuest(await invite("viewer"));
  const kim = await reader.join("Kim");
  assert.equal((await kim.post("events", said)).status, 403);
  assert.equal((await kim.get("items")).status, 200);
  guest.close();
  reader.close();
});

test("a guest can't reach anything but the project's own pages", async () => {
  await choose(everything);
  const guest = await openGuest(await invite());
  const sam = await guest.join("Sam");
  const tool = { arguments: { command: "ls" }, tool: "sandbox.run_command" };
  assert.equal((await sam.post("tools", tool)).status, 404);
  for (const path of [
    "/",
    "/api/collab/health",
    "/api/collab/rooms/x/../../health",
    "/api/collab/rooms/x/items/files/../../sync",
    "/api/collab/join?x=1",
    "http://127.0.0.1:1/api/collab/join",
    "//example.com/api/collab/join",
  ]) {
    assert.equal((await guest.ask("GET", path)).status, 404, path);
  }
  assert.equal(guest.isClosed(), false);
  guest.close();
});

test("ending an invite cuts its guests off, and guessing gets nowhere", async () => {
  await choose(everything);
  const address = await invite();
  const guest = await openGuest(address);
  const sam = await guest.join("Sam");
  const newest = share.host.getProjectShare(PROJECT)!.invites.at(-1)!;
  // Somebody else's invite keeps the project shared.
  await invite();
  await share.host.revokeInvite(PROJECT, newest.id);
  assert.equal((await sam.get("items")).status, 401);
  const again = await openGuest(address);
  const refused = await again.json("POST", "/api/collab/join", {
    body: {
      displayName: "Sam",
      inviteToken: new URLSearchParams(new URL(address).hash.slice(1)).get(
        "token",
      ),
    },
  });
  assert.equal(refused.status, 401);
  for (let guess = 0; guess < 12 && !again.isClosed(); guess += 1) {
    await again.ask("POST", "/api/collab/join", {
      body: { displayName: "Sam", inviteToken: `tyi_guess_${guess}` },
    });
  }
  await again.closed;
  guest.close();
});

test("sharing carries on after Teyrin is restarted, with the same link", async () => {
  await choose(everything);
  const address = await invite();
  await share.restart();
  await waitFor(() => share.link.state === "online", "it comes back by itself");
  const guest = await openGuest(address);
  const sam = await guest.join("Sam");
  assert.ok(ids(await sam.get("items")).includes("chat_quotes"));
  guest.close();
});

test("pausing and stopping disconnect this computer", async () => {
  await choose(everything);
  const address = await invite();
  await share.host.pauseLiveHost(PROJECT, true);
  await waitFor(() => share.link.state === "off", "paused");
  await share.host.pauseLiveHost(PROJECT, false);
  await waitFor(() => share.link.state === "online", "resumed");
  const guest = await openGuest(address);
  const sam = await guest.join("Sam");
  assert.equal((await sam.get("items")).status, 200);
  await share.host.endShare(PROJECT);
  await waitFor(() => share.link.state === "off", "stopped");
  assert.equal(share.host.getState(PROJECT), null);
  await guest.closed;
  assert.equal(share.host.getServerAddress(), null);
});
