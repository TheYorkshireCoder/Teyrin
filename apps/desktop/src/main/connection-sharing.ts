import type {
  CompanionConnectionItemV1,
  CompanionConnectionsResponseV1,
} from "@teyrin/companion-protocol" with { "resolution-mode": "import" };

import type { ConnectorDirectoryEntryV1 } from "./connector-directory.js";
import {
  normalizeCloudConnectorId,
  type CloudConnectorProviderKindV1,
  type PromotedCloudConnectorViewV1,
} from "./cloud-connector-promotion.js";
import {
  summariseConnections,
  type DeveloperConnectorStoreStateV1,
} from "./connector-store-state.js";
import { assertPublicHttpsUrlSync } from "./mcp-oauth.js";

/**
 * Lets the phone use this computer's connections while the computer is off,
 * without anyone signing in twice. It comes with the plan, so subscribing turns
 * it on; anyone else is asked once, on this computer. After that every
 * connection is covered, including ones added later, until they turn it off or
 * leave one out.
 */
export interface ShareableConnectionV1 {
  /** Its name in Teyrin Cloud. */
  readonly connectorId: string;
  /** Another of the owner's computers looks after its copy there. */
  readonly elsewhere?: boolean;
  /** Its name in the lists that the computer and the phone show. */
  readonly listId: string;
  readonly mcpServerId?: string;
  readonly name: string;
  readonly providerKind: CloudConnectorProviderKindV1;
}

export interface ConnectionSharingChoiceV1 {
  readonly all: boolean;
  /** Left out by the owner while the rest are shared. */
  readonly except: readonly string[];
  /** Disconnected here, with a copy in Teyrin Cloud still to be deleted. */
  readonly toDelete: readonly string[];
}

export type ConnectionSharingStateV1 =
  "needs_plan" | "needs_sync" | "off" | "on" | "unavailable";

export interface ConnectionSharingViewV1 {
  readonly connections: readonly {
    readonly connectorId: string;
    readonly listId: string;
    readonly name: string;
    readonly shared: boolean;
  }[];
  readonly state: ConnectionSharingStateV1;
}

export interface ConnectionSharingDepsV1 {
  /** True once subscribing has covered this, so there is nothing to ask. */
  readonly agreed?: () => Promise<boolean>;
  readonly availability: () => Promise<
    "needs_plan" | "needs_sync" | "ready" | "unavailable"
  >;
  /** Throws when the owner says no. */
  readonly confirm: (title: string, detail: string) => Promise<void>;
  /** Deletes the copy without handing its sign-in back to this computer. */
  readonly deleteCopy: (connectorId: string) => Promise<void>;
  /**
   * Keeps something disconnected here from being put back by another computer.
   * True when another computer looks after its copy in Teyrin Cloud.
   */
  readonly leaveOut?: (id: string) => Promise<boolean>;
  readonly listConnected: () => Promise<readonly ShareableConnectionV1[]>;
  /** MCP servers the owner has paused, by their id here. */
  readonly listPaused?: () => Promise<readonly string[]>;
  readonly listShared: () => Promise<
    readonly {
      readonly connectorId: string;
      /** Another of the owner's computers looks after it. */
      readonly elsewhere?: boolean;
      readonly mcpServerId?: string;
      /** Set on copies made from this computer. */
      readonly ownerId?: string;
    }[]
  >;
  readonly now?: () => number;
  readonly readChoice: () => Promise<ConnectionSharingChoiceV1>;
  readonly saveChoice: (choice: ConnectionSharingChoiceV1) => Promise<void>;
  readonly share: (
    connection: ShareableConnectionV1,
  ) => Promise<PromotedCloudConnectorViewV1>;
  /** Hands the sign-in back to this computer, then deletes the copy. */
  readonly stopSharing: (connectorId: string) => Promise<void>;
}

const TRY_AGAIN_AFTER_MS = 10 * 60_000;

const WHY_NOT = {
  needs_plan:
    "Using connections while your computer is off comes with a Teyrin plan.",
  needs_sync: "Turn on Cloud Sync first, in Settings on your computer.",
  unavailable: "Teyrin Cloud is not available in this version of Teyrin.",
} as const;

export const NOT_SHARING: ConnectionSharingChoiceV1 = {
  all: false,
  except: [],
  toDelete: [],
};

