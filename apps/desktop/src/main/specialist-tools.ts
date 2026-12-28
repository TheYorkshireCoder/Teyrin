import { execFile } from "node:child_process";
import { readdir, readFile, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

import type { PersistentAgentProfileView } from "@teyrin/founder-state" with {
  "resolution-mode": "import",
};

import type { ConnectedServicesV1 } from "./connector-tools.js";
import type { ProactiveStateV1 } from "./proactive-heartbeat.js";

const execFileAsync = promisify(execFile);

const MAX_TOOL_ATTEMPTS = 5;
const MAX_TOOL_OBSERVATIONS = 3;
const MAX_OBSERVATION_CHARS = 1_800;
const GIT_TIMEOUT_MS = 5_000;

export interface SpecialistObservationV1 {
  readonly tool: string;
  readonly summary: string;
  readonly isGoogleWorkspaceData: boolean;
}

export interface CollectSpecialistObservationsInputV1 {
  readonly agent: PersistentAgentProfileView;
  readonly approvedTools: readonly string[];
  readonly permittedFolderIds: readonly string[];
  readonly objective: string;
  readonly services?: ConnectedServicesV1;
  readonly proactiveState?: ProactiveStateV1;
  readonly schedulesCount?: number;
  readonly projectNames?: readonly string[];
  readonly folderPaths?: readonly string[];
}

export interface CollectSpecialistObservationsResultV1 {
  readonly observations: readonly SpecialistObservationV1[];
  readonly attempts: number;
  readonly googleWorkspaceIsolated: boolean;
}

function clip(text: string, maxChars = MAX_OBSERVATION_CHARS): string {
  const clean = text.replace(/\s+/gu, " ").trim();
  return clean.length <= maxChars ? clean : `${clean.slice(0, maxChars - 1)}…`;
}

function hasTool(approved: ReadonlySet<string>, name: string): boolean {
  return approved.has(name);
}

function scrubbedGitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (
      key.startsWith("TEYRIN_") ||
      /(?:API_?KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|AUTH)/iu.test(key)
    ) {
      continue;
    }
    env[key] = value;
  }
  env["GIT_TERMINAL_PROMPT"] = "0";
  return env;
}

async function readGitDiffSummary(folder: string): Promise<string> {
  const gitEnv = scrubbedGitEnv();
  const baseArgs = ["-c", "core.hooksPath=/dev/null", "-c", "core.pager=cat"];
  try {
    const inside = await execFileAsync(
      "git",
      [...baseArgs, "rev-parse", "--is-inside-work-tree"],
      {
        cwd: folder,
        env: gitEnv,
        maxBuffer: 16 * 1024,
        timeout: GIT_TIMEOUT_MS,
      },
    );
    if (inside.stdout.trim() !== "true") {
      return "Not a Git repository.";
    }
  } catch {
    return "Not a Git repository.";
  }

  const parts: string[] = [];
  try {
    const status = await execFileAsync(
      "git",
      [...baseArgs, "status", "--short", "--branch"],
      {
        cwd: folder,
        env: gitEnv,
        maxBuffer: 64 * 1024,
        timeout: GIT_TIMEOUT_MS,
      },
    );
    const cleaned = status.stdout.trim();
    if (cleaned) parts.push(`Status: ${clip(cleaned, 700)}`);
  } catch {
    parts.push("Status unavailable.");
  }
  try {
    const diff = await execFileAsync("git", [...baseArgs, "diff", "--stat"], {
      cwd: folder,
      env: gitEnv,
      maxBuffer: 64 * 1024,
      timeout: GIT_TIMEOUT_MS,
    });
    const cleaned = diff.stdout.trim();
    parts.push(
      cleaned ? `Diff stat: ${clip(cleaned, 900)}` : "No unstaged changes.",
    );
  } catch {
    parts.push("Diff stat unavailable.");
  }
  return parts.join(" | ");
}

/**
 * Gathers strictly read-only context for a persistent specialist run, bounded
 * by both attempt count and observation count, confined to approved tools and
 * granted folders. Never executes writes, sends, deletes, or arbitrary shell commands.
 * Checks both Google and Microsoft when both are connected, with account labels.
 */
