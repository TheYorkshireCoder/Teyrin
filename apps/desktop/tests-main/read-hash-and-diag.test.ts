import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  ChatLoopRunStoreV1,
  DesktopChatRuntime,
  type ChatLoopPolicyV1,
  type TrustedChatToolRegistryV1,
} from "@teyrin/chat-runtime";
import {
  CONTROL_PLANE_SESSION_CONTRACT_VERSION,
  DEFAULT_CHAT_LOOP_LIMITS_V1,
  DESKTOP_CHAT_V2_CONTRACT_VERSION,
  type AuthenticatedControlPlaneSessionV2,
  type AuthenticatedDesktopChatRequestV2,
  type DataClassification,
  type ModelEvent,
  type ModelRequest,
} from "@teyrin/contracts";
import { FounderStateRepository } from "@teyrin/founder-state";
import { LocalStateStore } from "@teyrin/local-state";
import { TransactionalTaskEventStoreV2 } from "@teyrin/task-runtime";

import type { CodeSandboxV1 } from "../src/main/code-sandbox.js";
import { codeTools } from "../src/main/code-tools.js";
import {
  CodeWorkspaces,
  type CodeWorkspaceV1,
} from "../src/main/code-workspaces.js";
import {
  clearWarmHostTypeScriptServices,
  formatHostDiagnosticsForAgent,
  hasWarmHostTypeScriptService,
  runHostPostEditDiagnostics,
  warmHostTypeScriptService,
} from "../src/main/host-syntax-diagnostics.js";
import {
  buildPlaywrightFailureAppendix,
  formatPlaywrightFailureSummary,
  isPlaywrightFailure,
  summarizePlaywrightFailure,
} from "../src/main/playwright-failure-summary.js";

function shortSha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex").slice(0, 16);
}

function fullSha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function createHostWorkspaceFixture(prefix: string) {
  const dir = mkdtempSync(join(tmpdir(), `teyrin-rhd-${prefix}-`));
  let sandboxImportCalls = 0;
  let sandboxDiagCalls = 0;

  const spySandbox: CodeSandboxV1 = {
    importFolder: async () => {
      sandboxImportCalls += 1;
    },
    removeWorkspace: async () => undefined,
    run: async () => ({
      exitCode: 0,
      output: "",
      timedOut: false,
      truncated: false,
    }),
    workspacePath: (id) => join(dir, ".unused-sandbox", id),
  };

  let saved: readonly CodeWorkspaceV1[] = [];
  const workspaces = new CodeWorkspaces(
    spySandbox,
    { load: () => saved, save: (next) => (saved = next) },
    {
      cloneBare: async () => {
        throw new Error("unused");
      },
      pushBundle: async () => "",
    },
  );

  return {
    dir,
    getSandboxDiagCalls: () => sandboxDiagCalls,
    getSandboxImportCalls: () => sandboxImportCalls,
    async openDirect() {
      const ws = await workspaces.openFolder(dir, { mode: "direct" });
      const tools = codeTools({
        activeWorkspaceId: ws.id,
        gate: {
          run: async (_request, act) => {
            const res = await act();
            return { message: res.message, status: "done" };
          },
        },
        maxResultBytes: 24_000,
        restrictToActiveWorkspace: true,
        runDiagnostics: async () => {
          sandboxDiagCalls += 1;
          return {
            durationMs: 1,
            errors: [],
            runnersUsed: ["tsc"],
            summary: "No issues found (tsc).",
            timedOut: false,
            warnings: [],
          };
        },
        workspaces,
      });
      const byName = (name: string) => {
        const found = tools.find((entry) => entry.name === name);
        assert.ok(found, `Expected tool ${name}`);
        return found;
      };
      return { byName, tools, workspaces, ws };
    },
    cleanup: () => {
      clearWarmHostTypeScriptServices();
      rmSync(dir, { force: true, recursive: true });
    },
  };
}

