import type {
  CollabMemberV1,
  CollabSyncEventV1,
} from "@teyrin/collab-protocol";

import {
  CollabConnection,
  joinInvite,
  postRoomEvent,
  RelayHttpError,
  SessionRevokedError,
  type GuestSession,
  type StorageLike,
} from "../collab-client.js";
import { parseShareInvite, type ShareInvite } from "./invite.js";
import { ShareTunnel, TunnelError, type TunnelProblem } from "./tunnel.js";

/** Never looked up: requests go down the private connection instead. */
const COMPUTER = "https://computer.invalid";
const SAVED = "teyrin.share.v1";

export interface SharedItem {
  readonly fileName?: string;
  readonly id: string;
  readonly kind: "chat" | "file";
  readonly sizeBytes?: number;
  readonly title: string;
  readonly updatedAt: string;
}

export interface SharedChat {
  readonly messages: readonly {
    readonly content: string;
    readonly role: "assistant" | "user";
  }[];
  readonly title: string;
}

export interface RoomMessage {
  readonly at: string;
  readonly authorId: string;
  readonly authorName: string;
  readonly id: string;
  readonly text: string;
}

export interface RoomView {
  /** Set once there is no point trying again. */
  readonly ended?: string;
  readonly items?: readonly SharedItem[];
  readonly members: readonly CollabMemberV1[];
  readonly messages: readonly RoomMessage[];
  readonly name: string;
  readonly ownerName: string;
  readonly status: "connecting" | "live" | TunnelProblem;
}

export interface SavedRoom {
  readonly invite: ShareInvite;
  readonly session: GuestSession;
}

/** What to tell somebody, whatever went wrong. */
export function explain(error: unknown): string {
  if (error instanceof TunnelError) return PROBLEMS[error.problem];
  if (error instanceof SessionRevokedError) {
    return "This invite has ended. Ask for a new one.";
  }
  if (error instanceof RelayHttpError) {
    if (error.code === "host_paused") return PROBLEMS.offline;
    if (error.status === 403) return "You can read this project, not write.";
    if (error.status === 404) return "That isn't shared any more.";
  }
  return "That didn't work. Try again.";
}

const PROBLEMS: Readonly<Record<TunnelProblem, string>> = {
  busy: "Too many people are connected to this project, or it has reached its limit for today. Try again later.",
  identity:
    "This isn't the computer that invited you, so nothing was sent to it. Ask for a new invite.",
  network: "The connection dropped. Check you're online and try again.",
  offline:
    "The computer sharing this project isn't connected right now. It has to be on, with Teyrin open.",
};

export function loadSaved(storage: StorageLike): SavedRoom | undefined {
  try {
    const saved = JSON.parse(
      storage.getItem(SAVED) ?? "null",
    ) as SavedRoom | null;
    return saved && Date.parse(saved.session.expiresAt) > Date.now()
      ? saved
      : undefined;
  } catch {
    return undefined;
  }
}

export function forget(storage: StorageLike): void {
  storage.removeItem(SAVED);
}

export async function join(
  input: {
    readonly displayName: string;
    readonly invite: ShareInvite;
    readonly link: string;
  },
  storage: StorageLike,
): Promise<Room> {
  const { displayName, invite, link } = input;
  const tunnel = new ShareTunnel({ ...invite, link });
  try {
    const { session } = await joinInvite(
      { displayName, host: COMPUTER, room: invite.room, token: invite.token },
      tunnel.fetch,
    );
    const saved = { invite, session };
    try {
      storage.setItem(SAVED, JSON.stringify(saved));
    } catch {
      // It only means joining again after a reload.
    }
    return new Room(saved, tunnel);
  } catch (error) {
    tunnel.close();
    throw error;
  }
}

