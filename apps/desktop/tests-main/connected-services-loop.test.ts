import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { ChatLoopRunStoreV1, DesktopChatRuntime } from "@teyrin/chat-runtime";
import {
  assertModelToolDefinition,
  CONTROL_PLANE_SESSION_CONTRACT_VERSION,
  DESKTOP_CHAT_V2_CONTRACT_VERSION,
  type AuthenticatedControlPlaneSessionV2,
  type ModelEvent,
  type ModelRequest,
} from "@teyrin/contracts";
import { FounderStateRepository } from "@teyrin/founder-state";
import { LocalStateStore } from "@teyrin/local-state";
import { TransactionalTaskEventStoreV2 } from "@teyrin/task-runtime";

import { composeChatToolRegistry } from "../src/main/chat-tools.js";
import {
  connectorTools,
  serviceCitation,
  type GoogleServiceV1,
  type ToolWriteGateV1,
} from "../src/main/connector-tools.js";
import { connectMcpServer } from "../src/main/mcp-connect.js";
import { McpHub, type McpServerConfigV1 } from "../src/main/mcp-hub.js";

/*
 * M5 acceptance, short of a live account: "what's on my calendar tomorrow
 * and which emails need a reply" runs through the real loop with the real
 * connector tools, and a real local MCP server's tool is called in the same
 * request.
 */

const NOW = "2026-10-22T12:00:00.000Z";
const scope = {
  tenantId: "tenant_m5",
  userId: "user_m5",
  workspaceId: "workspace_m5",
};
const session: AuthenticatedControlPlaneSessionV2 = {
  authenticatedAt: NOW,
  capabilities: ["chat.stream"],
  contractVersion: CONTROL_PLANE_SESSION_CONTRACT_VERSION,
  deviceId: "device_m5",
  expiresAt: "2099-10-22T12:00:00.000Z",
  processInstanceId: "process_m5",
  scope,
  sessionId: "session_m5",
  transport: "electron-ipc",
};

const event = {
  attendees: ["sam@example.com"],
  description: "",
  end: "2026-10-23T10:30:00+01:00",
  id: "evt_site_review",
  location: "Leeds office",
  start: "2026-10-23T10:00:00+01:00",
  title: "Site review",
  webUrl: "https://www.google.com/calendar/event?eid=evt_site_review",
};
const mail = {
  date: "2026-10-22T08:00:00.000Z",
  from: "Alex <alex@example.com>",
  id: "msg_quote",
  snippet: "Can you confirm the quote by Friday?",
  subject: "Quote",
  to: "me@example.com",
  unread: true,
  webUrl: "https://mail.google.com/mail/u/0/#all/msg_quote",
};

function completed(
  request: ModelRequest,
  content: unknown[],
  finish: string,
): ModelEvent[] {
  return [
    {
      model: request.model,
      occurredAt: NOW,
      provider: "stub",
      requestId: request.id,
      type: "response.started",
    },
    ...(finish === "stop"
      ? [
          {
            delta: content[0] as { text: string; type: "text" },
            index: 0,
            requestId: request.id,
            type: "response.delta" as const,
          },
        ]
      : []),
    {
      content,
      finishReason: finish,
      model: request.model,
      occurredAt: NOW,
      provider: "stub",
      requestId: request.id,
      type: "response.completed",
      usage: { completionTokens: 10, promptTokens: 50, totalTokens: 60 },
    } as ModelEvent,
  ];
}

const TRANSIENT_MCP_START_TIMEOUT_RE =
  /did not start in time|did not list its tools in time/iu;

async function connectMcpServerReady(
  hub: McpHub,
  serverId: string,
  maxAttempts = 3,
) {
  let tested = await hub.test(serverId);
  for (
    let attempt = 1;
    attempt < maxAttempts &&
    tested.status === "error" &&
    TRANSIENT_MCP_START_TIMEOUT_RE.test(tested.error ?? "");
    attempt++
  ) {
    tested = await hub.test(serverId);
  }
  return tested;
}