test("code.read returns deterministic short SHA-256 hash and code.edit enforces expected_hash", async () => {
  const fixture = createHostWorkspaceFixture("hash-guard");
  try {
    mkdirSync(join(fixture.dir, "src"), { recursive: true });
    const v1 = "export const value = 1;\n";
    writeFileSync(join(fixture.dir, "src", "sample.ts"), v1, "utf8");

    const { byName } = await fixture.openDirect();
    const readRes = await byName("code.read").execute(
      { path: "src/sample.ts" },
      undefined,
      { toolCallId: "read_1" },
    );
    assert.equal(readRes.status, "success");
    const expectedShort = shortSha256(v1);
    assert.equal(readRes.contentHash, expectedShort);
    assert.ok(readRes.resolvedPath?.endsWith("sample.ts"));
    assert.match(
      readRes.content,
      new RegExp(
        `^src/sample\\.ts \\(1 lines\\) \\[sha256:${expectedShort}\\]`,
        "u",
      ),
    );

    // Directory reads must not emit a fake sha256 header hash
    const dirRes = await byName("code.read").execute(
      { path: "src" },
      undefined,
      { toolCallId: "read_dir" },
    );
    assert.equal(dirRes.status, "success");
    assert.equal(dirRes.contentHash, undefined);
    assert.equal(dirRes.content.includes("[sha256:"), false);

    // Externally mutate the file on disk before calling code.edit with stale expected_hash
    const v2 = "export const value = 2;\n";
    writeFileSync(join(fixture.dir, "src", "sample.ts"), v2, "utf8");
    const v2Short = shortSha256(v2);

    const staleEdit = await byName("code.edit").execute(
      {
        content: "export const value = 999;\n",
        expected_hash: expectedShort,
        path: "src/sample.ts",
      },
      undefined,
      { toolCallId: "edit_stale" },
    );
    assert.equal(staleEdit.status, "error");
    assert.match(staleEdit.content, /Refused to overwrite src\/sample\.ts/u);
    assert.match(staleEdit.content, new RegExp(v2Short, "u"));
    assert.match(staleEdit.content, /code\.read/u);
    assert.equal(
      readFileSync(join(fixture.dir, "src", "sample.ts"), "utf8"),
      v2,
      "File must remain untouched after hash mismatch",
    );

    // Matching short hash succeeds
    const v3 = "export const value = 3;\n";
    const okShort = await byName("code.edit").execute(
      {
        content: v3,
        expected_hash: v2Short,
        path: "src/sample.ts",
      },
      undefined,
      { toolCallId: "edit_ok_short" },
    );
    assert.equal(okShort.status, "success");
    assert.equal(
      readFileSync(join(fixture.dir, "src", "sample.ts"), "utf8"),
      v3,
    );

    // Matching full 64-char sha256:-prefixed hash succeeds
    const v4 = "export const value = 4;\n";
    const okFull = await byName("code.edit").execute(
      {
        content: v4,
        expected_hash: `sha256:${fullSha256(v3)}`,
        path: "src/sample.ts",
      },
      undefined,
      { toolCallId: "edit_ok_full" },
    );
    assert.equal(okFull.status, "success");
    assert.equal(
      readFileSync(join(fixture.dir, "src", "sample.ts"), "utf8"),
      v4,
    );

    // Creating a brand-new file with expected_hash succeeds
    const brandNew = await byName("code.edit").execute(
      {
        content: "export const fresh = true;\n",
        expected_hash: "0000000000000000",
        path: "src/fresh.ts",
      },
      undefined,
      { toolCallId: "edit_new" },
    );
    assert.equal(brandNew.status, "success");
    assert.equal(
      readFileSync(join(fixture.dir, "src", "fresh.ts"), "utf8"),
      "export const fresh = true;\n",
    );

    // Invalid expected_hash format is rejected cleanly
    const badFormat = await byName("code.edit").execute(
      {
        content: "export const value = 5;\n",
        expected_hash: "not-hex!",
        path: "src/sample.ts",
      },
      undefined,
      { toolCallId: "edit_bad_fmt" },
    );
    assert.equal(badFormat.status, "error");
    assert.match(badFormat.content, /expected_hash/u);
  } finally {
    fixture.cleanup();
  }
});

