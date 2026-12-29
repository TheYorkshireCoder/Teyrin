import { createHash, randomUUID } from "node:crypto";
import type * as ChatRuntimeModule from "@teyrin/chat-runtime" with {
  "resolution-mode": "import",
};
import type * as ContextEngineModule from "@teyrin/context-engine" with {
  "resolution-mode": "import",
};
import type {
  DataClassification,
  MemoryCategory,
} from "@teyrin/contracts" with {
  "resolution-mode": "import",
};
import type * as FounderStateModule from "@teyrin/founder-state" with {
  "resolution-mode": "import",
};
import { parseCodeWorkspaces } from "./code-workspaces.js";
import type { MemoryCandidate } from "./conversation-memory.js";
import {
  extractExplicitUserMemories,
  inferCanonicalMemorySlot,
} from "./explicit-memory.js";
import {
  LOCAL_SEMANTIC_EMBEDDING_DIM,
  LOCAL_SEMANTIC_MODEL_ID,
  embedLocalDeterministic,
} from "./local-embedder.js";
import {
  type ExternalMemoryScopeV1,
  type ExternalMemorySourceV1,
  type ParseExternalMemoriesResult,
  looksLikePromptInjection,
  parseExternalMemories,
} from "./memory-import-parsers.js";
import {
  DEFAULT_MAX_RULE_BYTES_V1,
  PROJECT_RULE_FILES_V1,
  type ProjectInstructionsBundleV1,
  ProjectInstructionsLoaderV1,
  formatProjectInstructionsBlock,
} from "./project-instructions.js";
import { classifyUserPrompt } from "./prompt-classification.js";
import {
  buildSandboxProjectInstructionsBundle,
  classifyPersonalChatContextV1,
  highestDataClassification,
  isHomeLocationOrStayMemoryRecord,
  isHouseholdOrFamilyMemoryRecord,
  isMemoryRelevantToPrompt,
  isRecord,
  parseMemoryEditInput,
  parseMemoryMarkdown,
  parseMemoryRememberInput,
  registerAllowedLowerTrustProvidersForTexts,
  rtAccess,
} from "./founder-runtime-helpers.js";
import { backgroundErrorName } from "./founder-runtime-routing-helpers.js";
import {
  type FounderMemoryConflictGroupView,
  type FounderMemoryEngine,
  type FounderMemoryMarkdownExport,
  type FounderMemoryMarkdownImportResult,
  type FounderMemoryState,
  type FounderMemoryView,
  type FounderRuntimeContext,
  LOCAL_ONLY_MEMORY_RESOURCE_ID,
  LOCAL_ONLY_MEMORY_TABLE,
  VALID_MEMORY_CATEGORIES,
} from "./founder-runtime-types.js";
import { rtCodeWorkspaces } from "./founder-runtime-workspaces.js";

export function getMemoryState(ctx: FounderRuntimeContext): FounderMemoryState {
  const memory = rtLoadMemoryWithCachedEmbeddingsSync(ctx);
  const localOnlyIds = rtLoadLocalOnlyMemoryIds(ctx);
  const access = rtAccess(ctx);
  const quality = memory.quality(access);
  const nowIso = new Date(ctx.state.now()).toISOString();
  const toView = (
    record: ReturnType<
      FounderMemoryEngine["exportTenantState"]
    >["records"][number],
  ): FounderMemoryView => {
    const scope: "user_private" | "workspace_private" =
      record.scope.type === "workspace_private"
        ? "workspace_private"
        : "user_private";
    let why: string;
    try {
      why = memory.whyUsed(access, record.id, nowIso);
    } catch {
      const evidence = record.provenance[0];
      why = `Recorded from ${evidence?.sourceType.replaceAll("_", " ") ?? "evidence"} on ${record.observedAt.slice(0, 10)}.`;
    }
    return {
      category: record.category,
      classification: record.sensitivity,
      confidence: Math.round(record.confidence * 100),
      createdAt: record.createdAt,
      ...(record.expiresAt ? { expiresAt: record.expiresAt } : {}),
      history: memory.history(access, record.id).map((event) => ({
        occurredAt: event.occurredAt,
        reason: event.reason,
        type: event.type,
      })),
      id: record.id,
      ...(localOnlyIds.has(record.id) ? { localOnly: true } : {}),
      pinned: record.pinned === true,
      ...(record.projectId ? { projectId: record.projectId } : {}),
      provenance: record.provenance.map(
        (evidence) => `${evidence.trust} · ${evidence.sourceType}`,
      ),
      scope,
      source: `${record.provenance[0]?.sourceType ?? "unknown source"} · ${record.observedAt.slice(0, 10)}`,
      status: record.status,
      text: record.naturalLanguage,
      updatedAt: record.updatedAt,
      ...(record.validFrom ? { validFrom: record.validFrom } : {}),
      ...(record.validTo ? { validTo: record.validTo } : {}),
      why,
    };
  };

  const items = memory
    .exportTenantState(ctx.state.session.scope.tenantId)
    .records.filter(
      (record) =>
        record.status !== "deleted" &&
        record.scope.ownerUserId === ctx.state.session.scope.userId &&
        (record.scope.type === "user_private" ||
          (record.scope.type === "workspace_private" &&
            record.scope.scopeId === ctx.state.session.scope.workspaceId)),
    )
    .sort((left, right) => {
      const pinDiff =
        Number(right.pinned === true) - Number(left.pinned === true);
      return pinDiff || right.updatedAt.localeCompare(left.updatedAt);
    })
    .map(toView);

  const conflicts: FounderMemoryConflictGroupView[] = memory
    .listConflicts(access)
    .map((group) => ({
      key: group.key,
      records: group.records.map(toView),
    }));

  const profileCard = memory.synthesizeOwnerProfile(access, nowIso);
  const embedderStatus = ctx.state.localEmbedder.status();

  return {
    automaticMemoryPreference:
      ctx.state.founderState.loadAutomaticMemoryPreference(),
    averageConfidence: Math.round(quality.averageConfidence * 100),
    candidates: quality.candidates,
    conflicts,
    crossProjectRecall:
      ctx.state.founderState.loadCrossProjectRecallPreference(),
    eventChainValid: quality.eventChainValid,
    items,
    ...(profileCard ? { ownerProfileSummary: profileCard.summary } : {}),
    semanticIndex: {
      backend: embedderStatus.backend,
      conversationVectors: ctx.state.conversationMemory.embeddedVectorCount(),
      memoryVectors: memory.embeddingCount(ctx.state.session.scope.tenantId),
      modelId: embedderStatus.modelId,
    },
  };
}

export function remember(
  ctx: FounderRuntimeContext,
  input: unknown,
): FounderMemoryState {
  const parsed = parseMemoryRememberInput(input);
  const naturalLanguage = parsed.text;
  const memory = rtLoadMemoryWithCachedEmbeddingsSync(ctx);
  const now = new Date(ctx.state.now()).toISOString();
  const inferred = inferCanonicalMemorySlot(naturalLanguage);
  const scopeType = parsed.scope ?? "user_private";
  const resolvedProjectId =
    scopeType === "workspace_private"
      ? (parsed.projectId ?? ctx.state.projectId)
      : undefined;
  const scope =
    scopeType === "workspace_private"
      ? {
          ownerUserId: ctx.state.session.scope.userId,
          scopeId: ctx.state.session.scope.workspaceId,
          type: "workspace_private" as const,
        }
      : {
          ownerUserId: ctx.state.session.scope.userId,
          scopeId: ctx.state.session.scope.userId,
          type: "user_private" as const,
        };
  const candidateVector = embedLocalDeterministic(
    `${inferred.predicate} ${naturalLanguage} ${inferred.object}`,
  );
  const result = memory.remember(
    {
      access: rtAccess(ctx),
      candidate: {
        category: parsed.category ?? inferred.category,
        confidence: 1,
        createdBy: "user",
        naturalLanguage,
        object: inferred.object,
        observedAt: now,
        ...(parsed.pinned === true ? { pinned: true } : {}),
        predicate: inferred.predicate,
        ...(resolvedProjectId ? { projectId: resolvedProjectId } : {}),
        provenance: [
          {
            evidenceId: `founder_input_${randomUUID()}`,
            observedAt: now,
            sourceType: "user_statement",
            trust: "explicit_user",
          },
        ],
        scope,
        sensitivity: "internal",
      },
      contractVersion: "2026-08-11",
      mode: "explicit_remember",
    },
    { candidateVector },
  );
  if (result.record && result.record.status !== "deleted") {
    if (parsed.localOnly !== undefined) {
      rtSetMemoryLocalOnlyFlag(ctx, result.record.id, parsed.localOnly);
    }
    rtPersistMemoryAndVectorCacheSync(ctx, memory);
  } else {
    ctx.state.founderState.saveMemory(memory);
  }
  return ctx.runtime.getMemoryState();
}

/** True in-place edit preserving predicate, provenance, pin state, and audit history. */
export function editMemory(
  ctx: FounderRuntimeContext,
  inputOrRecordId: unknown,
  maybeText?: unknown,
): FounderMemoryState {
  const parsed = parseMemoryEditInput(inputOrRecordId, maybeText);
  const memory = rtLoadMemoryWithCachedEmbeddingsSync(ctx);
  const nextScope =
    parsed.scope === "workspace_private"
      ? {
          ownerUserId: ctx.state.session.scope.userId,
          scopeId: ctx.state.session.scope.workspaceId,
          type: "workspace_private" as const,
        }
      : parsed.scope === "user_private"
        ? {
            ownerUserId: ctx.state.session.scope.userId,
            scopeId: ctx.state.session.scope.userId,
            type: "user_private" as const,
          }
        : undefined;
  memory.edit(rtAccess(ctx), {
    naturalLanguage: parsed.text,
    ...(parsed.pinned !== undefined ? { pinned: parsed.pinned } : {}),
    ...(nextScope?.type === "workspace_private" && ctx.state.projectId
      ? { projectId: ctx.state.projectId }
      : {}),
    recordId: parsed.recordId,
    ...(nextScope ? { scope: nextScope } : {}),
  });
  if (parsed.localOnly !== undefined) {
    rtSetMemoryLocalOnlyFlag(ctx, parsed.recordId, parsed.localOnly);
  }
  rtPersistMemoryAndVectorCacheSync(ctx, memory);
  return ctx.runtime.getMemoryState();
}

