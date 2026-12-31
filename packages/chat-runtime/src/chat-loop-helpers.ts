import { createHash } from "node:crypto";

import {
  MODEL_IMAGE_URL_MAX_LENGTH,
  MODEL_TOOL_PROTOCOL_LIMITS,
  MODEL_TOOL_RESULT_MAX_IMAGES,
  assertChatLoopRouteIdentityV1,
  type AuthenticatedControlPlaneSessionV2,
  type CanonicalMessage,
  type ChatLoopBudgetSnapshotV1,
  type ChatLoopConversationAnchorV1,
  type ChatLoopEventV1,
  type ChatLoopLimitsV1,
  type ChatLoopMetricsV1,
  type ChatLoopRouteIdentityV1,
  type ChatRunArtifactLocatorV1,
  type ChatRunAttemptStatusV1,
  type ChatRunLeaseStatusV1,
  type ChatRunRecordV1,
  type ConversationProjectionMessage,
  type DataClassification,
  type ImageContentBlock,
  type JsonObject,
  type ModelAssistantContentBlock,
  type ModelCompletedEvent,
  type ModelEvent,
  type ModelToolCallContentBlock,
  type ModelToolDefinition,
  type ModelUsage,
  type SourceCitation,
  type ThinkingContentBlock,
} from "@teyrin/contracts";
import type { FounderStateRepository } from "@teyrin/founder-state";
import { stableJson, type LocalStateTransaction } from "@teyrin/local-state";

import {
  CLASSIFICATION_ORDER,
  IMAGE_TOKEN_ESTIMATE,
  MID_LOOP_PRUNE_TOOL_ARGS_CHARS,
  MID_LOOP_PRUNE_TOOL_OUTPUT_CHARS,
  ChatLoopCancelledError,
  ChatLoopFailureError,
  type BoundedChatLoopRouteV1,
  type ChatLoopAppendInputV1,
  type ChatLoopRunUsageV1,
  type CitationMarkerInspection,
  type LoopRunContext,
  type MessageWithClassification,
  type ParentChatExecutionV1,
  type PreparedDispatch,
  type RoundTranscript,
} from "./chat-loop-types.js";
import {
  CODING_EDIT_TOOL_NAMES_V1,
  classifyCodingToolCallV1,
} from "./verification-reducer.js";

export function scopeCacheKey(
  scope: AuthenticatedControlPlaneSessionV2["scope"],
): string {
  return `${scope.tenantId}\0${scope.userId}\0${scope.workspaceId}`;
}

export function runCacheKey(
  scope: AuthenticatedControlPlaneSessionV2["scope"],
  runId: string,
): string {
  return `${scopeCacheKey(scope)}\0${runId}`;
}

export function conversationCacheKey(
  scope: AuthenticatedControlPlaneSessionV2["scope"],
  conversationId: string,
): string {
  return `${scopeCacheKey(scope)}\0${conversationId}`;
}

export function normaliseRunIds(
  ids: readonly string[] | undefined,
): readonly string[] {
  const actual = ids ?? [];
  if (!Array.isArray(actual)) {
    throw new TypeError("Chat loop index is invalid.");
  }
  for (const id of actual) {
    assertSafeIdentifier(id, "Chat loop index entry");
  }
  return [...actual];
}

export function callIdsInEvent(event: ChatLoopEventV1): readonly string[] {
  if (event.payload.kind !== "round.response_recorded") return [];
  const ids: string[] = [];
  for (const block of event.payload.completion.content) {
    if (block.type === "tool_call") ids.push(block.id);
  }
  return ids;
}

const PRESERVED_TOOL_ARG_KEYS = new Set([
  "path",
  "filePath",
  "file",
  "targetPath",
  "destination",
  "source",
  "command",
  "cwd",
  "query",
  "pattern",
  "glob",
  "url",
  "startLine",
  "endLine",
  "line",
  "offset",
  "limit",
  "mode",
  "encoding",
  "overwrite",
  "append",
  "create",
  "title",
  "name",
  "key",
  "action",
]);

function pruneLargeToolArgumentsJson(
  argumentsJson: string,
  round: number | undefined,
): string {
  const roundLabel = round !== undefined ? `round ${round}` : "earlier history";
  const omissionNote = `[omitted from ${roundLabel} (${argumentsJson.length} chars); re-read file if needed]`;
  try {
    const parsed: unknown = JSON.parse(argumentsJson);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const compact: Record<string, unknown> = {};
      const metadata: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(
        parsed as Record<string, unknown>,
      )) {
        if (typeof value === "string") {
          if (value.length > 240) {
            compact[key] =
              `[omitted from ${roundLabel} (${value.length} chars); re-read if needed]`;
          } else {
            compact[key] = value;
            if (PRESERVED_TOOL_ARG_KEYS.has(key)) metadata[key] = value;
          }
        } else if (
          typeof value === "number" ||
          typeof value === "boolean" ||
          value === null
        ) {
          compact[key] = value;
          if (PRESERVED_TOOL_ARG_KEYS.has(key)) metadata[key] = value;
        } else if (Array.isArray(value)) {
          compact[key] =
            `[omitted array (${value.length} items) from ${roundLabel}]`;
        } else {
          compact[key] = `[omitted object from ${roundLabel}]`;
        }
      }
      const serialised = JSON.stringify(compact);
      if (serialised.length <= MID_LOOP_PRUNE_TOOL_ARGS_CHARS * 2) {
        return serialised;
      }
      return JSON.stringify({
        ...metadata,
        _pruned: true,
        originalChars: argumentsJson.length,
        note: omissionNote,
      });
    }
  } catch {
    // Fall through to compact valid JSON stub.
  }
  return JSON.stringify({
    _pruned: true,
    originalChars: argumentsJson.length,
    note: omissionNote,
  });
}

export function pruneLargeToolResultMessage(
  entry: MessageWithClassification,
  round: number | undefined,
): MessageWithClassification {
  if (entry.message.role === "assistant") {
    let changed = false;
    const content = entry.message.content.map((block) => {
      if (
        block.type === "tool_call" &&
        block.argumentsJson.length > MID_LOOP_PRUNE_TOOL_ARGS_CHARS
      ) {
        changed = true;
        return {
          ...block,
          argumentsJson: pruneLargeToolArgumentsJson(
            block.argumentsJson,
            round,
          ),
        };
      }
      if (block.type === "thinking" && block.thinking.length > 600) {
        changed = true;
        return {
          ...block,
          thinking: `[Pruned reasoning from ${round !== undefined ? `round ${round}` : "earlier history"} (${block.thinking.length} chars).]`,
        };
      }
      return block;
    });
    if (!changed) return entry;
    return {
      classification: entry.classification,
      message: {
        ...entry.message,
        content,
      },
    };
  }
  if (entry.message.role !== "tool") return entry;
  let changed = false;
  const content = entry.message.content.map((block) => {
    if (
      block.type === "tool_result" &&
      block.content.length > MID_LOOP_PRUNE_TOOL_OUTPUT_CHARS
    ) {
      changed = true;
      const prefix =
        round !== undefined
          ? `Pruned tool output from round ${round}`
          : "Pruned historical tool output";
      const compactHead = block.content
        .slice(0, 220)
        .replace(/[\r\n\t]+/gu, " ")
        .replace(/\s{2,}/gu, " ")
        .trim();
      const previewNote = compactHead ? ` Head preview: "${compactHead}…"` : "";
      return {
        content: `[${prefix}: tool=${block.name}, status=${block.status}, originalChars=${block.content.length}. Omitted remaining output to save context space; do not re-read unless you specifically need an omitted line range.${previewNote}]`,
        name: block.name,
        status: block.status,
        toolCallId: block.toolCallId,
        truncated: true,
        type: "tool_result" as const,
      };
    }
    return block;
  });
  if (!changed) return entry;
  return {
    classification: entry.classification,
    message: {
      ...entry.message,
      content,
    },
  };
}

export interface DeterministicRoundSummaryOptionsV1 {
  readonly inspectedFiles?: readonly string[];
  readonly ownerPrompt?: string;
  readonly unresolvedFailures?: readonly string[];
}

const OWNER_CONSTRAINT_RE =
  /\b(?:do\s+not|don['’]?t|must\s+not|never|without|only\s+(?:touch|edit|modify|change)|keep\s+.*\bintact|preserve)\b/iu;

const FAILING_ASSERTION_PATTERNS: readonly RegExp[] = [
  /\berror\s+TS\d+\b/u,
  /\b(?:AssertionError|TypeError|SyntaxError|ReferenceError|RangeError):/u,
  /^\s*not ok\s+\d+/iu,
  /^\s*FAIL\s+\S+/u,
  /^\s*(?:Expected|Received|Actual)\b/u,
  /[✖×]/u,
];

/** Extracts explicit negative and scope constraints from the owner prompt for compaction survival. */
export function extractOwnerConstraintsV1(prompt: string): readonly string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const rawPart of prompt.split(/[.!?\n;]+/u)) {
    const cleaned = redactToolContent(rawPart.replace(/\s+/gu, " ").trim());
    if (cleaned.length < 8 || !OWNER_CONSTRAINT_RE.test(cleaned)) continue;
    const bounded =
      cleaned.length > 160 ? `${cleaned.slice(0, 159).trimEnd()}…` : cleaned;
    const key = bounded.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(bounded);
    if (out.length >= 8) break;
  }
  return out;
}

