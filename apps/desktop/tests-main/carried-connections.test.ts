import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

import { signLicence } from "@teyrin/licensing";

import {
  broughtHereV1,
  isFromElsewhereV1,
  NOTHING_CARRIED,
} from "../src/main/carried-connections.js";
import {
  listPromotedCloudConnectors,
  promoteConnectorToCloud,
  revokeCloudConnector,
  type CloudConnectorOAuthBundleV1,
} from "../src/main/cloud-connector-promotion.js";
import {
  CloudSyncRuntime,
  type CloudSyncDataBridgeV1,
} from "../src/main/cloud-sync-runtime.js";
import {
  ConnectionSharingV1,
  shareableConnectionsV1,
} from "../src/main/connection-sharing.js";
import {
  createCarriedConnections,
  ownConnectionsV1,
  type ConnectedAppsV1,
} from "../src/main/desktop-carried-connections.js";
import { DeveloperDesktopRuntime } from "../src/main/developer-runtime.js";
import {
  McpHub,
  type McpClientV1,
  type McpServerConfigV1,
} from "../src/main/mcp-hub.js";
import { McpOAuthManager } from "../src/main/mcp-oauth.js";

const SERVICE_URL = "https://sync.teyrin.app";
const RENEWS_AT = "https://auth.example.com/token";
const LINEAR_URL = "https://mcp.linear.app/mcp";
const DIRECTORY = [
  {
    endpointUrl: LINEAR_URL,
    id: "linear",
    kind: "mcp_remote_oauth" as const,
    name: "Linear",
  },
];
const syncDist = [
  resolve(process.cwd(), "../../services/sync/dist/index.js"),
  resolve(process.cwd(), "services/sync/dist/index.js"),
].find((path) => existsSync(path));
// The sync service is not part of the public source.
const options = syncDist ? {} : { skip: "needs services/sync" };
/** Made up, and put together here so it is never mistaken for a real one. */
const secret = (name: string) => ["made", "up", name].join("-");

const encryption = {
  available: () => true,
  decrypt: (value: Buffer) =>
    Buffer.from(value.toString("utf8"), "base64").toString("utf8"),
  decryptString: (value: Buffer) =>
    Buffer.from(value.toString("utf8"), "base64").toString("utf8"),
  encrypt: (value: string) =>
    Buffer.from(Buffer.from(value, "utf8").toString("base64"), "utf8"),
  encryptString: (value: string) =>
    Buffer.from(Buffer.from(value, "utf8").toString("base64"), "utf8"),
  isEncryptionAvailable: () => true,
};

interface FakeAccount {
  readonly account: string;
  readonly id: string;
  readonly renews: boolean;
  repositories: string[];
  readonly token: string;
}