export function readSharingChoiceV1(raw: unknown): ConnectionSharingChoiceV1 {
  if (!raw || typeof raw !== "object") return NOT_SHARING;
  const saved = raw as Readonly<Record<string, unknown>>;
  const ids = (value: unknown) =>
    Array.isArray(value)
      ? value.filter((id): id is string => typeof id === "string").slice(0, 100)
      : [];
  return {
    all: saved["all"] === true,
    except: ids(saved["except"]),
    toDelete: ids(saved["toDelete"]),
  };
}

export class ConnectionSharingV1 {
  readonly #deps: ConnectionSharingDepsV1;
  readonly #failedAt = new Map<string, number>();
  #turn: Promise<unknown> = Promise.resolve();

  constructor(deps: ConnectionSharingDepsV1) {
    this.#deps = deps;
  }

  /** Reads only what this computer has saved, so lists open at once. */
  async view(): Promise<ConnectionSharingViewV1> {
    const [availability, choice, connected, shared] = await Promise.all([
      this.#deps.availability(),
      this.#deps.readChoice(),
      this.#deps.listConnected(),
      this.#deps.listShared(),
    ]);
    const sharedIds = new Set(shared.map((entry) => entry.connectorId));
    return {
      connections: connected.map(({ connectorId, listId, name }) => ({
        connectorId,
        listId,
        name,
        shared: sharedIds.has(connectorId),
      })),
      state:
        availability === "ready" ? (choice.all ? "on" : "off") : availability,
    };
  }

