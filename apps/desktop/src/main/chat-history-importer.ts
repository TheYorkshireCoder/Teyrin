import { createHash } from "node:crypto";

import type { DataClassification } from "@teyrin/contracts" with {
  "resolution-mode": "import",
};

import {
  parseExternalMemories,
  type ParsedExternalMemoryItemV1,
} from "./memory-import-parsers.js";
import { classifyUserPrompt } from "./prompt-classification.js";

/**
 * Pure parser and previewer for full chat history exports (ChatGPT
 * `conversations.json`, Claude `conversations.json`, and generic JSON or
 * Markdown transcripts).
 *
 * Security invariants:
 * - Every imported conversation is classified via `classifyUserPrompt` across
 *   its title and all messages, taking the highest classification (F01).
 * - Extracted memory candidates always pass through `parseExternalMemories`,
 *   enforcing Rule 2 prompt-injection filtering, deduplication, and F01
 *   classification.
 * - Pure in-memory parsing with strict size and count caps; no I/O or network.
 */

export type ChatHistoryImportSourceV1 = "chatgpt" | "claude" | "generic";

export interface ImportedChatMessageV1 {
  readonly role: "user" | "assistant";
  readonly text: string;
  readonly createdAt: string;
}

export interface ImportedConversationV1 {
  readonly id: string;
  readonly title: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly classification: DataClassification;
  readonly messages: readonly ImportedChatMessageV1[];
}

export interface ChatHistoryImportPreviewOptionsV1 {
  readonly maxConversations?: number;
  readonly maxMessagesPerConversation?: number;
  readonly extractMemories?: boolean;
}

export interface ChatHistoryImportPreviewV1 {
  readonly detectedSource: ChatHistoryImportSourceV1;
  readonly totalConversations: number;
  readonly totalMessages: number;
  readonly dateRange?: {
    readonly earliest: string;
    readonly latest: string;
  };
  readonly sampleTitles: readonly string[];
  readonly extractedMemoryCandidatesCount: number;
}

export interface ChatHistoryImportOptionsV1 {
  readonly maxConversations?: number;
  readonly maxMessagesPerConversation?: number;
  readonly extractMemories?: boolean;
}

export interface ChatHistoryImportResultV1 {
  readonly detectedSource: ChatHistoryImportSourceV1;
  readonly conversations: readonly ImportedConversationV1[];
  readonly memoryCandidates: readonly ParsedExternalMemoryItemV1[];
  readonly skippedSuspiciousMemories: number;
}

export const CHAT_HISTORY_DEFAULT_MAX_CONVERSATIONS = 500;
export const CHAT_HISTORY_DEFAULT_MAX_MESSAGES_PER_CONVERSATION = 500;
export const CHAT_HISTORY_MAX_INPUT_CHARS = 50 * 1024 * 1024;
/** What the app itself uses: years of chats, each one to its end. */
export const CHAT_HISTORY_IMPORT_LIMITS = {
  maxConversations: 10_000,
  maxMessagesPerConversation: 5_000,
} as const;
export const CHAT_HISTORY_MAX_MESSAGE_CHARS = 50_000;
const SAMPLE_TITLES_LIMIT = 8;
const MEMORY_CANDIDATE_MAX_LINES = 600;

const CLASSIFICATION_RANK: Readonly<Record<DataClassification, number>> = {
  confidential: 2,
  internal: 1,
  public: 0,
  restricted: 3,
};

interface RawConversation {
  readonly id?: string;
  readonly title?: string;
  readonly createdAt?: string;
  readonly updatedAt?: string;
  readonly messages: readonly ImportedChatMessageV1[];
}

/* ---------------------------------------------------------------------- */
/* Public entry points                                                     */
/* ---------------------------------------------------------------------- */

