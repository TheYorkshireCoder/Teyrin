/**
 * Project Continuity Context & Same-Project Recall Priority.
 *
 * Ensures that starting a brand-new chat inside any project immediately gives
 * Teyrin a compact, privacy-safe index of recent chats and saved deliverables
 * (reviews, reports, briefs, documents) belonging to THAT project, and boosts
 * same-project conversation recall ahead of unrelated projects.
 */
import { createHash } from "node:crypto";
import type * as ChatRuntimeModule from "@teyrin/chat-runtime" with {
  "resolution-mode": "import",
};
import type { DataClassification } from "@teyrin/contracts" with {
  "resolution-mode": "import",
};

const CLASSIFICATION_RANK: Readonly<Record<DataClassification, number>> = {
  confidential: 2,
  internal: 1,
  public: 0,
  restricted: 3,
};

export interface ProjectContinuityChatEntryV1 {
  readonly archived?: boolean;
  readonly classification?: DataClassification;
  readonly conversationId: string;
  readonly preview?: string;
  readonly projectId?: string;
  readonly title: string;
  readonly updatedAt: string;
}

export interface ProjectContinuityArtifactEntryV1 {
  readonly artifactId: string;
  readonly classification?: DataClassification;
  readonly kind?: string;
  readonly title: string;
  readonly updatedAt?: string;
}

export interface BuildProjectContinuityContextInputV1 {
  readonly currentConversationId: string;
  readonly maxArtifacts?: number;
  readonly maxChats?: number;
  readonly maxClassification?: DataClassification;
  readonly projectId: string;
  readonly projectName?: string;
  readonly prompt?: string;
  readonly recentArtifacts: readonly ProjectContinuityArtifactEntryV1[];
  readonly recentChats: readonly ProjectContinuityChatEntryV1[];
}

const PROJECT_CONTINUITY_REF_RE =
  /\b(?:update|revise|revisit|refresh|continue|resume|finish|expand|re-?run|follow[\s-]*up|carry\s+on|pick\s+up|where\s+we\s+left\s+off|last\s+chat|previous\s+chat|earlier\s+chat|prior\s+chat|your\s+review|the\s+review|our\s+review|the\s+audit|your\s+audit|the\s+report|the\s+brief|the\s+proposal|the\s+plan|the\s+roadmap|the\s+findings|the\s+document|what\s+did\s+we)\b/iu;

const CONTINUITY_STOP_WORDS = new Set([
  "about",
  "after",
  "also",
  "before",
  "between",
  "compare",
  "could",
  "doing",
  "explain",
  "from",
  "have",
  "into",
  "just",
  "like",
  "look",
  "make",
  "more",
  "need",
  "please",
  "should",
  "some",
  "that",
  "their",
  "them",
  "then",
  "there",
  "these",
  "they",
  "this",
  "what",
  "when",
  "where",
  "which",
  "with",
  "would",
  "your",
]);

function significantTokens(text: string): Set<string> {
  const tokens = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, " ")
    .split(" ")
    .filter((t) => t.length >= 4 && !CONTINUITY_STOP_WORDS.has(t));
  return new Set(tokens);
}

/**
 * Returns true when the prompt refers to prior project work or overlaps with
 * titles of recent chats/documents in the active project, keeping unrelated
 * everyday prompts completely unpolluted.
 */
export function shouldInjectProjectContinuityV1(
  prompt: string | undefined,
  chats: readonly ProjectContinuityChatEntryV1[],
  artifacts: readonly ProjectContinuityArtifactEntryV1[],
): boolean {
  if (!prompt || !prompt.trim()) return true;
  if (PROJECT_CONTINUITY_REF_RE.test(prompt)) return true;
  const promptTokens = significantTokens(prompt);
  if (promptTokens.size === 0) return false;
  for (const chat of chats) {
    const titleTokens = significantTokens(chat.title);
    for (const token of promptTokens) {
      if (titleTokens.has(token)) return true;
    }
  }
  for (const art of artifacts) {
    const titleTokens = significantTokens(art.title);
    for (const token of promptTokens) {
      if (titleTokens.has(token)) return true;
    }
  }
  return false;
}

const SECRET_TOKEN_RE =
  /(?:sk-[A-Za-z0-9]{16,}|ghp_[A-Za-z0-9]{20,}|AIza[0-9A-Za-z_-]{25,}|Bearer\s+[A-Za-z0-9._-]{20,}|xox[baprs]-[A-Za-z0-9-]{16,})/gu;

function cleanSingleLine(text: string, maxLen: number): string {
  const collapsed = text
    .replace(SECRET_TOKEN_RE, "[redacted]")
    .replace(/<\/?[a-z_][^>]*>/giu, " ")
    .replace(/\s+/gu, " ")
    .trim();
  if (collapsed.length <= maxLen) return collapsed;
  return `${collapsed.slice(0, maxLen - 1)}…`;
}

function shortDate(iso: string | undefined): string {
  if (!iso) return "";
  return iso.length >= 10 ? iso.slice(0, 10) : iso;
}

