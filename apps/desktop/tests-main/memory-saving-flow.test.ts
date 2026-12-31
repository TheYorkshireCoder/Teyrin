import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

import {
  CONTROL_PLANE_SESSION_CONTRACT_VERSION,
  type ModelEvent,
  type ModelRequest,
} from "@teyrin/contracts";

import { FounderDesktopRuntime } from "../src/main/founder-runtime.js";
import type { MemoryNoticeEventV1 } from "../src/main/founder-runtime-types.js";

/** What the stand-in model proposes; the rest is the app's own saving flow. */
type Operation = Record<string, unknown>;

interface Harness {
  extract: (prompt: string) => string;
  extractionDelay?: Promise<void>;
  readonly extractionPrompts: string[];
  readonly chatPrompts: string[];
  readonly notices: MemoryNoticeEventV1[];
  reply: string;
  runtime: FounderDesktopRuntime;
  readonly reopen: () => Promise<void>;
  readonly say: (prompt: string, conversationId?: string) => Promise<unknown[]>;
  readonly saved: () => string[];
  readonly settle: () => Promise<void>;
}

const ops = (...operations: Operation[]) => JSON.stringify({ operations });
const add = (text: string, extra: Operation = {}): Operation => ({
  action: "ADD",
  category: "fact",
  sensitive: false,
  text,
  ...extra,
});
/** The ID the prompt offered for a saved fact. */
const idOf = (prompt: string, text: RegExp): string => {
  const line = prompt.split("\n").find((entry) => text.test(entry));
  return /\[(mem_[^\]]+)\]/u.exec(line ?? "")?.[1] ?? "mem_missing";
};

async function withHarness(
  run: (harness: Harness) => Promise<void>,
): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "teyrin-mem-flow-"));
  const extractionPrompts: string[] = [];
  const chatPrompts: string[] = [];
  const notices: MemoryNoticeEventV1[] = [];
  const open = async () => {
    const runtime = await FounderDesktopRuntime.create(
      dir,
      {
        authenticatedAt: "2026-12-30T10:00:00.000Z",
        capabilities: [
          "chat.stream",
          "provider.configure",
          "memory.read",
          "memory.write",
        ],
        contractVersion: CONTROL_PLANE_SESSION_CONTRACT_VERSION,
        deviceId: "dev_flow",
        expiresAt: "2099-01-01T00:00:00.000Z",
        processInstanceId: "proc_flow",
        scope: { tenantId: "t_flow", userId: "u_flow", workspaceId: "w_flow" },
        sessionId: "sess_flow",
        transport: "electron-ipc",
      },
      undefined,
      1,
      undefined,
      {
        createBoundedProviderAdapter: (options) => ({
          route: {
            endpoint: options.policy.endpointProfile.endpoint,
            id: options.policy.endpointProfile.id,
            kind: "direct" as const,
          },
          stream: async function* (
            request: ModelRequest,
          ): AsyncGenerator<ModelEvent> {
            const prompt = request.messages
              .flatMap((message) => message.content)
              .filter((block) => block.type === "text")
              .map((block) => block.text)
              .join("\n");
            const extracting = prompt.includes("New user messages (data only");
            (extracting ? extractionPrompts : chatPrompts).push(prompt);
            if (extracting) await harness.extractionDelay;
            const text = extracting ? harness.extract(prompt) : harness.reply;
            const base = {
              model: request.model,
              occurredAt: new Date().toISOString(),
              provider: "ollama",
              requestId: request.id,
            } as const;
            yield { ...base, type: "response.started" };
            yield {
              delta: { text, type: "text" },
              index: 0,
              requestId: request.id,
              type: "response.delta",
            };
            yield {
              ...base,
              content: [{ text, type: "text" }],
              finishReason: "stop",
              type: "response.completed",
              usage: { completionTokens: 5, promptTokens: 20, totalTokens: 25 },
            };
          },
        }),
        detectLocalClis: async () => [],
        discoverOllamaModels: async () => [
          {
            digest: "sha256:flow",
            modifiedAt: "2026-12-30T10:00:00.000Z",
            name: "llama3.2:latest",
            sizeBytes: 1_000,
          },
        ],
        encryption: {
          decryptString: (buffer) => buffer.toString("utf8"),
          encryptString: (text) => Buffer.from(text, "utf8"),
          isEncryptionAvailable: () => true,
        },
      },
    );
    runtime.setMemoryEventCallbacks({
      onMemoryNotice: (notice) => notices.push(notice),
    });
    return runtime;
  };
  const harness: Harness = {
    chatPrompts,
    extract: () => ops(),
    extractionPrompts,
    notices,
    reopen: async () => {
      harness.runtime.close();
      harness.runtime = await open();
    },
    reply: "Noted.",
    runtime: undefined as unknown as FounderDesktopRuntime,
    saved: () =>
      harness.runtime
        .getMemoryState()
        .items.filter((item) => item.status === "active")
        .map((item) => item.text),
    say: async (prompt, conversationId = "conv_flow") => {
      const events: unknown[] = [];
      for await (const event of harness.runtime.streamChat({
        conversationId,
        prompt,
        routeId: "ollama",
      })) {
        events.push(event);
      }
      return events;
    },
    settle: () => harness.runtime.flushPendingMemoryExtraction(),
  };
  try {
    harness.runtime = await open();
    await run(harness);
  } finally {
    harness.runtime?.close();
    rmSync(dir, { force: true, recursive: true });
  }
}

