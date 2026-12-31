import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import {
  decodeComputerFrame,
  encodeComputerFrame,
  encodeCredit,
  encodePhoneFrame,
  LINK_FRAME_CLOSE,
  LINK_FRAME_CREDIT,
  LINK_FRAME_DATA,
  LINK_FRAME_OPEN,
  LINK_MAX_CHUNK_BYTES,
} from "@teyrin/companion-protocol/link";

import {
  computerKey,
  connectComputer,
  connectGuest,
  connectPhone,
  openSocket,
  prove,
  SHARE_ORIGIN,
  startLink,
} from "./helpers.mjs";

let link;
before(async () => {
  link = await startLink();
});
after(() => link?.stop());

const bytes = (text) => new TextEncoder().encode(text);
const get = (path, headers) => fetch(`http://${link.host}${path}`, { headers });

test("carries bytes both ways and keeps two phones apart", async () => {
  const computer = await connectComputer(link);
  const first = await connectPhone(link, computer.key.linkId);
  const second = await connectPhone(link, computer.key.linkId);
  const opened = [await computer.next(), await computer.next()].map(
    decodeComputerFrame,
  );
  assert.deepEqual(
    opened.map(({ stream, type }) => [type, stream]),
    [
      [LINK_FRAME_OPEN, 1],
      [LINK_FRAME_OPEN, 2],
    ],
  );

  second.socket.send(encodePhoneFrame(LINK_FRAME_DATA, bytes("hello")));
  const heard = decodeComputerFrame(await computer.next());
  assert.equal(heard.stream, 2);
  assert.equal(Buffer.from(heard.payload).toString(), "hello");

  const large = new Uint8Array(LINK_MAX_CHUNK_BYTES).fill(7);
  computer.socket.send(encodeComputerFrame(LINK_FRAME_DATA, 1, large));
  assert.deepEqual(
    await first.next(),
    encodePhoneFrame(LINK_FRAME_DATA, large),
  );
  computer.socket.send(
    encodeComputerFrame(LINK_FRAME_CREDIT, 2, encodeCredit(5)),
  );
  assert.deepEqual(
    await second.next(),
    encodePhoneFrame(LINK_FRAME_CREDIT, encodeCredit(5)),
  );
  assert.equal(first.pending.length, 0);

  first.socket.close(1000);
  const closed = decodeComputerFrame(await computer.next());
  assert.deepEqual([closed.type, closed.stream], [LINK_FRAME_CLOSE, 1]);
  computer.socket.send(encodeComputerFrame(LINK_FRAME_CLOSE, 2));
  assert.equal(await second.closed, 1000);
  computer.socket.close(1000);
});

test("only the holder of the key can answer on an address", async () => {
  const owner = computerKey();
  const thief = computerKey();
  const attempts = [
    // Someone else's key, their own signature.
    (nonce) => prove({ ...thief, linkId: owner.linkId }, link.host, nonce),
    // The right public key, signed by another.
    (nonce) =>
      prove({ ...owner, privateKey: thief.privateKey }, link.host, nonce),
    // An answer given to a different link, passed on.
    (nonce) => prove(owner, "evil.example", nonce),
    // An answer to an earlier question.
    () => prove(owner, link.host, "A".repeat(43)),
    () => "not json",
    () => encodeComputerFrame(LINK_FRAME_DATA, 1, bytes("x")),
  ];
  for (const attempt of attempts) {
    const socket = openSocket(`${link.url}/v1/computer/${owner.linkId}`);
    await socket.opened;
    const { nonce } = JSON.parse(await socket.next());
    socket.socket.send(attempt(nonce));
    assert.equal(await socket.closed, 4001);
  }
  // Before a computer has proved itself, no phone can reach it.
  const unproven = openSocket(`${link.url}/v1/computer/${owner.linkId}`);
  await unproven.opened;
  await assert.rejects(connectPhone(link, owner.linkId));
  unproven.socket.close(1000);
});