/** Normalises the most specific failing assertion or compiler diagnostic line into a stable signature. */
export function extractFailingAssertionSignatureV1(
  toolName: string,
  content: string,
): { readonly signature: string; readonly summary: string } | undefined {
  const lines = content.split(/\r?\n/u);
  let matchedLine: string | undefined;
  for (const pattern of FAILING_ASSERTION_PATTERNS) {
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line || !pattern.test(line)) continue;
      matchedLine = line;
      break;
    }
    if (matchedLine) break;
  }
  if (!matchedLine) return undefined;
  const redacted = redactToolContent(matchedLine.replace(/\s+/gu, " ").trim());
  const normalized = redacted
    .replace(/\b\d+(?:\.\d+)?\s*(?:ms|s)\b/giu, "<t>")
    .replace(/:\d+:\d+\b/gu, ":<l>:<c>")
    .replace(/\/(?:private\/)?(?:tmp|var\/folders)\/[^\s"')]+/gu, "<tmp>")
    .toLowerCase();
  const signature = sha256(`${toolName}:${normalized}`).slice(0, 16);
  const summary =
    redacted.length > 160 ? `${redacted.slice(0, 159).trimEnd()}…` : redacted;
  return { signature, summary };
}

export function buildDeterministicRoundSummary(
  rounds: readonly RoundTranscript[],
  existingSummary?: string,
  options?: DeterministicRoundSummaryOptionsV1,
): string {
  const modifiedFiles = new Set<string>();
  const inspectedReadFiles = new Set<string>(options?.inspectedFiles ?? []);
  const verificationChecks = new Set<string>();
  const errorsAndBlockers: string[] = [];
  const lines: string[] = [];

  for (const roundEntry of rounds) {
    const actions: string[] = [];
    const noteParts: string[] = [];
    for (const item of roundEntry.messages) {
      for (const block of item.message.content) {
        if (block.type === "tool_call") {
          let hint = "";
          try {
            const parsed: unknown = JSON.parse(block.argumentsJson);
            if (
              parsed &&
              typeof parsed === "object" &&
              !Array.isArray(parsed)
            ) {
              const record = parsed as Record<string, unknown>;
              const target =
                record["path"] ??
                record["filePath"] ??
                record["file"] ??
                record["command"] ??
                record["pattern"] ??
                record["query"] ??
                record["url"];
              if (typeof target === "string" && target.trim().length > 0) {
                const compactTarget = target.trim().slice(0, 90);
                hint = `(${compactTarget})`;
                if (
                  /^(?:code|files)\.(?:edit|replace|write|delete|move|patch|apply_patch)$/u.test(
                    block.name,
                  )
                ) {
                  modifiedFiles.add(compactTarget);
                  inspectedReadFiles.delete(compactTarget);
                } else if (
                  /^(?:code|files)\.(?:read|lookup|stat|symbols|references|definition)$/u.test(
                    block.name,
                  ) &&
                  !modifiedFiles.has(compactTarget)
                ) {
                  inspectedReadFiles.add(compactTarget);
                } else if (
                  block.name === "code.test" ||
                  block.name === "code.diagnostics" ||
                  (block.name === "code.run" &&
                    /\b(?:test|typecheck|lint|build|check|pytest|cargo|go\s+test|tsc)\b/iu.test(
                      compactTarget,
                    ))
                ) {
                  verificationChecks.add(`${block.name}:${compactTarget}`);
                }
              }
            }
          } catch {
            // Keep bare tool name.
          }
          actions.push(`${block.name}${hint}`);
        } else if (block.type === "tool_result" && block.status === "error") {
          actions.push(`[error:${block.name}]`);
          const snippet = block.content
            .replace(/\s+/gu, " ")
            .trim()
            .slice(0, 120);
          errorsAndBlockers.push(
            `R${roundEntry.round} ${block.name}: ${snippet || "failed"}`,
          );
        } else if (
          item.message.role === "assistant" &&
          block.type === "text" &&
          block.text.trim().length > 0
        ) {
          noteParts.push(block.text.replace(/\s+/gu, " ").trim().slice(0, 140));
        }
      }
    }
    const actionText =
      actions.length > 0 ? actions.join(", ") : "assistant turn";
    const noteText = noteParts.length > 0 ? ` — ${noteParts.join(" ")}` : "";
    lines.push(`- Round ${roundEntry.round}: ${actionText}${noteText}`);
  }

  for (const modified of modifiedFiles) {
    inspectedReadFiles.delete(modified);
  }

  const sections: string[] = [];
  if (
    options?.ownerPrompt &&
    options.ownerPrompt.trim().length > 0 &&
    !(existingSummary && existingSummary.includes("Owner Goal:"))
  ) {
    const firstParagraph =
      options.ownerPrompt
        .trim()
        .split(/\n{2,}/u)[0]
        ?.replace(/\s+/gu, " ")
        .trim() ?? "";
    if (firstParagraph) {
      const goalText =
        firstParagraph.length > 280
          ? `${firstParagraph.slice(0, 279).trimEnd()}…`
          : firstParagraph;
      sections.push(`Owner Goal:\n${goalText}`);
    }
    const constraints = extractOwnerConstraintsV1(options.ownerPrompt);
    if (constraints.length > 0) {
      sections.push(
        `Preserved Constraints:\n${constraints.map((c) => `- ${c}`).join("\n")}`,
      );
    }
  }
  if (existingSummary && existingSummary.trim().length > 0) {
    sections.push(existingSummary.trim().slice(0, 4_000));
  }
  if (modifiedFiles.size > 0) {
    sections.push(
      `Modified Files:\n${[...modifiedFiles]
        .slice(0, 40)
        .map((f) => `- ${f}`)
        .join("\n")}`,
    );
  }
  if (inspectedReadFiles.size > 0) {
    sections.push(
      `Inspected (Unchanged):\n${[...inspectedReadFiles]
        .slice(0, 20)
        .map((f) => `- ${f}`)
        .join("\n")}`,
    );
  }
  if (verificationChecks.size > 0) {
    sections.push(
      `Verification & Checks:\n${[...verificationChecks]
        .slice(0, 20)
        .map((c) => `- ${c}`)
        .join("\n")}`,
    );
  }
  if (options?.unresolvedFailures && options.unresolvedFailures.length > 0) {
    sections.push(
      `Unresolved Verification Failures:\n${options.unresolvedFailures
        .slice(0, 10)
        .map((entry) => `- ${entry.replace(/\s+/gu, " ").trim().slice(0, 180)}`)
        .join("\n")}`,
    );
  }
  if (errorsAndBlockers.length > 0) {
    sections.push(
      `Errors & Blockers:\n${errorsAndBlockers
        .slice(-15)
        .map((e) => `- ${e}`)
        .join("\n")}`,
    );
  }
  sections.push(`Round Log:\n${lines.join("\n")}`);
  return redactToolContent(sections.join("\n\n")).slice(0, 12_000);
}

export function formatRoundsForCompaction(
  rounds: readonly RoundTranscript[],
): string {
  const parts: string[] = [];
  for (const roundEntry of rounds) {
    const lines: string[] = [`Round ${roundEntry.round}:`];
    for (const item of roundEntry.messages) {
      for (const block of item.message.content) {
        if (block.type === "text" && block.text.trim().length > 0) {
          lines.push(
            `[${item.message.role}] ${redactToolContent(block.text).slice(0, 1_500)}`,
          );
        } else if (block.type === "tool_call") {
          lines.push(
            `[tool_call ${block.name}] ${redactToolContent(block.argumentsJson).slice(0, 500)}`,
          );
        } else if (block.type === "tool_result") {
          lines.push(
            `[tool_result ${block.name} status=${block.status} chars=${block.content.length}] ${redactToolContent(block.content).slice(0, 1_000)}`,
          );
        }
      }
    }
    parts.push(lines.join("\n"));
  }
  return parts.join("\n\n").slice(0, 48_000);
}

export function sameAppendInput(
  event: ChatLoopEventV1,
  input: ChatLoopAppendInputV1,
): boolean {
  return (
    stableJson({
      budget: event.budget,
      conversationId: event.conversationId,
      occurredAt: event.occurredAt,
      payload: event.payload,
      round: event.round,
      runId: event.runId,
      scope: event.scope,
      state: event.state,
      taskId: event.taskId,
      type: event.type,
    }) ===
    stableJson({
      budget: input.budget,
      conversationId: input.conversationId,
      occurredAt: input.occurredAt,
      payload: input.payload,
      round: input.round,
      runId: input.runId,
      scope: input.scope,
      state: input.state,
      taskId: input.taskId,
      type: input.type,
    })
  );
}

export function anchorForProjection(
  conversationId: string,
  entry: ConversationProjectionMessage,
): ChatLoopConversationAnchorV1 {
  return {
    conversationId,
    eventHash: entry.eventHash,
    eventId: entry.eventId,
    messageDigest: sha256(stableJson(entry.message)),
    sequence: entry.sequence,
  };
}

export function isAnchorActive(
  anchor: ChatLoopConversationAnchorV1,
  entry: ConversationProjectionMessage | undefined,
): boolean {
  return Boolean(
    entry &&
    entry.eventHash === anchor.eventHash &&
    entry.eventId === anchor.eventId &&
    entry.sequence === anchor.sequence &&
    sha256(stableJson(entry.message)) === anchor.messageDigest,
  );
}

export function completionAnchor(
  events: readonly ChatLoopEventV1[],
): ChatLoopConversationAnchorV1 | undefined {
  const completed = events.find(
    (event) => event.payload.kind === "run.completed",
  );
  return completed?.payload.kind === "run.completed"
    ? completed.payload.assistantAnchor
    : undefined;
}

export function isCompletedRun(events: readonly ChatLoopEventV1[]): boolean {
  return events.at(-1)?.type === "run.completed";
}

export function isTerminalRun(event: ChatLoopEventV1 | undefined): boolean {
  return (
    event?.type === "run.completed" ||
    event?.type === "run.failed" ||
    event?.type === "run.cancelled"
  );
}

export function completedRoundTranscripts(
  events: readonly ChatLoopEventV1[],
): readonly RoundTranscript[] {
  const rounds: RoundTranscript[] = [];
  let assistant: ChatLoopEventV1 | undefined;
  let callIds: readonly string[] = [];
  const results = new Map<string, MessageWithClassification>();
  for (const event of events) {
    if (event.payload.kind === "round.response_recorded") {
      assistant = event;
      callIds = [];
      results.clear();
      continue;
    }
    if (event.payload.kind === "tool.batch.proposed" && assistant) {
      callIds = event.payload.callIds;
      continue;
    }
    if (
      (event.payload.kind === "tool.completed" ||
        event.payload.kind === "tool.failed") &&
      assistant &&
      callIds.length > 0
    ) {
      const block = event.payload.result.content[0];
      const callId =
        block?.type === "tool_result" ? block.toolCallId : undefined;
      if (callId) {
        results.set(callId, {
          classification: event.payload.resultClassification,
          message: event.payload.result,
        });
      }
      if (callIds.every((id) => results.has(id))) {
        const response = assistant.payload;
        if (response.kind !== "round.response_recorded") {
          throw new TypeError("Chat loop response transcript is invalid.");
        }
        rounds.push({
          budget: event.budget,
          messages: [
            {
              classification: response.responseClassification,
              message: response.completion,
            },
            ...callIds.map((id) => {
              const result = results.get(id);
              if (!result)
                throw new TypeError(
                  "Chat loop result transcript is incomplete.",
                );
              return result;
            }),
          ],
          round: event.round,
        });
        assistant = undefined;
        callIds = [];
        results.clear();
      }
    }
  }
  return rounds;
}

export function normaliseRoute(
  resolved: BoundedChatLoopRouteV1,
): BoundedChatLoopRouteV1 {
  for (const key of [
    "identityDigest",
    "model",
    "profileId",
    "provider",
    "reason",
  ] as const) {
    if (
      typeof resolved[key] !== "string" ||
      resolved[key].trim().length === 0
    ) {
      throw new ChatLoopFailureError(
        "route_invalid",
        "The main-owned model route is invalid.",
      );
    }
  }
  return resolved;
}

export function identityForRoute(
  route: BoundedChatLoopRouteV1,
): ChatLoopRouteIdentityV1 {
  if (!/^[a-f0-9]{64}$/i.test(route.identityDigest)) {
    throw new ChatLoopFailureError(
      "route_invalid",
      "The main-owned model route identity is invalid.",
    );
  }
  const identity = {
    digest: route.identityDigest,
    model: route.model,
    profileId: route.profileId,
    provider: route.provider,
  };
  assertChatLoopRouteIdentityV1(identity);
  return identity;
}

export function assistantMessageForCompletion(
  runId: string,
  round: number,
  completion: ModelCompletedEvent,
  streamedThinking?: ThinkingContentBlock,
): CanonicalMessage {
  const hasThinking = completion.content.some(
    (block) => block.type === "thinking",
  );
  const content: readonly ModelAssistantContentBlock[] =
    !hasThinking && streamedThinking
      ? [streamedThinking, ...completion.content]
      : completion.content;
  return {
    content,
    id: `assistant_${sha256(`${runId}:${round}:response`).slice(0, 32)}`,
    role: "assistant",
    sourceTrust: "external",
  };
}

export function textFromAssistant(message: CanonicalMessage): string {
  return message.content
    .filter(
      (block): block is { readonly text: string; readonly type: "text" } =>
        block.type === "text",
    )
    .map((block) => block.text)
    .join("");
}

export function inspectCitationMarkers(
  text: string,
  citations: readonly SourceCitation[],
): CitationMarkerInspection {
  const bySourceId = new Map(
    citations.map((citation) => [citation.sourceId, citation]),
  );
  const usedIds: string[] = [];
  const invalid: string[] = [];
  const markerPattern = /\[\[cite:([^\]]*)\]\]/gu;
  for (const match of text.matchAll(markerPattern)) {
    const raw = match[1] ?? "";
    const sourceId = raw.trim();
    if (
      !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(sourceId) ||
      !bySourceId.has(sourceId)
    ) {
      invalid.push(raw);
      continue;
    }
    if (!usedIds.includes(sourceId)) usedIds.push(sourceId);
  }
  return {
    citations: usedIds.flatMap((sourceId) => {
      const citation = bySourceId.get(sourceId);
      return citation ? [citation] : [];
    }),
    invalid,
  };
}