async function setUp() {
  const dir = mkdtempSync(join(tmpdir(), "teyrin-carried-"));
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const clock = { now: Date.parse("2026-12-31T12:00:00.000Z") };
  const db = new DatabaseSync(":memory:");
  db.exec(readFileSync(resolve(syncDist!, "../../schema.sql"), "utf8"));
  const service = (await import(pathToFileURL(syncDist!).href)) as {
    createSyncHandler: (settings: object) => {
      fetch(request: Request): Promise<Response>;
    };
    D1SyncStorageV1: new (database: unknown) => unknown;
  };
  type Value = number | string | null;
  const handler = service.createSyncHandler({
    cloudConnectorMasterKey: randomBytes(32).toString("base64"),
    licencePublicKey: publicKey,
    now: () => clock.now,
    storage: new service.D1SyncStorageV1({
      prepare(sql: string) {
        let bound: Value[] = [];
        const statement = {
          all: async () => ({ results: db.prepare(sql).all(...bound) }),
          bind: (...values: Value[]) => {
            bound = values;
            return statement;
          },
          first: async () => db.prepare(sql).get(...bound) ?? null,
          run: async () => ({
            meta: { changes: Number(db.prepare(sql).run(...bound).changes) },
          }),
        };
        return statement;
      },
    }),
  });
  const fetcher: typeof fetch = (input, init) =>
    handler.fetch(new Request(input as string, init));

  const addComputer = async (name: string) => {
    const deviceId = randomUUID();
    const home = join(dir, name);
    const licence = () =>
      signLicence(
        {
          deviceId,
          expiresAt: clock.now + 30 * 86_400_000,
          issuedAt: clock.now - 86_400_000,
          paidThrough: clock.now + 30 * 86_400_000,
          plan: "pro",
          seats: 1,
          subscriptionId: "sub_carried",
          v: 1,
        },
        privateKey,
      );
    const github: { current?: FakeAccount } = {};
    const microsoft: { current?: FakeAccount } = {};
    /** What each app server was opened with. */
    const opened: { access?: string; config: McpServerConfigV1 }[] = [];
    let configs: readonly McpServerConfigV1[] = [];
    let isOpen = true;

    const holder: { sync?: CloudSyncRuntime } = {};
    const sync = () => holder.sync!;
    const oauth = new McpOAuthManager({
      cloudTokenAuthority: {
        getAccessToken: (id, how) =>
          sync().tokenAuthority.getAccessToken(id, how),
        invalidate: (id) => sync().tokenAuthority.invalidate(id),
        resolvePromotedConnectorId: (lookup) =>
          sync().tokenAuthority.resolvePromotedConnectorId(lookup),
      },
      encryption,
      now: () => clock.now,
      vaultDirectory: join(home, "oauth"),
    });
    const hub = new McpHub(
      {
        load: () => configs,
        save: (next) => {
          configs = next;
        },
      },
      async (config, auth) => {
        opened.push({
          config,
          ...(auth?.getOAuthAccessToken
            ? { access: await auth.getOAuthAccessToken(config.id) }
            : {}),
        });
        return {
          callTool: async () => ({ content: [] }),
          close: async () => undefined,
          listTools: async () => ({ tools: [] }),
        } as unknown as McpClientV1;
      },
      (definition) => definition as never,
      oauth,
    );
    const connect = (holds: { current?: FakeAccount }, token: string) => {
      holds.current = {
        account: token.replace("made-up-", ""),
        id: `conn_${randomUUID()}`,
        renews: false,
        repositories: [],
        token,
      };
      return holds.current.id;
    };
    const notUsed = () => Promise.reject(new Error("not in this test"));
    const apps: ConnectedAppsV1 = {
      developer: () => ({
        connectCloudflare: notUsed,
        connectedId: (provider) =>
          provider === "github" ? github.current?.id : undefined,
        connectGitHub: (async (token: string) =>
          connect(github, token)) as never,
        connectionsForOtherComputers: async () =>
          github.current
            ? [
                {
                  connectionId: github.current.id,
                  details: {
                    account: github.current.account,
                    method: github.current.renews ? "browser" : "token",
                    repositories: github.current.repositories,
                  },
                  displayIdentity: github.current.account,
                  ...(github.current.renews
                    ? {}
                    : { key: github.current.token }),
                  provider: "github",
                },
              ]
            : [],
        connectNotion: notUsed,
        connectSentry: notUsed,
        connectSupabase: notUsed,
        disconnect: (async () => {
          delete github.current;
        }) as never,
        grantGitHubRepository: (async (input: {
          providerRepositoryId: string;
        }) => {
          github.current?.repositories.push(input.providerRepositoryId);
        }) as never,
      }),
      directory: () => DIRECTORY,
      mcp: () => (isOpen ? Promise.resolve(hub) : undefined),
      microsoft: () => ({
        accountForOtherComputers: () =>
          microsoft.current && {
            capabilities: ["identity", "mail"],
            connectionId: microsoft.current.id,
            displayIdentity: microsoft.current.account,
            scopes: ["Mail.Read", "User.Read"],
            tenantId: "11111111-2222-4333-8444-555555555555",
            userId: "user-1",
          },
        connectFromOtherComputer: async ({ accessToken }) =>
          connect(microsoft, accessToken),
        disconnect: (async () => {
          delete microsoft.current;
        }) as never,
      }),
    };
    const bridge: CloudSyncDataBridgeV1 = {
      applyConversation: (record) => ({
        action: "unchanged",
        conversationId: record.id,
      }),
      applyProject: (record) => ({
        changed: false,
        localProjectId: record.id,
      }),
      applySkill: async () => ({ changed: false }),
      exportConnections: (state, choice, bindings) =>
        ownConnectionsV1(apps, state, choice, bindings),
      exportConversations: () => [],
      exportProjects: () => [],
      exportSkills: async () => [],
    };
    holder.sync = await CloudSyncRuntime.create({
      channel: { schemaVersion: 1, serviceUrl: SERVICE_URL },
      dataBridge: bridge,
      deviceName: name,
      encryption,
      fetcher,
      file: join(home, "cloud-sync.enc"),
      getDeletionLicence: async () => ({ deviceId, token: licence() }),
      getPaidLicence: async () => ({
        deviceId,
        planId: "pro",
        planName: "Teyrin Pro",
        state: "active",
        token: licence(),
      }),
      now: () => clock.now,
      platform: "macos",
    });
    await sync().agreeToPlan();

    const carrying = createCarriedConnections({
      apps,
      availability: async () =>
        (await sync().isCloudSyncEnabled()) &&
        (await sync().readConnectionSharing()).all
          ? isOpen
            ? "on"
            : "wait"
          : "off",
      store: async () => sync(),
    });
    const sharing = new ConnectionSharingV1({
      agreed: async () => true,
      availability: async () => "ready",
      confirm: async () => undefined,
      deleteCopy: async (connectorId) => {
        await revokeCloudConnector({
          connectorId,
          fetcher,
          licenceToken: licence(),
          ownerId: await sync().getCloudOwnerId(),
          saveHandedBackOAuthBundle: async () => true,
          serviceUrl: SERVICE_URL,
        });
        await sync().removePromotedCloudConnector(connectorId);
      },
      leaveOut: (id) => carrying.leaveOut(id),
      listConnected: async () => {
        const state = await sync().readCarriedConnections();
        const brought = broughtHereV1(state);
        return shareableConnectionsV1({
          directory: DIRECTORY,
          github: Boolean(github.current),
          mcpServers: hub.list(),
          microsoft: Boolean(microsoft.current),
          notion: false,
        }).map((entry) => {
          const connectorId = brought.get(entry.listId) ?? entry.connectorId;
          return {
            ...entry,
            connectorId,
            elsewhere: isFromElsewhereV1(state, connectorId),
          };
        });
      },
      listShared: async () => {
        const state = await sync().readCarriedConnections();
        return (await sync().listPersistedPromotedCloudConnectors()).map(
          (binding) => ({
            ...binding,
            elsewhere: isFromElsewhereV1(state, binding.connectorId),
          }),
        );
      },
      readChoice: () => sync().readConnectionSharing(),
      saveChoice: (choice) => sync().saveConnectionSharing(choice),
      share: async ({ connectorId, mcpServerId, name: displayName }) => {
        const held = connectorId === "github" ? github : microsoft;
        const exported = mcpServerId
          ? await hub.exportCloudConnectorCredential(mcpServerId)
          : undefined;
        const bundle: CloudConnectorOAuthBundleV1 | undefined = mcpServerId
          ? exported?.oauthBundle
          : {
              accessToken: held.current!.token,
              ...(held.current!.renews
                ? {
                    clientId: "client",
                    expiresAt: new Date(
                      clock.now + 8 * 3_600_000,
                    ).toISOString(),
                    refreshToken: secret("renewal"),
                    tokenEndpoint:
                      "https://github.com/login/oauth/access_token",
                  }
                : {}),
            };
        const ownerId = await sync().getCloudOwnerId();
        const { connector } = await promoteConnectorToCloud({
          connectorId,
          displayName: held.current
            ? `${displayName} (${held.current.account})`
            : displayName,
          ...(exported ? { endpointUrl: exported.endpointUrl } : {}),
          explicitOptIn: true,
          fetcher,
          licenceToken: licence(),
          ...(bundle ? { oauthBundle: bundle } : {}),
          ownerId,
          providerKind: mcpServerId
            ? "remote_mcp"
            : (connectorId as "github" | "microsoft_365"),
          ...(exported?.secret ? { secret: exported.secret } : {}),
          serviceUrl: SERVICE_URL,
        });
        await sync().recordPromotedCloudConnector({
          connectorId,
          ...(mcpServerId ? { mcpServerId } : {}),
          ownerId,
          providerKind: connector.providerKind,
          updatedAt: connector.updatedAt,
          usesCloudTokenVault: Boolean(bundle?.expiresAt),
        });
        return connector;
      },
      stopSharing: async (connectorId) => {
        await revokeCloudConnector({
          connectorId,
          fetcher,
          licenceToken: licence(),
          ownerId: await sync().getCloudOwnerId(),
          saveHandedBackOAuthBundle: async () => true,
          serviceUrl: SERVICE_URL,
        });
        await sync().removePromotedCloudConnector(connectorId);
      },
    });

    return {
      carrying,
      /** Connects an app here that signs in through the browser. */
      async signIn(appName: string, url: string) {
        const { id } = hub.add({
          authMode: "oauth",
          name: appName,
          transport: "http",
          url,
        });
        await oauth.importHandedBackOAuthBundle(id, {
          accessToken: secret(`access-${appName}`),
          clientId: "client",
          expiresAt: new Date(clock.now + 8 * 3_600_000).toISOString(),
          refreshToken: secret(`renewal-${appName}`),
          tokenEndpoint: RENEWS_AT,
        });
        return id;
      },
      async disconnectServer(id: string) {
        await hub.remove(id);
        await sharing.disconnected(id);
      },
      github,
      hub,
      microsoft,
      opened,
      /** What the timer does. */
      async round() {
        clock.now += 11 * 60_000;
        await sync().syncNow();
        await sharing.catchUp();
        await carrying.catchUp();
        await sync().syncNow();
      },
      setOpen(value: boolean) {
        isOpen = value;
      },
      sharing,
      sync: sync(),
      cloudCopies: async () =>
        (
          await listPromotedCloudConnectors({
            fetcher,
            licenceToken: licence(),
            ownerId: await sync().getCloudOwnerId(),
            serviceUrl: SERVICE_URL,
          })
        ).map(({ connectorId }) => connectorId),
    };
  };

  const mac = await addComputer("mac");
  const { recoveryKey } = await mac.sync.setupNewVault();
  const pc = await addComputer("pc");
  await pc.sync.connectExistingVault(recoveryKey);
  return {
    clock,
    close: () => {
      db.close();
      rmSync(dir, { force: true, recursive: true });
    },
    /** Every envelope the service holds, as it sees them. */
    held: () =>
      JSON.stringify(db.prepare("SELECT * FROM sync_envelopes").all()),
    mac,
    pc,
    recoveryKey,
    addComputer,
  };
}

