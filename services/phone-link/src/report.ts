/**
 * "Report a reply" from the phone and desktop apps.
 *
 * App stores ask for a way to report what an AI wrote without leaving the app.
 * A report is sent on as one e-mail and kept nowhere here. It holds only what
 * the person chose to send: no account, device, address or link id.
 */
export const REPORT_REASONS = {
  harmful: "Harmful or dangerous",
  hateful: "Hateful or abusive",
  other: "Something else",
  sexual: "Sexual content",
  wrong: "Wrong or misleading",
} as const;

export const MAX_REPORT_BYTES = 32 * 1024;
const PLATFORMS = {
  android: "Android",
  ios: "iPhone",
  linux: "Linux",
  mac: "Mac",
  windows: "Windows",
} as const;
const MAX_NOTE_CHARS = 1_000;
const MAX_REPLY_CHARS = 6_000;

export interface ReplyReportV1 {
  readonly appVersion: string;
  readonly note: string;
  readonly platform: keyof typeof PLATFORMS;
  readonly reason: keyof typeof REPORT_REASONS;
  readonly reply: string;
}

export function readReport(text: string): ReplyReportV1 | undefined {
  let raw: Record<string, unknown>;
  try {
    const value: unknown = JSON.parse(text);
    if (typeof value !== "object" || value === null) return undefined;
    raw = value as Record<string, unknown>;
  } catch {
    return undefined;
  }
  const { appVersion, note = "", platform, reason, reply = "" } = raw;
  if (
    typeof reason !== "string" ||
    !Object.hasOwn(REPORT_REASONS, reason) ||
    typeof platform !== "string" ||
    !Object.hasOwn(PLATFORMS, platform) ||
    typeof appVersion !== "string" ||
    !/^[\w.+-]{1,32}$/u.test(appVersion) ||
    typeof note !== "string" ||
    note.length > MAX_NOTE_CHARS ||
    typeof reply !== "string" ||
    reply.length > MAX_REPLY_CHARS
  ) {
    return undefined;
  }
  return {
    appVersion,
    note: note.trim(),
    platform: platform as ReplyReportV1["platform"],
    reason: reason as ReplyReportV1["reason"],
    reply: reply.trim(),
  };
}

/** Plain text only, so nothing in a report can run or load when it is opened. */
export function reportEmail(report: ReplyReportV1): {
  readonly subject: string;
  readonly text: string;
} {
  const reason = REPORT_REASONS[report.reason];
  return {
    subject: `Teyrin reply reported: ${reason}`,
    text: [
      `Reason: ${reason}`,
      `App: ${PLATFORMS[report.platform]} ${report.appVersion}`,
      "",
      "What they said:",
      report.note || "(nothing added)",
      "",
      "The reply, written by an AI model:",
      report.reply || "(they chose not to include it)",
    ].join("\n"),
  };
}