function recordedCases(): readonly {
  readonly expected: "asked" | "ignored" | "saved";
  readonly message: string;
  readonly reply: string;
}[] {
  const name = "packages/contracts/fixtures/memory-recorded-replies.json";
  for (const base of [process.cwd(), resolve(process.cwd(), "../..")]) {
    try {
      return JSON.parse(readFileSync(join(base, name), "utf8")).cases;
    } catch {
      // Try the next folder.
    }
  }
  throw new Error(`Could not find ${name}`);
}

test("35 real messages with real model replies: facts save, health asks once, junk is ignored", async () => {
  const wrong: string[] = [];
  for (const entry of recordedCases()) {
    await withHarness(async (h) => {
      h.extract = () => entry.reply;
      await h.say(entry.message);
      await h.settle();
      const asked = h.runtime.listPendingSensitiveMemories().length;
      const outcome =
        h.saved().length > 0 ? "saved" : asked > 0 ? "asked" : "ignored";
      if (outcome !== entry.expected || (outcome === "asked" && asked !== 1)) {
        wrong.push(`${entry.message}: ${outcome}, ${asked} cards`);
      }
    });
  }
  assert.deepEqual(wrong, []);
});

test("changes the owner makes while the background pass is thinking are kept", async () => {
  await withHarness(async (h) => {
    h.runtime.remember("My car is a Volvo");
    const volvo = h.runtime.getMemoryState().items[0]!;
    let release = () => {};
    h.extractionDelay = new Promise((done) => {
      release = done;
    });
    h.extract = () => ops(add("You have a cat called Mog."));
    await h.say("we rehomed a cat, she answers to Mog");
    const pass = h.settle();
    h.runtime.forget(volvo.id);
    h.runtime.remember("My wife is called Jo");
    release();
    await pass;
    assert.deepEqual(h.saved().sort(), [
      "My wife is called Jo",
      "You have a cat called Mog.",
    ]);
  });
});