test(
  "apps connected on one computer work on another with nothing to set up",
  options,
  async () => {
    const { close, held, mac, pc } = await setUp();
    try {
      await mac.signIn("Linear", LINEAR_URL);
      mac.hub.add({
        headers: { "X-Api-Key": secret("stock") },
        name: "Stock list",
        transport: "http",
        url: "https://stock.example.com/mcp",
      });
      mac.hub.add({
        args: [],
        command: "/usr/bin/true",
        name: "Only here",
        transport: "stdio",
      });
      mac.hub.add({
        name: "Home network",
        transport: "http",
        url: "http://127.0.0.1:9000/mcp",
      });
      mac.github.current = {
        account: "octo",
        id: "conn_mac",
        renews: true,
        repositories: ["101", "102"],
        token: secret("github"),
      };
      mac.microsoft.current = {
        account: "me@example.com",
        id: "conn_ms_mac",
        renews: true,
        repositories: [],
        token: secret("microsoft"),
      };
      await mac.round();
      await pc.round();

      assert.deepEqual(
        pc.hub
          .list()
          .map(({ name, status }) => [name, status])
          .sort(),
        [
          ["Linear", "ready"],
          ["Stock list", "ready"],
        ],
      );
      const linear = pc.opened.find(({ config }) => config.name === "Linear");
      assert.equal(linear?.access, secret("access-Linear"));
      const stock = pc.opened.find(
        ({ config }) => config.name === "Stock list",
      );
      assert.deepEqual(stock?.config.headers, { "X-Api-Key": secret("stock") });
      assert.equal(pc.github.current?.token, secret("github"));
      assert.deepEqual(pc.github.current?.repositories, ["101", "102"]);
      assert.equal(pc.microsoft.current?.token, secret("microsoft"));

      // Nothing that can renew a sign-in is on the second computer, and the
      // service cannot read what it carries.
      const { incoming } = await pc.sync.readCarriedConnections();
      assert.doesNotMatch(JSON.stringify(incoming), /renewal|access-Linear/u);
      assert.doesNotMatch(held(), /made-up|stock\.example|Linear/u);

      // Left to themselves, both go quiet.
      const opened = pc.opened.length;
      const before = held();
      for (let round = 0; round < 3; round += 1) {
        await mac.round();
        await pc.round();
      }
      assert.equal(pc.opened.length, opened);
      assert.equal(held(), before);
      assert.equal(mac.hub.list().length, 4);
    } finally {
      close();
    }
  },
);

