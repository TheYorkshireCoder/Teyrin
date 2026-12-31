import type {
  ChatModeKind,
  OrchestrationSummaryViewV1,
  RichArtifactRef,
  RichChatMessage,
  RichCitation,
  RichMemorySavedItem,
  RichMemoryUsedItem,
  RichRouteInfo,
  RichToolStep,
  RichUsageInfo,
  TaskRouteDecisionViewV1,
} from "../store/chat-store";
import { formatPersistedRunError } from "./run-errors";
import { isFreeCloudModel, routersFirst } from "../../main/free-models";
import {
  currencyLocaleFor,
  currencySymbolFor,
  formatRegionalDate,
  readCachedRegionalPreferences,
  resolveActiveDisplayCurrency,
  type ResolvedCurrencyCode,
} from "../utils/regional";

export type NavDestination =
  | "chats"
  | "projects"
  | "skills"
  | "automations"
  | "mission-control"
  | "code"
  | "private"
  | "settings";

/**
 * "incognito" chats live only in memory and are wiped when the chat is left.
 * "vault" chats are stored encrypted behind the Private Vault PIN. Neither is
 * ever listed in Recent Chats.
 */
export type ChatPrivacyMode = "incognito" | "standard" | "vault";

export function vaultConversationToSummary(record: {
  readonly id: string;
  readonly messages: readonly {
    readonly content: string;
    readonly id: string;
    readonly role: "assistant" | "user";
  }[];
  readonly title: string;
  readonly updatedAt: string;
}): ConversationSummary {
  return {
    id: record.id,
    messages: record.messages.map((message) => ({
      content: message.content,
      id: message.id,
      role: message.role,
    })),
    pinned: false,
    runs: [],
    title: record.title,
    updatedAt: record.updatedAt,
  };
}

export type SettingsTabId =
  | "models"
  | "plans"
  | "connections"
  | "plugins"
  | "skills"
  | "memory"
  | "safety"
  | "mobile"
  | "appearance"
  | "backup"
  | "about";

export type AppearancePreference = "dark" | "light" | "system";
export type InputSensitivity = "auto" | "confidential" | "restricted";

export interface ConversationSummary {
  readonly archived?: boolean;
  readonly codeWorkspaceId?: string | null;
  readonly googleWorkspaceIsolated?: boolean;
  readonly id: string;
  readonly projectId?: string | null;
  readonly messages: readonly {
    readonly chatMode?: ChatModeKind;
    readonly content: string;
    readonly errorMessage?: string;
    readonly id?: string;
    readonly messageId?: string;
    readonly orchestration?: OrchestrationSummaryViewV1;
    readonly parentMessageId?: string;
    readonly role: "assistant" | "user";
    readonly turnsBack?: number;
    readonly routeDecision?: TaskRouteDecisionViewV1;
    readonly runId?: string;
    readonly verificationReason?: string;
    readonly verificationStatus?: "incomplete" | "needs_verification";
  }[];
  readonly pinned: boolean;
  readonly runs: readonly FounderConversationRunView[];
  readonly title: string;
  readonly updatedAt: string;
}

export interface ModelOption {
  readonly value: string;
  readonly routeId: string;
  readonly modelId?: string;
  readonly label: string;
  readonly provider: string;
  readonly group?: string;
  readonly local: boolean;
  /** The provider's own default model, when known. */
  readonly isDefault?: boolean;
  /** A cloud model that costs nothing, from Teyrin or another service. */
  readonly free?: boolean;
  /** A signed-in subscription CLI or Teyrin plan ($0 per request). */
  readonly subscription?: boolean;
  readonly tier?: ModelQualityTierView;
  /** US dollars per million tokens, when known. */
  readonly price?: { readonly input: number; readonly output: number };
}

export interface PastedImageItem {
  readonly id: string;
  readonly name: string;
  readonly dataUrl: string;
  readonly file: File;
}

export function formatMoney(
  cents: number,
  currencyDisplay?: ResolvedCurrencyCode,
): string {
  const code = resolveActiveDisplayCurrency(currencyDisplay);
  return new Intl.NumberFormat(currencyLocaleFor(code), {
    currency: code,
    style: "currency",
  }).format(cents / 100);
}