export function normalizeKnownCitationUrls(
  text: string,
  citations: readonly SourceCitation[],
): string {
  // OpenAI-compatible providers occasionally compress several source keys
  // into one marker (for example `[[cite:source_a, source_b]]`) even though
  // the synthesis contract describes one key per marker. Separate marker
  // keys here; unknown material remains invalid and is handled by the single
  // bounded repair pass below.
  let normalized = normalizeCitationMarkers(text);
  for (const citation of citations) {
    const marker = "[[cite:" + citation.sourceId + "]]";
    const escapedLocator = escapeRegExp(citation.locator);
    const markdownLink = new RegExp(
      "\\[([^\\]\\n]{1,500})\\]\\(" + escapedLocator + "\\)",
      "gu",
    );
    normalized = normalized.replace(markdownLink, (match) =>
      match.includes(marker) ? match : match + " " + marker,
    );
    const plainUrl = new RegExp(
      "(?<![A-Za-z0-9_])" + escapedLocator + "(?![A-Za-z0-9_])",
      "gu",
    );
    normalized = normalized.replace(
      plainUrl,
      (match: string, offset: number, whole: string) => {
        const before = whole.slice(0, offset);
        const after = whole.slice(offset + match.length);
        const isMarkedMarkdownLink =
          before.endsWith("](") &&
          after.startsWith(")") &&
          after.slice(1).trimStart().startsWith(marker);
        return after.startsWith(marker) || isMarkedMarkdownLink
          ? match
          : match + " " + marker;
      },
    );
  }
  return normalized;
}

export function normalizeCitationMarkers(text: string): string {
  const markerPattern = /\[\[cite:([^\]]*)\]\]/gu;
  return text.replace(markerPattern, (marker, raw: string) => {
    const ids = raw
      .split(/[,\s]+/u)
      .map((value) => value.trim())
      .filter(Boolean);
    if (ids.length === 0) return marker;
    return ids.map((sourceId) => `[[cite:${sourceId}]]`).join(" ");
  });
}

function escapeRegExp(value: string): string {
  return value.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&");
}

export function stripUnknownCitationMarkers(
  text: string,
  citations: readonly SourceCitation[],
): string {
  const allowed = new Map(
    citations.map((citation) => [citation.sourceId, true]),
  );
  return text.replace(/\[\[cite:([^\]]*)\]\]/gu, (_marker, raw: string) => {
    return raw
      .split(/[,\s]+/u)
      .map((value) => value.trim())
      .filter((sourceId) => allowed.has(sourceId))
      .map((sourceId) => `[[cite:${sourceId}]]`)
      .join(" ");
  });
}

export function assistantWithFinalText(
  assistant: CanonicalMessage,
  text: string,
): CanonicalMessage {
  const thinkingBlocks = assistant.content.filter(
    (block) => block.type === "thinking",
  );
  return {
    ...assistant,
    content: [...thinkingBlocks, { text, type: "text" }],
  };
}

export function textChunks(
  text: string,
  maximumCharacters = 256,
): readonly string[] {
  const characters = Array.from(text);
  const chunks: string[] = [];
  for (
    let offset = 0;
    offset < characters.length;
    offset += maximumCharacters
  ) {
    chunks.push(characters.slice(offset, offset + maximumCharacters).join(""));
  }
  return chunks;
}

export function metricsForContext(
  context: LoopRunContext,
  now: Date,
  limits: ChatLoopLimitsV1,
): ChatLoopMetricsV1 {
  return {
    modelRounds: context.budget.modelRounds,
    toolExecutionDurationMs: Math.min(
      context.toolExecutionDurationMs,
      limits.maxToolCalls * limits.maxWallClockMs,
    ),
    toolRounds: context.toolRounds,
    totalDurationMs: Math.min(
      elapsedSince(context.startedAtEpochMs, now.getTime()),
      limits.maxWallClockMs,
    ),
  };
}

export function metricsForRecoveredEvents(
  events: readonly ChatLoopEventV1[],
  now: Date,
  limits: ChatLoopLimitsV1,
): ChatLoopMetricsV1 {
  const first = events[0];
  const budget = events.at(-1)?.budget ?? emptyBudget();
  return {
    modelRounds: budget.modelRounds,
    toolExecutionDurationMs: totalToolDuration(events),
    toolRounds: completedRoundTranscripts(events).length,
    totalDurationMs: Math.min(
      elapsedSince(
        Date.parse(first?.occurredAt ?? now.toISOString()),
        now.getTime(),
      ),
      limits.maxWallClockMs,
    ),
  };
}

export function totalToolDuration(events: readonly ChatLoopEventV1[]): number {
  return events.reduce((total, event) => {
    if (
      event.payload.kind !== "tool.completed" &&
      event.payload.kind !== "tool.failed"
    ) {
      return total;
    }
    return total + event.payload.durationMs;
  }, 0);
}

export function elapsedSince(startedAt: number, endedAt: number): number {
  if (!Number.isFinite(startedAt) || !Number.isFinite(endedAt)) return 0;
  return Math.max(0, Math.floor(endedAt - startedAt));
}

export function maxClassification(
  left: DataClassification,
  right: DataClassification,
): DataClassification {
  return CLASSIFICATION_ORDER[left] >= CLASSIFICATION_ORDER[right]
    ? left
    : right;
}

export function emptyBudget(): ChatLoopBudgetSnapshotV1 {
  return {
    completionTokens: 0,
    estimatedCostUsdCents: 0,
    modelRounds: 0,
    promptTokens: 0,
    reservedCostUsdCents: 0,
    resultBytes: 0,
    toolCalls: 0,
    totalTokens: 0,
  };
}

export function applyModelUsage(
  budget: ChatLoopBudgetSnapshotV1,
  usage: ModelUsage,
  cost: number,
  limits: ChatLoopLimitsV1,
): ChatLoopBudgetSnapshotV1 {
  if (
    usage.totalTokens !== usage.promptTokens + usage.completionTokens ||
    !Number.isSafeInteger(cost) ||
    cost < 0
  ) {
    throw new ChatLoopFailureError(
      "cost_estimate_invalid",
      "The model usage or cost estimate is invalid.",
    );
  }
  const next: ChatLoopBudgetSnapshotV1 = {
    completionTokens: budget.completionTokens + usage.completionTokens,
    estimatedCostUsdCents: budget.estimatedCostUsdCents + cost,
    modelRounds: budget.modelRounds,
    promptTokens: budget.promptTokens + usage.promptTokens,
    reservedCostUsdCents: 0,
    resultBytes: budget.resultBytes,
    toolCalls: budget.toolCalls,
    totalTokens: budget.totalTokens + usage.totalTokens,
  };
  if (
    next.completionTokens > limits.maxCompletionTokens ||
    next.promptTokens > limits.maxPromptTokens ||
    next.totalTokens > limits.maxTotalTokens ||
    next.estimatedCostUsdCents > limits.maxEstimatedCostUsdCents
  ) {
    throw new ChatLoopFailureError(
      "budget_exceeded",
      "The chat loop reached its provider budget.",
    );
  }
  return next;
}

/**
 * Provider usage is audit data, not a budget authority. Before a completion is
 * persisted or a tool proposal is acted upon, make its charge at least the
 * canonical request/output measurement observed by trusted runtime code.
 */
export function emptyRunUsage(): ChatLoopRunUsageV1 {
  return {
    completionTokens: 0,
    promptTokens: 0,
    totalTokens: 0,
  };
}

export function accumulateRunUsage(
  current: ChatLoopRunUsageV1,
  roundUsage: ModelUsage,
): ChatLoopRunUsageV1 {
  const cacheReadTokens =
    current.cacheReadTokens !== undefined ||
    roundUsage.cacheReadTokens !== undefined
      ? (current.cacheReadTokens ?? 0) + (roundUsage.cacheReadTokens ?? 0)
      : undefined;
  const cacheCreationTokens =
    current.cacheCreationTokens !== undefined ||
    roundUsage.cacheCreationTokens !== undefined
      ? (current.cacheCreationTokens ?? 0) +
        (roundUsage.cacheCreationTokens ?? 0)
      : undefined;
  return {
    ...(cacheCreationTokens !== undefined ? { cacheCreationTokens } : {}),
    ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
    completionTokens: current.completionTokens + roundUsage.completionTokens,
    promptTokens: current.promptTokens + roundUsage.promptTokens,
    totalTokens: current.totalTokens + roundUsage.totalTokens,
  };
}

export function boundedProviderUsage(
  context: LoopRunContext,
  dispatch: PreparedDispatch,
  completion: ModelCompletedEvent,
  limits: ChatLoopLimitsV1,
): ModelUsage {
  const completionTokens = Math.max(
    completion.usage.completionTokens,
    estimateCanonicalTokens(completion.content),
  );
  const promptTokens = Math.max(
    completion.usage.promptTokens,
    dispatch.estimatedPromptTokens,
  );
  const totalTokens = promptTokens + completionTokens;
  if (
    completionTokens > dispatch.maxCompletionTokens ||
    promptTokens > dispatch.maxPromptTokens ||
    context.budget.totalTokens + totalTokens > limits.maxTotalTokens
  ) {
    throw new ChatLoopFailureError(
      "provider_budget_exceeded",
      "Provider response exceeded the issued provider budget.",
    );
  }
  const cacheReadTokens = completion.usage.cacheReadTokens;
  const cacheCreationTokens = completion.usage.cacheCreationTokens;
  return {
    ...(cacheCreationTokens !== undefined ? { cacheCreationTokens } : {}),
    ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
    completionTokens,
    promptTokens,
    totalTokens,
  };
}

export function uniqueClassifications(
  classifications: readonly DataClassification[],
): readonly DataClassification[] {
  return [...new Set(classifications)].sort(
    (left, right) => CLASSIFICATION_ORDER[left] - CLASSIFICATION_ORDER[right],
  );
}