export function previewChatHistoryImport(
  rawJson: string,
  options: ChatHistoryImportPreviewOptionsV1 = {},
): ChatHistoryImportPreviewV1 {
  const parsed = parseChatHistoryForImport(rawJson, {
    extractMemories: options.extractMemories ?? true,
    ...(options.maxConversations !== undefined
      ? { maxConversations: options.maxConversations }
      : {}),
    ...(options.maxMessagesPerConversation !== undefined
      ? { maxMessagesPerConversation: options.maxMessagesPerConversation }
      : {}),
  });

  let totalMessages = 0;
  let earliestMs: number | undefined;
  let latestMs: number | undefined;
  let earliestIso: string | undefined;
  let latestIso: string | undefined;

  const considerDate = (iso: string | undefined): void => {
    if (!iso) return;
    const ms = Date.parse(iso);
    if (!Number.isFinite(ms)) return;
    if (earliestMs === undefined || ms < earliestMs) {
      earliestMs = ms;
      earliestIso = new Date(ms).toISOString();
    }
    if (latestMs === undefined || ms > latestMs) {
      latestMs = ms;
      latestIso = new Date(ms).toISOString();
    }
  };

  for (const conversation of parsed.conversations) {
    totalMessages += conversation.messages.length;
    considerDate(conversation.createdAt);
    considerDate(conversation.updatedAt);
    for (const message of conversation.messages) {
      considerDate(message.createdAt);
    }
  }

  return {
    detectedSource: parsed.detectedSource,
    extractedMemoryCandidatesCount: parsed.memoryCandidates.length,
    sampleTitles: parsed.conversations
      .slice(0, SAMPLE_TITLES_LIMIT)
      .map((conversation) => conversation.title),
    totalConversations: parsed.conversations.length,
    totalMessages,
    ...(earliestIso && latestIso
      ? { dateRange: { earliest: earliestIso, latest: latestIso } }
      : {}),
  };
}

export function parseChatHistoryForImport(
  rawJson: string,
  options: ChatHistoryImportOptionsV1 = {},
): ChatHistoryImportResultV1 {
  const maxConversations = clampLimit(
    options.maxConversations,
    CHAT_HISTORY_DEFAULT_MAX_CONVERSATIONS,
  );
  const maxMessagesPerConversation = clampLimit(
    options.maxMessagesPerConversation,
    CHAT_HISTORY_DEFAULT_MAX_MESSAGES_PER_CONVERSATION,
  );
  const extractMemories = options.extractMemories ?? true;

  const input = (typeof rawJson === "string" ? rawJson : "")
    .slice(0, CHAT_HISTORY_MAX_INPUT_CHARS)
    .replace(/^\uFEFF/u, "")
    .trim();

  if (!input) {
    return {
      conversations: [],
      detectedSource: "generic",
      memoryCandidates: [],
      skippedSuspiciousMemories: 0,
    };
  }

  let detectedSource: ChatHistoryImportSourceV1;
  let rawConversations: RawConversation[];

  const parsedJson = tryParseJson(input);
  if (parsedJson.ok) {
    const records = unwrapConversationList(parsedJson.value);
    if (isChatGptExport(records)) {
      detectedSource = "chatgpt";
      rawConversations = parseChatGptConversations(
        records,
        maxConversations,
        maxMessagesPerConversation,
      );
    } else if (isClaudeExport(records)) {
      detectedSource = "claude";
      rawConversations = parseClaudeConversations(
        records,
        maxConversations,
        maxMessagesPerConversation,
      );
    } else {
      detectedSource = "generic";
      rawConversations = parseGenericJsonConversations(
        parsedJson.value,
        maxConversations,
        maxMessagesPerConversation,
      );
    }
  } else {
    detectedSource = "generic";
    rawConversations = parseMarkdownTranscript(
      input,
      maxConversations,
      maxMessagesPerConversation,
    );
  }

  const conversations: ImportedConversationV1[] = [];
  const seenIds = new Set<string>();
  const fallbackNow = new Date(0).toISOString();

  for (const raw of rawConversations) {
    if (conversations.length >= maxConversations) break;
    const messages = raw.messages
      .slice(0, maxMessagesPerConversation)
      .filter((message) => message.text.trim().length > 0);
    if (messages.length === 0) continue;

    const firstDate = messages[0]?.createdAt;
    const lastDate = messages[messages.length - 1]?.createdAt;
    const createdAt = raw.createdAt ?? firstDate ?? fallbackNow;
    const updatedAt = raw.updatedAt ?? lastDate ?? createdAt;
    const title = normalizeTitle(raw.title, messages[0]?.text);
    const id = uniqueConversationId(
      raw.id,
      `${detectedSource}:${title}:${createdAt}:${messages[0]?.text.slice(0, 120) ?? ""}`,
      seenIds,
    );
    const classification = classifyConversation(title, messages);

    conversations.push({
      classification,
      createdAt,
      id,
      messages,
      title,
      updatedAt,
    });
  }

  if (!extractMemories || conversations.length === 0) {
    return {
      conversations,
      detectedSource,
      memoryCandidates: [],
      skippedSuspiciousMemories: 0,
    };
  }

  const candidateText = buildMemoryCandidateTranscript(conversations);
  if (!candidateText) {
    return {
      conversations,
      detectedSource,
      memoryCandidates: [],
      skippedSuspiciousMemories: 0,
    };
  }

  const memoryResult = parseExternalMemories(candidateText, {
    source: detectedSource === "generic" ? "auto" : detectedSource,
  });

  return {
    conversations,
    detectedSource,
    memoryCandidates: memoryResult.items,
    skippedSuspiciousMemories: memoryResult.skippedSuspicious,
  };
}