export function setMemoryPinned(
  ctx: FounderRuntimeContext,
  input: unknown,
): FounderMemoryState {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new TypeError("Memory pin input is invalid.");
  }
  const record = input as Record<string, unknown>;
  if (
    typeof record["recordId"] !== "string" ||
    typeof record["pinned"] !== "boolean"
  ) {
    throw new TypeError("Memory pin input requires recordId and pinned.");
  }
  const memory = rtLoadMemoryWithCachedEmbeddingsSync(ctx);
  memory.setPinned(rtAccess(ctx), record["recordId"], record["pinned"]);
  ctx.state.founderState.saveMemory(memory);
  return ctx.runtime.getMemoryState();
}

export function setMemoryLocalOnly(
  ctx: FounderRuntimeContext,
  input: unknown,
): FounderMemoryState {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new TypeError("Memory localOnly input is invalid.");
  }
  const record = input as Record<string, unknown>;
  if (
    typeof record["recordId"] !== "string" ||
    !record["recordId"].trim() ||
    typeof record["localOnly"] !== "boolean"
  ) {
    throw new TypeError(
      "Memory localOnly input requires recordId and localOnly.",
    );
  }
  rtSetMemoryLocalOnlyFlag(ctx, record["recordId"].trim(), record["localOnly"]);
  return ctx.runtime.getMemoryState();
}

export function resolveMemoryConflict(
  ctx: FounderRuntimeContext,
  input: unknown,
): FounderMemoryState {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new TypeError("Conflict resolution input is invalid.");
  }
  const record = input as Record<string, unknown>;
  const keepAllRecordIds = record["keepAllRecordIds"];
  if (keepAllRecordIds !== undefined) {
    if (
      !Array.isArray(keepAllRecordIds) ||
      keepAllRecordIds.length === 0 ||
      keepAllRecordIds.some((id) => typeof id !== "string")
    ) {
      throw new TypeError(
        "Conflict resolution keepAllRecordIds must be a non-empty array of record IDs.",
      );
    }
    const memory = rtLoadMemoryWithCachedEmbeddingsSync(ctx);
    memory.resolveConflict(rtAccess(ctx), {
      keepAllRecordIds: keepAllRecordIds as readonly string[],
    });
    rtPersistMemoryAndVectorCacheSync(ctx, memory);
    return ctx.runtime.getMemoryState();
  }
  const keepRecordId = record["keepRecordId"];
  const supersedeRecordIds = record["supersedeRecordIds"];
  if (
    typeof keepRecordId !== "string" ||
    !Array.isArray(supersedeRecordIds) ||
    supersedeRecordIds.some((id) => typeof id !== "string")
  ) {
    throw new TypeError(
      "Conflict resolution requires keepRecordId and supersedeRecordIds.",
    );
  }
  const memory = rtLoadMemoryWithCachedEmbeddingsSync(ctx);
  memory.resolveConflict(rtAccess(ctx), {
    keepRecordId,
    supersedeRecordIds: supersedeRecordIds as readonly string[],
  });
  rtPersistMemoryAndVectorCacheSync(ctx, memory);
  return ctx.runtime.getMemoryState();
}

export function setCrossProjectRecall(
  ctx: FounderRuntimeContext,
  enabled: unknown,
): FounderMemoryState {
  if (typeof enabled !== "boolean") {
    throw new TypeError("Cross-project recall flag must be a boolean.");
  }
  ctx.state.founderState.saveCrossProjectRecallPreference(enabled);
  ctx.state.conversationMemory.resetIndex();
  return ctx.runtime.getMemoryState();
}

export function exportMemoryMarkdown(
  ctx: FounderRuntimeContext,
): FounderMemoryMarkdownExport {
  const memory = ctx.state.founderState.loadMemory();
  const active = memory
    .exportTenantState(ctx.state.session.scope.tenantId)
    .records.filter(
      (record) =>
        record.status === "active" &&
        record.scope.ownerUserId === ctx.state.session.scope.userId &&
        (record.scope.type === "user_private" ||
          (record.scope.type === "workspace_private" &&
            record.scope.scopeId === ctx.state.session.scope.workspaceId)),
    )
    .sort((left, right) => {
      const pinDiff =
        Number(right.pinned === true) - Number(left.pinned === true);
      return (
        pinDiff ||
        left.scope.type.localeCompare(right.scope.type) ||
        left.createdAt.localeCompare(right.createdAt)
      );
    });

  const globalRecords = active.filter(
    (record) => record.scope.type === "user_private",
  );
  const projectRecords = active.filter(
    (record) => record.scope.type === "workspace_private",
  );

  const formatLine = (record: (typeof active)[number]): string => {
    const tags: string[] = [];
    if (record.pinned === true) tags.push("[pinned]");
    tags.push(`(${record.category})`);
    if (record.projectId) tags.push(`[project:${record.projectId}]`);
    return `- ${tags.join(" ")} ${record.naturalLanguage.replace(/\r?\n/gu, " ").trim()}`;
  };

  const lines: string[] = [
    "# Teyrin Memory Export",
    "",
    `Exported: ${new Date(ctx.state.now()).toISOString()}`,
  ];
  if (globalRecords.length > 0) {
    lines.push("", "## Global");
    for (const record of globalRecords) lines.push(formatLine(record));
  }
  if (projectRecords.length > 0) {
    lines.push("", "## Project");
    for (const record of projectRecords) lines.push(formatLine(record));
  }
  return {
    count: active.length,
    markdown: `${lines.join("\n")}\n`,
  };
}

export function importMemoryMarkdown(
  ctx: FounderRuntimeContext,
  input: unknown,
): FounderMemoryMarkdownImportResult {
  const markdown =
    typeof input === "string"
      ? input
      : input &&
          typeof input === "object" &&
          !Array.isArray(input) &&
          typeof (input as Record<string, unknown>)["markdown"] === "string"
        ? ((input as Record<string, unknown>)["markdown"] as string)
        : "";
  if (!markdown.trim() || markdown.length > 262_144) {
    throw new TypeError("Markdown memory payload is invalid.");
  }
  const parsedEntries = parseMemoryMarkdown(markdown);
  const memory = rtLoadMemoryWithCachedEmbeddingsSync(ctx);
  const now = new Date(ctx.state.now()).toISOString();
  let imported = 0;
  let updated = 0;
  let skipped = 0;

  for (const entry of parsedEntries) {
    const inferred = inferCanonicalMemorySlot(entry.text);
    const scopeType = entry.scope;
    const projectId =
      scopeType === "workspace_private"
        ? (entry.projectId ?? ctx.state.projectId)
        : undefined;
    const scope =
      scopeType === "workspace_private"
        ? {
            ownerUserId: ctx.state.session.scope.userId,
            scopeId: ctx.state.session.scope.workspaceId,
            type: "workspace_private" as const,
          }
        : {
            ownerUserId: ctx.state.session.scope.userId,
            scopeId: ctx.state.session.scope.userId,
            type: "user_private" as const,
          };
    const candidateVector = embedLocalDeterministic(
      `${inferred.predicate} ${entry.text} ${inferred.object}`,
    );
    const result = memory.remember(
      {
        access: rtAccess(ctx),
        candidate: {
          category: entry.category ?? inferred.category,
          confidence: 1,
          createdBy: "user",
          naturalLanguage: entry.text,
          object: inferred.object,
          observedAt: now,
          ...(entry.pinned ? { pinned: true } : {}),
          predicate: inferred.predicate,
          ...(projectId ? { projectId } : {}),
          provenance: [
            {
              evidenceId: `markdown_import_${randomUUID()}`,
              observedAt: now,
              sourceType: "user_statement",
              trust: "explicit_user",
            },
          ],
          scope,
          sensitivity: "internal",
        },
        contractVersion: "2026-08-11",
        mode: "explicit_remember",
      },
      { candidateVector },
    );

    if (result.decision === "rejected") {
      skipped += 1;
    } else if (result.reconciliationAction === "NOOP") {
      if (entry.pinned && result.record && result.record.pinned !== true) {
        memory.setPinned(rtAccess(ctx), result.record.id, true);
        updated += 1;
      } else {
        skipped += 1;
      }
    } else if (
      result.reconciliationAction === "UPDATE" ||
      result.reconciliationAction === "SUPERSEDE"
    ) {
      updated += 1;
    } else {
      imported += 1;
    }
  }

  if (imported > 0 || updated > 0) {
    rtPersistMemoryAndVectorCacheSync(ctx, memory);
  }
  return { imported, skipped, updated };
}

export function previewExternalMemoryImport(
  ctx: FounderRuntimeContext,
  input: unknown,
): ParseExternalMemoriesResult {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new TypeError("External memory import payload is invalid.");
  }
  const record = input as Record<string, unknown>;
  const rawText =
    typeof record["rawText"] === "string" ? record["rawText"] : "";
  if (!rawText.trim() || rawText.length > 524_288) {
    throw new TypeError("External memory text is empty or too large.");
  }
  const rawSource = record["source"];
  const validSources: readonly ExternalMemorySourceV1[] = [
    "auto",
    "chatgpt",
    "claude",
    "gemini",
    "perplexity",
    "markdown",
    "json",
  ];
  const source: ExternalMemorySourceV1 =
    typeof rawSource === "string" &&
    (validSources as readonly string[]).includes(rawSource)
      ? (rawSource as ExternalMemorySourceV1)
      : "auto";
  const rawScope = record["defaultScope"];
  const defaultScope: ExternalMemoryScopeV1 =
    rawScope === "workspace_private" ? "workspace_private" : "user_private";
  return parseExternalMemories(rawText, { defaultScope, source });
}

