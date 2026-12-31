import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

import { CompanionAuthStoreV1 } from "../src/main/companion-auth.js";
import { CompanionServerV1 } from "../src/main/companion-server.js";
import { loadPhoneLinkIdentity } from "../src/main/phone-link-identity.js";
import { PhoneLinkV1 } from "../src/main/phone-link.js";

// The real link and the real phone server, for the desktop tests and for
// scripts/test-phone-link.mjs, which runs the phone app's own code against them.

export const codec = {
  decrypt: (ciphertext: Buffer) => Buffer.from(ciphertext).reverse(),
  encrypt: (plaintext: Buffer) => Buffer.from(plaintext).reverse(),
};

export interface LocalLink {
  readonly host: string;
  readonly stop: () => Promise<void>;
}

/** The real service, running on this computer. */
export async function startLink(shareOrigin?: string): Promise<LocalLink> {
  // Run from here by the browser tests, and from test-dist by the others.
  let root = __dirname;
  while (!existsSync(join(root, "pnpm-workspace.yaml"))) root = dirname(root);
  const helpers = join(root, "services/phone-link/test/helpers.mjs");
  const module = (await import(pathToFileURL(helpers).href)) as {
    startLink: (shareOrigin?: string) => Promise<LocalLink>;
  };
  return module.startLink(shareOrigin);
}

/** By name, because an address like `<id>.127.0.0.1` isn't a valid one. */
export function relayUrl(relay: LocalLink): string {
  return `http://localhost:${new URL(`http://${relay.host}`).port}`;
}

export async function startComputer(folder: string, address: string) {
  const auth = await CompanionAuthStoreV1.create({
    ...codec,
    vaultPath: join(folder, "companion-devices.enc"),
  });
  const file = randomBytes(6 * 1024 * 1024);
  const uploads: string[] = [];
  const server = await CompanionServerV1.create({
    auth,
    bridge: {
      downloadArtifact: async () => ({
        bytes: file,
        fileName: "report.pdf",
        mimeType: "application/pdf",
      }),
      getHostName: () => "teyrin-host",
      listPendingApprovals: () => [],
      uploadAttachment: async (upload: unknown) => {
        uploads.push(JSON.stringify(upload));
        return {
          conversationId: "conv_1",
          fileId: "file_1",
          fileName: "photo.png",
        };
      },
    } as never,
    pingIntervalMs: 0,
    port: 0,
  });
  await server.start();
  const identity = await loadPhoneLinkIdentity({
    ...codec,
    path: join(folder, "phone-link.enc"),
  });
  const link = await PhoneLinkV1.create({
    identity,
    relayUrl: address,
    retryMs: 50,
  });
  const start = () =>
    link.start(
      server.acceptLinkConnections({
        certificatePem: identity.certificatePem,
        privateKeyPem: identity.tlsPrivateKeyPem,
      }),
    );
  start();
  const stop = async () => {
    link.stop();
    await server.stop();
  };
  return { auth, file, identity, link, server, start, stop, uploads };
}
