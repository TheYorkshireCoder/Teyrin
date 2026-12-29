// Checks the models Teyrin's plans use at one supplier: that each is offered at
// the price we charge for, answers correctly, uses tools, reads pictures and
// how fast it is. It costs about a cent and prints no key.
//
//   node scripts/check-supplier.mjs            asks for the key, hidden
//   node scripts/check-supplier.mjs --prices   prices only, no key needed
//
// Build first: corepack pnpm --filter @teyrin/billing build
/* global AbortSignal, fetch, performance, TextDecoder */
import { Buffer } from "node:buffer";
import { crc32, deflateSync } from "node:zlib";

import { PLAN_MODELS } from "@teyrin/licensing";

import { prepareModelRequest, routesForModel } from "../dist/models.js";
import { runWithFailover } from "../dist/suppliers.js";

const LIMIT_MS = 35_000;

function readHidden(question) {
  const { stdin, stdout } = process;
  if (!stdin.isTTY) throw new Error("Run this in a terminal.");
  // Hidden before the question shows, or a quick paste would appear.
  // Also disable bracketed paste and strip any ANSI/CSI sequences so pasted
  // keys never pick up stray "[200~" / "[201~" markers.
  stdin.setRawMode(true);
  stdin.setEncoding("utf8");
  return new Promise((resolve, reject) => {
    let value = "";
    let escapeState = "none";
    const finish = (settle) => {
      stdin.setRawMode(false);
      stdin.pause();
      stdin.off("data", onData);
      stdout.write("\n");
      settle();
    };
    const onData = (text) => {
      for (const key of text) {
        if (escapeState === "esc") {
          escapeState = key === "[" ? "csi" : "none";
          continue;
        }
        if (escapeState === "csi") {
          if (key >= "@" && key <= "~") escapeState = "none";
          continue;
        }
        if (key === "\x1b") {
          escapeState = "esc";
          continue;
        }
        if (key === "\r" || key === "\n")
          return finish(() => resolve(value.trim()));
        if (key === "\u0003")
          return finish(() => reject(new Error("Stopped.")));
        if (key === "\u007f") value = value.slice(0, -1);
        else if (key > " " && key <= "~") value += key;
      }
    };
    stdin.on("data", onData);
    stdout.write(`\x1b[?2004l${question}`);
  });
}

/** A plain blue square, drawn here so that no picture has to be kept. */
function bluePicture(size = 64) {
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(crc32(body), body.length + 4);
    return out;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header.set([8, 2, 0, 0, 0], 8);
  const row = Buffer.concat([
    Buffer.from([0]),
    Buffer.alloc(size * 3, Buffer.from([20, 60, 230])),
  ]);
  const png = Buffer.concat([
    Buffer.from("\x89PNG\r\n\x1a\n", "latin1"),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(Buffer.concat(Array(size).fill(row)))),
    chunk("IEND", Buffer.alloc(0)),
  ]);
  return `data:image/png;base64,${png.toString("base64")}`;
}

async function ask(route, model, body, apiKey) {
  const prepared = prepareModelRequest({
    max_completion_tokens: 3_000,
    model,
    reasoning_effort: "low",
    ...body,
  });
  if ("code" in prepared) throw new Error(prepared.message);
  const started = performance.now();
  const { response } = await runWithFailover(
    [route],
    prepared.input,
    "supplier-check",
    { deepinfra: { apiKey } },
    (url, init) =>
      fetch(url, { ...init, signal: AbortSignal.timeout(LIMIT_MS) }),
  );
  if (!response.ok || !response.body) {
    const reason = (await response.text()).replaceAll(apiKey, "…");
    throw new Error(`HTTP ${response.status} ${reason.slice(0, 160)}`);
  }
  let first;
  let pending = "";
  let text = "";
  let tool = "";
  let usage = {};
  const decoder = new TextDecoder();
  for await (const bytes of response.body) {
    pending += decoder.decode(bytes, { stream: true });
    const lines = pending.split("\n");
    pending = lines.pop() ?? "";
    for (const line of lines) {
      if (!line.startsWith("data: {")) continue;
      const chunk = JSON.parse(line.slice(6));
      if (chunk.usage) usage = chunk.usage;
      const delta = chunk.choices?.[0]?.delta ?? {};
      const said =
        delta.content ?? delta.reasoning_content ?? delta.reasoning ?? "";
      if (said || delta.tool_calls) first ??= performance.now();
      text += delta.content ?? "";
      tool += delta.tool_calls?.[0]?.function?.arguments ?? "";
    }
  }
  const ended = performance.now();
  const cached = usage.prompt_tokens_details?.cached_tokens ?? 0;
  const { price } = route;
  return {
    charged: usage.estimated_cost,
    ours:
      (((usage.prompt_tokens ?? 0) - cached) * price.input +
        cached * price.cached +
        (usage.completion_tokens ?? 0) * price.output) /
      1e6,
    speed:
      (usage.completion_tokens ?? 0) /
      Math.max(0.001, (ended - (first ?? started)) / 1_000),
    text,
    tool,
    wait: ((first ?? ended) - started) / 1_000,
  };
}