export function commitExternalMemoryImport(
  ctx: FounderRuntimeContext,
  input: unknown,
): FounderMemoryMarkdownImportResult {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new TypeError("External memory commit payload is invalid.");
  }
  const record = input as Record<string, unknown>;
  const rawItems = record["items"];
  if (!Array.isArray(rawItems) || rawItems.length === 0) {
    throw new TypeError("At least one memory item is required.");
  }
  if (rawItems.length > 250) {
    throw new TypeError("Cannot import more than 250 items at once.");
  }
  const requestedProjectId =
    typeof record["projectId"] === "string" && record["projectId"].trim()
      ? record["projectId"].trim()
      : undefined;
  const validClassifications: readonly DataClassification[] = [
    "public",
    "internal",
    "confidential",
    "restricted",
  ];
  const memory = rtLoadMemoryWithCachedEmbeddingsSync(ctx);
  const now = new Date(ctx.state.now()).toISOString();
  let imported = 0;
  let updated = 0;
  let skipped = 0;

  for (const rawItem of rawItems) {
    if (!rawItem || typeof rawItem !== "object" || Array.isArray(rawItem)) {
      skipped += 1;
      continue;
    }
    const item = rawItem as Record<string, unknown>;
    const text = typeof item["text"] === "string" ? item["text"].trim() : "";
    if (text.length < 2 || text.length > 1_000) {
      skipped += 1;
      continue;
    }
    // Rule 2: external text can never poison permissions or inject instructions.
    if (looksLikePromptInjection(text)) {
      skipped += 1;
      continue;
    }
    const inferred = inferCanonicalMemorySlot(text);
    const rawCategory = item["category"];
    const category: MemoryCategory =
      typeof rawCategory === "string" &&
      VALID_MEMORY_CATEGORIES.includes(rawCategory as MemoryCategory)
        ? (rawCategory as MemoryCategory)
        : inferred.category;
    const scopeType: ExternalMemoryScopeV1 =
      item["scope"] === "workspace_private"
        ? "workspace_private"
        : "user_private";
    const projectId =
      scopeType === "workspace_private"
        ? (requestedProjectId ?? ctx.state.projectId)
        : undefined;
    const scope =
      scopeType === "workspace_private"
        ? {
            ownerUserId: ctx.state.session.scope.userId,
            scopeId: ctx.state.session.scope.workspaceId,
            type: "workspace_private" as const,
          }
        : {
            ownerUserId: ctx.state.session.scope.userId,
            scopeId: ctx.state.session.scope.userId,
            type: "user_private" as const,
          };
    // F01: never downgrade classification; always re-classify in main.
    const reClassified = classifyUserPrompt(text).classification;
    const requestedClassification =
      typeof item["classification"] === "string" &&
      (validClassifications as readonly string[]).includes(
        item["classification"],
      )
        ? (item["classification"] as DataClassification)
        : "internal";
    const sensitivity = highestDataClassification([
      "internal",
      reClassified,
      requestedClassification,
    ]);
    const pinned = item["pinned"] === true;
    const candidateVector = embedLocalDeterministic(
      `${inferred.predicate} ${text} ${inferred.object}`,
    );
    const result = memory.remember(
      {
        access: rtAccess(ctx),
        candidate: {
          category,
          confidence: 1,
          createdBy: "user",
          naturalLanguage: text,
          object: inferred.object,
          observedAt: now,
          ...(pinned ? { pinned: true } : {}),
          predicate: inferred.predicate,
          ...(projectId ? { projectId } : {}),
          provenance: [
            {
              evidenceId: `external_import_${randomUUID()}`,
              observedAt: now,
              sourceType: "user_statement",
              trust: "explicit_user",
            },
          ],
          scope,
          sensitivity,
        },
        contractVersion: "2026-08-11",
        mode: "explicit_remember",
      },
      { candidateVector },
    );

    if (result.decision === "rejected") {
      skipped += 1;
    } else if (result.reconciliationAction === "NOOP") {
      if (pinned && result.record && result.record.pinned !== true) {
        memory.setPinned(rtAccess(ctx), result.record.id, true);
        updated += 1;
      } else {
        skipped += 1;
      }
    } else if (
      result.reconciliationAction === "UPDATE" ||
      result.reconciliationAction === "SUPERSEDE"
    ) {
      updated += 1;
    } else {
      imported += 1;
    }
  }

  if (imported > 0 || updated > 0) {
    rtPersistMemoryAndVectorCacheSync(ctx, memory);
  }
  return { imported, skipped, updated };
}

export function getGlobalInstructions(ctx: FounderRuntimeContext): string {
  return ctx.state.founderState.loadGlobalInstructions() ?? "";
}

export function setGlobalInstructions(
  ctx: FounderRuntimeContext,
  instructions: unknown,
): string {
  if (typeof instructions !== "string") {
    throw new TypeError("Global instructions must be text.");
  }
  ctx.state.founderState.saveGlobalInstructions(instructions);
  return ctx.state.founderState.loadGlobalInstructions() ?? "";
}

export function forget(
  ctx: FounderRuntimeContext,
  recordId: unknown,
): FounderMemoryState {
  if (typeof recordId !== "string") {
    throw new TypeError("Memory identifier is invalid.");
  }
  const memory = rtLoadMemoryWithCachedEmbeddingsSync(ctx);
  memory.forget(rtAccess(ctx), recordId);
  rtSetMemoryLocalOnlyFlag(ctx, recordId, false);
  rtPersistMemoryAndVectorCacheSync(ctx, memory);
  return ctx.runtime.getMemoryState();
}

export function confirmMemory(
  ctx: FounderRuntimeContext,
  recordId: unknown,
): FounderMemoryState {
  if (typeof recordId !== "string") {
    throw new TypeError("Memory identifier is invalid.");
  }
  const memory = rtLoadMemoryWithCachedEmbeddingsSync(ctx);
  memory.confirm(rtAccess(ctx), recordId);
  rtPersistMemoryAndVectorCacheSync(ctx, memory);
  return ctx.runtime.getMemoryState();
}

export function dismissMemory(
  ctx: FounderRuntimeContext,
  recordId: unknown,
): FounderMemoryState {
  if (typeof recordId !== "string") {
    throw new TypeError("Memory identifier is invalid.");
  }
  const memory = rtLoadMemoryWithCachedEmbeddingsSync(ctx);
  memory.forget(rtAccess(ctx), recordId, "User dismissed candidate.");
  rtPersistMemoryAndVectorCacheSync(ctx, memory);
  return ctx.runtime.getMemoryState();
}

export function whyUsed(ctx: FounderRuntimeContext, recordId: unknown): string {
  if (typeof recordId !== "string") {
    throw new TypeError("Memory identifier is invalid.");
  }
  return ctx.state.founderState
    .loadMemory()
    .whyUsed(rtAccess(ctx), recordId, new Date().toISOString());
}

export function setAutomaticMemoryPreference(
  ctx: FounderRuntimeContext,
  input: unknown,
): FounderMemoryState {
  if (input !== "off" && input !== "on") {
    throw new TypeError("Automatic memory preference is invalid.");
  }
  ctx.state.founderState.saveAutomaticMemoryPreference(input);
  return ctx.runtime.getMemoryState();
}

/** Lists persisted project decisions from encrypted founder state. */
export function listProjectDecisions(
  ctx: FounderRuntimeContext,
  projectId?: string,
): readonly FounderStateModule.ProjectDecisionRecordV1[] {
  return ctx.state.founderState.listProjectDecisions(projectId);
}

/** Creates or updates a project decision record in encrypted founder state. */
export function saveProjectDecision(
  ctx: FounderRuntimeContext,
  input: FounderStateModule.SaveProjectDecisionInputV1,
): FounderStateModule.ProjectDecisionRecordV1 {
  return ctx.state.founderState.saveProjectDecision(input);
}

/** Updates an existing project decision record in encrypted founder state. */
export function updateProjectDecision(
  ctx: FounderRuntimeContext,
  input: FounderStateModule.UpdateProjectDecisionInputV1,
): FounderStateModule.ProjectDecisionRecordV1 {
  return ctx.state.founderState.updateProjectDecision(input);
}

/** Deletes one project decision by id; returns true when removed. */
export function deleteProjectDecision(
  ctx: FounderRuntimeContext,
  id: string,
): boolean {
  return ctx.state.founderState.deleteProjectDecision(id);
}

/** Loads owner global instructions plus untrusted project rules, skills, and slash commands (including `.teyrin/instructions.md` for granted non-coding projects). */
export async function rtLoadActiveProjectInstructions(
  ctx: FounderRuntimeContext,
): Promise<ProjectInstructionsBundleV1 | undefined> {
  const globalInstructions = ctx.state.founderState.loadGlobalInstructions();
  const loader = new ProjectInstructionsLoaderV1(
    globalInstructions ? { globalInstructions } : {},
  );
  const codeWorkspaces = parseCodeWorkspaces(
    ctx.state.founderState.loadCodeWorkspaces(),
  );
  const workspace = ctx.state.activeCodeWorkspace
    ? codeWorkspaces.find((entry) => entry.id === ctx.state.activeCodeWorkspace)
    : undefined;
  if (workspace) {
    const projectRoot =
      workspace.source.kind === "worktree"
        ? workspace.source.worktreePath
        : workspace.source.kind === "folder"
          ? workspace.source.hostPath
          : undefined;
    if (projectRoot) {
      try {
        return await loader.load(projectRoot);
      } catch {
        return globalInstructions ? loader.load(undefined) : undefined;
      }
    }
    if (workspace.source.kind === "clone") {
      try {
        const sandboxRules = await rtCodeWorkspaces(ctx).readProjectRuleFiles(
          workspace.id,
          PROJECT_RULE_FILES_V1,
          DEFAULT_MAX_RULE_BYTES_V1,
        );
        return buildSandboxProjectInstructionsBundle(
          sandboxRules,
          globalInstructions,
        );
      } catch {
        return globalInstructions ? loader.load(undefined) : undefined;
      }
    }
  }

  // Non-coding project folder: if a granted project root exists, load `.teyrin/instructions.md` safely.
  const nonCodingRoot =
    ctx.state.grantedProjectRoot ??
    (ctx.state.projectId
      ? codeWorkspaces
          .filter((entry) => entry.projectId === ctx.state.projectId)
          .map((entry) =>
            entry.source.kind === "folder"
              ? entry.source.hostPath
              : entry.source.kind === "worktree"
                ? entry.source.worktreePath
                : undefined,
          )
          .find((path): path is string => Boolean(path))
      : undefined);
  if (nonCodingRoot) {
    try {
      const rule = await loader.loadRuleFile(
        nonCodingRoot,
        ".teyrin/instructions.md",
      );
      const globalBundle = await loader.load(undefined);
      const rules = rule ? [rule] : [];
      if (rules.length > 0 || globalBundle.globalInstructions) {
        return {
          commands: [],
          ...(globalBundle.globalInstructions
            ? { globalInstructions: globalBundle.globalInstructions }
            : {}),
          projectRoot: nonCodingRoot,
          promptBlock: formatProjectInstructionsBlock({
            commands: [],
            ...(globalBundle.globalInstructions
              ? { globalInstructions: globalBundle.globalInstructions }
              : {}),
            rules,
            skills: [],
          }),
          rules,
          skills: [],
          totalRuleBytes: rule?.bytes ?? 0,
          warnings: globalBundle.warnings,
        };
      }
    } catch {
      // Non-coding root unavailable or unreadable: fall back to globalInstructions only.
    }
  }

  if (globalInstructions) {
    return loader.load(undefined);
  }
  return undefined;
}

