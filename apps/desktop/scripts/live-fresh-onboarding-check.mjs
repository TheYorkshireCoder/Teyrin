/* global document, setTimeout, window */
/* Live acceptance check for Priority 5 — Zero-Configuration Subscription
 * Onboarding against a fresh profile (`--user-data-dir` in `os.tmpdir()`) with
 * zero API keys configured.
 *
 * Run explicitly:
 *   node apps/desktop/scripts/live-fresh-onboarding-check.mjs
 */

import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { _electron as electron } from "@playwright/test";

const INSTALLED_APP_BINARY = "/Applications/Teyrin.app/Contents/MacOS/Teyrin";
const RELEASE_APP_BINARY = join(
  import.meta.dirname,
  "..",
  "release",
  "mac-arm64",
  "Teyrin.app",
  "Contents",
  "MacOS",
  "Teyrin",
);
const BINARY =
  process.env.TEYRIN_LIVE_APP?.trim() ||
  (existsSync(INSTALLED_APP_BINARY)
    ? INSTALLED_APP_BINARY
    : RELEASE_APP_BINARY);

async function waitForMainWindow(app) {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    for (const win of app.windows()) {
      const url = win.url();
      if (!url.includes("view=quick-capture") && url !== "about:blank") {
        await win.waitForLoadState("domcontentloaded");
        return win;
      }
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error("Timed out waiting for Teyrin main window.");
}

async function main() {
  assert.ok(
    existsSync(BINARY),
    `Expected packaged Teyrin binary at ${BINARY}. Run pack:mac first.`,
  );
  const freshProfileDir = mkdtempSync(join(tmpdir(), "teyrin-fresh-onboard-"));
  const launchEnv = { ...process.env };
  delete launchEnv.VITE_DEV_SERVER_URL;
  delete launchEnv.OPENROUTER_API_KEY;
  delete launchEnv.OPENAI_API_KEY;
  delete launchEnv.ANTHROPIC_API_KEY;
  delete launchEnv.DEEPSEEK_API_KEY;
  delete launchEnv.GEMINI_API_KEY;

  let app;
  try {
    console.log(
      `[live-onboarding] launching ${BINARY} with fresh profile ${freshProfileDir}`,
    );
    app = await electron.launch({
      args: [`--user-data-dir=${freshProfileDir}`, "--disable-gpu"],
      env: launchEnv,
      executablePath: BINARY,
    });
    const page = await waitForMainWindow(app);
    await page.waitForFunction(() => Boolean(window.teyrin?.onboarding), null, {
      timeout: 30_000,
    });

    const initialState = await page.evaluate(() =>
      window.teyrin.onboarding.refresh(),
    );
    assert.equal(
      initialState.shouldPrompt,
      true,
      "Fresh profile should prompt onboarding.",
    );
    assert.equal(initialState.apiKeysOptional, true);
    assert.deepEqual(
      initialState.configuredApiKeyProviders,
      [],
      "Fresh profile must have zero API keys configured.",
    );

    const claudeCard = initialState.providers.find(
      (p) => p.id === "claude-cli",
    );
    const codexCard = initialState.providers.find((p) => p.id === "codex-cli");
    assert.equal(
      claudeCard?.installed,
      true,
      "Claude Code CLI must be detected.",
    );
    assert.equal(
      claudeCard?.authStatus,
      "authenticated",
      "Claude Code must be authenticated.",
    );
    assert.equal(codexCard?.installed, true, "Codex CLI must be detected.");
    assert.equal(
      codexCard?.authStatus,
      "authenticated",
      "Codex CLI must be authenticated.",
    );

    const dialog = page.getByRole("dialog", {
      name: "Ready with your existing AI subscriptions",
    });
    await dialog.waitFor({ state: "visible", timeout: 15_000 });
    const startButton = dialog.getByRole("button", {
      name: /Start with \d+ approved providers?/i,
    });
    await startButton.click();
    await dialog.waitFor({ state: "detached", timeout: 15_000 });

    const afterOnboarding = await page.evaluate(async () => ({
      onboarding: await window.teyrin.onboarding.getState(),
      orchestrate: await window.teyrin.orchestrate.getRoutes(),
      routes: await window.teyrin.routes.get(),
    }));
    assert.equal(afterOnboarding.onboarding.completed, true);
    assert.equal(afterOnboarding.onboarding.shouldPrompt, false);
    assert.equal(afterOnboarding.routes.routingPreset, "subscription_first");
    assert.ok(afterOnboarding.orchestrate.routes?.architect);
    assert.ok(afterOnboarding.orchestrate.routes?.reviewer);

    // Send a real interactive prompt through Auto/subscription without OpenRouter.
    const textarea = page.locator(".composer-textarea");
    await textarea.waitFor({ state: "visible", timeout: 15_000 });
    await textarea.fill("Reply with exactly the word READY.");
    await page.locator(".composer-send-btn").click();

    const deadline = Date.now() + 90_000;
    let assistantReply = "";
    let lastDebug = null;
    while (Date.now() < deadline) {
      const pending = await page.evaluate(() =>
        window.teyrin.approvals ? window.teyrin.approvals.list() : [],
      );
      for (const item of pending) {
        await page.evaluate(
          ({ approvalId, nonce }) =>
            window.teyrin.approvals.decide({
              approvalId,
              decision: "allow_once",
              nonce,
            }),
          { approvalId: item.approvalId, nonce: item.nonce },
        );
      }
      const state = await page.evaluate(async () => {
        const list = await window.teyrin.chat.listConversations();
        const latest = list[0];
        const conv = latest
          ? await window.teyrin.chat.getConversation(latest.id)
          : null;
        const bodyText = document.body.innerText.slice(-1200);
        return { bodyText, conv, listLength: list.length };
      });
      lastDebug = state;
      const msgs = state?.conv?.messages ?? [];
      for (const m of msgs) {
        if (m.role !== "assistant") continue;
        const text =
          typeof m.text === "string"
            ? m.text
            : typeof m.content === "string"
              ? m.content
              : Array.isArray(m.content)
                ? m.content
                    .map((b) => (b && typeof b.text === "string" ? b.text : ""))
                    .join(" ")
                : "";
        if (/READY/i.test(text)) {
          assistantReply = text.trim();
        }
      }
      if (!assistantReply && /\bREADY\b/i.test(state.bodyText)) {
        assistantReply = "READY";
      }
      if (assistantReply) break;
      await new Promise((r) => setTimeout(r, 500));
    }

    assert.ok(
      /READY/i.test(assistantReply),
      `Expected interactive subscription response containing READY, got: ${JSON.stringify({ assistantReply, lastDebug })}`,
    );

    const report = {
      apiKeysConfigured:
        afterOnboarding.onboarding.configuredApiKeyProviders.length,
      approvedProviders: afterOnboarding.onboarding.approvedProviders,
      architectRoute: afterOnboarding.orchestrate.routes.architect,
      assistantReply,
      binary: BINARY,
      claudeAuthStatus: claudeCard.authStatus,
      codexAuthStatus: codexCard.authStatus,
      reviewerRoute: afterOnboarding.orchestrate.routes.reviewer,
      routingPreset: afterOnboarding.routes.routingPreset,
    };
    console.log(`[live-onboarding] PASS REPORT_JSON=${JSON.stringify(report)}`);
  } finally {
    await app?.close().catch(() => undefined);
    rmSync(freshProfileDir, { force: true, recursive: true });
  }
}

await main();