const say = (content) => ({ messages: [{ content, role: "user" }] });
const CHECKS = [
  [
    "sums",
    () =>
      say(
        "Three quotes excluding VAT are £18,400, £16,900 and £22,100. What is the cheapest including 20% VAT? Reply with the amount only.",
      ),
    ({ text }) => /20,?280/u.test(text),
  ],
  [
    "data",
    () =>
      say(
        'From "Invoice 1047, due 3 March 2027, total £612.50" reply with only a JSON object with the keys number, due (YYYY-MM-DD) and total (a number).',
      ),
    ({ text }) => {
      const found = JSON.parse(/\{[\s\S]*\}/u.exec(text)?.[0] ?? "{}");
      return (
        String(found.number) === "1047" &&
        found.due === "2027-03-03" &&
        found.total === 612.5
      );
    },
  ],
  [
    "tools",
    () => ({
      ...say("Read the file notes/site visit.md."),
      tools: [
        {
          function: {
            description: "Reads a file in the project.",
            name: "read_file",
            parameters: {
              properties: { path: { type: "string" } },
              required: ["path"],
              type: "object",
            },
          },
          type: "function",
        },
      ],
    }),
    ({ tool }) => JSON.parse(tool || "{}").path === "notes/site visit.md",
  ],
  [
    "picture",
    () => ({
      messages: [
        {
          content: [
            { text: "What colour is this? One word.", type: "text" },
            { image_url: { url: bluePicture() }, type: "image_url" },
          ],
          role: "user",
        },
      ],
    }),
    ({ text }) => /blue/iu.test(text),
  ],
];

async function check(model, route, apiKey) {
  const canSee = !("code" in prepareModelRequest({ ...CHECKS[3][1](), model }));
  const wrong = [];
  const answers = await Promise.all(
    CHECKS.filter(([name]) => name !== "picture" || canSee).map(
      async ([name, body, right]) => {
        try {
          const answer = await ask(route, model, body(), apiKey);
          let ok = false;
          try {
            ok = right(answer);
          } catch {
            // Not the JSON it was asked for.
          }
          if (!ok) wrong.push(`${name}: wrong answer`);
          return answer;
        } catch (error) {
          wrong.push(`${name}: ${error.message}`);
          return undefined;
        }
      },
    ),
  );
  // On its own, so that the other questions don't slow it down.
  let long;
  try {
    long = await ask(
      route,
      model,
      say("Write 400 words on planning a village hall refurbishment."),
      apiKey,
    );
  } catch (error) {
    wrong.push(`speed: ${error.message}`);
  }
  const all = [...answers, long].filter(Boolean);
  const total = (key) => all.reduce((sum, item) => sum + (item[key] ?? 0), 0);
  return {
    charged: total("charged"),
    model,
    ours: total("ours"),
    passed: answers.length - wrong.filter((w) => !w.startsWith("speed")).length,
    questions: answers.length,
    speed: long?.speed,
    wait: long?.wait,
    wrong,
  };
}

async function listedPrices() {
  const response = await fetch("https://api.deepinfra.com/v1/openai/models", {
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) throw new Error(`Price list: HTTP ${response.status}`);
  const { data } = await response.json();
  return new Map(data.map(({ id, metadata }) => [id, metadata]));
}

const routes = PLAN_MODELS.flatMap((id) => {
  const route = routesForModel(id).find((r) => r.supplier === "deepinfra");
  return route ? [[id, route]] : [];
});

const listed = await listedPrices();
for (const [id, { price, upstream }] of routes) {
  const found = listed.get(upstream);
  const less = 1 - (found?.discount ?? 0);
  const same = (ours, theirs) => Math.abs(ours - theirs * less) < 0.002;
  const ok =
    found?.pricing &&
    same(price.input, found.pricing.input_tokens) &&
    same(price.output, found.pricing.output_tokens) &&
    same(price.cached, found.pricing.cache_read_tokens);
  console.log(
    `${ok ? "PASS" : "FAIL"}  ${id}: ${found ? (ok ? "offered at our price" : `price differs: ${JSON.stringify(found.pricing)}, less ${found.discount ?? 0}`) : "not offered"}`,
  );
  if (!ok) process.exitCode = 1;
}

if (!process.argv.includes("--prices")) {
  const apiKey = await readHidden("\nDeepInfra key (hidden as you paste): ");
  if (!apiKey) throw new Error("No key was given.");
  console.log(`Key received (${apiKey.length} characters).`);
  const allowed = await fetch("https://api.deepinfra.com/v1/me", {
    headers: { Authorization: `Bearer ${apiKey}` },
    signal: AbortSignal.timeout(LIMIT_MS),
  });
  if (allowed.status === 401) {
    console.error(
      "DeepInfra rejected that key (HTTP 401). Please check that the full key was copied cleanly.",
    );
    process.exit(1);
  }
  if (allowed.status === 403) {
    console.log(
      "DeepInfra /v1/me returned HTTP 403 (normal for inference-only scoped keys) — testing the four models directly…\n",
    );
  } else if (!allowed.ok) {
    console.log(
      `DeepInfra /v1/me returned HTTP ${allowed.status} — testing the four models directly…\n`,
    );
  } else {
    console.log("Testing. This takes about a minute…\n");
  }
  const results = await Promise.all(
    routes.map(([id, route]) => check(id, route, apiKey)),
  );
  for (const r of results) {
    console.log(
      `${r.wrong.length ? "FAIL" : "PASS"}  ${r.model}: ${r.passed}/${r.questions} right, first words in ${r.wait?.toFixed(1) ?? "?"} s, ${r.speed?.toFixed(0) ?? "?"} tokens a second, cost $${r.charged.toFixed(5)} (we'd count $${r.ours.toFixed(5)})`,
    );
    for (const line of r.wrong) console.log(`      ${line}`);
    if (r.wrong.length) process.exitCode = 1;
  }
}
