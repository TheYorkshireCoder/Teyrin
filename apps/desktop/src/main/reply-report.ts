/**
 * "Report this reply": what an AI model wrote, sent to the people who make
 * Teyrin. App stores ask for it. It goes to the service the phone apps use,
 * which passes it on as one e-mail and keeps nothing.
 *
 * It holds only what the person chose to send: the reply itself is left out
 * unless they switch that on, and no account, device or chat is named.
 */
export const REPORT_REASONS = [
  "harmful",
  "hateful",
  "sexual",
  "wrong",
  "other",
] as const;

export type ReportReasonV1 = (typeof REPORT_REASONS)[number];

export const MAX_REPORT_NOTE_CHARS = 1_000;
const MAX_REPORT_REPLY_CHARS = 6_000;
const REPORT_TIMEOUT_MS = 20_000;

export interface ReplyReportInputV1 {
  readonly note: string;
  readonly reason: ReportReasonV1;
  readonly reply?: string;
}

export function parseReplyReport(value: unknown): ReplyReportInputV1 {
  const raw = (
    typeof value === "object" && value !== null ? value : {}
  ) as Record<string, unknown>;
  const { note, reason, reply } = raw;
  if (
    !REPORT_REASONS.includes(reason as ReportReasonV1) ||
    typeof note !== "string" ||
    note.length > MAX_REPORT_NOTE_CHARS ||
    (reply !== undefined && typeof reply !== "string")
  ) {
    throw new TypeError("That report isn't complete.");
  }
  return {
    note: note.trim(),
    reason: reason as ReportReasonV1,
    ...(reply ? { reply: reply.slice(0, MAX_REPORT_REPLY_CHARS) } : {}),
  };
}

const PLATFORMS: Partial<Record<NodeJS.Platform, string>> = {
  darwin: "mac",
  linux: "linux",
  win32: "windows",
};

export async function sendReplyReport(
  report: ReplyReportInputV1,
  options: {
    readonly appVersion: string;
    readonly fetcher?: typeof fetch;
    readonly platform: NodeJS.Platform;
    readonly serviceUrl: string;
  },
): Promise<void> {
  let response: Response;
  try {
    response = await (options.fetcher ?? fetch)(
      `${options.serviceUrl}/v1/reports`,
      {
        body: JSON.stringify({
          ...report,
          appVersion: options.appVersion,
          platform: PLATFORMS[options.platform] ?? "linux",
        }),
        headers: { "Content-Type": "application/json" },
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(REPORT_TIMEOUT_MS),
      },
    );
  } catch {
    throw new Error(
      "The report couldn't be sent. Check your internet connection and try again.",
    );
  }
  if (response.status === 429) {
    throw new Error("Too many reports in a short time. Try again in a minute.");
  }
  if (!response.ok) {
    throw new Error("The report couldn't be sent. Try again later.");
  }
}