export function uniqueCitations(
  citations: readonly SourceCitation[],
): readonly SourceCitation[] {
  const bySourceId = new Map<string, SourceCitation>();
  for (const citation of citations) {
    assertTrustedCitation(citation);
    if (citation.permissionStatus !== "active") {
      throw new TypeError("Only active citations may enter a chat loop.");
    }
    bySourceId.set(citation.sourceId, citation);
  }
  return [...bySourceId.values()];
}

export function assertTrustedCitation(value: SourceCitation): void {
  if (!value || typeof value !== "object") {
    throw new TypeError("Chat citation is invalid.");
  }
  const candidate = value as unknown as Record<string, unknown>;
  if (
    (candidate.classification !== "public" &&
      candidate.classification !== "internal" &&
      candidate.classification !== "confidential" &&
      candidate.classification !== "restricted") ||
    (candidate.citationClass !== undefined &&
      candidate.citationClass !== "private" &&
      candidate.citationClass !== "search" &&
      candidate.citationClass !== "fetch") ||
    (candidate.permissionStatus !== "active" &&
      candidate.permissionStatus !== "revoked") ||
    typeof candidate.sourceId !== "string" ||
    !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(candidate.sourceId) ||
    typeof candidate.versionId !== "string" ||
    !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(candidate.versionId) ||
    typeof candidate.checksum !== "string" ||
    !/^[a-f0-9]{64}$/i.test(candidate.checksum) ||
    typeof candidate.locator !== "string" ||
    candidate.locator.trim().length === 0 ||
    candidate.locator.length > 4_096 ||
    typeof candidate.title !== "string" ||
    candidate.title.trim().length === 0 ||
    candidate.title.length > 512
  ) {
    throw new TypeError("Chat citation is invalid.");
  }
}

/** The owner's local date and time, so "tomorrow" and "this week" resolve. */
export function localTimeLine(now: Date): string {
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const local = new Intl.DateTimeFormat("en-GB", {
    dateStyle: "full",
    timeStyle: "short",
    timeZone,
  }).format(now);
  return `The person's local date and time is ${local} (${timeZone}).`;
}

export function estimateCanonicalTokens(value: readonly unknown[]): number {
  let images = 0;
  const stripBlock = (block: unknown): unknown => {
    if (!block || typeof block !== "object") return block;
    const candidate = block as Record<string, unknown>;
    if (candidate.type === "image") {
      images += 1;
      return { type: "image" };
    }
    if (candidate.type === "thinking") {
      return {
        thinking:
          typeof candidate.thinking === "string" ? candidate.thinking : "",
        type: "thinking",
      };
    }
    if (candidate.type === "tool_result" && Array.isArray(candidate.images)) {
      images += candidate.images.length;
      const withoutToolImages = { ...candidate };
      delete withoutToolImages.images;
      return withoutToolImages;
    }
    return block;
  };
  const withoutImages = value.map((entry) => {
    const content = (entry as { content?: unknown }).content;
    if (Array.isArray(content)) {
      return {
        ...(entry as object),
        content: content.map(stripBlock),
      };
    }
    return stripBlock(entry);
  });
  return Math.max(
    1,
    Math.ceil(
      Buffer.byteLength(JSON.stringify(withoutImages) ?? "", "utf8") / 4,
    ) +
      images * IMAGE_TOKEN_ESTIMATE,
  );
}

export function normaliseToolImages(
  images: readonly ImageContentBlock[] | undefined,
): readonly ImageContentBlock[] {
  if (!images || images.length === 0) return [];
  const accepted: ImageContentBlock[] = [];
  for (const image of images) {
    if (accepted.length >= MODEL_TOOL_RESULT_MAX_IMAGES) break;
    if (
      !image ||
      typeof image !== "object" ||
      image.type !== "image" ||
      (image.mediaType !== "image/jpeg" &&
        image.mediaType !== "image/png" &&
        image.mediaType !== "image/webp") ||
      typeof image.url !== "string" ||
      image.url.length === 0 ||
      image.url.length > MODEL_IMAGE_URL_MAX_LENGTH
    ) {
      throw new TypeError("Tool result image block is invalid.");
    }
    accepted.push({
      mediaType: image.mediaType,
      type: "image",
      url: image.url,
    });
  }
  return accepted;
}

export function formatImageMetadataNote(
  images: readonly ImageContentBlock[],
): string {
  const details = images
    .map(
      (image) =>
        `${image.mediaType} (${Buffer.byteLength(image.url, "utf8")} bytes)`,
    )
    .join(", ");
  return `[images: count=${images.length}; ${details}]`;
}

export function boundedToolResultWithSuffix(
  content: string,
  suffix: string,
  maximum: number,
): { readonly content: string; readonly truncated: boolean } {
  const suffixBytes = Buffer.byteLength(suffix, "utf8");
  if (suffixBytes >= maximum) {
    return boundedToolResult(suffix, maximum);
  }
  const redacted = redactToolContent(content);
  if (redacted.length === 0) {
    return { content: suffix, truncated: false };
  }
  const separator = "\n";
  const bodyBudget =
    maximum - suffixBytes - Buffer.byteLength(separator, "utf8");
  if (bodyBudget < 1) {
    return { content: suffix, truncated: true };
  }
  const boundedBody = boundedToolResult(redacted, bodyBudget);
  return {
    content: `${boundedBody.content}${separator}${suffix}`,
    truncated: boundedBody.truncated,
  };
}

function truncateUtf8(value: string, maxBytes: number): string {
  if (Buffer.byteLength(value, "utf8") <= maxBytes) return value;
  let end = Math.min(value.length, maxBytes);
  while (end > 0 && Buffer.byteLength(value.slice(0, end), "utf8") > maxBytes) {
    end -= Math.max(1, Math.floor((end - maxBytes / 4) / 2));
  }
  return value.slice(0, Math.max(0, end));
}

function isPlainJsonObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function normaliseMalformedToolCallBlock(
  block: ModelToolCallContentBlock,
): ModelToolCallContentBlock {
  const raw = block.argumentsJson;
  if (typeof raw !== "string") return block;
  if (raw.trim().length === 0) {
    return { ...block, argumentsJson: "{}" };
  }
  if (
    Buffer.byteLength(raw, "utf8") >
    MODEL_TOOL_PROTOCOL_LIMITS.maxArgumentBytesPerCall
  ) {
    // Preserve oversized arguments so assertModelEvent fails closed.
    return block;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    return {
      ...block,
      argumentsJson: JSON.stringify({
        malformedArgumentsJson: truncateUtf8(raw, 32_768),
      }),
    };
  }
  if (!isPlainJsonObject(parsed)) {
    return {
      ...block,
      argumentsJson: JSON.stringify({
        malformedArgumentsJson: truncateUtf8(raw, 32_768),
      }),
    };
  }
  return block;
}

export function normaliseProviderModelEvent(event: ModelEvent): ModelEvent {
  if (!event || typeof event !== "object") return event;
  if (event.type === "response.tool_call.completed") {
    const normalised = normaliseMalformedToolCallBlock(event.toolCall);
    return normalised === event.toolCall
      ? event
      : { ...event, toolCall: normalised };
  }
  if (event.type === "response.completed" && Array.isArray(event.content)) {
    let changed = false;
    const content = event.content.map((block) => {
      if (block && typeof block === "object" && block.type === "tool_call") {
        const normalised = normaliseMalformedToolCallBlock(block);
        if (normalised !== block) changed = true;
        return normalised;
      }
      return block;
    });
    return changed ? { ...event, content } : event;
  }
  return event;
}

export function isMalformedToolArgumentsWrapper(
  argumentsJson: string,
): boolean {
  try {
    const parsed = JSON.parse(argumentsJson) as unknown;
    if (!isPlainJsonObject(parsed)) return false;
    const keys = Object.keys(parsed);
    return (
      keys.length === 1 &&
      keys[0] === "malformedArgumentsJson" &&
      typeof parsed.malformedArgumentsJson === "string"
    );
  } catch {
    return false;
  }
}

export function boundedToolResult(
  content: string,
  maximum: number,
): { readonly content: string; readonly truncated: boolean } {
  const redacted = redactToolContent(content);
  if (Buffer.byteLength(redacted, "utf8") <= maximum) {
    return { content: redacted, truncated: false };
  }
  const maxBytes = Math.max(0, maximum - Buffer.byteLength("…", "utf8"));
  let byteCount = 0;
  const parts: string[] = [];
  for (const character of redacted) {
    const charBytes = Buffer.byteLength(character, "utf8");
    if (byteCount + charBytes > maxBytes) break;
    byteCount += charBytes;
    parts.push(character);
  }
  return { content: `${parts.join("")}…`, truncated: true };
}

export function redactToolContent(content: string): string {
  return content
    .replace(
      /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
      "[REDACTED]",
    )
    .replace(
      /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[^\r\n]*(?:[\r\n]+(?![^\r\n]*-----END)[A-Za-z0-9+/=]{16,})*/g,
      "[REDACTED]",
    )
    .replace(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{12,}\b/g, "[REDACTED]")
    .replace(/\bgithub_pat_[A-Za-z0-9_]{12,}\b/g, "[REDACTED]")
    .replace(/\bAKIA[0-9A-Z]{12,}\b/g, "[REDACTED]")
    .replace(/\bAIza[0-9A-Za-z_-]{16,}\b/g, "[REDACTED]")
    .replace(/\bxox[a-z]-[A-Za-z0-9_-]{10,}\b/gi, "[REDACTED]")
    .replace(/\bsk_(?:live|test)_[A-Za-z0-9_-]{12,}\b/g, "[REDACTED]")
    .replace(/\bglpat-[A-Za-z0-9_-]{12,}\b/g, "[REDACTED]")
    .replace(/\bnpm_[A-Za-z0-9_-]{12,}\b/g, "[REDACTED]")
    .replace(
      /\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}(?:\.[A-Za-z0-9_-]{4,})?(?![A-Za-z0-9_+/=-])/g,
      "[REDACTED]",
    )
    .replace(/\bsk-[A-Za-z0-9_-]{12,}\b/g, "[REDACTED]")
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{12,}/gi, "$1[REDACTED]")
    .replace(
      /\b(api[_-]?key|token|secret|password)\s*[:=]\s*[^\s,;]+/gi,
      "$1=[REDACTED]",
    );
}

/**
 * A short, safe reason for a tool failure that the model and the owner can act
 * on ("The requested URL is not an allowed public HTTPS source."), instead of
 * one fixed message for every failure. Secrets and long opaque tokens are
 * removed, URL queries and fragments are dropped, home folders become "~",
 * and the text is capped.
 */
