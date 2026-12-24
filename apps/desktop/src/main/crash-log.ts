import {
  appendFileSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
} from "node:fs";
import { dirname, join } from "node:path";

import { scrubDiagnosticTextV1 } from "./diagnostic-bundle.js";
import { redactPreviewSecrets } from "./founder-runtime-helpers.js";

/**
 * A record of crashes, kept on this computer and never sent anywhere. Each
 * line says what failed and where in Teyrin's code, with keys, e-mail
 * addresses and home folder names removed, so a person can read it and
 * choose to share it.
 */
const MAX_LOG_BYTES = 256 * 1024;

export type CrashKindV1 = "helper" | "main" | "promise" | "window";

export function crashLogPath(userData: string): string {
  return join(userData, "logs", "crashes.jsonl");
}

const clean = (text: string, limit: number) =>
  redactPreviewSecrets(scrubDiagnosticTextV1(text)).slice(0, limit);

export function recordCrash(
  userData: string,
  kind: CrashKindV1,
  cause: unknown,
  version: string,
  now = new Date(),
): void {
  try {
    const path = crashLogPath(userData);
    mkdirSync(dirname(path), { recursive: true });
    if (
      (statSync(path, { throwIfNoEntry: false })?.size ?? 0) > MAX_LOG_BYTES
    ) {
      renameSync(path, `${path}.old`);
    }
    const error = cause instanceof Error ? cause : undefined;
    const frames = error?.stack
      ?.split("\n")
      .filter((line) => /^\s+at /u.test(line))
      .slice(0, 12)
      .map((line) => clean(line.trim(), 240));
    appendFileSync(
      path,
      `${JSON.stringify({
        at: now.toISOString(),
        kind,
        message: clean(
          error ? `${error.name}: ${error.message}` : String(cause),
          400,
        ),
        ...(frames?.length ? { frames } : {}),
        platform: `${process.platform}-${process.arch}`,
        schemaVersion: 1,
        version,
      })}\n`,
      { mode: 0o600 },
    );
  } catch {
    // Recording a crash must never cause another one.
  }
}

export function countCrashes(userData: string): number {
  try {
    return readFileSync(crashLogPath(userData), "utf8")
      .split("\n")
      .filter(Boolean).length;
  } catch {
    return 0;
  }
}

/** Allows a crashed window to reload itself, but not over and over. */
export function createReloadLimit(
  limit = 2,
  windowMs = 5 * 60_000,
): (now?: number) => boolean {
  let recent: number[] = [];
  return (now = Date.now()) => {
    recent = recent.filter((at) => now - at < windowMs);
    if (recent.length >= limit) return false;
    recent.push(now);
    return true;
  };
}
