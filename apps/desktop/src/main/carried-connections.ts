import { createHash } from "node:crypto";

import type { SyncedConnectionV1 } from "@teyrin/cloud-sync" with {
  "resolution-mode": "import",
};

/**
 * Apps connected on one computer appear on the owner's others by themselves.
 *
 * Cloud Sync carries a locked record of each (`SyncedConnectionV1`). A sign-in
 * that renews itself never travels: the other computer asks Teyrin Cloud, which
 * holds the only copy that can renew it, for short-lived access. Fixed keys do
 * travel, in a record only the owner's devices can open. Programs that run on
 * one computer, Google and personal mailboxes stay where they are.
 *
 * What may be done without asking never travels, so each computer asks afresh.
 */
export interface PlacedConnectionV1 {
  readonly app: SyncedConnectionV1["app"];
  readonly digest: string;
  /** What it is called on this computer. */
  readonly localId: string;
  /** The owner connected the same app here themself, so it is left alone. */
  readonly own?: true;
}

export interface CarriedConnectionsStateV1 {
  /** Connected on another computer, as last heard. */
  readonly incoming: Readonly<Record<string, SyncedConnectionV1>>;
  /** Disconnected here by the owner, so not put back. */
  readonly leftOut: readonly string[];
  /** What each of those is on this computer. */
  readonly placed: Readonly<Record<string, PlacedConnectionV1>>;
  /** Told to the other computers by this one, with its name here. */
  readonly sent: Readonly<Record<string, string>>;
  /** Whether the records have been read from the beginning. */
  readonly started: boolean;
}

export const NOTHING_CARRIED: CarriedConnectionsStateV1 = {
  incoming: {},
  leftOut: [],
  placed: {},
  sent: {},
  started: false,
};

/** This computer's own connections, for the others. */
export interface OwnConnectionsV1 {
  readonly connections: readonly {
    readonly connection: SyncedConnectionV1;
    readonly localId: string;
  }[];
  /** Still connected, but not readable just now, so not to be withdrawn. */
  readonly unreadable: readonly string[];
}

const strings = (value: unknown): string[] =>
  Array.isArray(value)
    ? value.filter((id): id is string => typeof id === "string").slice(0, 200)
    : [];

export function loadCarriedConnectionsV1(
  raw: unknown,
  readConnection: (
    id: string,
    payload: Readonly<Record<string, unknown>>,
  ) => SyncedConnectionV1,
): CarriedConnectionsStateV1 {
  if (!raw || typeof raw !== "object") return NOTHING_CARRIED;
  const saved = raw as Readonly<Record<string, unknown>>;
  const incoming: Record<string, SyncedConnectionV1> = {};
  for (const [id, value] of Object.entries(saved["incoming"] ?? {})) {
    try {
      incoming[id] = readConnection(`connection_${id}`, {
        ...(value as Record<string, unknown>),
        schemaVersion: 1,
      });
    } catch {
      // Read again from the cloud when it next changes.
    }
  }
  const placed: Record<string, PlacedConnectionV1> = {};
  for (const [id, value] of Object.entries(saved["placed"] ?? {})) {
    const { app, digest, localId, own } = (value ?? {}) as Record<
      string,
      unknown
    >;
    if (
      typeof app === "string" &&
      typeof digest === "string" &&
      typeof localId === "string"
    ) {
      placed[id] = {
        app: app as PlacedConnectionV1["app"],
        digest,
        localId,
        ...(own === true ? { own } : {}),
      };
    }
  }
  return {
    incoming,
    leftOut: strings(saved["leftOut"]),
    placed,
    sent: Object.fromEntries(
      Object.entries(saved["sent"] ?? {}).filter(
        (entry): entry is [string, string] => typeof entry[1] === "string",
      ),
    ),
    started: saved["started"] === true,
  };
}

export function connectionDigestV1(connection: SyncedConnectionV1): string {
  const sorted = (value: unknown): unknown =>
    Array.isArray(value)
      ? value.map(sorted)
      : value && typeof value === "object"
        ? Object.fromEntries(
            Object.entries(value)
              .sort(([a], [b]) => (a < b ? -1 : 1))
              .map(([key, entry]) => [key, sorted(entry)]),
          )
        : value;
  return createHash("sha256")
    .update(JSON.stringify(sorted(connection)))
    .digest("hex");
}

/** Connected on another computer, so not this one's to share or delete. */
export function isFromElsewhereV1(
  state: CarriedConnectionsStateV1,
  connectorId: string,
): boolean {
  return Boolean(state.incoming[connectorId] ?? state.placed[connectorId]);
}

/** The apps on this computer that another one brought, by their name here. */
export function broughtHereV1(
  state: CarriedConnectionsStateV1,
): ReadonlyMap<string, string> {
  return new Map(
    Object.entries(state.placed)
      .filter(([, here]) => !here.own)
      .map(([connectorId, here]) => [here.localId, connectorId]),
  );
}