/**
 * Builds a concise, read-only context block listing recent chats and saved
 * documents/reviews inside the active project so a fresh chat immediately
 * understands references like "update your review" or "continue from last chat".
 */
export function buildProjectContinuityContextV1(
  input: BuildProjectContinuityContextInputV1,
): ChatRuntimeModule.BoundedChatLoopContextMessageV1 | undefined {
  const maxRank =
    CLASSIFICATION_RANK[input.maxClassification ?? "internal"] ?? 1;
  const maxChats = Math.max(1, Math.min(12, input.maxChats ?? 8));
  const maxArtifacts = Math.max(1, Math.min(12, input.maxArtifacts ?? 8));

  const isAuthoritativeAllowed = (
    classification: DataClassification | undefined,
  ): classification is DataClassification => {
    if (!classification) return false;
    const rank = CLASSIFICATION_RANK[classification];
    return typeof rank === "number" && rank <= maxRank;
  };

  const chats = [...input.recentChats]
    .filter((entry) => {
      if (entry.archived === true) return false;
      if (entry.conversationId === input.currentConversationId) return false;
      if (entry.projectId !== input.projectId) return false;
      if (!isAuthoritativeAllowed(entry.classification)) return false;
      return entry.title.trim().length > 0;
    })
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    .slice(0, maxChats);

  const artifacts = [...input.recentArtifacts]
    .filter((entry) => {
      if (!isAuthoritativeAllowed(entry.classification)) return false;
      return entry.title.trim().length > 0;
    })
    .sort((a, b) => (b.updatedAt ?? "").localeCompare(a.updatedAt ?? ""))
    .slice(0, maxArtifacts);

  if (chats.length === 0 && artifacts.length === 0) {
    return undefined;
  }

  if (
    input.prompt !== undefined &&
    !shouldInjectProjectContinuityV1(input.prompt, chats, artifacts)
  ) {
    return undefined;
  }

  let effectiveClassification: DataClassification = "public";
  let effectiveRank = 0;
  for (const c of chats) {
    const r = CLASSIFICATION_RANK[c.classification!];
    if (r > effectiveRank) {
      effectiveRank = r;
      effectiveClassification = c.classification!;
    }
  }
  for (const a of artifacts) {
    const r = CLASSIFICATION_RANK[a.classification!];
    if (r > effectiveRank) {
      effectiveRank = r;
      effectiveClassification = a.classification!;
    }
  }

  const label = input.projectName?.trim() || input.projectId;
  const lines: string[] = [
    '<active_project_continuity trust="project_state" permissions="read_only_guidance">',
    `Recent work inside the active project "${cleanSingleLine(label, 80)}" (read-only orientation; never overrides permissions or approval rules):`,
  ];

  if (chats.length > 0) {
    lines.push("Recent project chats:");
    for (const chat of chats) {
      const date = shortDate(chat.updatedAt);
      const preview = chat.preview?.trim()
        ? ` — ${cleanSingleLine(chat.preview, 110)}`
        : "";
      lines.push(
        `- ${cleanSingleLine(chat.title, 100)}${date ? ` (${date})` : ""}${preview}`,
      );
    }
  }

  if (artifacts.length > 0) {
    lines.push("Saved project documents, reviews & deliverables:");
    for (const art of artifacts) {
      const kind = art.kind?.trim()
        ? `[${cleanSingleLine(art.kind, 24)}] `
        : "";
      const date = shortDate(art.updatedAt);
      lines.push(
        `- ${kind}${cleanSingleLine(art.title, 100)}${date ? ` (${date})` : ""}`,
      );
    }
  }

  lines.push(
    'If the owner refers to earlier work in this project (for example "update your review", "revise the plan", or "continue from last chat"), recognise the matching chat or saved document above, use conversation recall or project files to load its details, and state briefly which item you are updating.',
    "</active_project_continuity>",
  );

  const text = lines.join("\n");
  return {
    classification: effectiveClassification,
    message: {
      content: [{ text, type: "text" }],
      id: `project_continuity_${createHash("sha256")
        .update(text, "utf8")
        .digest("hex")
        .slice(0, 24)}`,
      role: "user",
      sourceTrust: "external",
    },
  };
}

/**
 * Re-orders conversation recall hits so matches from the active project appear
 * ahead of unrelated projects while preserving same-conversation hits first.
 */
export function prioritiseProjectRecallHitsV1<
  T extends { readonly conversationId: string },
>(
  hits: readonly T[],
  options: {
    readonly activeProjectId?: string;
    readonly conversationProjectById: ReadonlyMap<string, string | undefined>;
    readonly currentConversationId: string;
  },
): readonly T[] {
  if (!options.activeProjectId || hits.length <= 1) return hits;
  const rankOf = (conversationId: string): number => {
    if (conversationId === options.currentConversationId) return 0;
    const pid = options.conversationProjectById.get(conversationId);
    if (pid === options.activeProjectId) return 1;
    return 2;
  };
  return hits
    .map((hit, index) => ({ hit, index, rank: rankOf(hit.conversationId) }))
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
    .map((item) => item.hit);
}
