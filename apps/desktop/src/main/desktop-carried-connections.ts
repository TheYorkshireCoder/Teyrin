import type { SyncedConnectionV1 } from "@teyrin/cloud-sync" with {
  "resolution-mode": "import",
};

import {
  broughtHereV1,
  CarriedConnectionsV1,
  type CarriedConnectionsStateV1,
  type OwnConnectionsV1,
  type PlacedConnectionV1,
} from "./carried-connections.js";
import type { CloudConnectorProviderKindV1 } from "./cloud-connector-promotion.js";
import type {
  CloudConnectorTokenAuthorityV1,
  PromotedCloudConnectorBindingV1,
} from "./cloud-connector-token-vault.js";
import {
  shareableConnectionsV1,
  type ConnectionSharingChoiceV1,
} from "./connection-sharing.js";
import type { ConnectorDirectoryEntryV1 } from "./connector-directory.js";
import type { DeveloperDesktopRuntime } from "./developer-runtime.js";
import type { McpAppsForOtherComputersV1 } from "./founder-runtime-integrations.js";
import { assertPublicHttpsUrlSync } from "./mcp-oauth.js";
import type { MicrosoftDesktopRuntime } from "./microsoft-runtime.js";

/** Reads and changes the apps connected on this computer. */
export interface ConnectedAppsV1 {
  /** Undefined while Teyrin is still opening. */
  readonly developer: () =>
    | Pick<
        DeveloperDesktopRuntime,
        | "connectCloudflare"
        | "connectedId"
        | "connectGitHub"
        | "connectionsForOtherComputers"
        | "connectNotion"
        | "connectSentry"
        | "connectSupabase"
        | "disconnect"
        | "grantGitHubRepository"
      >
    | undefined;
  readonly directory: () => readonly Pick<
    ConnectorDirectoryEntryV1,
    "endpointUrl" | "id" | "kind" | "name"
  >[];
  readonly mcp: () => Promise<McpAppsForOtherComputersV1> | undefined;
  readonly microsoft: () =>
    | Pick<
        MicrosoftDesktopRuntime,
        "accountForOtherComputers" | "connectFromOtherComputer" | "disconnect"
      >
    | undefined;
}

/** The parts of Cloud Sync this uses. */
export interface CarriedConnectionsStoreV1 {
  readonly getPromotedCloudConnector: (
    connectorId: string,
  ) => Promise<PromotedCloudConnectorBindingV1 | undefined>;
  readonly readCarriedConnections: () => Promise<CarriedConnectionsStateV1>;
  readonly recordPromotedCloudConnector: (
    binding: PromotedCloudConnectorBindingV1,
  ) => Promise<void>;
  readonly removePromotedCloudConnector: (connectorId: string) => Promise<void>;
  readonly tokenAuthority: Pick<
    CloudConnectorTokenAuthorityV1,
    "getAccessToken"
  >;
  readonly updateCarriedConnections: (
    change: (state: CarriedConnectionsStateV1) => CarriedConnectionsStateV1,
  ) => Promise<void>;
}

/**
 * This computer's own apps, as the others should see them. Runs in the middle
 * of a sync, so it only reads what is saved here and never asks Cloud Sync.
 */
export async function ownConnectionsV1(
  apps: ConnectedAppsV1,
  state: CarriedConnectionsStateV1,
  choice: ConnectionSharingChoiceV1,
  bindings: readonly PromotedCloudConnectorBindingV1[],
): Promise<OwnConnectionsV1 | undefined> {
  const developer = apps.developer();
  const microsoft = apps.microsoft();
  const mcp = await apps.mcp();
  if (!developer || !microsoft || !mcp) return undefined;
  const brought = broughtHereV1(state);
  const connections: {
    connection: SyncedConnectionV1;
    localId: string;
  }[] = [];
  const unreadable: string[] = [];
  const taken = new Set([...choice.except, ...choice.toDelete]);
  /** Whether Teyrin Cloud can give another computer access. */
  const renewsInCloud = (connectorId: string) =>
    bindings.some(
      (binding) =>
        binding.connectorId === connectorId &&
        Boolean(binding.ownerId) &&
        binding.usesCloudTokenVault,
    );
  const add = (
    localId: string,
    connection: Omit<SyncedConnectionV1, "signIn">,
    isFixed: boolean,
  ) => {
    const { connectorId } = connection;
    if (taken.has(connectorId)) return;
    taken.add(connectorId);
    if (!isFixed && !renewsInCloud(connectorId)) {
      unreadable.push(connectorId);
      return;
    }
    connections.push({
      connection: {
        ...connection,
        signIn: !isFixed
          ? "cloud"
          : (connection.key ?? connection.headers)
            ? "key"
            : "none",
      },
      localId,
    });
  };

  const account = microsoft.accountForOtherComputers();
  if (account && !brought.has(account.connectionId)) {
    add(
      account.connectionId,
      {
        app: "microsoft_365",
        connectorId: "microsoft_365",
        details: {
          account: account.displayIdentity,
          capabilities: account.capabilities,
          scopes: account.scopes,
          tenantId: account.tenantId,
          userId: account.userId,
        },
        name: "Microsoft 365",
      },
      false,
    );
  }

  for (const found of await developer.connectionsForOtherComputers()) {
    const { app, connectorId, name } = DEVELOPER_APPS[found.provider] ?? {};
    if (!app || !connectorId || !name || brought.has(found.connectionId)) {
      continue;
    }
    if (found.unreadable) {
      taken.add(connectorId);
      unreadable.push(connectorId);
      continue;
    }
    add(
      found.connectionId,
      {
        app,
        connectorId,
        ...(found.details ? { details: found.details } : {}),
        ...(found.key ? { key: found.key } : {}),
        name,
      },
      found.key !== undefined,
    );
  }

  const servers = await mcp.serversForOtherComputers();
  const names = shareableConnectionsV1({
    directory: apps.directory(),
    github: false,
    mcpServers: servers.map(({ id, name, url }) => ({
      enabled: true,
      id,
      name,
      target: url,
      transport: "http",
    })),
    microsoft: false,
    notion: false,
  });
  for (const server of servers) {
    const connectorId = names.find(({ listId }) => listId === server.id);
    if (!connectorId || brought.has(server.id)) continue;
    if (server.signIn === "missing") {
      unreadable.push(connectorId.connectorId);
      continue;
    }
    add(
      server.id,
      {
        app: "mcp",
        connectorId: connectorId.connectorId,
        ...(server.headers ? { headers: server.headers } : {}),
        name: server.name,
        url: server.url,
      },
      server.signIn !== "renews",
    );
  }
  return { connections, unreadable };
}

