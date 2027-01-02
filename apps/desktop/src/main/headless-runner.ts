/**
 * Always-On Headless Background Runner Service.
 *
 * Allows Teyrin's proactive monitoring, standing orders, follow-up checks,
 * and scheduled read-only jobs to run continuously on a home Mac mini, office
 * PC, or private server while the owner's laptop is closed or asleep.
 *
 * Security invariants (AGENTS.md Rules 1–4):
 * - Consequential side effects (sending emails, pushing code, deleting files,
 *   purchases) are NEVER auto-executed; they are staged for explicit owner
 *   approval on Desktop or Phone.
 * - Enforces quiet hours, persistent hard daily spend caps (surviving same-day
 *   restarts), overlap protection, and a consecutive-failure circuit breaker.
 * - Writes an atomic, secret-free status snapshot (`headless-runner-status.json`)
 *   so Desktop and Companion apps can inspect runner health cleanly.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export interface HeadlessRunnerConfigV1 {
  /** Enforced invariant: unattended runner never auto-executes risky actions. */
  readonly allowAutonomousSideEffects: false;
  readonly dataDirectory: string;
  readonly intervalMinutes: number;
  /** When true (default), keeps the Node event loop alive while running. */
  readonly keepAlive?: boolean;
  readonly maxConsecutiveErrors: number;
  readonly maxDailySpendUsdCents: number;
  readonly quietHoursEnabled: boolean;
  readonly quietHoursEnd: string;
  readonly quietHoursStart: string;
}

export interface HeadlessCycleResultV1 {
  readonly completedAt: string;
  readonly note?: string;
  readonly outcome:
    | "error"
    | "no_reply"
    | "not_configured"
    | "skipped_budget_cap"
    | "skipped_circuit_breaker"
    | "skipped_in_flight"
    | "skipped_quiet_hours"
    | "surfaced";
  readonly spendUsdCents: number;
  readonly stagedApprovals: number;
  readonly surfacedItems: number;
}

export interface HeadlessRunnerStatusV1 {
  readonly circuitBreakerTripped: boolean;
  readonly consecutiveErrors: number;
  readonly dailySpendDayKey: string;
  readonly dailySpendUsdCents: number;
  readonly lastTickAt?: string;
  readonly nextTickAt?: string;
  readonly pid: number;
  readonly recentCycles: readonly HeadlessCycleResultV1[];
  readonly schemaVersion: "teyrin.headless-runner-status.v1";
  readonly stagedApprovalsTotal: number;
  readonly startedAt?: string;
  readonly state: "paused" | "running" | "stopped";
  readonly surfacedItemsTotal: number;
  readonly ticksCompleted: number;
}

export interface HeadlessRunnerTickHandlerResultV1 {
  readonly notConfigured?: boolean;
  readonly note?: string;
  readonly spendUsdCents?: number;
  readonly stagedApprovals?: number;
  readonly surfacedItems?: number;
}

export type HeadlessRunnerTickHandlerV1 = (context: {
  readonly remainingDailyBudgetUsdCents: number;
  readonly signal: AbortSignal;
}) => Promise<HeadlessRunnerTickHandlerResultV1>;

function parseClockMinutes(hhmm: string, fallback: number): number {
  const match = /^(\d{1,2}):(\d{2})$/u.exec(hhmm.trim());
  if (!match) return fallback;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (hours < 0 || hours > 23 || minutes < 0 || minutes > 59) return fallback;
  return hours * 60 + minutes;
}

export function isWithinHeadlessQuietHoursV1(
  now: Date,
  startHHMM: string,
  endHHMM: string,
): boolean {
  const start = parseClockMinutes(startHHMM, 22 * 60);
  const end = parseClockMinutes(endHHMM, 8 * 60);
  if (start === end) return false;
  const current = now.getHours() * 60 + now.getMinutes();
  if (start < end) {
    return current >= start && current < end;
  }
  return current >= start || current < end;
}

function dayKeyUtc(now: Date): string {
  return now.toISOString().slice(0, 10);
}

export class HeadlessRunnerService {
  readonly #config: HeadlessRunnerConfigV1;
  readonly #now: () => Date;
  readonly #onTick: HeadlessRunnerTickHandlerV1;
  #state: "paused" | "running" | "stopped" = "stopped";
  #startedAt: string | undefined;
  #lastTickAt: string | undefined;
  #nextTickAt: string | undefined;
  #ticksCompleted = 0;
  #surfacedItemsTotal = 0;
  #stagedApprovalsTotal = 0;
  #consecutiveErrors = 0;
  #circuitBreakerTripped = false;
  #dailySpendDayKey: string;
  #dailySpendUsdCents = 0;
  #recentCycles: HeadlessCycleResultV1[] = [];
  #timer: ReturnType<typeof setTimeout> | undefined;
  #inFlight: AbortController | undefined;

