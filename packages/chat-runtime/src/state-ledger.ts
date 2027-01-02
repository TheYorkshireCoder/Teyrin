/**
 * Deterministic Structured State Ledger for lossless episodic compaction.
 *
 * Replaces lossy prose-only compaction with a pinned, machine-extracted ledger
 * capturing confirmed modified files/artifacts, failed attempts & rejected
 * hypotheses (negative memory so agents never repeat dead ends), genuinely
 * verified checks (reusing verification-reducer.ts so non-verification shell
 * probes like `git status` never count and subsequent edits invalidate prior
 * checks), and active plan progress across long coding, research, and business
 * runs.
 */
import type { RoundTranscript } from "./chat-loop-types.js";
import {
  CODING_EDIT_TOOL_NAMES_V1,
  classifyCodingToolCallV1,
} from "./verification-reducer.js";

export interface RejectedHypothesisV1 {
  readonly attempt: string;
  readonly reason: string;
  readonly round: number;
}

export interface StructuredPlanStepV1 {
  readonly status: string;
  readonly title: string;
}

export interface StructuredStateLedgerV1 {
  readonly version: 1;
  readonly throughRound: number;
  readonly modifiedTargets: readonly string[];
  readonly rejectedHypotheses: readonly RejectedHypothesisV1[];
  readonly verifiedChecks: readonly string[];
  readonly activePlanSteps: readonly StructuredPlanStepV1[];
}

const MUTATING_TOOLS = new Set<string>([
  ...CODING_EDIT_TOOL_NAMES_V1,
  "workspace.write_file",
  "files.write",
  "files.edit",
  "files.move",
  "files.delete",
  "documents.create",
  "documents.edit",
]);

