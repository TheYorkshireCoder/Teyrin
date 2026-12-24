import assert from "node:assert/strict";
import { createHash, randomBytes, X509Certificate } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import { request } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Duplex } from "node:stream";
import test, { type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { connect, type TLSSocket } from "node:tls";

import { CompanionAuthStoreV1 } from "../src/main/companion-auth.js";
import { loadPhoneLinkIdentity } from "../src/main/phone-link-identity.js";
import { LinkStream } from "../src/main/phone-link.js";
import {
  codec,
  relayUrl,
  startComputer as startComputerIn,
  startLink,
} from "./phone-link-fixture.js";

async function temporaryFolder(t: TestContext): Promise<string> {
  const folder = await mkdtemp(join(tmpdir(), "teyrin-phone-link-"));
  t.after(() => rm(folder, { force: true, recursive: true }));
  return folder;
}

/** What a phone does: open a socket to the link and speak TLS through it. */
async function dial(serverUrl: string): Promise<TLSSocket> {
  const link = await import("@teyrin/companion-protocol/link");
  const { host } = new URL(serverUrl);
  const dot = host.indexOf(".");
  const socket = new WebSocket(
    `ws://${host.slice(dot + 1)}/v1/phone/${host.slice(0, dot)}`,
  );
  socket.binaryType = "arraybuffer";
  const stream = new LinkStream(link, (type, payload) => {
    if (type === link.LINK_FRAME_CLOSE) socket.close(1000);
    else if (socket.readyState === WebSocket.OPEN)
      socket.send(link.encodePhoneFrame(type, payload));
  });
  socket.addEventListener("message", ({ data }) => {
    const frame = link.decodePhoneFrame(new Uint8Array(data as ArrayBuffer))!;
    if (frame.type === link.LINK_FRAME_DATA) stream.linkData(frame.payload);
    else if (frame.type === link.LINK_FRAME_CREDIT)
      stream.linkCredit(link.decodeCredit(frame.payload));
    else stream.linkClosed();
  });
  // Wrangler's local proxy passes on a goodbye without ending the connection,
  // so "close" may never come. A phone takes the goodbye as the end too.
  const goodbye = setInterval(() => {
    if (socket.readyState < WebSocket.CLOSING) return;
    clearInterval(goodbye);
    stream.linkClosed();
  }, 10);
  await new Promise<void>((resolve, reject) => {
    socket.addEventListener("open", () => resolve());
    socket.addEventListener("error", () => reject(new Error("refused")));
  });
  const tls = connect({ rejectUnauthorized: false, socket: stream });
  tls.on("error", () => undefined);
  await once(tls, "secureConnect");
  return tls;
}

function certificateOf(tls: TLSSocket): string {
  const { raw } = tls.getPeerCertificate();
  return `cert_${createHash("sha256").update(raw).digest("base64url")}`;
}

async function ask(
  connection: Duplex,
  path: string,
  options: { body?: unknown; method?: string; token?: string } = {},
): Promise<{ body: Buffer; status: number }> {
  const req = request({
    createConnection: () => connection,
    headers: options.token ? { Authorization: `Bearer ${options.token}` } : {},
    host: "computer",
    method: options.method ?? "GET",
    path,
  });
  req.end(
    options.body === undefined ? undefined : JSON.stringify(options.body),
  );
  const [response] = (await once(req, "response")) as [IncomingMessage];
  const chunks: Buffer[] = [];
  for await (const chunk of response) chunks.push(chunk as Buffer);
  return { body: Buffer.concat(chunks), status: response.statusCode! };
}

async function startComputer(t: TestContext, address: string) {
  const computer = await startComputerIn(await temporaryFolder(t), address);
  t.after(() => computer.stop());
  return computer;
}

test("a computer keeps one identity, and replaces one it can't read only if told", async (t) => {
  const path = join(await temporaryFolder(t), "phone-link.enc");
  const first = await loadPhoneLinkIdentity({ ...codec, path });
  const second = await loadPhoneLinkIdentity({ ...codec, path });
  assert.equal(second.linkId, first.linkId);
  assert.equal(second.fingerprint, first.fingerprint);
  assert.doesNotMatch(await readFile(path, "utf8"), /PRIVATE KEY/u);

  const certificate = new X509Certificate(first.certificatePem);
  assert.equal(certificate.verify(certificate.publicKey), true);

  await writeFile(path, "damaged");
  await assert.rejects(
    loadPhoneLinkIdentity({ ...codec, path }),
    /Remove your paired phones/u,
  );
  assert.equal(await readFile(path, "utf8"), "damaged");
  const replaceUnreadable = true;
  const fresh = await loadPhoneLinkIdentity({
    ...codec,
    path,
    replaceUnreadable,
  });
  assert.notEqual(fresh.linkId, first.linkId);
  assert.equal(await readFile(`${path}.unreadable`, "utf8"), "damaged");
  const again = await loadPhoneLinkIdentity({
    ...codec,
    path,
    replaceUnreadable,
  });
  assert.equal(again.linkId, fresh.linkId);
});

test("the pairing code fits, however long the computer's name is", async (t) => {
  const folder = await temporaryFolder(t);
  const identity = await loadPhoneLinkIdentity({
    ...codec,
    path: join(folder, "phone-link.enc"),
  });
  const auth = await CompanionAuthStoreV1.create({
    ...codec,
    vaultPath: join(folder, "devices.enc"),
  });
  const serverUrl = `https://${identity.linkId}.link.teyrin.app`;
  for (const name of ["Mac", "é".repeat(80), "a very long name ".repeat(9)]) {
    const { payload } = auth.issuePairingSession(
      serverUrl,
      name,
      identity.fingerprint,
    );
    const paired = await auth.exchangePairingCode({
      appVersion: "1.0.0",
      deviceName: "Phone",
      pairingCode: payload.pairingCode,
      platform: "android",
    });
    assert.equal(paired.hostName, name);
  }
});

test("a phone pairs, reads, sends and streams through the link, until it is removed", async (t) => {
  const relay = await startLink();
  t.after(() => relay.stop());
  const { auth, file, identity, link, server, uploads } = await startComputer(
    t,
    relayUrl(relay),
  );
  assert.equal(await link.waitUntilOnline(5_000), true);
  const { fingerprint, serverUrl } = link.address;

  const first = await dial(serverUrl);
  assert.equal(certificateOf(first), fingerprint);
  assert.equal(identity.fingerprint, fingerprint);
  assert.equal((await ask(first, "/api/v1/bootstrap")).status, 401);

  const { payload } = auth.issuePairingSession(serverUrl, "Mac", fingerprint);
  const paired = await ask(await dial(serverUrl), "/api/v1/pair", {
    body: {
      appVersion: "1.4.2",
      deviceName: "Pixel",
      pairingCode: payload.pairingCode,
      platform: "android",
    },
    method: "POST",
  });
  assert.equal(paired.status, 200);
  const { accessToken: token, deviceId } = JSON.parse(
    paired.body.toString(),
  ) as { accessToken: string; deviceId: string };

  // Both far larger than what may be on the way at once, and both together.
  const dataBase64 = randomBytes(5 * 1024 * 1024).toString("base64");
  const [download, upload] = await Promise.all([
    ask(await dial(serverUrl), "/api/v1/artifacts/a/v1/download", { token }),
    ask(await dial(serverUrl), "/api/v1/attachments", {
      body: { dataBase64, fileName: "photo.png", mimeType: "image/png" },
      method: "POST",
      token,
    }),
  ]);
  assert.equal(download.status, 200);
  assert.ok(download.body.equals(file));
  assert.equal(upload.status, 201, upload.body.toString());
  assert.ok(uploads[0]!.includes(dataBase64));

  // The live stream, then the owner removes the phone.
  const live = await dial(serverUrl);
  live.write(
    [
      "GET /api/v1/ws?lastEventId=0 HTTP/1.1",
      "Host: computer",
      "Connection: Upgrade",
      "Upgrade: websocket",
      "Sec-WebSocket-Version: 13",
      `Sec-WebSocket-Key: ${randomBytes(16).toString("base64")}`,
      `Authorization: Bearer ${token}`,
      "\r\n",
    ].join("\r\n"),
  );
  const [answer] = (await once(live, "data")) as [Buffer];
  assert.match(answer.toString("latin1"), /^HTTP\/1\.1 101 /u);
  assert.equal(server.connectedClientCount, 1);
  live.resume();
  await auth.revokeDevice(deviceId);
  server.disconnectDevice(deviceId);
  await once(live, "close");
  const after = await ask(await dial(serverUrl), "/api/v1/bootstrap", {
    token,
  });
  assert.equal(after.status, 401);

  // Turning it off closes the door.
  link.stop();
  await assert.rejects(dial(serverUrl), /refused/u);
});

test("phones that vanish at any moment leave nothing behind", async (t) => {
  const relay = await startLink();
  t.after(() => relay.stop());
  const { auth, link } = await startComputer(t, relayUrl(relay));
  assert.equal(await link.waitUntilOnline(5_000), true);
  const { fingerprint, serverUrl } = link.address;
  const { payload } = auth.issuePairingSession(serverUrl, "Mac", fingerprint);
  const { accessToken: token } = await auth.exchangePairingCode({
    appVersion: "1.0.0",
    deviceName: "Phone",
    pairingCode: payload.pairingCode,
    platform: "android",
  });
  for (let round = 0; round < 6; round += 1) {
    await Promise.all(
      Array.from({ length: 8 }, async (_, index) => {
        const phone = await dial(serverUrl);
        const upload = index % 2 === 0;
        phone.write(
          `${upload ? "POST /api/v1/attachments" : "GET /api/v1/artifacts/a/v1/download"} HTTP/1.1\r\nHost: computer\r\nAuthorization: Bearer ${token}\r\nContent-Length: ${upload ? 9_000_000 : 0}\r\n\r\n`,
        );
        if (upload) phone.write(Buffer.alloc(700_000 * index, 32));
        phone.resume();
        await sleep(index * round * 3);
        phone.destroy();
      }),
    );
  }
  // Junk instead of TLS, and TLS cut short.
  const protocol = await import("@teyrin/companion-protocol/link");
  await Promise.all(
    [randomBytes(4_000), Buffer.from("160301", "hex")].map(async (junk) => {
      const { host } = new URL(serverUrl);
      const dot = host.indexOf(".");
      const socket = new WebSocket(
        `ws://${host.slice(dot + 1)}/v1/phone/${host.slice(0, dot)}`,
      );
      await once(socket, "open");
      socket.send(protocol.encodePhoneFrame(protocol.LINK_FRAME_DATA, junk));
      await sleep(100);
      socket.close(1000);
    }),
  );
  // Every place is free again, which it wouldn't be if any had been left open.
  const phones = await Promise.all(
    Array.from({ length: 32 }, () => dial(serverUrl)),
  );
  const answers = await Promise.all(
    phones.map((phone) => ask(phone, "/api/v1/health")),
  );
  assert.ok(answers.every(({ status }) => status === 200));
});

test("the computer finds its way back after the link goes away", async (t) => {
  const relay = await startLink();
  let stopped = false;
  t.after(() => (stopped ? undefined : relay.stop()));
  const { link } = await startComputer(t, relayUrl(relay));
  assert.equal(await link.waitUntilOnline(5_000), true);
  const phone = await dial(link.address.serverUrl);
  phone.resume();
  const closed = once(phone, "close");
  link.reconnect();
  await closed;
  assert.equal(await link.waitUntilOnline(5_000), true);
  assert.equal(
    (await ask(await dial(link.address.serverUrl), "/api/v1/health")).status,
    200,
  );

  stopped = true;
  await relay.stop();
  link.reconnect();
  assert.equal(await link.waitUntilOnline(300), false);
  assert.notEqual(link.state, "online");
});

test("neither end can send more than the other has room for", async () => {
  const link = await import("@teyrin/companion-protocol/link");
  let sent = 0;
  let credited = 0;
  const stream = new LinkStream(link, (type, payload) => {
    if (type === link.LINK_FRAME_DATA) sent += payload!.length;
    if (type === link.LINK_FRAME_CREDIT)
      credited += link.decodeCredit(payload!);
  });
  stream.write(Buffer.alloc(3 * link.LINK_WINDOW_BYTES));
  assert.equal(sent, link.LINK_WINDOW_BYTES);
  stream.linkCredit(link.LINK_CREDIT_STEP_BYTES);
  assert.equal(sent, link.LINK_WINDOW_BYTES + link.LINK_CREDIT_STEP_BYTES);

  // Nobody is reading, so no more is asked for, and more is an error.
  const chunk = new Uint8Array(link.LINK_MAX_CHUNK_BYTES);
  const fits = link.LINK_WINDOW_BYTES / chunk.length;
  for (let index = 0; index < fits; index += 1) stream.linkData(chunk);
  assert.equal(credited, 0);
  assert.equal(stream.destroyed, false);
  stream.linkData(chunk);
  assert.equal(stream.destroyed, true);

  const greedy = new LinkStream(link, () => undefined);
  greedy.linkCredit(1);
  assert.equal(greedy.destroyed, true);
  await sleep(0);
});