  public constructor(options: {
    readonly config: Omit<HeadlessRunnerConfigV1, "allowAutonomousSideEffects">;
    readonly now?: () => Date;
    readonly onTick: HeadlessRunnerTickHandlerV1;
  }) {
    this.#now = options.now ?? (() => new Date());
    this.#onTick = options.onTick;
    this.#config = {
      allowAutonomousSideEffects: false,
      dataDirectory: options.config.dataDirectory,
      intervalMinutes: Math.max(
        1,
        Math.min(240, options.config.intervalMinutes),
      ),
      keepAlive: options.config.keepAlive ?? true,
      maxConsecutiveErrors: Math.max(
        1,
        Math.min(20, options.config.maxConsecutiveErrors),
      ),
      maxDailySpendUsdCents: Math.max(0, options.config.maxDailySpendUsdCents),
      quietHoursEnabled: options.config.quietHoursEnabled,
      quietHoursEnd: options.config.quietHoursEnd,
      quietHoursStart: options.config.quietHoursStart,
    };
    this.#dailySpendDayKey = dayKeyUtc(this.#now());
    this.#restorePersistedCounters();
  }

  #statusPath(): string {
    return join(this.#config.dataDirectory, "headless-runner-status.json");
  }

  #restorePersistedCounters(): void {
    try {
      const raw = readFileSync(this.#statusPath(), "utf8");
      const parsed = JSON.parse(raw) as Partial<HeadlessRunnerStatusV1>;
      if (parsed.schemaVersion !== "teyrin.headless-runner-status.v1") return;
      const today = dayKeyUtc(this.#now());
      if (
        parsed.dailySpendDayKey === today &&
        typeof parsed.dailySpendUsdCents === "number" &&
        Number.isFinite(parsed.dailySpendUsdCents)
      ) {
        this.#dailySpendDayKey = today;
        this.#dailySpendUsdCents = Math.max(
          0,
          Math.round(parsed.dailySpendUsdCents),
        );
      }
      if (
        typeof parsed.consecutiveErrors === "number" &&
        Number.isFinite(parsed.consecutiveErrors)
      ) {
        this.#consecutiveErrors = Math.max(
          0,
          Math.round(parsed.consecutiveErrors),
        );
      }
      if (parsed.circuitBreakerTripped === true) {
        this.#circuitBreakerTripped = true;
        this.#state = "paused";
      }
      if (typeof parsed.ticksCompleted === "number") {
        this.#ticksCompleted = Math.max(0, Math.round(parsed.ticksCompleted));
      }
      if (typeof parsed.surfacedItemsTotal === "number") {
        this.#surfacedItemsTotal = Math.max(
          0,
          Math.round(parsed.surfacedItemsTotal),
        );
      }
      if (typeof parsed.stagedApprovalsTotal === "number") {
        this.#stagedApprovalsTotal = Math.max(
          0,
          Math.round(parsed.stagedApprovalsTotal),
        );
      }
      if (Array.isArray(parsed.recentCycles)) {
        this.#recentCycles = parsed.recentCycles.slice(0, 25);
      }
    } catch {
      // Fresh directory or unreadable previous status — start clean.
    }
  }

  public getStatus(): HeadlessRunnerStatusV1 {
    return {
      circuitBreakerTripped: this.#circuitBreakerTripped,
      consecutiveErrors: this.#consecutiveErrors,
      dailySpendDayKey: this.#dailySpendDayKey,
      dailySpendUsdCents: this.#dailySpendUsdCents,
      ...(this.#lastTickAt ? { lastTickAt: this.#lastTickAt } : {}),
      ...(this.#nextTickAt ? { nextTickAt: this.#nextTickAt } : {}),
      pid: process.pid,
      recentCycles: [...this.#recentCycles],
      schemaVersion: "teyrin.headless-runner-status.v1",
      stagedApprovalsTotal: this.#stagedApprovalsTotal,
      ...(this.#startedAt ? { startedAt: this.#startedAt } : {}),
      state: this.#state,
      surfacedItemsTotal: this.#surfacedItemsTotal,
      ticksCompleted: this.#ticksCompleted,
    };
  }

  public start(): void {
    if (this.#state === "running") return;
    if (this.#circuitBreakerTripped) {
      this.#state = "paused";
      this.#persistStatus();
      return;
    }
    this.#state = "running";
    this.#startedAt = this.#now().toISOString();
    this.#scheduleNextTick();
    this.#persistStatus();
  }

  public stop(): void {
    if (this.#timer) {
      clearTimeout(this.#timer);
      this.#timer = undefined;
    }
    this.#inFlight?.abort();
    this.#inFlight = undefined;
    this.#nextTickAt = undefined;
    this.#state = "stopped";
    this.#persistStatus();
  }

  public resetCircuitBreaker(): void {
    this.#consecutiveErrors = 0;
    this.#circuitBreakerTripped = false;
    if (this.#state === "paused") {
      this.#state = "running";
      this.#scheduleNextTick();
    }
    this.#persistStatus();
  }

  public async tickNow(options?: {
    readonly ignoreQuietHours?: boolean;
  }): Promise<HeadlessCycleResultV1> {
    const now = this.#now();
    const completedAt = now.toISOString();
    if (this.#inFlight) {
      return {
        completedAt,
        note: "Previous background cycle is still in progress.",
        outcome: "skipped_in_flight",
        spendUsdCents: 0,
        stagedApprovals: 0,
        surfacedItems: 0,
      };
    }

    const today = dayKeyUtc(now);
    if (today !== this.#dailySpendDayKey) {
      this.#dailySpendDayKey = today;
      this.#dailySpendUsdCents = 0;
    }

    if (this.#circuitBreakerTripped) {
      return this.#recordCycle({
        completedAt,
        note: "Paused after repeated consecutive errors. Review runner status to resume.",
        outcome: "skipped_circuit_breaker",
        spendUsdCents: 0,
        stagedApprovals: 0,
        surfacedItems: 0,
      });
    }

    if (
      this.#config.quietHoursEnabled &&
      options?.ignoreQuietHours !== true &&
      isWithinHeadlessQuietHoursV1(
        now,
        this.#config.quietHoursStart,
        this.#config.quietHoursEnd,
      )
    ) {
      return this.#recordCycle({
        completedAt,
        note: `Quiet hours (${this.#config.quietHoursStart}–${this.#config.quietHoursEnd}).`,
        outcome: "skipped_quiet_hours",
        spendUsdCents: 0,
        stagedApprovals: 0,
        surfacedItems: 0,
      });
    }

    const remainingBudget = Math.max(
      0,
      this.#config.maxDailySpendUsdCents - this.#dailySpendUsdCents,
    );
    if (this.#config.maxDailySpendUsdCents > 0 && remainingBudget <= 0) {
      return this.#recordCycle({
        completedAt,
        note: "Daily spend cap reached for background runner.",
        outcome: "skipped_budget_cap",
        spendUsdCents: 0,
        stagedApprovals: 0,
        surfacedItems: 0,
      });
    }

    const controller = new AbortController();
    this.#inFlight = controller;
    try {
      const result = await this.#onTick({
        remainingDailyBudgetUsdCents: remainingBudget,
        signal: controller.signal,
      });
      const spend = Math.max(0, Math.round(result.spendUsdCents ?? 0));
      const surfaced = Math.max(0, Math.round(result.surfacedItems ?? 0));
      const staged = Math.max(0, Math.round(result.stagedApprovals ?? 0));
      this.#dailySpendUsdCents += spend;
      this.#surfacedItemsTotal += surfaced;
      this.#stagedApprovalsTotal += staged;
      this.#consecutiveErrors = 0;
      const outcome: HeadlessCycleResultV1["outcome"] =
        result.notConfigured === true
          ? "not_configured"
          : surfaced > 0 || staged > 0
            ? "surfaced"
            : "no_reply";
      return this.#recordCycle({
        completedAt: this.#now().toISOString(),
        ...(result.note ? { note: result.note } : {}),
        outcome,
        spendUsdCents: spend,
        stagedApprovals: staged,
        surfacedItems: surfaced,
      });
    } catch (error) {
      this.#consecutiveErrors += 1;
      if (this.#consecutiveErrors >= this.#config.maxConsecutiveErrors) {
        this.#circuitBreakerTripped = true;
        this.#state = "paused";
        if (this.#timer) {
          clearTimeout(this.#timer);
          this.#timer = undefined;
          this.#nextTickAt = undefined;
        }
      }
      const message =
        error instanceof Error && error.message
          ? error.message.slice(0, 200)
          : "Background tick failed.";
      return this.#recordCycle({
        completedAt: this.#now().toISOString(),
        note: message,
        outcome: "error",
        spendUsdCents: 0,
        stagedApprovals: 0,
        surfacedItems: 0,
      });
    } finally {
      this.#inFlight = undefined;
    }
  }

  #scheduleNextTick(): void {
    if (this.#state !== "running") return;
    if (this.#timer) clearTimeout(this.#timer);
    const delayMs = this.#config.intervalMinutes * 60_000;
    this.#nextTickAt = new Date(this.#now().getTime() + delayMs).toISOString();
    this.#timer = setTimeout(() => {
      void this.tickNow().finally(() => {
        if (this.#state === "running") {
          this.#scheduleNextTick();
          this.#persistStatus();
        }
      });
    }, delayMs);
    if (this.#config.keepAlive === false) {
      this.#timer.unref?.();
    }
  }

  #recordCycle(cycle: HeadlessCycleResultV1): HeadlessCycleResultV1 {
    this.#lastTickAt = cycle.completedAt;
    this.#ticksCompleted += 1;
    this.#recentCycles = [cycle, ...this.#recentCycles].slice(0, 25);
    this.#persistStatus();
    return cycle;
  }

  #persistStatus(): void {
    try {
      mkdirSync(this.#config.dataDirectory, { recursive: true });
      const target = this.#statusPath();
      const tmp = `${target}.${process.pid}.tmp`;
      writeFileSync(tmp, `${JSON.stringify(this.getStatus(), null, 2)}\n`, {
        encoding: "utf8",
        mode: 0o600,
      });
      renameSync(tmp, target);
    } catch {
      // Best-effort status persistence; never crash the background loop.
    }
  }
}