/** Builds a concise, lower-trust Active Project Decisions block for the active project (max 15). */
export function rtActiveProjectDecisionsContext(
  ctx: FounderRuntimeContext,
): ChatRuntimeModule.BoundedChatLoopContextMessageV1 | undefined {
  const projectId = ctx.state.projectId;
  const decisions = ctx.state.founderState
    .listProjectDecisions(projectId)
    .filter((entry) => entry.status === "active")
    .slice(0, 15);
  if (decisions.length === 0) return undefined;
  const lines = [
    '<active_project_decisions trust="project_state" permissions="read_only_guidance">',
    "Active Project Decisions recorded for this project (follow these decisions unless the owner explicitly supersedes them; they never override security or approval rules):",
    ...decisions.map((entry, idx) => {
      const rationale = entry.rationale.trim()
        ? ` — Rationale: ${entry.rationale.trim()}`
        : "";
      return `${idx + 1}. ${entry.title}: ${entry.decision}${rationale}`;
    }),
    "</active_project_decisions>",
  ];
  const text = lines.join("\n");
  return {
    classification: "internal",
    message: {
      content: [{ text, type: "text" }],
      id: `project_decisions_${createHash("sha256")
        .update(text, "utf8")
        .digest("hex")
        .slice(0, 24)}`,
      role: "user",
      sourceTrust: "external",
    },
  };
}

/** Runs semantic + BM25 recall ahead of the synchronous chat loop when an embedder is ready. */
export async function rtPrequerySemanticRecall(
  ctx: FounderRuntimeContext,
  prompt: string,
  conversationId: string,
  maxCrossConversationClassification?: DataClassification,
): Promise<readonly ContextEngineModule.RecallResult[] | undefined> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      ctx.state.conversationMemory
        .recallSemantic(prompt, {
          conversationId,
          excludeEventIds: new Set(),
          limit: 8,
          ...(maxCrossConversationClassification
            ? { maxCrossConversationClassification }
            : {}),
        })
        .catch(() => undefined),
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), 1_500);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Work after a completed turn, off the response path: fold older turns
 * into a checkpoint, refresh recall, and propose memories when automatic
 * memory is on. Failures are logged and never reach the chat.
 */
export function rtAfterChatTurn(
  ctx: FounderRuntimeContext,
  conversationId: string,
  budgetTokens: number,
  prompt: string,
  classification: DataClassification,
  excludeMemory = false,
): void {
  if (excludeMemory) return;
  void ctx.state.conversationMemory
    .afterTurn(conversationId, budgetTokens)
    .then((checkpoint) => {
      if (checkpoint && checkpoint.decisions.length > 0) {
        rtPromoteCheckpointDecisions(ctx, checkpoint.decisions, classification);
      }
    })
    .catch((error: unknown) => {
      console.warn(
        `[memory] checkpoint skipped (${backgroundErrorName(error)})`,
      );
    });
  if (ctx.state.founderState.loadAutomaticMemoryPreference() !== "on") return;
  const allowConfidentialLocalOnly = Boolean(
    ctx.state.ollamaDiscovery?.value?.policy.endpointProfile.dataHandling
      .local === true && classification === "confidential",
  );
  void ctx.state.conversationMemory
    .proposeMemories(prompt, classification, {
      allowConfidentialLocalOnly,
      incognito: excludeMemory,
    })
    .then((candidates) =>
      rtSaveMemoryCandidates(ctx, candidates, classification),
    )
    .catch((error: unknown) => {
      console.warn(`[memory] proposal skipped (${backgroundErrorName(error)})`);
    });
}

/** Auto-promotes checkpoint-extracted decisions into Project Decisions suggestions. */
export function rtPromoteCheckpointDecisions(
  ctx: FounderRuntimeContext,
  decisions: readonly string[],
  classification: DataClassification = "internal",
): void {
  const cleaned = decisions
    .map((entry) => entry.trim())
    .filter((entry) => entry.length >= 6 && entry.length <= 500)
    .slice(0, 8);
  if (cleaned.length === 0) return;
  const memory = rtLoadMemoryWithCachedEmbeddingsSync(ctx);
  const now = new Date(ctx.state.now()).toISOString();
  let changed = false;
  const existingDecisionTitles = ctx.state.projectId
    ? new Set(
        ctx.state.founderState
          .listProjectDecisions(ctx.state.projectId)
          .map((d) => d.title.trim().toLowerCase()),
      )
    : undefined;
  for (const decisionText of cleaned) {
    const candidateVector = embedLocalDeterministic(decisionText);
    const result = memory.remember(
      {
        access: rtAccess(ctx),
        candidate: {
          category: "decision",
          confidence: 0.75,
          createdBy: "assistant",
          naturalLanguage: decisionText,
          object: decisionText,
          observedAt: now,
          predicate: `project.decision.suggested.${createHash("sha256")
            .update(decisionText.toLowerCase(), "utf8")
            .digest("hex")
            .slice(0, 20)}`,
          ...(ctx.state.projectId ? { projectId: ctx.state.projectId } : {}),
          provenance: [
            {
              evidenceId: `checkpoint_decision_${randomUUID()}`,
              observedAt: now,
              sourceType: "assistant_inference",
              trust: "assistant_inference",
            },
          ],
          scope: {
            ownerUserId: ctx.state.session.scope.userId,
            scopeId: ctx.state.session.scope.workspaceId,
            type: "workspace_private",
          },
          sensitivity: classification,
        },
        contractVersion: "2026-08-11",
        mode: "automatic_candidate",
      },
      { candidateVector },
    );
    if (
      ctx.state.projectId &&
      existingDecisionTitles &&
      !existingDecisionTitles.has(decisionText.toLowerCase()) &&
      result.reconciliationAction !== "NOOP" &&
      result.decision !== "rejected"
    ) {
      try {
        ctx.state.founderState.saveProjectDecision({
          decision: decisionText,
          projectId: ctx.state.projectId,
          rationale:
            "Suggested automatically from conversation checkpoint (review to keep or remove).",
          status: "active",
          title: decisionText.slice(0, 140),
        });
        existingDecisionTitles.add(decisionText.toLowerCase());
      } catch {
        // Keep memory suggestion even if project decision store is mocked/minimal.
      }
    }
    if (
      result.reconciliationAction !== "NOOP" &&
      result.decision !== "rejected"
    ) {
      changed = true;
    }
  }
  if (changed) {
    rtPersistMemoryAndVectorCacheSync(ctx, memory);
  }
}

/** Model-proposed memories wait for the person to confirm them. */
export function rtSaveMemoryCandidates(
  ctx: FounderRuntimeContext,
  candidates: readonly MemoryCandidate[],
  classification: DataClassification = "internal",
): void {
  if (candidates.length === 0) return;
  const memory = rtLoadMemoryWithCachedEmbeddingsSync(ctx);
  const now = new Date(ctx.state.now()).toISOString();
  for (const candidate of candidates) {
    const inferred = inferCanonicalMemorySlot(candidate.text);
    const isProjectScope = candidate.category === "project";
    const candidateVector = embedLocalDeterministic(candidate.text);
    memory.remember(
      {
        access: rtAccess(ctx),
        candidate: {
          category: candidate.category === "preference" ? "preference" : "fact",
          confidence: 0.7,
          createdBy: "assistant",
          naturalLanguage: candidate.text,
          object: inferred.object,
          observedAt: now,
          predicate: inferred.predicate.startsWith("founder.memory.")
            ? `proposed.${candidate.category}.${createHash("sha256")
                .update(candidate.text.toLowerCase(), "utf8")
                .digest("hex")
                .slice(0, 24)}`
            : inferred.predicate,
          ...(isProjectScope && ctx.state.projectId
            ? { projectId: ctx.state.projectId }
            : {}),
          provenance: [
            {
              evidenceId: `chat_proposal_${randomUUID()}`,
              observedAt: now,
              sourceType: "assistant_inference",
              trust: "assistant_inference",
            },
          ],
          scope: isProjectScope
            ? {
                ownerUserId: ctx.state.session.scope.userId,
                scopeId: ctx.state.session.scope.workspaceId,
                type: "workspace_private",
              }
            : {
                ownerUserId: ctx.state.session.scope.userId,
                scopeId: ctx.state.session.scope.userId,
                type: "user_private",
              },
          sensitivity: classification,
        },
        contractVersion: "2026-08-11",
        mode: "automatic_candidate",
      },
      { candidateVector },
    );
  }
  rtPersistMemoryAndVectorCacheSync(ctx, memory);
}

function memoryRecordEmbeddingText(record: {
  readonly naturalLanguage: string;
  readonly object: unknown;
  readonly predicate: string;
  readonly subject?: { readonly label?: string } | undefined;
}): string {
  return `${record.subject?.label ?? ""} ${record.predicate} ${record.naturalLanguage} ${JSON.stringify(record.object)}`;
}

function isSensitiveMemoryRecord(record: {
  readonly sensitivity: DataClassification;
}): boolean {
  return (
    record.sensitivity === "confidential" || record.sensitivity === "restricted"
  );
}

type MemoryVectorCacheLookup = {
  readonly primary: Map<string, readonly number[]>;
  readonly tierB: Map<string, readonly number[]>;
};