/** A shared project as one guest sees it, kept up to date while it's open. */
export class Room {
  readonly #connection: CollabConnection;
  readonly #listeners = new Set<() => void>();
  readonly #stop = new AbortController();
  readonly #tunnel: ShareTunnel;
  readonly session: GuestSession;
  #isStarted = false;
  #lastSeq = 0;
  #problem: TunnelProblem = "network";
  #view: RoomView = {
    members: [],
    messages: [],
    name: "",
    ownerName: "",
    status: "connecting",
  };

  public constructor({ session }: SavedRoom, tunnel: ShareTunnel) {
    this.session = session;
    this.#tunnel = tunnel;
    this.#connection = new CollabConnection({
      fetchImpl: this.#fetch,
      getLastSeq: () => this.#lastSeq,
      maxBackoffMs: 30_000,
      onEvent: (event) => this.#add([event]),
      onFatal: () => this.#end("Something went wrong here. Reload the page."),
      onLink: (link) => {
        this.#update({
          status:
            link === "live"
              ? "live"
              : link === "connecting"
                ? "connecting"
                : this.#problem,
        });
        if (link === "live") void this.refresh();
      },
      onRevoked: () => this.#end(explain(new SessionRevokedError())),
      onSnapshot: ({ events, members, room }) => {
        this.#update({
          members,
          name: room.name,
          ownerName: room.owner.displayName,
        });
        this.#add(events);
      },
      session,
    });
  }

  public static resume(saved: SavedRoom, link: string): Room {
    return new Room(saved, new ShareTunnel({ ...saved.invite, link }));
  }

  public get view(): RoomView {
    return this.#view;
  }

  public readonly subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };

  public start(): void {
    if (this.#isStarted) return;
    this.#isStarted = true;
    void this.#connection.start();
  }

  public close(): void {
    this.#stop.abort();
    this.#connection.stop();
    this.#tunnel.close();
  }

  /** The list of what's shared changes as the owner works. */
  public async refresh(): Promise<void> {
    try {
      const { items } = (await this.#get("items")) as {
        readonly items: readonly SharedItem[];
      };
      this.#update({ items });
    } catch {
      // The connection says what's wrong. This is asked again when it's back.
    }
  }

  public async readChat(id: string): Promise<SharedChat> {
    return (await this.#get(`items/chats/${id}`)) as SharedChat;
  }

  public async readFile(id: string): Promise<Blob> {
    const response = await this.#request(`items/files/${id}`);
    // Always just bytes. It must never be able to run as part of this page.
    return new Blob([await response.arrayBuffer()], {
      type: "application/octet-stream",
    });
  }

  public async post(text: string): Promise<void> {
    await postRoomEvent(
      this.session,
      {
        classification: "internal",
        payload: {
          messageId: `msg_${crypto.randomUUID()}`,
          text,
          type: "message.posted",
        },
      },
      this.#fetch,
    );
  }

  readonly #fetch: typeof fetch = async (input, init) => {
    try {
      return await this.#tunnel.fetch(input, init);
    } catch (error) {
      if (error instanceof TunnelError) this.#problem = error.problem;
      throw error;
    }
  };

  async #get(path: string): Promise<unknown> {
    return (await this.#request(path)).json();
  }

  async #request(path: string): Promise<Response> {
    const room = encodeURIComponent(this.session.roomId);
    const response = await this.#fetch(
      `${COMPUTER}/api/collab/rooms/${room}/${path}`,
      {
        headers: { Authorization: `Bearer ${this.session.sessionToken}` },
        signal: this.#stop.signal,
      },
    );
    if (response.status === 401) throw new SessionRevokedError();
    if (!response.ok) {
      throw new RelayHttpError(response.status, "refused", "Refused.");
    }
    return response;
  }

  #add(events: readonly CollabSyncEventV1[]): void {
    const added: RoomMessage[] = [];
    for (const { author, payload, seq, timestamp } of events) {
      if (seq <= this.#lastSeq) continue;
      this.#lastSeq = seq;
      if (payload.type === "message.posted") {
        added.push({
          at: timestamp,
          authorId: author.id,
          authorName: author.displayName,
          id: payload.messageId,
          text: payload.text,
        });
      }
    }
    if (added.length > 0) {
      this.#update({ messages: [...this.#view.messages, ...added] });
    }
  }

  #end(ended: string): void {
    this.#update({ ended });
    this.close();
  }

  #update(change: Partial<RoomView>): void {
    this.#view = { ...this.#view, ...change };
    for (const listener of this.#listeners) listener();
  }
}

export { parseShareInvite, type ShareInvite };
