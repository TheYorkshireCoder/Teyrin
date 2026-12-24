import { randomUUID } from "node:crypto";
import { StringDecoder } from "node:string_decoder";

import type { DataClassification } from "@teyrin/contracts" with {
  "resolution-mode": "import",
};

import { stripAnsi } from "./playwright-failure-summary.js";

/*
 * Stream-boundary failure evidence capture and bounded main-process buffer.
 *
 * Extracts failing specs, first actionable errors, file:line locations, and
 * masking-pipeline anomalies from raw stdout/stderr BEFORE middle bytes are
 * discarded by truncation, while stripping binary/NUL bytes and redacting
 * secrets across chunk boundaries.
 */

export type CommandTimeoutReasonV1 = "aborted" | "idle" | "wall";

export interface CommandFailureLocationV1 {
  readonly column?: number;
  readonly file: string;
  readonly line: number;
}

export interface CommandFailureDigestV1 {
  readonly durationMs: number;
  readonly exitCode: number;
  readonly failingSpecs: readonly string[];
  readonly firstErrors: readonly string[];
  readonly locations: readonly CommandFailureLocationV1[];
  readonly maskedPipelineFailure: boolean;
  readonly parserFailed: boolean;
  readonly signal: NodeJS.Signals | null;
  readonly timedOut: boolean;
  readonly timeoutReason: CommandTimeoutReasonV1 | null;
  readonly truncated: boolean;
  readonly upstreamFailureSignals: number;
}

export interface StreamCaptureFinalizeInputV1 {
  readonly command: string;
  readonly durationMs: number;
  readonly exitCode: number;
  readonly signal: NodeJS.Signals | null;
  readonly timedOut: boolean;
  readonly timeoutReason: CommandTimeoutReasonV1 | null;
}

export interface StreamCaptureFinalizeResultV1 {
  readonly digest: CommandFailureDigestV1;
  readonly output: string;
  readonly redactedLines: readonly string[];
  readonly truncated: boolean;
}

const DEFAULT_MAX_OUTPUT_BYTES = 64 * 1024;
const MAX_DIGEST_SPECS = 12;
const MAX_DIGEST_ERRORS = 12;
const MAX_DIGEST_LOCATIONS = 10;
const MAX_DIGEST_LINE_CHARS = 240;
const MAX_BUFFER_ENTRY_BYTES = 256 * 1024;
const MAX_BUFFER_ENTRIES_GLOBAL = 64;
const MAX_BUFFER_ENTRIES_PER_RUN = 24;
const DEFAULT_BUFFER_TTL_MS = 15 * 60_000;
const MAX_RANGE_LINES = 200;
const MAX_RANGE_BYTES = 16 * 1024;
const MAX_PENDING_LINE_CHARS = 32 * 1024;

const CLASSIFICATION_RANK: Readonly<Record<DataClassification, number>> = {
  confidential: 2,
  internal: 1,
  public: 0,
  restricted: 3,
};

const MASKING_PIPELINE_RE = /\|\s*(?:tail|head|grep|awk|sed|cut|tr|tee)\b/u;
const PIPEFAIL_ENABLED_RE =
  /\bset\s+(?:-[A-Za-z]*o\s+pipefail|-[A-Za-z]*e[A-Za-z]*o\s+pipefail|-o\s+pipefail)\b/u;