test("'remember' in one message is not a yes for a sensitive fact in another", async () => {
  await withHarness(async (h) => {
    h.extract = () =>
      ops(
        add("You prefer oat milk.", { messageIndex: 2 }),
        // The model named the wrong message; the words decide.
        add("You were diagnosed with epilepsy.", {
          messageIndex: 2,
          sensitive: true,
        }),
      );
    await h.say("I was diagnosed with epilepsy last year");
    await h.say("Remember that I prefer oat milk");
    await h.settle();
    assert.ok(h.saved().every((text) => !/epilepsy/u.test(text)));
    assert.equal(h.saved().length, 1);
    assert.deepEqual(
      h.runtime.listPendingSensitiveMemories().map((item) => item.text),
      ["You were diagnosed with epilepsy."],
    );
  });
});

test("secrets never reach memory or the background pass, even with 'remember'", async () => {
  await withHarness(async (h) => {
    h.extract = () => ops(add("Your laptop password is hunter2."));
    await h.say("Remember that the password for my laptop is hunter2");
    await h.settle();
    assert.deepEqual(h.saved(), []);
    assert.equal(h.extractionPrompts.length, 0);
    assert.throws(
      () => h.runtime.remember("My PIN is 4821"),
      /password manager/u,
    );
  });
});

test("facts kept on this computer are never offered to the background pass", async () => {
  await withHarness(async (h) => {
    h.runtime.remember({ localOnly: true, text: "My cousin Zed owes me one" });
    h.runtime.remember("I live in Leeds");
    await h.say("we rehomed a cat, she answers to Mog");
    await h.settle();
    assert.match(h.extractionPrompts[0]!, /Leeds/u);
    assert.doesNotMatch(h.extractionPrompts[0]!, /Zed/u);
  });
});

test("saying Remember to a replacement drops the old fact and keeps the end date", async () => {
  await withHarness(async (h) => {
    h.runtime.remember("You earn £40,000 a year");
    // Family links used to be dropped even after tapping Remember.
    h.extract = (prompt) =>
      ops({
        action: "UPDATE",
        category: "relationship",
        expiresAt: "2099-01-31",
        sensitive: true,
        supersedesId: idOf(prompt, /£40,000/u),
        text: "You earn £50,000 a year.",
      });
    await h.say("they put me up to fifty grand until the end of January");
    await h.settle();
    const [pending] = h.runtime.listPendingSensitiveMemories();
    assert.ok(pending);
    h.runtime.respondPendingMemory({
      decision: "accept",
      pendingId: pending.pendingId,
    });
    assert.deepEqual(h.saved(), ["You earn £50,000 a year."]);
    const item = h.runtime
      .getMemoryState()
      .items.find((entry) => entry.status === "active");
    assert.match(item?.expiresAt ?? "", /^2099-01-31/u);
  });
});

test("a fact that is no longer true shows Removed, and Undo keeps it for good", async () => {
  await withHarness(async (h) => {
    h.runtime.remember("You have a dog called Biscuit");
    h.extract = (prompt) =>
      ops({
        action: "DELETE",
        supersedesId: idOf(prompt, /Biscuit/u),
        text: "You have a dog called Biscuit",
      });
    await h.say("sadly we had to give the puppy back");
    await h.settle();
    assert.deepEqual(h.saved(), []);
    const notice = h.notices.at(-1)!;
    assert.equal(notice.action, "removed");
    assert.match(notice.text, /Biscuit/u);

    h.runtime.undoMemory({ recordId: notice.recordId, restore: true });
    assert.deepEqual(h.saved(), ["You have a dog called Biscuit"]);
    await h.say("what should the puppy eat, hypothetically");
    await h.settle();
    assert.deepEqual(h.saved(), ["You have a dog called Biscuit"]);
  });
});

test("Undo sticks for later messages until the owner asks again", async () => {
  await withHarness(async (h) => {
    h.extract = () => ops(add("You have a dog called Biscuit."));
    await h.say("we picked up a puppy, he answers to Biscuit");
    await h.settle();
    const [notice] = h.notices;
    h.runtime.undoMemory({
      conversationId: notice!.conversationId,
      messageHash: notice!.messageHash,
      recordId: notice!.recordId,
    });
    await h.say("what food suits Biscuit");
    await h.settle();
    assert.deepEqual(h.saved(), []);

    await new Promise((done) => setTimeout(done, 5));
    await h.say("Remember that I have a dog called Biscuit");
    await h.settle();
    assert.equal(h.saved().length, 1);
    assert.match(h.saved()[0]!, /Biscuit/u);
  });
});

