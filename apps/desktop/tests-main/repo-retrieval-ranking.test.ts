import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

import { assertModelToolDefinition } from "@teyrin/contracts";

import {
  buildRepoMap,
  semanticSearchWorkspace,
} from "../src/main/code-repo-map.js";
import type { CodeSandboxV1 } from "../src/main/code-sandbox.js";
import {
  clearCodeSymbolIndexCache,
  lookupWorkspaceCode,
} from "../src/main/code-symbol-index.js";
import { codeTools } from "../src/main/code-tools.js";
import {
  CodeWorkspaces,
  type CodeWorkspaceV1,
} from "../src/main/code-workspaces.js";
import {
  ACTIVE_CODING_CORE_TOOL_NAMES,
  filterActiveCodingTools,
} from "../src/main/founder-runtime-chat-tools.js";
import {
  filterToolsForProfile,
  selectAdaptiveToolProfile,
} from "../src/main/tool-profiles.js";

function findRepoRoot(): string {
  // Compiled test lives in apps/desktop/test-dist/tests-main/; walk up to repo root.
  let dir = resolve(__dirname);
  for (let depth = 0; depth < 8; depth += 1) {
    if (
      existsSync(join(dir, "pnpm-workspace.yaml")) &&
      existsSync(join(dir, "apps", "desktop", "src", "main")) &&
      existsSync(join(dir, "packages", "chat-runtime", "src"))
    ) {
      return dir;
    }
    const parent = resolve(dir, "..");
    if (parent === dir) break;
    dir = parent;
  }
  throw new Error(
    "Unable to locate Teyrin repository root for offline retrieval tests.",
  );
}

const REPO_ROOT = findRepoRoot();

function createDirectWorkspaceTools(rootPath: string) {
  const workspace: CodeWorkspaceV1 = {
    baseCommit: "a".repeat(40),
    checkpoints: [],
    createdAt: "2026-12-15T00:00:00.000Z",
    id: "ws_repo_retrieval_test",
    mode: "direct",
    name: "Teyrin",
    source: { kind: "folder", hostPath: rootPath, label: "Teyrin" },
  };
  const stubSandbox = {
    async isAvailable() {
      return false;
    },
    async run() {
      return { exitCode: 1, output: "unused", timedOut: false };
    },
    async startProcess() {
      throw new Error("unused in read-only lookup test");
    },
  } as unknown as CodeSandboxV1;
  const workspaces = new CodeWorkspaces(
    stubSandbox,
    { load: () => [workspace], save: () => undefined },
    {
      cloneBare: async () => {
        throw new Error("unused");
      },
      pushBundle: async () => "unused",
    },
  );
  return codeTools({
    gate: {
      async run(_request, execute) {
        return { status: "done", ...(await execute()) };
      },
    },
    maxResultBytes: 16_000,
    workspaces,
  });
}

const DIAGNOSTIC_PROBES = [
  {
    expectedPath: "apps/desktop/src/main/coding-verification.ts",
    symbol: "CodingVerificationTracker",
  },
  {
    expectedPath: "apps/desktop/src/main/orchestrator/verifier-runner.ts",
    symbol: "runIndependentVerifier",
  },
  {
    expectedPath: "packages/chat-runtime/src/chat-loop-tools.ts",
    symbol: "applyReadWriteCacheUpdate",
  },
] as const;

test("diagnostic probes land in top 3 from Teyrin repo root in BOTH code.lookup and semanticSearchWorkspace", async () => {
  clearCodeSymbolIndexCache();
  const tools = createDirectWorkspaceTools(REPO_ROOT);
  const lookupTool = tools.find((entry) => entry.name === "code.lookup");
  assert.ok(lookupTool, "code.lookup must be registered in codeTools()");
  assertModelToolDefinition(lookupTool.definition);
  assert.equal(lookupTool.effectClass, "read");

  for (const probe of DIAGNOSTIC_PROBES) {
    // 1. Structured lookupWorkspaceCode
    const lookup = await lookupWorkspaceCode(REPO_ROOT, {
      query: probe.symbol,
    });
    assert.ok(
      lookup.scannedFiles > 400,
      `Expected full repo scan (>400 files), got ${lookup.scannedFiles}`,
    );
    const top3LookupPaths = lookup.definitions
      .slice(0, 3)
      .map((entry) => entry.path);
    assert.ok(
      top3LookupPaths.includes(probe.expectedPath),
      `lookupWorkspaceCode("${probe.symbol}") missed ${probe.expectedPath} in top 3: ${JSON.stringify(top3LookupPaths)}`,
    );
    assert.equal(
      lookup.definitions[0]?.path,
      probe.expectedPath,
      `Expected ${probe.expectedPath} to rank #1 for "${probe.symbol}", got ${lookup.definitions[0]?.path}`,
    );

    // 2. Real code.lookup tool output bundle
    const toolResult = await lookupTool.execute(
      { query: probe.symbol },
      undefined,
      { toolCallId: `lookup_${probe.symbol}` },
    );
    assert.equal(toolResult.status, "success");
    assert.match(toolResult.content, /Definitions:/u);
    assert.ok(
      toolResult.content.includes(probe.expectedPath),
      `code.lookup tool output for "${probe.symbol}" must include ${probe.expectedPath}`,
    );

    // 3. Root semanticSearchWorkspace
    const semantic = await semanticSearchWorkspace(REPO_ROOT, probe.symbol);
    const top3SemanticPaths = semantic.matches
      .slice(0, 3)
      .map((entry) => entry.path);
    assert.ok(
      top3SemanticPaths.includes(probe.expectedPath),
      `semanticSearchWorkspace("${probe.symbol}") missed ${probe.expectedPath} in top 3: ${JSON.stringify(top3SemanticPaths)}`,
    );
  }
});