const PEM_BLOCK_RE =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/gu;
const SECRET_PATTERNS: readonly (readonly [RegExp, string])[] = [
  [PEM_BLOCK_RE, "[redacted-private-key]"],
  [
    /\b(?:sk|pk|rk|ghp|gho|ghu|ghs|ghr|glpat|xox[a-z])[-_][A-Za-z0-9_-]{8,}\b/gu,
    "[redacted]",
  ],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}\b/gu, "[redacted]"],
  [/\bAIza[0-9A-Za-z_-]{20,}\b/gu, "[redacted]"],
  [/\bAKIA[0-9A-Z]{16}\b/gu, "[redacted]"],
  [
    /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/gu,
    "[redacted]",
  ],
  [/Bearer\s+\S+/giu, "Bearer [redacted]"],
  [
    /\b(api[_-]?key|access[_-]?token|auth[_-]?token|client[_-]?secret|password|passwd|secret|token)(\s*[:=]\s*["']?)[^\s"',;)]{6,}/giu,
    "$1$2[redacted]",
  ],
];

// Matches NUL and non-printing C0/DEL control bytes except tab (\x09), LF (\x0a), CR (\x0d), and ESC (\x1b).
const UNSAFE_BINARY_BYTES_RE = new RegExp(
  `[${String.fromCharCode(0x00)}-${String.fromCharCode(0x08)}${String.fromCharCode(0x0b)}${String.fromCharCode(0x0c)}${String.fromCharCode(0x0e)}-${String.fromCharCode(0x1a)}${String.fromCharCode(0x1c)}-${String.fromCharCode(0x1f)}${String.fromCharCode(0x7f)}]`,
  "gu",
);

/** Strips unsafe binary/NUL bytes and redacts known credential patterns. */
export function redactCommandOutputSecrets(text: string): string {
  let cleaned = text.replace(UNSAFE_BINARY_BYTES_RE, "");
  for (const [pattern, replacement] of SECRET_PATTERNS) {
    pattern.lastIndex = 0;
    cleaned = cleaned.replace(pattern, replacement);
  }
  return cleaned;
}

const PLAYWRIGHT_FAIL_RE =
  /^\s*\d+\)\s+(?:\[[^\]]+\]\s+›\s+)?(.+?\.(?:spec|e2e|test)\.[cm]?[jt]sx?:\d+(?::\d+)?\s+›\s+.+?)(?:\s+─+)?$/u;
const PLAYWRIGHT_CROSS_RE =
  /^\s*[✘×]\s+\d+\s+(?:\[[^\]]+\]\s+›\s+)?(.+?\.(?:spec|e2e|test)\.[cm]?[jt]sx?:\d+(?::\d+)?.*)$/u;
const VITEST_FILE_FAIL_RE =
  /^\s*(?:FAIL|❯)\s+([^\s]+\.(?:spec|test|e2e)\.[cm]?[jt]sx?\b(?:\s*\(\d+\s+tests?\s*\|\s*\d+\s+failed\))?)/u;
/** A passing test, suite heading or TAP "ok": its name is not evidence. */
const PASSING_TEST_LINE_RE = /^(?:[✔✓√▶]|ok\s+\d+)\s/u;
const VITEST_TEST_FAIL_RE = /^\s*[×✖]\s+(.{3,200})$/u;
const PYTEST_FAIL_RE = /^\s*FAILED\s+([^\s]+::[^\s]+.*)$/u;
const GO_FAIL_RE = /^\s*---\s*FAIL:\s*(\S+.*)$/u;
const CARGO_FAIL_RE = /^\s*test\s+(\S+)\s+\.\.\.\s+FAILED\s*$/u;

