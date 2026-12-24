import { createHash } from "node:crypto";

import type {
  TrustedChatToolResultV1,
  TrustedChatToolV1,
} from "@teyrin/chat-runtime" with { "resolution-mode": "import" };
import type {
  DataClassification,
  JsonObject,
  SourceCitation,
} from "@teyrin/contracts" with { "resolution-mode": "import" };

import {
  MAX_WRITE_TEXT,
  writeResult,
  type ApprovalFieldV1,
  type ToolWriteGateV1,
  type ToolWriteRequestV1,
} from "./connector-tools.js";
import {
  readMessage,
  searchMessages,
  sendMessage,
  type PersonalMailClientOptionsV1,
} from "./personal-mail-client.js";
import type {
  PersonalMailAccountViewV1,
  PersonalMailStore,
} from "./personal-mail-store.js";

const MAIL_CLASSIFICATION: DataClassification = "confidential";
const DEFAULT_MAX_RESULT_BYTES = 24_000;
const ALL_CLASSIFICATIONS: readonly DataClassification[] = [
  "public",
  "internal",
  "confidential",
  "restricted",
];

export interface PersonalMailClientV1 {
  readonly readMessage: typeof readMessage;
  readonly searchMessages: typeof searchMessages;
  readonly sendMessage: typeof sendMessage;
}

export interface PersonalMailToolContextV1 {
  readonly client?: PersonalMailClientV1;
  readonly clientOptions?: PersonalMailClientOptionsV1;
  readonly gate: ToolWriteGateV1;
  readonly maxResultBytes?: number;
  readonly store: PersonalMailStore;
}

const DEFAULT_CLIENT: PersonalMailClientV1 = {
  readMessage,
  searchMessages,
  sendMessage,
};

/**
 * Builds chat tools for all configured personal/multi-account email accounts.
 * Returns `[]` when no accounts are configured so unconfigured users have zero
 * tool overhead.
 */