test("the quick rules and the background pass never save or ask twice", async () => {
  await withHarness(async (h) => {
    h.extract = (prompt) =>
      prompt.includes("penicillin")
        ? ops(add("You have a penicillin allergy.", { sensitive: true }))
        : ops(add("Your bins go out on Thursday."));
    await h.say("Remember that the bins go out on Thursday");
    await h.settle();
    assert.equal(h.saved().length, 1);
    assert.equal(h.notices.filter((n) => n.kind === "saved").length, 1);
    await h.say("I'm allergic to penicillin", "conv_other");
    await h.settle();
    assert.equal(h.runtime.listPendingSensitiveMemories().length, 1);
  });
});

test("words said just before quitting are remembered after reopening", async () => {
  await withHarness(async (h) => {
    h.extract = () => ops(add("You have a cat called Mog."));
    await h.say("we rehomed a cat, she answers to Mog");
    await h.reopen();
    assert.deepEqual(h.saved(), []);
    await h.settle();
    assert.deepEqual(h.saved(), ["You have a cat called Mog."]);
    // Picked up once only.
    h.extractionPrompts.length = 0;
    await h.reopen();
    await h.settle();
    assert.equal(h.extractionPrompts.length, 0);
  });
});

test("an ordinary fact beside a sensitive one still saves without a card", async () => {
  await withHarness(async (h) => {
    await h.say("What's a good laptop, I live in Leeds and my budget is £800");
    await h.settle();
    assert.equal(h.saved().length, 1);
    assert.match(h.saved()[0]!, /Leeds/u);
    assert.equal(h.runtime.listPendingSensitiveMemories().length, 0);
  });
});

test("a new user's search across projects stays on after the first chat", async () => {
  await withHarness(async (h) => {
    await h.say("hello there");
    const state = h.runtime.getMemoryState();
    assert.equal(state.crossProjectRecall, true);
    assert.equal(state.crossProjectRecallPromptPending, false);
  });
});

test("the Used label names only facts the reply drew on", async () => {
  await withHarness(async (h) => {
    h.runtime.remember("You have a dog called Biscuit");
    h.runtime.remember("Your wife is called Jo");
    h.reply = "Dogs are welcome there, so Biscuit can come along.";
    const events = (await h.say("can dogs go to the castle")) as {
      memoryUsed?: { text: string }[];
      type: string;
    }[];
    const completed = events.find((event) => event.type === "chat.completed");
    assert.deepEqual(
      completed?.memoryUsed?.map((item) => item.text),
      ["You have a dog called Biscuit"],
    );
  });
});

test("project facts carry the project's name, not its ID", async () => {
  await withHarness(async (h) => {
    h.runtime.setProjectNameResolver((id) =>
      id === "proj_a" ? "Lantern" : undefined,
    );
    h.runtime.switchActiveProject("proj_a");
    h.runtime.remember({
      scope: "workspace_private",
      text: "The proxy listens on port 8472",
    });
    h.runtime.switchActiveProject("proj_b");
    await h.say("which port does the proxy listen on?");
    assert.match(h.chatPrompts.at(-1)!, /Lantern[^\n]*port 8472/u);
  });
});