  /**
   * Turns sharing on or off for everything. Returns the names of any that did
   * not work, which are tried again later.
   */
  setAll(
    enabled: boolean,
    askedBy?: { readonly phone: string },
  ): Promise<readonly string[]> {
    return this.#inTurn(async () => {
      const choice = await this.#deps.readChoice();
      if (!enabled) {
        // Saved first, so nothing new is shared while the copies are removed.
        await this.#deps.saveChoice({ ...choice, all: false, except: [] });
        const names = new Map(
          (await this.#deps.listConnected()).map((entry) => [
            entry.connectorId,
            entry.name,
          ]),
        );
        const failed: string[] = [];
        for (const entry of await this.#deps.listShared()) {
          const { connectorId, ownerId } = entry;
          const name = names.get(connectorId);
          if (entry.elsewhere) continue;
          // Added on the phone itself, so not this computer's to remove.
          if (!name && !ownerId) continue;
          await this.#deps
            .stopSharing(connectorId)
            .catch(() => failed.push(name ?? connectorId));
        }
        return failed;
      }
      await this.#requireReady();
      const connected = await this.#deps.listConnected();
      const names = connected.map((entry) => entry.name);
      const subject =
        names.length > 0
          ? `${listNames(names)}, and any you connect later,`
          : "Any apps you connect";
      await this.#ask(
        "Use your connections when this computer is off?",
        [
          ...(askedBy ? [`Your phone "${askedBy.phone}" asked for this.`] : []),
          `${subject} will also work on your phone while this computer is off, and on your other computers.`,
          "Teyrin will keep an encrypted copy of each sign-in in Teyrin Cloud. Sending, changing, deleting and paying will still ask you first. Google stays on this computer.",
          askedBy
            ? "You can turn this off at any time, which deletes the copies. If you did not ask for this on your phone, choose Cancel."
            : "You can turn this off at any time, which deletes the copies.",
        ].join("\n\n"),
      );
      await this.#deps.saveChoice({ ...choice, all: true, except: [] });
      this.#failedAt.clear();
      return this.#shareMissing();
    });
  }

  /** Turns one connection on or off, whatever the rest are doing. */
  setOne(
    listId: string,
    enabled: boolean,
    askedBy?: { readonly phone: string },
  ): Promise<PromotedCloudConnectorViewV1 | undefined> {
    return this.#inTurn(async () => {
      const connection = (await this.#deps.listConnected()).find(
        (entry) => entry.listId === listId || entry.connectorId === listId,
      );
      if (!connection) {
        throw new Error("Connect this on your computer first.");
      }
      const { connectorId, name } = connection;
      if (connection.elsewhere) {
        if (enabled) return undefined;
        throw new Error(
          `${name} was connected on another of your computers. Turn it off there, or disconnect it here to stop using it on this computer.`,
        );
      }
      const choice = await this.#deps.readChoice();
      const except = choice.except.filter((id) => id !== connectorId);
      if (!enabled) {
        await this.#deps.saveChoice({
          ...choice,
          except: choice.all ? [...except, connectorId] : except,
        });
        await this.#stopIfShared(connectorId);
        return undefined;
      }
      await this.#requireReady();
      // Someone who said yes to everything has already said yes to this.
      if (!choice.all) {
        await this.#ask(
          `Use ${name} when this computer is off?`,
          [
            ...(askedBy
              ? [`Your phone "${askedBy.phone}" asked for this.`]
              : []),
            `Teyrin will keep an encrypted copy of your ${name} sign-in in Teyrin Cloud, so your phone can use it while this computer is off. Sending, changing, deleting and paying will still ask you first.`,
            askedBy
              ? "You can turn this off at any time, which deletes the copy. If you did not ask for this on your phone, choose Cancel."
              : "You can turn this off at any time, which deletes the copy.",
          ].join("\n\n"),
        );
      }
      const copy = await this.#deps.share(connection);
      await this.#deps.saveChoice({ ...choice, except });
      return copy;
    });
  }

  /** Copies the owner removed from their phone, which are not made again. */
  removedElsewhere(connectorIds: readonly string[]): Promise<void> {
    return this.#inTurn(async () => {
      const choice = await this.#deps.readChoice();
      if (!choice.all || connectorIds.length === 0) return;
      await this.#deps.saveChoice({
        ...choice,
        except: [...new Set([...choice.except, ...connectorIds])],
      });
    });
  }

  /** Shares anything connected since, and finishes any deletion left over. */
  catchUp(): Promise<void> {
    return this.#inTurn(async () => {
      if ((await this.#deps.availability()) !== "ready") return;
      const { all, toDelete } = await this.#deps.readChoice();
      for (const connectorId of toDelete) await this.#deleteCopy(connectorId);
      if (all) await this.#stopPaused();
      await this.#shareMissing();
    });
  }

  /** The owner disconnected it here, so the copy goes too. */
  disconnected(id: string): Promise<void> {
    return this.#inTurn(async () => {
      if (await this.#deps.leaveOut?.(id)) return;
      const connectorId = (await this.#deps.listShared()).find(
        (entry) => entry.connectorId === id || entry.mcpServerId === id,
      )?.connectorId;
      if (!connectorId) return;
      const choice = await this.#deps.readChoice();
      // Written down first: offline, it is deleted the next time instead.
      await this.#deps.saveChoice({
        ...choice,
        toDelete: [...new Set([...choice.toDelete, connectorId])],
      });
      await this.#deleteCopy(connectorId);
    });
  }

  async #deleteCopy(connectorId: string): Promise<void> {
    try {
      const shared = await this.#deps.listShared();
      if (shared.some((entry) => entry.connectorId === connectorId)) {
        await this.#deps.deleteCopy(connectorId);
      }
    } catch {
      return;
    }
    const choice = await this.#deps.readChoice();
    await this.#deps.saveChoice({
      ...choice,
      toDelete: choice.toDelete.filter((id) => id !== connectorId),
    });
  }

  /** Paused here means paused on the phone too. Resuming shares it again. */
  async #stopPaused(): Promise<void> {
    const paused = new Set(await this.#deps.listPaused?.());
    for (const entry of await this.#deps.listShared()) {
      if (!entry.ownerId || !paused.has(entry.mcpServerId ?? "")) continue;
      await this.#deps.stopSharing(entry.connectorId).catch(() => undefined);
    }
  }

  async #ask(title: string, detail: string): Promise<void> {
    if (await this.#deps.agreed?.()) return;
    await this.#deps.confirm(title, detail);
  }

  async #requireReady(): Promise<void> {
    const availability = await this.#deps.availability();
    if (availability !== "ready") throw new Error(WHY_NOT[availability]);
  }

  async #shareMissing(): Promise<readonly string[]> {
    const choice = await this.#deps.readChoice();
    if (!choice.all) return [];
    const now = this.#deps.now ?? Date.now;
    const shared = new Set(
      (await this.#deps.listShared()).map((entry) => entry.connectorId),
    );
    const failed: string[] = [];
    for (const connection of await this.#deps.listConnected()) {
      const { connectorId, name } = connection;
      if (
        connection.elsewhere ||
        shared.has(connectorId) ||
        choice.except.includes(connectorId) ||
        choice.toDelete.includes(connectorId) ||
        now() - (this.#failedAt.get(connectorId) ?? -Infinity) <
          TRY_AGAIN_AFTER_MS
      ) {
        continue;
      }
      try {
        await this.#deps.share(connection);
        shared.add(connectorId);
        this.#failedAt.delete(connectorId);
      } catch {
        this.#failedAt.set(connectorId, now());
        failed.push(name);
      }
    }
    return failed;
  }

  async #stopIfShared(connectorId: string): Promise<void> {
    const shared = await this.#deps.listShared();
    if (shared.some((entry) => entry.connectorId === connectorId)) {
      await this.#deps.stopSharing(connectorId);
    }
  }

  #inTurn<Result>(work: () => Promise<Result>): Promise<Result> {
    const next = this.#turn.then(work, work);
    this.#turn = next.catch(() => undefined);
    return next;
  }
}