test(
  "disconnecting on the second computer leaves the first one working",
  options,
  async () => {
    const { close, mac, pc } = await setUp();
    try {
      await mac.signIn("Linear", LINEAR_URL);
      await mac.round();
      await pc.round();
      const here = pc.hub.list()[0]!;
      await assert.rejects(
        pc.sharing.setOne(here.id, false),
        /another of your computers/u,
      );
      await pc.sharing.setAll(false);
      assert.deepEqual(await mac.cloudCopies(), ["linear"]);
      await pc.round();
      assert.deepEqual(pc.hub.list(), [], "taken away with the switch");
      await pc.sharing.setAll(true);
      await pc.round();
      assert.equal(pc.hub.list().length, 1, "and brought back with it");

      await pc.disconnectServer(pc.hub.list()[0]!.id);
      await pc.round();
      await mac.round();
      await pc.round();
      assert.deepEqual(pc.hub.list(), [], "not put back");
      assert.deepEqual(await mac.cloudCopies(), ["linear"]);
      assert.equal(mac.hub.list().length, 1);
    } finally {
      close();
    }
  },
);

test(
  "disconnecting on the first computer removes it from the second",
  options,
  async () => {
    const { close, mac, pc } = await setUp();
    try {
      const id = await mac.signIn("Linear", LINEAR_URL);
      await mac.round();
      await pc.round();
      assert.equal(pc.hub.list().length, 1);
      // Paused on the first: gone from the second until it is resumed.
      await mac.hub.setEnabled(id, false);
      await mac.round();
      await pc.round();
      assert.deepEqual(pc.hub.list(), []);
      await mac.hub.setEnabled(id, true);
      await mac.round();
      await mac.round();
      await pc.round();
      assert.equal(pc.hub.list().length, 1);
      await mac.disconnectServer(id);
      await mac.round();
      await pc.round();
      assert.deepEqual(pc.hub.list(), []);
      assert.deepEqual(await mac.cloudCopies(), []);
      assert.deepEqual(
        await pc.sync.listPersistedPromotedCloudConnectors(),
        [],
      );

      // Connected again later, it comes back.
      await mac.signIn("Linear", LINEAR_URL);
      await mac.round();
      await mac.round();
      await pc.round();
      assert.deepEqual(
        pc.hub.list().map(({ name, status }) => [name, status]),
        [["Linear", "ready"]],
      );
    } finally {
      close();
    }
  },
);