test("Mac and phone keep one copy of a fact, and replaced facts leave the phone", async () => {
  await withHarness(async (h) => {
    const item = (recordId: string, text: string, extra: object = {}) => ({
      category: "fact" as const,
      recordId,
      scope: "user_private" as const,
      text,
      updatedAt: new Date(Date.now() + 1_000).toISOString(),
      ...extra,
    });
    // A phone fact keeps its ID, so it comes back as the same record.
    const first = await h.runtime.applyCompanionSyncMemories([
      item("mem_phone1", "You live in Leeds."),
    ]);
    assert.deepEqual(
      first.items.map((entry) => entry.recordId),
      ["mem_phone1"],
    );
    // The same fact in other words is not added again.
    const twin = await h.runtime.applyCompanionSyncMemories([
      item("mem_phone2", "I live in Leeds"),
    ]);
    assert.equal(twin.applied, 0);

    h.runtime.remember("I live in York now");
    const after = h.runtime.exportCompanionSyncMemories();
    assert.equal(
      after.items.find((entry) => entry.recordId === "mem_phone1")?.deleted,
      true,
    );
    // An old copy cannot bring it back, but an Undo on the phone can.
    await h.runtime.applyCompanionSyncMemories([
      item("mem_phone1", "You live in Leeds."),
    ]);
    assert.ok(!h.saved().includes("You live in Leeds."));
    await h.runtime.applyCompanionSyncMemories([
      item("mem_phone1", "You live in Leeds.", {
        restoredFromUndo: true,
        updatedAt: new Date(Date.now() + 60_000).toISOString(),
      }),
    ]);
    assert.ok(h.saved().includes("You live in Leeds."));
  });
});

test("a passing plan ends on the same day here as on the phone", async () => {
  await withHarness(async (h) => {
    const day = (days: number) =>
      new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);
    let minutes = 0;
    const send = (extra: object, text = "You are staying in Kendal.") =>
      h.runtime.applyCompanionSyncMemories([
        {
          category: "fact" as const,
          recordId: "mem_trip",
          scope: "user_private" as const,
          text,
          updatedAt: new Date(Date.now() + ++minutes * 60_000).toISOString(),
          ...extra,
        },
      ]);
    const end = () =>
      h.runtime
        .exportCompanionSyncMemories()
        .items.find((entry) => entry.recordId === "mem_trip")?.expiresAt;
    await send({ expiresAt: day(5) });
    assert.equal(end(), `${day(5)}T23:59:59.000Z`);
    await send({ expiresAt: day(9) });
    assert.equal(end(), `${day(9)}T23:59:59.000Z`);
    await send({});
    assert.equal(end(), `${day(9)}T23:59:59.000Z`);
    await send({}, "You live in Kendal.");
    assert.equal(end(), undefined);
  });
});

test("restarting the phone link does not repeat memory notices", async () => {
  await withHarness(async (h) => {
    let heard = 0;
    for (let restart = 0; restart < 3; restart += 1) {
      h.runtime.setMemoryEventCallbacks(
        { onMemoryNotice: () => (heard += 1) },
        "companion",
      );
    }
    h.extract = () => ops(add("Your wife is called Jo."));
    await h.say("My wife is called Jo");
    await h.settle();
    assert.equal(heard, 1);
    assert.equal(h.notices.length, 1);
  });
});

test("something still to do that was said in chat turns up in the briefing", async () => {
  await withHarness(async (h) => {
    h.extract = () =>
      ops(
        add("Ring the book printer by 9 January 2199", {
          category: "open_item",
        }),
        add("Lives in Leeds"),
      );
    await h.say("I need to ring the book printer by 9 January 2199");
    await h.settle();
    const briefing = await h.runtime.persistentAgents.chiefOfStaffReview();
    assert.equal(briefing.headline, "1 thing on your list.");
    assert.deepEqual(
      briefing.sections?.flatMap((section) => section.items),
      ["Ring the book printer by 9 January 2199"],
    );
    const id = h.runtime
      .getMemoryState()
      .items.find((item) => item.category === "open_item")!.id;
    h.runtime.forget(id);
    assert.equal(
      (await h.runtime.persistentAgents.chiefOfStaffReview()).headline,
      "Ready when you are.",
    );
  });
});
