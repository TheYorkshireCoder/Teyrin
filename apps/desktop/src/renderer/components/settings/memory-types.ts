import { formatRegionalDateTime } from "../../utils/regional";
import { relativeTime } from "../../types/app";

export type MemoryScopeValue = "user_private" | "workspace_private";
export type MemoryScopeFilter =
  "all" | "global" | "local_only" | "pinned" | "project";
export type MemoryCategoryValue =
  | "decision"
  | "fact"
  | "open_item"
  | "preference"
  | "procedure"
  | "relationship";

export interface ActiveProjectSummary {
  readonly id: string;
  readonly name: string;
}

export interface ExtendedMemoryItemView extends MemoryItemView {
  readonly localOnly?: boolean;
}

export interface LocalOnlyMemoryApiExtension {
  readonly setLocalOnly?: (
    recordId: string,
    localOnly: boolean,
  ) => Promise<FounderMemoryStateView | void>;
}

export type ExternalMemorySourceOption =
  "auto" | "chatgpt" | "claude" | "gemini" | "perplexity" | "markdown";
export type ExternalMemoryDetectedSource = ExternalMemorySourceOption | "json";
export type ExternalMemoryClassification =
  "public" | "internal" | "confidential" | "restricted";

export interface ExternalMemoryPreviewItem {
  readonly id: string;
  readonly text: string;
  readonly category: MemoryCategoryValue;
  readonly scope: MemoryScopeValue;
  readonly classification: ExternalMemoryClassification;
  readonly pinned?: boolean;
  readonly sourceHint?: string;
}

export interface ExternalMemoryPreviewResult {
  readonly detectedSource: ExternalMemoryDetectedSource;
  readonly items: readonly ExternalMemoryPreviewItem[];
  readonly skippedDuplicates: number;
  readonly skippedSuspicious: number;
  readonly totalRawLines: number;
}

export interface ExternalMemoryCommitResult {
  readonly imported: number;
  readonly updated: number;
  readonly skipped: number;
}

export interface ExternalMemoryApiExtension {
  readonly previewExternalImport?: (input: {
    readonly rawText: string;
    readonly source?: ExternalMemorySourceOption | "json";
    readonly defaultScope?: MemoryScopeValue;
  }) => Promise<ExternalMemoryPreviewResult>;
  readonly commitExternalImport?: (input: {
    readonly items: readonly ExternalMemoryPreviewItem[];
    readonly projectId?: string;
  }) => Promise<ExternalMemoryCommitResult>;
}

export const IMPORT_MAX_FILE_BYTES = 5 * 1024 * 1024;

export const EXTERNAL_SOURCE_PILLS: readonly {
  readonly label: string;
  readonly value: ExternalMemorySourceOption;
}[] = [
  { value: "auto", label: "Auto-detect" },
  { value: "chatgpt", label: "ChatGPT" },
  { value: "claude", label: "Claude" },
  { value: "gemini", label: "Gemini" },
  { value: "perplexity", label: "Perplexity" },
  { value: "markdown", label: "File / Markdown" },
];

export const EXTERNAL_SOURCE_LABELS: Readonly<
  Record<ExternalMemoryDetectedSource, string>
> = {
  auto: "Auto-detect",
  chatgpt: "ChatGPT",
  claude: "Claude",
  gemini: "Gemini",
  json: "JSON export",
  markdown: "Markdown / File",
  perplexity: "Perplexity",
};

export const CLASSIFICATION_LABELS: Readonly<
  Record<ExternalMemoryClassification, string>
> = {
  public: "Public",
  internal: "Internal",
  confidential: "Confidential",
  restricted: "Restricted",
};