/* ---------------------------------------------------------------------- */
/* ChatGPT `conversations.json` parser                                     */
/* ---------------------------------------------------------------------- */

function isChatGptExport(records: readonly Record<string, unknown>[]): boolean {
  return records.some(
    (item) =>
      isRecord(item.mapping) &&
      (typeof item.current_node === "string" ||
        typeof item.create_time === "number" ||
        Object.values(item.mapping).some(
          (node) => isRecord(node) && "message" in node,
        )),
  );
}

function parseChatGptConversations(
  records: readonly Record<string, unknown>[],
  maxConversations: number,
  maxMessagesPerConversation: number,
): RawConversation[] {
  const results: RawConversation[] = [];
  for (const record of records) {
    if (results.length >= maxConversations) break;
    if (!isRecord(record.mapping)) continue;

    const mapping = record.mapping;
    const createdAt = normalizeTimestamp(record.create_time);
    const updatedAt = normalizeTimestamp(record.update_time) ?? createdAt;
    const currentNode =
      typeof record.current_node === "string" && record.current_node in mapping
        ? record.current_node
        : findDeepestChatGptNode(mapping);

    const chain = currentNode
      ? traceChatGptBranch(mapping, currentNode)
      : Object.values(mapping).filter(isRecord);

    const messages: ImportedChatMessageV1[] = [];
    for (const node of chain) {
      if (messages.length >= maxMessagesPerConversation) break;
      const msg = node.message;
      if (!isRecord(msg)) continue;
      if (isChatGptHiddenMessage(msg)) continue;

      const role = normalizeChatGptRole(msg.author);
      if (!role) continue;

      const text = extractChatGptContentText(msg.content);
      if (!text) continue;

      const msgCreatedAt =
        normalizeTimestamp(msg.create_time) ??
        normalizeTimestamp(msg.update_time) ??
        createdAt ??
        new Date(0).toISOString();

      messages.push({
        createdAt: msgCreatedAt,
        role,
        text: capMessageText(text),
      });
    }

    if (messages.length === 0) continue;
    results.push({
      ...(createdAt ? { createdAt } : {}),
      ...(typeof record.conversation_id === "string"
        ? { id: record.conversation_id }
        : typeof record.id === "string"
          ? { id: record.id }
          : {}),
      messages,
      ...(typeof record.title === "string" ? { title: record.title } : {}),
      ...(updatedAt ? { updatedAt } : {}),
    });
  }
  return results;
}

function traceChatGptBranch(
  mapping: Record<string, unknown>,
  leafId: string,
): Record<string, unknown>[] {
  const reversed: Record<string, unknown>[] = [];
  const visited = new Set<string>();
  let cursor: string | undefined = leafId;

  while (cursor && !visited.has(cursor)) {
    visited.add(cursor);
    const node: unknown = mapping[cursor];
    if (!isRecord(node)) break;
    reversed.push(node);
    cursor = typeof node.parent === "string" ? node.parent : undefined;
  }

  reversed.reverse();
  return reversed;
}