const DEVELOPER_APPS: Readonly<
  Record<
    string,
    | {
        readonly app: SyncedConnectionV1["app"];
        readonly connectorId: string;
        readonly name: string;
      }
    | undefined
  >
> = {
  cloudflare: {
    app: "cloudflare",
    connectorId: "app_cloudflare",
    name: "Cloudflare",
  },
  github: { app: "github", connectorId: "github", name: "GitHub" },
  notion: { app: "notion", connectorId: "notion", name: "Notion" },
  sentry: { app: "sentry", connectorId: "app_sentry", name: "Sentry" },
  supabase: { app: "supabase", connectorId: "app_supabase", name: "Supabase" },
};

export function createCarriedConnections(options: {
  readonly apps: ConnectedAppsV1;
  readonly availability: () => Promise<"off" | "on" | "wait">;
  readonly store: () => Promise<CarriedConnectionsStoreV1>;
}): CarriedConnectionsV1 {
  const { apps } = options;

  const useCloudSignIn = async (
    connection: SyncedConnectionV1,
    where: { readonly connectionId?: string; readonly mcpServerId?: string },
  ) => {
    const store = await options.store();
    const existing = await store.getPromotedCloudConnector(
      connection.connectorId,
    );
    if (
      existing?.carried &&
      existing.usesCloudTokenVault &&
      existing.mcpServerId === where.mcpServerId &&
      existing.connectionId === where.connectionId
    ) {
      return;
    }
    const providerKind: CloudConnectorProviderKindV1 =
      connection.app === "github" || connection.app === "microsoft_365"
        ? connection.app
        : "remote_mcp";
    await store.recordPromotedCloudConnector({
      carried: true,
      connectorId: connection.connectorId,
      ...where,
      providerKind,
      updatedAt: existing?.updatedAt ?? new Date().toISOString(),
      usesCloudTokenVault: true,
    });
  };

  const requireDeveloper = () => {
    const developer = apps.developer();
    if (!developer) throw new Error("Teyrin is still opening.");
    return developer;
  };
  const requireMcp = async () => {
    const mcp = await apps.mcp();
    if (!mcp) throw new Error("Teyrin is still opening.");
    return mcp;
  };
  const requireMicrosoft = () => {
    const microsoft = apps.microsoft();
    if (!microsoft) throw new Error("Teyrin is still opening.");
    return microsoft;
  };
  const accessFor = async (connection: SyncedConnectionV1): Promise<string> =>
    connection.key ??
    (
      await (
        await options.store()
      ).tokenAuthority.getAccessToken(connection.connectorId)
    ).accessToken;

  const remove = async (connectorId: string, here: PlacedConnectionV1) => {
    if (here.app === "mcp") {
      await (await requireMcp()).remove(here.localId);
    } else if (here.app === "microsoft_365") {
      const microsoft = requireMicrosoft();
      if (microsoft.accountForOtherComputers()?.connectionId === here.localId) {
        await microsoft.disconnect(here.localId);
      }
    } else {
      const developer = requireDeveloper();
      if (developer.connectedId(here.app) === here.localId) {
        await developer.disconnect({ connectionId: here.localId });
      }
    }
    const store = await options.store();
    if ((await store.getPromotedCloudConnector(connectorId))?.carried) {
      await store.removePromotedCloudConnector(connectorId);
    }
  };

  const placeMcp = async (
    connection: SyncedConnectionV1,
    before: PlacedConnectionV1 | undefined,
  ) => {
    // Checked again here: only the internet, never this computer's network.
    const url = assertPublicHttpsUrlSync(
      connection.url ?? "",
      "Connection address",
    ).href;
    const mcp = await requireMcp();
    const own = mcp.findByUrl(url, before?.localId);
    if (own) {
      if (before) await remove(connection.connectorId, before);
      return { localId: own, own: true as const };
    }
    const borrowsSignIn = connection.signIn === "cloud";
    const localId = await mcp.addFromOtherComputer(
      {
        borrowsSignIn,
        ...(connection.headers ? { headers: connection.headers } : {}),
        name: connection.name,
        url,
      },
      before?.localId,
    );
    if (borrowsSignIn) {
      await useCloudSignIn(connection, { mcpServerId: localId });
    }
    // Ready before it is first asked for. If it cannot be reached just now, it
    // is tried again then.
    await mcp.test(localId).catch(() => undefined);
    return { localId };
  };

  const placeMicrosoft = async (
    connection: SyncedConnectionV1,
    before: PlacedConnectionV1 | undefined,
  ) => {
    const microsoft = requireMicrosoft();
    const here = microsoft.accountForOtherComputers()?.connectionId;
    if (here && here !== before?.localId) {
      return { localId: here, own: true as const };
    }
    const details = connection.details ?? {};
    const accessToken = await accessFor(connection);
    if (before) await remove(connection.connectorId, before);
    const localId = await microsoft.connectFromOtherComputer({
      accessToken,
      capabilities: list(details["capabilities"]),
      scopes: list(details["scopes"]),
      tenantId: text(details["tenantId"]),
      userId: text(details["userId"]),
    });
    await useCloudSignIn(connection, { connectionId: localId });
    return { localId };
  };

  const placeDeveloper = async (
    connection: SyncedConnectionV1,
    before: PlacedConnectionV1 | undefined,
  ) => {
    const developer = requireDeveloper();
    const here = developer.connectedId(connection.app);
    if (here && here !== before?.localId) {
      return { localId: here, own: true as const };
    }
    const details = connection.details ?? {};
    const access = await accessFor(connection);
    if (before) await remove(connection.connectorId, before);
    try {
      if (connection.app === "github") {
        await developer.connectGitHub(
          access,
          details["method"] === "browser" ? "browser" : "token",
        );
      } else if (connection.app === "notion") {
        await developer.connectNotion(
          () => Promise.resolve({ accessToken: access }),
          {
            displayName: text(details["displayName"] ?? details["account"]),
            ...(details["rootId"] ? { rootId: details["rootId"] } : {}),
          },
        );
      } else if (connection.app === "supabase") {
        await developer.connectSupabase(access, details);
      } else if (connection.app === "cloudflare") {
        await developer.connectCloudflare(access, details);
      } else {
        await developer.connectSentry(access, details);
      }
    } catch (error) {
      // Connected, but not finished: put it back as it was and try later.
      const half = developer.connectedId(connection.app);
      if (half) {
        await developer
          .disconnect({ connectionId: half })
          .catch(() => undefined);
      }
      throw error;
    }
    const localId = developer.connectedId(connection.app);
    if (!localId) throw new Error(`${connection.name} did not connect.`);
    if (connection.signIn === "cloud") {
      await useCloudSignIn(connection, { connectionId: localId });
    }
    for (const providerRepositoryId of list(details["repositories"])) {
      // One that has gone, or is out of reach, does not hold up the rest.
      await developer
        .grantGitHubRepository({ connectionId: localId, providerRepositoryId })
        .catch(() => undefined);
    }
    return { localId };
  };

  return new CarriedConnectionsV1({
    availability: options.availability,
    place: (connection, before) =>
      connection.app === "mcp"
        ? placeMcp(connection, before)
        : connection.app === "microsoft_365"
          ? placeMicrosoft(connection, before)
          : placeDeveloper(connection, before),
    readState: async () => (await options.store()).readCarriedConnections(),
    refresh: async (connection, here) => {
      if (connection.signIn !== "cloud") return undefined;
      if (connection.app !== "mcp") {
        await useCloudSignIn(connection, { connectionId: here.localId });
        return undefined;
      }
      if (await (await requireMcp()).isSignedInHere(here.localId)) {
        const store = await options.store();
        await store.removePromotedCloudConnector(connection.connectorId);
        return "own";
      }
      await useCloudSignIn(connection, { mcpServerId: here.localId });
      return undefined;
    },
    remove,
    updateState: async (change) =>
      (await options.store()).updateCarriedConnections(change),
  });
}

function text(value: string | readonly string[] | undefined): string {
  return typeof value === "string" ? value : "";
}

function list(
  value: string | readonly string[] | undefined,
): readonly string[] {
  return typeof value === "object" ? value : [];
}