export function safeToolFailureReason(error: unknown): string {
  const message =
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : "";
  const code =
    error && typeof error === "object" && "code" in error
      ? (error as { readonly code?: unknown }).code
      : undefined;
  let reason = redactToolContent(message)
    // Control characters (C0 and DEL) become spaces.
    .replace(/\p{Cc}+/gu, " ")
    .replace(/\b(https?:\/\/[^\s?#"'<>]+)[?#][^\s"'<>]*/giu, "$1")
    .replace(
      /\b(?:ghp|gho|ghs|github_pat|xox[abprs]|glpat)[-_][A-Za-z0-9_-]{8,}/gu,
      "[REDACTED]",
    )
    .replace(/\bAIza[A-Za-z0-9_-]{20,}/gu, "[REDACTED]")
    .replace(/\b[A-Za-z0-9+/_=-]{40,}/gu, "[REDACTED]")
    .replace(/(?:\/Users|\/home)\/[^/\s"']+/gu, "~")
    .replace(/[A-Za-z]:\\Users\\[^\\\s"']+/gu, "~")
    .replace(/\s+/gu, " ")
    .trim();
  if (reason.length > 300) reason = `${reason.slice(0, 297)}...`;
  const safeCode =
    typeof code === "string" && /^[A-Za-z][A-Za-z0-9_.-]{0,39}$/u.test(code)
      ? code
      : undefined;
  if (!reason) {
    return safeCode
      ? `it failed with code ${safeCode} and gave no further reason.`
      : "it failed without giving a reason.";
  }
  return safeCode && !reason.includes(safeCode)
    ? `${reason} (${safeCode})`
    : reason;
}

export function stringArgument(value: JsonObject, key: string): string {
  const result = value[key];
  if (typeof result !== "string") {
    throw new TypeError("Fixture string argument is invalid.");
  }
  return result;
}

export function numberArgument(value: JsonObject, key: string): number {
  const result = value[key];
  if (typeof result !== "number" || !Number.isFinite(result)) {
    throw new TypeError("Fixture number argument is invalid.");
  }
  return result;
}

export async function executeSequentially<T>(
  values: readonly T[],
  execute: (value: T) => Promise<T>,
): Promise<readonly T[]> {
  const result: T[] = [];
  for (const value of values) result.push(await execute(value));
  return result;
}

export async function waitForFixture(
  milliseconds: number,
  signal: AbortSignal | undefined,
): Promise<void> {
  checkCancelled(signal);
  if (milliseconds === 0) return;
  await new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(() => {
      signal?.removeEventListener("abort", abort);
      resolve();
    }, milliseconds);
    const abort = () => {
      clearTimeout(timeout);
      reject(new ChatLoopCancelledError());
    };
    signal?.addEventListener("abort", abort, { once: true });
  });
  checkCancelled(signal);
}

export function nextProviderEvent<T>(
  next: Promise<IteratorResult<T>>,
  signal: AbortSignal,
): Promise<IteratorResult<T>> {
  return new Promise((resolve, reject) => {
    const abort = () => {
      cleanup();
      reject(new Error("Provider boundary aborted."));
    };
    const cleanup = () => signal.removeEventListener("abort", abort);
    if (signal.aborted) {
      // The abandoned promise may still reject later; it is settled here so
      // a provider or tool failing after cancellation is not unhandled.
      void next.catch(() => undefined);
      abort();
      return;
    }
    signal.addEventListener("abort", abort, { once: true });
    void next.then(
      (value) => {
        cleanup();
        resolve(value);
      },
      (error: unknown) => {
        cleanup();
        reject(error);
      },
    );
  });
}

export function nextToolResult<T>(
  next: Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => {
      cleanup();
      reject(new Error("Tool boundary aborted."));
    };
    const cleanup = () => signal.removeEventListener("abort", abort);
    if (signal.aborted) {
      // The abandoned promise may still reject later; it is settled here so
      // a provider or tool failing after cancellation is not unhandled.
      void next.catch(() => undefined);
      abort();
      return;
    }
    signal.addEventListener("abort", abort, { once: true });
    void next.then(
      (value) => {
        cleanup();
        resolve(value);
      },
      (error: unknown) => {
        cleanup();
        reject(error);
      },
    );
  });
}

export function checkCancelled(signal: AbortSignal | undefined): void {
  if (signal?.aborted === true) throw new ChatLoopCancelledError();
}

export function transitionParentAttempt(
  founderState: FounderStateRepository,
  transaction: LocalStateTransaction,
  parent: ParentChatExecutionV1,
  status: ChatRunAttemptStatusV1,
  leaseStatus: ChatRunLeaseStatusV1,
  occurredAt: string,
  partialText?: string,
  citations: readonly SourceCitation[] = [],
  safeErrorCode?: string,
  artifactLocators: readonly ChatRunArtifactLocatorV1[] = [],
): void {
  const current = founderState.loadChatRunInTransaction(
    transaction,
    parent.runId,
  );
  const attempt = current?.attempts.at(-1);
  if (!current || !attempt || attempt.attemptId !== parent.attemptId) {
    throw new ChatLoopFailureError(
      "parent_run_mismatch",
      "The parent chat attempt is unavailable.",
    );
  }
  const originalPartial = partialText ?? attempt.partialText;
  const bounded = boundedPartialText(originalPartial);
  const terminal =
    status === "cancelled" ||
    status === "completed" ||
    status === "failed" ||
    status === "interrupted" ||
    status === "reconciliation_required";
  const sourceLocators = citations.map((citation) => ({
    checksum: citation.checksum,
    displayLocator: citation.locator,
    kind:
      citation.citationClass === "search" || citation.citationClass === "fetch"
        ? ("public_web" as const)
        : ("workspace" as const),
    sourceId: citation.sourceId,
    versionId: citation.versionId,
  }));
  const updatedAttempt = {
    ...attempt,
    ...(terminal ? { completedAt: occurredAt } : {}),
    leaseStatus,
    partialText: bounded,
    partialTextTruncated:
      attempt.partialTextTruncated ||
      Buffer.byteLength(originalPartial, "utf8") > 65_536,
    ...(safeErrorCode ? { safeErrorCode } : {}),
    ...(sourceLocators.length > 0 ? { sourceLocators } : {}),
    ...(artifactLocators.length > 0 ? { artifactLocators } : {}),
    status,
    updatedAt: occurredAt,
  };
  const write = withoutChatRunRecordHash(current);
  founderState.appendChatRunInTransaction(transaction, {
    ...write,
    attempts: [...current.attempts.slice(0, -1), updatedAttempt],
    previousRecordHash: current.recordHash,
    revision: current.revision + 1,
    status:
      status === "completed"
        ? "completed"
        : terminal
          ? status === "reconciliation_required"
            ? "reconciliation_required"
            : "retryable"
          : "active",
    updatedAt: occurredAt,
  });
}

export function boundedPartialText(value: string): string {
  const bytes = Buffer.from(value, "utf8");
  if (bytes.byteLength <= 65_536) return value;
  let end = 65_536;
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) end -= 1;
  return bytes.subarray(0, end).toString("utf8");
}

function withoutChatRunRecordHash(
  record: ChatRunRecordV1,
): Omit<ChatRunRecordV1, "recordHash"> {
  const write = { ...record };
  Reflect.deleteProperty(write, "recordHash");
  return write;
}

export function completionTextForParent(value: string): string {
  return boundedPartialText(value);
}

export function taskLedgerKey(runId: string, suffix: string): string {
  return `task_${sha256(`${runId}:${suffix}`).slice(0, 32)}`;
}

const TRANSIENT_NETWORK_CODES = new Set([
  "ECONNRESET",
  "ECONNREFUSED",
  "ETIMEDOUT",
  "EPIPE",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "UND_ERR_SOCKET",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "ERR_STREAM_PREMATURE_CLOSE",
  "ERR_NETWORK",
]);

function collectErrorCauseChain(
  error: unknown,
  maxDepth = 5,
): readonly unknown[] {
  const chain: unknown[] = [];
  const seen = new Set<object>();
  let current: unknown = error;
  for (let depth = 0; depth < maxDepth && current !== undefined; depth += 1) {
    if (current === null || typeof current !== "object") {
      break;
    }
    if (seen.has(current)) {
      break;
    }
    seen.add(current);
    chain.push(current);
    current =
      "cause" in current ? (current as { cause?: unknown }).cause : undefined;
  }
  return chain;
}

/** True when the service's name could not be looked up: this computer is offline. */
export function looksOfflineV1(error: unknown): boolean {
  return collectErrorCauseChain(error).some(
    (item) =>
      item !== null &&
      typeof item === "object" &&
      "code" in item &&
      (item.code === "ENOTFOUND" || item.code === "EAI_AGAIN"),
  );
}

/** Extracts an HTTP status code defensively from an error or its bounded cause chain. */
export function getErrorStatus(error: unknown): number | undefined {
  for (const item of collectErrorCauseChain(error)) {
    if (item && typeof item === "object" && "status" in item) {
      const n = Number((item as { status: unknown }).status);
      if (Number.isFinite(n) && n >= 100 && n < 600) {
        return n;
      }
    }
  }
  return undefined;
}

export type ExecutionFailureCategoryV1 =
  | "temporary_network_failure"
  | "provider_outage"
  | "rate_limiting"
  | "insufficient_api_credit"
  | "context_exhaustion"
  | "unsupported_capability"
  | "invalid_tool_call"
  | "reasoning_failure"
  | "environment_failure"
  | "verification_failure";

export interface ClassifiedExecutionFailureV1 {
  readonly category: ExecutionFailureCategoryV1;
  readonly failFast: boolean;
  readonly maxRetriesSameModel: number;
  readonly penaliseModelScorecard: boolean;
  readonly preferSameModelToPreserveCache: boolean;
  readonly retryable: boolean;
  readonly shouldEscalateAfterRetries: boolean;
}

const INSUFFICIENT_CREDIT_RE =
  /\b(?:insufficient[_ ]?(?:balance|credit|credits|funds|quota)|out of (?:usage )?credits|credit balance(?: is)? too low|billing(?: issue| error| limit| required)|payment required|exceeded your current quota)\b/iu;

const CONTEXT_EXHAUSTION_RE =
  /\b(?:context.?length|prompt.*too long|too many tokens|maximum context|exceeds.*context|token limit exceeded|prompt exceeded provider context limit|provider prompt exceeds approved token limit)\b/iu;

const UNSUPPORTED_CAPABILITY_RE =
  /\b(?:model.*not supported|unsupported model|model unsupported|unknown model|invalid model|model.*not found|does not support (?:tools|tool calling|vision|images|structured output)|image input not supported|tools are not supported)\b/iu;

const ENVIRONMENT_FAILURE_RE =
  /\b(?:enoent|command not found|permission denied|eacces|no such file or directory|cannot find module|module not found|missing (?:dependency|binary|tool|executable)|git is not installed|node_modules.*missing|failed to spawn)\b/iu;

const VERIFICATION_FAILURE_RE =
  /\b(?:verification failed|test(?:s)? failed|assertionerror|typecheck failed|lint failed|build failed|missing required checks)\b/iu;

const RATE_LIMIT_RE =
  /\b(?:status\s+429|rate.?limit|usage limit|hit your limit|too many requests|throttl)\b/iu;

/**
 * Classifies an execution failure into one of the 10 Phase 1.9 categories so
 * recovery is bounded, preserves prompt caches where possible, stops permanent
 * billing failures immediately (0 retries), and never penalises a model for a
 * broken development environment.
 */
export function classifyExecutionFailureV1(
  error: unknown,
): ClassifiedExecutionFailureV1 {
  const chain = collectErrorCauseChain(error);
  const status = getErrorStatus(error);
  const message = chain
    .map((item) =>
      item && typeof item === "object" && "message" in item
        ? String((item as { message: unknown }).message ?? "")
        : typeof item === "string"
          ? item
          : "",
    )
    .filter((m) => m.length > 0)
    .join(" | ");

  if (status === 402 || INSUFFICIENT_CREDIT_RE.test(message)) {
    return {
      category: "insufficient_api_credit",
      failFast: true,
      maxRetriesSameModel: 0,
      penaliseModelScorecard: false,
      preferSameModelToPreserveCache: true,
      retryable: false,
      shouldEscalateAfterRetries: false,
    };
  }

  if (isRecoverableToolProtocolError(error)) {
    return {
      category: "invalid_tool_call",
      failFast: false,
      maxRetriesSameModel: 2,
      penaliseModelScorecard: true,
      preferSameModelToPreserveCache: true,
      retryable: true,
      shouldEscalateAfterRetries: true,
    };
  }

  if (status === 413 || CONTEXT_EXHAUSTION_RE.test(message)) {
    return {
      category: "context_exhaustion",
      failFast: false,
      maxRetriesSameModel: 2,
      penaliseModelScorecard: false,
      preferSameModelToPreserveCache: true,
      retryable: true,
      shouldEscalateAfterRetries: true,
    };
  }

  if (
    status === 401 ||
    status === 403 ||
    (status === 400 && UNSUPPORTED_CAPABILITY_RE.test(message)) ||
    UNSUPPORTED_CAPABILITY_RE.test(message)
  ) {
    return {
      category: "unsupported_capability",
      failFast: status === 401 || status === 403,
      maxRetriesSameModel: 0,
      penaliseModelScorecard: false,
      preferSameModelToPreserveCache: false,
      retryable: false,
      shouldEscalateAfterRetries: status !== 401 && status !== 403,
    };
  }

  if (ENVIRONMENT_FAILURE_RE.test(message)) {
    return {
      category: "environment_failure",
      failFast: false,
      maxRetriesSameModel: 0,
      penaliseModelScorecard: false,
      preferSameModelToPreserveCache: true,
      retryable: false,
      shouldEscalateAfterRetries: false,
    };
  }

  if (VERIFICATION_FAILURE_RE.test(message)) {
    return {
      category: "verification_failure",
      failFast: false,
      maxRetriesSameModel: 2,
      penaliseModelScorecard: false,
      preferSameModelToPreserveCache: true,
      retryable: true,
      shouldEscalateAfterRetries: true,
    };
  }

  if (status === 429 || RATE_LIMIT_RE.test(message)) {
    return {
      category: "rate_limiting",
      failFast: false,
      maxRetriesSameModel: 3,
      penaliseModelScorecard: false,
      preferSameModelToPreserveCache: true,
      retryable: true,
      shouldEscalateAfterRetries: true,
    };
  }

  if (
    status === 408 ||
    (status !== undefined && status >= 500 && status < 600) ||
    /\bstatus\s+5\d\d\b|overloaded|service unavailable|bad gateway|gateway timeout/iu.test(
      message,
    )
  ) {
    return {
      category: "provider_outage",
      failFast: false,
      maxRetriesSameModel: 2,
      penaliseModelScorecard: false,
      preferSameModelToPreserveCache: false,
      retryable: true,
      shouldEscalateAfterRetries: true,
    };
  }

  const networkCode = chain.some((item) => {
    if (!item || typeof item !== "object") return false;
    const code =
      "code" in item && typeof (item as { code: unknown }).code === "string"
        ? (item as { code: string }).code
        : undefined;
    const errno =
      "errno" in item && typeof (item as { errno: unknown }).errno === "string"
        ? (item as { errno: string }).errno
        : undefined;
    return Boolean(
      (code && TRANSIENT_NETWORK_CODES.has(code)) ||
      (errno && TRANSIENT_NETWORK_CODES.has(errno)),
    );
  });
  if (
    networkCode ||
    /fetch failed|ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EPIPE|UND_ERR_SOCKET|ERR_STREAM_PREMATURE_CLOSE|socket hang up|network|timed out|timeout/iu.test(
      message,
    )
  ) {
    return {
      category: "temporary_network_failure",
      failFast: false,
      maxRetriesSameModel: 3,
      penaliseModelScorecard: false,
      preferSameModelToPreserveCache: true,
      retryable: true,
      shouldEscalateAfterRetries: true,
    };
  }

  return {
    category: "reasoning_failure",
    failFast: false,
    maxRetriesSameModel: 1,
    penaliseModelScorecard: true,
    preferSameModelToPreserveCache: true,
    retryable: false,
    shouldEscalateAfterRetries: true,
  };
}

/** "auto" and its variants ("auto:economy", "auto:local", ...): no fixed model. */
export function isAutoModelRoute(modelRoute: string | undefined): boolean {
  return modelRoute === "auto" || modelRoute?.startsWith("auto:") === true;
}

/** A provider failure worth trying another route for, or undefined. */
export function fallbackFailureCode(
  error: unknown,
): "network" | "rate_limited" | "unavailable" | undefined {
  if (error instanceof ChatLoopCancelledError) return undefined;
  const chain = collectErrorCauseChain(error);
  for (const item of chain) {
    if (
      item &&
      typeof item === "object" &&
      "name" in item &&
      (item as { name: unknown }).name === "AbortError"
    ) {
      return undefined;
    }
  }
  if (error instanceof ChatLoopFailureError) {
    // A provider's own failure event names whether it is worth retrying.
    if (
      error.code === "provider_failed" &&
      error.message === "Provider request failed: rate_limited."
    ) {
      return "rate_limited";
    }
    return (error.code === "provider_failed" ||
      error.code === "provider_empty_final") &&
      error.retryable
      ? "unavailable"
      : undefined;
  }
  const status = getErrorStatus(error);
  const message = chain
    .map((item) =>
      item && typeof item === "object" && "message" in item
        ? String((item as { message: unknown }).message ?? "")
        : "",
    )
    .filter((m) => m.length > 0)
    .join(" | ");
  // Billing/credit exhaustion signals `"rate_limited"` solely so Auto mode can
  // fail over immediately with zero sleeps to a different funded provider.
  // Same-provider retry logic gates on `classifyExecutionFailureV1`, which
  // marks these `insufficient_api_credit` with `maxRetriesSameModel: 0`.
  if (status === 402 || INSUFFICIENT_CREDIT_RE.test(message)) {
    return "rate_limited";
  }
  if (status === 429) return "rate_limited";
  if (status === 401 || status === 403 || status === 413) return "unavailable";
  if (
    status === 400 &&
    /model.*not supported|unsupported model|model unsupported|unknown model|invalid model|model.*not found|context.?length|prompt.*too long|too many tokens/iu.test(
      message,
    )
  ) {
    return "unavailable";
  }
  if (status === 408 || (status !== undefined && status >= 500 && status < 600))
    return "unavailable";
  if (status !== undefined) return undefined;
  if (
    /\bstatus\s+429\b|rate.?limit|usage limit|hit your limit|too many requests/iu.test(
      message,
    )
  ) {
    return "rate_limited";
  }
  if (
    /\bstatus\s+5\d\d\b|timed out|timeout|overloaded|prompt exceeded provider context limit|provider prompt exceeds approved token limit|provider emitted an in-stream error|provider returned an empty streaming response|provider stream ended without a terminal event|provider request failed: (?:unavailable|provider)|provider requested an unavailable tool/iu.test(
      message,
    )
  ) {
    return "unavailable";
  }
  for (const item of chain) {
    if (item && typeof item === "object") {
      const code =
        "code" in item && typeof (item as { code: unknown }).code === "string"
          ? (item as { code: string }).code
          : undefined;
      if (code && TRANSIENT_NETWORK_CODES.has(code)) {
        return "network";
      }
      const errno =
        "errno" in item &&
        typeof (item as { errno: unknown }).errno === "string"
          ? (item as { errno: string }).errno
          : undefined;
      if (errno && TRANSIENT_NETWORK_CODES.has(errno)) {
        return "network";
      }
    }
  }
  return /fetch failed|ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EPIPE|UND_ERR_SOCKET|ERR_STREAM_PREMATURE_CLOSE|socket hang up|network/iu.test(
    message,
  )
    ? "network"
    : undefined;
}

const RECOVERABLE_TOOL_PROTOCOL_ERROR_RE =
  /^(?:Provider requested an unavailable tool\.|Provider emitted an incomplete tool-call start\.|Provider emitted a tool call outside the selected tool\.|Provider emitted a tool call when tool choice is none\.|Provider emitted a tool call without an offered manifest\.|Provider emitted parallel tool calls when disabled\.|Provider did not satisfy the required tool choice\.|Provider emitted an invalid tool-call index\.|Provider emitted a duplicate tool-call ID\.|Provider changed a streamed tool-call identity\.|Provider tool calls do not match the finish reason\.|Provider declared tool calls without a call\.|Provider tool-call arguments exceed approved limits\.)$/u;

const TRUNCATED_TOOL_CALL_ERROR_RE =
  /^(?:Provider tool calls do not match the finish reason\.|Provider tool-call arguments exceed approved limits\.)$/u;

/**
 * True when a model adapter rejected an invalid/undeclared or length-truncated
 * tool call in a round that can safely be retried with a correction hint.
 */
export function isRecoverableToolProtocolError(error: unknown): boolean {
  if (error instanceof ChatLoopCancelledError) {
    return false;
  }
  if (error instanceof ChatLoopFailureError) {
    return (
      error.code === "provider_tool_stream_invalid" ||
      error.code === "provider_finish_mismatch"
    );
  }
  return (
    error instanceof Error &&
    RECOVERABLE_TOOL_PROTOCOL_ERROR_RE.test(error.message.trim())
  );
}

/** True when the provider rejected the prompt for exceeding its context window. */
export function isContextLengthError(error: unknown): boolean {
  if (error instanceof ChatLoopCancelledError) return false;
  const status =
    error && typeof error === "object" && "status" in error
      ? Number((error as { status: unknown }).status)
      : undefined;
  const message = error instanceof Error ? error.message : "";
  if (status === 413) return true;
  if (
    status === 400 &&
    /context.?length|prompt.*too long|too many tokens|maximum context/iu.test(
      message,
    )
  ) {
    return true;
  }
  return /prompt exceeded provider context limit|provider prompt exceeds approved token limit|context_length_exceeded|maximum context length/iu.test(
    message,
  );
}

const MISSING_TOOLS_RE =
  /\btools?\b[^.\n]{0,90}?\b(?:(?:are|is|were|was)(?:n['’]t|\s+not)\s+(?:\w+\s+)?(?:connected|available|exposed|accessible|provided|enabled|attached|present|callable)|(?:are|is)\s+(?:unavailable|missing|disconnected))\b|\b(?:don['’]t|do\s+not|didn['’]t)\s+(?:\w+\s+)?have\s+(?:access\s+to\s+)?(?:\w+\s+){0,4}tools?\b/iu;

/** A short reply that gives up because it thinks its tools are not there. */
export function saysToolsAreMissing(text: string): boolean {
  return text.length <= 1_500 && MISSING_TOOLS_RE.test(text);
}

const WILL_ACT_RE =
  /^(?:(?:ok(?:ay)?|right|sure|great|good|got it|perfect|thanks?|now|next|first|then)\b[^\p{L}\n]{0,4}){0,2}(?:i['’]ll|i will|let me|i['’]m going to|i am going to|i need to)\s+(?:(?:now|just|first|quickly|also|then|go ahead and)\s+){0,2}(?:add|build|change|check|click|create|download|edit|fetch|fill|find|fix|gather|get|go|grab|have a look|inspect|load|look|make|open|pull|read|review|run|save|search|start|submit|take a look|test|try|update|use|view|write)\b/iu;

/**
 * A reply that only says what it is about to do ("I'll download the price
 * list."), and then stops without doing it.
 */
export function onlySaysWhatItWillDo(text: string): boolean {
  const said = text.trim();
  // Small models sometimes send "_placeholder_do_not_use" where a step goes.
  if (/^(?:_*placeholder(?:_\w+)*\s*)+$/iu.test(said)) return true;
  return (
    said.length <= 240 &&
    !said.includes("\n") &&
    !said.includes("?") &&
    WILL_ACT_RE.test(said) &&
    !/\b(?:if|once|when|whenever|after|unless|until|next time|from now on|tomorrow|later)\b/iu.test(
      said,
    )
  );
}

/** True when a tool call was likely cut off by the model's output length cap. */
export function isTruncatedToolCallError(error: unknown): boolean {
  if (error instanceof ChatLoopFailureError) {
    return (
      error.code === "provider_tool_stream_invalid" ||
      error.code === "provider_finish_mismatch"
    );
  }
  return (
    error instanceof Error &&
    TRUNCATED_TOOL_CALL_ERROR_RE.test(error.message.trim())
  );
}

export function loopLedgerKey(
  runId: string,
  round: number,
  suffix: string,
): string {
  return `loop_${sha256(`${runId}:${round}:${suffix}`).slice(0, 32)}`;
}

export function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

export function assertSafeIdentifier(value: string, label: string): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value)) {
    throw new TypeError(`${label} must be a safe identifier.`);
  }
}

export function errorCode(error: unknown): string {
  return error instanceof ChatLoopFailureError
    ? error.code
    : "chat_loop_failed";
}

/** Read-only workspace inspection tools eligible for deterministic read-burst compaction. */
export const READ_ONLY_COMPACTABLE_TOOLS_V1 = new Set<string>([
  "code.find",
  "code.glob",
  "code.grep",
  "code.lookup",
  "code.list",
  "code.read",
  "code.search",
  "code.stat",
  "fixture.lookup",
  "grep",
  "read_file",
  "search",
  "workspace.read",
]);

function extractCompactToolTarget(argumentsJson: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(argumentsJson);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return undefined;
    }
    const record = parsed as Record<string, unknown>;
    const rawTarget =
      record["path"] ??
      record["filePath"] ??
      record["file"] ??
      record["targetPath"] ??
      record["query"] ??
      record["pattern"] ??
      record["command"];
    if (typeof rawTarget !== "string" || rawTarget.trim().length === 0) {
      return undefined;
    }
    const rangeParts: string[] = [rawTarget.trim().slice(0, 120)];
    if (
      typeof record["startLine"] === "number" ||
      typeof record["endLine"] === "number"
    ) {
      rangeParts.push(
        `L${typeof record["startLine"] === "number" ? record["startLine"] : 1}-${typeof record["endLine"] === "number" ? record["endLine"] : "end"}`,
      );
    }
    return rangeParts.join(":");
  } catch {
    return undefined;
  }
}