export function formatUsd(
  cost: number | undefined,
  currencyDisplay?: ResolvedCurrencyCode,
): string {
  if (cost === undefined) return "cost unknown";
  const symbol = currencySymbolFor(
    resolveActiveDisplayCurrency(currencyDisplay),
  );
  if (cost === 0) return `${symbol}0`;
  if (cost < 0.0001) return `<${symbol}0.0001`;
  return cost < 0.1
    ? `${symbol}${cost.toFixed(4)}`
    : `${symbol}${cost.toFixed(2)}`;
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * How dates are written. The app's own language can say American English on a
 * British computer, so a clock set to UK time settles it.
 */
export const DATE_LOCALE: string | undefined =
  Intl.DateTimeFormat().resolvedOptions().timeZone === "Europe/London"
    ? "en-GB"
    : undefined;

export function relativeTime(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  const seconds = Math.round((Date.now() - date.getTime()) / 1000);
  if (seconds < 45) return "Just now";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.round(hours / 24);
  if (days < 7) return `${days}d ago`;
  return formatRegionalDate(date, readCachedRegionalPreferences(), {
    day: "numeric",
    month: "short",
    ...(date.getFullYear() === new Date().getFullYear()
      ? {}
      : { year: "numeric" }),
  });
}

/** For the middle of a sentence: "just now", but still "1 Dec". */
export function relativeTimeInline(value: string): string {
  return relativeTime(value).replace("Just", "just");
}

export function errorMessage(value: unknown, fallback: string): string {
  if (!(value instanceof Error) || !value.message) return fallback;
  return (
    value.message
      .replace(/^Error invoking remote method '[^']*':\s*/u, "")
      .replace(/^[A-Za-z]*Error:\s*/u, "")
      .trim() || fallback
  );
}

/** The reply failed because nothing is connected, not for privacy. */
export function needsModelSetup(status: string | undefined): boolean {
  return status?.includes("No AI is connected yet") === true;
}

/** The company's app is here, but the owner still has to sign in to it. */
export function isSignedOutCli(cli: LocalCliDetectionView): boolean {
  return (
    cli.installed &&
    (cli.authStatus === "unauthenticated" || cli.authStatus === "expired")
  );
}

export function fileReadDescription(file: WorkspaceFileSummaryView): string {
  if (file.extractionStatus === "extracted") {
    return file.extractionSummary ? `Read (${file.extractionSummary})` : "Read";
  }
  if (file.extractionStatus === "failed") return "Could not read text";
  if (file.extractionStatus === "unsupported") return "Attached";
  return "Ready";
}

export function citationLocationLabel(locator: string): string {
  try {
    const url = new URL(locator);
    if (url.protocol === "https:" || url.protocol === "http:") {
      return url.hostname;
    }
  } catch {
    // Non-web locators are already readable as-is.
  }
  return locator.length > 100 ? `${locator.slice(0, 97)}…` : locator;
}

export function citationTitleLabel(citation: {
  readonly locator: string;
  readonly title: string;
}): string {
  const title = Array.from(citation.title, (character) => {
    const codePoint = character.codePointAt(0) ?? 0;
    return codePoint <= 31 || codePoint === 127 ? " " : character;
  })
    .join("")
    .trim();
  return title === citation.locator || /^https?:\/\//iu.test(title)
    ? citationLocationLabel(citation.locator)
    : title || "Source";
}

function mapPersistedToolSteps(
  steps: readonly PersistedToolStepV1[] | undefined,
): readonly RichToolStep[] | undefined {
  if (!steps || steps.length === 0) return undefined;
  return steps.map((step) => ({
    id: step.id,
    name: step.name,
    label: step.label,
    phase: step.phase,
    ...(step.argsPreview ? { argsPreview: step.argsPreview } : {}),
    ...(step.outputPreview ? { outputPreview: step.outputPreview } : {}),
    status: step.status,
    ...(step.durationMs !== undefined ? { durationMs: step.durationMs } : {}),
    round: step.round,
  }));
}

function mapPersistedArtifacts(
  artifacts: readonly DesktopArtifactView[] | undefined,
): readonly RichArtifactRef[] | undefined {
  if (!artifacts || artifacts.length === 0) return undefined;
  return artifacts.map((art) => ({
    artifactId: art.artifactId,
    versionId: art.versionId,
    title: art.title,
    format: art.format,
    sizeBytes: art.sizeBytes,
    createdAt: art.createdAt,
    ...(art.previewDataUrl ? { previewDataUrl: art.previewDataUrl } : {}),
    status: art.status,
  }));
}

function mapPersistedCitations(
  citations: readonly {
    readonly checksum?: string;
    readonly classification: string;
    readonly locator: string;
    readonly sourceId?: string;
    readonly title: string;
    readonly versionId?: string;
  }[],
): readonly RichCitation[] | undefined {
  if (citations.length === 0) return undefined;
  return citations.map((c, idx) => ({
    ...(c.checksum ? { checksum: c.checksum } : {}),
    id: c.sourceId || `cite-${idx + 1}`,
    classification: c.classification,
    locator: c.locator,
    title: c.title,
    ...(c.versionId ? { versionId: c.versionId } : {}),
  }));
}

function mapPersistedRoute(
  route: PersistedRunRouteV1 | undefined,
): RichRouteInfo | undefined {
  if (!route) return undefined;
  return {
    provider: route.providerId,
    model: route.model,
    displayName: route.displayName,
    reason: route.reason,
  };
}

function mapPersistedUsage(
  usage: FounderConversationRunView["usage"],
): RichUsageInfo | undefined {
  if (!usage) return undefined;
  return {
    promptTokens: usage.promptTokens,
    completionTokens: usage.completionTokens,
    ...(usage.costUsd !== undefined ? { costUsd: usage.costUsd } : {}),
    model: usage.model,
    provider: usage.provider,
  };
}

function mapPersistedMemorySaved(
  items: FounderConversationRunView["memorySaved"],
): readonly RichMemorySavedItem[] | undefined {
  if (!items || items.length === 0) return undefined;
  return items.map((item) => ({
    recordId: item.recordId,
    text: item.text,
    action: item.action,
    scope: item.scope,
    ...(item.supersededIds && item.supersededIds.length > 0
      ? { supersededIds: item.supersededIds }
      : {}),
    ...(item.messageHash ? { messageHash: item.messageHash } : {}),
  }));
}

function mapPersistedMemoryUsed(
  items: FounderConversationRunView["memoryUsed"],
): readonly RichMemoryUsedItem[] | undefined {
  if (!items || items.length === 0) return undefined;
  return items.map((item) => ({
    recordId: item.recordId,
    text: item.text,
    scope: item.scope,
    ...(item.pinned !== undefined ? { pinned: item.pinned } : {}),
    ...(item.score !== undefined ? { score: item.score } : {}),
    ...(item.sourceConversationId
      ? { sourceConversationId: item.sourceConversationId }
      : {}),
    ...(item.sourceConversationTitle
      ? { sourceConversationTitle: item.sourceConversationTitle }
      : {}),
    ...(item.sourceDate ? { sourceDate: item.sourceDate } : {}),
    ...(item.projectName ? { projectName: item.projectName } : {}),
    ...(item.shortLabel ? { shortLabel: item.shortLabel } : {}),
  }));
}

const ANSI_ESC = String.fromCharCode(0x1b);
const ANSI_BEL = String.fromCharCode(0x07);
const ANSI_CSI_8BIT = String.fromCharCode(0x9b);
const ANSI_ESCAPE_RE = new RegExp(
  `${ANSI_ESC}\\][^${ANSI_BEL}${ANSI_ESC}]*(?:${ANSI_BEL}|${ANSI_ESC}\\\\)|${ANSI_ESC}\\[[0-?]*[ -/]*[@-~]|${ANSI_CSI_8BIT}[0-?]*[ -/]*[@-~]|${ANSI_ESC}[@-Z\\\\-_]`,
  "gu",
);

/** Strips ANSI CSI/OSC/SGR/bracketed-paste escape sequences defensively for plain-text terminal display. */
export function stripAnsi(text: string): string {
  if (!text) return "";
  return text.replace(ANSI_ESCAPE_RE, "").replace(/\r\n/gu, "\n");
}

function hasRunMessageLink(run: FounderConversationRunView): boolean {
  return Boolean(
    run.assistantMessageId ||
    run.userMessageId ||
    run.userEventId ||
    run.parentMessageId,
  );
}

/**
 * Hydrates a saved conversation from main-process storage into RichChatMessage[],
 * pairing each assistant message with its corresponding persisted run metadata
 * (thinking, toolSteps, artifacts, citations, route, usage) by message/run IDs
 * first, falling back to positional index only for legacy records without IDs.
 */
function normalizePersistedChatMode(value: unknown): ChatModeKind | undefined {
  return value === "ask" ||
    value === "plan" ||
    value === "build" ||
    value === "orchestrate"
    ? value
    : undefined;
}

/**
 * Messages that were refused before they were saved, with their error. A
 * reload from history would otherwise drop the words the person typed.
 */
export function unsavedFailedMessages(
  shown: readonly RichChatMessage[],
  saved: readonly RichChatMessage[],
): readonly RichChatMessage[] {
  const savedPrompts = new Map<string, number>();
  for (const message of saved) {
    if (message.role !== "user") continue;
    savedPrompts.set(
      message.content,
      (savedPrompts.get(message.content) ?? 0) + 1,
    );
  }
  const kept: RichChatMessage[] = [];
  shown.forEach((message, index) => {
    if (message.role !== "user") return;
    const matches = savedPrompts.get(message.content) ?? 0;
    if (matches > 0) {
      savedPrompts.set(message.content, matches - 1);
      return;
    }
    const reply = shown[index + 1];
    if (reply?.role === "assistant" && reply.error) kept.push(message, reply);
  });
  return kept;
}

export function hydrateConversationMessages(
  conversation: ConversationSummary,
): readonly RichChatMessage[] {
  const runById = new Map<string, FounderConversationRunView>();
  const runByAssistantMsgId = new Map<string, FounderConversationRunView>();
  const runsByUserMsgId = new Map<string, FounderConversationRunView[]>();
  const legacyRuns: FounderConversationRunView[] = [];

  for (const run of conversation.runs) {
    runById.set(run.runId, run);
    if (run.assistantMessageId) {
      runByAssistantMsgId.set(run.assistantMessageId, run);
    }
    if (run.status === "completed") {
      const parentId =
        run.userMessageId ?? run.userEventId ?? run.parentMessageId;
      if (parentId) {
        const bucket = runsByUserMsgId.get(parentId) ?? [];
        bucket.push(run);
        runsByUserMsgId.set(parentId, bucket);
      }
      if (!hasRunMessageLink(run)) {
        legacyRuns.push(run);
      }
    }
  }

  const usedRunIds = new Set<string>();
  let legacyIdx = 0;
  let lastUserMsgId: string | undefined;

  const claimUnused = (
    candidate: FounderConversationRunView | undefined,
  ): FounderConversationRunView | undefined => {
    if (!candidate || usedRunIds.has(candidate.runId)) return undefined;
    usedRunIds.add(candidate.runId);
    return candidate;
  };

  const result: RichChatMessage[] = conversation.messages.map((msg, idx) => {
    const explicitMsgId = msg.id ?? msg.messageId;
    if (msg.role !== "assistant") {
      lastUserMsgId = explicitMsgId;
      return {
        id: explicitMsgId ?? `${conversation.id}-msg-${idx}`,
        role: "user",
        content: msg.content,
        ...(msg.turnsBack ? { turnsBack: msg.turnsBack } : {}),
        createdAt: conversation.updatedAt,
      };
    }

    let matchedRun: FounderConversationRunView | undefined;
    if (msg.runId) {
      matchedRun = claimUnused(runById.get(msg.runId));
    }
    if (!matchedRun && explicitMsgId) {
      matchedRun = claimUnused(runByAssistantMsgId.get(explicitMsgId));
    }
    const parentRef = msg.parentMessageId ?? lastUserMsgId;
    if (!matchedRun && parentRef) {
      const candidates = runsByUserMsgId.get(parentRef);
      if (candidates) {
        matchedRun = claimUnused(
          candidates.find((run) => !usedRunIds.has(run.runId)),
        );
      }
    }
    if (!matchedRun && !msg.runId) {
      while (legacyIdx < legacyRuns.length) {
        const nextLegacy = legacyRuns[legacyIdx];
        legacyIdx += 1;
        const claimed = claimUnused(nextLegacy);
        if (claimed) {
          matchedRun = claimed;
          break;
        }
      }
    }

    const toolSteps = mapPersistedToolSteps(matchedRun?.toolSteps);
    const artifacts = mapPersistedArtifacts(matchedRun?.artifacts);
    const citations = matchedRun
      ? mapPersistedCitations(matchedRun.citations)
      : undefined;
    const memorySaved = mapPersistedMemorySaved(matchedRun?.memorySaved);
    const memoryUsed = mapPersistedMemoryUsed(matchedRun?.memoryUsed);
    const route = mapPersistedRoute(matchedRun?.route);
    const routeDecision = msg.routeDecision ?? matchedRun?.routeDecision;
    const usage = mapPersistedUsage(matchedRun?.usage);
    const orchestration = msg.orchestration ?? matchedRun?.orchestration;
    const chatMode =
      normalizePersistedChatMode(msg.chatMode) ??
      normalizePersistedChatMode(matchedRun?.chatMode) ??
      routeDecision?.resolvedMode ??
      (orchestration ? "orchestrate" : undefined);
    const verificationStatus =
      msg.verificationStatus ?? matchedRun?.verificationStatus;
    const verificationReason =
      msg.verificationReason ?? matchedRun?.verificationReason;
    const persistedError = msg.errorMessage ?? matchedRun?.errorMessage;
    const isPrerequisiteBlocked =
      orchestration !== undefined &&
      (orchestration.currentStage.toLowerCase() === "prerequisite" ||
        Boolean(orchestration.prerequisiteMissing));
    return {
      id:
        explicitMsgId ??
        (matchedRun
          ? `${conversation.id}-run-${matchedRun.runId}`
          : `${conversation.id}-msg-${idx}`),
      role: "assistant",
      content: msg.content,
      ...(chatMode ? { chatMode } : {}),
      ...(matchedRun?.thinking ? { thinking: matchedRun.thinking } : {}),
      ...(toolSteps ? { toolSteps } : {}),
      ...(artifacts ? { artifacts } : {}),
      ...(citations ? { citations } : {}),
      ...(memorySaved ? { memorySaved } : {}),
      ...(memoryUsed ? { memoryUsed } : {}),
      ...(route ? { route } : {}),
      ...(routeDecision ? { routeDecision } : {}),
      ...(usage ? { usage } : {}),
      ...(verificationStatus ? { verificationStatus } : {}),
      ...(verificationReason ? { verificationReason } : {}),
      ...(orchestration ? { orchestration } : {}),
      ...(persistedError && !isPrerequisiteBlocked
        ? {
            error: {
              ...(matchedRun?.safeErrorCode
                ? { code: matchedRun.safeErrorCode }
                : {}),
              message: persistedError,
              retryable: true,
            },
          }
        : {}),
      ...(matchedRun
        ? { runId: matchedRun.runId }
        : msg.runId
          ? { runId: msg.runId }
          : {}),
      createdAt: conversation.updatedAt,
    };
  });

  const unfinishedReply = (
    run: FounderConversationRunView,
  ): RichChatMessage => {
    const toolSteps = mapPersistedToolSteps(run.toolSteps);
    const artifacts = mapPersistedArtifacts(run.artifacts);
    const citations = mapPersistedCitations(run.citations);
    const memorySaved = mapPersistedMemorySaved(run.memorySaved);
    const memoryUsed = mapPersistedMemoryUsed(run.memoryUsed);
    const route = mapPersistedRoute(run.route);
    const routeDecision = run.routeDecision;
    const usage = mapPersistedUsage(run.usage);
    const orchestration = run.orchestration;
    const chatMode =
      normalizePersistedChatMode(run.chatMode) ??
      routeDecision?.resolvedMode ??
      (orchestration ? "orchestrate" : undefined);
    const isPrerequisiteBlocked =
      orchestration !== undefined &&
      (orchestration.currentStage.toLowerCase() === "prerequisite" ||
        Boolean(orchestration.prerequisiteMissing));
    const stoppedByOwner = run.safeErrorCode === "cancelled";
    const shouldShowError =
      (run.status === "retryable" || Boolean(run.errorMessage)) &&
      !isPrerequisiteBlocked &&
      // Stop is the owner's choice, not a failure: label it, don't warn.
      !(stoppedByOwner && run.partialText.length > 0);
    return {
      id: `${conversation.id}-run-${run.runId}`,
      role: "assistant",
      content: run.partialText,
      ...(chatMode ? { chatMode } : {}),
      ...(run.thinking ? { thinking: run.thinking } : {}),
      ...(toolSteps ? { toolSteps } : {}),
      ...(artifacts ? { artifacts } : {}),
      ...(citations ? { citations } : {}),
      ...(memorySaved ? { memorySaved } : {}),
      ...(memoryUsed ? { memoryUsed } : {}),
      ...(route ? { route } : {}),
      ...(routeDecision ? { routeDecision } : {}),
      ...(usage ? { usage } : {}),
      ...(run.verificationStatus
        ? { verificationStatus: run.verificationStatus }
        : {}),
      ...(run.verificationReason
        ? { verificationReason: run.verificationReason }
        : {}),
      ...(orchestration ? { orchestration } : {}),
      runId: run.runId,
      ...(stoppedByOwner ? { stopped: true } : {}),
      streaming: run.status === "active",
      ...(shouldShowError
        ? {
            error: {
              ...(run.safeErrorCode ? { code: run.safeErrorCode } : {}),
              message: formatPersistedRunError(
                run.safeErrorCode,
                Boolean(run.partialText),
                run.errorMessage,
                route?.displayName ?? route?.model,
              ),
              retryable: true,
            },
          }
        : {}),
      createdAt: conversation.updatedAt,
    };
  };

  // A reply stopped part-way is not in the saved messages, so it is put back
  // under its question, wherever that is in the chat.
  for (const run of conversation.runs.slice(0, -1)) {
    if (
      usedRunIds.has(run.runId) ||
      run.safeErrorCode !== "cancelled" ||
      !run.partialText
    )
      continue;
    const asked = result.findIndex(
      ({ id, role }) =>
        role === "user" && (id === run.userMessageId || id === run.userEventId),
    );
    if (asked >= 0 && result[asked + 1]?.role !== "assistant")
      result.splice(asked + 1, 0, unfinishedReply(run));
  }

  const latestRun = conversation.runs.at(-1);
  if (
    latestRun &&
    !usedRunIds.has(latestRun.runId) &&
    latestRun.status !== "completed" &&
    (latestRun.partialText.length > 0 ||
      latestRun.status === "retryable" ||
      latestRun.status === "active" ||
      latestRun.status === "reconciliation_required" ||
      Boolean(latestRun.orchestration) ||
      Boolean(latestRun.errorMessage))
  ) {
    result.push(unfinishedReply(latestRun));
  }

  return result;
}

const LOCAL_CLI_GROUP_LABELS: Readonly<Record<string, string>> = {
  "claude-cli": "Claude (Subscription)",
  "codex-cli": "ChatGPT / Codex (Subscription)",
  "antigravity-cli": "Google Antigravity (Subscription)",
  "gemini-cli": "Google Gemini (Subscription)",
};

const FRIENDLY_PROVIDER_LABELS: Readonly<Record<string, string>> = {
  alibaba: "Alibaba Cloud",
  allmodels: "AllModels",
  anthropic: "Anthropic",
  "antigravity-cli": "Google Antigravity",
  "claude-cli": "Claude",
  "codex-cli": "ChatGPT / Codex",
  deepseek: "DeepSeek",
  "gemini-cli": "Google Gemini",
  generic: "Custom endpoint",
  google: "Google",
  minimax: "MiniMax",
  nvidia: "NVIDIA",
  ollama: "Ollama (Local)",
  openai: "OpenAI",
  openrouter: "OpenRouter",
  teyrin: "Teyrin plan",
};

export function formatFriendlyProviderLabel(providerId: string): string {
  return FRIENDLY_PROVIDER_LABELS[providerId] ?? providerId;
}

export const FALLBACK_LOCAL_CLI_MODELS: Readonly<
  Record<string, readonly LocalCliModelView[]>
> = {
  "claude-cli": [
    { id: "sonnet", label: "Claude Sonnet", tier: "strong" },
    { id: "opus", label: "Claude Opus", tier: "flagship" },
    { id: "haiku", label: "Claude Haiku", tier: "fast" },
    {
      id: "claude-cli-default",
      label: "Claude Default",
      tier: "strong",
      isDefault: true,
    },
  ],
  "codex-cli": [
    { id: "gpt-6.2-sol", label: "GPT-6.2 Sol", tier: "strong" },
    { id: "gpt-6.3-astra", label: "GPT-6.3 Astra", tier: "flagship" },
    { id: "gpt-6.1-terra", label: "GPT-6.1 Terra", tier: "strong" },
    { id: "gpt-6-luna", label: "GPT-6 Luna", tier: "fast" },
    {
      id: "codex-cli-default",
      label: "Codex Default",
      tier: "strong",
      isDefault: true,
    },
  ],
  "antigravity-cli": [
    {
      id: "gemini-4-hydrogen-low",
      label: "Gemini 4 Hydrogen (Low)",
      tier: "fast",
    },
    {
      id: "gemini-4-hydrogen-medium",
      label: "Gemini 4 Hydrogen (Medium)",
      tier: "fast",
    },
    {
      id: "gemini-4-hydrogen-high",
      label: "Gemini 4 Hydrogen",
      tier: "fast",
    },
    { id: "gemini-4-neon-high", label: "Gemini 4 Neon", tier: "flagship" },
    { id: "gemini-4-carbon-high", label: "Gemini 4 Carbon", tier: "strong" },
    {
      id: "antigravity-cli-default",
      label: "Antigravity Default",
      tier: "strong",
      isDefault: true,
    },
  ],
  "gemini-cli": [
    { id: "gemini-3.8-flash", label: "Gemini 3.8 Flash", tier: "fast" },
    { id: "gemini-4-carbon", label: "Gemini 4 Carbon", tier: "strong" },
    { id: "gemini-4-neon", label: "Gemini 4 Neon", tier: "flagship" },
    { id: "gemini-2.5-pro", label: "Gemini 2.5 Pro", tier: "flagship" },
    { id: "gemini-2.5-flash", label: "Gemini 2.5 Flash", tier: "fast" },
    {
      id: "gemini-cli-default",
      label: "Gemini Default",
      tier: "strong",
      isDefault: true,
    },
  ],
};

const FRIENDLY_LOCAL_CLI_MODEL_LABELS: Readonly<Record<string, string>> =
  Object.fromEntries(
    Object.values(FALLBACK_LOCAL_CLI_MODELS)
      .flat()
      .map((entry) => [entry.id, entry.label]),
  );

export function formatFriendlyModelLabel(
  modelId: string | undefined,
  route?: {
    readonly displayName?: string;
    readonly model?: string;
    readonly provider?: string;
  },
): string | undefined {
  const raw = modelId ?? route?.model;
  if (raw) {
    const friendly = FRIENDLY_LOCAL_CLI_MODEL_LABELS[raw];
    if (friendly) return friendly;
    return raw;
  }
  return route?.displayName;
}

function orderCliModelsForPicker(
  models: readonly LocalCliModelView[],
): readonly LocalCliModelView[] {
  const named = models.filter((entry) => !entry.isDefault);
  const defaults = models.filter((entry) => entry.isDefault);
  return [...named, ...defaults];
}

const EFFECTIVE_PRESET_LABELS: Readonly<Record<string, string>> = {
  autonomous_value: "Economy",
  balanced: "Balanced",
  cheapest_verified: "Economy",
  custom: "Custom team",
  economy: "Economy",
  local_only: "Local only",
  maximum: "Best quality",
  maximum_quality: "Best quality",
  speed: "Speed priority",
  // Short enough to be read in full beside the Send button.
  subscription_first: "Your plans",
};

function formatComposerDefaultAutoLabel(preset?: string): string {
  const key = preset?.trim().toLowerCase() ?? "";
  const label =
    EFFECTIVE_PRESET_LABELS[key] ??
    (key.length > 0 ? key.replaceAll("_", " ") : "Balanced");
  return `Default · ${label}`;
}

export function buildModelOptions(
  providerState: FounderProviderStateView | null,
  localClis?: readonly LocalCliDetectionView[],
  defaultRoutingPreset?: string,
): readonly ModelOption[] {
  const options: ModelOption[] = [
    {
      value: "auto",
      routeId: "auto",
      label: formatComposerDefaultAutoLabel(defaultRoutingPreset),
      provider: "Auto",
      local: false,
    },
    {
      value: "auto:economy",
      routeId: "auto:economy",
      label: "Economy · this chat",
      provider: "Auto",
      local: false,
    },
    {
      value: "auto:balanced",
      routeId: "auto:balanced",
      label: "Balanced · this chat",
      provider: "Auto",
      local: false,
    },
    {
      value: "auto:maximum",
      routeId: "auto:maximum",
      label: "Best quality · this chat",
      provider: "Auto",
      local: false,
    },
    {
      value: "auto:local",
      routeId: "auto:local",
      label: "Local only · this chat",
      provider: "Local",
      local: true,
    },
    {
      value: "auto:custom",
      routeId: "auto:custom",
      label: "Custom team · this chat",
      provider: "Custom",
      local: false,
    },
  ];
  const cliById = new Map((localClis ?? []).map((cli) => [cli.id, cli]));
  const seenCliIds = new Set<string>();

  const pushCliOptions = (
    cliId: string,
    providerDisplayName: string,
    entries?: readonly {
      readonly id: string;
      readonly isDefault?: boolean;
      readonly label: string;
      readonly tier?: ModelQualityTierView;
    }[],
    configuredDefaultModel?: string,
  ) => {
    if (seenCliIds.has(cliId)) return;
    seenCliIds.add(cliId);
    const group = LOCAL_CLI_GROUP_LABELS[cliId] ?? providerDisplayName;
    const baseEntries: readonly LocalCliModelView[] =
      entries && entries.length > 0
        ? entries.map((entry) => ({
            id: entry.id,
            ...(entry.isDefault ? { isDefault: true } : {}),
            label: entry.label,
            tier: entry.tier ?? "strong",
          }))
        : (FALLBACK_LOCAL_CLI_MODELS[cliId] ?? []);
    const withCustom =
      configuredDefaultModel &&
      !baseEntries.some((entry) => entry.id === configuredDefaultModel)
        ? [
            ...baseEntries,
            {
              id: configuredDefaultModel,
              label: configuredDefaultModel,
              tier: "strong" as const,
            },
          ]
        : baseEntries;
    for (const m of orderCliModelsForPicker(withCustom)) {
      options.push({
        value: `${cliId}|${m.id}`,
        routeId: cliId,
        modelId: m.id,
        label: m.label,
        provider: providerDisplayName,
        group,
        local: false,
        ...(m.isDefault ? { isDefault: true } : {}),
        subscription: true,
        ...(m.tier ? { tier: m.tier } : {}),
      });
    }
  };

  if (providerState) {
    for (const profile of providerState.profiles) {
      if (!profile.configured && !profile.local) continue;
      if (profile.disabled) continue;
      if (profile.id in LOCAL_CLI_GROUP_LABELS) {
        if (!profile.configured) continue;
        const detected = cliById.get(profile.id as LocalCliDetectionView["id"]);
        // Left out on the welcome screen, so Teyrin will not use it.
        if (detected?.disabled) continue;
        pushCliOptions(
          profile.id,
          profile.provider,
          profile.modelEntries ?? detected?.models,
          profile.configuredDefaultModel ?? detected?.configuredDefaultModel,
        );
        continue;
      }
      const models =
        profile.models.length > 0
          ? profile.models
          : profile.model
            ? [profile.model]
            : [];
      if (models.length === 0) {
        options.push({
          value: profile.id,
          routeId: profile.id,
          label: profile.provider,
          provider: profile.provider,
          group: profile.provider,
          local: profile.local,
        });
      } else {
        for (const m of routersFirst(models, (id) => id)) {
          const entry = profile.modelEntries?.find(({ id }) => id === m);
          const isTeyrinPlan = profile.id === "teyrin";
          options.push({
            value: `${profile.id}|${m}`,
            routeId: profile.id,
            modelId: m,
            label: entry?.label ?? m,
            provider: profile.provider,
            group: profile.provider,
            local: profile.local,
            ...(profile.model === m ? { isDefault: true } : {}),
            ...(isTeyrinPlan ? { subscription: true } : {}),
            ...(isFreeCloudModel({
              local: profile.local,
              modelId: m,
              ...(entry?.price ? { price: entry.price } : {}),
              providerId: profile.id,
            })
              ? { free: true }
              : {}),
            ...(entry?.price ? { price: entry.price } : {}),
            ...(entry?.tier ? { tier: entry.tier } : {}),
          });
        }
      }
    }
  }
  for (const cli of localClis ?? []) {
    if (
      !cli.installed ||
      cli.disabled ||
      isSignedOutCli(cli) ||
      seenCliIds.has(cli.id)
    ) {
      continue;
    }
    pushCliOptions(
      cli.id,
      cli.displayName,
      cli.models,
      cli.configuredDefaultModel,
    );
  }
  return options;
}

export function parseModelOptionValue(value: string): {
  readonly routeId: string;
  readonly modelId?: string;
} {
  if (!value || value === "auto") return { routeId: "auto" };
  if (value.startsWith("auto:")) return { routeId: value };
  const sep = value.indexOf("|");
  if (sep < 0) return { routeId: value };
  return {
    routeId: value.slice(0, sep),
    modelId: value.slice(sep + 1) || undefined,
  };
}