function findDeepestChatGptNode(
  mapping: Record<string, unknown>,
): string | undefined {
  let bestId: string | undefined;
  let bestScore = -1;

  for (const [id, value] of Object.entries(mapping)) {
    if (!isRecord(value)) continue;
    const children = Array.isArray(value.children) ? value.children : [];
    const isLeaf = children.length === 0;
    const msg = isRecord(value.message) ? value.message : undefined;
    const createTime =
      msg && typeof msg.create_time === "number" ? msg.create_time : 0;
    const score = (isLeaf ? 1e12 : 0) + createTime;
    if (score > bestScore) {
      bestScore = score;
      bestId = id;
    }
  }
  return bestId;
}

function isChatGptHiddenMessage(message: Record<string, unknown>): boolean {
  const metadata = isRecord(message.metadata) ? message.metadata : undefined;
  if (metadata?.is_visually_hidden_from_conversation === true) return true;
  if (metadata?.is_user_system_message === true) return true;
  return false;
}

function normalizeChatGptRole(
  author: unknown,
): "user" | "assistant" | undefined {
  if (!isRecord(author) || typeof author.role !== "string") return undefined;
  const role = author.role.toLowerCase();
  if (role === "user") return "user";
  if (role === "assistant") return "assistant";
  return undefined;
}

function extractChatGptContentText(content: unknown): string {
  if (typeof content === "string") return content.trim();
  if (!isRecord(content)) return "";

  const parts = content.parts;
  if (Array.isArray(parts)) {
    const pieces: string[] = [];
    for (const part of parts) {
      if (typeof part === "string") {
        const trimmed = part.trim();
        if (trimmed) pieces.push(trimmed);
      } else if (isRecord(part)) {
        if (typeof part.text === "string" && part.text.trim()) {
          pieces.push(part.text.trim());
        } else if (typeof part.content === "string" && part.content.trim()) {
          pieces.push(part.content.trim());
        }
      }
    }
    if (pieces.length > 0) return pieces.join("\n");
  }

  if (typeof content.text === "string" && content.text.trim()) {
    return content.text.trim();
  }
  return "";
}

/* ---------------------------------------------------------------------- */
/* Claude `conversations.json` parser                                      */
/* ---------------------------------------------------------------------- */

function isClaudeExport(records: readonly Record<string, unknown>[]): boolean {
  return records.some(
    (item) =>
      Array.isArray(item.chat_messages) &&
      (typeof item.name === "string" ||
        typeof item.uuid === "string" ||
        item.chat_messages.some(
          (msg) =>
            isRecord(msg) &&
            (msg.sender === "human" || msg.sender === "assistant"),
        )),
  );
}

function parseClaudeConversations(
  records: readonly Record<string, unknown>[],
  maxConversations: number,
  maxMessagesPerConversation: number,
): RawConversation[] {
  const results: RawConversation[] = [];
  for (const record of records) {
    if (results.length >= maxConversations) break;
    if (!Array.isArray(record.chat_messages)) continue;

    const createdAt = normalizeTimestamp(record.created_at);
    const updatedAt = normalizeTimestamp(record.updated_at) ?? createdAt;

    const messages: ImportedChatMessageV1[] = [];
    for (const rawMsg of record.chat_messages) {
      if (messages.length >= maxMessagesPerConversation) break;
      if (!isRecord(rawMsg)) continue;

      const role = normalizeClaudeSender(rawMsg.sender);
      if (!role) continue;

      const text = extractClaudeMessageText(rawMsg);
      if (!text) continue;

      const msgCreatedAt =
        normalizeTimestamp(rawMsg.created_at) ??
        normalizeTimestamp(rawMsg.updated_at) ??
        createdAt ??
        new Date(0).toISOString();

      messages.push({
        createdAt: msgCreatedAt,
        role,
        text: capMessageText(text),
      });
    }

    if (messages.length === 0) continue;
    results.push({
      ...(createdAt ? { createdAt } : {}),
      ...(typeof record.uuid === "string"
        ? { id: record.uuid }
        : typeof record.id === "string"
          ? { id: record.id }
          : {}),
      messages,
      ...(typeof record.name === "string"
        ? { title: record.name }
        : typeof record.title === "string"
          ? { title: record.title }
          : {}),
      ...(updatedAt ? { updatedAt } : {}),
    });
  }
  return results;
}