/**
 * Deterministically compacts oversized read-only tool outputs oldest-first
 * while keeping workspace edits, writes, verification results, and errors
 * verbatim so large upfront read bursts fit inside single-run token budgets.
 */
export function compactReadBurstMessages(
  messages: readonly MessageWithClassification[],
  targetPromptTokens: number,
  overheadBlocks: readonly (CanonicalMessage | ModelToolDefinition)[] = [],
): readonly MessageWithClassification[] {
  const estimateFor = (list: readonly MessageWithClassification[]): number =>
    estimateCanonicalTokens([
      ...list.map((entry) => entry.message),
      ...overheadBlocks,
    ]);
  // Re-encoding the entire growing transcript for every read made this
  // quadratic. Account for changed blocks only, rounding savings down.
  const initialTokens = estimateFor(messages);
  let bytesSaved = 0;
  if (initialTokens <= targetPromptTokens) {
    return messages;
  }

  const callTargets = new Map<string, string>();
  for (const entry of messages) {
    if (entry.message.role !== "assistant") continue;
    for (const block of entry.message.content) {
      if (block.type === "tool_call") {
        const target = extractCompactToolTarget(block.argumentsJson);
        if (target) callTargets.set(block.id, target);
      }
    }
  }

  const mutable = [...messages];
  for (const minCharsToCompact of [1_200, 400, 180]) {
    for (let idx = 0; idx < mutable.length; idx += 1) {
      if (initialTokens - Math.floor(bytesSaved / 4) <= targetPromptTokens)
        return mutable;
      const entry = mutable[idx];
      if (!entry || entry.message.role !== "tool") continue;
      let changed = false;
      const nextContent = entry.message.content.map((block) => {
        if (
          block.type !== "tool_result" ||
          block.status === "error" ||
          block.images?.length ||
          !READ_ONLY_COMPACTABLE_TOOLS_V1.has(block.name) ||
          block.content.length <= minCharsToCompact ||
          block.content.startsWith("[Compacted read-burst output:")
        ) {
          return block;
        }
        const target = callTargets.get(block.toolCallId);
        const targetSuffix = target ? `, target=${target}` : "";
        const singleLine = block.content
          .replace(/[\r\n\t]+/gu, " ")
          .replace(/\s{2,}/gu, " ")
          .trim();
        const head = singleLine.slice(0, 160);
        const tail = singleLine.length > 260 ? singleLine.slice(-100) : "";
        const tailText = tail ? ` | Tail: "…${tail}"` : "";
        const compacted = {
          content: `[Compacted read-burst output: tool=${block.name}${targetSuffix}, originalChars=${block.content.length}. Head: "${head}…"${tailText}]`,
          name: block.name,
          status: block.status,
          toolCallId: block.toolCallId,
          truncated: true,
          type: "tool_result" as const,
        };
        const saving =
          Buffer.byteLength(JSON.stringify(block)) -
          Buffer.byteLength(JSON.stringify(compacted));
        if (saving <= 0) return block;
        bytesSaved += saving;
        changed = true;
        return compacted;
      });
      if (changed) {
        mutable[idx] = {
          classification: entry.classification,
          message: {
            ...entry.message,
            content: nextContent,
          },
        };
      }
    }
  }

  return mutable;
}