test(
  "a computer keeps its own account when another has a different one",
  options,
  async () => {
    const { close, mac, pc } = await setUp();
    try {
      mac.github.current = {
        account: "work",
        id: "conn_mac",
        renews: true,
        repositories: [],
        token: secret("work"),
      };
      pc.github.current = {
        account: "home",
        id: "conn_pc",
        renews: true,
        repositories: [],
        token: secret("home"),
      };
      await mac.round();
      await pc.round();
      await mac.round();
      assert.equal(pc.github.current?.account, "home");
      assert.equal(mac.github.current?.account, "work");
      assert.equal(
        await pc.sync.tokenAuthority.resolvePromotedConnectorId({
          connectionId: "conn_pc",
          connectorId: "github",
        }),
        undefined,
        "the other account's sign-in is never used",
      );

      // Disconnected on the first, it does not come back from the second.
      delete mac.github.current;
      await mac.sharing.disconnected("github");
      for (let round = 0; round < 3; round += 1) {
        await mac.round();
        await pc.round();
      }
      assert.equal(mac.github.current, undefined);
      assert.equal(pc.github.current?.account, "home");
    } finally {
      close();
    }
  },
);

test(
  "a listed copy for a different account is not used on this computer",
  options,
  async () => {
    const { close, pc } = await setUp();
    try {
      const listed = (displayName: string) => [
        {
          connectorId: "microsoft_365",
          createdAt: "2026-12-31T12:00:00.000Z",
          displayName,
          enabled: true,
          hasRefreshToken: true,
          providerKind: "microsoft_365" as const,
          updatedAt: "2026-12-31T12:00:00.000Z",
        },
      ];
      const isMine = (copy: { displayName: string }) =>
        copy.displayName === "Microsoft 365 (me@example.com)";
      const found = async (displayName: string) => {
        await pc.sync.reconcilePromotedCloudConnectors(
          listed(displayName) as never,
          undefined,
          isMine,
        );
        return pc.sync.tokenAuthority.resolvePromotedConnectorId({
          connectorId: "microsoft_365",
        });
      };
      assert.equal(
        await found("Microsoft 365 (me@example.com)"),
        "microsoft_365",
      );
      assert.equal(await found("Microsoft 365 (boss@example.com)"), undefined);
    } finally {
      close();
    }
  },
);