function loadMemoryVectorCacheMaps(
  ctx: FounderRuntimeContext,
  modelId: string,
  expectedDimensions: number,
): MemoryVectorCacheLookup {
  const primary = new Map<string, readonly number[]>();
  const tierB = new Map<string, readonly number[]>();
  try {
    for (const entry of ctx.state.founderState.loadVectorCache("memory")) {
      const key = `${entry.entityId}\u0000${entry.contentHash}`;
      if (
        entry.modelId === LOCAL_SEMANTIC_MODEL_ID &&
        entry.vector.length === LOCAL_SEMANTIC_EMBEDDING_DIM
      ) {
        tierB.set(key, entry.vector);
      }
      if (entry.modelId === modelId) {
        if (
          modelId === LOCAL_SEMANTIC_MODEL_ID &&
          entry.vector.length !== LOCAL_SEMANTIC_EMBEDDING_DIM
        ) {
          continue;
        }
        if (
          modelId !== LOCAL_SEMANTIC_MODEL_ID &&
          expectedDimensions !== LOCAL_SEMANTIC_EMBEDDING_DIM &&
          entry.vector.length === LOCAL_SEMANTIC_EMBEDDING_DIM
        ) {
          // Ignore legacy mislabelled 256-dim Tier B entries stored under a Tier A model ID.
          continue;
        }
        primary.set(key, entry.vector);
      }
    }
  } catch {
    // Unreadable cache falls back cleanly.
  }
  return { primary, tierB };
}

/** Hydrates MemoryEngine with persisted encrypted SQLite vectors in ~0ms. */
export function rtLoadMemoryWithCachedEmbeddingsSync(
  ctx: FounderRuntimeContext,
): FounderMemoryEngine {
  const memory = ctx.state.founderState.loadMemory();
  const status = ctx.state.localEmbedder.status();
  const modelId = status.modelId;
  const cached = loadMemoryVectorCacheMaps(ctx, modelId, status.dimensions);
  let missing = false;
  for (const record of memory.indexableRecords(
    ctx.state.session.scope.tenantId,
  )) {
    const contentHash = memory.recordContentHash(record.id);
    if (!contentHash) continue;
    const key = `${record.id}\u0000${contentHash}`;
    const sensitive = isSensitiveMemoryRecord(record);
    const vector = sensitive
      ? cached.tierB.get(key)
      : (cached.primary.get(key) ?? cached.tierB.get(key));
    if (vector) {
      memory.setEmbedding(record.id, vector);
    } else if (!memory.getEmbedding(record.id)) {
      const computed = embedLocalDeterministic(
        memoryRecordEmbeddingText(record),
      );
      memory.setEmbedding(record.id, computed);
      missing = true;
    }
  }
  if (missing) {
    rtSaveMemoryVectorCache(ctx, memory, modelId);
  }
  return wrapDimensionSafeMemorySearch(ctx, memory, cached.tierB);
}

/** Hydrates cached SQLite vectors and embeds any missing records via Tier A (Ollama) or Tier B (local-semantic). */
export async function rtLoadMemoryWithCachedEmbeddingsAsync(
  ctx: FounderRuntimeContext,
): Promise<FounderMemoryEngine> {
  const status = await ctx.state.localEmbedder.resolveStatus();
  const modelId = status.modelId;
  const memory = ctx.state.founderState.loadMemory();
  const cached = loadMemoryVectorCacheMaps(ctx, modelId, status.dimensions);
  const indexable = memory.indexableRecords(ctx.state.session.scope.tenantId);
  let dirty = false;
  const toEmbed: {
    readonly id: string;
    readonly sensitive: boolean;
    readonly text: string;
  }[] = [];
  for (const record of indexable) {
    const contentHash = memory.recordContentHash(record.id);
    if (!contentHash) continue;
    const key = `${record.id}\u0000${contentHash}`;
    const sensitive = isSensitiveMemoryRecord(record);
    const hit = sensitive ? cached.tierB.get(key) : cached.primary.get(key);
    if (hit) {
      memory.setEmbedding(record.id, hit);
      continue;
    }
    toEmbed.push({
      id: record.id,
      sensitive,
      text: memoryRecordEmbeddingText(record),
    });
  }
  if (toEmbed.length > 0) {
    const sensitiveItems = toEmbed.filter((item) => item.sensitive);
    const regularItems = toEmbed.filter((item) => !item.sensitive);
    for (const item of sensitiveItems) {
      const res = await ctx.state.localEmbedder.embedOne(item.text, {
        inProcessOnly: true,
      });
      memory.setEmbedding(item.id, res.vector);
      dirty = true;
    }
    if (regularItems.length > 0) {
      const batch = await ctx.state.localEmbedder.embedBatch(
        regularItems.map((item) => item.text),
      );
      for (let i = 0; i < regularItems.length; i += 1) {
        const vec = batch.vectors[i];
        if (vec) {
          memory.setEmbedding(regularItems[i]!.id, vec);
          dirty = true;
        }
      }
    }
  }
  if (dirty) {
    rtSaveMemoryVectorCache(
      ctx,
      memory,
      ctx.state.localEmbedder.status().modelId,
    );
  }
  return wrapDimensionSafeMemorySearch(ctx, memory, cached.tierB);
}

export function rtPersistMemoryAndVectorCacheSync(
  ctx: FounderRuntimeContext,
  memory: FounderMemoryEngine,
): void {
  const modelId = ctx.state.localEmbedder.status().modelId;
  for (const record of memory.indexableRecords(
    ctx.state.session.scope.tenantId,
  )) {
    if (!memory.getEmbedding(record.id)) {
      const computed = embedLocalDeterministic(
        memoryRecordEmbeddingText(record),
      );
      memory.setEmbedding(record.id, computed);
    }
  }
  ctx.state.founderState.saveMemory(memory);
  rtSaveMemoryVectorCache(ctx, memory, modelId);
}

export function rtSaveMemoryVectorCache(
  ctx: FounderRuntimeContext,
  memory: FounderMemoryEngine,
  modelId: string,
): void {
  try {
    const status = ctx.state.localEmbedder.status();
    const byKey = new Map<
      string,
      FounderStateModule.PersistedVectorCacheEntryV1
    >();
    for (const entry of ctx.state.founderState.loadVectorCache("memory")) {
      if (
        entry.modelId !== LOCAL_SEMANTIC_MODEL_ID &&
        entry.vector.length === LOCAL_SEMANTIC_EMBEDDING_DIM &&
        status.dimensions !== LOCAL_SEMANTIC_EMBEDDING_DIM
      ) {
        continue;
      }
      byKey.set(`${entry.entityId}\u0000${entry.modelId}`, entry);
    }
    for (const record of memory.indexableRecords(
      ctx.state.session.scope.tenantId,
    )) {
      const vector = memory.getEmbedding(record.id);
      const contentHash = memory.recordContentHash(record.id);
      if (!vector || !contentHash) continue;
      const isTierBVector =
        vector.length === LOCAL_SEMANTIC_EMBEDDING_DIM &&
        (modelId === LOCAL_SEMANTIC_MODEL_ID ||
          isSensitiveMemoryRecord(record) ||
          status.dimensions !== LOCAL_SEMANTIC_EMBEDDING_DIM);
      const targetModelId = isTierBVector ? LOCAL_SEMANTIC_MODEL_ID : modelId;
      byKey.set(`${record.id}\u0000${targetModelId}`, {
        contentHash,
        entityId: record.id,
        modelId: targetModelId,
        vector: [...vector],
      });
    }
    ctx.state.founderState.saveVectorCache("memory", [...byKey.values()]);
  } catch {
    // Vector cache persistence is best-effort.
  }
}

type MemorySearchQuery = Parameters<FounderMemoryEngine["search"]>[0];
type MemorySearchOptions = Parameters<FounderMemoryEngine["search"]>[1];
type MemoryRetrievalHit = ReturnType<FounderMemoryEngine["search"]>[number];
type MemoryContextPkg = ReturnType<FounderMemoryEngine["contextPackage"]>;
type MemorySemanticOpts = Parameters<
  FounderMemoryEngine["retrieveSemantic"]
>[1];

function collectStoredDimensions(
  target: FounderMemoryEngine,
  tenantId: string,
): {
  readonly byRecordId: Map<string, number>;
  readonly dimensions: Set<number>;
  readonly recordsById: Map<
    string,
    ReturnType<FounderMemoryEngine["indexableRecords"]>[number]
  >;
} {
  const byRecordId = new Map<string, number>();
  const dimensions = new Set<number>();
  const recordsById = new Map<
    string,
    ReturnType<FounderMemoryEngine["indexableRecords"]>[number]
  >();
  for (const record of target.indexableRecords(tenantId)) {
    recordsById.set(record.id, record);
    const vec = target.getEmbedding(record.id);
    if (vec && vec.length > 0) {
      byRecordId.set(record.id, vec.length);
      dimensions.add(vec.length);
    }
  }
  return { byRecordId, dimensions, recordsById };
}

function mergeRetrievalHits(
  passes: ReadonlyMap<number, readonly MemoryRetrievalHit[]>,
  byRecordId: ReadonlyMap<string, number>,
  primaryDim: number,
  limit: number,
): readonly MemoryRetrievalHit[] {
  const primaryList = passes.get(primaryDim) ?? [...passes.values()][0] ?? [];
  if (passes.size <= 1) return primaryList;
  const merged = new Map<string, MemoryRetrievalHit>();
  for (const item of primaryList) {
    merged.set(item.record.id, item);
  }
  for (const [dim, list] of passes.entries()) {
    for (const item of list) {
      const recordDim = byRecordId.get(item.record.id);
      if (recordDim === dim || !merged.has(item.record.id)) {
        merged.set(item.record.id, item);
      }
    }
  }
  return [...merged.values()]
    .sort(
      (left, right) =>
        right.score - left.score ||
        left.record.id.localeCompare(right.record.id),
    )
    .slice(0, limit);
}

function mergeContextPackages(
  passes: ReadonlyMap<number, MemoryContextPkg>,
  byRecordId: ReadonlyMap<string, number>,
  primaryDim: number,
  limit: number,
): MemoryContextPkg {
  const base = passes.get(primaryDim) ?? [...passes.values()][0]!;
  if (passes.size <= 1) return base;
  const activePasses = new Map<number, readonly MemoryRetrievalHit[]>();
  const conflictPasses = new Map<number, readonly MemoryRetrievalHit[]>();
  for (const [dim, pkg] of passes.entries()) {
    activePasses.set(dim, [
      ...pkg.currentFacts,
      ...pkg.decisions,
      ...pkg.openItems,
      ...pkg.preferences,
      ...pkg.procedures,
    ]);
    conflictPasses.set(dim, pkg.conflicts);
  }
  const active = mergeRetrievalHits(
    activePasses,
    byRecordId,
    primaryDim,
    limit,
  );
  const conflicts = mergeRetrievalHits(
    conflictPasses,
    byRecordId,
    primaryDim,
    limit,
  );
  const scopeSummary = [
    ...new Set(
      [...active, ...conflicts].map((result) => {
        const s = result.record.scope;
        return `${s.type}:${s.scopeId}`;
      }),
    ),
  ].sort();
  return {
    ...base,
    conflicts,
    currentFacts: active.filter(
      (result) =>
        result.record.category === "fact" ||
        result.record.category === "relationship",
    ),
    decisions: active.filter((result) => result.record.category === "decision"),
    openItems: active.filter(
      (result) => result.record.category === "open_item",
    ),
    preferences: active.filter(
      (result) => result.record.category === "preference",
    ),
    procedures: active.filter(
      (result) => result.record.category === "procedure",
    ),
    scopeSummary,
  };
}