export function buildPersonalMailTools(
  context: PersonalMailToolContextV1,
): readonly TrustedChatToolV1[] {
  const accounts = context.store.list();
  if (accounts.length === 0) return [];

  const client = context.client ?? DEFAULT_CLIENT;
  const maxResultBytes = context.maxResultBytes ?? DEFAULT_MAX_RESULT_BYTES;

  const listAccountsTool: TrustedChatToolV1 = {
    applicableClassifications: ALL_CLASSIFICATIONS,
    cancellation: "abort_signal",
    definition: {
      description:
        "List all connected personal email accounts (id, label, email address, and provider). Use this before reading or sending when you need to choose an account.",
      inputSchema: {
        additionalProperties: false,
        properties: {},
        type: "object",
      },
      name: "mail.list_accounts",
    },
    deriveResultClassification: (record) =>
      record.classification ?? MAIL_CLASSIFICATION,
    effectClass: "read",
    isEligible: () => true,
    label: "Listing email accounts…",
    maxResultBytes,
    name: "mail.list_accounts",
    async execute(): Promise<TrustedChatToolResultV1> {
      const current = context.store.list();
      if (current.length === 0) {
        return {
          classification: MAIL_CLASSIFICATION,
          content: "No personal email accounts are connected.",
          status: "success",
        };
      }
      const lines = current.map(
        (acct) =>
          `- [Account: ${acct.label} <${acct.email}>] id=${acct.id} provider=${acct.provider} status=${acct.status}`,
      );
      return {
        classification: MAIL_CLASSIFICATION,
        content: `Connected email accounts (${current.length}):\n${lines.join("\n")}`,
        status: "success",
      };
    },
  };

  const searchTool: TrustedChatToolV1 = {
    applicableClassifications: ALL_CLASSIFICATIONS,
    cancellation: "abort_signal",
    definition: {
      description:
        "Search one connected email account (by id, email, or label) OR omit 'account' to search across ALL connected email accounts at once. Returns senders, subjects, dates, and UIDs for mail.read.",
      inputSchema: {
        additionalProperties: false,
        properties: {
          account: {
            description:
              "Optional account id, email address, or label. Omit to search all connected accounts.",
            maxLength: 320,
            minLength: 1,
            type: "string",
          },
          folder: {
            description: "Optional IMAP folder name (defaults to INBOX).",
            maxLength: 200,
            minLength: 1,
            type: "string",
          },
          limit: {
            maximum: 50,
            minimum: 1,
            type: "integer",
          },
          query: {
            description: "Optional text query to search for.",
            maxLength: 500,
            minLength: 1,
            type: "string",
          },
        },
        type: "object",
      },
      name: "mail.search",
    },
    deriveResultClassification: (record) =>
      record.classification ?? MAIL_CLASSIFICATION,
    effectClass: "read",
    isEligible: () => true,
    label: "Searching email…",
    maxResultBytes,
    name: "mail.search",
    async execute(args, signal): Promise<TrustedChatToolResultV1> {
      const accountQuery = optionalStringArg(args, "account", 320);
      const query = optionalStringArg(args, "query", 500);
      const folder = optionalStringArg(args, "folder", 200);
      const limit = optionalIntArg(args, "limit", 1, 50) ?? 15;

      let targets: readonly PersonalMailAccountViewV1[];
      if (accountQuery) {
        const matched = context.store.findAccount(accountQuery);
        if (!matched) {
          throw new Error(
            `No connected email account matched "${accountQuery}". Use mail.list_accounts to see connected accounts.`,
          );
        }
        targets = [matched];
      } else {
        targets = context.store.list();
      }

      if (targets.length === 0) {
        return {
          classification: MAIL_CLASSIFICATION,
          content: "No personal email accounts are connected.",
          status: "success",
        };
      }

      const settled = await Promise.allSettled(
        targets.map(async (acct) => {
          const messages = await context.store.withCredentials(
            acct.id,
            (creds) =>
              client.searchMessages(
                creds,
                {
                  ...(folder ? { folder } : {}),
                  limit,
                  ...(query ? { query } : {}),
                },
                {
                  ...context.clientOptions,
                  ...(signal ? { signal } : {}),
                },
              ),
          );
          return { acct, messages };
        }),
      );

      const blocks: string[] = [];
      const citations: SourceCitation[] = [];
      const errors: string[] = [];
      let bytes = 0;
      const budget = maxResultBytes - 256;

      for (let i = 0; i < settled.length; i += 1) {
        const entry = settled[i]!;
        const acct = targets[i]!;
        if (entry.status === "rejected") {
          const msg =
            entry.reason instanceof Error
              ? entry.reason.message
              : "Search failed.";
          errors.push(`[Account: ${acct.label} <${acct.email}>] Error: ${msg}`);
          continue;
        }
        for (const msg of entry.value.messages) {
          const citation = mailCitation(
            acct,
            msg.folder,
            msg.uid,
            msg.subject,
            `${msg.from}\n${msg.to}\n${msg.date}\n${msg.snippet}`,
          );
          let block =
            `[source:${citation.sourceId}] [Account: ${acct.label} <${acct.email}>] ${msg.subject}\n` +
            `From: ${msg.from}\nTo: ${msg.to}\nDate: ${msg.date || "unknown"}\nFolder: ${msg.folder}\nUID: ${msg.uid}\n${msg.snippet}`;
          const remaining = budget - bytes;
          if (remaining < 200) break;
          if (Buffer.byteLength(block, "utf8") > remaining) {
            block = `${truncateUtf8(block, remaining - 20)}\n[cut to fit]`;
          }
          blocks.push(block);
          citations.push(citation);
          bytes += Buffer.byteLength(block, "utf8") + 2;
        }
      }

      if (blocks.length === 0 && errors.length > 0) {
        return {
          classification: MAIL_CLASSIFICATION,
          content: errors.join("\n"),
          status: "error",
        };
      }
      if (blocks.length === 0) {
        return {
          classification: MAIL_CLASSIFICATION,
          content: "No emails matched.",
          status: "success",
        };
      }

      const content =
        errors.length > 0
          ? `${blocks.join("\n\n")}\n\nWarnings:\n${errors.join("\n")}`
          : blocks.join("\n\n");

      return {
        citations,
        classification: MAIL_CLASSIFICATION,
        content,
        status: "success",
      };
    },
  };

  const readTool: TrustedChatToolV1 = {
    applicableClassifications: ALL_CLASSIFICATIONS,
    cancellation: "abort_signal",
    definition: {
      description:
        "Read one full email message by its account (id, email, or label) and UID from mail.search.",
      inputSchema: {
        additionalProperties: false,
        properties: {
          account: {
            description: "Account id, email address, or label.",
            maxLength: 320,
            minLength: 1,
            type: "string",
          },
          folder: {
            description: "Optional IMAP folder name (defaults to INBOX).",
            maxLength: 200,
            minLength: 1,
            type: "string",
          },
          uid: {
            minimum: 1,
            type: "integer",
          },
        },
        required: ["account", "uid"],
        type: "object",
      },
      name: "mail.read",
    },
    deriveResultClassification: (record) =>
      record.classification ?? MAIL_CLASSIFICATION,
    effectClass: "read",
    isEligible: () => true,
    label: "Reading the email…",
    maxResultBytes,
    name: "mail.read",
    async execute(args, signal): Promise<TrustedChatToolResultV1> {
      const accountQuery = requiredStringArg(args, "account", 320);
      const uid = requiredIntArg(args, "uid", 1, Number.MAX_SAFE_INTEGER);
      const folder = optionalStringArg(args, "folder", 200);

      const acct = context.store.findAccount(accountQuery);
      if (!acct) {
        throw new Error(
          `No connected email account matched "${accountQuery}". Use mail.list_accounts to see connected accounts.`,
        );
      }

      const message = await context.store.withCredentials(acct.id, (creds) =>
        client.readMessage(
          creds,
          { ...(folder ? { folder } : {}), uid },
          {
            ...context.clientOptions,
            ...(signal ? { signal } : {}),
          },
        ),
      );

      const citation = mailCitation(
        acct,
        message.folder,
        message.uid,
        message.subject,
        message.body,
      );
      let content =
        `[source:${citation.sourceId}] [Account: ${acct.label} <${acct.email}>] ${message.subject}\n` +
        `From: ${message.from}\nTo: ${message.to}` +
        `${message.cc ? `\nCc: ${message.cc}` : ""}` +
        `\nDate: ${message.date || "unknown"}\nFolder: ${message.folder}\nUID: ${message.uid}\n\n` +
        `${message.body}${message.truncated ? "\n\n[message truncated at 512 KB]" : ""}`;

      if (Buffer.byteLength(content, "utf8") > maxResultBytes - 64) {
        content = `${truncateUtf8(content, maxResultBytes - 84)}\n[cut to fit]`;
      }

      return {
        citations: [citation],
        classification: MAIL_CLASSIFICATION,
        content,
        status: "success",
      };
    },
  };

  const sendTool: TrustedChatToolV1 = {
    applicableClassifications: ALL_CLASSIFICATIONS,
    cancellation: "abort_signal",
    definition: {
      description:
        "Send an email from a specific connected personal email account. The person is shown the exact email (From Account, To, Cc, Subject, Body) and must approve it before anything is sent.",
      inputSchema: {
        additionalProperties: false,
        properties: {
          account: {
            description: "Account id, email address, or label to send from.",
            maxLength: 320,
            minLength: 1,
            type: "string",
          },
          body: {
            maxLength: MAX_WRITE_TEXT,
            minLength: 1,
            type: "string",
          },
          cc: {
            items: { maxLength: 320, minLength: 3, type: "string" },
            maxItems: 50,
            minItems: 1,
            type: "array",
          },
          subject: {
            maxLength: 500,
            minLength: 1,
            type: "string",
          },
          to: {
            items: { maxLength: 320, minLength: 3, type: "string" },
            maxItems: 50,
            minItems: 1,
            type: "array",
          },
        },
        required: ["account", "to", "subject", "body"],
        type: "object",
      },
      name: "mail.send",
    },
    deriveResultClassification: (record) =>
      record.classification ?? MAIL_CLASSIFICATION,
    effectClass: "write",
    isEligible: () => true,
    label: "Sending the email…",
    maxResultBytes,
    name: "mail.send",
    async execute(args, signal, metadata): Promise<TrustedChatToolResultV1> {
      const accountQuery = requiredStringArg(args, "account", 320);
      const to = requiredStringList(args, "to");
      const cc = optionalStringList(args, "cc");
      const subject = requiredStringArg(args, "subject", 500);
      const body = requiredStringArg(args, "body", MAX_WRITE_TEXT);

      const acct = context.store.findAccount(accountQuery);
      if (!acct) {
        throw new Error(
          `No connected email account matched "${accountQuery}". Use mail.list_accounts to see connected accounts.`,
        );
      }

      const toolCallId = metadata?.toolCallId ?? "";
      if (!toolCallId) {
        throw new TypeError("A write needs its tool call id.");
      }

      const fields: ApprovalFieldV1[] = [
        { label: "From Account", value: `${acct.label} <${acct.email}>` },
        { label: "To", value: to.join(", ") },
        ...(cc && cc.length > 0 ? [{ label: "Cc", value: cc.join(", ") }] : []),
        { label: "Subject", value: subject },
        { label: "Body", value: body },
      ];

      const request: ToolWriteRequestV1 = {
        destination: `Mail · ${acct.label} <${acct.email}>`,
        fields,
        kind:
          acct.provider === "outlook_personal"
            ? "microsoft.outlook.send"
            : "google.gmail.send",
        payload: {
          accountId: acct.id,
          body,
          ...(cc ? { cc } : {}),
          from: acct.email,
          subject,
          to,
        },
        question: "Send this email?",
        toolCallId,
        toolName: "mail.send",
      };

      const outcome = await context.gate.run(
        request,
        async () => {
          const sent = await context.store.withCredentials(acct.id, (creds) =>
            client.sendMessage(
              creds,
              {
                body,
                ...(cc ? { cc } : {}),
                subject,
                to,
              },
              {
                ...context.clientOptions,
                ...(signal ? { signal } : {}),
              },
            ),
          );
          return {
            message: `Email sent from ${acct.email} (Message-ID ${sent.messageId}).`,
          };
        },
        signal,
      );

      return writeResult(outcome);
    },
  };

  return [listAccountsTool, searchTool, readTool, sendTool];
}

