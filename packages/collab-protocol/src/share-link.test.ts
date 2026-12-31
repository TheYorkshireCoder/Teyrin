import assert from "node:assert/strict";
import { createECDH } from "node:crypto";
import { test } from "node:test";

import {
  answerShareHandshake,
  SHARE_CANCEL,
  SHARE_DATA,
  SHARE_END,
  SHARE_HEAD,
  SHARE_HELLO_BYTES,
  SHARE_MAX_DATA_BYTES,
  SHARE_REPLY_BYTES,
  shareKeyFingerprint,
  startShareHandshake,
  type ShareKeyV1,
} from "./share-link.js";

const LINK_ID = "abcdefghijklmnopqrstuvwxyz234567";

function computerKey(): ShareKeyV1 {
  const key = createECDH("prime256v1");
  key.generateKeys();
  return {
    agree: (other) => key.computeSecret(other),
    publicKey: key.getPublicKey(),
  };
}

async function connect(options: { readonly computerLinkId?: string } = {}) {
  const key = computerKey();
  const toGuest: Uint8Array[] = [];
  const toComputer: Uint8Array[] = [];
  const handshake = await startShareHandshake({
    fingerprint: await shareKeyFingerprint(key.publicKey),
    linkId: LINK_ID,
  });
  assert.equal(handshake.hello.length, SHARE_HELLO_BYTES);
  const { channel: computer, reply } = await answerShareHandshake({
    hello: handshake.hello,
    key,
    linkId: options.computerLinkId ?? LINK_ID,
    write: (bytes) => void toGuest.push(bytes),
  });
  assert.equal(reply.length, SHARE_REPLY_BYTES);
  const guest = await handshake.finish(
    reply,
    (bytes) => void toComputer.push(bytes),
  );
  return { computer, guest, toComputer, toGuest };
}

const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
const bytes = (value: string) => new TextEncoder().encode(value);

test("a guest and a computer talk privately both ways", async () => {
  const { computer, guest, toComputer, toGuest } = await connect();
  await guest.send(SHARE_HEAD, 1, bytes("the invite token"));
  await guest.send(SHARE_END, 1);
  assert.doesNotMatch(Buffer.concat(toComputer).toString(), /invite/u);
  const heard = await computer.receive(Buffer.concat(toComputer));
  assert.deepEqual(
    heard.map(({ payload, request, type }) => [type, request, text(payload)]),
    [
      [SHARE_HEAD, 1, "the invite token"],
      [SHARE_END, 1, ""],
    ],
  );
  await computer.send(SHARE_CANCEL, 1);
  const [answer] = await guest.receive(toGuest[0]!);
  assert.equal(answer?.type, SHARE_CANCEL);
});

test("messages survive being cut up anywhere, and long data is split", async () => {
  const { computer, guest, toComputer } = await connect();
  const long = new Uint8Array(SHARE_MAX_DATA_BYTES * 2 + 5).map((_, i) => i);
  await Promise.all([guest.sendData(7, long), guest.send(SHARE_END, 8)]);
  const received: Uint8Array[] = [];
  let ended = 0;
  const all = Buffer.concat(toComputer);
  for (let at = 0; at < all.length; at += 1_001) {
    for (const message of await computer.receive(all.subarray(at, at + 1_001)))
      if (message.type === SHARE_DATA) received.push(message.payload);
      else ended += 1;
  }
  assert.equal(received.length, 3);
  assert.equal(ended, 1);
  assert.deepEqual(new Uint8Array(Buffer.concat(received)), long);
});

test("nothing can be changed, repeated, dropped or reflected on the way", async () => {
  for (const interfere of [
    (sent: Uint8Array[]) => {
      sent[0]![10]! ^= 1;
      return sent;
    },
    (sent: Uint8Array[]) => [sent[0]!, sent[0]!],
    (sent: Uint8Array[]) => [sent[1]!],
    (sent: Uint8Array[]) => [sent[1]!, sent[0]!],
  ]) {
    const { computer, guest, toComputer } = await connect();
    await guest.send(SHARE_HEAD, 1, bytes("one"));
    await guest.send(SHARE_HEAD, 2, bytes("two"));
    await assert.rejects(
      computer.receive(Buffer.concat(interfere(toComputer))),
      /tampered/u,
    );
    // Whatever follows is refused too, even if it is genuine.
    await assert.rejects(computer.receive(toComputer[0]!), /has ended/u);
  }
  const { guest, toComputer } = await connect();
  await guest.send(SHARE_HEAD, 1, bytes("one"));
  await assert.rejects(guest.receive(toComputer[0]!), /tampered/u);
});

test("a guest accepts only the computer named in the invite", async () => {
  const handshake = await startShareHandshake({
    fingerprint: await shareKeyFingerprint(computerKey().publicKey),
    linkId: LINK_ID,
  });
  const { reply } = await answerShareHandshake({
    hello: handshake.hello,
    key: computerKey(),
    linkId: LINK_ID,
    write: () => undefined,
  });
  await assert.rejects(
    handshake.finish(reply, () => undefined),
    /not the computer/u,
  );
});

test("somebody who only knows the computer's public key can't answer for it", async () => {
  const real = computerKey();
  const thief = computerKey();
  const handshake = await startShareHandshake({
    fingerprint: await shareKeyFingerprint(real.publicKey),
    linkId: LINK_ID,
  });
  const { channel, reply } = await answerShareHandshake({
    hello: handshake.hello,
    key: { agree: thief.agree, publicKey: real.publicKey },
    linkId: LINK_ID,
    write: () => undefined,
  });
  const sent: Uint8Array[] = [];
  const guest = await handshake.finish(reply, (bytes) => void sent.push(bytes));
  await guest.send(SHARE_HEAD, 1, bytes("the invite token"));
  await assert.rejects(channel.receive(sent[0]!), /tampered/u);
});

test("a connection meant for another address doesn't work", async () => {
  const { computer, guest, toComputer } = await connect({
    computerLinkId: "z".repeat(32),
  });
  await guest.send(SHARE_HEAD, 1);
  await assert.rejects(computer.receive(toComputer[0]!), /tampered/u);
});

test("rubbish is refused", async () => {
  const key = computerKey();
  const answer = (hello: Uint8Array) =>
    answerShareHandshake({
      hello,
      key,
      linkId: LINK_ID,
      write: () => undefined,
    });
  await assert.rejects(answer(new Uint8Array(3)), /not a guest/u);
  // Not a point on the curve.
  await assert.rejects(
    answer(new Uint8Array(SHARE_HELLO_BYTES).fill(4).fill(1, 0, 1)),
  );
  const { computer, guest } = await connect();
  await assert.rejects(
    computer.receive(new Uint8Array([0xff, 0xff, 0xff, 0xff])),
    /damaged/u,
  );
  await assert.rejects(
    guest.send(SHARE_DATA, 1, new Uint8Array(SHARE_MAX_DATA_BYTES + 1)),
    /too long/u,
  );
});