function listNames(names: readonly string[]): string {
  return new Intl.ListFormat("en-GB").format([...names]);
}

/** GitHub, Notion and the other apps with their own sign-in here. */
export function connectedDeveloperProvidersV1(runtime: {
  readonly connectorStoreState: () => DeveloperConnectorStoreStateV1;
}): ReadonlySet<string> {
  return new Set(
    summariseConnections({ developer: runtime.connectorStoreState() })
      .filter((summary) => summary.lifecycle !== "revoked")
      .map((summary) => summary.provider),
  );
}

export interface SharingMcpServerV1 {
  readonly enabled: boolean;
  readonly id: string;
  readonly name: string;
  readonly target: string;
  readonly transport: string;
}

/** The connections on this computer that Teyrin Cloud is able to run. */
export function shareableConnectionsV1(input: {
  readonly directory: readonly Pick<
    ConnectorDirectoryEntryV1,
    "endpointUrl" | "id" | "kind" | "name"
  >[];
  readonly github: boolean;
  readonly mcpServers: readonly SharingMcpServerV1[];
  readonly microsoft: boolean;
  readonly notion: boolean;
}): readonly ShareableConnectionV1[] {
  const found: ShareableConnectionV1[] = [];
  const add = (connection: ShareableConnectionV1) => {
    if (!found.some((other) => other.connectorId === connection.connectorId)) {
      found.push(connection);
    }
  };
  if (input.microsoft) {
    add({
      connectorId: "microsoft_365",
      listId: "microsoft",
      name: "Microsoft 365",
      providerKind: "microsoft_365",
    });
  }
  if (input.github) {
    add({
      connectorId: "github",
      listId: "github",
      name: "GitHub",
      providerKind: "github",
    });
  }
  if (input.notion) {
    add({
      connectorId: "notion",
      listId: "notion",
      name: "Notion",
      providerKind: "notion",
    });
  }
  for (const server of input.mcpServers) {
    if (!server.enabled || server.transport !== "http") continue;
    try {
      // Anything on this computer or its network can't be reached from outside.
      assertPublicHttpsUrlSync(server.target, "Connection address");
    } catch {
      continue;
    }
    const name = server.name.trim().toLowerCase();
    const target = server.target.trim().toLowerCase();
    const entry = input.directory.find(
      (candidate) =>
        candidate.kind !== "native" &&
        (candidate.name.trim().toLowerCase() === name ||
          candidate.id.toLowerCase() === name ||
          candidate.endpointUrl?.trim().toLowerCase() === target),
    );
    const providerKind =
      entry?.id === "linear" || entry?.id === "notion" || entry?.id === "stripe"
        ? entry.id
        : "remote_mcp";
    let connectorId: string;
    try {
      connectorId = normalizeCloudConnectorId(entry?.id ?? `mcp_${server.id}`);
    } catch {
      continue;
    }
    add({
      connectorId,
      listId: server.id,
      mcpServerId: server.id,
      name: entry?.name ?? server.name,
      providerKind,
    });
  }
  return found;
}

/** Adds, for the phone, which connections work while this computer is off. */
export function withConnectionSharingV1(
  listed: {
    readonly connections: readonly CompanionConnectionItemV1[];
  },
  view: ConnectionSharingViewV1 | undefined,
  failed: readonly string[] = [],
): CompanionConnectionsResponseV1 {
  if (!view) return listed;
  const byId = new Map(view.connections.map((entry) => [entry.listId, entry]));
  return {
    connections: listed.connections.map((item) => {
      if (!item.connected) return item;
      const entry = byId.get(item.id);
      return entry
        ? {
            ...item,
            cloudConnectorId: entry.connectorId,
            whenOff: entry.shared ? "on" : "off",
          }
        : { ...item, whenOff: "never" };
    }),
    sharing: { state: view.state, ...(failed.length > 0 ? { failed } : {}) },
  };
}