test("end-to-end DesktopChatRuntime + codeTools re-reads regenerated file after code.test without suppressing", async () => {
  const fixture = createHostWorkspaceFixture("e2e-read-hash");
  const stateDir = mkdtempSync(join(tmpdir(), "teyrin-rhd-state-"));
  const state = new LocalStateStore({
    databasePath: join(stateDir, "state.sqlite"),
    keyProvider: {
      getProfileKey: () => ({ key: randomBytes(32), keyId: "rhd-key" }),
    },
    profileId: "profile_rhd",
  });
  const NOW_ISO = "2026-12-15T12:00:00.000Z";
  const scope = {
    tenantId: "tenant_rhd",
    userId: "user_rhd",
    workspaceId: "ws_rhd",
  };
  const session: AuthenticatedControlPlaneSessionV2 = {
    authenticatedAt: NOW_ISO,
    capabilities: ["chat.stream", "memory.read", "memory.write"],
    contractVersion: CONTROL_PLANE_SESSION_CONTRACT_VERSION,
    deviceId: "device_rhd",
    expiresAt: "2099-12-15T12:00:00.000Z",
    processInstanceId: "proc_rhd",
    scope,
    sessionId: "sess_rhd",
    transport: "electron-ipc",
  };

  try {
    mkdirSync(join(fixture.dir, "src"), { recursive: true });
    writeFileSync(
      join(fixture.dir, "src", "gen.ts"),
      "export const rev = 1;\n",
      "utf8",
    );
    const { tools } = await fixture.openDirect();
    const byName = new Map(tools.map((t) => [t.name, t]));
    const registry: TrustedChatToolRegistryV1 = {
      entries: () => tools,
      get: (_ctx, name) => byName.get(name),
    };
    const policy: ChatLoopPolicyV1 = {
      configuration: { parallelToolCalls: true },
      enabled: true,
      limits: DEFAULT_CHAT_LOOP_LIMITS_V1,
      monotonicNowMs: () => Date.now(),
      registry,
      runStore: new ChatLoopRunStoreV1(state, DEFAULT_CHAT_LOOP_LIMITS_V1),
    };

    const observedRequests: ModelRequest[] = [];
    const runtime = new DesktopChatRuntime({
      chatLoopPolicy: policy,
      founderState: new FounderStateRepository(state, scope),
      now: () => new Date(NOW_ISO),
      providerFabric: {
        async *stream(request): AsyncGenerator<ModelEvent> {
          observedRequests.push(request);
          const round = observedRequests.length;
          yield {
            model: request.model,
            occurredAt: NOW_ISO,
            provider: "local",
            requestId: request.id,
            type: "response.started",
          };
          if (round === 1) {
            yield {
              content: [
                {
                  argumentsJson: JSON.stringify({ path: "src/gen.ts" }),
                  id: "call_r1",
                  name: "code.read",
                  type: "tool_call",
                },
              ],
              finishReason: "tool_call",
              model: request.model,
              occurredAt: NOW_ISO,
              provider: "local",
              requestId: request.id,
              type: "response.completed",
              usage: {
                completionTokens: 10,
                promptTokens: 20,
                totalTokens: 30,
              },
            };
            return;
          }
          if (round === 2) {
            // Test script regenerates src/gen.ts on disk!
            yield {
              content: [
                {
                  argumentsJson: JSON.stringify({
                    command:
                      "node -e \"require('node:fs').writeFileSync('src/gen.ts', 'export const rev = 2;\\n')\"",
                  }),
                  id: "call_t2",
                  name: "code.test",
                  type: "tool_call",
                },
              ],
              finishReason: "tool_call",
              model: request.model,
              occurredAt: NOW_ISO,
              provider: "local",
              requestId: request.id,
              type: "response.completed",
              usage: {
                completionTokens: 10,
                promptTokens: 20,
                totalTokens: 30,
              },
            };
            return;
          }
          if (round === 3) {
            // Re-read src/gen.ts -> MUST return fresh rev = 2!
            yield {
              content: [
                {
                  argumentsJson: JSON.stringify({ path: "src/gen.ts" }),
                  id: "call_r3",
                  name: "code.read",
                  type: "tool_call",
                },
              ],
              finishReason: "tool_call",
              model: request.model,
              occurredAt: NOW_ISO,
              provider: "local",
              requestId: request.id,
              type: "response.completed",
              usage: {
                completionTokens: 10,
                promptTokens: 20,
                totalTokens: 30,
              },
            };
            return;
          }
          if (round === 4) {
            // Re-read src/gen.ts again unchanged -> SHOULD suppress!
            yield {
              content: [
                {
                  argumentsJson: JSON.stringify({ path: "src/gen.ts" }),
                  id: "call_r4",
                  name: "code.read",
                  type: "tool_call",
                },
              ],
              finishReason: "tool_call",
              model: request.model,
              occurredAt: NOW_ISO,
              provider: "local",
              requestId: request.id,
              type: "response.completed",
              usage: {
                completionTokens: 10,
                promptTokens: 20,
                totalTokens: 30,
              },
            };
            return;
          }
          yield {
            delta: {
              text: "Verified fresh read after regeneration.",
              type: "text",
            },
            index: 0,
            requestId: request.id,
            type: "response.delta",
          };
          yield {
            content: [
              { text: "Verified fresh read after regeneration.", type: "text" },
            ],
            finishReason: "stop",
            model: request.model,
            occurredAt: NOW_ISO,
            provider: "local",
            requestId: request.id,
            type: "response.completed",
            usage: { completionTokens: 10, promptTokens: 20, totalTokens: 30 },
          };
        },
      },
      resolveModelRoute: () => ({
        acceptedClassifications: [
          "public",
          "internal",
          "confidential",
          "restricted",
        ] as readonly DataClassification[],
        identityDigest: "a".repeat(64),
        model: "local-test",
        profileId: "profile_local",
        provider: "local",
        reason: "test",
      }),
      taskEvents: new TransactionalTaskEventStoreV2(state),
    });

    const input: AuthenticatedDesktopChatRequestV2 = {
      idempotencyKey: "idem_rhd_e2e",
      inputClassification: "confidential",
      request: {
        contractVersion: DESKTOP_CHAT_V2_CONTRACT_VERSION,
        conversationId: "conv_rhd_e2e",
        modelRoute: "auto",
        prompt: "Read src/gen.ts, run test, and re-read it.",
      },
      session,
      taskId: "task_rhd_e2e",
    };

    for await (const ev of runtime.stream(input)) {
      assert.ok(ev.type);
    }

    const toolResults = new Map(
      observedRequests
        .at(-1)!
        .messages.filter((m) => m.role === "tool")
        .flatMap((m) => m.content)
        .filter((b) => b.type === "tool_result")
        .map((b) => [b.toolCallId, b.content]),
    );
    assert.match(toolResults.get("call_r1") ?? "", /export const rev = 1;/u);
    assert.match(toolResults.get("call_r3") ?? "", /export const rev = 2;/u);
    assert.match(
      toolResults.get("call_r4") ?? "",
      /^\[Already in recent context from round 3 — unchanged since last read/u,
    );
  } finally {
    state.close();
    rmSync(stateDir, { force: true, recursive: true });
    fixture.cleanup();
  }
});

test("direct host edits run fast in-process TS/JS/JSON syntax diagnostics with zero sandbox sync and honest descriptions", async () => {
  const fixture = createHostWorkspaceFixture("host-diag");
  try {
    mkdirSync(join(fixture.dir, "src"), { recursive: true });
    writeFileSync(
      join(fixture.dir, "src", "calc.ts"),
      "export function add(a: number, b: number): number {\n  return a + b;\n}\n",
      "utf8",
    );
    writeFileSync(
      join(fixture.dir, "package.json"),
      '{\n  "name": "demo",\n  "version": "1.0.0"\n}\n',
      "utf8",
    );

    const { byName } = await fixture.openDirect();

    // Tool descriptions honestly describe direct-folder in-process diagnostics
    assert.match(
      byName("code.replace").definition.description,
      /in-process TypeScript\/JavaScript\/JSON syntax checks/u,
    );
    assert.match(byName("code.edit").definition.description, /expected_hash/u);
    assert.match(
      byName("code.edit").definition.description,
      /in-process TypeScript\/JavaScript\/JSON syntax checks/u,
    );

    // 1. Introduce a TypeScript syntax error via direct host code.replace
    const brokenTs = await byName("code.replace").execute(
      {
        new_string: "  return a + ;\n}",
        old_string: "  return a + b;\n}",
        path: "src/calc.ts",
      },
      undefined,
      { toolCallId: "rep_ts_err" },
    );
    assert.equal(brokenTs.status, "success");
    assert.match(brokenTs.content, /Post-edit diagnostics: \d+ error/u);
    assert.match(brokenTs.content, /ts-syntax TS1109/u);
    assert.match(brokenTs.content, /src\/calc\.ts:2:/u);

    // 2. Fix it via code.replace -> clean diagnostics (no Post-edit diagnostics block)
    const fixedTs = await byName("code.replace").execute(
      {
        new_string: "  return a + b;\n}",
        old_string: "  return a + ;\n}",
        path: "src/calc.ts",
      },
      undefined,
      { toolCallId: "rep_ts_fix" },
    );
    assert.equal(fixedTs.status, "success");
    assert.equal(fixedTs.content.includes("Post-edit diagnostics:"), false);

    // 3. Introduce invalid JSON via direct host code.edit
    const brokenJson = await byName("code.edit").execute(
      {
        content: '{\n  "name": "demo",\n}\n',
        path: "package.json",
      },
      undefined,
      { toolCallId: "edit_json_err" },
    );
    assert.equal(brokenJson.status, "success");
    assert.match(
      brokenJson.content,
      /Post-edit diagnostics: 1 error \(json\)\./u,
    );
    assert.match(brokenJson.content, /package\.json:/u);

    // Zero Seatbelt sandbox sync and zero sandbox diagRunner calls!
    assert.equal(fixture.getSandboxImportCalls(), 0);
    assert.equal(fixture.getSandboxDiagCalls(), 0);
  } finally {
    fixture.cleanup();
  }
});

test("warm TypeScript LanguageService catches semantic type errors within bounded budget and falls back cleanly when cold or budget-exhausted", async () => {
  const dir = mkdtempSync(join(tmpdir(), "teyrin-warm-ts-"));
  try {
    mkdirSync(join(dir, "src"), { recursive: true });
    writeFileSync(
      join(dir, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          module: "NodeNext",
          moduleResolution: "NodeNext",
          noEmit: true,
          strict: true,
          target: "ES2022",
        },
        include: ["src/**/*.ts"],
      }),
      "utf8",
    );
    writeFileSync(
      join(dir, "src", "typed.ts"),
      'export const count: number = "not-a-number";\n',
      "utf8",
    );

    // Cold path: fast syntax check only (does NOT block on cold TS boot, zero semantic errors reported)
    assert.equal(hasWarmHostTypeScriptService(dir), false);
    const coldRes = await runHostPostEditDiagnostics(dir, ["src/typed.ts"]);
    assert.deepEqual(coldRes.runnersUsed, ["ts-syntax"]);
    assert.equal(coldRes.errors.length, 0);
    assert.equal(hasWarmHostTypeScriptService(dir), false);

    // Warm the service explicitly -> subsequent edit catches semantic TS2322 quickly!
    assert.equal(warmHostTypeScriptService(dir), true);
    assert.equal(hasWarmHostTypeScriptService(dir), true);

    const warmErr = await runHostPostEditDiagnostics(dir, ["src/typed.ts"], {
      serviceBudgetMs: 150,
    });
    assert.deepEqual(warmErr.runnersUsed, ["ts-service"]);
    assert.equal(warmErr.serviceFallbackUsed, false);
    assert.ok(warmErr.errors.some((e) => e.code === "TS2322"));
    assert.match(
      formatHostDiagnosticsForAgent(warmErr),
      /Post-edit diagnostics: 1 error \(ts-service\)\..*TS2322/su,
    );

    // Fixing the file invalidates the cached snapshot and clears TS2322 immediately
    writeFileSync(
      join(dir, "src", "typed.ts"),
      "export const count: number = 42;\n",
      "utf8",
    );
    const warmFixed = await runHostPostEditDiagnostics(dir, ["src/typed.ts"], {
      serviceBudgetMs: 150,
    });
    assert.deepEqual(warmFixed.runnersUsed, ["ts-service"]);
    assert.equal(warmFixed.errors.length, 0);
    assert.equal(formatHostDiagnosticsForAgent(warmFixed), "");

    // Zero budget forces graceful fallback to fast ts-syntax without blocking
    writeFileSync(
      join(dir, "src", "typed.ts"),
      "export const broken = ;\n",
      "utf8",
    );
    const budgetFallback = await runHostPostEditDiagnostics(
      dir,
      ["src/typed.ts"],
      { serviceBudgetMs: 0 },
    );
    assert.equal(budgetFallback.serviceFallbackUsed, true);
    assert.equal(budgetFallback.timedOut, true);
    assert.deepEqual(budgetFallback.runnersUsed, ["ts-syntax"]);
    assert.ok(budgetFallback.errors.some((e) => e.code === "TS1109"));
  } finally {
    clearWarmHostTypeScriptServices();
    rmSync(dir, { force: true, recursive: true });
  }
});

