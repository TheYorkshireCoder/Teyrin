import { appendFileSync, mkdirSync, renameSync, statSync } from "node:fs";
import { join } from "node:path";

/**
 * How long Teyrin spends on each step before an AI answers, kept on this
 * computer and never sent anywhere. A line holds step names from the lists
 * below and times, and nothing else: no words from the chat, no file, folder
 * or model names. Incognito and vault chats are not timed at all.
 */
const MAX_LOG_BYTES = 256 * 1024;
const BEAT_MS = 50;
/** Shorter holds than this are ordinary work, not something a person sees. */
const FREEZE_MS = 200;
const LIMIT_MS = 5 * 60_000;

export type TimedJobV1 = "chat" | "open_folder";
export type TimedStepV1 =
  | "add_ons_ready"
  | "asked_ai"
  | "completed"
  | "files_listed"
  | "first_provider_event"
  | "first_token"
  | "first_useful_text"
  | "folder_checked"
  | "limits_loaded"
  | "mode_chosen"
  | "older_runs_checked"
  | "project_read"
  | "providers_loaded"
  | "recall_done"
  | "request_prepared"
  | "skills_loaded"
  | "tools_allowed"
  | "tools_built";

export interface TimedToolSummaryV1 {
  readonly category: string;
  readonly ms: number;
  readonly status: "error" | "ok";
}

export interface StepTimerV1 {
  readonly finish: (answered?: boolean) => void;
  readonly mark: (step: TimedStepV1) => void;
  readonly recordTool?: (
    category: string,
    durationMs: number,
    status: "error" | "ok",
  ) => void;
  readonly resetStep?: (step: TimedStepV1) => void;
}

const UNTIMED: StepTimerV1 = {
  finish: () => undefined,
  mark: () => undefined,
  recordTool: () => undefined,
  resetStep: () => undefined,
};

let logDirectory: string | undefined;

export function setStepTimingDirectory(directory: string | undefined): void {
  logDirectory = directory;
}

export function stepTimingLogPath(directory: string): string {
  return join(directory, "timings.jsonl");
}

function write(directory: string, line: object): void {
  try {
    const path = stepTimingLogPath(directory);
    mkdirSync(directory, { recursive: true });
    if (
      (statSync(path, { throwIfNoEntry: false })?.size ?? 0) > MAX_LOG_BYTES
    ) {
      renameSync(path, `${path}.old`);
    }
    appendFileSync(path, `${JSON.stringify(line)}\n`, { mode: 0o600 });
  } catch {
    // Timing a step must never break it.
  }
}

/**
 * Times one job. `steps` gives milliseconds from the start to the end of each
 * step. `freezes` lists the moments nothing else in the app could run, which
 * tells work done here apart from waiting for something else.
 */
export function startStepTimer(job: TimedJobV1, timed = true): StepTimerV1 {
  const directory = logDirectory;
  if (!timed || !directory) return UNTIMED;
  const at = new Date().toISOString();
  const startedAt = performance.now();
  const since = (time: number) => Math.round(time - startedAt);
  const steps: Partial<Record<TimedStepV1, number>> = {};
  const freezes: { readonly fromMs: number; readonly ms: number }[] = [];
  const tools: TimedToolSummaryV1[] = [];
  let lastBeat = startedAt;
  let finished = false;
  const beat = () => {
    const now = performance.now();
    const heldMs = Math.round(now - lastBeat - BEAT_MS);
    if (heldMs >= FREEZE_MS && freezes.length < 50) {
      freezes.push({ fromMs: since(lastBeat), ms: heldMs });
    }
    lastBeat = now;
    if (now - startedAt > LIMIT_MS) finish(false);
  };
  const timer = setInterval(beat, BEAT_MS);
  timer.unref();
  const finish = (answered: boolean) => {
    if (finished) return;
    finished = true;
    clearInterval(timer);
    if (answered) beat();
    write(directory, {
      at,
      ...(answered ? {} : { unfinished: true }),
      freezes,
      job,
      schemaVersion: 1,
      steps,
      ...(tools.length > 0 ? { tools } : {}),
      totalMs: since(performance.now()),
    });
  };
  return {
    finish: (answered = true) => finish(answered),
    mark: (step) => {
      if (!finished) steps[step] ??= since(performance.now());
    },
    recordTool: (category, durationMs, status) => {
      if (finished || tools.length >= 25) return;
      const safeCategory = category.replace(/[^a-z0-9._-]/giu, "").slice(0, 32);
      if (!safeCategory) return;
      tools.push({
        category: safeCategory,
        ms: Math.max(0, Math.round(durationMs)),
        status,
      });
    },
    resetStep: (step) => {
      if (!finished) delete steps[step];
    },
  };
}
