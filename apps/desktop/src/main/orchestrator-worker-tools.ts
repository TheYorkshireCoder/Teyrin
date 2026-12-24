import type {
  ModelToolCallContentBlock,
  ModelToolDefinition,
  ModelToolResultContentBlock,
} from "@teyrin/contracts" with {
  "resolution-mode": "import",
};
import type { WorkPackageAuthorityV1 } from "@teyrin/task-runtime" with {
  "resolution-mode": "import",
};
import {
  globHostFiles,
  grepHostFiles,
  readHostFile,
  replaceHostFile,
  writeHostFile,
} from "./code-host-workspace.js";
import { buildRepoMap } from "./code-repo-map.js";
import {
  formatCodeLookupResult,
  lookupWorkspaceCode,
} from "./code-symbol-index.js";
import {
  formatHostDiagnosticsForAgent,
  runHostPostEditDiagnostics,
} from "./host-syntax-diagnostics.js";
import type { TrustedVerifierCommandRunnerV1 } from "./orchestrator/types.js";
import { runSafeWorktreeInspectionCommand } from "./orchestrator/verifier-runner.js";

const MAX_TOOL_OUTPUT_CHARS = 16_000;

function normalizeRelativeWorktreePath(rawPath: string): string {
  return rawPath
    .trim()
    .replaceAll("\\", "/")
    .replace(/^(?:\.\/)+/u, "");
}

function clampToolOutput(text: string): {
  readonly content: string;
  readonly truncated: boolean;
} {
  if (text.length <= MAX_TOOL_OUTPUT_CHARS) {
    return { content: text, truncated: false };
  }
  return {
    content: `${text.slice(0, MAX_TOOL_OUTPUT_CHARS)}\n… [truncated]`,
    truncated: true,
  };
}

/**
 * Compact native tool manifest for Orchestrate workers running inside an
 * isolated worktree, mirroring Build mode's inspect/edit/check tools.
 */
export function buildOrchestratorWorkerTools(options: {
  readonly writable: boolean;
}): readonly ModelToolDefinition[] {
  const readTools: ModelToolDefinition[] = [
    {
      name: "code_read",
      description:
        "Read a file or directory inside the worktree. Optionally pass startLine and endLine (max 400 lines per read).",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        properties: {
          path: { type: "string", description: "Worktree-relative path." },
          startLine: { type: "integer", description: "1-based start line." },
          endLine: { type: "integer", description: "1-based end line." },
        },
        required: ["path"],
      },
    },
    {
      name: "code_grep",
      description:
        "Search file contents inside the worktree for text or regex.",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        properties: {
          pattern: { type: "string", description: "Search string or pattern." },
          path: { type: "string", description: "Optional subfolder or file." },
        },
        required: ["pattern"],
      },
    },
    {
      name: "code_glob",
      description: "List worktree files matching a glob pattern.",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        properties: {
          pattern: { type: "string", description: "Glob such as **/*.ts." },
          path: { type: "string", description: "Optional subfolder scope." },
        },
        required: ["pattern"],
      },
    },
    {
      name: "code_lookup",
      description:
        "Look up definitions, callers/references, related tests, and key imports for a symbol or query across the worktree in one call.",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        properties: {
          query: {
            type: "string",
            description: "Symbol name, file path, or search query.",
          },
          maxResults: {
            type: "integer",
            description: "Maximum results (default 8).",
          },
        },
        required: ["query"],
      },
    },
    {
      name: "code_repo_map",
      description:
        "Return a compact structural repository map highlighting key modules and exported symbols.",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        properties: {
          task: {
            type: "string",
            description:
              "Optional task or focus phrase to rank relevant files.",
          },
          subpath: {
            type: "string",
            description: "Optional relative subdirectory to focus on.",
          },
        },
      },
    },
    {
      name: "code_diagnostics",
      description:
        "Run fast in-process TypeScript/JavaScript/JSON syntax and semantic checks on changed worktree files.",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        properties: {
          paths: {
            type: "array",
            items: { type: "string" },
            description: "Worktree-relative file paths to diagnose.",
          },
        },
        required: ["paths"],
      },
    },
    {
      name: "code_run",
      description:
        "Run an allowlisted read-only check or a single required verification command (typecheck, lint, test, or build) directly inside the worktree without piping into head/tail or giant chained commands.",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        properties: {
          command: { type: "string", description: "Command to run." },
        },
        required: ["command"],
      },
    },
  ];

  if (!options.writable) {
    return readTools;
  }

  return [
    ...readTools,
    {
      name: "code_edit",
      description:
        "Apply targeted search-and-replace edits to an existing writable file in the worktree.",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        properties: {
          path: { type: "string", description: "Worktree-relative file path." },
          oldString: {
            type: "string",
            description: "Exact unique text currently in the file.",
          },
          newString: {
            type: "string",
            description: "Replacement text.",
          },
        },
        required: ["path", "oldString", "newString"],
      },
    },
    {
      name: "code_write",
      description:
        "Create or overwrite a writable file inside the worktree with complete content.",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        properties: {
          path: { type: "string", description: "Worktree-relative file path." },
          content: { type: "string", description: "Full file contents." },
        },
        required: ["path", "content"],
      },
    },
  ];
}