test("code.lookup returns Definitions, Callers/References, Related Tests, and Key Imports in one compact bundle", async () => {
  const result = await lookupWorkspaceCode(REPO_ROOT, {
    query: "CodingVerificationTracker",
  });
  assert.ok(result.definitions.length > 0, "expected definitions");
  assert.equal(
    result.definitions[0]?.path,
    "apps/desktop/src/main/coding-verification.ts",
  );
  assert.ok(result.callers.length > 0, "expected callers/references");
  assert.ok(
    result.callers.some(
      (caller) =>
        caller.path === "apps/desktop/src/main/founder-runtime-chat.ts",
    ),
    `expected founder-runtime-chat.ts caller, got ${result.callers.map((c) => c.path).join(", ")}`,
  );
  assert.ok(result.relatedTests.length > 0, "expected related tests");
  assert.ok(
    result.relatedTests.some(
      (testFile) =>
        testFile.path === "apps/desktop/tests-main/coding-verification.test.ts",
    ),
    `expected coding-verification.test.ts in relatedTests, got ${result.relatedTests.map((t) => t.path).join(", ")}`,
  );
  assert.ok(result.imports.length > 0, "expected key imports");

  const tools = createDirectWorkspaceTools(REPO_ROOT);
  const lookupTool = tools.find((entry) => entry.name === "code.lookup")!;
  const response = await lookupTool.execute(
    {
      changed_paths: ["apps/desktop/src/main/coding-verification.ts"],
      error_text:
        "AssertionError at CodingVerificationTracker (apps/desktop/src/main/coding-verification.ts:106:1)",
      query: "CodingVerificationTracker",
    },
    undefined,
    { toolCallId: "lookup_bundle_check" },
  );
  assert.equal(response.status, "success");
  assert.match(response.content, /Definitions:/u);
  assert.match(response.content, /Callers \/ References:/u);
  assert.match(response.content, /Related Tests:/u);
  assert.match(response.content, /Key Imports:/u);
  assert.ok(
    response.content.length <= 10_200,
    `expected compact lookup output, got ${response.content.length} chars`,
  );
});

test("default and seeded repo maps rank across the full repo and surface deep desktop implementation files", async () => {
  const defaultMap = await buildRepoMap(REPO_ROOT);
  assert.ok(
    defaultMap.totalFilesScanned > 400,
    `Default repo map must walk past 400 shallow files, scanned ${defaultMap.totalFilesScanned}`,
  );
  assert.match(
    defaultMap.summary,
    /apps\/desktop\/src\/main\//u,
    `Default repo map summary must include deep desktop implementation files:\n${defaultMap.summary}`,
  );

  const seededMap = await buildRepoMap(REPO_ROOT, {
    changedPaths: ["apps/desktop/src/main/orchestrator/verifier-runner.ts"],
    errorText:
      "TypeError at runIndependentVerifier (apps/desktop/src/main/orchestrator/verifier-runner.ts:1019:1)",
    task: "Fix CodingVerificationTracker and runIndependentVerifier handling",
  });
  assert.ok(seededMap.totalFilesScanned > 400);
  assert.match(
    seededMap.summary,
    /apps\/desktop\/src\/main\/coding-verification\.ts/u,
    `Seeded repo map must surface coding-verification.ts:\n${seededMap.summary}`,
  );
  assert.match(
    seededMap.summary,
    /apps\/desktop\/src\/main\/orchestrator\/verifier-runner\.ts/u,
    `Seeded repo map must surface verifier-runner.ts:\n${seededMap.summary}`,
  );
});