function normalizeClaudeSender(
  sender: unknown,
): "user" | "assistant" | undefined {
  if (typeof sender !== "string") return undefined;
  const lowered = sender.toLowerCase();
  if (lowered === "human" || lowered === "user") return "user";
  if (lowered === "assistant") return "assistant";
  return undefined;
}

function extractClaudeMessageText(message: Record<string, unknown>): string {
  const blocks: string[] = [];
  if (Array.isArray(message.content)) {
    for (const block of message.content) {
      if (typeof block === "string" && block.trim()) {
        blocks.push(block.trim());
      } else if (isRecord(block)) {
        const type = typeof block.type === "string" ? block.type : "text";
        if (
          (type === "text" ||
            type === "output_text" ||
            type === "input_text") &&
          typeof block.text === "string" &&
          block.text.trim()
        ) {
          blocks.push(block.text.trim());
        }
      }
    }
  }
  if (blocks.length > 0) return blocks.join("\n");
  if (typeof message.text === "string" && message.text.trim()) {
    return message.text.trim();
  }
  return "";
}

/* ---------------------------------------------------------------------- */
/* Generic JSON & Markdown fallback parsers                                */
/* ---------------------------------------------------------------------- */

function parseGenericJsonConversations(
  value: unknown,
  maxConversations: number,
  maxMessagesPerConversation: number,
): RawConversation[] {
  const results: RawConversation[] = [];
  const list = unwrapConversationList(value);

  // Case 1: array of conversations with `messages` / `turns` / `history`
  const structured = list.filter(
    (item) =>
      Array.isArray(item.messages) ||
      Array.isArray(item.turns) ||
      Array.isArray(item.history),
  );
  if (structured.length > 0) {
    for (const record of structured) {
      if (results.length >= maxConversations) break;
      const rawMessages = (
        Array.isArray(record.messages)
          ? record.messages
          : Array.isArray(record.turns)
            ? record.turns
            : (record.history as unknown[])
      ) as unknown[];
      const createdAt =
        normalizeTimestamp(record.createdAt) ??
        normalizeTimestamp(record.created_at);
      const updatedAt =
        normalizeTimestamp(record.updatedAt) ??
        normalizeTimestamp(record.updated_at) ??
        createdAt;
      const messages = parseGenericMessages(
        rawMessages,
        maxMessagesPerConversation,
        createdAt,
      );
      if (messages.length === 0) continue;
      results.push({
        ...(createdAt ? { createdAt } : {}),
        ...(typeof record.id === "string" ? { id: record.id } : {}),
        messages,
        ...(typeof record.title === "string"
          ? { title: record.title }
          : typeof record.name === "string"
            ? { title: record.name }
            : {}),
        ...(updatedAt ? { updatedAt } : {}),
      });
    }
    return results;
  }

  // Case 2: flat array of messages
  if (Array.isArray(value)) {
    const messages = parseGenericMessages(
      value,
      maxMessagesPerConversation,
      undefined,
    );
    if (messages.length > 0) {
      results.push({ messages });
    }
  }
  return results;
}

function parseGenericMessages(
  rawMessages: readonly unknown[],
  maxMessages: number,
  fallbackDate: string | undefined,
): ImportedChatMessageV1[] {
  const messages: ImportedChatMessageV1[] = [];
  for (const item of rawMessages) {
    if (messages.length >= maxMessages) break;
    if (!isRecord(item)) continue;
    const rawRole = item.role ?? item.sender ?? item.author;
    const role = normalizeGenericRole(rawRole);
    if (!role) continue;
    const text = extractGenericText(item);
    if (!text) continue;
    const createdAt =
      normalizeTimestamp(item.createdAt) ??
      normalizeTimestamp(item.created_at) ??
      normalizeTimestamp(item.timestamp) ??
      fallbackDate ??
      new Date(0).toISOString();
    messages.push({
      createdAt,
      role,
      text: capMessageText(text),
    });
  }
  return messages;
}

