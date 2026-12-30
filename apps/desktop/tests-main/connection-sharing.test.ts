import assert from "node:assert/strict";
import { test } from "node:test";

import {
  ConnectionSharingV1,
  NOT_SHARING,
  readSharingChoiceV1,
  shareableConnectionsV1,
  withConnectionSharingV1,
  type ConnectionSharingChoiceV1,
  type ShareableConnectionV1,
} from "../src/main/connection-sharing.js";
import type { PromotedCloudConnectorViewV1 } from "../src/main/cloud-connector-promotion.js";

const GITHUB: ShareableConnectionV1 = {
  connectorId: "github",
  listId: "github",
  name: "GitHub",
  providerKind: "github",
};
const LINEAR: ShareableConnectionV1 = {
  connectorId: "linear",
  listId: "srv-1",
  mcpServerId: "srv-1",
  name: "Linear",
  providerKind: "linear",
};

function setUp(start: { connected?: ShareableConnectionV1[] } = {}) {
  const state = {
    answer: true,
    availability: "ready" as
      "needs_plan" | "needs_sync" | "ready" | "unavailable",
    choice: NOT_SHARING as ConnectionSharingChoiceV1,
    connected: start.connected ?? [GITHUB, LINEAR],
    failing: new Set<string>(),
    log: [] as string[],
    now: 0,
    paused: [] as string[],
    questions: [] as string[],
    shared: [] as {
      connectorId: string;
      mcpServerId?: string;
      ownerId?: string;
    }[],
  };
  const drop = (verb: string) => async (connectorId: string) => {
    if (state.failing.has(connectorId)) throw new Error("offline");
    state.log.push(`${verb} ${connectorId}`);
    state.shared = state.shared.filter(
      (entry) => entry.connectorId !== connectorId,
    );
  };
  const sharing = new ConnectionSharingV1({
    availability: async () => state.availability,
    confirm: async (title, detail) => {
      state.questions.push(`${title}\n${detail}`);
      if (!state.answer) throw new Error("Cancelled");
    },
    deleteCopy: drop("delete"),
    listConnected: async () => state.connected,
    listPaused: async () => state.paused,
    listShared: async () => state.shared,
    now: () => state.now,
    readChoice: async () => state.choice,
    saveChoice: async (choice) => {
      state.choice = choice;
    },
    share: async ({ connectorId, mcpServerId }) => {
      if (state.failing.has(connectorId)) throw new Error("offline");
      state.log.push(`share ${connectorId}`);
      state.shared.push({
        connectorId,
        ...(mcpServerId ? { mcpServerId } : {}),
        ownerId: "me",
      });
      return { connectorId } as PromotedCloudConnectorViewV1;
    },
    stopSharing: drop("stop"),
  });
  return { sharing, state };
}

test("one yes covers what is connected and what is connected later", async () => {
  const { sharing, state } = setUp({ connected: [GITHUB] });
  assert.deepEqual(await sharing.setAll(true, { phone: "Pixel" }), []);
  assert.equal(state.questions.length, 1);
  assert.match(state.questions[0]!, /Your phone "Pixel" asked for this/u);
  assert.match(state.questions[0]!, /GitHub, and any you connect later/u);
  state.connected = [GITHUB, LINEAR];
  await sharing.catchUp();
  assert.deepEqual(state.log, ["share github", "share linear"]);
  assert.equal(state.questions.length, 1, "never asked again");
  assert.equal((await sharing.view()).state, "on");
});

test("nothing leaves this computer without a yes", async () => {
  const { sharing, state } = setUp();
  await sharing.catchUp();
  state.answer = false;
  await assert.rejects(sharing.setAll(true), /Cancelled/u);
  await assert.rejects(sharing.setOne("github", true), /Cancelled/u);
  await sharing.catchUp();
  assert.deepEqual(state.log, []);
  assert.deepEqual(state.choice, NOT_SHARING);
});

test("without a plan or Cloud Sync it says why, and asks nothing", async () => {
  const { sharing, state } = setUp();
  state.availability = "needs_plan";
  await assert.rejects(sharing.setAll(true), /comes with a Teyrin plan/u);
  state.availability = "needs_sync";
  await assert.rejects(sharing.setOne("github", true), /Cloud Sync/u);
  assert.equal(state.questions.length, 0);
  assert.equal((await sharing.view()).state, "needs_sync");
});

test("one left out stays left out, until it is turned back on", async () => {
  const { sharing, state } = setUp();
  await sharing.setAll(true);
  await sharing.setOne("srv-1", false);
  await sharing.catchUp();
  assert.deepEqual(
    state.shared.map((entry) => entry.connectorId),
    ["github"],
  );
  const copy = await sharing.setOne("srv-1", true);
  assert.equal(copy?.connectorId, "linear");
  assert.deepEqual(state.choice.except, []);
  assert.equal(state.questions.length, 1, "covered by the first yes");
});