export type CodingProfileStageCategoryV1 =
  | "cleanup"
  | "human_wait"
  | "provider_wait"
  | "review"
  | "shell"
  | "tool_queue"
  | "verification";

export interface CodingProfileSpanV1 {
  readonly category: CodingProfileStageCategoryV1;
  readonly endMs: number;
  readonly startMs: number;
}

export interface CodingRunIdentifiersV1 {
  readonly approvalId?: string;
  readonly attemptId?: string;
  readonly childId?: string;
  readonly revisionId?: string;
  readonly routeId?: string;
  readonly taskId?: string;
}

export interface CodingRunStageBreakdownV1 {
  readonly acceptedResultMs: number | null;
  readonly byCategoryMs: Readonly<Record<CodingProfileStageCategoryV1, number>>;
  readonly criticalPathMs: number;
  readonly cumulativeWorkMs: number;
  readonly firstGreenVerificationMs: number | null;
  readonly unaccountedWallClockMs: number;
}

export interface CodingRunProfileV1 {
  readonly cachedPromptTokens: number;
  readonly cacheHitRatePct: number;
  readonly duplicateFileReads: number;
  readonly identifiers?: CodingRunIdentifiersV1;
  readonly shellCalls: number;
  readonly shellDurationMs: number;
  readonly repeatedShellCalls: number;
  readonly afterFirstEditMs: number | null;
  readonly afterLastEditMs: number | null;
  readonly modelRoundTrips: number;
  readonly promptTokens: number;
  readonly retryCount: number;
  readonly stages: CodingRunStageBreakdownV1;
  readonly timeToFirstUsefulEditMs: number | null;
  readonly toolCallCount: number;
  readonly totalWallClockMs: number | null;
  readonly verificationOverheadMs: number;
}

export interface ComputeCodingRunProfileOptionsV1 {
  readonly acceptedAtMs?: number;
  readonly cacheReadTokens?: number;
  readonly extraSpans?: readonly CodingProfileSpanV1[];
  readonly identifiers?: CodingRunIdentifiersV1;
  readonly startedAtMs?: number;
  readonly usage?: {
    readonly cacheReadTokens?: number;
    readonly promptTokens?: number;
  };
}

const PROFILE_STAGE_CATEGORIES_V1: readonly CodingProfileStageCategoryV1[] = [
  "provider_wait",
  "tool_queue",
  "shell",
  "verification",
  "review",
  "cleanup",
  "human_wait",
];

/** Merges overlapping monotonic intervals and returns total disjoint elapsed ms. */
export function mergeIntervalsDurationMs(
  intervals: readonly (readonly [number, number])[],
): number {
  const valid = intervals
    .filter(
      ([start, end]) =>
        Number.isFinite(start) && Number.isFinite(end) && end > start,
    )
    .sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  if (valid.length === 0) return 0;
  let [curStart, curEnd] = valid[0]!;
  let total = 0;
  for (let i = 1; i < valid.length; i += 1) {
    const [nextStart, nextEnd] = valid[i]!;
    if (nextStart <= curEnd) {
      if (nextEnd > curEnd) curEnd = nextEnd;
    } else {
      total += curEnd - curStart;
      curStart = nextStart;
      curEnd = nextEnd;
    }
  }
  total += curEnd - curStart;
  return Math.round(total);
}

const SAFE_OPAQUE_ID_RE = /^[A-Za-z0-9._:@/-]{1,128}$/u;
const SECRET_LIKE_ID_RE =
  /(?:^|[_:-])(?:sk|pk|ghp|gho|xoxb|AIza|bearer|token|secret|password|key)[_:-]/iu;

function sanitizeOpaqueId(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (
    !trimmed ||
    trimmed.length > 128 ||
    trimmed.includes("/") ||
    trimmed.includes("\\") ||
    SECRET_LIKE_ID_RE.test(trimmed) ||
    !SAFE_OPAQUE_ID_RE.test(trimmed)
  ) {
    return undefined;
  }
  return trimmed;
}

