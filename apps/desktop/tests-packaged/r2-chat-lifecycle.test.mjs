/* global Buffer, process, setTimeout, window */

import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { _electron as electron } from "@playwright/test";
import { MEMORY_EXTRACTION_SYSTEM_PROMPT_V1 } from "@teyrin/chat-runtime";

const executablePath = join(
  import.meta.dirname,
  "..",
  "release",
  "win-unpacked",
  "Teyrin.exe",
);
const prompt = "Give me a short deterministic packaged lifecycle answer.";
const deletePrompt = "Keep this packaged deletion attempt open.";
const switchPrompt = "Keep this packaged workspace switch attempt open.";
const memoryPromptStart = MEMORY_EXTRACTION_SYSTEM_PROMPT_V1.split("\n", 1)[0];

function isMemoryExtraction(request) {
  return request.messages.some(
    (message) =>
      message.role === "system" &&
      JSON.stringify(message.content).includes(memoryPromptStart),
  );
}

test(
  "packaged preload and main preserve exact chat lifecycle across cancel and restart",
  { timeout: 120_000 },
  async () => {
    assert.equal(
      existsSync(executablePath),
      true,
      "Build the clean Windows package before running packaged R2 acceptance.",
    );
    const profile = mkdtempSync(join(tmpdir(), "teyrin-r2-packaged-"));
    const emulator = await startOllamaEmulator();
    let firstApp;
    let secondApp;
    try {
      firstApp = await launch(profile);
      const firstPage = await firstApp.firstWindow();
      await firstPage.waitForFunction(() => Boolean(window.teyrin?.chat));
      const onboarding = firstPage.getByRole("dialog", {
        name: /^(Choose an AI to get started|You’re ready to go)$/u,
      });
      await onboarding
        .getByRole("button", { name: /^(Set up later|Look around first)$/u })
        .click();
      await onboarding.waitFor({ state: "hidden" });
      const firstIdentity = await firstPage.evaluate(async (requestPrompt) => {
        const state = { events: [] };
        window.__teyrinR2Acceptance = state;
        state.control = await window.teyrin.chat.start(
          {
            intent: "chat",
            modelId: "teyrin-r2-fixture:latest",
            prompt: requestPrompt,
            routeId: "ollama",
          },
          (event) => state.events.push(event),
        );
        return state.control.identity;
      }, prompt);

      await firstPage.waitForFunction(() =>
        window.__teyrinR2Acceptance.events.some(
          (event) => event?.chatEvent?.type === "chat.delta",
        ),
      );
      await firstPage
        .getByRole("navigation", { name: "Primary" })
        .getByRole("button", { name: "Projects" })
        .click();
      await firstPage.getByRole("heading", { name: "Projects" }).waitFor();
      assert.equal(
        await firstPage.evaluate(() =>
          window.__teyrinR2Acceptance.control.stop(),
        ),
        true,
      );
      const cancelled = await waitForConversation(
        firstPage,
        firstIdentity.conversationId,
        (view) => view.runs.at(-1)?.status === "retryable",
      );
      const cancelledRun = cancelled.runs.at(-1);
      assert.equal(cancelledRun?.runId, firstIdentity.runId);
      assert.equal(cancelledRun?.status, "retryable");
      assert.match(cancelledRun?.partialText ?? "", /Packaged partial/);
      assert.deepEqual(
        cancelled.messages.map((message) => message.role),
        ["user"],
      );
      assert.equal(
        await firstPage.evaluate(() =>
          window.__teyrinR2Acceptance.events.some(
            (event) => event?.reloadRequired === true,
          ),
        ),
        false,
      );
      await firstPage.evaluate(() =>
        window.__teyrinR2Acceptance.control.dispose(),
      );
      await firstApp.close();
      firstApp = undefined;

      secondApp = await launch(profile);
      const secondPage = await secondApp.firstWindow();
      await secondPage.waitForFunction(() => Boolean(window.teyrin?.chat));
      const restored = await secondPage.evaluate(
        (conversationId) => window.teyrin.chat.getConversation(conversationId),
        firstIdentity.conversationId,
      );
      assert.equal(restored.runs.at(-1)?.status, "retryable");
      assert.match(restored.runs.at(-1)?.partialText ?? "", /Packaged partial/);
      assert.deepEqual(
        restored.messages.map((message) => message.role),
        ["user"],
      );

      const retryIdentity = await secondPage.evaluate(async (runId) => {
        const state = { events: [] };
        window.__teyrinR2Retry = state;
        state.control = await window.teyrin.chat.retry(runId, (event) =>
          state.events.push(event),
        );
        return state.control.identity;
      }, firstIdentity.runId);
      assert.equal(retryIdentity.runId, firstIdentity.runId);
      assert.notEqual(retryIdentity.attemptId, firstIdentity.attemptId);
      await secondPage.waitForFunction(() =>
        window.__teyrinR2Retry.events.some(
          (event) => event?.chatEvent?.type === "chat.completed",
        ),
      );
      const completed = await waitForConversation(
        secondPage,
        firstIdentity.conversationId,
        (view) => view.runs.at(-1)?.status === "completed",
      );
      assert.deepEqual(
        completed.messages.map((message) => message.role),
        ["user", "assistant"],
      );
      assert.match(
        completed.messages.at(-1)?.content ?? "",
        /Recovered answer/,
      );
      assert.equal(
        await secondPage.evaluate(() =>
          window.__teyrinR2Retry.events.some(
            (event) => event?.reloadRequired === true,
          ),
        ),
        false,
      );
      await secondPage.evaluate(() => window.__teyrinR2Retry.control.dispose());

      // Give the recovered turn's background pass time to run before deleting its chat.
      if (!emulator.requests.some(isMemoryExtraction)) {
        await once(emulator.events, "memoryExtraction", {
          signal: globalThis.AbortSignal.timeout(15_000),
        });
      }

      const deleteIdentity = await secondPage.evaluate(
        async ({ conversationId, requestPrompt }) => {
          const state = { events: [] };
          window.__teyrinR2Delete = state;
          state.control = await window.teyrin.chat.start(
            {
              conversationId,
              intent: "chat",
              modelId: "teyrin-r2-fixture:latest",
              prompt: requestPrompt,
              routeId: "ollama",
            },
            (event) => state.events.push(event),
          );
          return state.control.identity;
        },
        {
          conversationId: firstIdentity.conversationId,
          requestPrompt: deletePrompt,
        },
      );
      await secondPage.waitForFunction(() =>
        window.__teyrinR2Delete.events.some(
          (event) => event?.chatEvent?.type === "chat.delta",
        ),
      );
      await secondApp.evaluate(({ dialog }) => {
        dialog.showMessageBox = async () => ({
          checkboxChecked: false,
          response: 0,
        });
      });
      const afterDelete = await secondPage.evaluate(
        (conversationId) => window.teyrin.chat.delete(conversationId),
        deleteIdentity.conversationId,
      );
      assert.equal(
        afterDelete.some(
          (conversation) => conversation.id === deleteIdentity.conversationId,
        ),
        false,
      );
      await assert.rejects(
        secondPage.evaluate(
          (conversationId) =>
            window.teyrin.chat.getConversation(conversationId),
          deleteIdentity.conversationId,
        ),
      );
      await secondPage.evaluate(() =>
        window.__teyrinR2Delete.control.dispose(),
      );

      const switchIdentity = await secondPage.evaluate(
        async (requestPrompt) => {
          const state = { events: [] };
          window.__teyrinR2Switch = state;
          state.control = await window.teyrin.chat.start(
            {
              intent: "chat",
              modelId: "teyrin-r2-fixture:latest",
              prompt: requestPrompt,
              routeId: "ollama",
            },
            (event) => state.events.push(event),
          );
          return state.control.identity;
        },
        switchPrompt,
      );
      await secondPage.waitForFunction(() =>
        window.__teyrinR2Switch.events.some(
          (event) => event?.chatEvent?.type === "chat.delta",
        ),
      );
      const workspaces = await secondPage.evaluate(async () => {
        const before = await window.teyrin.workspace.getCatalogue();
        const originalWorkspaceId = before.activeWorkspaceId;
        await window.teyrin.workspace.create({
          expectedRevision: before.revision,
          idempotencyKey: "r2_packaged_create_workspace",
          name: "R2 isolated workspace",
        });
        const created = await window.teyrin.workspace.getCatalogue();
        const target = created.workspaces.find(
          (workspace) => workspace.name === "R2 isolated workspace",
        );
        if (!target) throw new Error("Created workspace is unavailable.");
        await window.teyrin.workspace.select({
          expectedRevision: created.revision,
          idempotencyKey: "r2_packaged_select_workspace",
          workspaceId: target.id,
        });
        return {
          originalWorkspaceId,
          selectedWorkspaceId: target.id,
        };
      });
      assert.notEqual(
        workspaces.selectedWorkspaceId,
        workspaces.originalWorkspaceId,
      );
      assert.deepEqual(
        await secondPage.evaluate(() => window.teyrin.chat.listConversations()),
        [],
      );
      await assert.rejects(
        secondPage.evaluate(
          (conversationId) =>
            window.teyrin.chat.getConversation(conversationId),
          switchIdentity.conversationId,
        ),
      );
      await secondPage.evaluate(async (originalWorkspaceId) => {
        const current = await window.teyrin.workspace.getCatalogue();
        await window.teyrin.workspace.select({
          expectedRevision: current.revision,
          idempotencyKey: "r2_packaged_restore_workspace",
          workspaceId: originalWorkspaceId,
        });
      }, workspaces.originalWorkspaceId);
      const switched = await waitForConversation(
        secondPage,
        switchIdentity.conversationId,
        (view) => view.runs.at(-1)?.status === "retryable",
      );
      assert.deepEqual(
        switched.messages.map((message) => message.role),
        ["user"],
      );
      assert.match(switched.runs.at(-1)?.partialText ?? "", /Switch partial/);
      assert.equal(
        await secondPage.evaluate(() =>
          window.__teyrinR2Switch.events.some(
            (event) => event?.reloadRequired === true,
          ),
        ),
        false,
      );
      await secondPage.evaluate(() =>
        window.__teyrinR2Switch.control.dispose(),
      );

      // A finished answer is followed by one memory-extraction request on the
      // same local model (M3); the chat requests are counted on their own.
      const chatRequests = emulator.requests.filter(
        (request) => !isMemoryExtraction(request),
      );
      assert.equal(
        emulator.requests.filter(isMemoryExtraction).length,
        1,
        "the recovered answer was offered to memory extraction once",
      );
      assert.equal(chatRequests.length, 4);
      const expectedPrompts = [prompt, prompt, deletePrompt, switchPrompt];
      for (const [index, request] of chatRequests.entries()) {
        assert.equal(request.model, "teyrin-r2-fixture:latest");
        assert.equal(
          request.messages.filter(
            (message) =>
              message.role === "user" &&
              JSON.stringify(message.content).includes(expectedPrompts[index]),
          ).length,
          1,
        );
      }
    } finally {
      await firstApp?.close().catch(() => undefined);
      await secondApp?.close().catch(() => undefined);
      await emulator.close();
      rmSync(profile, { force: true, recursive: true });
    }
  },
);