test(
  "a new key follows, a slow start changes nothing, and sync set up again knows its own",
  options,
  async () => {
    const { close, mac, pc, recoveryKey } = await setUp();
    try {
      const add = (key: string) =>
        mac.hub.add({
          headers: { "X-Api-Key": secret(key) },
          name: "Stock list",
          transport: "http",
          url: "https://stock.example.com/mcp",
        }).id;
      let id = add("first");
      await mac.round();
      await pc.round();
      await mac.hub.remove(id);
      id = add("second");
      await mac.sharing.disconnected("gone");
      await mac.round();
      await pc.round();
      assert.equal(pc.hub.list().length, 1);
      assert.deepEqual(pc.opened.at(-1)?.config.headers, {
        "X-Api-Key": secret("second"),
      });

      // Updated from a version that had seen the record and passed over it.
      await pc.sync.updateCarriedConnections(() => NOTHING_CARRIED);
      await pc.round();
      const updated = await pc.sync.readCarriedConnections();
      assert.equal(Object.keys(updated.incoming).length, 1);
      await pc.sync.updateCarriedConnections((state) => ({
        ...state,
        placed: Object.fromEntries(
          Object.entries(state.placed).map(
            ([key, { app, digest, localId }]) => [
              key,
              { app, digest, localId },
            ],
          ),
        ),
      }));

      // Still opening: not knowing is not the same as having none.
      mac.setOpen(false);
      await mac.round();
      mac.setOpen(true);
      await pc.round();
      assert.equal(pc.hub.list().length, 1);

      await mac.sync.connectExistingVault(recoveryKey);
      await mac.round();
      const state = await mac.sync.readCarriedConnections();
      assert.deepEqual(state.incoming, {}, "its own, not another computer's");
      await mac.disconnectServer(id);
      await mac.round();
      await pc.round();
      assert.deepEqual(pc.hub.list(), []);
    } finally {
      close();
    }
  },
);

