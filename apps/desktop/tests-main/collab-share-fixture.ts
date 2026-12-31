import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  CollabHostService,
  type CollabItemV1,
} from "../src/main/collab-host.js";
import { CollabShareLinkV1 } from "../src/main/collab-share-link.js";
import { loadPhoneLinkIdentity } from "../src/main/phone-link-identity.js";
import { codec, relayUrl, startLink } from "./phone-link-fixture.js";

// A real shared project on the real link, for the tests of either end.

export const PROJECT = "project_kitchen";
export const PLAN_FILE = Buffer.from("# Kitchen plan\n\n- Order the **oak**\n");
export const BIG_FILE = Buffer.alloc(3 * 1024 * 1024 + 17, "teyrin ");

export function projectItems(): CollabItemV1[] {
  const at = "2026-12-30T09:00:00.000Z";
  return [
    { id: "chat_quotes", kind: "chat", title: "Quotes", updatedAt: at },
    { id: "chat_budget", kind: "chat", title: "My budget", updatedAt: at },
    {
      chatIds: ["chat_quotes"],
      fileName: "Kitchen plan.md",
      id: "artifact_plan",
      kind: "file",
      sizeBytes: PLAN_FILE.length,
      title: "Kitchen plan",
      updatedAt: at,
    },
    {
      chatIds: ["chat_budget"],
      fileName: "Budget.xlsx",
      id: "artifact_budget",
      kind: "file",
      sizeBytes: 10,
      title: "Budget",
      updatedAt: at,
    },
    {
      fileName: "photos.zip",
      id: "file_photos",
      kind: "file",
      sizeBytes: BIG_FILE.length,
      title: "photos.zip",
      updatedAt: at,
      uploaded: true,
    },
  ];
}

export async function startShare(shareOrigin?: string) {
  const folder = await mkdtemp(join(tmpdir(), "teyrin-share-"));
  const relay = await startLink(shareOrigin);
  const items = projectItems();
  const chats: Record<string, string> = {
    chat_budget: "The most I can spend is £9,000.",
    chat_quotes: [
      "| Firm | Price |",
      "| --- | --- |",
      "| Oakley | £8,200 |",
      "",
      "Oakley is **the cheapest**.",
    ].join("\n"),
  };
  const read: string[] = [];
  let link: CollabShareLinkV1 | undefined;
  const openHost = async () => {
    const host = await CollabHostService.create({
      content: {
        list: () => items,
        readChat: async (_project, id) => {
          read.push(id);
          return {
            messages: [
              { content: "Which quote is best?", role: "user" },
              { content: chats[id]!, role: "assistant" },
            ],
            title: items.find((item) => item.id === id)!.title,
          };
        },
        readFile: (_project, id) => {
          read.push(id);
          return id === "artifact_plan"
            ? {
                bytes: PLAN_FILE,
                fileName: "Kitchen plan.md",
                mimeType: "text/markdown",
              }
            : {
                bytes: BIG_FILE,
                fileName: "photos.zip",
                mimeType: "application/zip",
              };
        },
      },
      encryption: {
        available: () => true,
        decrypt: (value) => codec.decrypt(value).toString("utf8"),
        encrypt: (value) => codec.encrypt(Buffer.from(value, "utf8")),
      },
      scope: {
        tenantId: "tenant_personal",
        userId: "owner_1",
        workspaceId: "workspace_default",
      },
      shareLink: () => link,
      userDataDirectory: folder,
    });
    link = new CollabShareLinkV1({
      host,
      loadIdentity: () =>
        loadPhoneLinkIdentity({
          ...codec,
          path: join(folder, "share-link.enc"),
        }),
      relayUrl: relayUrl(relay),
      retryMs: 50,
    });
    await link.sync();
    return host;
  };
  const closeHost = async (host: CollabHostService) => {
    link?.close();
    link = undefined;
    await host.close();
  };
  let host = await openHost();
  return {
    chats,
    closeHost: () => closeHost(host),
    get host() {
      return host;
    },
    items,
    get link() {
      return link!;
    },
    read,
    relay,
    /** As when Teyrin is closed and opened again. */
    restart: async () => {
      await closeHost(host);
      host = await openHost();
    },
    stop: async () => {
      await closeHost(host);
      await relay.stop();
      await rm(folder, { force: true, recursive: true });
    },
  };
}

export type Share = Awaited<ReturnType<typeof startShare>>;

export async function waitFor(isTrue: () => boolean, what: string) {
  const until = Date.now() + 10_000;
  while (!isTrue()) {
    if (Date.now() > until) throw new Error(`Never happened: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}