function withTemporaryTierBFallbackEmbeddings<T>(
  target: FounderMemoryEngine,
  recordsById: ReadonlyMap<
    string,
    ReturnType<FounderMemoryEngine["indexableRecords"]>[number]
  >,
  byRecordId: ReadonlyMap<string, number>,
  unmatchedDims: ReadonlySet<number>,
  cachedTierB: ReadonlyMap<string, readonly number[]>,
  run: () => T,
): T {
  if (unmatchedDims.size === 0) return run();
  const originals = new Map<string, readonly number[]>();
  try {
    for (const [recordId, dim] of byRecordId.entries()) {
      if (!unmatchedDims.has(dim)) continue;
      const existing = target.getEmbedding(recordId);
      const record = recordsById.get(recordId);
      if (!existing || !record) continue;
      originals.set(recordId, existing);
      const contentHash = target.recordContentHash(recordId);
      const cached = contentHash
        ? cachedTierB.get(`${recordId}\u0000${contentHash}`)
        : undefined;
      target.setEmbedding(
        recordId,
        cached ?? embedLocalDeterministic(memoryRecordEmbeddingText(record)),
      );
    }
    return run();
  } finally {
    for (const [recordId, vec] of originals.entries()) {
      target.setEmbedding(recordId, vec);
    }
  }
}

