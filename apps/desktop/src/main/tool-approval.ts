import { createHash } from "node:crypto";

import type {
  ActionExecutionCompletionBindingV1,
  ActionExecutionStartResultV1,
  ActionReconciliationDetailsV1,
} from "@teyrin/actions" with { "resolution-mode": "import" };
import type {
  ActionDraftV1,
  ActionIntentV1,
  ActionVerificationV1,
  CanonicalScopeV2,
} from "@teyrin/contracts" with { "resolution-mode": "import" };

import { computeApprovalPayloadHash } from "./approval-grants.js";
import { withApprovalSafetyFloor } from "./approval-safety-floor.js";
import { EXTERNAL_GITHUB_WRITE_TOOLS_V1 } from "./autonomy-presets.js";
import type {
  ToolWriteGateV1,
  ToolWriteOutcomeV1,
  ToolWriteRequestV1,
} from "./connector-tools.js";
import {
  HOST_RUN_UNSCOPED_KEY,
  hostRunApprovalKey,
} from "./host-run-approval.js";

export { HOST_RUN_UNSCOPED_KEY };

/*
 * Every consequential tool call passes through here. It is recorded in the
 * action ledger before anything happens, shown to the person in a dialog
 * main owns (the page cannot draw or click it), and run at most once: the
 * ledger key is the tool call itself, so a resumed or repeated run finds the
 * earlier action instead of acting again.
 */

/** The parts of `TrustedActionRepositoryV1` the gate uses. */
export interface ActionLedgerV1 {
  approve(actionId: string, authority: ActionAuthorityV1): ActionIntentV1;
  beginExecution(
    actionId: string,
    authority: ActionAuthorityV1,
  ): ActionIntentV1;
  beginExecutionWithLease?(
    actionId: string,
    authority: ActionAuthorityV1,
    options?: { readonly maxRuntimeMs?: number },
  ): ActionExecutionStartResultV1;
  cancel(actionId: string, authority: ActionAuthorityV1): ActionIntentV1;
  get(actionId: string): ActionIntentV1;
  markReconciliationRequired(
    actionId: string,
    authority: ActionAuthorityV1,
    details?: ActionReconciliationDetailsV1,
  ): ActionIntentV1;
  propose(draft: ActionDraftV1, authority: ActionAuthorityV1): ActionIntentV1;
  verify(
    actionId: string,
    authority: ActionAuthorityV1,
    verification: ActionVerificationV1,
    binding?: ActionExecutionCompletionBindingV1,
  ): ActionIntentV1;
}

export interface ActionAuthorityV1 {
  readonly deviceId: string;
  readonly scope: CanonicalScopeV2;
  readonly sessionEpoch: number;
}

export interface ToolApprovalConsumeResultV1 {
  readonly ok: boolean;
  readonly reason?: string;
}

export interface ToolApprovalDecisionV1 {
  readonly alwaysAllow: boolean;
  readonly approved: boolean;
  readonly consumeExecution?: (
    currentPayloadHash: string,
    currentHeadSha?: string,
  ) => ToolApprovalConsumeResultV1;
  readonly deniedByGrantId?: string;
  readonly expectedHeadSha?: string;
  readonly grantId?: string;
  readonly payloadHash?: string;
  readonly reason?: string;
  readonly receiptId?: string;
}

export interface ToolApprovalPolicyEvaluationV1 {
  readonly allowed?: boolean;
  readonly consumeExecution?: (
    currentPayloadHash: string,
    currentHeadSha?: string,
  ) => ToolApprovalConsumeResultV1;
  readonly denied?: boolean;
  readonly deniedByGrantId?: string;
  readonly expectedHeadSha?: string;
  readonly grantId?: string;
  readonly payloadHash?: string;
  readonly reason?: string;
  readonly receiptId?: string;
}

/** Shows the exact request and waits for the person; main implements it. */
export type ToolApproverV1 = (
  request: ToolWriteRequestV1,
  signal?: AbortSignal,
) => Promise<ToolApprovalDecisionV1>;

/** The owner's per-tool "always allow" choices. */
export interface ToolApprovalPreferencesV1 {
  allowAlways(toolName: string): void;
  isAlwaysAllowed(toolName: string): boolean;
}

/**
 * Whether a rule key may be "always allowed". Computer actions may not: they
 * are auto-approved only through Settings → Computer control, which keeps
 * mail, browsers and system settings asking (see computer-approval.ts).
 */
const GITHUB_WRITE_TOOL_SET: ReadonlySet<string> = new Set(
  EXTERNAL_GITHUB_WRITE_TOOLS_V1,
);
const GITHUB_REPOSITORY_RE = /^[a-z0-9_.-]{1,100}\/[a-z0-9_.-]{1,100}$/iu;