test("a renewing sign-in is described to other computers, and only a fixed key is given", async () => {
  const connection = (id: string, provider: string, status = "connected") => ({
    checkedAt: "2026-12-31T12:00:00.000Z",
    displayIdentity: "octo",
    id,
    provider,
    status,
  });
  const grant = (
    connectionId: string,
    providerResourceId: string,
    more: object = {},
  ) => ({
    connectionId,
    displayName: providerResourceId,
    providerResourceId,
    status: "active",
    ...more,
  });
  const read = async (github: object) => {
    const Runtime = DeveloperDesktopRuntime as unknown as new (
      dependencies: unknown,
    ) => DeveloperDesktopRuntime;
    return new Runtime({
      buildView: () => ({}),
      connectorManifests: [],
      custody: {
        cloudflare: {
          issueCloudflareApiToken: () => Promise.reject(new Error("locked")),
        },
        github: { readLocalAccountCredential: async () => github },
        notion: {
          issueNotionAccessToken: async () => ({
            accessToken: secret("notion"),
          }),
        },
        sentry: {
          issueSentryAccessToken: async () => ({
            accessToken: secret("sentry"),
          }),
        },
        supabase: {},
      },
      projectConnectorState: () => ({}),
      repository: {
        listConnections: () => [
          connection("gh", "github"),
          connection("old", "github", "revoked"),
          connection("cf", "cloudflare"),
          connection("no", "notion"),
          connection("se", "sentry"),
        ],
        listGrants: () => [
          grant("gh", "102"),
          grant("gh", "101"),
          grant("gh", "999", { status: "revoked" }),
          grant("cf", "account"),
          grant("no", "root"),
          grant("se", "acme/website", { providerParentResourceId: "acme" }),
        ],
      },
      scope: { tenantId: "t", userId: "u", workspaceId: "w" },
      store: {},
    }).connectionsForOtherComputers();
  };
  const found = await read({
    accessToken: secret("short"),
    credentialKind: "device_access_token",
    expiresAt: "2026-12-31T20:00:00.000Z",
    refreshToken: secret("renewal"),
  });
  assert.doesNotMatch(JSON.stringify(found), /short|renewal/u);
  assert.deepEqual(
    found.map(({ details, key, provider, unreadable }) => ({
      details,
      key,
      provider,
      unreadable,
    })),
    [
      {
        details: {
          account: "octo",
          method: "browser",
          repositories: ["101", "102"],
        },
        key: undefined,
        provider: "github",
        unreadable: undefined,
      },
      {
        details: undefined,
        key: undefined,
        provider: "cloudflare",
        unreadable: true,
      },
      {
        details: { account: "octo", displayName: "root", rootId: "root" },
        key: secret("notion"),
        provider: "notion",
        unreadable: undefined,
      },
      {
        details: { organisationSlug: "acme", projectSlug: "website" },
        key: secret("sentry"),
        provider: "sentry",
        unreadable: undefined,
      },
    ],
  );
  const [fixed] = await read({
    accessToken: secret("fixed"),
    credentialKind: "personal_access_token",
  });
  assert.equal(fixed?.key, secret("fixed"));
  assert.equal(fixed?.details?.["method"], "token");
});