async function launch(profile) {
  const environment = { ...process.env };
  delete environment.VITE_DEV_SERVER_URL;
  return electron.launch({
    args: [`--user-data-dir=${profile}`, "--disable-gpu"],
    env: environment,
    executablePath,
  });
}

async function waitForConversation(page, conversationId, predicate) {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const view = await page.evaluate(
      (id) => window.teyrin.chat.getConversation(id),
      conversationId,
    );
    if (predicate(view)) return view;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("Canonical conversation did not reach the expected state.");
}

async function startOllamaEmulator() {
  const events = new EventEmitter();
  const requests = [];
  const responses = new Set();
  const server = createServer(async (request, response) => {
    if (request.method === "GET" && request.url === "/api/tags") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          models: [
            {
              digest: "sha256:r2fixture",
              modified_at: "2026-09-12T00:00:00.000Z",
              name: "teyrin-r2-fixture:latest",
              size: 1024,
            },
          ],
        }),
      );
      return;
    }
    if (request.method !== "POST" || request.url !== "/v1/chat/completions") {
      response.writeHead(404);
      response.end();
      return;
    }
    const body = JSON.parse(await readBody(request));
    requests.push(body);
    if (isMemoryExtraction(body)) {
      const content = JSON.stringify({ operations: [] });
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write(
        `data: ${JSON.stringify({ choices: [{ delta: { content }, finish_reason: "stop" }] })}\n`,
      );
      response.end("data: [DONE]\n");
      events.emit("memoryExtraction");
      return;
    }
    const chatRequestCount = requests.filter(
      (entry) => !isMemoryExtraction(entry),
    ).length;
    responses.add(response);
    response.on("close", () => responses.delete(response));
    response.writeHead(200, {
      "cache-control": "no-store",
      connection: "keep-alive",
      "content-type": "text/event-stream",
    });
    if (chatRequestCount !== 2) {
      const partial =
        chatRequestCount === 1
          ? "Packaged partial "
          : chatRequestCount === 3
            ? "Deletion partial "
            : "Switch partial ";
      response.write(
        `data: {"choices":[{"delta":{"content":${JSON.stringify(partial)}}}]}\n`,
      );
      await new Promise((resolve) => setTimeout(resolve, 150));
      response.write(
        `data: {"choices":[{"delta":{"content":${JSON.stringify(partial)}}}]}\n`,
      );
      setTimeout(() => response.destroy(), 2_000).unref();
      return;
    }
    response.write(
      'data: {"choices":[{"delta":{"content":"Recovered answer."},"finish_reason":"stop"}],"usage":{"prompt_tokens":10,"completion_tokens":3,"total_tokens":13}}\n',
    );
    response.end("data: [DONE]\n");
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(11434, "127.0.0.1", resolve);
  });
  return {
    close: async () => {
      for (const response of responses) response.destroy();
      await new Promise((resolve) => server.close(resolve));
    },
    events,
    requests,
  };
}

async function readBody(request) {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}