function mailCitation(
  acct: PersonalMailAccountViewV1,
  folder: string,
  uid: number,
  subject: string,
  content: string,
): SourceCitation {
  const digest = (value: string) =>
    createHash("sha256").update(value, "utf8").digest("hex");
  const key = `${acct.id}:${folder}:${uid}`;
  return {
    checksum: digest(content),
    classification: MAIL_CLASSIFICATION,
    locator: `teyrin-mail://${encodeURIComponent(acct.id)}/${encodeURIComponent(folder)}/${uid}`,
    permissionStatus: "active",
    sourceId: `mail.${digest(key).slice(0, 16)}`,
    title: `${acct.label} · ${subject}`.slice(0, 500),
    versionId: `v.${digest(content).slice(0, 16)}`,
  };
}

function requiredStringArg(
  value: JsonObject,
  key: string,
  maxLength: number,
): string {
  const candidate = value[key];
  if (
    typeof candidate !== "string" ||
    !candidate.trim() ||
    candidate.length > maxLength
  ) {
    throw new TypeError(`Tool argument ${key} is invalid.`);
  }
  return candidate.trim();
}

function optionalStringArg(
  value: JsonObject,
  key: string,
  maxLength: number,
): string | undefined {
  return value[key] === undefined
    ? undefined
    : requiredStringArg(value, key, maxLength);
}

