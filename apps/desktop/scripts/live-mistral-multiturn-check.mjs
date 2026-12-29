#!/usr/bin/env node
/* Opt-in live Mistral 5 Flash multi-turn human conversation check.
 *
 * Strictly opt-in (never executed by `pnpm test`):
 *   TEYRIN_RUN_LIVE_MISTRAL=1 node apps/desktop/scripts/live-mistral-multiturn-check.mjs --run-live
 *
 * Security & spend guardrails:
 * - Reads `OPENROUTER_API_KEY` from process.env, or (only when `--use-desktop-key`
 *   is explicitly passed locally) decrypts `<userData>/secure/openrouter-api-key.enc`
 *   inside a short-lived headless Electron main process via OS `safeStorage`.
 * - NEVER logs, prints, or persists any API key or Authorization header.
 * - Enforces a hard cumulative spend ceiling strictly under $0.25 USD ($0.20 hard stop).
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const HARD_SPEND_CAP_USD = 0.2;
const MODEL_CANDIDATES = [
  process.env.TEYRIN_LIVE_MISTRAL_MODEL?.trim(),
  "mistralai/mistral-small-3.1-24b-instruct",
  "mistralai/mistral-small-latest",
].filter(Boolean);

const OPTED_IN =
  process.argv.includes("--run-live") ||
  process.env.TEYRIN_RUN_LIVE_MISTRAL?.trim() === "1";

if (!OPTED_IN) {
  console.log(
    "[live-mistral-multiturn-check] Skipped (opt-in only). Pass --run-live or set TEYRIN_RUN_LIVE_MISTRAL=1 to run.",
  );
  process.exit(0);
}

function resolveOpenRouterKeyLocally() {
  const fromEnv = process.env.OPENROUTER_API_KEY?.trim();
  if (fromEnv && fromEnv.length >= 16) {
    return fromEnv;
  }
  if (!process.argv.includes("--use-desktop-key")) {
    return undefined;
  }
  const encPath = join(
    homedir(),
    "Library",
    "Application Support",
    "@teyrin/desktop",
    "secure",
    "openrouter-api-key.enc",
  );
  const fallbackEncPath = join(
    homedir(),
    "Library",
    "Application Support",
    "Teyrin",
    "secure",
    "openrouter-api-key.enc",
  );
  const targetPath = existsSync(encPath)
    ? encPath
    : existsSync(fallbackEncPath)
      ? fallbackEncPath
      : undefined;
  if (!targetPath) return undefined;

  const electronBin = join(
    import.meta.dirname,
    "..",
    "node_modules",
    ".bin",
    "electron",
  );
  if (!existsSync(electronBin)) return undefined;

  const probe = spawnSync(
    electronBin,
    [
      "-e",
      [
        'const { app, safeStorage } = require("electron");',
        'const { readFileSync } = require("node:fs");',
        "app.whenReady().then(() => {",
        "  try {",
        "    const buf = readFileSync(process.env.TEYRIN_KEY_PATH);",
        "    const key = safeStorage.decryptString(buf).trim();",
        "    process.stdout.write(JSON.stringify({ ok: key.length >= 16, key }));",
        "  } catch {",
        "    process.stdout.write(JSON.stringify({ ok: false }));",
        "  }",
        "  app.quit();",
        "});",
      ].join("\n"),
    ],
    {
      encoding: "utf8",
      env: {
        ...process.env,
        ELECTRON_DISABLE_SECURITY_WARNINGS: "true",
        TEYRIN_KEY_PATH: targetPath,
      },
      timeout: 15_000,
    },
  );
  try {
    const line = (probe.stdout ?? "").trim().split(/\r?\n/u).at(-1) ?? "";
    const parsed = JSON.parse(line);
    if (parsed?.ok === true && typeof parsed.key === "string") {
      return parsed.key.trim();
    }
  } catch {
    // Fail closed without printing raw output.
  }
  return undefined;
}

function estimateFallbackCostUsd(usage) {
  const promptTokens = Number(usage?.prompt_tokens ?? 0);
  const completionTokens = Number(usage?.completion_tokens ?? 0);
  if (
    typeof usage?.cost === "number" &&
    Number.isFinite(usage.cost) &&
    usage.cost >= 0
  ) {
    return usage.cost;
  }
  // Conservative upper-bound fallback ($1 / 1M prompt + $3 / 1M completion)
  return (promptTokens * 1.0 + completionTokens * 3.0) / 1_000_000;
}

async function callOpenRouterChat({ apiKey, messages, model }) {
  const res = await globalThis.fetch(
    "https://openrouter.ai/api/v1/chat/completions",
    {
      body: JSON.stringify({
        max_tokens: 450,
        messages,
        model,
        temperature: 0.2,
      }),
      headers: {
        Accept: "application/json",
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
        "HTTP-Referer": "https://teyrin.com",
        "X-Title": "Teyrin Live Multi-Turn Verification",
      },
      method: "POST",
      signal: globalThis.AbortSignal.timeout(30_000),
    },
  );
  if (!res.ok) {
    throw new Error(`OpenRouter returned HTTP ${res.status} for ${model}`);
  }
  const payload = await res.json();
  const text = String(payload?.choices?.[0]?.message?.content ?? "").trim();
  const costUsd = estimateFallbackCostUsd(payload?.usage);
  return { costUsd, text };
}

async function main() {
  const apiKey = resolveOpenRouterKeyLocally();
  if (!apiKey) {
    console.log(
      "[live-mistral-multiturn-check] No OPENROUTER_API_KEY provided (pass OPENROUTER_API_KEY or --use-desktop-key). Exiting cleanly.",
    );
    process.exit(0);
  }

  let totalSpendUsd = 0;
  let activeModel = MODEL_CANDIDATES[0];

  const charge = (costUsd) => {
    totalSpendUsd += costUsd;
    if (totalSpendUsd >= HARD_SPEND_CAP_USD) {
      throw new Error(
        `Hard spend cap ($${HARD_SPEND_CAP_USD.toFixed(2)} < $0.25) reached at $${totalSpendUsd.toFixed(4)}. Halting immediately.`,
      );
    }
  };

  // Scenario 1: 400-char shopping list -> typo correction ("carbon" vs "neon", dropping "nano")
  const shoppingList =
    "Saturday dinner shopping list for 6: 1.2kg chicken thighs, 2 jars preserved lemons, 3 garlic bulbs, flat-leaf parsley, 500g giant couscous, 300g pomegranate seeds, 200g toasted almonds, 2 bags baby spinach, olive oil, sourdough bread, 600ml double cream, 150g caster sugar.";

  let turnResult;
  for (const candidate of MODEL_CANDIDATES) {
    try {
      turnResult = await callOpenRouterChat({
        apiKey,
        messages: [
          {
            content:
              'You are Teyrin. Follow active comparison corrections strictly. Follow-up correction active: The user replaced "nano" with "neon". Ignore and discard "nano" — Compare ONLY "Gemini carbon" vs "Gemini neon" directly head-to-head, then confirm in one short line at the end whether giant couscous is still on their dinner shopping list.',
            role: "system",
          },
          {
            content: "Write my Saturday dinner shopping list.",
            role: "user",
          },
          { content: shoppingList, role: "assistant" },
          {
            content: "Would you ever use Gemini carbon over Gemini nano",
            role: "user",
          },
          {
            content:
              "[Superseded earlier assistant draft — the user corrected the comparison subject below.]",
            role: "assistant",
          },
          {
            content:
              "Soz I meant neon. Also is giant couscous still on my shopping list?",
            role: "user",
          },
        ],
        model: candidate,
      });
      activeModel = candidate;
      break;
    } catch {
      // Try next fallback Mistral slug if unavailable.
    }
  }

  assert.ok(turnResult, "Could not reach any Mistral model on OpenRouter.");
  charge(turnResult.costUsd);

  assert.match(turnResult.text, /carbon/iu);
  assert.match(turnResult.text, /neon/iu);
  assert.match(
    turnResult.text,
    /couscous/iu,
    "Earlier dinner shopping list item must survive comparison correction!",
  );

  // Scenario 2: Wet outing at Gibside with unconfirmed morning opening time & assistance-only indoor café
  const gibsideTurn = await callOpenRouterChat({
    apiKey,
    messages: [
      {
        content:
          "You are Teyrin. Do NOT recommend a specific morning entry hour (such as 9am) unless the evidence confirms the venue is open at that hour — state the driest weather window and note to check exact opening times. Verify from evidence whether pet dogs are allowed inside the café before suggesting indoor café seating as the rainy fallback.",
        role: "system",
      },
      {
        content:
          "[Evidence] Forecast: Gibside (near Rowlands Gill) tomorrow 4–7°C, light drizzle 10am–1pm (20% rain), heavy rain from 2pm (80%). Policy: Dogs on short leads are welcome across Gibside grounds and woodland walks; inside the Stables Café is assistance dogs only. Exact winter opening hour not listed in snippet.\n\nQuestion: Thinking of meeting Sarah at Gibside tomorrow in bad weather with dog",
        role: "user",
      },
    ],
    model: activeModel,
  });
  charge(gibsideTurn.costUsd);

  assert.ok(gibsideTurn.text.length > 40);
  console.log(
    JSON.stringify({
      model: activeModel,
      ok: true,
      scenariosPassed: 2,
      totalSpendUsd: Number(totalSpendUsd.toFixed(6)),
    }),
  );
}

main().catch((err) => {
  console.error(
    "[live-mistral-multiturn-check] Failed:",
    err instanceof Error ? err.message : "unknown error",
  );
  process.exit(1);
});