export async function collectSpecialistObservations(
  input: CollectSpecialistObservationsInputV1,
): Promise<CollectSpecialistObservationsResultV1> {
  const approved = new Set(
    input.approvedTools.map((item) => item.trim().toLowerCase()),
  );
  const services = input.services ?? {};
  const hasGoogleService = Boolean(services.google);
  const requestsGoogleTools =
    hasTool(approved, "mail.read") ||
    hasTool(approved, "calendar.read") ||
    hasTool(approved, "drive.read");

  let googleWorkspaceIsolated = hasGoogleService && requestsGoogleTools;
  const observations: SpecialistObservationV1[] = [];
  let attempts = 0;

  const canAttempt = () =>
    attempts < MAX_TOOL_ATTEMPTS && observations.length < MAX_TOOL_OBSERVATIONS;

  const add = (obs: SpecialistObservationV1): boolean => {
    if (observations.length >= MAX_TOOL_OBSERVATIONS) return false;
    observations.push({
      ...obs,
      summary: clip(obs.summary),
    });
    if (obs.isGoogleWorkspaceData) {
      googleWorkspaceIsolated = true;
    }
    return true;
  };

  // 1. Inbox / proactive items
  if (hasTool(approved, "inbox.read") && input.proactiveState && canAttempt()) {
    attempts += 1;
    const items = input.proactiveState.activeItems.slice(0, 6);
    if (items.length > 0) {
      const fromGoogle = items.some(
        (item) => item.source === "email" || item.source === "calendar",
      );
      add({
        tool: "inbox.read",
        summary: items
          .map(
            (item) =>
              `[${item.source}/${item.severity}] ${item.title}: ${item.summary}`,
          )
          .join(" | "),
        isGoogleWorkspaceData: fromGoogle && hasGoogleService,
      });
    }
  }

  // 2. Email (read-only) — check BOTH Google and Microsoft when both are connected.
  if (hasTool(approved, "mail.read") && canAttempt()) {
    const mailParts: string[] = [];
    let mailSawGoogle = false;
    if (services.google && canAttempt()) {
      attempts += 1;
      try {
        const results = await services.google.searchMail("newer_than:7d", 5);
        if (results.length > 0) {
          mailSawGoogle = true;
          const label = services.google.account || "Google";
          mailParts.push(
            `[Google: ${label}] ${results
              .map(
                (msg) =>
                  `${msg.subject || "(No subject)"} from ${msg.from || "unknown"}: ${msg.snippet || ""}`,
              )
              .join(" | ")}`,
          );
        }
      } catch {
        mailParts.push("[Google] Mail check failed.");
      }
    }
    if (services.microsoft && attempts < MAX_TOOL_ATTEMPTS) {
      attempts += 1;
      try {
        const results = await services.microsoft.searchMail(
          input.objective.slice(0, 60) || "recent",
          5,
        );
        if (results.length > 0) {
          const label = services.microsoft.account || "Microsoft";
          mailParts.push(
            `[Microsoft: ${label}] ${results
              .map(
                (msg) =>
                  `${msg.subject || "(No subject)"} from ${msg.from || "unknown"}: ${msg.snippet || ""}`,
              )
              .join(" | ")}`,
          );
        }
      } catch {
        mailParts.push("[Microsoft] Mail check failed.");
      }
    }
    if (mailParts.length > 0) {
      add({
        tool: "mail.read",
        summary: mailParts.join(" || "),
        isGoogleWorkspaceData: mailSawGoogle,
      });
    }
  }

  // 3. Calendar (read-only, next 7 days) — check BOTH Google and Microsoft when connected.
  if (hasTool(approved, "calendar.read") && canAttempt()) {
    const now = new Date();
    const timeMin = now.toISOString();
    const timeMax = new Date(
      now.getTime() + 7 * 24 * 60 * 60_000,
    ).toISOString();
    const calParts: string[] = [];
    let calSawGoogle = false;
    if (services.google && canAttempt()) {
      attempts += 1;
      try {
        const events = await services.google.listEvents({
          from: timeMin,
          to: timeMax,
        });
        if (events.length > 0) {
          calSawGoogle = true;
          const label = services.google.account || "Google";
          calParts.push(
            `[Google: ${label}] ${events
              .slice(0, 8)
              .map((evt) => `${evt.start}: ${evt.title || "(Untitled event)"}`)
              .join(" | ")}`,
          );
        }
      } catch {
        calParts.push("[Google] Calendar check failed.");
      }
    }
    if (services.microsoft && attempts < MAX_TOOL_ATTEMPTS) {
      attempts += 1;
      try {
        const events = await services.microsoft.listEvents({
          from: timeMin,
          to: timeMax,
        });
        if (events.length > 0) {
          const label = services.microsoft.account || "Microsoft";
          calParts.push(
            `[Microsoft: ${label}] ${events
              .slice(0, 8)
              .map((evt) => `${evt.start}: ${evt.title || "(Untitled event)"}`)
              .join(" | ")}`,
          );
        }
      } catch {
        calParts.push("[Microsoft] Calendar check failed.");
      }
    }
    if (calParts.length > 0) {
      add({
        tool: "calendar.read",
        summary: calParts.join(" || "),
        isGoogleWorkspaceData: calSawGoogle,
      });
    }
  }

  // 4. Google Drive (read-only metadata search)
  if (hasTool(approved, "drive.read") && services.google && canAttempt()) {
    attempts += 1;
    try {
      const files = await services.google.searchDrive(
        input.objective.slice(0, 60) || "notes",
        5,
      );
      if (files.length > 0) {
        add({
          tool: "drive.read",
          summary: files
            .map((file) => `${file.name} (${file.mimeType})`)
            .join(" | "),
          isGoogleWorkspaceData: true,
        });
      }
    } catch {
      // Best-effort read.
    }
  }

  // 5a. Granted Git diff / status summary (strictly read-only, secret-scrubbed)
  if (
    hasTool(approved, "diff.read") &&
    input.folderPaths &&
    input.folderPaths.length > 0 &&
    canAttempt()
  ) {
    attempts += 1;
    const folder = resolve(input.folderPaths[0]!);
    add({
      tool: "diff.read",
      summary: await readGitDiffSummary(folder),
      isGoogleWorkspaceData: false,
    });
  }

  // 5b. Granted local folder overview (strictly bounded, read-only)
  if (
    hasTool(approved, "repo.read") &&
    input.folderPaths &&
    input.folderPaths.length > 0 &&
    canAttempt()
  ) {
    attempts += 1;
    const folder = resolve(input.folderPaths[0]!);
    try {
      const entries = await readdir(folder, { withFileTypes: true });
      const topNames = entries
        .filter((entry) => !entry.name.startsWith("."))
        .slice(0, 20)
        .map((entry) => (entry.isDirectory() ? `${entry.name}/` : entry.name));
      const readmePath = join(folder, "README.md");
      let readmeSnippet = "";
      try {
        const readmeInfo = await stat(readmePath);
        if (readmeInfo.isFile() && readmeInfo.size <= 64_000) {
          readmeSnippet = ` README: ${clip(await readFile(readmePath, "utf8"), 400)}`;
        }
      } catch {
        // Optional README.
      }
      add({
        tool: "repo.read",
        summary: `Top-level items: ${topNames.join(", ")}.${readmeSnippet}`,
        isGoogleWorkspaceData: false,
      });
    } catch {
      // Folder may no longer exist.
    }
  }

  // 6. Projects / schedules summaries
  if (
    hasTool(approved, "project.read") &&
    input.projectNames &&
    input.projectNames.length > 0 &&
    canAttempt()
  ) {
    attempts += 1;
    add({
      tool: "project.read",
      summary: `Active projects: ${input.projectNames.slice(0, 10).join(", ")}.`,
      isGoogleWorkspaceData: false,
    });
  }

  if (
    hasTool(approved, "schedule.read") &&
    typeof input.schedulesCount === "number" &&
    canAttempt()
  ) {
    attempts += 1;
    add({
      tool: "schedule.read",
      summary: `${input.schedulesCount} active scheduled routine(s).`,
      isGoogleWorkspaceData: false,
    });
  }

  return {
    attempts,
    googleWorkspaceIsolated,
    observations,
  };
}