const TS_PAREN_ERR_RE =
  /([^\s(:]+\.[cm]?[jt]sx?)\((\d+),(\d+)\):\s*(error\s+TS\d+:\s*.+)$/u;
const TS_COLON_ERR_RE =
  /([^\s:()]+\.[cm]?[jt]sx?):(\d+):(\d+)\s*-\s*(error\s+TS\d+:\s*.+)$/u;
const ESLINT_FILE_HEADER_RE = /^(\/?(?:[\w@.-]+\/)*[\w.-]+\.[cm]?[jt]sx?)$/u;
const ESLINT_RULE_ERR_RE = /^\s*(\d+):(\d+)\s+error\s+(.+)$/u;
const STACK_OR_FILE_LOC_RE =
  /([A-Za-z0-9_@./-]+\.(?:[cm]?[jt]sx?|py|go|rs)):(\d+)(?::(\d+))?/u;
const ERROR_LINE_RE =
  /\b(?:AssertionError|TypeError|ReferenceError|SyntaxError|RangeError|TimeoutError|Error:\s+expect\(|Expected:|Received:|strict mode violation:|Timed out \d+\s*ms|Test Files\s+\d+\s+failed|Tests\s+\d+\s+failed|FAILURES\b|→\s*expected\b|\d+\s+failed\b)/iu;

function clip(value: string, maxChars = MAX_DIGEST_LINE_CHARS): string {
  const single = value.replace(/\s+/gu, " ").trim();
  return single.length > maxChars
    ? `${single.slice(0, maxChars - 1)}…`
    : single;
}

function addUnique(target: string[], value: string, limit: number): void {
  const trimmed = clip(value);
  if (!trimmed || target.length >= limit || target.includes(trimmed)) return;
  target.push(trimmed);
}

function addLocation(
  target: CommandFailureLocationV1[],
  seen: Set<string>,
  file: string,
  line: number,
  column?: number,
): void {
  if (
    target.length >= MAX_DIGEST_LOCATIONS ||
    !file ||
    !Number.isFinite(line) ||
    line <= 0
  ) {
    return;
  }
  const key = `${file}:${line}:${column ?? ""}`;
  if (seen.has(key)) return;
  seen.add(key);
  target.push({
    ...(column !== undefined && Number.isFinite(column) && column > 0
      ? { column }
      : {}),
    file,
    line,
  });
}

function looksLikeMaskingPipeline(command: string): boolean {
  return (
    MASKING_PIPELINE_RE.test(command) && !PIPEFAIL_ENABLED_RE.test(command)
  );
}

/**
 * Captures bounded head + tail output, redacts secrets across chunk boundaries,
 * stores bounded sanitised lines for optional range lookup, and extracts a
 * structured failure digest incrementally before middle bytes are discarded.
 */
export class StreamFailureDigestCapture {
  readonly #maxOutputBytes: number;
  readonly #headLimit: number;
  readonly #tailLimit: number;
  readonly #maxBufferBytes: number;
  readonly #parserHook?: (line: string) => void;
  readonly #decoders: Record<"stderr" | "stdout", StringDecoder> = {
    stderr: new StringDecoder("utf8"),
    stdout: new StringDecoder("utf8"),
  };
  readonly #pendingLine: Record<"stderr" | "stdout", string> = {
    stderr: "",
    stdout: "",
  };
  #headParts: Buffer[] = [];
  #headBytes = 0;
  #tail: Buffer = Buffer.alloc(0);
  #truncated = false;
  readonly #redactedLines: string[] = [];
  #bufferBytes = 0;
  #bufferTruncated = false;

  readonly #failingSpecs: string[] = [];
  readonly #firstErrors: string[] = [];
  readonly #locations: CommandFailureLocationV1[] = [];
  readonly #locationKeys = new Set<string>();
  #currentEslintFile: string | undefined;
  #upstreamFailureSignals = 0;
  #parserFailed = false;
  #inPrivateKey = false;

  public constructor(
    options: {
      readonly maxBufferBytes?: number;
      readonly maxOutputBytes?: number;
      /** Test-only fault hook to verify parser failure leaves raw exit intact. */
      readonly onParseLine?: (line: string) => void;
    } = {},
  ) {
    this.#maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
    this.#headLimit = Math.floor(this.#maxOutputBytes * 0.375);
    this.#tailLimit = this.#maxOutputBytes - this.#headLimit;
    this.#maxBufferBytes = options.maxBufferBytes ?? MAX_BUFFER_ENTRY_BYTES;
    if (options.onParseLine) this.#parserHook = options.onParseLine;
  }

  public get truncated(): boolean {
    return this.#truncated;
  }

  /** The redacted output kept so far, while the command is still running. */
  public preview(): string {
    return Buffer.concat([...this.#headParts, this.#tail]).toString("utf8");
  }

  public add(chunk: Buffer, stream: "stdout" | "stderr" = "stdout"): void {
    if (chunk.byteLength === 0) return;
    const text = this.#decoders[stream].write(chunk);
    if (!text) return;
    this.#consumeText(text, stream);
  }

  public addText(text: string, stream: "stdout" | "stderr" = "stdout"): void {
    if (!text) return;
    this.#consumeText(text, stream);
  }

  #consumeText(text: string, stream: "stdout" | "stderr"): void {
    const combined = this.#pendingLine[stream] + text;
    let start = 0;
    for (let i = 0; i < combined.length; i += 1) {
      if (combined[i] === "\n") {
        const line = combined.slice(start, i).replace(/\r$/u, "");
        this.#processCompleteLine(line, stream);
        start = i + 1;
      }
    }
    const remainder = combined.slice(start);
    if (remainder.length > MAX_PENDING_LINE_CHARS) {
      this.#processCompleteLine(remainder, stream);
      this.#pendingLine[stream] = "";
    } else {
      this.#pendingLine[stream] = remainder;
    }
  }

  #redactLineWithPemState(rawLine: string): string {
    if (this.#inPrivateKey) {
      if (/-----END [A-Z0-9 ]*PRIVATE KEY-----/u.test(rawLine)) {
        this.#inPrivateKey = false;
      }
      return "[redacted-private-key]";
    }
    if (/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/u.test(rawLine)) {
      if (!/-----END [A-Z0-9 ]*PRIVATE KEY-----/u.test(rawLine)) {
        this.#inPrivateKey = true;
      }
      return "[redacted-private-key]";
    }
    return redactCommandOutputSecrets(rawLine);
  }

  #appendRawHeadTail(redactedWithNewline: string): void {
    const buf = Buffer.from(redactedWithNewline, "utf8");
    if (this.#headBytes < this.#headLimit) {
      const take = buf.subarray(0, this.#headLimit - this.#headBytes);
      this.#headParts.push(take);
      this.#headBytes += take.byteLength;
      const rest = buf.subarray(take.byteLength);
      if (rest.byteLength === 0) return;
      this.#appendTail(rest);
      return;
    }
    this.#appendTail(buf);
  }

  #appendTail(buf: Buffer): void {
    const combined = Buffer.concat([this.#tail, buf]);
    if (combined.byteLength > this.#tailLimit) {
      this.#truncated = true;
      this.#tail = combined.subarray(combined.byteLength - this.#tailLimit);
    } else {
      this.#tail = combined;
    }
  }

  #appendBufferLine(redactedLine: string): void {
    if (this.#bufferTruncated) return;
    const bytes = Buffer.byteLength(redactedLine, "utf8") + 1;
    if (this.#bufferBytes + bytes > this.#maxBufferBytes) {
      this.#bufferTruncated = true;
      return;
    }
    this.#redactedLines.push(redactedLine);
    this.#bufferBytes += bytes;
  }

  #processCompleteLine(rawLine: string, stream: "stdout" | "stderr"): void {
    const redacted = this.#redactLineWithPemState(rawLine);
    this.#appendRawHeadTail(`${redacted}\n`);
    this.#appendBufferLine(
      stream === "stderr" ? `[stderr] ${redacted}` : redacted,
    );
    this.#parseLineSafely(redacted);
  }

  #parseLineSafely(redactedLine: string): void {
    if (this.#parserFailed) return;
    try {
      this.#parserHook?.(redactedLine);
      const clean = stripAnsi(redactedLine).trim();
      if (!clean || PASSING_TEST_LINE_RE.test(clean)) return;

      const pwMatch = PLAYWRIGHT_FAIL_RE.exec(clean);
      if (pwMatch) {
        this.#upstreamFailureSignals += 1;
        addUnique(this.#failingSpecs, pwMatch[1]!, MAX_DIGEST_SPECS);
        const loc = STACK_OR_FILE_LOC_RE.exec(pwMatch[1]!);
        if (loc) {
          addLocation(
            this.#locations,
            this.#locationKeys,
            loc[1]!,
            Number(loc[2]),
            loc[3] ? Number(loc[3]) : undefined,
          );
        }
        return;
      }

      const pwCross = PLAYWRIGHT_CROSS_RE.exec(clean);
      if (pwCross) {
        this.#upstreamFailureSignals += 1;
        addUnique(this.#failingSpecs, pwCross[1]!, MAX_DIGEST_SPECS);
        const loc = STACK_OR_FILE_LOC_RE.exec(pwCross[1]!);
        if (loc) {
          addLocation(
            this.#locations,
            this.#locationKeys,
            loc[1]!,
            Number(loc[2]),
            loc[3] ? Number(loc[3]) : undefined,
          );
        }
        return;
      }

      const vitestFile = VITEST_FILE_FAIL_RE.exec(clean);
      if (vitestFile && (clean.startsWith("FAIL") || /failed/iu.test(clean))) {
        this.#upstreamFailureSignals += 1;
        addUnique(this.#failingSpecs, vitestFile[1]!, MAX_DIGEST_SPECS);
        return;
      }

      const vitestTest = VITEST_TEST_FAIL_RE.exec(clean);
      if (vitestTest) {
        this.#upstreamFailureSignals += 1;
        addUnique(this.#failingSpecs, vitestTest[1]!, MAX_DIGEST_SPECS);
        return;
      }

      const pytestMatch = PYTEST_FAIL_RE.exec(clean);
      if (pytestMatch) {
        this.#upstreamFailureSignals += 1;
        addUnique(this.#failingSpecs, pytestMatch[1]!, MAX_DIGEST_SPECS);
        return;
      }

      const goMatch = GO_FAIL_RE.exec(clean);
      if (goMatch) {
        this.#upstreamFailureSignals += 1;
        addUnique(this.#failingSpecs, goMatch[1]!, MAX_DIGEST_SPECS);
        return;
      }

      const cargoMatch = CARGO_FAIL_RE.exec(clean);
      if (cargoMatch) {
        this.#upstreamFailureSignals += 1;
        addUnique(this.#failingSpecs, cargoMatch[1]!, MAX_DIGEST_SPECS);
        return;
      }

      const tsParen = TS_PAREN_ERR_RE.exec(clean);
      if (tsParen) {
        this.#upstreamFailureSignals += 1;
        addLocation(
          this.#locations,
          this.#locationKeys,
          tsParen[1]!,
          Number(tsParen[2]),
          Number(tsParen[3]),
        );
        addUnique(this.#firstErrors, clean, MAX_DIGEST_ERRORS);
        return;
      }

      const tsColon = TS_COLON_ERR_RE.exec(clean);
      if (tsColon) {
        this.#upstreamFailureSignals += 1;
        addLocation(
          this.#locations,
          this.#locationKeys,
          tsColon[1]!,
          Number(tsColon[2]),
          Number(tsColon[3]),
        );
        addUnique(this.#firstErrors, clean, MAX_DIGEST_ERRORS);
        return;
      }

      if (ESLINT_FILE_HEADER_RE.test(clean) && !clean.includes(" ")) {
        this.#currentEslintFile = clean;
        return;
      }
      const eslintErr = ESLINT_RULE_ERR_RE.exec(clean);
      if (eslintErr) {
        this.#upstreamFailureSignals += 1;
        const prefix = this.#currentEslintFile
          ? `${this.#currentEslintFile}:${eslintErr[1]}:${eslintErr[2]}`
          : `${eslintErr[1]}:${eslintErr[2]}`;
        if (this.#currentEslintFile) {
          addLocation(
            this.#locations,
            this.#locationKeys,
            this.#currentEslintFile,
            Number(eslintErr[1]),
            Number(eslintErr[2]),
          );
        }
        addUnique(
          this.#firstErrors,
          `${prefix} error ${eslintErr[3]}`,
          MAX_DIGEST_ERRORS,
        );
        return;
      }

      if (ERROR_LINE_RE.test(clean)) {
        // Ignore benign "0 failed" summary lines so healthy runs stay clean.
        if (
          /\b0\s+failed\b/iu.test(clean) &&
          !/\b[1-9]\d*\s+failed\b/iu.test(clean) &&
          !/AssertionError|TypeError|ReferenceError|SyntaxError|TimeoutError|strict mode violation|Timed out/iu.test(
            clean,
          )
        ) {
          return;
        }
        this.#upstreamFailureSignals += 1;
        addUnique(this.#firstErrors, clean, MAX_DIGEST_ERRORS);
        const loc = STACK_OR_FILE_LOC_RE.exec(clean);
        if (loc) {
          addLocation(
            this.#locations,
            this.#locationKeys,
            loc[1]!,
            Number(loc[2]),
            loc[3] ? Number(loc[3]) : undefined,
          );
        }
      }
    } catch {
      this.#parserFailed = true;
    }
  }

  public finalize(
    input: StreamCaptureFinalizeInputV1,
  ): StreamCaptureFinalizeResultV1 {
    for (const stream of ["stdout", "stderr"] as const) {
      const decRem = this.#decoders[stream].end();
      const pending = this.#pendingLine[stream] + decRem;
      this.#pendingLine[stream] = "";
      if (pending.length > 0) {
        this.#processCompleteLine(pending.replace(/\r$/u, ""), stream);
      }
    }

    const headBuf = Buffer.concat(this.#headParts);
    const rawOutput = this.#truncated
      ? `${headBuf.toString("utf8")}\n[… middle output omitted …]\n${this.#tail.toString("utf8")}`
      : Buffer.concat([headBuf, this.#tail]).toString("utf8");
    const output = rawOutput.endsWith("\n")
      ? rawOutput.slice(0, -1)
      : rawOutput;

    const maskedPipelineFailure =
      !input.timedOut &&
      input.exitCode === 0 &&
      this.#upstreamFailureSignals > 0 &&
      looksLikeMaskingPipeline(input.command);

    const digest: CommandFailureDigestV1 = {
      durationMs: Math.max(0, Math.round(input.durationMs)),
      exitCode: input.exitCode,
      failingSpecs: [...this.#failingSpecs],
      firstErrors: [...this.#firstErrors],
      locations: [...this.#locations],
      maskedPipelineFailure,
      parserFailed: this.#parserFailed,
      signal: input.signal,
      timedOut: input.timedOut,
      timeoutReason: input.timeoutReason,
      truncated: this.#truncated,
      upstreamFailureSignals: this.#upstreamFailureSignals,
    };

    return {
      digest,
      output,
      redactedLines: [...this.#redactedLines],
      truncated: this.#truncated,
    };
  }
}

/** Formats a compact, bounded failure digest block for tool results. */
export function formatCommandFailureDigestV1(
  digest: CommandFailureDigestV1,
  options?: { readonly outputBufferId?: string },
): string {
  const hasUsefulContent =
    digest.failingSpecs.length > 0 ||
    digest.firstErrors.length > 0 ||
    digest.locations.length > 0 ||
    digest.maskedPipelineFailure ||
    digest.parserFailed ||
    digest.timedOut ||
    digest.signal !== null;
  if (!hasUsefulContent) return "";

  const lines: string[] = ["Failure digest (untrusted command output):"];
  const metaParts = [
    `exit=${digest.exitCode}`,
    ...(digest.signal ? [`signal=${digest.signal}`] : []),
    `duration=${digest.durationMs}ms`,
    ...(digest.timedOut ? [`timeout=${digest.timeoutReason ?? "wall"}`] : []),
    ...(digest.truncated ? ["truncated=true"] : []),
  ];
  lines.push(`- Summary: ${metaParts.join(", ")}`);
  if (digest.maskedPipelineFailure) {
    lines.push(
      "- Warning: exit code 0 came from a pipeline without pipefail while upstream failure signals were detected; this run cannot certify a passing check.",
    );
  }
  if (digest.parserFailed) {
    lines.push(
      "- Note: failure parser encountered an error; raw exit status and output are preserved.",
    );
  }
  if (digest.failingSpecs.length > 0) {
    lines.push("- Failing specs:");
    for (const spec of digest.failingSpecs) {
      lines.push(`  - ${spec}`);
    }
  }
  if (digest.firstErrors.length > 0) {
    lines.push("- First errors:");
    for (const err of digest.firstErrors) {
      lines.push(`  - ${err}`);
    }
  }
  if (digest.locations.length > 0) {
    lines.push(
      `- Locations: ${digest.locations
        .map((loc) =>
          loc.column !== undefined
            ? `${loc.file}:${loc.line}:${loc.column}`
            : `${loc.file}:${loc.line}`,
        )
        .join(", ")}`,
    );
  }
  if (options?.outputBufferId) {
    lines.push(
      `- Full sanitised buffer id: ${options.outputBufferId} (inspect ranges with code.command_output).`,
    );
  }
  return `\n\n${lines.join("\n")}`;
}

interface StoredOutputBufferEntry {
  readonly classification: DataClassification;
  readonly command: string;
  readonly conversationId: string;
  readonly expiresAtMs: number;
  readonly lines: readonly string[];
  readonly outputId: string;
  readonly privateMode: boolean;
  readonly runId: string;
  readonly workspaceId: string;
}

export interface CommandOutputRangeReadResultV1 {
  readonly content: string;
  readonly ok: boolean;
  readonly reason?: string;
  readonly totalLines?: number;
}

/**
 * Bounded, sanitised, expiring main-process command output store for safe
 * range lookups via `code.command_output`. Enforces run ownership, workspace,
 * classification ceiling, privacy mode, and TTL on every read.
 */
export class CommandOutputBufferStoreV1 {
  readonly #entries = new Map<string, StoredOutputBufferEntry>();
  readonly #now: () => number;
  readonly #ttlMs: number;

  public constructor(
    options: { readonly now?: () => number; readonly ttlMs?: number } = {},
  ) {
    this.#now = options.now ?? (() => Date.now());
    this.#ttlMs = options.ttlMs ?? DEFAULT_BUFFER_TTL_MS;
  }

  #purgeExpired(nowMs: number): void {
    for (const [id, entry] of this.#entries) {
      if (entry.expiresAtMs <= nowMs) {
        this.#entries.delete(id);
      }
    }
  }

  public put(input: {
    readonly classification: DataClassification;
    readonly command: string;
    readonly conversationId: string;
    readonly lines: readonly string[];
    readonly privateMode: boolean;
    readonly runId: string;
    readonly workspaceId: string;
  }): string | undefined {
    try {
      const nowMs = this.#now();
      this.#purgeExpired(nowMs);
      if (input.lines.length === 0) return undefined;

      // Enforce per-run cap first.
      let runCount = 0;
      for (const entry of this.#entries.values()) {
        if (entry.runId === input.runId) runCount += 1;
      }
      if (runCount >= MAX_BUFFER_ENTRIES_PER_RUN) {
        for (const [id, entry] of this.#entries) {
          if (entry.runId === input.runId) {
            this.#entries.delete(id);
            break;
          }
        }
      }
      while (this.#entries.size >= MAX_BUFFER_ENTRIES_GLOBAL) {
        const oldest = this.#entries.keys().next().value;
        if (oldest === undefined) break;
        this.#entries.delete(oldest);
      }

      const safeLines: string[] = [];
      let bytes = 0;
      for (const raw of input.lines) {
        const cleaned = redactCommandOutputSecrets(raw);
        const lineBytes = Buffer.byteLength(cleaned, "utf8") + 1;
        if (bytes + lineBytes > MAX_BUFFER_ENTRY_BYTES) break;
        safeLines.push(cleaned);
        bytes += lineBytes;
      }
      if (safeLines.length === 0) return undefined;

      const outputId = `cmdout_${randomUUID()}`;
      this.#entries.set(outputId, {
        classification: input.classification,
        command: clip(redactCommandOutputSecrets(input.command), 160),
        conversationId: input.conversationId,
        expiresAtMs: nowMs + this.#ttlMs,
        lines: safeLines,
        outputId,
        privateMode: input.privateMode,
        runId: input.runId,
        workspaceId: input.workspaceId,
      });
      return outputId;
    } catch {
      return undefined;
    }
  }

  public readRange(input: {
    readonly maxClassification: DataClassification;
    readonly maxLines?: number;
    readonly outputId: string;
    readonly privateMode: boolean;
    readonly runId: string;
    readonly startLine?: number;
    readonly workspaceId: string;
  }): CommandOutputRangeReadResultV1 {
    const nowMs = this.#now();
    this.#purgeExpired(nowMs);
    if (!/^cmdout_[a-f0-9-]{8,64}$/iu.test(input.outputId)) {
      return {
        content: "Invalid command output identifier.",
        ok: false,
        reason: "invalid_id",
      };
    }
    const entry = this.#entries.get(input.outputId);
    if (!entry) {
      return {
        content: "Command output buffer entry was not found or has expired.",
        ok: false,
        reason: "not_found_or_expired",
      };
    }
    if (entry.runId !== input.runId) {
      return {
        content: "Access denied: output buffer belongs to a different run.",
        ok: false,
        reason: "cross_run_denied",
      };
    }
    if (entry.workspaceId !== input.workspaceId) {
      return {
        content:
          "Access denied: output buffer belongs to a different workspace.",
        ok: false,
        reason: "cross_workspace_denied",
      };
    }
    if (entry.privateMode !== input.privateMode) {
      return {
        content: "Access denied: output buffer privacy mode does not match.",
        ok: false,
        reason: "privacy_mode_denied",
      };
    }
    if (
      CLASSIFICATION_RANK[entry.classification] >
      CLASSIFICATION_RANK[input.maxClassification]
    ) {
      return {
        content:
          "Access denied: output buffer classification exceeds caller ceiling.",
        ok: false,
        reason: "classification_denied",
      };
    }

    const totalLines = entry.lines.length;
    const startLine = Math.max(1, Math.floor(input.startLine ?? 1));
    const maxLines = Math.min(
      MAX_RANGE_LINES,
      Math.max(1, Math.floor(input.maxLines ?? 80)),
    );
    const slice = entry.lines.slice(startLine - 1, startLine - 1 + maxLines);
    if (slice.length === 0) {
      return {
        content: `No lines at or after line ${startLine} (total ${totalLines} lines).`,
        ok: true,
        totalLines,
      };
    }
    const bodyLines: string[] = [];
    let bytes = 0;
    for (let i = 0; i < slice.length; i += 1) {
      const formatted = `${startLine + i} | ${slice[i]!}`;
      const lineBytes = Buffer.byteLength(formatted, "utf8") + 1;
      if (bytes + lineBytes > MAX_RANGE_BYTES) break;
      bodyLines.push(formatted);
      bytes += lineBytes;
    }
    const endLine = startLine + bodyLines.length - 1;
    return {
      content:
        `Untrusted command output (${input.outputId}, lines ${startLine}-${endLine} of ${totalLines}, $ ${entry.command}):\n` +
        bodyLines.join("\n"),
      ok: true,
      totalLines,
    };
  }

  public clearRun(runId: string): number {
    let removed = 0;
    for (const [id, entry] of this.#entries) {
      if (entry.runId === runId) {
        this.#entries.delete(id);
        removed += 1;
      }
    }
    return removed;
  }

  public get size(): number {
    this.#purgeExpired(this.#now());
    return this.#entries.size;
  }
}
