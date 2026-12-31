import { Unzip, UnzipInflate } from "fflate";

/** The most text the importer reads in one go, a little under its own limit. */
const MAX_IMPORT_CHARS = 48 * 1024 * 1024;
/** Unpacked chats bigger than this are refused, so a bad zip cannot fill memory. */
const MAX_UNPACKED_BYTES = 400 * 1024 * 1024;

/** Newer ChatGPT exports split the chats: conversations-000.json, -001.json… */
const CHATS_FILE = /(?:^|\/)conversations(?:[-_]\d+)?\.json$/iu;

export interface ChatExportFileV1 {
  readonly name: string;
  readonly size: number;
  stream(): ReadableStream<Uint8Array>;
}

export interface ChatExportV1 {
  /** Older chats that did not fit. The newest are always kept. */
  readonly leftOut: number;
  readonly rawJson: string;
}

/**
 * Reads the file ChatGPT or Claude sends: the zip as it arrives, or the
 * conversations.json inside it. A zip is read as a stream and only its chats are
 * unpacked, so one full of pictures costs no memory.
 */
export async function readChatExportV1(
  files: readonly ChatExportFileV1[],
): Promise<ChatExportV1> {
  const texts: string[] = [];
  const budget = { left: MAX_UNPACKED_BYTES };
  for (const file of files) {
    texts.push(
      ...(/\.zip$/iu.test(file.name)
        ? await chatsInZip(file, budget)
        : [await readAll(file, budget)]),
    );
  }
  const only = texts.length === 1 ? texts[0] : undefined;
  if (only !== undefined && only.length <= MAX_IMPORT_CHARS) {
    return { leftOut: 0, rawJson: only };
  }
  return newestThatFit(texts.flatMap(chatList));
}

function tooBig(): Error {
  return new Error("This export is too big to read on this computer.");
}

function damaged(): Error {
  return new Error("This zip is damaged. Download the export again.");
}

async function readAll(
  file: ChatExportFileV1,
  budget: { left: number },
): Promise<string> {
  const decoder = new TextDecoder();
  let text = "";
  const reader = file.stream().getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return text + decoder.decode();
    budget.left -= value.length;
    if (budget.left < 0) throw tooBig();
    text += decoder.decode(value, { stream: true });
  }
}

async function chatsInZip(
  file: ChatExportFileV1,
  budget: { left: number },
): Promise<string[]> {
  const found = new Map<string, string>();
  const finished = new Set<string>();
  let failure: Error | undefined;
  const unzip = new Unzip((entry) => {
    // Anything not started here is passed over without being unpacked.
    if (!CHATS_FILE.test(entry.name)) return;
    const decoder = new TextDecoder();
    entry.ondata = (error, chunk, final) => {
      if (error) {
        failure ??= new Error(
          "This zip is damaged. Download the export again.",
        );
        return;
      }
      budget.left -= chunk.length;
      if (budget.left < 0) {
        failure ??= tooBig();
        entry.terminate();
        return;
      }
      found.set(
        entry.name,
        (found.get(entry.name) ?? "") +
          decoder.decode(chunk, { stream: !final }),
      );
      if (final) finished.add(entry.name);
    };
    entry.start();
  });
  unzip.register(UnzipInflate);
  const reader = file.stream().getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      try {
        unzip.push(value ?? new Uint8Array(0), done);
      } catch {
        failure ??= damaged();
      }
      if (failure) throw failure;
      if (done) break;
    }
  } finally {
    void reader.cancel().catch(() => undefined);
  }
  if (found.size === 0) {
    throw new Error(
      "There are no chats in this zip. Choose the export ChatGPT or Claude sent you.",
    );
  }
  if (finished.size < found.size) {
    throw damaged();
  }
  return [...found]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([, text]) => text);
}

function chatList(text: string): Record<string, unknown>[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text.replace(/^\uFEFF/u, ""));
  } catch {
    throw new Error(
      "These chats could not be read. Download the export again.",
    );
  }
  const list = Array.isArray(parsed)
    ? parsed
    : (parsed as { conversations?: unknown } | null)?.conversations;
  if (!Array.isArray(list)) throw tooBig();
  return list.filter(
    (entry): entry is Record<string, unknown> =>
      typeof entry === "object" && entry !== null,
  );
}

function lastUsed(chat: Record<string, unknown>): number {
  for (const key of [
    "update_time",
    "updated_at",
    "create_time",
    "created_at",
  ]) {
    const value = chat[key];
    if (typeof value === "number") return value * 1000;
    if (typeof value === "string") {
      const ms = Date.parse(value);
      if (Number.isFinite(ms)) return ms;
    }
  }
  return 0;
}

function newestThatFit(chats: Record<string, unknown>[]): ChatExportV1 {
  const kept: string[] = [];
  let size = 2;
  for (const chat of chats.toSorted((a, b) => lastUsed(b) - lastUsed(a))) {
    const text = JSON.stringify(chat);
    if (size + text.length + 1 > MAX_IMPORT_CHARS) break;
    kept.push(text);
    size += text.length + 1;
  }
  return {
    leftOut: chats.length - kept.length,
    rawJson: `[${kept.join(",")}]`,
  };
}