export interface ExecuteOrchestratorWorkerToolInput {
  readonly authority: WorkPackageAuthorityV1;
  readonly call: ModelToolCallContentBlock;
  readonly changedFiles: Set<string>;
  readonly boundaryViolations: Set<string>;
  readonly signal?: AbortSignal;
  readonly verificationCommands: readonly string[];
  readonly verifierCommandRunner?: TrustedVerifierCommandRunnerV1;
  readonly worktreePath: string;
  readonly writable: boolean;
}

/**
 * Executes one native worktree tool call with boundary and sandbox safety.
 */
export async function executeOrchestratorWorkerToolCall(
  input: ExecuteOrchestratorWorkerToolInput,
): Promise<{
  readonly activity?: string;
  readonly ok: boolean;
  readonly resultBlock: ModelToolResultContentBlock;
}> {
  const { call } = input;
  const finish = (
    status: "error" | "success",
    rawContent: string,
    activity?: string,
  ): {
    readonly activity?: string;
    readonly ok: boolean;
    readonly resultBlock: ModelToolResultContentBlock;
  } => {
    const bounded = clampToolOutput(rawContent || "(no output)");
    return {
      ...(activity ? { activity } : {}),
      ok: status === "success",
      resultBlock: {
        type: "tool_result",
        toolCallId: call.id,
        name: call.name,
        status,
        content: bounded.content,
        truncated: bounded.truncated,
      },
    };
  };

  let args: Record<string, unknown>;
  try {
    const parsed = JSON.parse(call.argumentsJson || "{}") as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return finish("error", "Tool arguments must be a JSON object.");
    }
    args = parsed as Record<string, unknown>;
  } catch (error: unknown) {
    return finish(
      "error",
      `Malformed JSON arguments: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  try {
    switch (call.name) {
      case "code_read": {
        const rawPath = typeof args["path"] === "string" ? args["path"] : "";
        const relPath = normalizeRelativeWorktreePath(rawPath) || ".";
        const start =
          typeof args["startLine"] === "number" &&
          Number.isFinite(args["startLine"])
            ? Math.max(1, Math.trunc(args["startLine"]))
            : 1;
        const end =
          typeof args["endLine"] === "number" &&
          Number.isFinite(args["endLine"])
            ? Math.max(start, Math.trunc(args["endLine"]))
            : start + 299;
        const lineCount = Math.min(400, end - start + 1);
        const text = await readHostFile(
          input.worktreePath,
          relPath,
          start,
          lineCount,
        );
        return finish("success", text, `Read ${relPath}`);
      }

      case "code_grep": {
        const pattern =
          typeof args["pattern"] === "string" ? args["pattern"] : "";
        const relPath =
          typeof args["path"] === "string" && args["path"].trim()
            ? normalizeRelativeWorktreePath(args["path"])
            : undefined;
        const text = await grepHostFiles(input.worktreePath, pattern, {
          ...(relPath ? { path: relPath } : {}),
          contextLines: 4,
          maxMatches: 25,
        });
        return finish("success", text || "(no matches)", `Searched ${pattern}`);
      }

      case "code_glob": {
        const pattern =
          typeof args["pattern"] === "string" ? args["pattern"] : "**/*";
        const relPath =
          typeof args["path"] === "string" && args["path"].trim()
            ? normalizeRelativeWorktreePath(args["path"])
            : undefined;
        const files = await globHostFiles(input.worktreePath, pattern, {
          ...(relPath ? { path: relPath } : {}),
          maxResults: 200,
        });
        return finish(
          "success",
          files.length > 0 ? files.join("\n") : "(no matching files)",
          `Listed ${pattern}`,
        );
      }

      case "code_edit":
      case "code_write": {
        if (!input.writable) {
          return finish("error", "This step is read-only; edits are disabled.");
        }
        const rawPath = typeof args["path"] === "string" ? args["path"] : "";
        const relPath = normalizeRelativeWorktreePath(rawPath);
        if (!relPath) {
          return finish(
            "error",
            "A valid worktree-relative file path is required.",
          );
        }
        const { checkWorkerBoundaryCompliance } =
          await import("@teyrin/task-runtime");
        const boundary = checkWorkerBoundaryCompliance(
          [relPath],
          input.authority,
        );
        if (!boundary.ok) {
          for (const v of boundary.violations) {
            input.boundaryViolations.add(v.filePath);
          }
          return finish(
            "error",
            `Edit denied outside writable scope: ${boundary.violations.map((v) => v.filePath).join(", ")}`,
          );
        }
        if (call.name === "code_write") {
          const content =
            typeof args["content"] === "string" ? args["content"] : undefined;
          if (content === undefined) {
            return finish("error", "Missing string `content` argument.");
          }
          await writeHostFile(input.worktreePath, relPath, content);
        } else {
          const oldString =
            typeof args["oldString"] === "string" ? args["oldString"] : "";
          const newString =
            typeof args["newString"] === "string" ? args["newString"] : "";
          await replaceHostFile(input.worktreePath, relPath, [
            { oldString, newString },
          ]);
        }
        input.changedFiles.add(relPath);
        return finish("success", `Updated ${relPath}`, `Edited ${relPath}`);
      }

      case "code_lookup": {
        const query =
          typeof args["query"] === "string" ? args["query"].trim() : "";
        if (!query) return finish("error", "query is required.");
        const maxResults =
          typeof args["maxResults"] === "number" &&
          Number.isFinite(args["maxResults"])
            ? Math.max(1, Math.min(20, Math.trunc(args["maxResults"])))
            : 8;
        const result = await lookupWorkspaceCode(input.worktreePath, {
          maxResults,
          query,
          ...(input.signal ? { signal: input.signal } : {}),
        });
        return finish(
          "success",
          formatCodeLookupResult(result),
          `Looked up ${query}`,
        );
      }

      case "code_repo_map": {
        const task =
          typeof args["task"] === "string" ? args["task"].trim() : undefined;
        const subpath =
          typeof args["subpath"] === "string"
            ? normalizeRelativeWorktreePath(args["subpath"]) || undefined
            : undefined;
        const map = await buildRepoMap(input.worktreePath, {
          maxChars: 3_500,
          ...(subpath ? { subpath } : {}),
          ...(task ? { task } : {}),
        });
        return finish("success", map.summary, "Mapped repository");
      }

      case "code_diagnostics": {
        const rawPaths = Array.isArray(args["paths"]) ? args["paths"] : [];
        const paths = rawPaths
          .filter((entry): entry is string => typeof entry === "string")
          .map((entry) => normalizeRelativeWorktreePath(entry))
          .filter(Boolean)
          .slice(0, 12);
        if (paths.length === 0) {
          return finish("error", "Provide at least one file path.");
        }
        const diag = await runHostPostEditDiagnostics(
          input.worktreePath,
          paths,
          { ...(input.signal ? { signal: input.signal } : {}) },
        );
        return finish(
          diag.errors.length > 0 ? "error" : "success",
          formatHostDiagnosticsForAgent(diag) || "No syntax/type issues found.",
          `Checked diagnostics (${paths.length} file(s))`,
        );
      }

      case "code_run": {
        const command =
          typeof args["command"] === "string" ? args["command"].trim() : "";
        if (!command) {
          return finish("error", "Command must be non-empty.");
        }
        const matchedVerification = input.verificationCommands.find(
          (cmd) => cmd.trim() === command,
        );
        if (matchedVerification && input.verifierCommandRunner) {
          const checked = await input.verifierCommandRunner(
            matchedVerification,
            {
              cwd: input.worktreePath,
              timeoutMs: 120_000,
              ...(input.signal ? { signal: input.signal } : {}),
            },
          );
          const output = [
            `Command: ${matchedVerification} (exit ${checked.exitCode})`,
            checked.stdout,
            checked.stderr,
          ]
            .filter(Boolean)
            .join("\n");
          return finish(
            checked.exitCode === 0 ? "success" : "error",
            output,
            `Checked: ${matchedVerification}`,
          );
        }
        const inspected = await runSafeWorktreeInspectionCommand(
          input.worktreePath,
          command,
          { ...(input.signal ? { signal: input.signal } : {}) },
        );
        return finish(
          inspected.ok ? "success" : "error",
          `Command "${command}" (exit ${inspected.exitCode}):\n${inspected.output}`,
          `Ran ${command}`,
        );
      }

      default:
        return finish("error", `Unknown tool "${call.name}".`);
    }
  } catch (error: unknown) {
    return finish(
      "error",
      error instanceof Error ? error.message : String(error),
    );
  }
}