export function buildMigrationExportPrompt(
  source: ExternalMemorySourceOption,
): string {
  const targetName =
    source === "chatgpt"
      ? "ChatGPT"
      : source === "claude"
        ? "Claude"
        : source === "gemini"
          ? "Gemini"
          : source === "perplexity"
            ? "Perplexity"
            : "your memory";
  return [
    `Export everything you remember about me from ${targetName} as a clean Markdown list so I can migrate to another AI assistant.`,
    "Group the items under these headings only: ## Preferences, ## Facts, ## Decisions, ## Procedures, ## Relationships, ## Open items.",
    "Use one concise bullet point per memory, with no preamble, no explanations, and no follow-up questions.",
  ].join("\n");
}

export const CORE_CATEGORIES: readonly {
  readonly label: string;
  readonly value: MemoryCategoryValue;
}[] = [
  { value: "preference", label: "Preference" },
  { value: "fact", label: "Fact" },
  { value: "decision", label: "Decision" },
  { value: "procedure", label: "Procedure" },
  { value: "relationship", label: "Relationship" },
  { value: "open_item", label: "Open item" },
];

export function normalizeScope(scope: string): MemoryScopeValue {
  return scope === "workspace_private" || scope === "project"
    ? "workspace_private"
    : "user_private";
}

export function scopeLabel(scope: string): string {
  return normalizeScope(scope) === "workspace_private" ? "Project" : "Global";
}

export function formatCategoryLabel(category: string): string {
  const lower = category.trim().toLowerCase();
  const matched = CORE_CATEGORIES.find((c) => c.value === lower);
  if (matched) return matched.label;
  if (!lower) return "Fact";
  return lower.charAt(0).toUpperCase() + lower.slice(1).replace(/[_-]+/gu, " ");
}

export function formatHistoryType(type: string): string {
  const normalized = type.trim().toLowerCase();
  if (normalized.includes("create") || normalized.includes("add")) {
    return "Created";
  }
  if (normalized.includes("supersed") || normalized.includes("replac")) {
    return "Superseded";
  }
  if (normalized.includes("confirm")) return "Confirmed";
  if (normalized.includes("pin")) return "Pinned";
  if (normalized.includes("conflict") || normalized.includes("disput")) {
    return "Conflict";
  }
  if (normalized.includes("forget") || normalized.includes("delet")) {
    return "Forgotten";
  }
  if (normalized.includes("edit") || normalized.includes("updat")) {
    return "Updated";
  }
  return normalized.charAt(0).toUpperCase() + normalized.slice(1);
}

export function formatTimestamp(value: string): string {
  const rel = relativeTime(value);
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return rel || value;
  const exact = formatRegionalDateTime(date, undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
  return /ago|now/iu.test(rel) ? `${rel} (${exact})` : exact;
}

export function extractConflictGroups(
  state: FounderMemoryStateView | null,
): readonly MemoryConflictGroupView[] {
  if (!state) return [];
  if (state.conflicts.length > 0) {
    return state.conflicts.filter((group) => group.records.length > 0);
  }
  const disputed = state.items.filter(
    (item) => item.status === "disputed" || item.status === "conflicted",
  );
  if (disputed.length === 0) return [];
  const grouped = new Map<string, MemoryItemView[]>();
  for (const item of disputed) {
    const key = `${item.category}:${normalizeScope(item.scope)}`;
    const bucket = grouped.get(key) ?? [];
    bucket.push(item);
    grouped.set(key, bucket);
  }
  return [...grouped.entries()].map(([key, records]) => ({ key, records }));
}

export function buildFallbackOwnerProfile(
  items: readonly MemoryItemView[],
): readonly string[] {
  const activeGlobal = items.filter(
    (item) =>
      normalizeScope(item.scope) === "user_private" &&
      item.status !== "candidate" &&
      item.status !== "forgotten" &&
      item.status !== "superseded",
  );
  const pinned = activeGlobal.filter((item) => item.pinned);
  const core = activeGlobal.filter(
    (item) => !item.pinned && item.confidence >= 0.75,
  );
  return [...pinned, ...core].slice(0, 8).map((item) => item.text);
}
