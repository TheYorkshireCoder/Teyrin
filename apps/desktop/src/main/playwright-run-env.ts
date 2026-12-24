import { createServer } from "node:net";

/*
 * Run-owned Playwright isolation, server lifecycle tracking, safe port
 * allocation, explicit HTTP readiness checks, and retry-key normalisation.
 *
 * Security rule: this module tracks ONLY server processes started by Teyrin
 * inside the current run and NEVER terminates foreign processes merely because
 * they occupy an expected port.
 */

export interface OwnedServerRecordV1 {
  readonly command: string;
  readonly fingerprint?: string;
  readonly pid: number;
  readonly port: number;
  readonly readinessUrl?: string;
  readonly runId: string;
  readonly startedAtMs: number;
  readonly workspaceId: string;
}

export interface WaitForHttpReadyOptionsV1 {
  readonly initialDelayMs?: number;
  readonly maxDelayMs?: number;
  readonly signal?: AbortSignal;
  readonly timeoutMs: number;
  readonly url: string;
}

export interface WaitForHttpReadyResultV1 {
  readonly elapsedMs: number;
  readonly error?: string;
  readonly ready: boolean;
  readonly statusCode?: number;
}

const FOREIGN_PORT_KILL_RE =
  /\b(?:lsof\b[^;\n]*\bkill\b|fuser\s+-k\b|pkill\s+-f\s+['"]?(?:vite|next|nuxt|preview|playwright)|killall\s+node\b)/iu;
const LOG_REDIRECT_RE =
  /(?:^|\s)(?:[12]?>|&>)\s*[^\s&|;]+(?:\.log|\.txt|\/tmp\/)/iu;
const PLAYWRIGHT_CMD_RE = /\b(?:playwright\s+test|test:e2e|test:ui)\b/iu;
const SAFE_TARGET_TOKEN_RE = /^[A-Za-z0-9_./:@=-]+$/u;

/** Allocates a free ephemeral loopback port on 127.0.0.1. */
export function allocateIsolatedLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.unref();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        server.close(() => reject(new Error("Could not allocate TCP port.")));
        return;
      }
      const { port } = addr;
      server.close((err) => {
        if (err) reject(err);
        else resolve(port);
      });
    });
  });
}

/**
 * Waits for a loopback HTTP endpoint to respond with any status below 500,
 * respecting cancellation and bounded backoff.
 */
export async function waitForHttpReady(
  options: WaitForHttpReadyOptionsV1,
): Promise<WaitForHttpReadyResultV1> {
  const startedAt = Date.now();
  let delayMs = Math.max(20, options.initialDelayMs ?? 50);
  const maxDelayMs = Math.max(delayMs, options.maxDelayMs ?? 500);
  const deadline = startedAt + Math.max(100, options.timeoutMs);
  let lastError: string | undefined;

  while (Date.now() < deadline) {
    if (options.signal?.aborted) {
      return {
        elapsedMs: Math.max(0, Date.now() - startedAt),
        error: "aborted",
        ready: false,
      };
    }
    try {
      const perTryTimeout = Math.max(
        100,
        Math.min(2_000, deadline - Date.now()),
      );
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), perTryTimeout);
      const onAbort = () => controller.abort();
      options.signal?.addEventListener("abort", onAbort, { once: true });
      try {
        const res = await fetch(options.url, {
          method: "GET",
          signal: controller.signal,
        });
        if (res.status < 500) {
          return {
            elapsedMs: Math.max(0, Date.now() - startedAt),
            ready: true,
            statusCode: res.status,
          };
        }
        lastError = `HTTP ${res.status}`;
      } finally {
        clearTimeout(timer);
        options.signal?.removeEventListener("abort", onAbort);
      }
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await new Promise<void>((resolve) => {
      const t = setTimeout(resolve, Math.min(delayMs, remaining));
      t.unref?.();
    });
    delayMs = Math.min(maxDelayMs, Math.round(delayMs * 1.5));
  }

  return {
    elapsedMs: Math.max(0, Date.now() - startedAt),
    ...(lastError ? { error: lastError } : {}),
    ready: false,
  };
}

/**
 * Tracks server processes started by Teyrin runs so cleanup only ever signals
 * process groups owned by this registry — never unrelated listeners on a port.
 */
export class OwnedServerRegistryV1 {
  readonly #records = new Map<number, OwnedServerRecordV1>();
  readonly #signalFn: (pid: number, signal: NodeJS.Signals) => void;

  public constructor(
    options: {
      readonly signalFn?: (pid: number, signal: NodeJS.Signals) => void;
    } = {},
  ) {
    this.#signalFn =
      options.signalFn ??
      ((pid, signal) => {
        if (process.platform === "win32") {
          process.kill(pid, signal);
        } else {
          process.kill(-pid, signal);
        }
      });
  }

  public register(record: OwnedServerRecordV1): void {
    if (!Number.isInteger(record.pid) || record.pid <= 0) {
      throw new RangeError("Owned server PID must be a positive integer.");
    }
    this.#records.set(record.pid, record);
  }

