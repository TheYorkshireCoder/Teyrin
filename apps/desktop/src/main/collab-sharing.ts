import { app, Notification, powerMonitor, safeStorage } from "electron";
import { join } from "node:path";

import {
  CollabHostService,
  type CollabContentProviderV1,
  type CollabHostChangeV1,
  type CollabHostServiceOptionsV1,
} from "./collab-host.js";
import { CollabShareLinkV1 } from "./collab-share-link.js";
import type { FounderDesktopRuntime } from "./founder-runtime.js";
import { loadPhoneLinkIdentity } from "./phone-link-identity.js";
import { readPhoneLinkUrl } from "./phone-link.js";

/** Reading a project's chats takes work, and guests' pages ask often. */
const LIST_KEPT_MS = 5_000;
/** Somebody writing a lot shouldn't fill the owner's screen. */
const NOTIFY_EVERY_MS = 10_000;

export interface CollabSharingV1 {
  readonly host: CollabHostService;
  close(): Promise<void>;
}

/** Project sharing: the server, the connection guests use, and what's shared. */
export async function startCollabSharing(input: {
  readonly onChanged: (change: CollabHostChangeV1) => void;
  readonly onOpen: () => void;
  readonly runtime: () => FounderDesktopRuntime;
  readonly scope: CollabHostServiceOptionsV1["scope"];
}): Promise<CollabSharingV1> {
  /** Made after the server, which asks for it only once somebody shares. */
  const connection: { link?: CollabShareLinkV1 } = {};
  const lastNotice = new Map<string, number>();
  const notify = (projectId: string, title: string, body: string) => {
    const now = Date.now();
    if (now - (lastNotice.get(projectId) ?? 0) < NOTIFY_EVERY_MS) return;
    if (!Notification.isSupported()) return;
    lastNotice.set(projectId, now);
    const notice = new Notification({ body, title });
    notice.on("click", input.onOpen);
    notice.show();
  };
  const host = await CollabHostService.create({
    content: contentProvider(input.runtime),
    encryption: {
      available: () => safeStorage.isEncryptionAvailable(),
      decrypt: (encrypted) => safeStorage.decryptString(encrypted),
      encrypt: (plaintext) => safeStorage.encryptString(plaintext),
    },
    onChanged: input.onChanged,
    onRoomEvent: (projectId, { author, payload }) => {
      if (author.kind !== "collaborator" || payload.type !== "message.posted") {
        return;
      }
      const project = host.getProjectShare(projectId)?.name ?? "a project";
      notify(
        projectId,
        `${author.displayName} wrote in ${project}`,
        payload.text.slice(0, 140),
      );
    },
    scope: input.scope,
    shareLink: () => connection.link,
    userDataDirectory: app.getPath("userData"),
  });
  const link = new CollabShareLinkV1({
    host,
    loadIdentity: () =>
      loadPhoneLinkIdentity({
        decrypt: (ciphertext) =>
          Buffer.from(safeStorage.decryptString(ciphertext), "base64"),
        encrypt: (plaintext) =>
          safeStorage.encryptString(plaintext.toString("base64")),
        path: join(app.getPath("userData"), "secure", "share-link.enc"),
        // Old invites stop working, and the owner can make new ones.
        replaceUnreadable: true,
      }),
    relayUrl: readPhoneLinkUrl(app.getAppPath()),
  });
  connection.link = link;
  const reconnect = () => link.reconnect();
  powerMonitor.on("resume", reconnect);
  // Whatever was shared before a restart is shared again without being asked.
  void link.sync();
  return {
    close: async () => {
      powerMonitor.off("resume", reconnect);
      link.close();
      await host.close();
    },
    host,
  };
}

function contentProvider(
  runtime: () => FounderDesktopRuntime,
): CollabContentProviderV1 {
  let kept:
    | {
        readonly at: number;
        readonly items: ReturnType<CollabContentProviderV1["list"]>;
        readonly projectId: string;
      }
    | undefined;
  return {
    list: (projectId) => {
      if (
        kept?.projectId !== projectId ||
        Date.now() - kept.at > LIST_KEPT_MS
      ) {
        kept = {
          at: Date.now(),
          items: runtime().listShareableItems(projectId),
          projectId,
        };
      }
      return kept.items;
    },
    readChat: async (projectId, chatId) => {
      const chat = await runtime().getConversation(chatId, undefined, {
        projectId,
      });
      return {
        messages: chat.messages.flatMap(({ content, replaced, role }) =>
          replaced || !content.trim() ? [] : [{ content, role }],
        ),
        title: chat.title,
      };
    },
    readFile: (projectId, fileId) =>
      runtime().readShareableFile(projectId, fileId),
  };
}
