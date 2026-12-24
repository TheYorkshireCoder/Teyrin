import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  assertModelRequest,
  assertModelToolDefinition,
  MODEL_CONTRACT_VERSION,
} from "@teyrin/contracts";

import {
  buildOrchestratorWorkerTools,
  executeOrchestratorWorkerToolCall,
} from "../src/main/orchestrator-worker-tools.js";

test("buildOrchestratorWorkerTools exposes native workspace tools and respects writable flag", () => {
  const readOnlyTools = buildOrchestratorWorkerTools({ writable: false });
  const readOnly = readOnlyTools.map((t) => t.name);
  assert.deepEqual(readOnly, [
    "code_read",
    "code_grep",
    "code_glob",
    "code_lookup",
    "code_repo_map",
    "code_diagnostics",
    "code_run",
  ]);

  const writableTools = buildOrchestratorWorkerTools({ writable: true });
  const writable = writableTools.map((t) => t.name);
  assert.deepEqual(writable, [
    "code_read",
    "code_grep",
    "code_glob",
    "code_lookup",
    "code_repo_map",
    "code_diagnostics",
    "code_run",
    "code_edit",
    "code_write",
  ]);

  for (const tool of writableTools) {
    assertModelToolDefinition(tool);
  }
  for (const tools of [readOnlyTools, writableTools]) {
    assertModelRequest({
      contractVersion: MODEL_CONTRACT_VERSION,
      id: "orch_req_test",
      taskId: "orch_task_test",
      model: "deepseek-flash",
      role: "executor",
      promptCache: { enabled: true },
      tools,
      toolChoice: "auto",
      parallelToolCalls: true,
      requirements: {
        dataClassifications: ["internal"],
        effectiveDataClassification: "internal",
        toolCalling: true,
      },
      messages: [
        {
          id: "orch_sys_1",
          role: "system",
          sourceTrust: "system",
          content: [{ type: "text", text: "You are a worker." }],
        },
        {
          id: "orch_usr_1",
          role: "user",
          sourceTrust: "user",
          content: [{ type: "text", text: "Fix the bug." }],
        },
        {
          id: "orch_ast_1",
          role: "assistant",
          sourceTrust: "external",
          content: [
            {
              type: "tool_call",
              id: "call_read_1",
              name: "code_read",
              argumentsJson: JSON.stringify({ path: "a.ts" }),
            },
            {
              type: "tool_call",
              id: "call_read_2",
              name: "code_read",
              argumentsJson: JSON.stringify({ path: "b.ts" }),
            },
          ],
        },
        {
          id: "orch_tl_1",
          role: "tool",
          sourceTrust: "external",
          content: [
            {
              type: "tool_result",
              toolCallId: "call_read_1",
              name: "code_read",
              status: "success",
              content: "file a",
              truncated: false,
            },
          ],
        },
        {
          id: "orch_tl_2",
          role: "tool",
          sourceTrust: "external",
          content: [
            {
              type: "tool_result",
              toolCallId: "call_read_2",
              name: "code_read",
              status: "success",
              content: "file b",
              truncated: false,
            },
          ],
        },
      ],
    });
  }
});

test("executeOrchestratorWorkerToolCall reads, edits within writable boundary, blocks protected paths, and runs verification commands", async () => {
  const dir = mkdtempSync(join(tmpdir(), "teyrin-worker-tools-"));
  try {
    writeFileSync(join(dir, "app.ts"), "export const answer = 41;\n", "utf8");
    writeFileSync(
      join(dir, "protected.test.ts"),
      "export const locked = true;\n",
      "utf8",
    );

    const authority = {
      allowedTools: ["code.read", "code.edit", "code.test"],
      workerWritablePaths: ["app.ts"],
      verifierProtectedPaths: ["protected.test.ts"],
      mergePolicy: "owner_approval_required" as const,
    };
    const changedFiles = new Set<string>();
    const boundaryViolations = new Set<string>();
    const runnerCalls: string[] = [];

    const readRes = await executeOrchestratorWorkerToolCall({
      authority,
      call: {
        type: "tool_call",
        id: "c1",
        name: "code_read",
        argumentsJson: JSON.stringify({ path: "app.ts" }),
      },
      changedFiles,
      boundaryViolations,
      verificationCommands: ["pnpm test"],
      worktreePath: dir,
      writable: true,
    });
    assert.equal(readRes.ok, true);
    assert.match(readRes.resultBlock.content, /answer = 41/u);

    const editRes = await executeOrchestratorWorkerToolCall({
      authority,
      call: {
        type: "tool_call",
        id: "c2",
        name: "code_edit",
        argumentsJson: JSON.stringify({
          path: "app.ts",
          oldString: "answer = 41",
          newString: "answer = 42",
        }),
      },
      changedFiles,
      boundaryViolations,
      verificationCommands: ["pnpm test"],
      worktreePath: dir,
      writable: true,
    });
    assert.equal(editRes.ok, true);
    assert.equal(changedFiles.has("app.ts"), true);
    assert.match(readFileSync(join(dir, "app.ts"), "utf8"), /answer = 42/u);

    const blockedRes = await executeOrchestratorWorkerToolCall({
      authority,
      call: {
        type: "tool_call",
        id: "c3",
        name: "code_write",
        argumentsJson: JSON.stringify({
          path: "protected.test.ts",
          content: "// tampered",
        }),
      },
      changedFiles,
      boundaryViolations,
      verificationCommands: ["pnpm test"],
      worktreePath: dir,
      writable: true,
    });
    assert.equal(blockedRes.ok, false);
    assert.equal(boundaryViolations.has("protected.test.ts"), true);
    assert.equal(
      readFileSync(join(dir, "protected.test.ts"), "utf8"),
      "export const locked = true;\n",
    );

    const verifyRes = await executeOrchestratorWorkerToolCall({
      authority,
      call: {
        type: "tool_call",
        id: "c4",
        name: "code_run",
        argumentsJson: JSON.stringify({ command: "pnpm test" }),
      },
      changedFiles,
      boundaryViolations,
      verificationCommands: ["pnpm test"],
      verifierCommandRunner: async (cmd) => {
        runnerCalls.push(cmd);
        return {
          exitCode: 0,
          stdout: "All tests pass",
          stderr: "",
          durationMs: 12,
        };
      },
      worktreePath: dir,
      writable: true,
    });
    assert.equal(verifyRes.ok, true);
    assert.deepEqual(runnerCalls, ["pnpm test"]);
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
});