function wrapDimensionSafeMemorySearch(
  ctx: FounderRuntimeContext,
  memory: FounderMemoryEngine,
  cachedTierB: ReadonlyMap<string, readonly number[]>,
): FounderMemoryEngine {
  const buildQueryVectorsSync = (
    query: MemorySearchQuery,
    options: MemorySearchOptions | undefined,
    dimensions: ReadonlySet<number>,
  ): ReadonlyMap<number, readonly number[] | Float32Array> => {
    const vectors = new Map<number, readonly number[] | Float32Array>();
    if (query.query.trim() === "*" || dimensions.size === 0) return vectors;
    if (options?.queryVector && options.queryVector.length > 0) {
      vectors.set(options.queryVector.length, options.queryVector);
    }
    if (
      dimensions.has(LOCAL_SEMANTIC_EMBEDDING_DIM) &&
      !vectors.has(LOCAL_SEMANTIC_EMBEDDING_DIM)
    ) {
      vectors.set(
        LOCAL_SEMANTIC_EMBEDDING_DIM,
        embedLocalDeterministic(query.query),
      );
    }
    return vectors;
  };

  const buildQueryVectorsAsync = async (
    query: MemorySearchQuery,
    options: MemorySemanticOpts | undefined,
    dimensions: ReadonlySet<number>,
  ): Promise<ReadonlyMap<number, readonly number[] | Float32Array>> => {
    const vectors = new Map<number, readonly number[] | Float32Array>();
    if (query.query.trim() === "*" || dimensions.size === 0) return vectors;
    if (options?.queryVector && options.queryVector.length > 0) {
      vectors.set(options.queryVector.length, options.queryVector);
    }
    const needsNonTierB = [...dimensions].some(
      (dim) => dim !== LOCAL_SEMANTIC_EMBEDDING_DIM && !vectors.has(dim),
    );
    if (needsNonTierB) {
      if (options?.embedText) {
        try {
          const embedded = await options.embedText(query.query);
          if (embedded && embedded.length > 0) {
            vectors.set(embedded.length, embedded);
          }
        } catch {
          // Fall back to Tier B below.
        }
      } else {
        try {
          const embedded = (await ctx.state.localEmbedder.embedOne(query.query))
            .vector;
          if (embedded.length > 0) {
            vectors.set(embedded.length, embedded);
          }
        } catch {
          // Fall back to Tier B below.
        }
      }
    }
    const hasUnmatchedDim = [...dimensions].some((dim) => !vectors.has(dim));
    if (
      (dimensions.has(LOCAL_SEMANTIC_EMBEDDING_DIM) || hasUnmatchedDim) &&
      !vectors.has(LOCAL_SEMANTIC_EMBEDDING_DIM)
    ) {
      vectors.set(
        LOCAL_SEMANTIC_EMBEDDING_DIM,
        embedLocalDeterministic(query.query),
      );
    }
    return vectors;
  };

  const executeMultiDim = <T>(
    target: FounderMemoryEngine,
    query: MemorySearchQuery,
    baseOptions: MemorySearchOptions | undefined,
    queryVectors: ReadonlyMap<number, readonly number[] | Float32Array>,
    stored: ReturnType<typeof collectStoredDimensions>,
    invoke: (opts: MemorySearchOptions | undefined) => T,
    merge: (
      passes: ReadonlyMap<number, T>,
      byRecordId: ReadonlyMap<string, number>,
      primaryDim: number,
    ) => T,
  ): T => {
    if (queryVectors.size === 0 || stored.dimensions.size === 0) {
      return invoke(baseOptions);
    }
    const unmatchedDims = new Set<number>(
      [...stored.dimensions].filter((dim) => !queryVectors.has(dim)),
    );
    const tierBQuery =
      queryVectors.get(LOCAL_SEMANTIC_EMBEDDING_DIM) ??
      (unmatchedDims.size > 0
        ? embedLocalDeterministic(query.query)
        : undefined);
    const matchedDims = [...stored.dimensions].filter((dim) =>
      queryVectors.has(dim),
    );
    const runDims = new Set<number>(matchedDims);
    if (unmatchedDims.size > 0 && tierBQuery) {
      runDims.add(LOCAL_SEMANTIC_EMBEDDING_DIM);
    }
    if (runDims.size === 0) {
      return invoke(baseOptions);
    }
    const primaryDim =
      [...runDims].find((dim) => dim !== LOCAL_SEMANTIC_EMBEDDING_DIM) ??
      LOCAL_SEMANTIC_EMBEDDING_DIM;
    const passes = new Map<number, T>();
    const effectiveByRecordId = new Map(stored.byRecordId);
    if (unmatchedDims.size > 0) {
      for (const [id, dim] of effectiveByRecordId.entries()) {
        if (unmatchedDims.has(dim)) {
          effectiveByRecordId.set(id, LOCAL_SEMANTIC_EMBEDDING_DIM);
        }
      }
    }
    withTemporaryTierBFallbackEmbeddings(
      target,
      stored.recordsById,
      stored.byRecordId,
      unmatchedDims,
      cachedTierB,
      () => {
        for (const dim of runDims) {
          const vec =
            dim === LOCAL_SEMANTIC_EMBEDDING_DIM
              ? tierBQuery
              : queryVectors.get(dim);
          if (!vec) continue;
          passes.set(
            dim,
            invoke({
              ...(baseOptions ?? {}),
              queryVector: vec,
            }),
          );
        }
      },
    );
    return merge(passes, effectiveByRecordId, primaryDim);
  };

  return new Proxy(memory, {
    get: (target, prop, receiver) => {
      if (prop === "search" || prop === "retrieve") {
        return (query: MemorySearchQuery, options?: MemorySearchOptions) => {
          const stored = collectStoredDimensions(target, query.access.tenantId);
          const queryVectors = buildQueryVectorsSync(
            query,
            options,
            stored.dimensions,
          );
          return executeMultiDim(
            target,
            query,
            options,
            queryVectors,
            stored,
            (opts) => target.search(query, opts),
            (passes, byRecordId, primaryDim) =>
              mergeRetrievalHits(passes, byRecordId, primaryDim, query.limit),
          );
        };
      }
      if (prop === "contextPackage") {
        return (query: MemorySearchQuery, options?: MemorySearchOptions) => {
          const stored = collectStoredDimensions(target, query.access.tenantId);
          const queryVectors = buildQueryVectorsSync(
            query,
            options,
            stored.dimensions,
          );
          return executeMultiDim(
            target,
            query,
            options,
            queryVectors,
            stored,
            (opts) => target.contextPackage(query, opts),
            (passes, byRecordId, primaryDim) =>
              mergeContextPackages(passes, byRecordId, primaryDim, query.limit),
          );
        };
      }
      if (prop === "retrieveSemantic") {
        return async (
          query: MemorySearchQuery,
          options?: MemorySemanticOpts,
        ) => {
          const stored = collectStoredDimensions(target, query.access.tenantId);
          const queryVectors = await buildQueryVectorsAsync(
            query,
            options,
            stored.dimensions,
          );
          return executeMultiDim(
            target,
            query,
            options,
            queryVectors,
            stored,
            (opts) => target.search(query, opts),
            (passes, byRecordId, primaryDim) =>
              mergeRetrievalHits(passes, byRecordId, primaryDim, query.limit),
          );
        };
      }
      if (prop === "contextPackageSemantic") {
        return async (
          query: MemorySearchQuery,
          options?: MemorySemanticOpts,
        ) => {
          const stored = collectStoredDimensions(target, query.access.tenantId);
          const queryVectors = await buildQueryVectorsAsync(
            query,
            options,
            stored.dimensions,
          );
          return executeMultiDim(
            target,
            query,
            options,
            queryVectors,
            stored,
            (opts) => target.contextPackage(query, opts),
            (passes, byRecordId, primaryDim) =>
              mergeContextPackages(passes, byRecordId, primaryDim, query.limit),
          );
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

export function rtRememberAutomaticChatStatement(
  ctx: FounderRuntimeContext,
  prompt: string,
  sensitivity: DataClassification,
): readonly FounderStateModule.PersistedMemorySavedV1[] {
  if (ctx.state.founderState.loadAutomaticMemoryPreference() !== "on")
    return [];
  if (sensitivity === "confidential" || sensitivity === "restricted") {
    return [];
  }
  const extracted = extractExplicitUserMemories(prompt);
  if (!extracted.length) return [];
  const memory = rtLoadMemoryWithCachedEmbeddingsSync(ctx);
  const now = new Date(ctx.state.now()).toISOString();
  const saved: FounderStateModule.PersistedMemorySavedV1[] = [];
  for (const candidate of extracted) {
    const scopeType: "user_private" | "workspace_private" =
      candidate.scopeHint === "workspace_private"
        ? "workspace_private"
        : "user_private";
    const scope =
      scopeType === "workspace_private"
        ? {
            ownerUserId: ctx.state.session.scope.userId,
            scopeId: ctx.state.session.scope.workspaceId,
            type: "workspace_private" as const,
          }
        : {
            ownerUserId: ctx.state.session.scope.userId,
            scopeId: ctx.state.session.scope.userId,
            type: "user_private" as const,
          };
    const candidateVector = embedLocalDeterministic(
      `${candidate.predicate} ${candidate.naturalLanguage} ${candidate.object}`,
    );
    const result = memory.remember(
      {
        access: rtAccess(ctx),
        candidate: {
          category: candidate.category,
          confidence: 1,
          createdBy: "user",
          naturalLanguage: candidate.naturalLanguage,
          object: candidate.object,
          observedAt: now,
          predicate: candidate.predicate,
          ...(scopeType === "workspace_private" && ctx.state.projectId
            ? { projectId: ctx.state.projectId }
            : {}),
          provenance: [
            {
              evidenceId: `chat_statement_${randomUUID()}`,
              observedAt: now,
              sourceType: "user_statement",
              trust: "explicit_user",
            },
          ],
          scope,
          // User-profile memories are never downgraded to public merely because
          // the surrounding prompt was safe to send to a provider.
          sensitivity: "internal",
          ...(candidate.expiresAt ? { expiresAt: candidate.expiresAt } : {}),
        },
        contractVersion: "2026-08-11",
        mode: "explicit_remember",
      },
      { candidateVector },
    );
    if (
      result.decision === "committed" &&
      result.record &&
      result.reconciliationAction !== "NOOP"
    ) {
      saved.push({
        action:
          result.reconciliationAction === "SUPERSEDE"
            ? "superseded"
            : result.reconciliationAction === "UPDATE"
              ? "updated"
              : "added",
        recordId: result.record.id,
        scope: scopeType,
        text: result.record.naturalLanguage,
      });
    }
  }
  rtPersistMemoryAndVectorCacheSync(ctx, memory);
  return saved;
}

export function rtLoadLocalOnlyMemoryIds(
  ctx: FounderRuntimeContext,
): Set<string> {
  try {
    const stored = ctx.state.localState.readCurrent<unknown>(
      LOCAL_ONLY_MEMORY_TABLE,
      ctx.state.session.scope,
      LOCAL_ONLY_MEMORY_RESOURCE_ID,
    )?.payload;
    if (isRecord(stored) && Array.isArray(stored["ids"])) {
      return new Set(
        stored["ids"].filter(
          (id): id is string => typeof id === "string" && id.trim().length > 0,
        ),
      );
    }
  } catch {
    // Fall through to empty set on fresh store.
  }
  return new Set();
}

export function rtSetMemoryLocalOnlyFlag(
  ctx: FounderRuntimeContext,
  recordId: string,
  localOnly: boolean,
): void {
  const current = rtLoadLocalOnlyMemoryIds(ctx);
  const changed = localOnly ? !current.has(recordId) : current.has(recordId);
  if (!changed) return;
  if (localOnly) {
    current.add(recordId);
  } else {
    current.delete(recordId);
  }
  ctx.state.localState.transaction((transaction) => {
    transaction.replaceCurrent({
      payload: { ids: [...current].sort(), version: 1 },
      resourceId: LOCAL_ONLY_MEMORY_RESOURCE_ID,
      scope: ctx.state.session.scope,
      table: LOCAL_ONLY_MEMORY_TABLE,
    });
  });
}

const LOWER_TRUST_MEMORY_OPT_IN_TABLE = "memory.lower_trust_opt_in.v1";
const LOWER_TRUST_MEMORY_OPT_IN_RESOURCE_ID = "provider_ids";

const turnLowerTrustMemoryHints = new WeakMap<
  FounderRuntimeContext,
  { readonly prompt: string; readonly withholdPersonalMemories: boolean }
>();

export function rtRecordTurnLowerTrustMemoryHint(
  ctx: FounderRuntimeContext,
  prompt: string,
  withholdPersonalMemories: boolean,
): void {
  turnLowerTrustMemoryHints.set(ctx, {
    prompt,
    withholdPersonalMemories,
  });
}

export function rtLoadMemoryAllowedLowerTrustProviders(
  ctx: FounderRuntimeContext,
): Set<string> {
  try {
    const stored = ctx.state.localState.readCurrent<unknown>(
      LOWER_TRUST_MEMORY_OPT_IN_TABLE,
      ctx.state.session.scope,
      LOWER_TRUST_MEMORY_OPT_IN_RESOURCE_ID,
    )?.payload;
    if (isRecord(stored) && Array.isArray(stored["providerIds"])) {
      return new Set(
        stored["providerIds"]
          .filter(
            (id): id is string =>
              typeof id === "string" && id.trim().length > 0,
          )
          .map((id) => id.trim().toLowerCase()),
      );
    }
  } catch {
    // Fall through to empty set on fresh store.
  }
  return new Set();
}

export function rtSetMemoryAllowedForLowerTrustProvider(
  ctx: FounderRuntimeContext,
  providerId: string,
  allowed: boolean,
): void {
  const normalized = providerId.trim().toLowerCase();
  if (!normalized) return;
  const current = rtLoadMemoryAllowedLowerTrustProviders(ctx);
  const changed = allowed ? !current.has(normalized) : current.has(normalized);
  if (!changed) return;
  if (allowed) {
    current.add(normalized);
  } else {
    current.delete(normalized);
  }
  ctx.state.localState.transaction((transaction) => {
    transaction.replaceCurrent({
      payload: { providerIds: [...current].sort(), version: 1 },
      resourceId: LOWER_TRUST_MEMORY_OPT_IN_RESOURCE_ID,
      scope: ctx.state.session.scope,
      table: LOWER_TRUST_MEMORY_OPT_IN_TABLE,
    });
  });
}

export function rtLoadLocalOnlyMemoryTexts(
  ctx: FounderRuntimeContext,
): ReadonlySet<string> {
  const allowedLowerTrustProviders =
    rtLoadMemoryAllowedLowerTrustProviders(ctx);
  const localOnlyIds = rtLoadLocalOnlyMemoryIds(ctx);
  const texts = new Set<string>();
  if (localOnlyIds.size > 0) {
    try {
      const memory = rtLoadMemoryWithCachedEmbeddingsSync(ctx);
      for (const record of memory.exportTenantState(
        ctx.state.session.scope.tenantId,
      ).records) {
        if (
          record.status !== "deleted" &&
          localOnlyIds.has(record.id) &&
          record.naturalLanguage.trim()
        ) {
          texts.add(record.naturalLanguage.trim());
        }
      }
    } catch {
      // Return empty set cleanly on unreadable state.
    }
  }
  registerAllowedLowerTrustProvidersForTexts(texts, allowedLowerTrustProviders);
  return texts;
}

const CORE_OWNER_PROFILE_PREDICATE_PREFIXES = [
  "user.identity.",
  "user.family.",
  "user.household.",
  "user.pet.",
  "user.relationship.",
  "user.profile.",
  "user.preference.",
  "user.diet.",
  "user.allergy.",
  "user.constraint.",
  "user.work.",
] as const;

const OWNER_PROFILE_DEFAULT_MAX_CHARS = 1_800;
const OWNER_PROFILE_MAX_RECORDS = 18;

function hasCoreOwnerProfilePredicate(predicate: string): boolean {
  const lower = predicate.toLowerCase();
  return CORE_OWNER_PROFILE_PREDICATE_PREFIXES.some((prefix) =>
    lower.startsWith(prefix),
  );
}

function defaultOwnerProfilePriority(predicate: string): number {
  const lower = predicate.toLowerCase();
  if (lower.startsWith("user.identity.")) return 0;
  if (
    lower.startsWith("user.family.") ||
    lower.startsWith("user.household.") ||
    lower.startsWith("user.pet.") ||
    lower.startsWith("user.relationship.")
  ) {
    return 1;
  }
  if (
    lower === "user.profile.region" ||
    lower.startsWith("user.profile.location") ||
    lower.startsWith("user.profile.current_stay")
  ) {
    return 2;
  }
  if (lower.startsWith("user.diet.") || lower.startsWith("user.allergy.")) {
    return 3;
  }
  if (lower.startsWith("user.constraint.")) return 4;
  if (lower.startsWith("user.profile.")) return 5;
  if (lower.startsWith("user.preference.")) return 6;
  if (lower.startsWith("user.work.")) return 7;
  return 8;
}

function everydayOwnerProfilePriority(record: {
  readonly naturalLanguage: string;
  readonly predicate: string;
}): number {
  if (isHouseholdOrFamilyMemoryRecord(record)) return 0;
  if (isHomeLocationOrStayMemoryRecord(record)) return 1;
  const lower = record.predicate.toLowerCase();
  if (lower.startsWith("user.diet.") || lower.startsWith("user.allergy.")) {
    return 2;
  }
  if (lower.startsWith("user.constraint.")) return 3;
  return 4 + defaultOwnerProfilePriority(record.predicate);
}

export async function rtLoadRelevanceGatedMemoryForTurn(
  ctx: FounderRuntimeContext,
  options: {
    readonly activeCodeWorkspace?: boolean;
    readonly allowLocalOnly: boolean;
    readonly codingSessionActive?: boolean;
    readonly hasAttachedImages?: boolean;
    readonly prompt: string;
    readonly recentMessages?: readonly {
      readonly content: string;
      readonly role: string;
    }[];
    readonly withholdPersonalMemories?: boolean;
  },
): Promise<FounderMemoryEngine> {
  const memory = await rtLoadMemoryWithCachedEmbeddingsAsync(ctx);
  const localOnlyIds = rtLoadLocalOnlyMemoryIds(ctx);
  const queryVector = embedLocalDeterministic(options.prompt);
  const recordedHint = turnLowerTrustMemoryHints.get(ctx);
  const withholdPersonalMemories =
    options.withholdPersonalMemories ??
    (recordedHint !== undefined &&
      recordedHint.prompt === options.prompt &&
      recordedHint.withholdPersonalMemories === true);
  const personalContextKind = classifyPersonalChatContextV1(
    options.prompt,
    options.recentMessages,
    {
      ...(options.activeCodeWorkspace !== undefined
        ? { activeCodeWorkspace: options.activeCodeWorkspace }
        : {}),
      ...(options.codingSessionActive !== undefined
        ? { codingSessionActive: options.codingSessionActive }
        : {}),
      ...(options.hasAttachedImages !== undefined
        ? { hasAttachedImages: options.hasAttachedImages }
        : {}),
    },
  );

  const recordPassesGate = (
    record: {
      readonly category: string;
      readonly id: string;
      readonly naturalLanguage: string;
      readonly object?: unknown;
      readonly pinned?: boolean;
      readonly predicate?: string;
    },
    promptText: string,
    rawScore?: number,
  ): boolean => {
    if (withholdPersonalMemories) {
      return false;
    }
    if (localOnlyIds.has(record.id) && !options.allowLocalOnly) {
      return false;
    }
    return isMemoryRelevantToPrompt(promptText, record, {
      ...(options.activeCodeWorkspace !== undefined
        ? { activeCodeWorkspace: options.activeCodeWorkspace }
        : {}),
      ...(options.codingSessionActive !== undefined
        ? { codingSessionActive: options.codingSessionActive }
        : {}),
      ...(options.hasAttachedImages !== undefined
        ? { hasAttachedImages: options.hasAttachedImages }
        : {}),
      queryVector:
        promptText === options.prompt
          ? queryVector
          : embedLocalDeterministic(promptText),
      ...(rawScore !== undefined ? { rawScore } : {}),
      ...(options.recentMessages
        ? { recentMessages: options.recentMessages }
        : {}),
    });
  };

  const filterPackage = <
    T extends {
      readonly conflicts: readonly {
        readonly record: {
          readonly category: string;
          readonly id: string;
          readonly naturalLanguage: string;
          readonly object?: unknown;
          readonly pinned?: boolean;
          readonly predicate?: string;
        };
        readonly score: number;
      }[];
      readonly currentFacts: readonly {
        readonly record: {
          readonly category: string;
          readonly id: string;
          readonly naturalLanguage: string;
          readonly object?: unknown;
          readonly pinned?: boolean;
          readonly predicate?: string;
        };
        readonly score: number;
      }[];
      readonly decisions: readonly {
        readonly record: {
          readonly category: string;
          readonly id: string;
          readonly naturalLanguage: string;
          readonly object?: unknown;
          readonly pinned?: boolean;
          readonly predicate?: string;
        };
        readonly score: number;
      }[];
      readonly openItems: readonly {
        readonly record: {
          readonly category: string;
          readonly id: string;
          readonly naturalLanguage: string;
          readonly object?: unknown;
          readonly pinned?: boolean;
          readonly predicate?: string;
        };
        readonly score: number;
      }[];
      readonly preferences: readonly {
        readonly record: {
          readonly category: string;
          readonly id: string;
          readonly naturalLanguage: string;
          readonly object?: unknown;
          readonly pinned?: boolean;
          readonly predicate?: string;
        };
        readonly score: number;
      }[];
      readonly procedures: readonly {
        readonly record: {
          readonly category: string;
          readonly id: string;
          readonly naturalLanguage: string;
          readonly object?: unknown;
          readonly pinned?: boolean;
          readonly predicate?: string;
        };
        readonly score: number;
      }[];
    },
  >(
    pkg: T,
    promptText: string,
  ): T => ({
    ...pkg,
    conflicts: pkg.conflicts.filter((item) =>
      recordPassesGate(item.record, promptText, item.score),
    ),
    currentFacts: pkg.currentFacts.filter((item) =>
      recordPassesGate(item.record, promptText, item.score),
    ),
    decisions: pkg.decisions.filter((item) =>
      recordPassesGate(item.record, promptText, item.score),
    ),
    openItems: pkg.openItems.filter((item) =>
      recordPassesGate(item.record, promptText, item.score),
    ),
    preferences: pkg.preferences.filter((item) =>
      recordPassesGate(item.record, promptText, item.score),
    ),
    procedures: pkg.procedures.filter((item) =>
      recordPassesGate(item.record, promptText, item.score),
    ),
  });

  return new Proxy(memory, {
    get: (target, prop, receiver) => {
      if (prop === "synthesizeOwnerProfile") {
        return (
          access: Parameters<FounderMemoryEngine["synthesizeOwnerProfile"]>[0],
          asOf: Parameters<FounderMemoryEngine["synthesizeOwnerProfile"]>[1],
          maxCharacters?: Parameters<
            FounderMemoryEngine["synthesizeOwnerProfile"]
          >[2],
        ) => {
          // Validate access context and trigger temporal expiry inside the engine first.
          const baseCard = target.synthesizeOwnerProfile(
            access,
            asOf,
            maxCharacters,
          );
          if (withholdPersonalMemories) return undefined;

          const baseCardIds = new Set(
            (baseCard?.records ?? []).map((record) => record.id),
          );
          const allTenantRecords =
            typeof target.indexableRecords === "function"
              ? target.indexableRecords(access.tenantId)
              : typeof target.exportTenantState === "function"
                ? target.exportTenantState(access.tenantId).records
                : (baseCard?.records ?? []);

          const asOfMs = Date.parse(asOf);
          const isEverydayLifeTurn = personalContextKind === "everyday_life";

          // Pull the full active, accessible, non-confidential candidate set BEFORE
          // gating or length capping so imported work/coding memories cannot crowd
          // out household, family, pet, or home-location memories.
          const fullCandidates = allTenantRecords.filter((record) => {
            if (record.tenantId !== access.tenantId) return false;
            if (record.status !== "active") return false;
            if (
              record.scope.type !== "user_private" ||
              record.scope.scopeId !== access.userId ||
              record.scope.ownerUserId !== access.userId
            ) {
              return false;
            }
            // Never downgrade confidential/restricted records into the internal profile card (F01).
            if (
              record.sensitivity !== "public" &&
              record.sensitivity !== "internal"
            ) {
              return false;
            }
            if (
              !record.provenance.every(
                (evidence) => evidence.permissionStatus !== "revoked",
              )
            ) {
              return false;
            }
            if (
              Number.isFinite(asOfMs) &&
              ((record.validFrom && Date.parse(record.validFrom) > asOfMs) ||
                (record.validTo && Date.parse(record.validTo) < asOfMs) ||
                (record.expiresAt && Date.parse(record.expiresAt) <= asOfMs))
            ) {
              return false;
            }

            if (isEverydayLifeTurn) {
              return (
                isHouseholdOrFamilyMemoryRecord(record) ||
                isHomeLocationOrStayMemoryRecord(record) ||
                record.pinned === true ||
                baseCardIds.has(record.id) ||
                (hasCoreOwnerProfilePredicate(record.predicate) &&
                  record.confidence >= 0.75)
              );
            }
            return (
              record.pinned === true ||
              baseCardIds.has(record.id) ||
              ((hasCoreOwnerProfilePredicate(record.predicate) ||
                isHouseholdOrFamilyMemoryRecord(record) ||
                isHomeLocationOrStayMemoryRecord(record)) &&
                record.confidence >= 0.75)
            );
          });

          const relevantRecords = fullCandidates.filter((record) =>
            recordPassesGate(record, options.prompt),
          );
          if (relevantRecords.length === 0) return undefined;

          const ordered = [...relevantRecords].sort((left, right) => {
            if (isEverydayLifeTurn) {
              const priorityDiff =
                everydayOwnerProfilePriority(left) -
                everydayOwnerProfilePriority(right);
              if (priorityDiff !== 0) return priorityDiff;
            }
            const pinDiff =
              Number(right.pinned === true) - Number(left.pinned === true);
            if (pinDiff !== 0) return pinDiff;
            if (!isEverydayLifeTurn) {
              const priorityDiff =
                defaultOwnerProfilePriority(left.predicate) -
                defaultOwnerProfilePriority(right.predicate);
              if (priorityDiff !== 0) return priorityDiff;
            }
            if (right.confidence !== left.confidence) {
              return right.confidence - left.confidence;
            }
            return (
              right.updatedAt.localeCompare(left.updatedAt) ||
              left.id.localeCompare(right.id)
            );
          });

          const charBudget =
            typeof maxCharacters === "number" &&
            Number.isFinite(maxCharacters) &&
            maxCharacters > 0
              ? maxCharacters
              : OWNER_PROFILE_DEFAULT_MAX_CHARS;
          const header =
            "Core Owner Profile (remembered facts about the person you are helping, not about you):";
          const lines: string[] = [header];
          const selected: typeof ordered = [];
          let usedChars = header.length;

          for (const record of ordered) {
            const prefix = record.pinned === true ? "- [Pinned] " : "- ";
            const text = record.naturalLanguage.replace(/\s+/gu, " ").trim();
            if (!text) continue;
            const line = `${prefix}${text}`;
            if (
              selected.length > 0 &&
              usedChars + 1 + line.length > charBudget
            ) {
              continue;
            }
            lines.push(line);
            selected.push(record);
            usedChars += 1 + line.length;
            if (selected.length >= OWNER_PROFILE_MAX_RECORDS) break;
          }

          if (selected.length === 0) return undefined;
          return {
            records: selected,
            summary: lines.join("\n"),
          };
        };
      }
      if (prop === "contextPackage") {
        return (
          query: Parameters<FounderMemoryEngine["contextPackage"]>[0],
          ctxOptions?: Parameters<FounderMemoryEngine["contextPackage"]>[1],
        ) => {
          const pkg = target.contextPackage(query, ctxOptions);
          return filterPackage(pkg, query.query);
        };
      }
      if (prop === "contextPackageSemantic") {
        return async (
          query: Parameters<FounderMemoryEngine["contextPackageSemantic"]>[0],
          ctxOptions?: Parameters<
            FounderMemoryEngine["contextPackageSemantic"]
          >[1],
        ) => {
          const pkg = await target.contextPackageSemantic(query, ctxOptions);
          return filterPackage(pkg, query.query);
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}