test("one removed from the phone is not put back", async () => {
  const { sharing, state } = setUp();
  await sharing.setAll(true);
  state.shared = state.shared.filter((entry) => entry.connectorId !== "github");
  await sharing.removedElsewhere(["github"]);
  await sharing.catchUp();
  assert.deepEqual(
    state.shared.map((entry) => entry.connectorId),
    ["linear"],
  );
});

test("turning it off removes this computer's copies and no others", async () => {
  const { sharing, state } = setUp();
  await sharing.setAll(true);
  state.shared.push({ connectorId: "added_on_phone" });
  state.failing.add("linear");
  assert.deepEqual(await sharing.setAll(false), ["Linear"]);
  assert.deepEqual(
    state.shared.map((entry) => entry.connectorId),
    ["linear", "added_on_phone"],
  );
  state.failing.clear();
  await sharing.catchUp();
  assert.equal(state.log.filter((line) => line.startsWith("share")).length, 2);
});

test("disconnecting here deletes the copy, even if that has to wait", async () => {
  const { sharing, state } = setUp();
  await sharing.setAll(true);
  state.connected = [GITHUB];
  state.failing.add("linear");
  await sharing.disconnected("srv-1");
  assert.deepEqual(state.choice.toDelete, ["linear"]);
  state.failing.clear();
  await sharing.catchUp();
  assert.deepEqual(state.choice.toDelete, []);
  assert.equal(state.log.at(-1), "delete linear");
  await sharing.disconnected("never-shared");
  assert.equal(state.log.at(-1), "delete linear");
});

test("pausing it here pauses it on the phone, and resuming brings it back", async () => {
  const { sharing, state } = setUp();
  await sharing.setAll(true);
  state.connected = [GITHUB];
  state.paused = ["srv-1"];
  await sharing.catchUp();
  assert.equal(state.log.at(-1), "stop linear", "the sign-in is kept here");
  state.connected = [GITHUB, LINEAR];
  state.paused = [];
  await sharing.catchUp();
  assert.equal(state.log.at(-1), "share linear");
  assert.equal(state.questions.length, 1);
});

test("one that fails is tried again later, not constantly", async () => {
  const { sharing, state } = setUp();
  state.failing.add("linear");
  assert.deepEqual(await sharing.setAll(true), ["Linear"]);
  state.failing.clear();
  await sharing.catchUp();
  assert.deepEqual(state.log, ["share github"]);
  state.now = 11 * 60_000;
  await sharing.catchUp();
  assert.deepEqual(state.log, ["share github", "share linear"]);
});

test("only connections that can work from outside are offered", () => {
  const server = (id: string, name: string, target: string, more = {}) => ({
    enabled: true,
    id,
    name,
    target,
    transport: "http",
    ...more,
  });
  const found = shareableConnectionsV1({
    directory: [
      {
        endpointUrl: "https://mcp.linear.app/mcp",
        id: "linear",
        kind: "mcp_remote_oauth",
        name: "Linear",
      },
    ],
    github: true,
    mcpServers: [
      server("a", "My issues", "https://mcp.linear.app/mcp"),
      server("b", "Own server", "https://tools.example.com/mcp"),
      server("c", "On this Mac", "http://localhost:3000/mcp"),
      server("d", "Paused", "https://paused.example.com", { enabled: false }),
      server("e", "Program", "npx thing", { transport: "stdio" }),
    ],
    microsoft: false,
    notion: false,
  });
  assert.deepEqual(
    found.map(({ connectorId, listId, providerKind }) => [
      connectorId,
      listId,
      providerKind,
    ]),
    [
      ["github", "github", "github"],
      ["linear", "a", "linear"],
      ["mcp_b", "b", "remote_mcp"],
    ],
  );
});

test("the phone is told which ones need the computer", () => {
  const item = { category: "x", description: "", kind: "builtin", name: "N" };
  const { connections, sharing } = withConnectionSharingV1(
    {
      connections: [
        { ...item, connected: true, id: "github" },
        { ...item, connected: true, id: "google" },
        { ...item, connected: false, id: "notion" },
      ],
    },
    {
      connections: [{ ...GITHUB, shared: true }],
      state: "on",
    },
    ["Linear"],
  );
  assert.deepEqual(
    connections.map((entry) => entry.whenOff),
    ["on", "never", undefined],
  );
  assert.equal(connections[0]?.cloudConnectorId, "github");
  assert.deepEqual(sharing, { failed: ["Linear"], state: "on" });
});

test("a damaged saved choice means not sharing", () => {
  assert.deepEqual(readSharingChoiceV1("yes"), NOT_SHARING);
  assert.deepEqual(readSharingChoiceV1({ all: "true", except: [1, "a"] }), {
    all: false,
    except: ["a"],
    toDelete: [],
  });
});