/**
 * "Always allow" for a GitHub write (pull request, issue, comment, workflow
 * run, release) is kept per repository, like host commands per folder:
 * allowing pull requests on one repository never allows them on another.
 */
export function githubWriteApprovalKey(request: {
  readonly payload: unknown;
  readonly toolName: string;
}): string | undefined {
  if (!GITHUB_WRITE_TOOL_SET.has(request.toolName)) return undefined;
  const payload = request.payload as Record<string, unknown> | null;
  const repository = payload?.["repository"];
  return typeof repository === "string" &&
    GITHUB_REPOSITORY_RE.test(repository.trim())
    ? `${request.toolName}:${repository.trim().toLowerCase()}`
    : `${request.toolName}:unscoped`;
}

export function canAlwaysAllowRuleKey(ruleKey: string): boolean {
  return (
    !ruleKey.startsWith("computer.") &&
    !ruleKey.startsWith("browser.") &&
    ruleKey !== HOST_RUN_UNSCOPED_KEY &&
    // A GitHub write is only ever always-allowed for one named repository.
    !GITHUB_WRITE_TOOL_SET.has(ruleKey) &&
    !(
      GITHUB_WRITE_TOOL_SET.has(ruleKey.split(":")[0] ?? "") &&
      ruleKey.endsWith(":unscoped")
    )
  );
}

/**
 * Maps consequential requests to the exact preference/session rule key.
 * Networked shell/process executions get distinct keys (`code.network_run`,
 * `code.network_process`) so always-allowing offline execution never grants
 * internet access by proxy.
 */
export function resolveApprovalRuleKey(request: ToolWriteRequestV1): string {
  const hostKey = hostRunApprovalKey(request);
  if (hostKey) return hostKey;
  const githubKey = githubWriteApprovalKey(request);
  if (githubKey) return githubKey;
  if (request.kind === "code.network_run") return "code.network_run";
  if (request.kind === "code.network_process") return "code.network_process";
  return request.toolName;
}

export class ToolWriteGate implements ToolWriteGateV1 {
  public constructor(
    private readonly options: {
      readonly approve: ToolApproverV1;
      readonly authority: ActionAuthorityV1;
      readonly evaluatePolicy?: (
        request: ToolWriteRequestV1,
      ) => ToolApprovalPolicyEvaluationV1;
      readonly isDenied?: (request: ToolWriteRequestV1) => boolean;
      readonly isGrantRevoked?: (
        request: ToolWriteRequestV1,
        decision?: ToolApprovalDecisionV1,
      ) => boolean;
      readonly ledger: ActionLedgerV1;
      readonly now?: () => Date;
      readonly onDeclined?: (request: ToolWriteRequestV1) => void;
      readonly preferences: ToolApprovalPreferencesV1;
      readonly taskId: string;
    },
  ) {}