test("a thief can't push the real computer off its address", async () => {
  const computer = await connectComputer(link);
  for (let index = 0; index < 8; index += 1) {
    const thief = openSocket(`${link.url}/v1/computer/${computer.key.linkId}`);
    await thief.opened;
    if (index % 2) thief.socket.send("nonsense");
  }
  const phone = await connectPhone(link, computer.key.linkId);
  phone.socket.send(encodePhoneFrame(LINK_FRAME_DATA, bytes("still here")));
  await computer.next();
  const heard = decodeComputerFrame(await computer.next());
  assert.equal(Buffer.from(heard.payload).toString(), "still here");
  computer.socket.close(1000);
});

test("a computer that reconnects takes over, and old phones are told", async () => {
  const before = await connectComputer(link);
  const phone = await connectPhone(link, before.key.linkId);
  const now = await connectComputer(link, before.key);
  assert.equal(await before.closed, 4000);
  await phone.leaving();
  const again = await connectPhone(link, before.key.linkId);
  const opened = decodeComputerFrame(await now.next());
  assert.deepEqual([opened.type, opened.stream], [LINK_FRAME_OPEN, 1]);

  now.socket.close(1000);
  await again.leaving();
  await assert.rejects(connectPhone(link, before.key.linkId));
});

test("anything out of place is refused", async () => {
  const computer = await connectComputer(link);
  for (const message of [
    "text",
    new Uint8Array(0),
    encodePhoneFrame(LINK_FRAME_OPEN),
    encodePhoneFrame(LINK_FRAME_CLOSE),
    encodePhoneFrame(LINK_FRAME_DATA),
    encodePhoneFrame(9, bytes("x")),
    encodePhoneFrame(LINK_FRAME_DATA, new Uint8Array(LINK_MAX_CHUNK_BYTES + 1)),
  ]) {
    const phone = await connectPhone(link, computer.key.linkId);
    phone.socket.send(message);
    assert.equal(await phone.closed, 1008);
  }

  const { linkId } = computer.key;
  assert.equal((await get("/")).status, 404);
  assert.equal((await get("/v1/phone/short")).status, 404);
  assert.equal((await get(`/v1/phone/${linkId}`)).status, 426);
  const page = await get(`/v1/phone/${linkId}`, {
    Origin: "https://evil.example",
    Upgrade: "websocket",
  }).catch(() => undefined);
  assert.notEqual(page?.status, 101);
  computer.socket.close(1000);
});

test("a computer's keep-alive is answered without waking the room", async () => {
  const computer = await connectComputer(link);
  computer.socket.send("ping");
  assert.equal(await computer.next(), "pong");
  computer.socket.close(1000);
});

test("a guest gets in only from the share page, and is told when nobody is home", async () => {
  const computer = await connectComputer(link);
  const { linkId } = computer.key;
  const guest = connectGuest(link, linkId);
  await guest.opened;
  assert.equal(
    decodeComputerFrame(await computer.next()).type,
    LINK_FRAME_OPEN,
  );
  guest.socket.send(encodePhoneFrame(LINK_FRAME_DATA, bytes("hello")));
  const heard = decodeComputerFrame(await computer.next());
  assert.equal(Buffer.from(heard.payload).toString(), "hello");

  await assert.rejects(
    connectGuest(link, linkId, "https://evil.example").opened,
  );
  await assert.rejects(
    openSocket(`${link.url}/v1/guest/${linkId}`).opened,
    undefined,
    "a guest always says where it is",
  );
  // The share page can't pass itself off as a computer or a phone.
  for (const role of ["computer", "phone"]) {
    await assert.rejects(
      openSocket(`${link.url}/v1/${role}/${linkId}`, {
        headers: { Origin: SHARE_ORIGIN },
      }).opened,
    );
  }
  assert.equal(computer.pending.length, 0);
  computer.socket.close(1000);

  const alone = connectGuest(link, computerKey().linkId);
  assert.equal(await alone.closed, 4003);
});