function normalizeGenericRole(
  value: unknown,
): "user" | "assistant" | undefined {
  if (typeof value !== "string") return undefined;
  const lowered = value.trim().toLowerCase();
  if (lowered === "user" || lowered === "human" || lowered === "me") {
    return "user";
  }
  if (
    lowered === "assistant" ||
    lowered === "ai" ||
    lowered === "model" ||
    lowered === "chatgpt" ||
    lowered === "claude"
  ) {
    return "assistant";
  }
  return undefined;
}

function extractGenericText(item: Record<string, unknown>): string {
  if (typeof item.text === "string" && item.text.trim()) {
    return item.text.trim();
  }
  if (typeof item.content === "string" && item.content.trim()) {
    return item.content.trim();
  }
  if (Array.isArray(item.content)) {
    return extractClaudeMessageText(item);
  }
  if (typeof item.message === "string" && item.message.trim()) {
    return item.message.trim();
  }
  return "";
}

const MD_TITLE_HEADING = /^#\s+(.+?)\s*#*$/u;
const MD_ROLE_LINE =
  /^(?:(?:#{2,6}\s+)?(?:\*\*)?(User|Human|Me|Assistant|AI|ChatGPT|Claude)(?:\*\*)?\s*:)\s*(.*)$/iu;

function parseMarkdownTranscript(
  input: string,
  maxConversations: number,
  maxMessagesPerConversation: number,
): RawConversation[] {
  const lines = input.replace(/\r\n?/gu, "\n").split("\n");
  const conversations: RawConversation[] = [];
  let currentTitle: string | undefined;
  let currentMessages: ImportedChatMessageV1[] = [];
  let activeRole: "user" | "assistant" | undefined;
  let activeBuffer: string[] = [];

  const flushMessage = (): void => {
    if (!activeRole) return;
    const text = activeBuffer.join("\n").trim();
    if (text && currentMessages.length < maxMessagesPerConversation) {
      currentMessages.push({
        createdAt: new Date(0).toISOString(),
        role: activeRole,
        text: capMessageText(text),
      });
    }
    activeRole = undefined;
    activeBuffer = [];
  };

  const flushConversation = (): void => {
    flushMessage();
    if (currentMessages.length > 0 && conversations.length < maxConversations) {
      conversations.push({
        messages: currentMessages,
        ...(currentTitle ? { title: currentTitle } : {}),
      });
    }
    currentMessages = [];
  };

  for (const line of lines) {
    const titleMatch = MD_TITLE_HEADING.exec(line.trim());
    if (titleMatch) {
      flushConversation();
      currentTitle = titleMatch[1]?.trim();
      continue;
    }
    const roleMatch = MD_ROLE_LINE.exec(line.trim());
    if (roleMatch) {
      flushMessage();
      activeRole = normalizeGenericRole(roleMatch[1]);
      const rest = (roleMatch[2] ?? "").trim();
      if (rest) activeBuffer.push(rest);
      continue;
    }
    if (activeRole) {
      activeBuffer.push(line);
    }
  }
  flushConversation();
  return conversations;
}

/* ---------------------------------------------------------------------- */
/* Classification & Memory extraction helpers                              */
/* ---------------------------------------------------------------------- */

function classifyConversation(
  title: string,
  messages: readonly ImportedChatMessageV1[],
): DataClassification {
  let highest = classifyUserPrompt(title).classification;
  for (const message of messages) {
    highest = higherClassification(
      highest,
      classifyUserPrompt(message.text).classification,
    );
    if (highest === "restricted") return "restricted";
  }
  return highest;
}

const MEMORY_SIGNAL =
  /\b(remember|prefer|preference|always|never|my name|i live|i work|i am a|i'm a|my partner|my wife|my husband|my team|we decided|decided to|tech stack|workflow|todo|to-do|follow up|remind me|my goal|working on)\b/iu;

function buildMemoryCandidateTranscript(
  conversations: readonly ImportedConversationV1[],
): string {
  const lines: string[] = [];
  for (const conversation of conversations) {
    if (lines.length >= MEMORY_CANDIDATE_MAX_LINES) break;
    for (const message of conversation.messages) {
      if (lines.length >= MEMORY_CANDIDATE_MAX_LINES) break;
      if (message.role !== "user") continue;
      for (const rawLine of message.text.split(/\r?\n/u)) {
        if (lines.length >= MEMORY_CANDIDATE_MAX_LINES) break;
        const trimmed = rawLine.trim();
        if (trimmed.length < 12 || trimmed.length > 500) continue;
        if (MEMORY_SIGNAL.test(trimmed)) {
          lines.push(`- ${trimmed}`);
        }
      }
    }
  }
  return lines.join("\n");
}

/* ---------------------------------------------------------------------- */
/* Low-level helpers                                                       */
/* ---------------------------------------------------------------------- */

function higherClassification(
  left: DataClassification,
  right: DataClassification,
): DataClassification {
  return CLASSIFICATION_RANK[right] > CLASSIFICATION_RANK[left] ? right : left;
}

function clampLimit(value: number | undefined, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(0, Math.floor(value));
}

function capMessageText(text: string): string {
  const trimmed = text.trim();
  if (trimmed.length <= CHAT_HISTORY_MAX_MESSAGE_CHARS) return trimmed;
  return `${trimmed.slice(0, CHAT_HISTORY_MAX_MESSAGE_CHARS - 1).trimEnd()}…`;
}

function normalizeTitle(
  rawTitle: string | undefined,
  firstMessageText: string | undefined,
): string {
  const cleaned = (rawTitle ?? "").replace(/\s+/gu, " ").trim();
  if (cleaned) return cleaned.slice(0, 140);
  const fallback = (firstMessageText ?? "Imported conversation")
    .replace(/\s+/gu, " ")
    .trim();
  return fallback.slice(0, 80) || "Imported conversation";
}

function uniqueConversationId(
  rawId: string | undefined,
  seed: string,
  seen: Set<string>,
): string {
  const base =
    rawId && rawId.trim().length > 0
      ? rawId.trim().slice(0, 100)
      : `imp-${createHash("sha256").update(seed).digest("hex").slice(0, 16)}`;
  if (!seen.has(base)) {
    seen.add(base);
    return base;
  }
  let suffix = 2;
  while (seen.has(`${base}-${suffix}`)) suffix += 1;
  const unique = `${base}-${suffix}`;
  seen.add(unique);
  return unique;
}

function normalizeTimestamp(value: unknown): string | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    // ChatGPT uses Unix epoch seconds (e.g. 1700000000.123); ms is > 1e12.
    const ms = value < 1e12 ? Math.round(value * 1000) : Math.round(value);
    const date = new Date(ms);
    if (!Number.isNaN(date.getTime())) return date.toISOString();
  }
  if (typeof value === "string" && value.trim()) {
    const parsed = Date.parse(value.trim());
    if (Number.isFinite(parsed)) return new Date(parsed).toISOString();
  }
  return undefined;
}

function unwrapConversationList(value: unknown): Record<string, unknown>[] {
  if (Array.isArray(value)) {
    return value.filter(isRecord);
  }
  if (isRecord(value)) {
    if (Array.isArray(value.conversations)) {
      return value.conversations.filter(isRecord);
    }
    if (Array.isArray(value.items)) {
      return value.items.filter(isRecord);
    }
    return [value];
  }
  return [];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function tryParseJson(
  input: string,
): { readonly ok: true; readonly value: unknown } | { readonly ok: false } {
  if (!/^[[{]/u.test(input)) return { ok: false };
  try {
    return { ok: true, value: JSON.parse(input) as unknown };
  } catch {
    return { ok: false };
  }
}