test("code.lookup is always included in default active coding toolset and profiles without magic trigger phrases", () => {
  const plainPrompt = "Fix the pagination bug in the list view and run tests.";
  assert.ok(
    ACTIVE_CODING_CORE_TOOL_NAMES.has("code.lookup"),
    "ACTIVE_CODING_CORE_TOOL_NAMES must contain code.lookup",
  );
  assert.ok(
    ACTIVE_CODING_CORE_TOOL_NAMES.size <= 16,
    `Core coding toolset must remain compact (<= 16), got ${ACTIVE_CODING_CORE_TOOL_NAMES.size}`,
  );

  const offeredAll = [
    ...Array.from(ACTIVE_CODING_CORE_TOOL_NAMES),
    "code.symbols",
    "code.references",
    "code.definition",
    "code.semantic_search",
    "code.workspaces",
  ].map((name) => ({ effectClass: "read" as const, name }));

  const filteredActive = filterActiveCodingTools(offeredAll, {
    codingSessionActive: true,
    isDirectHost: true,
    prompt: plainPrompt,
  }).map((entry) => entry.name);

  assert.ok(
    filteredActive.includes("code.lookup"),
    "Plain coding prompt must receive code.lookup without special trigger phrases",
  );
  assert.equal(
    filteredActive.includes("code.definition"),
    false,
    "Specialist code.definition stays hidden without trigger phrases",
  );

  for (const chatMode of ["build", "plan"] as const) {
    const decision = selectAdaptiveToolProfile({
      chatMode,
      codingSessionActive: true,
      prompt: plainPrompt,
    });
    const profileFiltered = filterToolsForProfile(offeredAll, decision, {
      prompt: plainPrompt,
    }).map((entry) => entry.name);
    assert.ok(
      profileFiltered.includes("code.lookup"),
      `Profile ${decision.profileId} (chatMode=${chatMode}) must include code.lookup`,
    );
  }
});

test("local symbol index invalidates on mtime/size change and enforces symlink, lockfile, and traversal guards", async () => {
  const root = mkdtempSync(join(tmpdir(), "teyrin-index-guard-"));
  const outside = mkdtempSync(join(tmpdir(), "teyrin-index-outside-"));
  try {
    mkdirSync(join(root, "src"), { recursive: true });
    mkdirSync(join(root, "node_modules", "dep"), { recursive: true });
    writeFileSync(
      join(root, "src", "service.ts"),
      "export function initialWidgetHandler() { return 1; }\n",
      "utf8",
    );
    writeFileSync(
      join(root, "pnpm-lock.yaml"),
      "export function LockfileNoiseSymbol() {}\n",
      "utf8",
    );
    writeFileSync(
      join(root, "node_modules", "dep", "index.ts"),
      "export function NodeModulesNoiseSymbol() {}\n",
      "utf8",
    );
    writeFileSync(
      join(outside, "secret.ts"),
      "export function OutsideSymlinkSecret() {}\n",
      "utf8",
    );
    if (process.platform === "win32") {
      symlinkSync(outside, join(root, "src", "linked"), "junction");
    } else {
      symlinkSync(join(outside, "secret.ts"), join(root, "src", "linked.ts"));
    }

    const first = await lookupWorkspaceCode(root, {
      query: "initialWidgetHandler",
    });
    assert.equal(first.definitions[0]?.path, "src/service.ts");

    const leaked = await lookupWorkspaceCode(root, {
      query: "OutsideSymlinkSecret",
    });
    assert.equal(leaked.definitions.length, 0);

    const nmNoise = await lookupWorkspaceCode(root, {
      query: "NodeModulesNoiseSymbol",
    });
    assert.equal(nmNoise.definitions.length, 0);

    await assert.rejects(
      () => lookupWorkspaceCode(root, { query: "test", subpath: "../outside" }),
      /disallowed traversal|escapes/u,
    );

    // Mutate file on disk (size + mtime change) and verify cache invalidates immediately.
    writeFileSync(
      join(root, "src", "service.ts"),
      "export function refreshedWidgetHandler(id: string) { return id.trim(); }\n",
      "utf8",
    );
    const updated = await lookupWorkspaceCode(root, {
      query: "refreshedWidgetHandler",
    });
    assert.equal(updated.definitions[0]?.path, "src/service.ts");
    assert.equal(updated.definitions[0]?.name, "refreshedWidgetHandler");
  } finally {
    rmSync(root, { force: true, recursive: true });
    rmSync(outside, { force: true, recursive: true });
  }
});

test("code.lookup remote sandbox fallback passes literal query unescaped with regex=false", async () => {
  const remoteWorkspace: CodeWorkspaceV1 = {
    baseCommit: "b".repeat(40),
    checkpoints: [],
    createdAt: "2026-12-15T00:00:00.000Z",
    id: "ws_remote_lookup_test",
    mode: "sandbox",
    name: "remote/demo",
    source: { kind: "clone", url: "https://github.com/owner/demo.git" },
  };
  let capturedQuery: string | undefined;
  let capturedRegex: boolean | undefined;
  const stubWorkspaces = {
    grep: async (
      _workspaceId: string,
      query: string,
      options?: { readonly regex?: boolean },
    ) => {
      capturedQuery = query;
      capturedRegex = options?.regex;
      return `src/app.ts:1: ${query}`;
    },
    hostReadableRoot: () => undefined,
    list: () => [remoteWorkspace],
  } as unknown as CodeWorkspaces;
  const tools = codeTools({
    gate: {
      async run(_request, execute) {
        return { status: "done", ...(await execute()) };
      },
    },
    maxResultBytes: 16_000,
    workspaces: stubWorkspaces,
  });
  const lookupTool = tools.find((entry) => entry.name === "code.lookup");
  assert.ok(lookupTool);
  const result = await lookupTool.execute({ query: "foo.bar" }, undefined, {
    toolCallId: "remote_lookup_literal",
  });
  assert.equal(result.status, "success");
  assert.equal(capturedQuery, "foo.bar");
  assert.equal(capturedRegex, false);
});