function requiredIntArg(
  value: JsonObject,
  key: string,
  minimum: number,
  maximum: number,
): number {
  const candidate = value[key];
  if (
    typeof candidate !== "number" ||
    !Number.isSafeInteger(candidate) ||
    candidate < minimum ||
    candidate > maximum
  ) {
    throw new TypeError(`Tool argument ${key} is invalid.`);
  }
  return candidate;
}

function optionalIntArg(
  value: JsonObject,
  key: string,
  minimum: number,
  maximum: number,
): number | undefined {
  return value[key] === undefined
    ? undefined
    : requiredIntArg(value, key, minimum, maximum);
}

function requiredStringList(value: JsonObject, key: string): string[] {
  const candidate = value[key];
  if (
    !Array.isArray(candidate) ||
    candidate.length === 0 ||
    candidate.length > 50 ||
    candidate.some(
      (item) => typeof item !== "string" || !item.trim() || item.length > 320,
    )
  ) {
    throw new TypeError(`Tool argument ${key} is invalid.`);
  }
  return candidate.map((item) => (item as string).trim());
}

function optionalStringList(
  value: JsonObject,
  key: string,
): string[] | undefined {
  return value[key] === undefined ? undefined : requiredStringList(value, key);
}

function truncateUtf8(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  let end = Math.min(text.length, maxBytes);
  while (end > 0 && Buffer.byteLength(text.slice(0, end), "utf8") > maxBytes) {
    end -= 64;
  }
  return text.slice(0, Math.max(0, end));
}