export interface CarriedConnectionsDepsV1 {
  /** `wait`: not known just now, so nothing is changed. */
  readonly availability: () => Promise<"off" | "on" | "wait">;
  readonly now?: () => number;
  /**
   * Puts it on this computer and says what it is called here. `own` when the
   * owner has already connected this app here themself.
   */
  readonly place: (
    connection: SyncedConnectionV1,
    before: PlacedConnectionV1 | undefined,
  ) => Promise<{ readonly localId: string; readonly own?: true }>;
  readonly readState: () => Promise<CarriedConnectionsStateV1>;
  /**
   * Keeps a sign-in that Teyrin Cloud looks after working here. Returns `own`
   * once the owner has signed in to it on this computer instead.
   */
  readonly refresh: (
    connection: SyncedConnectionV1,
    placed: PlacedConnectionV1,
  ) => Promise<"own" | undefined>;
  readonly remove: (
    connectorId: string,
    placed: PlacedConnectionV1,
  ) => Promise<void>;
  readonly updateState: (
    change: (state: CarriedConnectionsStateV1) => CarriedConnectionsStateV1,
  ) => Promise<void>;
}

const TRY_AGAIN_AFTER_MS = 10 * 60_000;

export class CarriedConnectionsV1 {
  readonly #deps: CarriedConnectionsDepsV1;
  readonly #failedAt = new Map<string, number>();
  #turn: Promise<unknown> = Promise.resolve();

  constructor(deps: CarriedConnectionsDepsV1) {
    this.#deps = deps;
  }

  /** Makes this computer match the others. Returns whether anything changed. */
  catchUp(): Promise<boolean> {
    return this.#inTurn(async () => {
      const availability = await this.#deps.availability();
      if (availability === "wait") return false;
      const now = this.#deps.now ?? Date.now;
      const { incoming, leftOut, placed, started } =
        await this.#deps.readState();
      // Nothing has been heard yet, which is not the same as there being none.
      if (availability === "on" && !started) return false;
      const wanted = new Map(
        availability === "on"
          ? Object.entries(incoming).filter(([id]) => !leftOut.includes(id))
          : [],
      );
      let changed = false;
      for (const [id, here] of Object.entries(placed)) {
        if (wanted.has(id)) continue;
        try {
          if (!here.own) await this.#deps.remove(id, here);
        } catch {
          continue;
        }
        await this.#setPlaced(id, undefined);
        changed = true;
      }
      for (const [id, connection] of wanted) {
        const digest = connectionDigestV1(connection);
        const before = placed[id];
        if (before?.digest === digest) {
          if (before.own) continue;
          const now = await this.#deps
            .refresh(connection, before)
            .catch(() => undefined);
          if (now === "own")
            await this.#setPlaced(id, { ...before, own: true });
          continue;
        }
        const attempt = `${id}:${digest}`;
        const failedAt = this.#failedAt.get(attempt) ?? -Infinity;
        if (now() - failedAt < TRY_AGAIN_AFTER_MS) continue;
        try {
          const result = await this.#deps.place(
            connection,
            before?.own ? undefined : before,
          );
          this.#failedAt.delete(attempt);
          await this.#setPlaced(id, {
            app: connection.app,
            digest,
            ...result,
          });
          changed = true;
        } catch {
          this.#failedAt.set(attempt, now());
        }
      }
      return changed;
    });
  }

  /**
   * The owner disconnected something here, so no other computer puts it back.
   * Returns true when another computer looks after it, which means its copy in
   * Teyrin Cloud is not this computer's to delete.
   */
  async leaveOut(id: string): Promise<boolean> {
    const { incoming, placed, sent } = await this.#deps.readState();
    const isIt = ([connectorId, localId]: readonly [string, string]) =>
      localId === id || connectorId === id || connectorId === `app_${id}`;
    const found = [
      ...Object.entries(placed).map(
        ([connectorId, here]) => [connectorId, here.localId] as const,
      ),
      ...Object.entries(sent),
      ...Object.keys(incoming).map((key) => [key, key] as const),
    ]
      .filter(isIt)
      .map(([connectorId]) => connectorId);
    if (found.length === 0) return false;
    await this.#deps.updateState((state) => ({
      ...state,
      leftOut: [...new Set([...state.leftOut, ...found])],
      placed: Object.fromEntries(
        Object.entries(state.placed).filter(([key]) => !found.includes(key)),
      ),
    }));
    return found.some((connectorId) =>
      Boolean(incoming[connectorId] ?? placed[connectorId]),
    );
  }

  #setPlaced(id: string, here: PlacedConnectionV1 | undefined): Promise<void> {
    return this.#deps.updateState((state) => {
      const placed = { ...state.placed };
      if (here) placed[id] = here;
      else delete placed[id];
      return { ...state, placed };
    });
  }

  #inTurn<Result>(work: () => Promise<Result>): Promise<Result> {
    const next = this.#turn.then(work, work);
    this.#turn = next.catch(() => undefined);
    return next;
  }
}