  public listByRun(runId: string): readonly OwnedServerRecordV1[] {
    return [...this.#records.values()].filter((r) => r.runId === runId);
  }

  public findCompatible(input: {
    readonly command: string;
    readonly fingerprint?: string;
    readonly runId: string;
    readonly workspaceId: string;
  }): OwnedServerRecordV1 | undefined {
    const norm = input.command.trim().replace(/\s+/gu, " ");
    return [...this.#records.values()].find(
      (r) =>
        r.runId === input.runId &&
        r.workspaceId === input.workspaceId &&
        r.command.trim().replace(/\s+/gu, " ") === norm &&
        (input.fingerprint === undefined ||
          r.fingerprint === input.fingerprint),
    );
  }

  public unregister(pid: number): boolean {
    return this.#records.delete(pid);
  }

  /**
   * Stops ONLY owned process groups recorded for `runId` (and optionally
   * `workspaceId`). Never probes or kills arbitrary processes by port.
   */
  public cleanupRun(
    runId: string,
    options: { readonly workspaceId?: string } = {},
  ): readonly number[] {
    const targets = [...this.#records.values()].filter(
      (r) =>
        r.runId === runId &&
        (options.workspaceId === undefined ||
          r.workspaceId === options.workspaceId),
    );
    const signalled: number[] = [];
    for (const record of targets) {
      try {
        this.#signalFn(record.pid, "SIGTERM");
        signalled.push(record.pid);
      } catch {
        // Already exited or inaccessible.
      }
      this.#records.delete(record.pid);
    }
    return signalled;
  }

  public get size(): number {
    return this.#records.size;
  }
}

/** Builds a safe, isolated Playwright environment without touching secret-scrubbing rules. */
export function buildIsolatedPlaywrightEnv(
  baseEnv: NodeJS.ProcessEnv,
  port?: number,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...baseEnv };
  env["PLAYWRIGHT_HTML_OPEN"] = "never";
  env["CI"] = env["CI"] ?? "true";
  if (
    port !== undefined &&
    Number.isInteger(port) &&
    port > 0 &&
    port < 65_536
  ) {
    env["PLAYWRIGHT_PORT"] = String(port);
    env["VITE_PORT"] = String(port);
    env["PORT"] = String(port);
    env["PLAYWRIGHT_BASE_URL"] = `http://127.0.0.1:${port}`;
  }
  return env;
}

/** True when a command attempts to kill arbitrary processes solely by port or name. */
export function detectForeignPortKillCommand(command: string): boolean {
  return FOREIGN_PORT_KILL_RE.test(command);
}

/** True when a test command redirects output to a log file, risking silent watchdog kills. */
export function detectLogRedirectCommand(command: string): boolean {
  return PLAYWRIGHT_CMD_RE.test(command) && LOG_REDIRECT_RE.test(command);
}

/**
 * Strips cosmetic wrappers (leading port-kill prefixes, `sleep`, `CI=`,
 * `--reporter=<fmt>`, trailing `| tail`/`| head`) when keying Playwright retry
 * loops so semantically equivalent blind retries are caught without affecting
 * different test targets or non-Playwright commands.
 */
export function canonicaliseVerificationRetryKey(command: string): string {
  const collapsed = command.trim().replace(/\s+/gu, " ");
  if (!PLAYWRIGHT_CMD_RE.test(collapsed)) {
    return collapsed;
  }
  let stripped = collapsed;
  // Strip leading port-kill / PID cleanup prefixes separated by `;` or `&&`.
  while (
    /^(?:PID=\$\([^)]+\)\s*;\s*if\b[^;]+fi\s*;\s*|lsof\b[^;&]+(?:[;&]|&&)\s*|kill\b[^;&]+(?:[;&]|&&)\s*|sleep\s+\d+(?:\.\d+)?\s*(?:[;&]|&&)\s*|CI=\S*\s+)/iu.test(
      stripped,
    )
  ) {
    stripped = stripped
      .replace(
        /^(?:PID=\$\([^)]+\)\s*;\s*if\b[^;]+fi\s*;\s*|lsof\b[^;&]+(?:&&|;)\s*|kill\b[^;&]+(?:&&|;)\s*|sleep\s+\d+(?:\.\d+)?\s*(?:&&|;)\s*|CI=\S*\s+)/iu,
        "",
      )
      .trim();
  }
  // Drop cosmetic reporter differences only; preserve masking pipes so a piped
  // retry still triggers masked-pipeline detection when tested independently.
  stripped = stripped
    .replace(
      /\s+--reporter(?:=|\s+)(?:line|list|dot|github|html|json)\b/giu,
      "",
    )
    .trim();
  return stripped || collapsed;
}

/** Builds a safe single-spec targeted Playwright replay command. */
export function buildPlaywrightReplayCommand(input: {
  readonly specFile: string;
  readonly testTitle?: string;
}): string | undefined {
  const file = input.specFile.trim();
  if (!file || file.includes("..") || !SAFE_TARGET_TOKEN_RE.test(file)) {
    return undefined;
  }
  const title = input.testTitle?.trim();
  if (!title) {
    return `playwright test ${file} --reporter=line`;
  }
  const escaped = title
    .replace(/\\/gu, "\\\\")
    .replace(/"/gu, '\\"')
    .slice(0, 120);
  return `playwright test ${file} -g "${escaped}" --reporter=line`;
}
