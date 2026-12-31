import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
} from "node:fs";
import { createRequire } from "node:module";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";

import type * as ChatRuntimeModule from "@teyrin/chat-runtime" with {
  "resolution-mode": "import",
};
import type {
  AmbiguousVerificationCheckV1,
  CodingVerificationCheckKindV1,
  CodingVerificationEvaluationV1,
  CodingVerificationReducerStateV1,
  CodingVerificationScopeV1,
  CompletionStateV1,
  PostToolUseHookContextV1,
  PostToolUseHookV1,
  StopHookContextV1,
  StopHookDecisionV1,
  StopHookV1,
  StructuredVerificationEventInputV1,
  StructuredVerificationGateStatusV1,
  TestWeakeningFindingV1,
  VerificationCheckFailureV1,
  VerificationCheckPassV1,
} from "@teyrin/chat-runtime" with { "resolution-mode": "import" };
import { isTrustedScopeVerifierTokens } from "./verification-scope.js";
import type { ChatLoopEventV1, JsonObject } from "@teyrin/contracts" with {
  "resolution-mode": "import",
};

const loadChatRuntime = createRequire(__filename);
const chatRuntime = loadChatRuntime(
  "@teyrin/chat-runtime",
) as typeof ChatRuntimeModule;

export type CodingChatModeV1 = "ask" | "plan" | "build" | "orchestrate";

export const CODING_EDIT_TOOL_NAMES: readonly string[] =
  chatRuntime.CODING_EDIT_TOOL_NAMES_V1;

export const CODING_VERIFICATION_TOOL_NAMES: readonly string[] =
  chatRuntime.CODING_VERIFICATION_TOOL_NAMES_V1;

const DEFAULT_MAX_CODING_STOP_CONTINUATIONS = 2;