function safeParseJson(raw: string): Record<string, unknown> | undefined {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

function conciseLine(text: string, maxLen = 180): string {
  const firstMeaningful = text
    .split(/\r?\n/u)
    .map((line) => line.replace(/\s+/gu, " ").trim())
    .find((line) => line.length > 0);
  if (!firstMeaningful) return "";
  return firstMeaningful.length > maxLen
    ? `${firstMeaningful.slice(0, maxLen - 1)}…`
    : firstMeaningful;
}

function extractMutationTarget(
  args: Record<string, unknown> | undefined,
): string | undefined {
  if (!args) return undefined;
  const target =
    (typeof args["path"] === "string" && args["path"]) ||
    (typeof args["filePath"] === "string" && args["filePath"]) ||
    (typeof args["to"] === "string" && args["to"]) ||
    (typeof args["title"] === "string" && args["title"]) ||
    undefined;
  return target?.trim() ? target.trim().slice(0, 160) : undefined;
}

/**
 * Deterministically extracts a compact, lossless Structured State Ledger from
 * completed rounds about to be folded during mid-loop compaction, optionally
 * merging cumulative state from an earlier ledger.
 */
export function extractStructuredStateLedgerV1(
  rounds: readonly Pick<RoundTranscript, "messages" | "round">[],
  earlier?: StructuredStateLedgerV1,
): StructuredStateLedgerV1 {
  const modifiedSet = new Set<string>(earlier?.modifiedTargets ?? []);
  const verifiedSet = new Set<string>(earlier?.verifiedChecks ?? []);
  const rejected: RejectedHypothesisV1[] = [
    ...(earlier?.rejectedHypotheses ?? []),
  ];
  const rejectedKeys = new Set<string>(
    rejected.map((r) => `${r.attempt}:${r.reason}`.toLowerCase()),
  );
  let activePlanSteps: StructuredPlanStepV1[] = [
    ...(earlier?.activePlanSteps ?? []),
  ];

  const toolCallsById = new Map<
    string,
    {
      readonly args: Record<string, unknown> | undefined;
      readonly argumentsJson: string;
      readonly name: string;
      readonly round: number;
    }
  >();

  for (const roundEntry of rounds) {
    for (const entry of roundEntry.messages) {
      const msg = entry.message;
      for (const block of msg.content) {
        if (block.type === "tool_call") {
          const parsedArgs = safeParseJson(block.argumentsJson);
          toolCallsById.set(block.id, {
            args: parsedArgs,
            argumentsJson: block.argumentsJson,
            name: block.name,
            round: roundEntry.round,
          });
          if (block.name === "plan.update" && parsedArgs) {
            const rawSteps = parsedArgs["steps"];
            if (Array.isArray(rawSteps)) {
              const parsed = rawSteps
                .slice(0, 12)
                .map((step): StructuredPlanStepV1 | undefined => {
                  if (
                    !step ||
                    typeof step !== "object" ||
                    Array.isArray(step)
                  ) {
                    return undefined;
                  }
                  const rec = step as Record<string, unknown>;
                  const title =
                    typeof rec["title"] === "string" ? rec["title"].trim() : "";
                  const status =
                    typeof rec["status"] === "string"
                      ? rec["status"].trim()
                      : "pending";
                  return title ? { status, title } : undefined;
                })
                .filter((s): s is StructuredPlanStepV1 => Boolean(s));
              if (parsed.length > 0) activePlanSteps = parsed;
            }
          }
        } else if (block.type === "tool_result") {
          const call = toolCallsById.get(block.toolCallId);
          if (!call) continue;
          const summary = conciseLine(block.content, 160);
          if (block.status === "error") {
            const targetHint =
              (typeof call.args?.["path"] === "string" && call.args["path"]) ||
              (typeof call.args?.["command"] === "string" &&
                call.args["command"].slice(0, 80)) ||
              call.name;
            const attempt = `${call.name}(${targetHint})`.slice(0, 120);
            const reason = summary || "Tool call failed";
            const key = `${attempt}:${reason}`.toLowerCase();
            if (!rejectedKeys.has(key) && rejected.length < 16) {
              rejectedKeys.add(key);
              rejected.push({
                attempt,
                reason,
                round: call.round,
              });
            }
            continue;
          }

          // Confirmed success only: record mutations & invalidate stale verified checks
          const classified = classifyCodingToolCallV1({
            argumentsJson: call.argumentsJson,
            ...(call.args ? { argumentsValue: call.args } : {}),
            toolName: call.name,
          });
          if (MUTATING_TOOLS.has(call.name) || classified.kind === "edit") {
            const target = extractMutationTarget(call.args);
            if (target) {
              modifiedSet.add(target);
            }
            // A subsequent confirmed edit invalidates earlier verification passes.
            verifiedSet.clear();
          } else if (classified.kind === "verification") {
            const label =
              typeof call.args?.["command"] === "string" &&
              call.args["command"].trim()
                ? call.args["command"].trim().slice(0, 100)
                : `${call.name}:${classified.check}`;
            if (label) verifiedSet.add(label);
          } else if (classified.kind === "shell_compound") {
            for (const step of classified.actions) {
              if (step.kind === "edit") {
                verifiedSet.clear();
              } else if (step.kind === "verification") {
                const label = (step.command || `${call.name}:${step.check}`)
                  .trim()
                  .slice(0, 100);
                if (label) verifiedSet.add(label);
              }
            }
          }
        }
      }
    }
  }

  return {
    activePlanSteps,
    modifiedTargets: [...modifiedSet].slice(0, 40),
    rejectedHypotheses: rejected.slice(0, 16),
    throughRound: rounds.at(-1)?.round ?? earlier?.throughRound ?? 0,
    verifiedChecks: [...verifiedSet].slice(0, 16),
    version: 1,
  };
}

/**
 * Parses an earlier pinned Structured State Ledger from compacted summary text
 * so consecutive compactions retain cumulative state losslessly.
 */
export function parseStructuredStateLedgerFromTextV1(
  text: string | undefined,
): StructuredStateLedgerV1 | undefined {
  if (!text) return undefined;
  const match =
    /## Structured State Ledger \(Pinned Across Compaction\)\s*```json\s*([\s\S]*?)```/u.exec(
      text,
    );
  if (!match?.[1]) return undefined;
  const parsed = safeParseJson(match[1]);
  if (!parsed) return undefined;
  const modifiedTargets = Array.isArray(parsed["modified_targets"])
    ? parsed["modified_targets"].filter(
        (x): x is string => typeof x === "string",
      )
    : [];
  const verifiedChecks = Array.isArray(parsed["verified_checks"])
    ? parsed["verified_checks"].filter(
        (x): x is string => typeof x === "string",
      )
    : [];
  const rejectedHypotheses: RejectedHypothesisV1[] = Array.isArray(
    parsed["rejected_hypotheses"],
  )
    ? parsed["rejected_hypotheses"]
        .filter(
          (x): x is Record<string, unknown> =>
            Boolean(x) && typeof x === "object" && !Array.isArray(x),
        )
        .map((r) => ({
          attempt: typeof r["attempt"] === "string" ? r["attempt"] : "",
          reason: typeof r["reason"] === "string" ? r["reason"] : "",
          round: typeof r["round"] === "number" ? r["round"] : 0,
        }))
        .filter((r) => r.attempt.length > 0)
    : [];
  const activePlanSteps: StructuredPlanStepV1[] = Array.isArray(
    parsed["plan_steps"],
  )
    ? parsed["plan_steps"]
        .filter(
          (x): x is Record<string, unknown> =>
            Boolean(x) && typeof x === "object" && !Array.isArray(x),
        )
        .map((s) => ({
          status: typeof s["status"] === "string" ? s["status"] : "pending",
          title: typeof s["title"] === "string" ? s["title"] : "",
        }))
        .filter((s) => s.title.length > 0)
    : [];
  return {
    activePlanSteps,
    modifiedTargets,
    rejectedHypotheses,
    throughRound:
      typeof parsed["through_round"] === "number" ? parsed["through_round"] : 0,
    verifiedChecks,
    version: 1,
  };
}

/**
 * Formats a Structured State Ledger as a compact pinned JSON section appended
 * to compacted context so key files, verified checks, active plan steps, and
 * negative memory survive any number of compaction rounds.
 */
export function formatStructuredStateLedgerV1(
  ledger: StructuredStateLedgerV1,
): string {
  const hasContent =
    ledger.modifiedTargets.length > 0 ||
    ledger.rejectedHypotheses.length > 0 ||
    ledger.verifiedChecks.length > 0 ||
    ledger.activePlanSteps.length > 0;
  if (!hasContent) return "";
  const compact = {
    through_round: ledger.throughRound,
    ...(ledger.modifiedTargets.length > 0
      ? { modified_targets: ledger.modifiedTargets }
      : {}),
    ...(ledger.verifiedChecks.length > 0
      ? { verified_checks: ledger.verifiedChecks }
      : {}),
    ...(ledger.rejectedHypotheses.length > 0
      ? { rejected_hypotheses: ledger.rejectedHypotheses }
      : {}),
    ...(ledger.activePlanSteps.length > 0
      ? { plan_steps: ledger.activePlanSteps }
      : {}),
  };
  return [
    "## Structured State Ledger (Pinned Across Compaction)",
    "```json",
    JSON.stringify(compact, null, 2),
    "```",
  ].join("\n");
}