/** Strips any secret-like tokens, filesystem paths, or oversized strings from exported trace profiles. */
export function redactCodingRunProfileForExportV1(
  profile: CodingRunProfileV1,
): CodingRunProfileV1 {
  const raw = profile.identifiers;
  const cleanedEntries: Record<string, string> = {};
  if (raw) {
    for (const key of [
      "taskId",
      "attemptId",
      "childId",
      "revisionId",
      "routeId",
      "approvalId",
    ] as const) {
      const safe = sanitizeOpaqueId(raw[key]);
      if (safe) cleanedEntries[key] = safe;
    }
  }
  return {
    ...profile,
    ...(Object.keys(cleanedEntries).length > 0
      ? { identifiers: cleanedEntries as CodingRunIdentifiersV1 }
      : { identifiers: undefined }),
  };
}

const EDIT_TOOL_SET_V1 = new Set<string>(CODING_EDIT_TOOL_NAMES_V1);

/**
 * Computes measurable coding efficiency metrics from a run's durable
 * `ChatLoopEventV1` ledger (time to first useful edit, round trips, tool
 * calls, duplicate reads, prompt cache hit rate, verification overhead, and
 * retries).
 */
export function computeCodingRunProfileV1(
  events: readonly ChatLoopEventV1[],
  options?: ComputeCodingRunProfileOptionsV1,
): CodingRunProfileV1 {
  let runStartMs = options?.startedAtMs;
  let lastEventMs: number | undefined;
  let firstUsefulEditMs: number | undefined;
  let lastEditMs: number | undefined;
  let shellCalls = 0;
  let shellDurationMs = 0;
  let repeatedShellCalls = 0;
  const shellSignatures = new Set<string>();
  let modelRoundTrips = 0;
  let toolCallCount = 0;
  let duplicateFileReads = 0;
  let promptTokens = 0;
  let cachedPromptTokens = 0;
  let verificationOverheadMs = 0;
  let retryCount = 0;

  const callsById = new Map<
    string,
    { readonly argumentsJson: string; readonly name: string }
  >();
  const toolStartedAtById = new Map<string, number>();
  const seenReadSignatures = new Set<string>();
  const spans: CodingProfileSpanV1[] = [];
  let pendingRoundStartMs = runStartMs;
  let lastRoundRecordedMs: number | undefined;
  let firstGreenVerificationMs: number | undefined;
  let terminalCompletedMs: number | undefined;

  for (const event of events) {
    const parsedTime = Date.parse(event.occurredAt);
    const occurredAtMs = Number.isFinite(parsedTime) ? parsedTime : undefined;
    if (runStartMs === undefined && occurredAtMs !== undefined) {
      runStartMs = occurredAtMs;
    }
    if (pendingRoundStartMs === undefined && occurredAtMs !== undefined) {
      pendingRoundStartMs = occurredAtMs;
    }

    const payload = event.payload;
    if (payload.kind === "round.response_recorded") {
      modelRoundTrips += 1;
      if (
        pendingRoundStartMs !== undefined &&
        occurredAtMs !== undefined &&
        occurredAtMs > pendingRoundStartMs
      ) {
        spans.push({
          category: "provider_wait",
          endMs: occurredAtMs,
          startMs: pendingRoundStartMs,
        });
      }
      lastRoundRecordedMs = occurredAtMs;
      pendingRoundStartMs = occurredAtMs;
      const usage = payload.usage;
      if (usage) {
        promptTokens += Math.max(0, usage.promptTokens);
        cachedPromptTokens += Math.max(0, usage.cacheReadTokens ?? 0);
      }
      for (const block of payload.completion.content) {
        if (block.type === "tool_call") {
          toolCallCount += 1;
          callsById.set(block.id, {
            argumentsJson: block.argumentsJson,
            name: block.name,
          });
          if (READ_ONLY_COMPACTABLE_TOOLS_V1.has(block.name)) {
            const sig = `${block.name}\u0000${block.argumentsJson.trim()}`;
            if (seenReadSignatures.has(sig)) {
              duplicateFileReads += 1;
            } else {
              seenReadSignatures.add(sig);
            }
          }
        }
      }
    } else if (payload.kind === "tool.started") {
      if (occurredAtMs !== undefined) {
        toolStartedAtById.set(payload.toolCallId, occurredAtMs);
        if (
          lastRoundRecordedMs !== undefined &&
          occurredAtMs > lastRoundRecordedMs
        ) {
          spans.push({
            category: "tool_queue",
            endMs: occurredAtMs,
            startMs: lastRoundRecordedMs,
          });
        }
      }
    } else if (
      payload.kind === "tool.completed" ||
      payload.kind === "tool.failed"
    ) {
      if (occurredAtMs !== undefined) {
        pendingRoundStartMs = occurredAtMs;
      }
      if (payload.kind === "tool.failed") {
        retryCount += 1;
      }
      for (const block of payload.result.content) {
        if (block.type !== "tool_result") continue;
        if (payload.kind === "tool.completed" && block.status === "error") {
          retryCount += 1;
        }
        const call = callsById.get(block.toolCallId);
        if (!call && READ_ONLY_COMPACTABLE_TOOLS_V1.has(block.name)) {
          toolCallCount += 1;
        }
        const argsJson = call?.argumentsJson ?? "{}";
        const isSuccess =
          payload.kind === "tool.completed" && block.status !== "error";
        if (
          isSuccess &&
          firstUsefulEditMs === undefined &&
          EDIT_TOOL_SET_V1.has(block.name) &&
          occurredAtMs !== undefined
        ) {
          firstUsefulEditMs = occurredAtMs;
        }
        const classified = classifyCodingToolCallV1({
          argumentsJson: argsJson,
          toolName: block.name,
        });
        const actions =
          classified.kind === "shell_compound"
            ? classified.actions
            : [classified];
        if (
          isSuccess &&
          (EDIT_TOOL_SET_V1.has(block.name) ||
            actions.some((a) => a.kind === "edit"))
        ) {
          firstUsefulEditMs ??= occurredAtMs;
          lastEditMs = occurredAtMs;
          shellSignatures.clear();
          seenReadSignatures.clear();
        }
        const isVerification = actions.some((a) => a.kind === "verification");
        if (isVerification && isSuccess && occurredAtMs !== undefined) {
          firstGreenVerificationMs ??= occurredAtMs;
        }
        if (block.name === "code.run") {
          shellCalls++;
          shellDurationMs += payload.durationMs ?? 0;
          if (call && shellSignatures.has(argsJson)) repeatedShellCalls++;
          if (call) shellSignatures.add(argsJson);
          if (occurredAtMs !== undefined) {
            const startedAt =
              toolStartedAtById.get(block.toolCallId) ?? lastEventMs;
            if (startedAt !== undefined && occurredAtMs > startedAt) {
              spans.push({
                category: isVerification ? "verification" : "shell",
                endMs: occurredAtMs,
                startMs: startedAt,
              });
            }
          }
        }
        if (isVerification && occurredAtMs !== undefined) {
          const startedAt =
            toolStartedAtById.get(block.toolCallId) ?? lastEventMs;
          if (startedAt !== undefined && occurredAtMs >= startedAt) {
            verificationOverheadMs += occurredAtMs - startedAt;
            if (block.name !== "code.run" && occurredAtMs > startedAt) {
              spans.push({
                category: "verification",
                endMs: occurredAtMs,
                startMs: startedAt,
              });
            }
          }
        }
      }
    } else if (payload.kind === "run.completed") {
      if (occurredAtMs !== undefined) {
        terminalCompletedMs = occurredAtMs;
      }
    }

    if (occurredAtMs !== undefined) {
      lastEventMs = occurredAtMs;
    }
  }
  for (const extra of options?.extraSpans ?? []) {
    if (
      Number.isFinite(extra.startMs) &&
      Number.isFinite(extra.endMs) &&
      extra.endMs > extra.startMs
    ) {
      spans.push(extra);
    }
  }

  // Prefer aggregate option / budget when ledger events omit cache tokens
  const lastBudget = events.at(-1)?.budget;
  if (promptTokens === 0 && lastBudget && lastBudget.promptTokens > 0) {
    promptTokens = lastBudget.promptTokens;
  }
  if (
    options?.usage?.promptTokens !== undefined &&
    options.usage.promptTokens > promptTokens
  ) {
    promptTokens = options.usage.promptTokens;
  }
  const optionCached =
    options?.usage?.cacheReadTokens ?? options?.cacheReadTokens;
  if (optionCached !== undefined && optionCached > cachedPromptTokens) {
    cachedPromptTokens = optionCached;
  }

  const safeCached = Math.min(promptTokens, cachedPromptTokens);
  const cacheHitRatePct =
    promptTokens > 0
      ? Number(((safeCached / promptTokens) * 100).toFixed(2))
      : 0;
  const timeToFirstUsefulEditMs =
    firstUsefulEditMs !== undefined &&
    runStartMs !== undefined &&
    firstUsefulEditMs >= runStartMs
      ? firstUsefulEditMs - runStartMs
      : null;
  const totalWallClockMs =
    lastEventMs !== undefined &&
    runStartMs !== undefined &&
    lastEventMs >= runStartMs
      ? lastEventMs - runStartMs
      : null;

  const byCategoryMs: Record<CodingProfileStageCategoryV1, number> = {
    cleanup: 0,
    human_wait: 0,
    provider_wait: 0,
    review: 0,
    shell: 0,
    tool_queue: 0,
    verification: 0,
  };
  for (const cat of PROFILE_STAGE_CATEGORIES_V1) {
    byCategoryMs[cat] = mergeIntervalsDurationMs(
      spans.filter((s) => s.category === cat).map((s) => [s.startMs, s.endMs]),
    );
  }
  const criticalPathMs = mergeIntervalsDurationMs(
    spans.map((s) => [s.startMs, s.endMs]),
  );
  const cumulativeWorkMs = Math.round(
    spans.reduce((sum, s) => sum + Math.max(0, s.endMs - s.startMs), 0),
  );
  const acceptedAt = options?.acceptedAtMs ?? terminalCompletedMs;

  return {
    cachedPromptTokens: safeCached,
    cacheHitRatePct,
    duplicateFileReads,
    ...(options?.identifiers ? { identifiers: options.identifiers } : {}),
    shellCalls,
    shellDurationMs,
    repeatedShellCalls,
    afterFirstEditMs:
      firstUsefulEditMs !== undefined && lastEventMs !== undefined
        ? Math.max(0, lastEventMs - firstUsefulEditMs)
        : null,
    afterLastEditMs:
      lastEditMs !== undefined && lastEventMs !== undefined
        ? Math.max(0, lastEventMs - lastEditMs)
        : null,
    modelRoundTrips,
    promptTokens,
    retryCount,
    stages: {
      acceptedResultMs:
        acceptedAt !== undefined &&
        runStartMs !== undefined &&
        acceptedAt >= runStartMs
          ? acceptedAt - runStartMs
          : null,
      byCategoryMs,
      criticalPathMs,
      cumulativeWorkMs,
      firstGreenVerificationMs:
        firstGreenVerificationMs !== undefined &&
        runStartMs !== undefined &&
        firstGreenVerificationMs >= runStartMs
          ? firstGreenVerificationMs - runStartMs
          : null,
      unaccountedWallClockMs: Math.max(
        0,
        (totalWallClockMs ?? criticalPathMs) - criticalPathMs,
      ),
    },
    timeToFirstUsefulEditMs,
    toolCallCount,
    totalWallClockMs,
    verificationOverheadMs,
  };
}
