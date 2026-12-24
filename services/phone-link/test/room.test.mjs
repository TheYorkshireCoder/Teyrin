import assert from "node:assert/strict";
import { test } from "node:test";

import {
  encodePhoneFrame,
  LINK_FRAME_DATA,
} from "@teyrin/companion-protocol/link";

import { DAILY_BYTES, LinkRoom, MAX_CONNECTIONS } from "../dist/room.js";

function fakeSocket(state) {
  const socket = {
    close: (code) => (socket.code = code),
    getState: () => state,
    send: () => undefined,
    setState: (next) => (state = next),
  };
  return socket;
}

function room({ usage, now = Date.parse("2026-12-24T10:00:00Z") } = {}) {
  const sockets = [fakeSocket({ nextStream: 1, role: "computer" })];
  const host = {
    clock: now,
    loadUsage: () => host.saved,
    now: () => host.clock,
    saved: usage,
    saveUsage: (next) => (host.saved = next),
    sockets: () => sockets,
  };
  return { host, link: new LinkRoom(host), sockets };
}

test("one computer can't use more than a day's share", async () => {
  const { host, link, sockets } = room({
    usage: { bytes: DAILY_BYTES - 10, day: "2026-12-24", messages: 5 },
  });
  const phone = fakeSocket({ role: "phone", stream: 1 });
  sockets.push(phone);
  await link.message(phone, encodePhoneFrame(LINK_FRAME_DATA, Buffer.alloc(9)));
  assert.equal(phone.code, undefined);
  await link.message(phone, encodePhoneFrame(LINK_FRAME_DATA, Buffer.alloc(9)));
  assert.equal(phone.code, 4008);
  assert.equal(host.saved.messages, 7);
  assert.deepEqual(link.checkPhone(), {
    error: "daily_limit",
    ok: false,
    status: 429,
  });
  // Reconnecting, or the room having slept, doesn't start the day again.
  assert.equal(new LinkRoom(host).checkPhone().ok, false);
  host.clock += 24 * 60 * 60_000;
  assert.equal(link.checkPhone().ok, true);
});

test("connections to one computer are limited", () => {
  const { link, sockets } = room();
  for (let index = 0; index < MAX_CONNECTIONS; index += 1) {
    const admission = link.checkPhone();
    assert.equal(admission.ok, true);
    const phone = fakeSocket();
    link.admitPhone(phone, admission.stream);
    sockets.push(phone);
  }
  assert.equal(link.checkPhone().error, "too_many_connections");
  link.closed(sockets.at(-1));
  assert.deepEqual(link.checkPhone(), { ok: true, stream: 33 });
});
