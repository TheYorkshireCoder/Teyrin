import type { SyncClientV1 } from "./client.js";

/**
 * Cloud General Chat (Phase S2): lets subscribers chat directly from their
 * phone or secondary device using Teyrin's zero-retention hosted models even
 * when every personal computer is asleep or switched off, then syncs the
 * encrypted conversation back to all paired computers automatically.
 *
 * Strictly scoped to general chat and drafting — local folder/code edits still
 * require an online computer (or future Phase S4 cloud sandbox).
 */

export interface CloudChatMessageV1 {
  readonly content: string;
  readonly role: "assistant" | "system" | "user";
}

export interface CloudGeneralChatRequestV1 {
  readonly conversationId: string;
  readonly history?: readonly CloudChatMessageV1[];
  readonly model?: string;
  readonly prompt: string;
  readonly requiresLocalFolder?: boolean;
  readonly revision: number;
  readonly targetComputerName?: string;
}

export interface CloudGeneralChatResultV1 {
  readonly mode: "cloud_direct" | "needs_computer";
  readonly model: string;
  readonly reply: string;
  readonly syncedCursor?: number;
}

export interface CloudGeneralChatOptionsV1 {
  readonly billingUrl: string;
  readonly fetcher?: typeof fetch;
  readonly licenceToken: string;
  readonly now?: () => Date;
  readonly syncClient?: SyncClientV1;
}

export async function runCloudGeneralChat(
  request: CloudGeneralChatRequestV1,
  options: CloudGeneralChatOptionsV1,
): Promise<CloudGeneralChatResultV1> {
  const model = request.model?.trim() || "deepseek-v4.1-flash";
  if (request.requiresLocalFolder) {
    const hostLabel = request.targetComputerName?.trim() || "your computer";
    return {
      mode: "needs_computer",
      model,
      reply: `That task needs files on ${hostLabel}, which is currently offline. Queue it to run when ${hostLabel} wakes up, or ask a general question here in cloud chat.`,
    };
  }

  const fetcher = options.fetcher ?? fetch;
  const baseUrl = options.billingUrl.replace(/\/+$/u, "");
  const messages: readonly CloudChatMessageV1[] = [
    ...(request.history ?? []),
    { content: request.prompt, role: "user" },
  ];

  const response = await fetcher(`${baseUrl}/v1/chat/completions`, {
    body: JSON.stringify({
      messages,
      model,
      stream: false,
    }),
    headers: {
      Authorization: `Bearer ${options.licenceToken}`,
      "Content-Type": "application/json",
    },
    method: "POST",
  });
  if (!response.ok) {
    throw new Error(`Cloud general chat request failed (${response.status}).`);
  }
  const payload = (await response.json()) as {
    readonly choices?: readonly {
      readonly message?: { readonly content?: string };
    }[];
  };
  const reply = payload.choices?.[0]?.message?.content?.trim() ?? "";
  if (!reply) {
    throw new Error("Cloud general chat returned an empty reply.");
  }

  let syncedCursor: number | undefined;
  if (options.syncClient) {
    const updatedAt = (options.now ?? (() => new Date()))().toISOString();
    const pushed = await options.syncClient.push([
      {
        id: request.conversationId,
        kind: "conversation_delta",
        payload: {
          messages: [...messages, { content: reply, role: "assistant" }],
          model,
          origin: "cloud_general_chat",
        },
        revision: request.revision,
        updatedAt,
      },
    ]);
    syncedCursor = pushed.cursor;
  }

  return {
    mode: "cloud_direct",
    model,
    reply,
    ...(syncedCursor !== undefined ? { syncedCursor } : {}),
  };
}