test(
  "tomorrow's calendar, mail needing a reply and an MCP tool, in one request",
  { timeout: 60_000 },
  async () => {
    const directory = mkdtempSync(join(tmpdir(), "teyrin-m5-loop-"));
    const state = new LocalStateStore({
      databasePath: join(directory, "state.sqlite"),
      keyProvider: {
        getProfileKey: () => ({ key: randomBytes(32), keyId: "m5-key" }),
      },
      profileId: "founder-alpha",
    });
    let configs: readonly McpServerConfigV1[] = [];
    const hub = new McpHub(
      { load: () => configs, save: (next) => (configs = next) },
      connectMcpServer,
      assertModelToolDefinition,
    );
    try {
      const calls: string[] = [];
      const unused = async (): Promise<never> => {
        throw new Error("not used");
      };
      const google: GoogleServiceV1 = {
        account: "me@example.com",
        createDraft: unused,
        createEvent: unused,
        listEvents: async (window) => {
          calls.push(`calendar ${window.from} ${window.to}`);
          return [event];
        },
        readDrive: unused,
        readMail: unused,
        searchDrive: unused,
        searchMail: async (query) => {
          calls.push(`gmail ${query}`);
          return [mail];
        },
        sendMail: unused,
      };
      const approvals: string[] = [];
      const gate: ToolWriteGateV1 = {
        async run(request, execute) {
          approvals.push(request.toolName);
          return { status: "done", ...(await execute()) };
        },
      };
      hub.add({
        args: [
          join(process.cwd(), "tests-main", "fixtures", "mcp-echo-server.mjs"),
        ],
        command: process.execPath,
        name: "Echo",
        transport: "stdio",
      });
      const tested = await connectMcpServerReady(hub, configs[0]!.id);
      assert.equal(tested.status, "ready", tested.error ?? "");
      const tools = [
        ...connectorTools({ google }, gate, 24_000),
        ...(await hub.tools(gate, 24_000)),
      ];
      const runStore = new ChatLoopRunStoreV1(state);
      const calendarId = serviceCitation("calendar", {
        content: "",
        id: event.id,
        title: "",
      }).sourceId;
      const mailId = serviceCitation("gmail", {
        content: "",
        id: mail.id,
        title: "",
      }).sourceId;
      const requests: ModelRequest[] = [];
      const runtime = new DesktopChatRuntime({
        chatLoopPolicy: {
          configuration: { parallelToolCalls: true },
          enabled: true,
          limits: runStore.limits,
          monotonicNowMs: () => Date.now(),
          registry: composeChatToolRegistry(tools),
          runStore,
        },
        founderState: new FounderStateRepository(state, scope),
        now: () => new Date(NOW),
        providerFabric: {
          async *stream(request) {
            requests.push(request);
            if (requests.length === 1) {
              yield* completed(
                request,
                [
                  {
                    argumentsJson: JSON.stringify({
                      from: "2026-10-23T00:00:00",
                      to: "2026-10-24T00:00:00",
                    }),
                    id: "call_calendar",
                    name: "calendar.list_events",
                    type: "tool_call",
                  },
                  {
                    argumentsJson: JSON.stringify({
                      query: "is:unread newer_than:7d",
                    }),
                    id: "call_gmail",
                    name: "gmail.search",
                    type: "tool_call",
                  },
                  {
                    argumentsJson: JSON.stringify({ text: "ping" }),
                    id: "call_echo",
                    name: "mcp.echo.echo",
                    type: "tool_call",
                  },
                ],
                "tool_call",
              );
              return;
            }
            yield* completed(
              request,
              [
                {
                  text: `Tomorrow you have the site review at 10:00 in Leeds [[cite:${calendarId}]]. Alex is waiting on the quote by Friday [[cite:${mailId}]].`,
                  type: "text",
                },
              ],
              "stop",
            );
          },
        },
        resolveModelRoute: () => ({
          identityDigest: "e".repeat(64),
          model: "stub-model",
          profileId: "stub-profile",
          provider: "stub",
          reason: "Stub route.",
        }),
        taskEvents: new TransactionalTaskEventStoreV2(state),
      });
      for await (const streamed of runtime.stream({
        idempotencyKey: "m5-acceptance",
        inputClassification: "internal",
        request: {
          contractVersion: DESKTOP_CHAT_V2_CONTRACT_VERSION,
          conversationId: "conversation_m5",
          modelRoute: "stub-model",
          prompt:
            "What's on my calendar tomorrow and which emails need a reply?",
        },
        session,
        taskId: "task_m5",
      }))
        void streamed;

      const firstSystem = requests[0]?.messages.find(
        (message) => message.role === "system",
      );
      assert.doesNotMatch(
        JSON.stringify(firstSystem?.content),
        /The person's local date and time/u,
        "the system prompt stays static for prompt caching",
      );
      const currentUser = requests[0]?.messages.find(
        (message) =>
          message.role === "user" &&
          JSON.stringify(message.content).includes("What's on my calendar"),
      );
      assert.match(
        JSON.stringify(currentUser?.content),
        /The person's local date and time is Thursday,? 22 October 2026/u,
        "the model can work out what tomorrow is",
      );
      assert.ok(
        requests[0]?.tools?.some((tool) => tool.name === "mcp.echo.echo"),
        "the MCP server's tool is offered with the built-in ones",
      );
      assert.deepEqual(calls, [
        "calendar 2026-10-23T00:00:00 2026-10-24T00:00:00",
        "gmail is:unread newer_than:7d",
      ]);
      assert.deepEqual(
        approvals,
        ["mcp.echo.echo"],
        "only the MCP call needed approval",
      );
      const results = JSON.stringify(requests[1]?.messages);
      assert.match(results, /Site review/u);
      assert.match(results, /Can you confirm the quote by Friday/u);
      assert.match(results, /echo: ping/u);

      const conversation = new FounderStateRepository(state, scope)
        .loadConversation("conversation_m5")
        .project(scope, "conversation_m5");
      const answer = conversation.at(-1);
      assert.equal(answer?.message.role, "assistant");
      assert.match(answer?.message.content ?? "", /site review at 10:00/u);
      assert.deepEqual(
        answer?.message.sourcePointers
          .map((pointer) => pointer.sourceId)
          .sort(),
        [calendarId, mailId].sort(),
        "the answer cites the event and the email",
      );
    } finally {
      await hub.close();
      state.close();
      rmSync(directory, {
        force: true,
        maxRetries: 5,
        recursive: true,
        retryDelay: 50,
      });
    }
  },
);
