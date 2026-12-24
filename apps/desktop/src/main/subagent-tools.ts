import type {
  TrustedChatToolResultV1,
  TrustedChatToolV1,
} from "@teyrin/chat-runtime" with { "resolution-mode": "import" };
import type { DataClassification, JsonObject } from "@teyrin/contracts" with {
  "resolution-mode": "import",
};

import {
  SUBAGENT_MAX_PARALLEL_TASKS,
  type SubagentOrchestrator,
  type SubagentProgressEventV1,
  type SubagentTaskInputV1,
} from "./subagent-orchestrator.js";

/**
 * Chat tool wrapper for Teyrin's Parallel Sub-Agent Orchestrator.
 *
 * Exposes `agent.spawn_parallel` (1 to 3 concurrent sub-tasks) while
 * preserving F01 data classification and forwarding AbortSignal & live
 * progress events.
 */

const ALL_CLASSIFICATIONS: readonly DataClassification[] = [
  "public",
  "internal",
  "confidential",
  "restricted",
];

export interface SubagentToolContextV1 {
  readonly orchestrator: SubagentOrchestrator;
  readonly currentClassification:
    DataClassification | (() => DataClassification);
  readonly maxResultBytes: number;
  readonly onProgress?: (progress: SubagentProgressEventV1) => void;
}

export function buildSubagentTools(
  context: SubagentToolContextV1,
): readonly TrustedChatToolV1[] {
  const { currentClassification, maxResultBytes, onProgress, orchestrator } =
    context;

  const resolveClassification = (): DataClassification =>
    typeof currentClassification === "function"
      ? currentClassification()
      : currentClassification;

  return [
    {
      applicableClassifications: ALL_CLASSIFICATIONS,
      cancellation: "abort_signal",
      definition: {
        description:
          "Run 1 to 3 independent research, analysis, or code-inspection sub-agents in parallel and return a structured summary of each sub-agent's findings and elapsed time. Sub-agents inherit the current conversation's data classification.",
        inputSchema: {
          additionalProperties: false,
          properties: {
            tasks: {
              description:
                "1 to 3 independent sub-agent tasks to execute concurrently.",
              items: {
                additionalProperties: false,
                properties: {
                  focusPaths: {
                    description:
                      "Optional list of file or folder paths this sub-agent should focus on.",
                    items: { maxLength: 300, minLength: 1, type: "string" },
                    maxItems: 20,
                    type: "array",
                  },
                  id: {
                    description: "Short unique identifier for this sub-task.",
                    maxLength: 64,
                    minLength: 1,
                    type: "string",
                  },
                  prompt: {
                    description:
                      "Self-contained instructions for what this sub-agent should investigate and return.",
                    maxLength: 8_000,
                    minLength: 1,
                    type: "string",
                  },
                  role: {
                    description:
                      "Short role label shown in live status (e.g. 'Security Reviewer', 'UI Inspector').",
                    maxLength: 80,
                    minLength: 1,
                    type: "string",
                  },
                },
                required: ["id", "role", "prompt"],
                type: "object",
              },
              maxItems: SUBAGENT_MAX_PARALLEL_TASKS,
              minItems: 1,
              type: "array",
            },
          },
          required: ["tasks"],
          type: "object",
        },
        name: "agent.spawn_parallel",
      },
      deriveResultClassification: (record) =>
        record.classification ?? resolveClassification(),
      effectClass: "read",
      isEligible: () => true,
      label: "Running parallel agents…",
      maxResultBytes,
      name: "agent.spawn_parallel",
      async execute(args, signal): Promise<TrustedChatToolResultV1> {
        const parentClassification = resolveClassification();
        try {
          const tasks = parseTaskArguments(args);
          const batch = await orchestrator.runParallel(tasks, {
            ...(onProgress ? { onProgress } : {}),
            parentClassification,
            ...(signal ? { signal } : {}),
          });

          const header = `Completed ${batch.succeededCount}/${batch.results.length} parallel sub-agents in ${formatDuration(batch.totalElapsedMs)}.`;
          const sections = batch.results.map((result, index) => {
            const statusLabel =
              result.status === "completed"
                ? `OK · ${formatDuration(result.elapsedMs)}`
                : `${result.status.toUpperCase()} · ${formatDuration(result.elapsedMs)}`;
            const body =
              result.status === "completed"
                ? result.summary || "(no output)"
                : `Error: ${result.error ?? "Sub-agent did not complete."}`;
            return `### [${index + 1}] ${result.role} (${result.id}) — ${statusLabel}\n${body}`;
          });

          const content = truncateUtf8(
            [header, "", ...sections].join("\n"),
            maxResultBytes - 64,
          );

          return {
            classification: batch.highestClassification,
            content,
            status: batch.succeededCount > 0 ? "success" : "error",
          };
        } catch (error) {
          const message =
            error instanceof Error && error.message
              ? error.message
              : "Parallel sub-agent run failed.";
          return {
            classification: parentClassification,
            content: message.slice(0, 1_500),
            status: "error",
          };
        }
      },
    },
  ];
}

/* ---------------------------------------------------------------------- */
/* Validation & formatting helpers                                         */
/* ---------------------------------------------------------------------- */

function parseTaskArguments(args: JsonObject): SubagentTaskInputV1[] {
  const rawTasks = args.tasks;
  if (!Array.isArray(rawTasks) || rawTasks.length === 0) {
    throw new TypeError("Tool argument tasks must be a non-empty array.");
  }
  if (rawTasks.length > SUBAGENT_MAX_PARALLEL_TASKS) {
    throw new TypeError(
      `At most ${SUBAGENT_MAX_PARALLEL_TASKS} parallel sub-agent tasks are allowed.`,
    );
  }

  return rawTasks.map((item, idx) => {
    if (typeof item !== "object" || item === null || Array.isArray(item)) {
      throw new TypeError(`Task at index ${idx} must be an object.`);
    }
    const record = item as Record<string, unknown>;
    const id = requireString(record.id, `tasks[${idx}].id`, 64);
    const role = requireString(record.role, `tasks[${idx}].role`, 80);
    const prompt = requireString(record.prompt, `tasks[${idx}].prompt`, 8_000);

    let focusPaths: string[] | undefined;
    if (record.focusPaths !== undefined) {
      if (
        !Array.isArray(record.focusPaths) ||
        record.focusPaths.length > 20 ||
        record.focusPaths.some(
          (p) => typeof p !== "string" || !p.trim() || p.length > 300,
        )
      ) {
        throw new TypeError(`tasks[${idx}].focusPaths is invalid.`);
      }
      focusPaths = record.focusPaths.map((p) => (p as string).trim());
    }

    return {
      ...(focusPaths?.length ? { focusPaths } : {}),
      id,
      prompt,
      role,
    };
  });
}

function requireString(
  value: unknown,
  name: string,
  maxLength: number,
): string {
  if (typeof value !== "string" || !value.trim() || value.length > maxLength) {
    throw new TypeError(`Tool argument ${name} is invalid.`);
  }
  return value.trim();
}

function formatDuration(ms: number): string {
  if (ms < 1_000) return `${ms}ms`;
  return `${(ms / 1_000).toFixed(1)}s`;
}

function truncateUtf8(text: string, maxBytes: number): string {
  const limit = Math.max(256, maxBytes);
  if (Buffer.byteLength(text, "utf8") <= limit) return text;
  let end = Math.min(text.length, limit);
  while (end > 0 && Buffer.byteLength(text.slice(0, end), "utf8") > limit - 4) {
    end -= 64;
  }
  return `${text.slice(0, Math.max(0, end)).trimEnd()}…`;
}