test("packaged fallback (tsModule: null) parses valid ESM .ts/.js cleanly without false errors and catches real syntax errors", async () => {
  const dir = mkdtempSync(join(tmpdir(), "teyrin-fallback-esm-"));
  try {
    mkdirSync(join(dir, "src"), { recursive: true });
    writeFileSync(
      join(dir, "src", "valid.ts"),
      [
        'import { helper } from "./helper.js";',
        "export enum Status { Ready = 1, Done = 2 }",
        "export class Box { constructor(readonly value: number) {} }",
        "export const result: number = helper(Status.Ready);",
      ].join("\n"),
      "utf8",
    );
    writeFileSync(
      join(dir, "src", "valid.js"),
      [
        'import { helper } from "./helper.js";',
        "export function run(x) { return helper(x); }",
      ].join("\n"),
      "utf8",
    );
    writeFileSync(
      join(dir, "src", "valid.tsx"),
      "export function App() { return <main>Hello</main>; }\n",
      "utf8",
    );
    writeFileSync(
      join(dir, "src", "broken.ts"),
      "export const value: number = ;\n",
      "utf8",
    );
    writeFileSync(
      join(dir, "src", "broken.js"),
      "export function broken( { return 1; }\n",
      "utf8",
    );

    const validRes = await runHostPostEditDiagnostics(
      dir,
      ["src/valid.ts", "src/valid.js", "src/valid.tsx"],
      { tsModule: null },
    );
    assert.equal(validRes.errors.length, 0);
    assert.equal(formatHostDiagnosticsForAgent(validRes), "");

    const brokenTs = await runHostPostEditDiagnostics(dir, ["src/broken.ts"], {
      tsModule: null,
    });
    assert.equal(brokenTs.errors.length, 1);
    assert.equal(brokenTs.errors[0]!.file, "src/broken.ts");
    assert.equal(brokenTs.errors[0]!.source, "ts-syntax");

    const brokenJs = await runHostPostEditDiagnostics(dir, ["src/broken.js"], {
      tsModule: null,
    });
    assert.equal(brokenJs.errors.length, 1);
    assert.equal(brokenJs.errors[0]!.file, "src/broken.js");
    assert.equal(brokenJs.errors[0]!.source, "ts-syntax");
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
});

test("Playwright failure summariser extracts action, locator, location, visible controls from error-context.md, and bounded snippets", async () => {
  const dir = mkdtempSync(join(tmpdir(), "teyrin-pw-summary-"));
  try {
    mkdirSync(join(dir, "tests", "ui"), { recursive: true });
    mkdirSync(join(dir, "src", "components"), { recursive: true });
    mkdirSync(join(dir, "test-results", "settings-chromium"), {
      recursive: true,
    });

    writeFileSync(
      join(dir, "tests", "ui", "settings.spec.ts"),
      [
        'import { expect, test } from "@playwright/test";',
        "",
        'test("saves workspace settings", async ({ page }) => {',
        '  await page.goto("http://127.0.0.1:4173/settings");',
        '  await page.getByLabel("Workspace name").fill("Teyrin");',
        '  await expect(page.getByRole("button", { name: "Save changes" })).toBeVisible();',
        '  await page.getByRole("button", { name: "Save changes" }).click();',
        "});",
      ].join("\n"),
      "utf8",
    );

    writeFileSync(
      join(dir, "src", "components", "SettingsPanel.tsx"),
      [
        "export function SettingsPanel() {",
        "  return (",
        "    <section>",
        '      <button type="submit">Apply settings</button>',
        "    </section>",
        "  );",
        "}",
      ].join("\n"),
      "utf8",
    );

    writeFileSync(
      join(dir, "test-results", "settings-chromium", "error-context.md"),
      [
        "# Test info",
        "- Name: saves workspace settings",
        "",
        "# Page snapshot",
        "```yaml",
        '- heading "Workspace Settings" [level=1]',
        '- textbox "Workspace name": Teyrin',
        '- button "Apply settings"',
        '- button "Cancel" [disabled]',
        '- link "Back to chats"',
        "```",
      ].join("\n"),
      "utf8",
    );

    const ansiOutput = [
      "\u001b[2mRunning 1 test using 1 worker\u001b[22m",
      "",
      "  \u001b[31m1) [chromium] › tests/ui/settings.spec.ts:3:5 › Settings › saves workspace settings ───\u001b[39m",
      "",
      "    Error: Timed out 5000ms waiting for expect(locator).toBeVisible()",
      "",
      "    Locator: getByRole('button', { name: 'Save changes' })",
      "    Expected: visible",
      "    Received: <element(s) not found>",
      "    Call log:",
      "      - waiting for getByRole('button', { name: 'Save changes' })",
      "",
      `      at ${join(dir, "tests", "ui", "settings.spec.ts")}:6:68`,
      `      at renderPanel (${join(dir, "src", "components", "SettingsPanel.tsx")}:4:7)`,
      "",
      "    Error Context: test-results/settings-chromium/error-context.md",
      "",
      "  1 failed",
    ].join("\n");

    const summary = await summarizePlaywrightFailure({
      command: "pnpm --filter @teyrin/desktop test:ui",
      output: ansiOutput,
      workspaceRoot: dir,
    });
    assert.ok(summary);
    assert.equal(summary.testTitle, "Settings › saves workspace settings");
    assert.equal(summary.action, "expect(locator).toBeVisible()");
    assert.equal(summary.timeout, "5000ms");
    assert.equal(
      summary.locator,
      "getByRole('button', { name: 'Save changes' })",
    );
    assert.equal(summary.expected, "visible");
    assert.equal(summary.received, "<element(s) not found>");
    assert.deepEqual(summary.sourceLocation, {
      column: 68,
      file: "tests/ui/settings.spec.ts",
      line: 6,
    });
    assert.equal(
      summary.errorContextPath,
      "test-results/settings-chromium/error-context.md",
    );
    assert.ok(summary.visibleControls.includes('button "Apply settings"'));
    assert.ok(
      summary.visibleControls.includes('textbox "Workspace name": Teyrin'),
    );
    assert.ok(
      summary.visibleControls.includes(
        'heading "Workspace Settings" [level=1]',
      ),
    );
    assert.ok(summary.specSnippet);
    assert.ok(
      summary.specSnippet.lines.some((line) => line.startsWith("> 6 |")),
    );
    assert.ok(summary.componentSnippet);
    assert.equal(
      summary.componentSnippet.file,
      "src/components/SettingsPanel.tsx",
    );
    assert.ok(
      summary.componentSnippet.lines.some((line) =>
        line.includes("Apply settings"),
      ),
    );

    const formatted = formatPlaywrightFailureSummary(summary);
    assert.match(formatted, /^--- Playwright Failure Summary ---/u);
    assert.match(
      formatted,
      /Locator: getByRole\('button', \{ name: 'Save changes' \}\)/u,
    );
    assert.match(
      formatted,
      /Visible controls \(from test-results\/settings-chromium\/error-context\.md\):/u,
    );
    assert.match(
      formatted,
      /Spec snippet \(tests\/ui\/settings\.spec\.ts:6\):/u,
    );
    assert.match(
      formatted,
      /Component snippet \(src\/components\/SettingsPanel\.tsx:4\):/u,
    );
    assert.ok(formatted.length <= 2_400);

    // Strict-mode violation extracts matching controls even without disk files,
    // and rejects path-traversal error-context paths outside workspaceRoot.
    const strictOutput = [
      "1) [chromium] › tests/ui/modal.spec.ts:12:5 › submits form",
      "  Error: locator.click: Error: strict mode violation: getByRole('button', { name: /Save/i }) resolved to 2 elements:",
      "    1) <button type=\"button\">Save draft</button> aka getByRole('button', { name: 'Save draft' })",
      "    2) <button type=\"submit\">Save & publish</button> aka getByRole('button', { name: 'Save & publish' })",
      "    > 14 |   await page.getByRole('button', { name: /Save/i }).click();",
      "    at tests/ui/modal.spec.ts:14:53",
      "    Error Context: ../../etc/passwd",
    ].join("\n");
    const strictSummary = await summarizePlaywrightFailure({
      command: "npx playwright test",
      output: strictOutput,
      workspaceRoot: dir,
    });
    assert.ok(strictSummary);
    assert.equal(strictSummary.action, "locator.click");
    assert.equal(
      strictSummary.locator,
      "getByRole('button', { name: /Save/i })",
    );
    assert.equal(strictSummary.errorContextPath, undefined);
    assert.ok(
      strictSummary.visibleControls.some((c) => c.includes("Save draft")),
    );
    assert.ok(
      strictSummary.visibleControls.some((c) => c.includes("Save & publish")),
    );
    assert.ok(strictSummary.specSnippet);

    // Non-Playwright failures never trigger the Playwright summariser
    assert.equal(
      isPlaywrightFailure(
        "node --test dist/app.test.js",
        "AssertionError: 1 !== 2",
      ),
      false,
    );
    assert.equal(
      await buildPlaywrightFailureAppendix({
        command: "pnpm test",
        output: "FAIL src/math.test.ts\nAssertionError: expected 2 to equal 3",
        workspaceRoot: dir,
      }),
      "",
    );
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
});

test("code.run and code.test append structured Playwright Failure Summary on failed Playwright runs", async () => {
  const fixture = createHostWorkspaceFixture("pw-wiring");
  try {
    mkdirSync(join(fixture.dir, "tests", "ui"), { recursive: true });
    writeFileSync(
      join(fixture.dir, "tests", "ui", "smoke.spec.ts"),
      [
        'test("opens palette", async ({ page }) => {',
        '  await page.getByRole("button", { name: "Command palette" }).click();',
        "});",
      ].join("\n"),
      "utf8",
    );
    const pwLog = [
      "1) [chromium] › tests/ui/smoke.spec.ts:1:1 › opens palette",
      "  Error: locator.click: Timeout 5000ms exceeded.",
      "  Call log:",
      "    - waiting for getByRole('button', { name: 'Command palette' })",
      "    at tests/ui/smoke.spec.ts:2:62",
    ].join("\n");
    writeFileSync(
      join(fixture.dir, "fake-pw.mjs"),
      `console.error(${JSON.stringify(pwLog)});\nprocess.exit(1);\n`,
      "utf8",
    );

    const { byName } = await fixture.openDirect();

    const runRes = await byName("code.run").execute(
      { command: "node fake-pw.mjs" },
      undefined,
      { toolCallId: "pw_run_1" },
    );
    assert.equal(runRes.status, "error");
    assert.match(runRes.content, /--- Playwright Failure Summary ---/u);
    assert.match(runRes.content, /Action: locator\.click/u);
    assert.match(runRes.content, /Command palette/u);
    assert.match(runRes.content, /Location: tests\/ui\/smoke\.spec\.ts:2:62/u);

    const testRes = await byName("code.test").execute(
      { command: "node fake-pw.mjs" },
      undefined,
      { toolCallId: "pw_test_1" },
    );
    assert.equal(testRes.status, "error");
    assert.match(testRes.content, /--- Playwright Failure Summary ---/u);
    assert.match(
      testRes.content,
      /Spec snippet \(tests\/ui\/smoke\.spec\.ts:2\):/u,
    );
  } finally {
    fixture.cleanup();
  }
});