  async run(
    request: ToolWriteRequestV1,
    execute: () => Promise<{ readonly message: string; readonly url?: string }>,
    signal?: AbortSignal,
  ): Promise<ToolWriteOutcomeV1> {
    const { authority, ledger } = this.options;
    const approvalKey = resolveApprovalRuleKey(request);
    // Purchases, payments and data deletion are marked for individual approval
    // here as well, so no caller's own policy can wave them through.
    const flooredRequest = withApprovalSafetyFloor(request);
    const buildScopedRequest = (): ToolWriteRequestV1 =>
      approvalKey === request.toolName
        ? flooredRequest
        : { ...flooredRequest, toolName: approvalKey };
    const scopedRequest = buildScopedRequest();
    const initialPayloadHash = computeApprovalPayloadHash(scopedRequest);

    let intent: ActionIntentV1;
    try {
      intent = ledger.propose(
        {
          destinationLabel: request.destination.slice(0, 240),
          idempotencyKey: `tool_${sha256(`${this.options.taskId}:${request.toolCallId}`).slice(0, 40)}`,
          kind: request.kind as ActionDraftV1["kind"],
          payload: request.payload,
          preview: approvalText(request).slice(0, 4_000),
          taskId: this.options.taskId,
        },
        authority,
      );
    } catch {
      return {
        reason:
          "the same tool call was already recorded with different contents.",
        status: "not_repeated",
      };
    }
    // A replayed proposal returns the action as first recorded; what matters
    // is where it stands now.
    intent = ledger.get(intent.actionId);
    let approvalDecision: ToolApprovalDecisionV1 | undefined;
    switch (intent.status) {
      case "verified":
        return {
          reason: "it was already done earlier in this request.",
          status: "not_repeated",
        };
      case "executing":
      case "reconciliation_required":
      case "succeeded_unverified":
        return {
          reason:
            "an earlier attempt was interrupted and may already have happened. Ask the person to check before trying again.",
          status: "not_repeated",
        };
      case "cancelled":
      case "expired":
      case "rejected":
        this.options.onDeclined?.(request);
        return { status: "declined" };
      case "awaiting_approval": {
        if (this.options.isDenied?.(scopedRequest)) {
          ledger.cancel(intent.actionId, authority);
          this.options.onDeclined?.(scopedRequest);
          return { status: "declined" };
        }
        const policy = this.options.evaluatePolicy?.(scopedRequest);
        if (policy?.denied) {
          ledger.cancel(intent.actionId, authority);
          this.options.onDeclined?.(scopedRequest);
          return { status: "declined" };
        }
        if (policy?.allowed) {
          approvalDecision = {
            alwaysAllow: false,
            approved: true,
            ...(policy.consumeExecution
              ? { consumeExecution: policy.consumeExecution }
              : {}),
            ...(policy.expectedHeadSha !== undefined
              ? { expectedHeadSha: policy.expectedHeadSha }
              : {}),
            ...(policy.grantId !== undefined
              ? { grantId: policy.grantId }
              : {}),
            ...(policy.payloadHash !== undefined
              ? { payloadHash: policy.payloadHash }
              : {}),
            ...(policy.receiptId !== undefined
              ? { receiptId: policy.receiptId }
              : {}),
          };
        } else if (!(
          !scopedRequest.requiresOneTimeApproval &&
          canAlwaysAllowRuleKey(approvalKey) &&
          this.options.preferences.isAlwaysAllowed(approvalKey)
        )) {
          const decision = await this.options.approve(scopedRequest, signal);
          if (!decision.approved || signal?.aborted) {
            ledger.cancel(intent.actionId, authority);
            this.options.onDeclined?.(scopedRequest);
            return { status: "declined" };
          }
          approvalDecision = decision;
          if (
            decision.alwaysAllow &&
            !scopedRequest.requiresOneTimeApproval &&
            canAlwaysAllowRuleKey(approvalKey)
          )
            this.options.preferences.allowAlways(approvalKey);
        }
        try {
          ledger.approve(intent.actionId, authority);
        } catch {
          return {
            message:
              "the approval took too long and lapsed, so nothing was done.",
            status: "failed",
          };
        }
        break;
      }
      case "approved":
      case "proposed":
        break;
    }

    const cancelAndFail = (message: string): ToolWriteOutcomeV1 => {
      try {
        ledger.cancel(intent.actionId, authority);
      } catch {
        // Already terminal; never proceed to execute().
      }
      return { message, status: "failed" };
    };

    // Pre-execution revalidation 1: verify payload hash did not mutate during approval.
    const preCheckPayloadHash =
      computeApprovalPayloadHash(buildScopedRequest());
    if (
      preCheckPayloadHash !== initialPayloadHash ||
      (approvalDecision?.payloadHash !== undefined &&
        preCheckPayloadHash !== approvalDecision.payloadHash)
    ) {
      return cancelAndFail(
        "The tool request changed after approval, so nothing was done.",
      );
    }

    // Pre-execution revalidation 2: verify expected git HEAD SHA did not move or disappear.
    const expectedHeadSha =
      approvalDecision?.expectedHeadSha ?? request.expectedHeadSha;
    let currentHeadSha: string | undefined;
    let hasResolvedHeadSha = false;
    if (expectedHeadSha !== undefined && request.resolveCurrentHeadSha) {
      hasResolvedHeadSha = true;
      try {
        currentHeadSha = await request.resolveCurrentHeadSha();
      } catch (error) {
        return cancelAndFail(
          `Could not verify repository HEAD before executing (${safeMessage(error)}), so nothing was done.`,
        );
      }
      if (!currentHeadSha || currentHeadSha !== expectedHeadSha) {
        return cancelAndFail(
          "The repository HEAD changed after approval, so nothing was done.",
        );
      }
    }

    // Pre-execution revalidation 3: run custom request revalidator if present.
    if (request.revalidateBeforeExecute) {
      let staleReason: string | undefined;
      try {
        staleReason = await request.revalidateBeforeExecute();
      } catch (error) {
        return cancelAndFail(
          `Pre-execution validation failed (${safeMessage(error)}), so nothing was done.`,
        );
      }
      if (typeof staleReason === "string" && staleReason.trim().length > 0) {
        return cancelAndFail(staleReason.trim());
      }
    }

    // Final synchronous check after awaits: abort, payload hash integrity, and atomic receipt consumption.
    if (signal?.aborted) {
      return cancelAndFail(
        "The request was cancelled before execution, so nothing was done.",
      );
    }
    const finalPayloadHash = computeApprovalPayloadHash(buildScopedRequest());
    if (
      finalPayloadHash !== initialPayloadHash ||
      (approvalDecision?.payloadHash !== undefined &&
        finalPayloadHash !== approvalDecision.payloadHash)
    ) {
      return cancelAndFail(
        "The tool request changed after approval, so nothing was done.",
      );
    }
    if (approvalDecision?.consumeExecution) {
      const consumed = hasResolvedHeadSha
        ? approvalDecision.consumeExecution(finalPayloadHash, currentHeadSha)
        : approvalDecision.consumeExecution(finalPayloadHash);
      if (!consumed.ok) {
        return cancelAndFail(
          consumed.reason ??
            "The approval could not be consumed for execution, so nothing was done.",
        );
      }
    }

    let executionId: string | undefined;
    try {
      if (ledger.beginExecutionWithLease) {
        const started = ledger.beginExecutionWithLease(
          intent.actionId,
          authority,
        );
        executionId = started.executionId;
      } else {
        ledger.beginExecution(intent.actionId, authority);
      }
    } catch (error) {
      const startMessage =
        error instanceof Error &&
        /Action approval has expired\./u.test(error.message)
          ? "Action approval has expired."
          : "it could not be started, so nothing was done.";
      return {
        message: startMessage,
        status: "failed",
      };
    }

    const markReconciliationSafe = (
      outcomeKind: NonNullable<ActionReconciliationDetailsV1["outcomeKind"]>,
      reason: string,
    ): void => {
      try {
        ledger.markReconciliationRequired(intent.actionId, authority, {
          ...(executionId ? { executionId } : {}),
          outcomeKind,
          reason: reason.slice(0, 300),
        });
      } catch {
        // Never mask the original sanitised error or throw on reconciliation fallback.
      }
    };

    let result: { readonly message: string; readonly url?: string };
    try {
      result = await execute();
    } catch (error) {
      const sanitisedError = safeMessage(error);
      markReconciliationSafe(
        signal?.aborted ? "stopped" : "failed",
        sanitisedError,
      );
      return { message: sanitisedError, status: "failed" };
    }

    if (signal?.aborted) {
      markReconciliationSafe(
        "stopped",
        "Stopped before the action could be finalised.",
      );
      return {
        message: "Stopped before the action could be finalised.",
        status: "failed",
      };
    }
    if (
      this.options.isDenied?.(scopedRequest) ||
      this.options.isGrantRevoked?.(scopedRequest, approvalDecision)
    ) {
      markReconciliationSafe(
        "revoked",
        "The permission grant was withdrawn while the action was running.",
      );
      return {
        message:
          "The permission grant was withdrawn while the action was running.",
        status: "failed",
      };
    }

    try {
      ledger.verify(
        intent.actionId,
        authority,
        {
          actionId: intent.actionId,
          checkedAt: (this.options.now?.() ?? new Date()).toISOString(),
          contractVersion: intent.contractVersion,
          result: "verified",
          verificationHash: sha256(`${result.message}\n${result.url ?? ""}`),
          verifierId: request.toolName.replace(/[^A-Za-z0-9._-]/gu, "_"),
        },
        executionId
          ? {
              executionId,
              outcomeKind: "completed",
              payloadHash: intent.payloadHash,
              policyDecisionHash: intent.policy.decisionHash,
              revision: intent.revision,
            }
          : undefined,
      );
      return {
        message: result.message,
        status: "done",
        ...(result.url ? { url: result.url } : {}),
      };
    } catch (error) {
      const sanitisedError = safeMessage(error);
      markReconciliationSafe("unknown", sanitisedError);
      return { message: sanitisedError, status: "failed" };
    }
  }
}

/** The exact request as the person sees it. */
export function approvalText(request: ToolWriteRequestV1): string {
  return [
    request.destination,
    "",
    ...request.fields.map((field) =>
      field.value.includes("\n")
        ? `${field.label}:\n${field.value}`
        : `${field.label}: ${field.value}`,
    ),
  ].join("\n");
}

/** A provider error's message, without anything that looks like a secret. */
function safeMessage(error: unknown): string {
  const message =
    error instanceof Error && error.message
      ? error.message
      : "the service refused the request.";
  return message
    .replace(
      /\b(?:sk|pk|rk|ghp|gho|ghu|ghs|ghr|glpat|xox[a-z])[-_][A-Za-z0-9_-]{8,}\b/gu,
      "[redacted]",
    )
    .replace(/\bgithub_pat_[A-Za-z0-9_]{20,}\b/gu, "[redacted]")
    .replace(/\bAIza[0-9A-Za-z_-]{20,}\b/gu, "[redacted]")
    .replace(/\bAKIA[0-9A-Z]{16}\b/gu, "[redacted]")
    .replace(
      /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/gu,
      "[redacted]",
    )
    .replace(/Bearer\s+\S+/giu, "Bearer [redacted]")
    .slice(0, 300);
}

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}