const EXPLICIT_NO_EDIT_RE =
  /\b(?:no\s+(?:code\s+)?(?:edits?|changes?)\b(?!\s+(?:outside|except|beyond)\b)|without\s+(?:making\s+)?(?:any\s+)?(?:edits?|changes?|modifying)|do\s+not\s+(?:edit|modify|change|write|patch|touch)|don['’]?t\s+(?:edit|modify|change|write|patch|touch)|read[- ]?only|dry[- ]?run|report[- ]?only)\b/iu;

const SCOPED_NO_EDIT_RE =
  /\b(?:do\s+not|don['’]?t)\s+(?:edit|modify|change|write|patch|touch)\s+(?:the\s+)?(?:tests?\b|test\s+fixtures?\b|(?:any\s+)?other\b|unrelated\b|anything\s+else\b|dependencies\b|outside\b|except\b|beyond\b)/giu;

const NON_IMPERATIVE_PHRASES_RE =
  /\b(?:(?:how|whether|what|where|when)\s+to\s+(?:fix|edit|implement|refactor|add|update|patch|modify|change|rewrite|write|create|delete|remove|rename|replace|migrate|convert)|(?:the|this|that|a|an|my|our|your|recent|latest|last|proposed)\s+(?:fix|patch|edit|change|update|refactor|implementation)|update\s+(?:me|us)|(?:write|create)\s+(?:a|an|the)?\s*(?:summary|report|explanation|review|analysis|overview|list|plan))\b/giu;

const EDIT_VERB_RE =
  /\b(?:fix|edit|implement|refactor|add|update|patch|modify|change|rewrite|create|delete|remove|rename|replace|migrate|convert|extract|inline|wire|integrate|scaffold|write)\b/iu;

/**
 * Determines whether a coding turn is allowed to finish with zero workspace
 * file edits (ask/plan modes, read-only review/explain/analyze requests, or
 * explicit no-edits / dry-run / report-only instructions).
 */
export function isZeroDiffAllowedPrompt(
  prompt: string,
  chatMode: CodingChatModeV1,
): boolean {
  if (chatMode === "ask" || chatMode === "plan") {
    return true;
  }
  const text = prompt.trim();
  if (text.length === 0) {
    return true;
  }
  const withoutScopedExclusions = text.replace(SCOPED_NO_EDIT_RE, " ");
  if (EXPLICIT_NO_EDIT_RE.test(withoutScopedExclusions)) {
    return true;
  }
  const scrubbed = withoutScopedExclusions.replace(
    NON_IMPERATIVE_PHRASES_RE,
    " ",
  );
  return !EDIT_VERB_RE.test(scrubbed);
}

export interface CodingToolResultInputV1 {
  readonly argumentsJson?: string;
  readonly argumentsValue?: JsonObject | Record<string, unknown>;
  readonly contentFingerprint?: string;
  readonly output?: string;
  readonly status: "error" | "success";
  readonly structuredEvents?: readonly StructuredVerificationEventInputV1[];
  readonly toolName: string;
}

export interface CodingVerificationSnapshotV1 {
  readonly ambiguousChecksAtCurrentRevision: readonly AmbiguousVerificationCheckV1[];
  readonly completionState: CompletionStateV1;
  readonly guidanceVersion: typeof CODING_GUIDANCE_VERSION;
  readonly hasPostEditVerification: boolean;
  readonly hasSuccessfulEdit: boolean;
  readonly hasUnresolvedFailure: boolean;
  readonly lastFailedVerificationReason?: string;
  readonly latestEditSequence?: number;
  readonly latestEditTimestampMs?: number;
  readonly latestEditToolName?: string;
  readonly latestVerificationSequence?: number;
  readonly latestVerificationStatus?: "failed" | "passed";
  readonly latestVerificationTimestampMs?: number;
  readonly latestVerificationToolName?: string;
  readonly missingRequiredChecks: readonly CodingVerificationCheckKindV1[];
  readonly passedChecksAtCurrentRevision: readonly VerificationCheckPassV1[];
  readonly reducerState: CodingVerificationReducerStateV1;
  readonly requiredChecks: readonly CodingVerificationCheckKindV1[];
  readonly successfulEditCount: number;
  readonly testWeakeningWarnings: readonly TestWeakeningFindingV1[];
  readonly unresolvedFailures: readonly VerificationCheckFailureV1[];
  readonly verificationProofDetail?: string;
  readonly verificationProofStatus:
    "available" | "changed" | "not_applicable" | "unavailable";
  readonly workspaceRevision: number;
}

const SCREENSHOT_DIR_RE =
  /(?:^|\/)(?:screenshots?|snapshots?|__screenshots__|tests\/e2e)\//iu;
const SCREENSHOT_EXT_RE = /\.(?:png|jpe?g|webp)$/iu;
const COMMIT_OR_CLEAN_TREE_PROMPT_RE =
  /\b(?:commit|clean\s+(?:working\s+)?tree|clean\s+status)\b/iu;

export const STRUCTURED_VERIFICATION_EVENT_VERSION = "2026-12-21" as const;
export const CODING_GUIDANCE_VERSION = "coding-guidance/2026-12-23.3" as const;

export type VerifyGateNameV1 = "build" | "e2e" | "lint" | "typecheck" | "unit";
export type StructuredVerificationStatusV1 = StructuredVerificationGateStatusV1;

export interface StructuredVerificationGateEventV1 extends StructuredVerificationEventInputV1 {
  /** Files that changed while the gate ran, so the cause can be fixed. */
  readonly changedPaths?: readonly string[];
  readonly commandIdentity: string;
  readonly contractVersion: typeof STRUCTURED_VERIFICATION_EVENT_VERSION;
  readonly outputBufferId?: string;
  readonly promptGuidanceVersion: typeof CODING_GUIDANCE_VERSION;
  readonly signal?: NodeJS.Signals | null;
  readonly workspaceRevision: number;
}

export interface StructuredCommandExecutionResultV1 {
  readonly denied?: boolean;
  readonly deniedReason?: string;
  readonly digest?: string;
  readonly elapsedMs?: number;
  readonly exitCode: number;
  readonly maskedPipelineFailure?: boolean;
  readonly output: string;
  readonly outputBufferId?: string;
  readonly signal?: NodeJS.Signals | null;
  readonly timedOut: boolean;
  readonly timeoutReason?: "aborted" | "idle" | "wall" | null;
}

export function gateToCheckKind(
  gate: VerifyGateNameV1,
): CodingVerificationCheckKindV1 {
  return gate === "unit" ? "tests" : gate;
}

function checkKindToGate(
  check: CodingVerificationCheckKindV1,
): VerifyGateNameV1 | undefined {
  switch (check) {
    case "typecheck":
    case "lint":
    case "build":
    case "e2e":
      return check;
    case "tests":
      return "unit";
    default:
      return undefined;
  }
}

export function readDirtyGitPaths(workspaceRoot: string): readonly string[] {
  let rootReal: string;
  try {
    rootReal = realpathSync(workspaceRoot);
  } catch {
    return [];
  }
  let statusBuf: Buffer;
  try {
    statusBuf = execFileSync(
      "git",
      ["status", "--porcelain=v1", "-z", "-uall", "--no-renames"],
      {
        cwd: rootReal,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
  } catch {
    return [];
  }
  return statusBuf
    .toString("utf8")
    .split("\0")
    .filter((entry) => entry.length >= 4)
    .map((entry) => entry.slice(3).replace(/\\/gu, "/"));
}

/**
 * Returns dirty/untracked paths from `git status` only when at least one dirty
 * entry exists and EVERY dirty entry is a screenshot/snapshot image inside a
 * screenshot, snapshot, or E2E directory. Returns `[]` for clean trees,
 * mixed code+screenshot diffs, non-Git folders, or any Git error.
 */
export function listDirtyScreenshotOnlyPaths(
  workspaceRoot: string,
): readonly string[] {
  const paths = readDirtyGitPaths(workspaceRoot);
  if (paths.length === 0) return [];
  for (const filePath of paths) {
    if (
      !SCREENSHOT_DIR_RE.test(filePath) ||
      !SCREENSHOT_EXT_RE.test(filePath)
    ) {
      return [];
    }
  }
  return paths;
}

export interface CodingVerificationTrackerOptionsV1 {
  readonly initialState?: CodingVerificationReducerStateV1;
  readonly now?: () => Date;
  readonly prompt?: string;
  readonly workspaceRoot?: string;
}

/**
 * Tracks workspace edit and verification tool calls on the single shared pure
 * verification reducer (`@teyrin/chat-runtime`), keyed by workspace revision,
 * check identity, and scope (`targeted` vs `full`).
 */
export class CodingVerificationTracker {
  readonly #now: () => Date;
  readonly #prompt: string | undefined;
  readonly #workspaceRoot: string | undefined;
  readonly #baselineDirtyPaths: ReadonlySet<string>;
  readonly #recordedExecutionIds = new Set<string>();
  readonly #modifiedFiles = new Set<string>();
  #lastVerifiedFingerprint: string | undefined;
  #lastVerifiedFingerprintUnavailableReason: string | undefined;
  #pendingUnavailableFingerprintDetail: string | undefined;
  #state: CodingVerificationReducerStateV1;
  #testWeakeningWarnings: TestWeakeningFindingV1[] = [];
  /** Test files as last committed, read once when a finding first names one. */
  readonly #testBaselines = new Map<string, string | undefined>();

  public constructor(options?: CodingVerificationTrackerOptionsV1) {
    this.#now = options?.now ?? (() => new Date());
    this.#prompt = options?.prompt;
    this.#workspaceRoot = options?.workspaceRoot;
    this.#baselineDirtyPaths = new Set(
      options?.workspaceRoot ? readDirtyGitPaths(options.workspaceRoot) : [],
    );
    this.#state =
      options?.initialState ??
      chatRuntime.createCodingVerificationStateV1(
        options?.prompt ? { prompt: options.prompt } : undefined,
      );
  }

  public baselineDirtyPaths(): readonly string[] {
    return [...this.#baselineDirtyPaths];
  }

  public modifiedFiles(): readonly string[] {
    return [...this.#modifiedFiles];
  }

  /**
   * Compares current dirty screenshot-only paths against baseline dirty files
   * captured when the tracker started, without ever modifying owner files.
   */
  public describeWorkingTreeScreenshotStatus(): {
    readonly newlyDirtyScreenshots: readonly string[];
    readonly preExistingScreenshots: readonly string[];
  } {
    const dirty = this.dirtyScreenshotOnlyPaths();
    const newlyDirtyScreenshots: string[] = [];
    const preExistingScreenshots: string[] = [];
    for (const path of dirty) {
      if (this.#baselineDirtyPaths.has(path)) {
        preExistingScreenshots.push(path);
      } else {
        newlyDirtyScreenshots.push(path);
      }
    }
    return { newlyDirtyScreenshots, preExistingScreenshots };
  }

  public hasVerifiedPassAtCurrentRevision(
    check: CodingVerificationCheckKindV1,
    scopeKind: "full" | "targeted" = "full",
  ): boolean {
    const evaluation = this.evaluate();
    const matchingPass = evaluation.passedChecksAtCurrentRevision.find(
      (entry) =>
        entry.check === check &&
        (scopeKind === "targeted" || entry.scope.kind === "full"),
    );
    if (!matchingPass) return false;
    if (!this.#workspaceRoot) {
      return true;
    }
    if (!matchingPass.contentFingerprint) {
      return false;
    }
    if (
      this.#lastVerifiedFingerprint &&
      matchingPass.contentFingerprint !== this.#lastVerifiedFingerprint
    ) {
      return false;
    }
    const liveInspection = inspectWorkspaceContentFingerprint(
      this.#workspaceRoot,
    );
    if (liveInspection.status !== "available") {
      return false;
    }
    return liveInspection.fingerprint === matchingPass.contentFingerprint;
  }

  public recordStructuredVerificationEvents(
    events: readonly StructuredVerificationEventInputV1[],
    contentFingerprint?: string,
  ): void {
    const allPassed =
      events.length > 0 &&
      events.every(
        (ev) =>
          ev.status === "passed" ||
          (ev.status === "skipped" &&
            (ev.reason === "already_passed_at_current_revision" ||
              ev.reason === "missing_script")),
      );
    this.recordToolResult({
      ...(contentFingerprint ? { contentFingerprint } : {}),
      status: allPassed ? "success" : "error",
      structuredEvents: events,
      toolName: "code.verify",
    });
  }

  public get state(): CodingVerificationReducerStateV1 {
    return this.#state;
  }

  public get workspaceRevision(): number {
    return this.#state.workspaceRevision;
  }

  public dirtyScreenshotOnlyPaths(): readonly string[] {
    return this.#workspaceRoot
      ? listDirtyScreenshotOnlyPaths(this.#workspaceRoot)
      : [];
  }

  public get hasSuccessfulEdit(): boolean {
    return this.evaluate().hasSuccessfulEdit;
  }

  public get hasPostEditVerification(): boolean {
    return this.evaluate().hasPostEditVerification;
  }

  public get hasUnresolvedFailure(): boolean {
    return this.evaluate().hasUnresolvedFailure;
  }

  public get latestEditSequence(): number | undefined {
    return this.#state.latestEditSequence;
  }

  public get latestEditTimestampMs(): number | undefined {
    return this.#state.latestEditTimestampMs;
  }

  public get latestVerificationSequence(): number | undefined {
    return this.#state.latestVerificationSequence;
  }

  public get latestVerificationTimestampMs(): number | undefined {
    return this.#state.latestVerificationTimestampMs;
  }

  public evaluate(promptOverride?: string): CodingVerificationEvaluationV1 {
    const prompt = promptOverride ?? this.#prompt;
    const evaluation = chatRuntime.evaluateCodingVerificationStateV1(
      this.#state,
      prompt ? { prompt } : undefined,
    );
    if (!this.#workspaceRoot || !evaluation.hasSuccessfulEdit) {
      return {
        ...evaluation,
        verificationProofStatus: "not_applicable",
      };
    }
    if (!evaluation.hasPostEditVerification) {
      return evaluation;
    }
    if (!this.#lastVerifiedFingerprint) {
      const detail =
        this.#lastVerifiedFingerprintUnavailableReason ??
        "workspace content fingerprint was not recorded with the last passing verification";
      return {
        ...evaluation,
        hasPostEditVerification: false,
        missingSummary:
          evaluation.missingSummary ??
          `workspace content proof unavailable (${detail}); run verification within a fingerprintable workspace or mark the result explicitly unverified`,
        verificationProofDetail: detail,
        verificationProofStatus: "unavailable",
      };
    }
    const liveInspection = inspectWorkspaceContentFingerprint(
      this.#workspaceRoot,
    );
    if (liveInspection.status !== "available") {
      return {
        ...evaluation,
        hasPostEditVerification: false,
        missingSummary:
          evaluation.missingSummary ??
          `workspace content proof became unavailable (${liveInspection.detail}); re-run verification or mark the result explicitly unverified`,
        verificationProofDetail: liveInspection.detail,
        verificationProofStatus: "unavailable",
      };
    }
    if (liveInspection.fingerprint !== this.#lastVerifiedFingerprint) {
      const detail =
        "workspace content changed since the last passing verification";
      return {
        ...evaluation,
        hasPostEditVerification: false,
        missingSummary: evaluation.missingSummary ?? detail,
        verificationProofDetail: detail,
        verificationProofStatus: "changed",
      };
    }
    const allPassesBoundToLiveFp =
      evaluation.passedChecksAtCurrentRevision.length > 0 &&
      evaluation.passedChecksAtCurrentRevision.every(
        (entry) => entry.contentFingerprint === liveInspection.fingerprint,
      );
    if (!allPassesBoundToLiveFp) {
      const detail =
        "one or more passing checks do not match the current workspace content fingerprint";
      return {
        ...evaluation,
        hasPostEditVerification: false,
        missingSummary: evaluation.missingSummary ?? detail,
        verificationProofDetail: detail,
        verificationProofStatus: "changed",
      };
    }
    return {
      ...evaluation,
      verificationProofStatus: "available",
    };
  }

  public recordToolResult(input: CodingToolResultInputV1): void {
    let structuredEvents = input.structuredEvents;
    if (input.toolName === "code.verify" && structuredEvents) {
      const fresh = structuredEvents.filter(
        (ev) => !this.#recordedExecutionIds.has(ev.executionId),
      );
      if (fresh.length === 0) {
        // Duplicate callback: never recreate old proof, but DO allow a newer
        // post-tool content fingerprint to invalidate stale passes if the
        // workspace changed after the inner runner recorded the event.
        if (
          input.contentFingerprint &&
          this.#lastVerifiedFingerprint &&
          input.contentFingerprint !== this.#lastVerifiedFingerprint
        ) {
          this.#state = chatRuntime.reduceCodingVerificationToolEventV1(
            this.#state,
            {
              contentFingerprint: input.contentFingerprint,
              status: "error",
              toolName: "code.verify",
            },
          );
          this.#syncVerifiedFingerprintFromState();
        } else if (
          this.#workspaceRoot &&
          input.contentFingerprint === undefined &&
          this.#pendingUnavailableFingerprintDetail !== undefined
        ) {
          this.#lastVerifiedFingerprint = undefined;
          this.#lastVerifiedFingerprintUnavailableReason =
            this.#pendingUnavailableFingerprintDetail;
          this.#pendingUnavailableFingerprintDetail = undefined;
        }
        return;
      }
      for (const ev of fresh) {
        this.#recordedExecutionIds.add(ev.executionId);
      }
      structuredEvents = fresh;
    }
    const timestampMs = this.#now().getTime();
    const prevVerifySeq = this.#state.latestVerificationSequence;
    const prevEditSeq = this.#state.latestEditSequence;
    const isEdit = CODING_EDIT_TOOL_NAMES.includes(input.toolName);
    const isVerify = CODING_VERIFICATION_TOOL_NAMES.includes(input.toolName);
    const unavailableDetail = this.#pendingUnavailableFingerprintDetail;
    this.#pendingUnavailableFingerprintDetail = undefined;
    this.#state = chatRuntime.reduceCodingVerificationToolEventV1(this.#state, {
      ...(input.argumentsJson ? { argumentsJson: input.argumentsJson } : {}),
      ...(input.argumentsValue
        ? { argumentsValue: input.argumentsValue as Record<string, unknown> }
        : {}),
      ...(input.contentFingerprint
        ? { contentFingerprint: input.contentFingerprint }
        : {}),
      ...(input.output !== undefined ? { output: input.output } : {}),
      status: input.status,
      ...(structuredEvents ? { structuredEvents } : {}),
      timestampMs,
      toolName: input.toolName,
    });
    if (input.toolName === "code.verify" && structuredEvents) {
      const hasNonPassed = structuredEvents.some(
        (ev) =>
          ev.status !== "passed" &&
          !(
            ev.status === "skipped" &&
            (ev.reason === "already_passed_at_current_revision" ||
              ev.reason === "missing_script")
          ),
      );
      if (hasNonPassed) {
        this.#lastVerifiedFingerprint = undefined;
        this.#lastVerifiedFingerprintUnavailableReason =
          "structured verification did not pass cleanly";
      } else if (this.#state.lastVerifiedContentFingerprint) {
        this.#lastVerifiedFingerprint =
          this.#state.lastVerifiedContentFingerprint;
        this.#lastVerifiedFingerprintUnavailableReason = undefined;
      } else {
        this.#lastVerifiedFingerprint = undefined;
        this.#lastVerifiedFingerprintUnavailableReason =
          unavailableDetail ??
          "structured verification passes did not share a single verified workspace fingerprint";
      }
      return;
    }
    const editAdvanced = this.#state.latestEditSequence !== prevEditSeq;
    const verifyAdvanced =
      this.#state.latestVerificationSequence !== prevVerifySeq;
    if ((input.status === "success" && isEdit) || editAdvanced) {
      this.#lastVerifiedFingerprint = undefined;
      this.#lastVerifiedFingerprintUnavailableReason = undefined;
    }
    if (
      isVerify &&
      verifyAdvanced &&
      this.#state.latestVerificationStatus === "passed"
    ) {
      if (input.contentFingerprint) {
        this.#lastVerifiedFingerprint = input.contentFingerprint;
        this.#lastVerifiedFingerprintUnavailableReason = undefined;
      } else {
        this.#lastVerifiedFingerprint = undefined;
        this.#lastVerifiedFingerprintUnavailableReason =
          unavailableDetail ??
          "workspace content fingerprint was unavailable when verification passed";
      }
    } else if (
      isVerify &&
      verifyAdvanced &&
      this.#state.latestVerificationStatus === "failed"
    ) {
      this.#lastVerifiedFingerprint = undefined;
      this.#lastVerifiedFingerprintUnavailableReason = undefined;
    }
  }

  public recordPostToolUse(context: PostToolUseHookContextV1): void {
    const shouldFingerprint =
      this.#workspaceRoot !== undefined &&
      (CODING_EDIT_TOOL_NAMES.includes(context.toolName) ||
        CODING_VERIFICATION_TOOL_NAMES.includes(context.toolName));
    const inspection =
      shouldFingerprint && this.#workspaceRoot
        ? inspectWorkspaceContentFingerprint(this.#workspaceRoot)
        : undefined;
    const contentFingerprint =
      inspection?.status === "available" ? inspection.fingerprint : undefined;
    this.#pendingUnavailableFingerprintDetail =
      inspection?.status === "unavailable" ? inspection.detail : undefined;
    this.recordToolResult({
      ...(context.argumentsValue
        ? { argumentsValue: context.argumentsValue }
        : {}),
      ...(contentFingerprint ? { contentFingerprint } : {}),
      output: context.result.content,
      status: context.status,
      ...(context.result.verificationEvents
        ? { structuredEvents: context.result.verificationEvents }
        : {}),
      toolName: context.toolName,
    });
    if (
      context.status === "success" &&
      CODING_EDIT_TOOL_NAMES.includes(context.toolName)
    ) {
      const args = context.argumentsValue as
        Record<string, unknown> | undefined;
      for (const key of ["path", "file", "file_path", "from", "to"] as const) {
        const val = args?.[key];
        if (typeof val === "string" && val.trim().length > 0) {
          this.#modifiedFiles.add(val.trim().replace(/\\/gu, "/"));
        }
      }
      const patchText =
        typeof args?.["patch"] === "string"
          ? args["patch"]
          : typeof args?.["diff"] === "string"
            ? args["diff"]
            : undefined;
      if (patchText) {
        for (const match of patchText.matchAll(
          /^(?:\+\+\+ b\/|\*\*\* (?:Update|Add) File: )(.+)$/gmu,
        )) {
          const patchedPath = match[1]?.trim().replace(/\\/gu, "/");
          if (patchedPath && patchedPath !== "/dev/null") {
            this.#modifiedFiles.add(patchedPath);
          }
        }
      }
      const targetPath =
        typeof args?.["path"] === "string"
          ? args["path"]
          : typeof args?.["file_path"] === "string"
            ? args["file_path"]
            : undefined;
      const editEntries = Array.isArray(args?.["edits"])
        ? (args["edits"] as readonly unknown[]).filter(
            (entry): entry is Record<string, unknown> =>
              Boolean(entry) &&
              typeof entry === "object" &&
              !Array.isArray(entry),
          )
        : [];
      const multiEditDiff =
        targetPath && editEntries.length > 0
          ? [
              `+++ b/${targetPath}`,
              ...editEntries.flatMap((entry) =>
                typeof entry["new_string"] === "string"
                  ? [
                      "@@ -1,1 +1,1 @@",
                      ...String(entry["old_string"] ?? "")
                        .split(/\r?\n/u)
                        .map((line) => `-${line}`),
                      ...entry["new_string"]
                        .split(/\r?\n/u)
                        .map((line) => `+${line}`),
                    ]
                  : [],
              ),
            ].join("\n")
          : undefined;
      const syntheticDiff =
        patchText ??
        (multiEditDiff && multiEditDiff.includes("@@ -1,1 +1,1 @@")
          ? multiEditDiff
          : undefined) ??
        (targetPath && typeof args?.["new_string"] === "string"
          ? [
              `+++ b/${targetPath}`,
              "@@ -1,1 +1,1 @@",
              ...String(args["old_string"] ?? "")
                .split(/\r?\n/u)
                .map((line) => `-${line}`),
              ...args["new_string"].split(/\r?\n/u).map((line) => `+${line}`),
            ].join("\n")
          : targetPath && typeof args?.["content"] === "string"
            ? [
                `+++ b/${targetPath}`,
                "@@ -0,0 +1,1 @@",
                ...args["content"].split(/\r?\n/u).map((line) => `+${line}`),
              ].join("\n")
            : undefined);
      if (syntheticDiff) {
        const report =
          chatRuntime.detectSuspiciousTestWeakeningV1(syntheticDiff);
        if (report.suspicious) {
          for (const finding of report.findings) {
            if (finding.file) this.#rememberTestBaseline(finding.file);
          }
          this.#testWeakeningWarnings = [
            ...this.#testWeakeningWarnings,
            ...report.findings,
          ].slice(-25);
        }
      }
    }
  }

  /**
   * Rebuilds reducer state from durable `ChatLoopEventV1` ledger events so
   * resumed runs and route switches carry forward unresolved check requirements
   * and failure evidence cleanly.
   */
  public hydrateFromLedgerEvents(
    events: readonly ChatLoopEventV1[],
    promptOverride?: string,
  ): void {
    const prompt = promptOverride ?? this.#prompt;
    this.#state = chatRuntime.reduceCodingVerificationLedgerEventsV1(events, {
      ...(prompt ? { prompt } : {}),
    });
    this.#syncVerifiedFingerprintFromState();
  }

  /**
   * Restores a previously captured reducer state snapshot (e.g. across a
   * desktop resume or route switch).
   */
  public restoreState(state: CodingVerificationReducerStateV1): void {
    this.#state = state;
    this.#syncVerifiedFingerprintFromState();
  }

  #syncVerifiedFingerprintFromState(): void {
    const verifiedAfterLastEdit =
      this.#state.latestVerificationStatus === "passed" &&
      this.#state.latestVerificationSequence !== undefined &&
      (this.#state.latestEditSequence === undefined ||
        this.#state.latestVerificationSequence >
          this.#state.latestEditSequence);
    const stateFp = this.#state.lastVerifiedContentFingerprint;
    const currentPasses = this.#state.passesAtCurrentRevision.filter(
      (pass) => pass.revision === this.#state.workspaceRevision,
    );
    const allPassesMatchStateFp =
      stateFp !== undefined &&
      currentPasses.length > 0 &&
      currentPasses.every((pass) => pass.contentFingerprint === stateFp);
    if (verifiedAfterLastEdit && stateFp && allPassesMatchStateFp) {
      this.#lastVerifiedFingerprint = stateFp;
      this.#lastVerifiedFingerprintUnavailableReason = undefined;
    } else if (verifiedAfterLastEdit) {
      this.#lastVerifiedFingerprint = undefined;
      this.#lastVerifiedFingerprintUnavailableReason = stateFp
        ? "restored passing checks do not all match the recorded workspace content fingerprint"
        : "workspace content fingerprint was not recorded with the last passing verification";
    } else {
      this.#lastVerifiedFingerprint = undefined;
      this.#lastVerifiedFingerprintUnavailableReason = undefined;
    }
  }

  public asPostToolUseHook(): PostToolUseHookV1 {
    return (context) => {
      this.recordPostToolUse(context);
    };
  }

  public snapshot(
    promptOverride?: string,
    options?: {
      readonly blockedByApproval?: boolean;
      readonly blockedByEnvironment?: boolean;
      readonly stoppedByUser?: boolean;
    },
  ): CodingVerificationSnapshotV1 {
    const evaluation = this.evaluate(promptOverride);
    const lastFailedReason =
      evaluation.failureSummary ?? this.#state.lastFailedVerificationReason;
    const completionState = chatRuntime.resolveCodingCompletionStateV1({
      ...(options?.blockedByApproval !== undefined
        ? { blockedByApproval: options.blockedByApproval }
        : {}),
      ...(options?.blockedByEnvironment !== undefined
        ? { blockedByEnvironment: options.blockedByEnvironment }
        : {}),
      evaluation,
      ...(options?.stoppedByUser !== undefined
        ? { stoppedByUser: options.stoppedByUser }
        : {}),
    });
    return {
      ambiguousChecksAtCurrentRevision:
        evaluation.ambiguousChecksAtCurrentRevision,
      completionState,
      guidanceVersion: CODING_GUIDANCE_VERSION,
      hasPostEditVerification: evaluation.hasPostEditVerification,
      hasSuccessfulEdit: evaluation.hasSuccessfulEdit,
      hasUnresolvedFailure: evaluation.hasUnresolvedFailure,
      ...(lastFailedReason !== undefined
        ? { lastFailedVerificationReason: lastFailedReason }
        : {}),
      ...(this.#state.latestEditSequence !== undefined
        ? { latestEditSequence: this.#state.latestEditSequence }
        : {}),
      ...(this.#state.latestEditTimestampMs !== undefined
        ? { latestEditTimestampMs: this.#state.latestEditTimestampMs }
        : {}),
      ...(this.#state.latestEditToolName !== undefined
        ? { latestEditToolName: this.#state.latestEditToolName }
        : {}),
      ...(this.#state.latestVerificationSequence !== undefined
        ? { latestVerificationSequence: this.#state.latestVerificationSequence }
        : {}),
      ...(this.#state.latestVerificationStatus !== undefined
        ? { latestVerificationStatus: this.#state.latestVerificationStatus }
        : {}),
      ...(this.#state.latestVerificationTimestampMs !== undefined
        ? {
            latestVerificationTimestampMs:
              this.#state.latestVerificationTimestampMs,
          }
        : {}),
      ...(this.#state.latestVerificationToolName !== undefined
        ? { latestVerificationToolName: this.#state.latestVerificationToolName }
        : {}),
      missingRequiredChecks: evaluation.missingRequiredChecks,
      passedChecksAtCurrentRevision: evaluation.passedChecksAtCurrentRevision,
      reducerState: this.#state,
      requiredChecks: evaluation.requiredChecks,
      successfulEditCount: this.#state.successfulEditCount,
      testWeakeningWarnings: this.#standingWeakeningWarnings(),
      unresolvedFailures: evaluation.unresolvedFailures,
      ...(evaluation.verificationProofDetail !== undefined
        ? { verificationProofDetail: evaluation.verificationProofDetail }
        : {}),
      verificationProofStatus:
        evaluation.verificationProofStatus ?? "not_applicable",
      workspaceRevision: evaluation.workspaceRevision,
    };
  }

  /**
   * Each edit is judged alone as it happens, so moving an assertion in two
   * steps first looks like deleting it. Before reporting, compare the finished
   * file with the committed one and keep only what is still true of it.
   */
  #standingWeakeningWarnings(): readonly TestWeakeningFindingV1[] {
    const root = this.#workspaceRoot;
    if (!root || this.#testWeakeningWarnings.length === 0) {
      return [...this.#testWeakeningWarnings];
    }
    const verdicts = new Map<string, ReadonlySet<string> | undefined>();
    const standing = (file: string): ReadonlySet<string> | undefined => {
      if (!verdicts.has(file)) {
        verdicts.set(file, this.#weakeningStillPresent(root, file));
      }
      return verdicts.get(file);
    };
    return this.#testWeakeningWarnings.filter((finding) => {
      if (!finding.file) return true;
      const kinds = standing(finding.file);
      // Unknown (no Git history, unreadable file): keep the warning.
      return kinds === undefined || kinds.has(finding.kind);
    });
  }

  #weakeningStillPresent(
    root: string,
    file: string,
  ): ReadonlySet<string> | undefined {
    const baseline = this.#testBaselines.get(file);
    if (baseline === undefined) return undefined;
    let current: string;
    try {
      const rootReal = realpathSync(root);
      const path = resolve(rootReal, file);
      if (!isInsideRoot(rootReal, path)) return undefined;
      current = existsSync(path) ? readFileSync(path, "utf8") : "";
    } catch {
      return undefined;
    }
    // The whole old file removed and the whole new one added: per-file totals
    // decide deletions, and lines already in the baseline are not new.
    const before = new Set(baseline.split(/\r?\n/u).map((line) => line.trim()));
    const report = chatRuntime.detectSuspiciousTestWeakeningV1(
      [
        `+++ b/${file}`,
        "@@ -1,1 +1,1 @@",
        ...baseline.split(/\r?\n/u).map((line) => `-${line}`),
        ...current.split(/\r?\n/u).map((line) => `+${line}`),
      ].join("\n"),
    );
    return new Set(
      report.findings
        .filter(
          (finding) =>
            finding.kind === "deleted_assertion" ||
            !before.has(finding.excerpt),
        )
        .map((finding) => finding.kind),
    );
  }

  #rememberTestBaseline(file: string): void {
    if (!this.#workspaceRoot || this.#testBaselines.has(file)) return;
    let baseline: string | undefined;
    try {
      baseline = execFileSync("git", ["show", `HEAD:./${file}`], {
        cwd: this.#workspaceRoot,
        encoding: "utf8",
        maxBuffer: 4 * 1024 * 1024,
        stdio: ["ignore", "pipe", "ignore"],
      });
    } catch {
      baseline = undefined;
    }
    this.#testBaselines.set(file, baseline);
  }

  public reset(): void {
    this.#state = chatRuntime.createCodingVerificationStateV1(
      this.#prompt ? { prompt: this.#prompt } : undefined,
    );
    this.#lastVerifiedFingerprint = undefined;
    this.#lastVerifiedFingerprintUnavailableReason = undefined;
    this.#pendingUnavailableFingerprintDetail = undefined;
    this.#recordedExecutionIds.clear();
    this.#testWeakeningWarnings = [];
  }
}

export type CodingScorecardOutcomeKindV1 =
  "verified_pass" | "verified_failure" | "unverified";

/**
 * Single authoritative mapping from coding verification reducer state + stop
 * hook status to model scorecard outcome. Unverified or false-green completions
 * can never be classified as `verified_pass`.
 */
export function classifyCodingScorecardOutcomeV1(input: {
  readonly evaluation?: Pick<
    CodingVerificationEvaluationV1,
    | "ambiguousChecksAtCurrentRevision"
    | "hasPostEditVerification"
    | "hasSuccessfulEdit"
    | "hasUnresolvedFailure"
    | "missingRequiredChecks"
  >;
  readonly verificationStatus?: string;
}): CodingScorecardOutcomeKindV1 {
  if (
    input.evaluation?.hasUnresolvedFailure === true ||
    input.verificationStatus === "failed_verification"
  ) {
    return "verified_failure";
  }
  if (input.verificationStatus !== undefined) {
    return "unverified";
  }
  if (
    input.evaluation?.hasSuccessfulEdit === true &&
    input.evaluation.hasPostEditVerification === true &&
    input.evaluation.hasUnresolvedFailure === false &&
    input.evaluation.missingRequiredChecks.length === 0 &&
    (input.evaluation.ambiguousChecksAtCurrentRevision?.length ?? 0) === 0
  ) {
    return "verified_pass";
  }
  return "unverified";
}

export interface CreateCodingStopHookOptionsV1 {
  /** Override automatic prompt/mode zero-diff detection. */
  readonly allowZeroDiff?: boolean;
  readonly chatMode?: CodingChatModeV1;
  /** Maximum continuation retries before marking the run incomplete (default: 2). */
  readonly maxContinuations?: number;
  readonly prompt: string;
  readonly tracker: CodingVerificationTracker;
}

/**
 * Creates a Stop hook enforcing "no false done" for coding tasks on top of the
 * single shared verification reducer:
 * - Zero-diff / ask / plan / read-only tasks are allowed immediately when no edits happened.
 * - Coding tasks with no successful edit request continuation, then mark incomplete.
 * - Coding tasks with edits must satisfy all required checks at the current
 *   workspace revision with zero unresolved failures (and non-verification shell
 *   probes like `git status` never count).
 * - Coding tasks with edits and passing verification at the current revision are allowed.
 */
export function createCodingStopHook(
  options: CreateCodingStopHookOptionsV1,
): StopHookV1 {
  const chatMode = options.chatMode ?? "build";
  const zeroDiffAllowed =
    options.allowZeroDiff ?? isZeroDiffAllowedPrompt(options.prompt, chatMode);
  const attemptsByRunId = new Map<string, number>();

  return (context: StopHookContextV1): StopHookDecisionV1 => {
    const evaluation = options.tracker.evaluate(options.prompt);
    if (zeroDiffAllowed && !evaluation.hasSuccessfulEdit) {
      return { action: "allow" };
    }

    const continuationsUsed =
      context.stopHookContinuations ?? attemptsByRunId.get(context.runId) ?? 0;
    const maxContinuations = resolveMaxContinuations(
      options.maxContinuations,
      context.maxStopHookContinuations,
    );

    if (evaluation.hasSuccessfulEdit && evaluation.hasPostEditVerification) {
      if (continuationsUsed === 0 && maxContinuations > 0) {
        const changedPaths = options.tracker.modifiedFiles();
        if (changedPaths.length > 0) {
          const verifiedChecks = evaluation.passedChecksAtCurrentRevision.map(
            (pass) => pass.check,
          );
          const acceptance = chatRuntime.evaluateTaskAcceptanceCompletenessV1({
            changedPaths,
            prompt: options.prompt,
            verifiedChecks,
          });
          const missingUi = acceptance.items.some(
            (item) => item.category === "ui" && item.status === "missing",
          );
          if (missingUi) {
            if (context.stopHookContinuations === undefined) {
              attemptsByRunId.set(context.runId, continuationsUsed + 1);
            }
            return {
              action: "continue",
              reason:
                "All checks passed, but the request mentions user-facing UI behaviour and only non-UI files were modified. Confirm whether the requested UI control/view is wired, add it and re-verify if needed, or state clearly why no UI edit was required.",
            };
          }
        }
      }
      if (
        continuationsUsed === 0 &&
        maxContinuations > 0 &&
        COMMIT_OR_CLEAN_TREE_PROMPT_RE.test(options.prompt)
      ) {
        const shotStatus =
          options.tracker.describeWorkingTreeScreenshotStatus();
        if (
          shotStatus.newlyDirtyScreenshots.length > 0 ||
          shotStatus.preExistingScreenshots.length > 0
        ) {
          if (context.stopHookContinuations === undefined) {
            attemptsByRunId.set(context.runId, continuationsUsed + 1);
          }
          const formatList = (items: readonly string[]) =>
            items.length > 8
              ? `${items.slice(0, 8).join(", ")} (+${items.length - 8} more)`
              : items.join(", ");
          const parts: string[] = [];
          if (shotStatus.newlyDirtyScreenshots.length > 0) {
            parts.push(
              `regenerated screenshot file(s) remain uncommitted: ${formatList(shotStatus.newlyDirtyScreenshots)}. Inspect them and decide whether to keep, commit, or restore only unintended generated changes.`,
            );
          }
          if (shotStatus.preExistingScreenshots.length > 0) {
            parts.push(
              `pre-existing owner-modified screenshot file(s) remain untouched: ${formatList(shotStatus.preExistingScreenshots)}. Do not overwrite, reset, or discard them without explicit instruction.`,
            );
          }
          return {
            action: "continue",
            reason: `All required checks passed, but ${parts.join(" Also, ")}`,
          };
        }
      }
      return { action: "allow" };
    }

    const exhausted = continuationsUsed >= maxContinuations;

    if (!evaluation.hasSuccessfulEdit) {
      if (exhausted) {
        return {
          action: "incomplete",
          reason:
            "no files were changed. The model stopped without making the edit, even after being asked again. Try again, or choose a stronger model for coding: small local models often cannot use the code tools reliably.",
          verificationStatus: "incomplete",
        };
      }
      if (context.stopHookContinuations === undefined) {
        attemptsByRunId.set(context.runId, continuationsUsed + 1);
      }
      return {
        action: "continue",
        reason:
          "No workspace file edits succeeded for this coding task. Make the required changes using code.replace, code.edit, code.move, or code.delete, then run tests or diagnostics before finishing.",
        verificationStatus: "incomplete",
      };
    }

    const failureDetail = evaluation.failureSummary
      ? ` (${evaluation.failureSummary})`
      : "";
    const needsFullE2eGuidance =
      !evaluation.hasUnresolvedFailure &&
      evaluation.missingRequiredChecks.includes("e2e") &&
      evaluation.requiredFullChecks.includes("e2e")
        ? " Run the full unfiltered E2E suite (e.g. `pnpm test:e2e` or `npx playwright test` without a file, grep, or single-project filter) before finishing."
        : "";
    const needsAmbiguousGuidance =
      !evaluation.hasUnresolvedFailure &&
      evaluation.ambiguousChecksAtCurrentRevision.length > 0
        ? " Do not combine checks with `||`, `;`, background `&`, or un-`pipefail`ed pipes, and do not rely on discovery (`--list`/`--help`/`--collect-only`), zero-test, or skipped-only commands; run each required check separately."
        : "";
    if (exhausted) {
      return {
        action: "incomplete",
        reason: evaluation.hasUnresolvedFailure
          ? `Code edits were made, but post-edit verification did not pass${failureDetail}.`
          : evaluation.missingSummary
            ? `Code edits were made, but required checks (${evaluation.missingSummary}) did not pass after the last edit.`
            : "Code edits were made, but no check has passed since the last edit.",
        verificationStatus: "needs_verification",
      };
    }
    if (context.stopHookContinuations === undefined) {
      attemptsByRunId.set(context.runId, continuationsUsed + 1);
    }
    return {
      action: "continue",
      reason: evaluation.hasUnresolvedFailure
        ? `Code edits were made, but post-edit verification still has unresolved failures${failureDetail}. If your change caused it, or fixing it is part of the request, fix it and re-run the failing check(s) at the required scope until they pass. If it was already failing before your change and nobody asked for it to be fixed, leave that code alone and say plainly that it was failing before.`
        : evaluation.missingSummary
          ? `Code edits were made, but required checks (${evaluation.missingSummary}) have not passed after the latest edit (workspace revision ${evaluation.workspaceRevision}). Run the missing checks before finishing.${needsFullE2eGuidance}${needsAmbiguousGuidance}`
          : "Code edits were made, but no post-edit verification check passed after the latest edit. Non-verification shell commands like git status, `--list`/`--help` probes, and zero-test runs do not count; run code.test, code.diagnostics, or a verification code.run command before finishing.",
      verificationStatus: "needs_verification",
    };
  };
}

export interface AuthorisedMissingVerificationResultV1 {
  readonly evaluation: CodingVerificationEvaluationV1;
  readonly executedChecks: readonly {
    readonly check: CodingVerificationCheckKindV1;
    readonly command: string;
    readonly passed: boolean;
  }[];
}

type EcosystemPackageInfo = {
  readonly manager:
    | "bun"
    | "cargo"
    | "go"
    | "gradle"
    | "npm"
    | "pnpm"
    | "pytest"
    | "swift"
    | "yarn";
  readonly scripts: Readonly<Record<string, string>>;
};

function readWorkspacePackageScripts(
  workspaceRoot: string | undefined,
): EcosystemPackageInfo | undefined {
  if (!workspaceRoot) return undefined;
  const pkgPath = join(workspaceRoot, "package.json");
  if (existsSync(pkgPath)) {
    try {
      const parsed = JSON.parse(readFileSync(pkgPath, "utf8")) as {
        readonly packageManager?: unknown;
        readonly scripts?: unknown;
      };
      const scripts: Record<string, string> = {};
      if (parsed.scripts && typeof parsed.scripts === "object") {
        for (const [k, v] of Object.entries(parsed.scripts)) {
          if (typeof v === "string") scripts[k] = v;
        }
      }
      const pm =
        typeof parsed.packageManager === "string" ? parsed.packageManager : "";
      const manager: EcosystemPackageInfo["manager"] =
        existsSync(join(workspaceRoot, "pnpm-lock.yaml")) ||
        pm.startsWith("pnpm")
          ? "pnpm"
          : existsSync(join(workspaceRoot, "yarn.lock")) ||
              pm.startsWith("yarn")
            ? "yarn"
            : existsSync(join(workspaceRoot, "bun.lockb")) ||
                existsSync(join(workspaceRoot, "bun.lock")) ||
                pm.startsWith("bun")
              ? "bun"
              : "npm";
      return { manager, scripts };
    } catch {
      return undefined;
    }
  }
  if (existsSync(join(workspaceRoot, "Cargo.toml"))) {
    return { manager: "cargo", scripts: {} };
  }
  if (existsSync(join(workspaceRoot, "go.mod"))) {
    return { manager: "go", scripts: {} };
  }
  if (
    existsSync(join(workspaceRoot, "pyproject.toml")) ||
    existsSync(join(workspaceRoot, "pytest.ini"))
  ) {
    return { manager: "pytest", scripts: {} };
  }
  if (
    existsSync(join(workspaceRoot, "gradlew")) ||
    existsSync(join(workspaceRoot, "build.gradle")) ||
    existsSync(join(workspaceRoot, "build.gradle.kts"))
  ) {
    return { manager: "gradle", scripts: {} };
  }
  if (existsSync(join(workspaceRoot, "Package.swift"))) {
    return { manager: "swift", scripts: {} };
  }
  return undefined;
}

function resolveCanonicalCommandForCheck(
  check: CodingVerificationCheckKindV1,
  pkgInfo: EcosystemPackageInfo | undefined,
): string | undefined {
  if (!pkgInfo) return undefined;
  switch (pkgInfo.manager) {
    case "cargo":
      return check === "tests"
        ? "cargo test"
        : check === "build"
          ? "cargo build"
          : check === "typecheck"
            ? "cargo check"
            : check === "lint"
              ? "cargo clippy"
              : undefined;
    case "go":
      return check === "tests"
        ? "go test ./..."
        : check === "build"
          ? "go build ./..."
          : check === "typecheck" || check === "lint"
            ? "go vet ./..."
            : undefined;
    case "pytest":
      return check === "tests"
        ? "pytest"
        : check === "typecheck"
          ? "mypy ."
          : check === "lint"
            ? "ruff check ."
            : undefined;
    case "gradle":
      return check === "tests"
        ? "./gradlew test"
        : check === "build"
          ? "./gradlew build"
          : check === "lint" || check === "custom"
            ? "./gradlew check"
            : undefined;
    case "swift":
      return check === "tests"
        ? "swift test"
        : check === "build"
          ? "swift build"
          : undefined;
    default:
      break;
  }
  const prefix =
    pkgInfo.manager === "pnpm"
      ? "pnpm run"
      : pkgInfo.manager === "yarn"
        ? "yarn run"
        : pkgInfo.manager === "bun"
          ? "bun run"
          : "npm run";
  const candidatesByCheck: Record<
    CodingVerificationCheckKindV1,
    readonly string[]
  > = {
    build: ["build"],
    custom: ["check", "verify"],
    diagnostics: [],
    e2e: ["test:e2e", "e2e"],
    lint: ["lint", "format:check"],
    tests: ["test"],
    typecheck: ["typecheck", "check-types", "type-check"],
  };
  for (const script of candidatesByCheck[check]) {
    if (Object.hasOwn(pkgInfo.scripts, script)) {
      if (script === "test") return `${pkgInfo.manager} test`;
      return `${prefix} ${script}`;
    }
  }
  return undefined;
}

const VERIFY_GATE_ORDER: readonly VerifyGateNameV1[] = [
  "typecheck",
  "lint",
  "unit",
  "build",
  "e2e",
];

const DEFAULT_GATE_TIMEOUT_MS: Readonly<Record<VerifyGateNameV1, number>> = {
  build: 300_000,
  e2e: 600_000,
  lint: 180_000,
  typecheck: 180_000,
  unit: 300_000,
};
const MAX_GATE_IDLE_MS = 180_000;
const VERIFY_DIAGNOSIS_RESERVE_MS = 90_000;
const MIN_GATE_BUDGET_MS = 15_000;
const SAFE_VERIFY_TARGET_RE = /^[A-Za-z0-9._/@:-]+$/u;

function validateVerifyTarget(
  workspaceRoot: string | undefined,
  rawTarget: string,
):
  | { readonly ok: true; readonly target: string }
  | { readonly ok: false; readonly reason: string } {
  const target = rawTarget.trim().replace(/\\/gu, "/");
  if (!target || target.length > 260) {
    return { ok: false, reason: "Verification target is empty or too long." };
  }
  if (
    isAbsolute(target) ||
    target.startsWith("-") ||
    target.includes("..") ||
    !SAFE_VERIFY_TARGET_RE.test(target)
  ) {
    return {
      ok: false,
      reason:
        "Verification target must be a safe workspace-relative path or test selector without shell characters or '..'.",
    };
  }
  if (workspaceRoot) {
    try {
      const rootReal = realpathSync(workspaceRoot);
      const candidate = resolve(rootReal, target);
      if (existsSync(candidate)) {
        const targetReal = realpathSync(candidate);
        if (!isInsideRoot(rootReal, targetReal)) {
          return {
            ok: false,
            reason: "Verification target escapes the workspace directory.",
          };
        }
      }
    } catch {
      return {
        ok: false,
        reason: "Could not verify target path inside the workspace.",
      };
    }
  }
  return { ok: true, target };
}

function readPackageDeps(
  workspaceRoot: string | undefined,
): ReadonlySet<string> {
  if (!workspaceRoot) return new Set();
  try {
    const parsed = JSON.parse(
      readFileSync(join(workspaceRoot, "package.json"), "utf8"),
    ) as {
      readonly dependencies?: Record<string, unknown>;
      readonly devDependencies?: Record<string, unknown>;
    };
    return new Set([
      ...Object.keys(parsed.dependencies ?? {}),
      ...Object.keys(parsed.devDependencies ?? {}),
    ]);
  } catch {
    return new Set();
  }
}

export interface CanonicalGatePlanItemV1 {
  readonly check: CodingVerificationCheckKindV1;
  readonly command?: string;
  readonly commandIdentity: string;
  readonly gate: VerifyGateNameV1;
  readonly missingReason?: string;
  readonly scope: CodingVerificationScopeV1;
}

/**
 * Resolves canonical, allowlist-validated verification commands for the
 * requested gates without trusting script bodies, CI files, or repo prose.
 */
export function resolveCanonicalVerificationPlanV1(input: {
  readonly gate?: VerifyGateNameV1;
  readonly gates?: readonly VerifyGateNameV1[];
  readonly mode: "gate" | "suite";
  readonly target?: string;
  readonly workspaceRoot?: string;
}): {
  readonly error?: string;
  readonly items: readonly CanonicalGatePlanItemV1[];
} {
  if (input.workspaceRoot && !existsSync(input.workspaceRoot)) {
    return { error: "Workspace directory does not exist.", items: [] };
  }
  if (input.target !== undefined && input.target.trim().length > 0) {
    if (
      input.mode !== "gate" ||
      (input.gate !== "unit" && input.gate !== "e2e")
    ) {
      return {
        error:
          "A verification target is supported only with mode='gate' and gate='unit' or gate='e2e'.",
        items: [],
      };
    }
  }
  const validatedTarget =
    input.target !== undefined && input.target.trim().length > 0
      ? validateVerifyTarget(input.workspaceRoot, input.target)
      : undefined;
  if (validatedTarget && !validatedTarget.ok) {
    return { error: validatedTarget.reason, items: [] };
  }
  const requestedGates: readonly VerifyGateNameV1[] =
    input.mode === "gate"
      ? input.gate
        ? [input.gate]
        : []
      : input.gates && input.gates.length > 0
        ? VERIFY_GATE_ORDER.filter((g) => input.gates!.includes(g))
        : VERIFY_GATE_ORDER;
  if (requestedGates.length === 0) {
    return { error: "Select a verification gate or suite.", items: [] };
  }

  const pkgInfo = readWorkspacePackageScripts(input.workspaceRoot);
  const deps = readPackageDeps(input.workspaceRoot);
  const items: CanonicalGatePlanItemV1[] = [];

  for (const gate of requestedGates) {
    const check = gateToCheckKind(gate);
    let command = resolveCanonicalCommandForCheck(check, pkgInfo);
    const scope: CodingVerificationScopeV1 = validatedTarget
      ? { kind: "targeted", target: validatedTarget.target }
      : { kind: "full" };

    if (validatedTarget && pkgInfo) {
      const target = validatedTarget.target;
      if (gate === "unit") {
        if (pkgInfo.manager === "pytest") {
          command = `pytest ${target}`;
        } else if (pkgInfo.manager === "go") {
          command = `go test ${target}`;
        } else if (pkgInfo.manager === "cargo") {
          command = `cargo test ${target}`;
        } else if (deps.has("vitest")) {
          command =
            pkgInfo.manager === "pnpm"
              ? `pnpm exec vitest run ${target}`
              : pkgInfo.manager === "yarn"
                ? `yarn vitest run ${target}`
                : pkgInfo.manager === "bun"
                  ? `bunx vitest run ${target}`
                  : `npx vitest run ${target}`;
        } else if (deps.has("jest")) {
          command =
            pkgInfo.manager === "pnpm"
              ? `pnpm exec jest ${target}`
              : `npx jest ${target}`;
        } else if (command) {
          command = `node --test ${target}`;
        }
      } else if (gate === "e2e") {
        if (deps.has("@playwright/test") || deps.has("playwright")) {
          command =
            pkgInfo.manager === "pnpm"
              ? `pnpm exec playwright test ${target}`
              : pkgInfo.manager === "yarn"
                ? `yarn playwright test ${target}`
                : `npx playwright test ${target}`;
        } else if (command) {
          command = `${command} -- ${target}`;
        }
      }
    }

    if (command) {
      const tokens = command.trim().split(/\s+/u);
      if (!validatedTarget && !isTrustedScopeVerifierTokens(tokens)) {
        items.push({
          check,
          commandIdentity: `${gate}:blocked_untrusted_command`,
          gate,
          missingReason: "resolved_command_not_allowlisted",
          scope,
        });
        continue;
      }
      if (
        validatedTarget &&
        !/^(?:pnpm|yarn|npx|bunx|pytest|go|cargo|node)\s+/u.test(command)
      ) {
        items.push({
          check,
          commandIdentity: `${gate}:blocked_untrusted_target_command`,
          gate,
          missingReason: "targeted_command_not_allowlisted",
          scope,
        });
        continue;
      }
      items.push({
        check,
        command,
        commandIdentity: `${pkgInfo?.manager ?? "unknown"}:${gate}:${scope.kind}`,
        gate,
        scope,
      });
    } else {
      items.push({
        check,
        commandIdentity: `${pkgInfo?.manager ?? "unknown"}:${gate}:missing`,
        gate,
        missingReason: "missing_script",
        scope,
      });
    }
  }
  return { items };
}

const USES_BUILD_OUTPUT_RE = /\b(?:build|dist|out|lib|\.next|tsc\s+-b)\b/iu;

/**
 * Typecheck, lint, unit and build do not depend on each other, so they run
 * together. The build waits when another script mentions build output, because
 * it could be reading files the build is replacing. E2E always runs last.
 */
export function groupVerificationGates(
  items: readonly CanonicalGatePlanItemV1[],
  workspaceRoot?: string,
): readonly (readonly CanonicalGatePlanItemV1[])[] {
  const scripts = readWorkspacePackageScripts(workspaceRoot)?.scripts;
  const readsBuildOutput =
    !scripts ||
    Object.entries(scripts).some(
      ([name, body]) =>
        /^(?:pre)?(?:test|unit|typecheck|type-check|check|lint)(?::|$)/iu.test(
          name,
        ) &&
        !/e2e/iu.test(name) &&
        USES_BUILD_OUTPUT_RE.test(body),
    );
  const together: CanonicalGatePlanItemV1[] = [];
  const after: (readonly CanonicalGatePlanItemV1[])[] = [];
  for (const item of items) {
    if (item.gate === "e2e" || (item.gate === "build" && readsBuildOutput)) {
      after.push([item]);
    } else {
      together.push(item);
    }
  }
  return together.length > 0 ? [together, ...after] : after;
}

function failedOnTime(result: StructuredCommandExecutionResultV1): boolean {
  if (result.denied || result.timeoutReason === "aborted") return false;
  return (
    result.timedOut ||
    (result.exitCode !== 0 &&
      /\btimed? ?out\b|\btimeout of \d+|exceeded timeout/iu.test(result.output))
  );
}

export interface RunStructuredVerificationResultV1 {
  readonly allPassed: boolean;
  readonly error?: string;
  readonly evaluation: CodingVerificationEvaluationV1;
  readonly events: readonly StructuredVerificationGateEventV1[];
  readonly guidanceVersion: typeof CODING_GUIDANCE_VERSION;
}

/**
 * Single trusted structured verification runner shared by both the `code.verify`
 * tool and automatic completion verification. Runs independent gates together
 * and e2e last, bounds wall and idle time against remaining run budget,
 * verifies before/after content fingerprints, rejects forged pass strings, and
 * records typed gate events.
 */
export async function runStructuredVerificationV1(input: {
  readonly executeCommand: (params: {
    /** Set to 2 when a gate that ran beside others is repeated on its own. */
    readonly attempt?: number;
    readonly command: string;
    readonly gate: VerifyGateNameV1;
    readonly idleTimeoutMs: number;
    /** Call when the command has begun, so the next gate can start too. */
    readonly onStarted?: () => void;
    readonly signal?: AbortSignal;
    readonly timeoutMs: number;
  }) => Promise<StructuredCommandExecutionResultV1>;
  readonly force?: boolean;
  readonly gate?: VerifyGateNameV1;
  readonly gates?: readonly VerifyGateNameV1[];
  readonly mode: "gate" | "suite";
  readonly prompt?: string;
  readonly remainingRunMs?: number;
  readonly signal?: AbortSignal;
  readonly target?: string;
  readonly tracker: CodingVerificationTracker;
  readonly workspaceRoot?: string;
}): Promise<RunStructuredVerificationResultV1> {
  const plan = resolveCanonicalVerificationPlanV1({
    ...(input.gate ? { gate: input.gate } : {}),
    ...(input.gates ? { gates: input.gates } : {}),
    mode: input.mode,
    ...(input.target ? { target: input.target } : {}),
    ...(input.workspaceRoot ? { workspaceRoot: input.workspaceRoot } : {}),
  });
  if (plan.error) {
    return {
      allPassed: false,
      error: plan.error,
      evaluation: input.tracker.evaluate(input.prompt),
      events: [],
      guidanceVersion: CODING_GUIDANCE_VERSION,
    };
  }

  const requiredSet = new Set<CodingVerificationCheckKindV1>(
    input.tracker.evaluate(input.prompt).requiredChecks,
  );
  const startedAt = Date.now();
  let buildFailed = false;
  let approvalDenied = false;
  const inspect = () =>
    input.workspaceRoot
      ? inspectWorkspaceContentFingerprint(input.workspaceRoot)
      : undefined;
  const eventFor = (
    item: CanonicalGatePlanItemV1,
    detail: Pick<
      StructuredVerificationGateEventV1,
      "fingerprintStatus" | "status"
    > &
      Partial<StructuredVerificationGateEventV1>,
  ): StructuredVerificationGateEventV1 => ({
    check: item.check,
    command: item.command ?? item.commandIdentity,
    commandIdentity: item.commandIdentity,
    contractVersion: STRUCTURED_VERIFICATION_EVENT_VERSION,
    elapsedMs: 0,
    executionId: `ver_${randomUUID()}`,
    gate: item.gate,
    promptGuidanceVersion: CODING_GUIDANCE_VERSION,
    scope: item.scope,
    workspaceRevision: input.tracker.workspaceRevision,
    ...detail,
  });
  const notRun = (
    item: CanonicalGatePlanItemV1,
    status: StructuredVerificationStatusV1,
    reason: string,
  ) => eventFor(item, { fingerprintStatus: "unavailable", reason, status });

  /** Settles a gate that must not or need not run, else gives its time limit. */
  const prepare = (
    item: CanonicalGatePlanItemV1,
  ):
    | { readonly event: StructuredVerificationGateEventV1 }
    | { readonly command: string; readonly timeoutMs: number } => {
    if (approvalDenied) {
      return { event: notRun(item, "blocked", "approval_denied") };
    }
    if (input.signal?.aborted) {
      return {
        event: {
          ...notRun(item, "cancelled", "cancelled_before_start"),
          timeoutReason: "aborted",
        },
      };
    }
    if (!item.command) {
      const explicitOrRequired =
        input.mode === "gate" || requiredSet.has(item.check);
      return {
        event: notRun(
          item,
          explicitOrRequired ? "blocked" : "skipped",
          item.missingReason ?? "missing_script",
        ),
      };
    }
    if (
      !input.force &&
      item.scope.kind === "full" &&
      input.tracker.hasVerifiedPassAtCurrentRevision(item.check, "full")
    ) {
      const reuse = inspect();
      if (!reuse || reuse.status === "available") {
        return {
          event: eventFor(item, {
            ...(reuse
              ? {
                  fingerprintAfter: reuse.fingerprint,
                  fingerprintBefore: reuse.fingerprint,
                }
              : {}),
            fingerprintStatus: "available",
            reason: "already_passed_at_current_revision",
            status: "skipped",
          }),
        };
      }
    }
    if (item.gate === "e2e" && buildFailed) {
      return { event: notRun(item, "blocked", "prerequisite_failed:build") };
    }
    const defaultTimeoutMs = DEFAULT_GATE_TIMEOUT_MS[item.gate];
    const availableMs =
      input.remainingRunMs !== undefined
        ? input.remainingRunMs -
          Math.max(0, Date.now() - startedAt) -
          VERIFY_DIAGNOSIS_RESERVE_MS
        : defaultTimeoutMs;
    if (
      input.remainingRunMs !== undefined &&
      availableMs < MIN_GATE_BUDGET_MS
    ) {
      return {
        event: notRun(item, "blocked", "insufficient_remaining_run_time"),
      };
    }
    return {
      command: item.command,
      timeoutMs: Math.min(
        defaultTimeoutMs,
        Math.max(MIN_GATE_BUDGET_MS, availableMs),
      ),
    };
  };

  const execute = async (
    item: CanonicalGatePlanItemV1,
    ready: { readonly command: string; readonly timeoutMs: number },
    options: {
      readonly attempt?: number;
      readonly onStarted?: () => void;
    } = {},
  ) => {
    const gateStartMs = Date.now();
    const result = await input.executeCommand({
      ...(options.attempt !== undefined ? { attempt: options.attempt } : {}),
      command: ready.command,
      gate: item.gate,
      idleTimeoutMs: Math.min(ready.timeoutMs, MAX_GATE_IDLE_MS),
      ...(options.onStarted ? { onStarted: options.onStarted } : {}),
      ...(input.signal ? { signal: input.signal } : {}),
      timeoutMs: ready.timeoutMs,
    });
    if (result.denied) approvalDenied = true;
    return {
      elapsedMs: result.elapsedMs ?? Math.max(0, Date.now() - gateStartMs),
      result,
    };
  };

  const settle = (
    item: CanonicalGatePlanItemV1,
    command: string,
    run: Awaited<ReturnType<typeof execute>>,
    beforeFp: WorkspaceFingerprintInspectionV1 | undefined,
    afterFp: WorkspaceFingerprintInspectionV1 | undefined,
  ): StructuredVerificationGateEventV1 => {
    const execResult = run.result;
    let fingerprintStatus: "available" | "changed_during_run" | "unavailable" =
      "unavailable";
    let changedPaths: readonly string[] = [];
    if (beforeFp?.status === "available" && afterFp?.status === "available") {
      fingerprintStatus =
        beforeFp.fingerprint === afterFp.fingerprint
          ? "available"
          : "changed_during_run";
      changedPaths = listFingerprintChanges(beforeFp, afterFp);
    }

    let status: StructuredVerificationStatusV1;
    let reason: string | undefined;

    if (input.signal?.aborted || execResult.timeoutReason === "aborted") {
      status = "cancelled";
      reason = "cancelled_during_execution";
    } else if (execResult.denied) {
      status = "blocked";
      reason = execResult.deniedReason ?? "approval_denied";
    } else if (execResult.timedOut) {
      status = "failed";
      reason = `timed_out:${execResult.timeoutReason ?? "wall"}`;
    } else if (execResult.exitCode !== 0) {
      status = "failed";
      reason = execResult.digest ?? `exit_code_${execResult.exitCode}`;
    } else if (execResult.maskedPipelineFailure) {
      status = "failed";
      reason = "masked_pipeline_failure";
    } else {
      const outputEval = chatRuntime.evaluateVerificationOutputV1(
        "code.verify",
        "success",
        execResult.output,
        { check: item.check, command },
      );
      if (!outputEval.passed) {
        status = "failed";
        reason = outputEval.failureReason ?? "output_did_not_establish_pass";
      } else if (fingerprintStatus === "changed_during_run") {
        status = "stale";
        reason = "workspace_changed_during_verification";
      } else if (fingerprintStatus !== "available") {
        status = "stale";
        reason =
          afterFp?.status === "unavailable"
            ? `fingerprint_unavailable:${afterFp.reason}`
            : beforeFp?.status === "unavailable"
              ? `fingerprint_unavailable:${beforeFp.reason}`
              : "fingerprint_unavailable";
      } else {
        status = "passed";
      }
    }

    if (item.gate === "build" && status !== "passed") {
      buildFailed = true;
    }

    return eventFor(item, {
      ...(changedPaths.length > 0 ? { changedPaths } : {}),
      command,
      ...(execResult.digest ? { digest: execResult.digest } : {}),
      elapsedMs: run.elapsedMs,
      exitCode: execResult.exitCode,
      ...(afterFp?.status === "available"
        ? { fingerprintAfter: afterFp.fingerprint }
        : {}),
      ...(beforeFp?.status === "available"
        ? { fingerprintBefore: beforeFp.fingerprint }
        : {}),
      fingerprintStatus,
      ...(execResult.outputBufferId
        ? { outputBufferId: execResult.outputBufferId }
        : {}),
      ...(reason ? { reason } : {}),
      ...(execResult.signal !== undefined ? { signal: execResult.signal } : {}),
      status,
      ...(execResult.timeoutReason !== undefined
        ? { timeoutReason: execResult.timeoutReason }
        : {}),
    });
  };

  /**
   * Runs one group. Each gate starts once the one before it has actually begun
   * (so approvals are still asked one at a time), which overlaps the running
   * time. An executor that never reports a start keeps the group serial.
   */
  const runGroup = async (
    items: readonly CanonicalGatePlanItemV1[],
  ): Promise<readonly StructuredVerificationGateEventV1[]> => {
    const settled = new Map<
      CanonicalGatePlanItemV1,
      StructuredVerificationGateEventV1
    >();
    const running: {
      readonly item: CanonicalGatePlanItemV1;
      readonly ready: { readonly command: string; readonly timeoutMs: number };
      readonly run: ReturnType<typeof execute>;
    }[] = [];
    let beforeFp: WorkspaceFingerprintInspectionV1 | undefined;
    for (const item of items) {
      const ready = prepare(item);
      if ("event" in ready) {
        settled.set(item, ready.event);
        continue;
      }
      if (running.length === 0) beforeFp = inspect();
      let markStarted: () => void = () => undefined;
      const started = new Promise<void>((resolveStarted) => {
        markStarted = resolveStarted;
      });
      const run = execute(item, ready, { onStarted: () => markStarted() });
      running.push({ item, ready, run });
      // A rejection is reported once, by the collection below.
      await Promise.race([
        started,
        run.then(
          () => undefined,
          () => undefined,
        ),
      ]);
    }
    const outcomes = await Promise.allSettled(running.map(({ run }) => run));
    let afterFp = running.length > 0 ? inspect() : undefined;
    for (const [index, { item, ready }] of running.entries()) {
      const outcome = outcomes[index]!;
      if (outcome.status === "rejected") throw outcome.reason;
      let run = outcome.value;
      let firstFp = beforeFp;
      if (
        running.length > 1 &&
        item.gate === "unit" &&
        !input.signal?.aborted &&
        failedOnTime(run.result)
      ) {
        // Tests sharing the machine with a build can miss their own time
        // limits. Only a run on its own can tell that apart from a real hang.
        const again = prepare(item);
        if (!("event" in again)) {
          firstFp = inspect();
          run = await execute(item, again, { attempt: 2 });
          afterFp = inspect();
        }
      }
      settled.set(item, settle(item, ready.command, run, firstFp, afterFp));
    }
    return items.map((item) => settled.get(item)!);
  };

  const events: StructuredVerificationGateEventV1[] = [];
  for (const group of groupVerificationGates(plan.items, input.workspaceRoot)) {
    events.push(...(await runGroup(group)));
  }

  const postRunInspection = input.workspaceRoot
    ? inspectWorkspaceContentFingerprint(input.workspaceRoot)
    : undefined;
  input.tracker.recordStructuredVerificationEvents(
    events,
    postRunInspection?.status === "available"
      ? postRunInspection.fingerprint
      : undefined,
  );
  const allPassed =
    events.length > 0 &&
    events.every(
      (ev) =>
        ev.status === "passed" ||
        (ev.status === "skipped" &&
          (ev.reason === "already_passed_at_current_revision" ||
            ev.reason === "missing_script")),
    );
  return {
    allPassed,
    evaluation: input.tracker.evaluate(input.prompt),
    events,
    guidanceVersion: CODING_GUIDANCE_VERSION,
  };
}

/**
 * Independently runs missing or ambiguous required checks in an authorised
 * workspace (sandbox or folder with standing approval), delegating to the
 * single shared `runStructuredVerificationV1` engine so explicit and automatic
 * verification never duplicate runs or diverge in proof rules.
 */
export async function runAuthorisedMissingVerificationV1(input: {
  /** True when this workspace can run several commands at once. */
  readonly canOverlap?: boolean;
  readonly evaluation: CodingVerificationEvaluationV1;
  readonly isAuthorisedToRun: boolean;
  readonly prompt?: string;
  readonly remainingRunMs?: number;
  readonly runCheckCommand: (
    command: string,
    options?: {
      readonly idleTimeoutMs?: number;
      readonly timeoutMs?: number;
    },
  ) => Promise<{
    readonly digest?: string;
    readonly exitCode?: number;
    readonly output: string;
    readonly signal?: NodeJS.Signals | null;
    readonly status: "error" | "success";
    readonly timedOut?: boolean;
    readonly timeoutReason?: "aborted" | "idle" | "wall" | null;
  }>;
  readonly signal?: AbortSignal;
  readonly tracker: CodingVerificationTracker;
  readonly workspaceRoot?: string;
}): Promise<AuthorisedMissingVerificationResultV1> {
  if (!input.isAuthorisedToRun || !input.evaluation.hasSuccessfulEdit) {
    return { evaluation: input.evaluation, executedChecks: [] };
  }
  const checksToVerify: CodingVerificationCheckKindV1[] = [];
  for (const check of input.evaluation.missingRequiredChecks) {
    if (!checksToVerify.includes(check)) checksToVerify.push(check);
  }
  for (const ambiguous of input.evaluation.ambiguousChecksAtCurrentRevision) {
    if (!checksToVerify.includes(ambiguous.check)) {
      checksToVerify.push(ambiguous.check);
    }
  }
  if (checksToVerify.length === 0) {
    return { evaluation: input.evaluation, executedChecks: [] };
  }

  const gatesToRun = checksToVerify
    .map(checkKindToGate)
    .filter((g): g is VerifyGateNameV1 => g !== undefined);
  if (gatesToRun.length === 0) {
    return { evaluation: input.evaluation, executedChecks: [] };
  }

  const structured = await runStructuredVerificationV1({
    executeCommand: async ({
      command,
      idleTimeoutMs,
      onStarted,
      timeoutMs,
    }) => {
      if (input.canOverlap) onStarted?.();
      const result = await input.runCheckCommand(command, {
        idleTimeoutMs,
        timeoutMs,
      });
      const exitMatch = /\bExit code (\d+)\./iu.exec(result.output);
      const exitCode =
        result.exitCode ??
        (exitMatch
          ? Number.parseInt(exitMatch[1]!, 10)
          : result.status === "success"
            ? 0
            : 1);
      const timedOut =
        result.timedOut ?? /^Stopped after /imu.test(result.output.trim());
      return {
        ...(result.digest ? { digest: result.digest } : {}),
        exitCode,
        output: result.output,
        ...(result.signal !== undefined ? { signal: result.signal } : {}),
        timedOut,
        timeoutReason:
          result.timeoutReason !== undefined
            ? result.timeoutReason
            : timedOut
              ? "wall"
              : null,
      };
    },
    force: false,
    gates: gatesToRun,
    mode: "suite",
    ...(input.prompt ? { prompt: input.prompt } : {}),
    ...(input.remainingRunMs !== undefined
      ? { remainingRunMs: input.remainingRunMs }
      : {}),
    ...(input.signal ? { signal: input.signal } : {}),
    tracker: input.tracker,
    ...(input.workspaceRoot ? { workspaceRoot: input.workspaceRoot } : {}),
  });

  const executedChecks = structured.events
    .filter((ev) => ev.status !== "skipped")
    .map((ev) => ({
      check: ev.check,
      command: ev.command,
      passed: ev.status === "passed",
    }));

  return {
    evaluation: structured.evaluation,
    executedChecks,
  };
}

function resolveMaxContinuations(
  optionMax: number | undefined,
  contextMax: number | undefined,
): number {
  const normalizedOption =
    optionMax !== undefined && Number.isFinite(optionMax)
      ? Math.max(0, Math.floor(optionMax))
      : undefined;
  if (normalizedOption !== undefined && contextMax !== undefined) {
    return Math.min(normalizedOption, Math.max(0, Math.floor(contextMax)));
  }
  return (
    normalizedOption ??
    (contextMax !== undefined
      ? Math.max(0, Math.floor(contextMax))
      : DEFAULT_MAX_CODING_STOP_CONTINUATIONS)
  );
}

export interface WorkspaceFingerprintOptionsV1 {
  readonly maxBytes?: number;
  readonly maxFiles?: number;
}

/**
 * Pictures and reports a test run writes for people to look at. They are
 * results, not inputs, so rewriting them does not undo a pass. Baselines that
 * tests compare against (`*-snapshots/`, `__screenshots__/`,
 * `__image_snapshots__/`) are inputs and stay in the fingerprint.
 */
const TEST_RUN_OUTPUT_RE =
  /(?:^|\/)(?:tests?|e2e|__tests__|specs?|playwright)\/(?:.*\/)?(?:screenshots?|evidence)\/[^\0]*\.(?:png|jpe?g|webp)$|(?:^|\/)(?:test-results|playwright-report)\//iu;
const TEST_BASELINE_RE =
  /(?:-snapshots|__screenshots__|__image_snapshots__)\//iu;

export function isTestRunOutputPath(path: string): boolean {
  const normalised = path.replace(/\\/gu, "/");
  return (
    TEST_RUN_OUTPUT_RE.test(normalised) && !TEST_BASELINE_RE.test(normalised)
  );
}

/** Paths whose content differs between two inspections, most useful first. */
export function listFingerprintChanges(
  before: WorkspaceFingerprintInspectionV1,
  after: WorkspaceFingerprintInspectionV1,
  limit = 8,
): readonly string[] {
  if (before.status !== "available" || after.status !== "available") return [];
  const changed: string[] = [];
  for (const [path, digest] of after.entries) {
    if (before.entries.get(path) !== digest) changed.push(path);
  }
  for (const path of before.entries.keys()) {
    if (!after.entries.has(path)) changed.push(path);
  }
  return changed.sort().slice(0, limit);
}

const DEFAULT_FINGERPRINT_MAX_FILES = 250;
const DEFAULT_FINGERPRINT_MAX_BYTES = 16 * 1024 * 1024;

function isInsideRoot(rootReal: string, targetPath: string): boolean {
  const rel = relative(rootReal, targetPath);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/** A plain folder is read whole, so it has its own, larger, file limit. */
const PLAIN_FOLDER_MAX_FILES = 1_000;

/** Installed packages and caches; Git would normally be told to ignore them. */
const PLAIN_FOLDER_SKIPPED = new Set([
  ".cache",
  ".DS_Store",
  ".mypy_cache",
  ".next",
  ".pytest_cache",
  ".venv",
  "__pycache__",
  "coverage",
  "node_modules",
  "venv",
]);

function isInGitRepository(directory: string): boolean {
  for (let at = directory; ; at = dirname(at)) {
    if (existsSync(join(at, ".git"))) return true;
    if (dirname(at) === at) return false;
  }
}

/**
 * Every file of a folder that does not use Git, written as Git writes new
 * ones, or undefined when there are more than `maxFiles`. Links are listed but
 * never followed.
 */
function listPlainFolder(
  root: string,
  maxFiles: number,
): readonly string[] | undefined {
  const found: string[] = [];
  const waiting = [""];
  while (waiting.length > 0) {
    const parent = waiting.pop()!;
    for (const entry of readdirSync(join(root, parent), {
      withFileTypes: true,
    })) {
      if (PLAIN_FOLDER_SKIPPED.has(entry.name)) continue;
      const path = parent ? `${parent}/${entry.name}` : entry.name;
      if (entry.isDirectory()) waiting.push(path);
      else found.push(`?? ${path}`);
      if (found.length + waiting.length > maxFiles) return undefined;
    }
  }
  return found.sort();
}

export type WorkspaceFingerprintUnavailableReasonV1 =
  | "byte_limit_exceeded"
  | "diff_failed"
  | "file_limit_exceeded"
  | "file_unreadable"
  | "git_unavailable"
  | "root_unreadable"
  | "symlink_escape";

export type WorkspaceFingerprintInspectionV1 =
  | {
      /** Per-path content digests of every dirty or untracked file. */
      readonly entries: ReadonlyMap<string, string>;
      readonly fileCount: number;
      readonly fingerprint: string;
      readonly status: "available";
      readonly totalBytes: number;
    }
  | {
      readonly detail: string;
      readonly reason: WorkspaceFingerprintUnavailableReasonV1;
      readonly status: "unavailable";
    };

/**
 * Inspects a workspace and produces a bounded, symlink-safe SHA-256
 * fingerprint, explicitly distinguishing unavailable proof (limits, Git
 * failures, symlink escapes, unreadable files) from a valid fingerprint. A
 * folder that does not use Git is fingerprinted by the files in it.
 */
export function inspectWorkspaceContentFingerprint(
  workspaceRoot: string,
  options?: WorkspaceFingerprintOptionsV1,
): WorkspaceFingerprintInspectionV1 {
  let maxFiles = options?.maxFiles ?? DEFAULT_FINGERPRINT_MAX_FILES;
  const maxBytes = options?.maxBytes ?? DEFAULT_FINGERPRINT_MAX_BYTES;
  let rootReal: string;
  try {
    rootReal = realpathSync(workspaceRoot);
  } catch {
    return {
      detail: "workspace root could not be read",
      reason: "root_unreadable",
      status: "unavailable",
    };
  }

  const runGit = (args: readonly string[]): Buffer | undefined => {
    try {
      return execFileSync("git", args, {
        cwd: rootReal,
        maxBuffer: maxBytes,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch {
      return undefined;
    }
  };

  let statusBuf = runGit([
    "status",
    "--porcelain=v1",
    "-z",
    "-uall",
    "--no-renames",
  ]);
  // Most people's folders do not use Git. Their files are read instead, so a
  // check that passed there counts just the same.
  const plainFolder = !statusBuf && !isInGitRepository(rootReal);
  if (plainFolder) {
    maxFiles = options?.maxFiles ?? PLAIN_FOLDER_MAX_FILES;
    let files: readonly string[] | undefined;
    try {
      files = listPlainFolder(rootReal, maxFiles);
    } catch {
      return {
        detail: "folder could not be read",
        reason: "file_unreadable",
        status: "unavailable",
      };
    }
    if (!files) {
      return {
        detail: `folder has more than ${maxFiles} files`,
        reason: "file_limit_exceeded",
        status: "unavailable",
      };
    }
    statusBuf = Buffer.from(files.join("\0"), "utf8");
  }
  if (!statusBuf) {
    return {
      detail: "Git status failed",
      reason: "git_unavailable",
      status: "unavailable",
    };
  }

  let headText = "UNBORN";
  const headBuf = plainFolder
    ? undefined
    : runGit(["rev-parse", "--verify", "HEAD"]);
  if (headBuf) {
    headText = headBuf.toString("utf8").trim();
  }

  const hash = createHash("sha256");
  const allEntries = statusBuf
    .toString("utf8")
    .split("\0")
    .filter((entry) => entry.length >= 4);
  const entries = allEntries.filter(
    (entry) => !isTestRunOutputPath(entry.slice(3)),
  );
  hash.update(`v2\0HEAD:${headText}\0`);
  hash.update(entries.join("\0"));
  hash.update("\0");
  if (entries.length > maxFiles) {
    return {
      detail: `workspace has ${entries.length} dirty/untracked entries (limit ${maxFiles})`,
      reason: "file_limit_exceeded",
      status: "unavailable",
    };
  }

  // Tracked run outputs are left out of the diffs as well as the file list.
  const skipped = allEntries
    .map((entry) => entry.slice(3))
    .filter((path) => isTestRunOutputPath(path));
  const pathspec =
    skipped.length > 0
      ? ["--", ":/", ...skipped.map((path) => `:(top,exclude,literal)${path}`)]
      : [];
  const stagedDiff = plainFolder
    ? Buffer.alloc(0)
    : runGit(["diff", "--cached", "--binary", ...pathspec]);
  const unstagedDiff = plainFolder
    ? Buffer.alloc(0)
    : runGit(["diff", "--binary", ...pathspec]);
  if (!stagedDiff || !unstagedDiff) {
    return {
      detail: "Git diff failed or exceeded buffer limit",
      reason: "diff_failed",
      status: "unavailable",
    };
  }
  hash.update("STAGED\0");
  hash.update(stagedDiff);
  hash.update("\0UNSTAGED\0");
  hash.update(unstagedDiff);
  hash.update("\0");

  let totalBytes = stagedDiff.byteLength + unstagedDiff.byteLength;
  const digests = new Map<string, string>();
  const sortedEntries = [...entries].sort();
  for (const entry of sortedEntries) {
    const relPath = entry.slice(3);
    if (!relPath || relPath === ".git" || relPath.startsWith(".git/")) continue;
    const absPath = resolve(rootReal, relPath);
    if (!isInsideRoot(rootReal, absPath)) {
      return {
        detail: `entry escapes workspace root: ${relPath}`,
        reason: "symlink_escape",
        status: "unavailable",
      };
    }
    let st;
    try {
      st = lstatSync(absPath);
    } catch {
      // Deleted file recorded cleanly in status + diff
      hash.update(`MISSING:${relPath}\0`);
      digests.set(relPath, "missing");
      continue;
    }
    if (st.isSymbolicLink()) {
      let target: string;
      try {
        target = readlinkSync(absPath);
      } catch {
        return {
          detail: `symlink could not be read: ${relPath}`,
          reason: "file_unreadable",
          status: "unavailable",
        };
      }
      hash.update(`LINK:${relPath}\0${target}\0`);
      digests.set(relPath, `link:${target}`);
      continue;
    }
    if (!st.isFile()) {
      hash.update(`OTHER:${relPath}:${st.mode}\0`);
      digests.set(relPath, `other:${st.mode}`);
      continue;
    }
    totalBytes += st.size;
    if (totalBytes > maxBytes) {
      return {
        detail: `dirty/untracked workspace content exceeds ${maxBytes} bytes`,
        reason: "byte_limit_exceeded",
        status: "unavailable",
      };
    }
    const execBit = st.mode & 0o111;
    hash.update(`FILE:${relPath}:${execBit}:${st.size}\0`);
    try {
      const content = readFileSync(absPath);
      hash.update(content);
      digests.set(
        relPath,
        `${execBit}:${createHash("sha256").update(content).digest("hex")}`,
      );
    } catch {
      return {
        detail: `file could not be read: ${relPath}`,
        reason: "file_unreadable",
        status: "unavailable",
      };
    }
    hash.update("\0");
  }

  // Include bounded gitignored dependency-state marker files so an out-of-band
  // package install/change invalidates prior verification passes.
  const depMarkers = [
    "node_modules/.modules.yaml",
    "node_modules/.package-lock.json",
    "node_modules/.yarn-integrity",
  ];
  const MAX_DEP_MARKER_BYTES = 512 * 1024;
  for (const relMarker of depMarkers) {
    const absMarker = resolve(rootReal, relMarker);
    if (!isInsideRoot(rootReal, absMarker)) continue;
    try {
      const st = lstatSync(absMarker);
      if (st.isFile() && st.size <= MAX_DEP_MARKER_BYTES) {
        hash.update(`DEP:${relMarker}:${st.size}\0`);
        hash.update(readFileSync(absMarker));
        hash.update("\0");
      } else if (st.isFile()) {
        hash.update(`DEP_LARGE:${relMarker}:${st.size}:${st.mtimeMs}\0`);
      }
    } catch {
      // Absent marker is normal for repos without installed dependencies.
    }
  }

  return {
    entries: digests,
    fileCount: entries.length,
    fingerprint: `sha256:${hash.digest("hex")}`,
    status: "available",
    totalBytes,
  };
}

/**
 * Computes a bounded, symlink-safe SHA-256 fingerprint of a Git workspace's
 * effective verification inputs (HEAD, staged diff, unstaged diff, dirty/untracked
 * file bytes, executable mode bits, and safe symlink identity). Returns
 * `undefined` when oversized, unreadable, or containing an unsafe
 * symlink escape so callers fail closed to re-verification.
 */
export function computeWorkspaceContentFingerprint(
  workspaceRoot: string,
  options?: WorkspaceFingerprintOptionsV1,
): string | undefined {
  const inspection = inspectWorkspaceContentFingerprint(workspaceRoot, options);
  return inspection.status === "available" ? inspection.fingerprint : undefined;
}

const REQUESTED_FILE_PATH_RE =
  /\b(?:add|create|write|include|deliver|update|generate)\b[^.\n]{0,80}?`?([A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+\.(?:spec|e2e|test)\.[cm]?[jt]sx?|[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+\.(?:md|json|yaml|yml|toml|ts|tsx|js|jsx|mjs|rs|py))`?/giu;

const EXPLICIT_E2E_SPEC_OBLIGATION_RE =
  /\b(?:add|create|write|include)\b[^.\n]{0,60}\b(?:playwright|e2e|end[- ]to[- ]end|browser)\s+(?:test|spec)\b/iu;

/**
 * Checks whether explicitly requested deliverable/test files named in the task
 * prompt are present in the workspace or changed file set. General across any
 * repository (no project-specific paths).
 */
export function findMissingDeliverableObligations(input: {
  readonly changedRelPaths?: readonly string[];
  readonly prompt: string;
  readonly workspaceRoot: string;
}): readonly string[] {
  const missing = new Set<string>();
  const changed = input.changedRelPaths ?? [];

  for (const match of input.prompt.matchAll(REQUESTED_FILE_PATH_RE)) {
    const rawRel = match[1]?.trim();
    if (!rawRel || rawRel.includes("..") || isAbsolute(rawRel)) continue;
    const abs = resolve(input.workspaceRoot, rawRel);
    if (!isInsideRoot(input.workspaceRoot, abs)) continue;
    if (!existsSync(abs)) {
      missing.add(rawRel);
    }
  }

  if (EXPLICIT_E2E_SPEC_OBLIGATION_RE.test(input.prompt)) {
    const hasE2eTouch = changed.some((rel) =>
      /(?:^|\/)[^/]+\.(?:spec|e2e)\.[cm]?[jt]sx?$/iu.test(rel),
    );
    if (!hasE2eTouch && missing.size === 0) {
      missing.add("e2e-spec-file (requested Playwright/E2E test not added)");
    }
  }

  return [...missing];
}
