import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { once } from "node:events";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import {
  linkIdFromKeyHash,
  linkProofText,
} from "@teyrin/companion-protocol/link";
import { unstable_dev } from "wrangler";

/** Stands in for the website a guest's page is on. */
export const SHARE_ORIGIN = "http://localhost:4199";

/** The service itself, in Cloudflare's own runtime, on this computer. */
export async function startLink(shareOrigin = SHARE_ORIGIN) {
  const worker = await unstable_dev(
    fileURLToPath(new URL("../dist/worker.js", import.meta.url)),
    {
      config: fileURLToPath(new URL("../wrangler.toml", import.meta.url)),
      experimental: { disableExperimentalWarning: true, testMode: true },
      ip: "127.0.0.1",
      local: true,
      logLevel: "error",
      persist: false,
      vars: { REPORT_TO: "reports@example.com", SHARE_ORIGIN: shareOrigin },
    },
  );
  const host = `127.0.0.1:${worker.port}`;
  return { host, stop: () => worker.stop(), url: `ws://${host}` };
}

export function computerKey() {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const raw = Buffer.from(publicKey.export({ format: "jwk" }).x, "base64url");
  const linkId = linkIdFromKeyHash(createHash("sha256").update(raw).digest());
  return { linkId, privateKey, raw };
}

/** A socket whose messages can be waited for one at a time. */
export function openSocket(url, options) {
  const socket = new WebSocket(url, options);
  socket.binaryType = "arraybuffer";
  const queue = [];
  const waiting = [];
  socket.addEventListener("message", ({ data }) => {
    const message = typeof data === "string" ? data : new Uint8Array(data);
    const next = waiting.shift();
    if (next) next(message);
    else queue.push(message);
  });
  const closed = once(socket, "close").then(([event]) => event.code);
  // A refused socket also reports an error. Tests look at `opened` for that.
  socket.addEventListener("error", () => undefined);
  return {
    closed,
    /**
     * Resolves once the link has said goodbye. Wrangler's local proxy doesn't
     * always end the connection after a close, so `closed` can wait for ever.
     */
    leaving: async () => {
      while (socket.readyState < WebSocket.CLOSING) await setTimeout(10);
    },
    next: () =>
      queue.length > 0
        ? Promise.resolve(queue.shift())
        : new Promise((resolve) => waiting.push(resolve)),
    opened: new Promise((resolve, reject) => {
      socket.addEventListener("open", () => resolve());
      socket.addEventListener("error", () => reject(new Error("refused")));
    }),
    pending: queue,
    socket,
  };
}

export function prove(key, host, nonce) {
  return JSON.stringify({
    publicKey: key.raw.toString("base64url"),
    signature: sign(
      null,
      Buffer.from(linkProofText(host, key.linkId, nonce)),
      key.privateKey,
    ).toString("base64url"),
    type: "prove",
  });
}

export async function connectComputer(link, key = computerKey()) {
  const computer = openSocket(`${link.url}/v1/computer/${key.linkId}`);
  await computer.opened;
  const { nonce } = JSON.parse(await computer.next());
  computer.socket.send(prove(key, link.host, nonce));
  const ready = JSON.parse(await computer.next());
  if (ready.type !== "ready") throw new Error("not ready");
  return { ...computer, key };
}

export async function connectPhone(link, linkId) {
  const phone = openSocket(`${link.url}/v1/phone/${linkId}`);
  await phone.opened;
  return phone;
}

/** A guest's browser, which always says which website it is on. */
export function connectGuest(link, linkId, origin = SHARE_ORIGIN) {
  return openSocket(`${link.url}/v1/guest/${linkId}`, {
    headers: { Origin: origin },
  });
}
