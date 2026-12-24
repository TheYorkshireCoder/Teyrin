import assert from "node:assert/strict";
import test from "node:test";

import type { ModelToolCallContentBlock } from "@teyrin/contracts";

import type { TrustedChatToolV1 } from "./chat-loop-types.js";
import {
  EarlyLookupsV1,
  MAX_EARLY_LOOKUPS_PER_ROUND,
} from "./early-lookups.js";

function lookup(
  name = "web.search",
  execute: TrustedChatToolV1["execute"] = () =>
    Promise.resolve({ content: "found", status: "success" }),
  effectClass: "read" | "write" = "read",
): TrustedChatToolV1 {
  return {
    applicableClassifications: ["public", "internal"],
    cancellation: "abort_signal",
    definition: {
      description: "Look something up.",
      inputSchema: {
        additionalProperties: false,
        properties: { query: { minLength: 1, type: "string" } },
        required: ["query"],
        type: "object",
      },
      name,
    },
    deriveResultClassification: () => "public",
    effectClass,
    execute,
    isEligible: () => true,
    label: "Looking…",
    maxResultBytes: 1_000,
    name,
  };
}

function call(
  id: string,
  name = "web.search",
  argumentsJson = '{"query":"teyrin"}',
): ModelToolCallContentBlock {
  return { argumentsJson, id, name, type: "tool_call" };
}

test("an early lookup runs once and is handed to the identical call only", async () => {
  let runs = 0;
  const tool = lookup("web.search", () => {
    runs += 1;
    return Promise.resolve({ content: `run ${runs}`, status: "success" });
  });
  const early = new EarlyLookupsV1();
  const signal = new AbortController().signal;
  assert.equal(early.begin(call("a"), tool, "internal"), true);
  assert.equal(early.begin(call("a"), tool, "internal"), false);
  assert.equal(
    early.claim(call("a", "web.search", '{"query":"other"}'), signal),
    undefined,
  );
  assert.equal((await early.claim(call("a"), signal))?.content, "run 1");
  assert.equal(early.claim(call("a"), signal), undefined);
  assert.equal(runs, 1);
});

test("nothing that writes, touches the workspace or has bad input starts early", () => {
  const early = new EarlyLookupsV1();
  const never = () => assert.fail("must not run early");
  for (const [tool, proposed] of [
    [lookup("code.run", never), call("a", "code.run")],
    [lookup("code.read", never), call("b", "code.read")],
    [lookup("media.generate_image", never), call("c", "media.generate_image")],
    [lookup("web.search", never, "write"), call("d")],
    [lookup("web.search", never), call("e", "web.fetch")],
    [lookup("web.search", never), call("f", "web.search", '{"query":7}')],
    [lookup("web.search", never), call("g", "web.search", '{"query":')],
    [undefined, call("h")],
  ] as const) {
    assert.equal(early.begin(proposed, tool, "internal"), false);
  }
});

test("Stop and an abandoned reply cancel lookups, and failures stay handled", async () => {
  const signals: AbortSignal[] = [];
  const tool = lookup("web.fetch", (_value, signal) => {
    signals.push(signal!);
    return new Promise((_resolve, reject) => {
      signal!.addEventListener("abort", () => reject(new Error("stopped")));
    });
  });
  const stop = new AbortController();
  const stopped = new EarlyLookupsV1(stop.signal);
  assert.equal(stopped.begin(call("a", "web.fetch"), tool, "internal"), true);
  stop.abort();
  assert.equal(signals[0]?.aborted, true);
  assert.equal(stopped.begin(call("b", "web.fetch"), tool, "internal"), false);

  const abandoned = new EarlyLookupsV1();
  abandoned.begin(call("c", "web.fetch"), tool, "internal");
  abandoned.discard();
  assert.equal(signals[1]?.aborted, true);

  const claimed = new EarlyLookupsV1();
  claimed.begin(call("d", "web.fetch"), tool, "internal");
  const boundary = new AbortController();
  const outcome = claimed.claim(call("d", "web.fetch"), boundary.signal);
  claimed.discard();
  assert.equal(signals[2]?.aborted, false, "a claimed lookup keeps running");
  boundary.abort();
  await assert.rejects(outcome!, /stopped/u);
});

test("one reply starts only a few lookups early", () => {
  const early = new EarlyLookupsV1();
  const started = Array.from({ length: 10 }, (_, index) =>
    early.begin(call(`call_${index}`), lookup(), "internal"),
  ).filter(Boolean);
  assert.equal(started.length, MAX_EARLY_LOOKUPS_PER_ROUND);
});
