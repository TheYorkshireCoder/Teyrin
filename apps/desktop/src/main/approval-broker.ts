import {
  createHash,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from "node:crypto";

import {
  assertSafeCommandPattern,
  computeApprovalPayloadHash,
  evaluateApprovalGrants,
  extractApprovalScopeFromRequest,
  intersectApprovalScopes,
  isGrantActive,
  matchesSafeCommandPattern,
  normalizeApprovalScope,
  requestSatisfiesScope,
  type ApprovalGrantEffectV1,
  type ApprovalGrantSourceV1,
  type ApprovalGrantV1,
  type ApprovalResourceScopeV1,
} from "./approval-grants.js";
import {
  approvalSafetyFloor,
  isUnverifiedMcpToolForBypass,
  withApprovalSafetyFloor,
} from "./approval-safety-floor.js";
import type { ApprovalFieldV1, ToolWriteRequestV1 } from "./connector-tools.js";
import {
  standingToolPermissionMatches,
  type StandingToolPermission,
} from "./standing-tool-permissions.js";
import {
  approvalText,
  canAlwaysAllowRuleKey,
  resolveApprovalRuleKey,
  type ToolApprovalConsumeResultV1,
  type ToolApprovalDecisionV1,
  type ToolApprovalPolicyEvaluationV1,
  type ToolApprovalPreferencesV1,
} from "./tool-approval.js";

export {
  assertSafeCommandPattern,
  computeApprovalPayloadHash,
  evaluateApprovalGrants,
  extractApprovalScopeFromRequest,
  intersectApprovalScopes,
  matchesSafeCommandPattern,
  resolveApprovalRuleKey,
  type ApprovalGrantEffectV1,
  type ApprovalGrantSourceV1,
  type ApprovalGrantV1,
  type ApprovalResourceScopeV1,
};

/*
 * Event-driven, non-blocking, multi-subscriber approval broker owned by the
 * Electron main process. Ready for both the in-app desktop renderer and future
 * companion clients (such as an Android companion over an authenticated bridge).
 *
 * Security invariants (AGENTS.md Rules 2 & 3, Stage H3):
 * - Pending approvals carry a high-entropy random nonce issued by main plus a
 *   canonical SHA-256 `payloadHash`, derived `scope`, and optional `expectedHeadSha`.
 * - `decide(...)` validates both `approvalId` and `nonce` in constant time, and
 *   consumes the pending entry atomically so untrusted content cannot forge or
 *   replay a decision.
 * - Session and pattern grants are resource-bound (`ApprovalGrantV1`) and
 *   evaluated with deny-wins-over-allow and strict policy-ceiling intersection.
 * - `allow_once` and `maxUses` grants consume atomically in a single JS turn so
 *   concurrent callers can never double-spend a one-time approval.
 * - Full untruncated `payloadText` is exposed so scrollable in-app approval
 *   cards show the exact consequential action without a 6 KB cap.
 */

export type ApprovalDecisionKindV1 =
  | "allow_once"
  | "allow_pattern"
  | "allow_session"
  | "always_allow"
  | "deny"
  | "deny_session";

export type ApprovalEffectClassV1 = "external" | "network" | "write";

export interface ApprovalRequestViewV1 {
  readonly approvalId: string;
  readonly conversationId?: string;
  readonly createdAt: string;
  readonly destination?: string;
  readonly effectClass: ApprovalEffectClassV1;
  readonly expectedHeadSha?: string;
  readonly fields?: readonly ApprovalFieldV1[];
  readonly nonce: string;
  readonly payloadHash?: string;
  readonly payloadText: string;
  readonly requiresOneTimeApproval?: boolean;
  readonly runId?: string;
  readonly scope?: ApprovalResourceScopeV1;
  readonly summary: string;
  readonly title: string;
  readonly toolName: string;
}

export interface ApprovalSessionRuleV1 {
  readonly createdAt: string;
  readonly effect?: ApprovalGrantEffectV1;
  readonly expiresAt?: string;
  readonly id: string;
  readonly kind: "pattern" | "tool";
  readonly maxUses?: number;
  readonly pattern?: string;
  readonly scope?: ApprovalResourceScopeV1;
  readonly toolName: string;
  readonly usesRemaining?: number;
}

export interface ApprovalDecisionInputV1 {
  readonly approvalId: string;
  readonly commandPattern?: string;
  readonly decision: ApprovalDecisionKindV1;
  readonly denyScope?: ApprovalResourceScopeV1;
  readonly expiresAt?: string;
  readonly maxUses?: number;
  readonly nonce: string;
  readonly pattern?: string;
  readonly reason?: string;
  readonly scope?: ApprovalResourceScopeV1;
}

export interface ApprovalGrantInputV1 {
  readonly effect?: ApprovalGrantEffectV1;
  readonly id?: string;
  readonly reason?: string;
  readonly scope?: ApprovalResourceScopeV1;
  readonly source?: ApprovalGrantSourceV1;
  readonly toolName: string;
}

export interface ApprovalGrantConsumeResultV1 {
  readonly allowed: boolean;
  readonly consumeExecution?: (
    currentPayloadHash: string,
    currentHeadSha?: string,
  ) => ToolApprovalConsumeResultV1;
  readonly denied: boolean;
  readonly deniedByGrantId?: string;
  readonly expectedHeadSha?: string;
  readonly grantId?: string;
  readonly payloadHash?: string;
  readonly reason: string;
  readonly receiptId?: string;
}

export interface ApprovalBrokerChangeEventV1 {
  readonly pending: readonly ApprovalRequestViewV1[];
  readonly sessionRules: readonly ApprovalSessionRuleV1[];
}

export interface ApprovalRequestOptionsV1 {
  readonly conversationId?: string;
  readonly effectClass?: ApprovalEffectClassV1;
  readonly runId?: string;
  readonly signal?: AbortSignal;
}

export interface ApprovalBrokerOptionsV1 {
  readonly alwaysAllowedStore?: ToolApprovalPreferencesV1;
  readonly isBypassPermissionsEnabled?: () => boolean;
  readonly now?: () => Date;
  readonly policyCeiling?: ApprovalResourceScopeV1;
  readonly standingPermissions?: () => readonly StandingToolPermission[];
}

/**
 * Hard safety floor that never bypasses owner confirmation (Rule 3):
 * purchases, payments and deleting the owner's data. Generic browser,
 * computer and MCP actions are judged by what they act on, not their name.
 */
export function isNeverBypassableApproval(
  request: Parameters<typeof approvalSafetyFloor>[0],
): boolean {
  return approvalSafetyFloor(request) !== undefined;
}

export type ApprovalBrokerSubscriberV1 = (
  event: ApprovalBrokerChangeEventV1,
) => void;

interface PendingApprovalEntry {
  readonly cleanupAbort: () => void;
  readonly expectedHeadSha?: string;
  readonly nonceHash: Buffer;
  readonly payloadHash: string;
  readonly request: ToolWriteRequestV1;
  readonly resolve: (decision: ToolApprovalDecisionV1) => void;
  readonly scope: ApprovalResourceScopeV1;
  readonly view: ApprovalRequestViewV1;
}

interface MutableApprovalGrantRecord {
  readonly createdAt: string;
  readonly effect: ApprovalGrantEffectV1;
  readonly id: string;
  readonly reason?: string;
  revoked: boolean;
  readonly scope: ApprovalResourceScopeV1;
  readonly source: ApprovalGrantSourceV1;
  readonly toolName: string;
  useCount: number;
  usesRemaining?: number;
}

interface ExecutionReceiptRecord {
  consumed: boolean;
  readonly createdAt: string;
  readonly expectedHeadSha?: string;
  readonly expiresAt?: string;
  readonly grantId?: string;
  readonly payloadHash: string;
  readonly receiptId: string;
  readonly request: ToolWriteRequestV1;
}

const VALID_DECISIONS = new Set<ApprovalDecisionKindV1>([
  "allow_once",
  "allow_pattern",
  "allow_session",
  "always_allow",
  "deny",
  "deny_session",
]);

export class ApprovalBrokerV1 {
  readonly #alwaysAllowedStore?: ToolApprovalPreferencesV1;
  readonly #isBypassPermissionsEnabled?: () => boolean;
  readonly #standingPermissions?: () => readonly StandingToolPermission[];
  readonly #grants: MutableApprovalGrantRecord[] = [];
  readonly #now: () => Date;
  readonly #pending = new Map<string, PendingApprovalEntry>();
  #policyCeiling: ApprovalResourceScopeV1 | undefined;
  readonly #receipts = new Map<string, ExecutionReceiptRecord>();
  readonly #subscribers = new Set<ApprovalBrokerSubscriberV1>();

  public constructor(options?: ApprovalBrokerOptionsV1) {
    this.#alwaysAllowedStore = options?.alwaysAllowedStore;
    this.#isBypassPermissionsEnabled = options?.isBypassPermissionsEnabled;
    this.#standingPermissions = options?.standingPermissions;
    this.#now = options?.now ?? (() => new Date());
    if (options?.policyCeiling !== undefined) {
      this.#policyCeiling = validateAndNormalizeScope(
        options.policyCeiling,
        "allow",
      );
    }
  }

  public get subscriberCount(): number {
    return this.#subscribers.size;
  }

  public hasSubscribers(): boolean {
    return this.#subscribers.size > 0;
  }

  public subscribe(listener: ApprovalBrokerSubscriberV1): () => void {
    this.#subscribers.add(listener);
    return () => {
      this.#subscribers.delete(listener);
    };
  }

  public onChanged(listener: ApprovalBrokerSubscriberV1): () => void {
    return this.subscribe(listener);
  }

  public listPending(): readonly ApprovalRequestViewV1[] {
    return [...this.#pending.values()].map((entry) => entry.view);
  }

  public setPolicyCeiling(scope: ApprovalResourceScopeV1 | undefined): void {
    if (scope === undefined) {
      if (this.#policyCeiling === undefined) return;
      this.#policyCeiling = undefined;
      this.#emitChanged();
      return;
    }
    this.#policyCeiling = validateAndNormalizeScope(scope, "allow");
    this.#emitChanged();
  }

  public getPolicyCeiling(): ApprovalResourceScopeV1 | undefined {
    return this.#policyCeiling ? cloneScope(this.#policyCeiling) : undefined;
  }

  public addGrant(input: ApprovalGrantInputV1): ApprovalGrantV1 {
    const toolName = validateGrantToolName(input.toolName);
    const effect: ApprovalGrantEffectV1 = input.effect ?? "allow";
    if (effect !== "allow" && effect !== "deny") {
      throw new TypeError("Approval grant effect must be 'allow' or 'deny'.");
    }
    const normalizedScope = validateAndNormalizeScope(input.scope, effect);
    const source: ApprovalGrantSourceV1 =
      input.source ??
      (effect === "deny"
        ? "policy"
        : normalizedScope.argumentPattern !== undefined
          ? "pattern"
          : "session");
    const createdAt = this.#now().toISOString();
    const id =
      typeof input.id === "string" && input.id.trim().length > 0
        ? input.id.trim()
        : `grant_${randomUUID()}`;
    const record: MutableApprovalGrantRecord = {
      createdAt,
      effect,
      id,
      ...(typeof input.reason === "string" && input.reason.trim().length > 0
        ? { reason: input.reason.trim() }
        : {}),
      revoked: false,
      scope: normalizedScope,
      source,
      toolName,
      useCount: 0,
      ...(normalizedScope.maxUses !== undefined
        ? { usesRemaining: normalizedScope.maxUses }
        : {}),
    };
    this.#grants.push(record);
    this.#emitChanged();
    return snapshotGrant(record);
  }

  public addDenyGrant(
    input: Omit<ApprovalGrantInputV1, "effect">,
  ): ApprovalGrantV1 {
    return this.addGrant({
      ...input,
      effect: "deny",
      source: input.source ?? "policy",
    });
  }

  public listGrants(options?: {
    readonly includeInactive?: boolean;
  }): readonly ApprovalGrantV1[] {
    const nowMs = this.#now().getTime();
    const items = options?.includeInactive
      ? this.#grants
      : this.#grants.filter((record) => isGrantActive(record, nowMs));
    return items.map(snapshotGrant);
  }

  public revokeGrant(grantId: string): boolean {
    const record = this.#grants.find((item) => item.id === grantId);
    if (!record || record.revoked) return false;
    record.revoked = true;
    for (const receipt of this.#receipts.values()) {
      if (receipt.grantId === grantId) {
        receipt.consumed = true;
      }
    }
    this.#emitChanged();
    return true;
  }

  public listSessionRules(): readonly ApprovalSessionRuleV1[] {
    const nowMs = this.#now().getTime();
    return this.#grants
      .filter(
        (record) =>
          (record.source === "session" || record.source === "pattern") &&
          isGrantActive(record, nowMs),
      )
      .map(toSessionRuleView);
  }

  public clearSessionRules(): readonly ApprovalSessionRuleV1[] {
    let removed = false;
    for (let index = this.#grants.length - 1; index >= 0; index -= 1) {
      const grant = this.#grants[index]!;
      if (grant.source === "session" || grant.source === "pattern") {
        this.#grants.splice(index, 1);
        removed = true;
      }
    }
    if (!removed) return [];
    this.#emitChanged();
    return [];
  }

  /** Cancels every pending request and clears in-memory session rules. */
  public cancelAllPending(): void {
    const entries = [...this.#pending.values()];
    this.#pending.clear();
    let hadRules = false;
    for (let index = this.#grants.length - 1; index >= 0; index -= 1) {
      const grant = this.#grants[index]!;
      if (grant.source === "session" || grant.source === "pattern") {
        this.#grants.splice(index, 1);
        hadRules = true;
      }
    }
    for (const entry of entries) {
      entry.cleanupAbort();
      entry.resolve({ alwaysAllow: false, approved: false });
    }
    if (entries.length > 0 || hadRules) {
      this.#emitChanged();
    }
  }

  public matchesSessionRule(candidate: ToolWriteRequestV1): boolean {
    const request = withApprovalSafetyFloor(candidate);
    const evaluation = evaluateApprovalGrants(request, this.#grants, {
      now: this.#now(),
      ...(this.#policyCeiling ? { policyCeiling: this.#policyCeiling } : {}),
      toolKey: resolveApprovalRuleKey(request),
    });
    return (
      !request.requiresOneTimeApproval &&
      !evaluation.denied &&
      (evaluation.allowed ||
        this.#findStandingPermission(request) !== undefined)
    );
  }

  #findStandingPermission(
    request: ToolWriteRequestV1,
    id?: string,
  ): StandingToolPermission | undefined {
    if (
      this.#policyCeiling?.maxUses !== undefined ||
      (this.#policyCeiling &&
        !requestSatisfiesScope(request, this.#policyCeiling, this.#now()).ok)
    ) {
      return undefined;
    }
    return this.#standingPermissions?.().find(
      (permission) =>
        (id === undefined || permission.id === id) &&
        standingToolPermissionMatches(permission, request),
    );
  }

  public isAutoApproved(candidate: ToolWriteRequestV1): boolean {
    const request = withApprovalSafetyFloor(candidate);
    const blocked = this.#checkPolicyBlock(request);
    if (blocked) return false;
    if (
      this.#isBypassPermissionsEnabled?.() === true &&
      !isNeverBypassableApproval(request) &&
      !isUnverifiedMcpToolForBypass(request)
    ) {
      return true;
    }
    if (request.requiresOneTimeApproval) return false;
    const approvalKey = resolveApprovalRuleKey(request);
    if (
      canAlwaysAllowRuleKey(approvalKey) &&
      this.#alwaysAllowedStore?.isAlwaysAllowed(approvalKey) === true
    ) {
      return true;
    }
    return this.matchesSessionRule(request);
  }

  /**
   * Synchronous policy evaluation hook for `ToolWriteGate`. Enforces
   * deny-wins-over-allow and policy ceilings BEFORE `always_allow`, and
   * atomically consumes a matching scoped grant when present.
   */
  public evaluatePolicy(
    candidate: ToolWriteRequestV1,
  ): ToolApprovalPolicyEvaluationV1 {
    const request = withApprovalSafetyFloor(candidate);
    const blocked = this.#checkPolicyBlock(request);
    if (blocked) {
      return {
        allowed: false,
        denied: true,
        ...(blocked.deniedByGrantId !== undefined
          ? { deniedByGrantId: blocked.deniedByGrantId }
          : {}),
        reason: blocked.reason,
      };
    }
    const consumed = this.matchesAndConsumeGrant(request);
    if (consumed.denied) {
      return {
        allowed: false,
        denied: true,
        ...(consumed.deniedByGrantId !== undefined
          ? { deniedByGrantId: consumed.deniedByGrantId }
          : {}),
        reason: consumed.reason,
      };
    }
    if (consumed.allowed) {
      return {
        allowed: true,
        ...(consumed.consumeExecution
          ? { consumeExecution: consumed.consumeExecution }
          : {}),
        denied: false,
        ...(consumed.expectedHeadSha !== undefined
          ? { expectedHeadSha: consumed.expectedHeadSha }
          : {}),
        ...(consumed.grantId !== undefined
          ? { grantId: consumed.grantId }
          : {}),
        ...(consumed.payloadHash !== undefined
          ? { payloadHash: consumed.payloadHash }
          : {}),
        reason: consumed.reason,
        ...(consumed.receiptId !== undefined
          ? { receiptId: consumed.receiptId }
          : {}),
      };
    }
    return {
      allowed: false,
      denied: false,
      reason: consumed.reason,
    };
  }

  /**
   * Atomically evaluates scoped grants and consumes one execution slot (and
   * issues a single-use execution receipt) synchronously in a single JS turn.
   * Concurrent callers racing for a `maxUses: 1` grant can never both succeed.
   */
  public matchesAndConsumeGrant(
    candidate: ToolWriteRequestV1,
  ): ApprovalGrantConsumeResultV1 {
    const request = withApprovalSafetyFloor(candidate);
    const now = this.#now();
    const evaluation = evaluateApprovalGrants(request, this.#grants, {
      now,
      ...(this.#policyCeiling ? { policyCeiling: this.#policyCeiling } : {}),
      toolKey: resolveApprovalRuleKey(request),
    });
    if (evaluation.denied) {
      return {
        allowed: false,
        denied: true,
        ...(evaluation.deniedByGrantId !== undefined
          ? { deniedByGrantId: evaluation.deniedByGrantId }
          : {}),
        reason: evaluation.reason,
      };
    }
    if (
      this.#isBypassPermissionsEnabled?.() === true &&
      !isNeverBypassableApproval(request) &&
      !isUnverifiedMcpToolForBypass(request)
    ) {
      const payloadHash = computeApprovalPayloadHash(request);
      const expectedHeadSha = request.expectedHeadSha;
      const expiresAt = this.#policyCeiling?.expiresAt;
      const receipt = this.#issueExecutionReceipt({
        ...(expectedHeadSha !== undefined ? { expectedHeadSha } : {}),
        ...(expiresAt !== undefined ? { expiresAt } : {}),
        payloadHash,
        request,
      });
      return {
        allowed: true,
        denied: false,
        ...receipt,
        ...(expectedHeadSha !== undefined ? { expectedHeadSha } : {}),
        payloadHash,
        reason: "Approved automatically by owner Bypass Permissions mode.",
      };
    }
    if (request.requiresOneTimeApproval) {
      return {
        allowed: false,
        denied: false,
        reason: "This action requires individual approval.",
      };
    }
    if (!evaluation.allowed || !evaluation.matchedGrantId) {
      const permission = this.#findStandingPermission(request);
      if (permission) {
        const payloadHash = computeApprovalPayloadHash(request);
        const expectedHeadSha = request.expectedHeadSha;
        const expiresAt = this.#policyCeiling?.expiresAt;
        const receipt = this.#issueExecutionReceipt({
          ...(expectedHeadSha !== undefined ? { expectedHeadSha } : {}),
          ...(expiresAt !== undefined ? { expiresAt } : {}),
          grantId: permission.id,
          payloadHash,
          request,
        });
        return {
          allowed: true,
          denied: false,
          ...receipt,
          ...(expectedHeadSha !== undefined ? { expectedHeadSha } : {}),
          grantId: permission.id,
          payloadHash,
          reason: "Covered by an owner-set standing permission.",
        };
      }
      return {
        allowed: false,
        denied: false,
        reason: evaluation.reason,
      };
    }

    const record = this.#grants.find(
      (item) => item.id === evaluation.matchedGrantId,
    );
    if (!record || !isGrantActive(record, now.getTime())) {
      return {
        allowed: false,
        denied: false,
        reason: "Approval grant is no longer active.",
      };
    }
    const effectiveMaxUses =
      evaluation.effectiveScope?.maxUses ?? record.scope.maxUses;
    if (effectiveMaxUses !== undefined && record.useCount >= effectiveMaxUses) {
      return {
        allowed: false,
        denied: false,
        reason: "Approval grant has no remaining uses.",
      };
    }

    // Synchronous atomic decrement before yielding to any async caller.
    record.useCount += 1;
    if (record.usesRemaining !== undefined) {
      record.usesRemaining = Math.max(0, record.usesRemaining - 1);
    }

    const payloadHash = computeApprovalPayloadHash(request);
    const receipt = this.#issueExecutionReceipt({
      ...(request.expectedHeadSha !== undefined
        ? { expectedHeadSha: request.expectedHeadSha }
        : {}),
      ...(evaluation.effectiveScope?.expiresAt !== undefined
        ? { expiresAt: evaluation.effectiveScope.expiresAt }
        : {}),
      grantId: record.id,
      payloadHash,
      request,
    });
    this.#emitChanged();

    return {
      allowed: true,
      consumeExecution: receipt.consumeExecution,
      denied: false,
      ...(request.expectedHeadSha !== undefined
        ? { expectedHeadSha: request.expectedHeadSha }
        : {}),
      grantId: record.id,
      payloadHash,
      reason: evaluation.reason,
      receiptId: receipt.receiptId,
    };
  }

  /**
   * Queues a non-blocking approval request for subscribers, resolves
   * immediately as denied if a deny grant or policy ceiling blocks it, or
   * resolves immediately when an always-allow or scoped grant matches.
   */
  public requestApproval(
    candidate: ToolWriteRequestV1,
    options?: ApprovalRequestOptionsV1,
  ): Promise<ToolApprovalDecisionV1> {
    const request = withApprovalSafetyFloor(candidate);
    if (options?.signal?.aborted) {
      return Promise.resolve({ alwaysAllow: false, approved: false });
    }

    // Deny grants and active policy ceilings ALWAYS block before auto-approval or prompting.
    const blocked = this.#checkPolicyBlock(request);
    if (blocked) {
      return Promise.resolve({
        alwaysAllow: false,
        approved: false,
        ...(blocked.deniedByGrantId !== undefined
          ? { deniedByGrantId: blocked.deniedByGrantId }
          : {}),
        reason: blocked.reason,
      });
    }

    const approvalKey = resolveApprovalRuleKey(request);
    const payloadHash = computeApprovalPayloadHash(request);

    if (
      !request.requiresOneTimeApproval &&
      canAlwaysAllowRuleKey(approvalKey) &&
      this.#alwaysAllowedStore?.isAlwaysAllowed(approvalKey)
    ) {
      const receipt = this.#issueExecutionReceipt({
        ...(request.expectedHeadSha !== undefined
          ? { expectedHeadSha: request.expectedHeadSha }
          : {}),
        ...(this.#policyCeiling?.expiresAt !== undefined
          ? { expiresAt: this.#policyCeiling.expiresAt }
          : {}),
        payloadHash,
        request,
      });
      return Promise.resolve({
        alwaysAllow: true,
        approved: true,
        consumeExecution: receipt.consumeExecution,
        ...(request.expectedHeadSha !== undefined
          ? { expectedHeadSha: request.expectedHeadSha }
          : {}),
        payloadHash,
        receiptId: receipt.receiptId,
      });
    }

    const consumed = this.matchesAndConsumeGrant(request);
    if (consumed.denied) {
      return Promise.resolve({
        alwaysAllow: false,
        approved: false,
        ...(consumed.deniedByGrantId !== undefined
          ? { deniedByGrantId: consumed.deniedByGrantId }
          : {}),
        reason: consumed.reason,
      });
    }
    if (consumed.allowed) {
      return Promise.resolve({
        alwaysAllow: false,
        approved: true,
        ...(consumed.consumeExecution
          ? { consumeExecution: consumed.consumeExecution }
          : {}),
        ...(consumed.expectedHeadSha !== undefined
          ? { expectedHeadSha: consumed.expectedHeadSha }
          : {}),
        ...(consumed.grantId !== undefined
          ? { grantId: consumed.grantId }
          : {}),
        ...(consumed.payloadHash !== undefined
          ? { payloadHash: consumed.payloadHash }
          : {}),
        ...(consumed.receiptId !== undefined
          ? { receiptId: consumed.receiptId }
          : {}),
      });
    }

    const approvalId = `apr_${randomUUID()}`;
    const nonce = randomBytes(24).toString("base64url");
    const createdAt = this.#now().toISOString();
    const payloadText = approvalText(request);
    const effectClass = options?.effectClass ?? inferEffectClass(request);
    const scope = extractApprovalScopeFromRequest(request);

    const view: ApprovalRequestViewV1 = {
      approvalId,
      ...(options?.conversationId
        ? { conversationId: options.conversationId }
        : {}),
      createdAt,
      destination: request.destination,
      effectClass,
      ...(request.expectedHeadSha !== undefined
        ? { expectedHeadSha: request.expectedHeadSha }
        : {}),
      fields: request.fields.map((field) => ({ ...field })),
      nonce,
      payloadHash,
      payloadText,
      ...(request.requiresOneTimeApproval
        ? { requiresOneTimeApproval: true }
        : {}),
      ...(options?.runId ? { runId: options.runId } : {}),
      scope,
      summary: request.destination,
      title: request.question,
      toolName: approvalKey,
    };

    return new Promise<ToolApprovalDecisionV1>((resolve) => {
      let settled = false;
      const finish = (decision: ToolApprovalDecisionV1) => {
        if (settled) return;
        settled = true;
        resolve(decision);
      };

      const signal = options?.signal;
      const onAbort = () => {
        const active = this.#pending.get(approvalId);
        if (!active) return;
        this.#pending.delete(approvalId);
        active.cleanupAbort();
        this.#emitChanged();
        finish({ alwaysAllow: false, approved: false });
      };
      const cleanupAbort = () => {
        signal?.removeEventListener("abort", onAbort);
      };
      if (signal) {
        signal.addEventListener("abort", onAbort, { once: true });
      }

      this.#pending.set(approvalId, {
        cleanupAbort,
        ...(request.expectedHeadSha !== undefined
          ? { expectedHeadSha: request.expectedHeadSha }
          : {}),
        nonceHash: sha256Buffer(nonce),
        payloadHash,
        request,
        resolve: finish,
        scope,
        view,
      });
      this.#emitChanged();

      if (signal?.aborted) {
        onAbort();
      }
    });
  }

  /**
   * Resolves one pending approval after validating its `approvalId` and
   * constant-time `nonce`. Throws if the approval is missing, replayed, or has
   * a mismatched nonce.
   */
  public decide(input: ApprovalDecisionInputV1): {
    readonly pending: readonly ApprovalRequestViewV1[];
    readonly resolved: boolean;
    readonly sessionRules: readonly ApprovalSessionRuleV1[];
  } {
    if (
      typeof input.approvalId !== "string" ||
      input.approvalId.trim().length === 0
    ) {
      throw new TypeError("Approval identifier is invalid.");
    }
    if (typeof input.nonce !== "string" || input.nonce.trim().length === 0) {
      throw new TypeError("Approval nonce is required.");
    }
    if (!VALID_DECISIONS.has(input.decision)) {
      throw new TypeError("Approval decision is unsupported.");
    }

    const entry = this.#pending.get(input.approvalId);
    if (!entry) {
      throw new TypeError("Approval request is no longer pending.");
    }
    if (!timingSafeEqual(entry.nonceHash, sha256Buffer(input.nonce))) {
      throw new TypeError("Approval nonce is invalid.");
    }

    const rawPattern = input.commandPattern ?? input.pattern;
    if (
      entry.request.requiresOneTimeApproval &&
      (input.decision === "always_allow" ||
        input.decision === "allow_session" ||
        input.decision === "allow_pattern")
    ) {
      throw new TypeError("This action requires individual approval.");
    }
    let validatedPattern: string | undefined;
    if (input.decision === "allow_pattern") {
      validatedPattern = assertSafeCommandPattern(rawPattern);
    }

    // Validate optional bounds before consuming the pending entry.
    const decisionBounds = validateDecisionBounds(input);
    const baseResourceScope = buildSessionResourceScope(entry.scope);
    let sessionGrantScope: ApprovalResourceScopeV1 | undefined;
    if (
      input.decision === "allow_session" ||
      input.decision === "allow_pattern"
    ) {
      const candidateBase: ApprovalResourceScopeV1 = {
        ...baseResourceScope,
        ...(validatedPattern !== undefined
          ? { argumentPattern: validatedPattern }
          : {}),
      };
      const narrowed = narrowDecisionScope(candidateBase, decisionBounds);
      if (narrowed === null) {
        throw new TypeError(
          "Approval decision scope conflicts with the pending request scope.",
        );
      }
      sessionGrantScope = narrowed;
    }

    let denyGrantScope: ApprovalResourceScopeV1 | undefined;
    if (input.decision === "deny" && input.denyScope !== undefined) {
      denyGrantScope = validateAndNormalizeScope(input.denyScope, "deny");
    } else if (input.decision === "deny_session") {
      const rawDenyScope = input.denyScope ?? input.scope ?? baseResourceScope;
      denyGrantScope = validateAndNormalizeScope(
        {
          ...rawDenyScope,
          ...(decisionBounds.expiresAt !== undefined
            ? { expiresAt: decisionBounds.expiresAt }
            : {}),
          ...(decisionBounds.maxUses !== undefined
            ? { maxUses: decisionBounds.maxUses }
            : {}),
        },
        "deny",
      );
    }

    this.#pending.delete(input.approvalId);
    entry.cleanupAbort();

    const now = this.#now().toISOString();
    switch (input.decision) {
      case "deny": {
        let deniedByGrantId: string | undefined;
        if (denyGrantScope !== undefined) {
          const denyRecord: MutableApprovalGrantRecord = {
            createdAt: now,
            effect: "deny",
            id: `grant_${randomUUID()}`,
            ...(input.reason ? { reason: input.reason } : {}),
            revoked: false,
            scope: denyGrantScope,
            source: "session",
            toolName: entry.view.toolName,
            useCount: 0,
            ...(denyGrantScope.maxUses !== undefined
              ? { usesRemaining: denyGrantScope.maxUses }
              : {}),
          };
          this.#grants.push(denyRecord);
          deniedByGrantId = denyRecord.id;
        }
        entry.resolve({
          alwaysAllow: false,
          approved: false,
          ...(deniedByGrantId !== undefined ? { deniedByGrantId } : {}),
          ...(input.reason ? { reason: input.reason } : {}),
        });
        break;
      }
      case "deny_session": {
        const denyRecord: MutableApprovalGrantRecord = {
          createdAt: now,
          effect: "deny",
          id: `grant_${randomUUID()}`,
          ...(input.reason ? { reason: input.reason } : {}),
          revoked: false,
          scope: denyGrantScope ?? baseResourceScope,
          source: "session",
          toolName: entry.view.toolName,
          useCount: 0,
          ...(denyGrantScope?.maxUses !== undefined
            ? { usesRemaining: denyGrantScope.maxUses }
            : {}),
        };
        this.#grants.push(denyRecord);
        entry.resolve({
          alwaysAllow: false,
          approved: false,
          deniedByGrantId: denyRecord.id,
          ...(input.reason ? { reason: input.reason } : {}),
        });
        break;
      }
      case "allow_once": {
        const blocked = this.#checkPolicyBlock(entry.request);
        if (blocked) {
          entry.resolve({
            alwaysAllow: false,
            approved: false,
            ...(blocked.deniedByGrantId !== undefined
              ? { deniedByGrantId: blocked.deniedByGrantId }
              : {}),
            reason: blocked.reason,
          });
          break;
        }
        const receipt = this.#issueExecutionReceipt({
          ...(entry.expectedHeadSha !== undefined
            ? { expectedHeadSha: entry.expectedHeadSha }
            : {}),
          ...(decisionBounds.expiresAt !== undefined
            ? { expiresAt: decisionBounds.expiresAt }
            : this.#policyCeiling?.expiresAt !== undefined
              ? { expiresAt: this.#policyCeiling.expiresAt }
              : {}),
          payloadHash: entry.payloadHash,
          request: entry.request,
        });
        entry.resolve({
          alwaysAllow: false,
          approved: true,
          consumeExecution: receipt.consumeExecution,
          ...(entry.expectedHeadSha !== undefined
            ? { expectedHeadSha: entry.expectedHeadSha }
            : {}),
          payloadHash: entry.payloadHash,
          receiptId: receipt.receiptId,
        });
        break;
      }
      case "allow_session": {
        const blocked = this.#checkPolicyBlock(entry.request);
        if (blocked) {
          entry.resolve({
            alwaysAllow: false,
            approved: false,
            ...(blocked.deniedByGrantId !== undefined
              ? { deniedByGrantId: blocked.deniedByGrantId }
              : {}),
            reason: blocked.reason,
          });
          break;
        }
        const grantScope = sessionGrantScope ?? baseResourceScope;
        const grantRecord = this.#recordSessionAllowGrant({
          createdAt: now,
          scope: grantScope,
          source: "session",
          toolName: entry.view.toolName,
        });
        const receipt = this.#issueExecutionReceipt({
          ...(entry.expectedHeadSha !== undefined
            ? { expectedHeadSha: entry.expectedHeadSha }
            : {}),
          ...(grantScope.expiresAt !== undefined
            ? { expiresAt: grantScope.expiresAt }
            : {}),
          grantId: grantRecord.id,
          payloadHash: entry.payloadHash,
          request: entry.request,
        });
        entry.resolve({
          alwaysAllow: false,
          approved: true,
          consumeExecution: receipt.consumeExecution,
          ...(entry.expectedHeadSha !== undefined
            ? { expectedHeadSha: entry.expectedHeadSha }
            : {}),
          grantId: grantRecord.id,
          payloadHash: entry.payloadHash,
          receiptId: receipt.receiptId,
        });
        break;
      }
      case "allow_pattern": {
        const blocked = this.#checkPolicyBlock(entry.request);
        if (blocked) {
          entry.resolve({
            alwaysAllow: false,
            approved: false,
            ...(blocked.deniedByGrantId !== undefined
              ? { deniedByGrantId: blocked.deniedByGrantId }
              : {}),
            reason: blocked.reason,
          });
          break;
        }
        const grantScope = sessionGrantScope ?? {
          ...baseResourceScope,
          ...(validatedPattern !== undefined
            ? { argumentPattern: validatedPattern }
            : {}),
        };
        const grantRecord = this.#recordSessionAllowGrant({
          createdAt: now,
          scope: grantScope,
          source: "pattern",
          toolName: entry.view.toolName,
        });
        const receipt = this.#issueExecutionReceipt({
          ...(entry.expectedHeadSha !== undefined
            ? { expectedHeadSha: entry.expectedHeadSha }
            : {}),
          ...(grantScope.expiresAt !== undefined
            ? { expiresAt: grantScope.expiresAt }
            : {}),
          grantId: grantRecord.id,
          payloadHash: entry.payloadHash,
          request: entry.request,
        });
        entry.resolve({
          alwaysAllow: false,
          approved: true,
          consumeExecution: receipt.consumeExecution,
          ...(entry.expectedHeadSha !== undefined
            ? { expectedHeadSha: entry.expectedHeadSha }
            : {}),
          grantId: grantRecord.id,
          payloadHash: entry.payloadHash,
          receiptId: receipt.receiptId,
        });
        break;
      }
      case "always_allow": {
        const blocked = this.#checkPolicyBlock(entry.request);
        if (blocked) {
          entry.resolve({
            alwaysAllow: false,
            approved: false,
            ...(blocked.deniedByGrantId !== undefined
              ? { deniedByGrantId: blocked.deniedByGrantId }
              : {}),
            reason: blocked.reason,
          });
          break;
        }
        if (canAlwaysAllowRuleKey(entry.view.toolName)) {
          this.#alwaysAllowedStore?.allowAlways(entry.view.toolName);
        }
        const receipt = this.#issueExecutionReceipt({
          ...(entry.expectedHeadSha !== undefined
            ? { expectedHeadSha: entry.expectedHeadSha }
            : {}),
          ...(this.#policyCeiling?.expiresAt !== undefined
            ? { expiresAt: this.#policyCeiling.expiresAt }
            : {}),
          payloadHash: entry.payloadHash,
          request: entry.request,
        });
        entry.resolve({
          alwaysAllow: true,
          approved: true,
          consumeExecution: receipt.consumeExecution,
          ...(entry.expectedHeadSha !== undefined
            ? { expectedHeadSha: entry.expectedHeadSha }
            : {}),
          payloadHash: entry.payloadHash,
          receiptId: receipt.receiptId,
        });
        break;
      }
    }

    this.#emitChanged();
    return {
      pending: this.listPending(),
      resolved: true,
      sessionRules: this.listSessionRules(),
    };
  }

  #recordSessionAllowGrant(input: {
    readonly createdAt: string;
    readonly scope: ApprovalResourceScopeV1;
    readonly source: "pattern" | "session";
    readonly toolName: string;
  }): MutableApprovalGrantRecord {
    const nowMs = this.#now().getTime();
    if (input.scope.maxUses === undefined) {
      const existing = this.#grants.find(
        (grant) =>
          grant.effect === "allow" &&
          grant.source === input.source &&
          grant.toolName === input.toolName &&
          grant.scope.maxUses === undefined &&
          isGrantActive(grant, nowMs) &&
          scopesEqual(grant.scope, input.scope),
      );
      if (existing) {
        existing.useCount += 1;
        return existing;
      }
    }
    const record: MutableApprovalGrantRecord = {
      createdAt: input.createdAt,
      effect: "allow",
      id: `rule_${randomUUID()}`,
      revoked: false,
      scope: input.scope,
      source: input.source,
      toolName: input.toolName,
      useCount: 1,
      ...(input.scope.maxUses !== undefined
        ? { usesRemaining: Math.max(0, input.scope.maxUses - 1) }
        : {}),
    };
    this.#grants.push(record);
    return record;
  }

  #checkPolicyBlock(
    request: ToolWriteRequestV1,
  ):
    { readonly deniedByGrantId?: string; readonly reason: string } | undefined {
    const now = this.#now();
    const denyOnly = this.#grants.filter((grant) => grant.effect === "deny");
    if (denyOnly.length > 0) {
      const denyEval = evaluateApprovalGrants(request, denyOnly, {
        now,
        toolKey: resolveApprovalRuleKey(request),
      });
      if (denyEval.denied) {
        return {
          ...(denyEval.deniedByGrantId !== undefined
            ? { deniedByGrantId: denyEval.deniedByGrantId }
            : {}),
          reason: denyEval.reason,
        };
      }
    }
    if (this.#policyCeiling !== undefined) {
      const ceilingCheck = requestSatisfiesScope(
        request,
        this.#policyCeiling,
        now,
      );
      if (!ceilingCheck.ok) {
        return {
          reason:
            ceilingCheck.reason ??
            "Request is outside the active approval policy ceiling.",
        };
      }
    }
    return undefined;
  }

  #issueExecutionReceipt(input: {
    readonly expectedHeadSha?: string;
    readonly expiresAt?: string;
    readonly grantId?: string;
    readonly payloadHash: string;
    readonly request: ToolWriteRequestV1;
  }): {
    readonly consumeExecution: (
      currentPayloadHash: string,
      currentHeadSha?: string,
    ) => ToolApprovalConsumeResultV1;
    readonly receiptId: string;
  } {
    const receiptId = `rcpt_${randomUUID()}`;
    const record: ExecutionReceiptRecord = {
      consumed: false,
      createdAt: this.#now().toISOString(),
      ...(input.expectedHeadSha !== undefined
        ? { expectedHeadSha: input.expectedHeadSha }
        : {}),
      ...(input.expiresAt !== undefined ? { expiresAt: input.expiresAt } : {}),
      ...(input.grantId !== undefined ? { grantId: input.grantId } : {}),
      payloadHash: input.payloadHash,
      receiptId,
      request: input.request,
    };
    this.#receipts.set(receiptId, record);
    const consumeExecution = (
      ...args: [currentPayloadHash: string, currentHeadSha?: string]
    ): ToolApprovalConsumeResultV1 =>
      this.#consumeReceipt(receiptId, args[0], args.length >= 2, args[1]);
    return { consumeExecution, receiptId };
  }

  #consumeReceipt(
    receiptId: string,
    currentPayloadHash: string,
    hasHeadShaArg: boolean,
    currentHeadSha?: string,
  ): ToolApprovalConsumeResultV1 {
    const receipt = this.#receipts.get(receiptId);
    if (!receipt || receipt.consumed) {
      return {
        ok: false,
        reason: "Approval execution receipt has already been consumed.",
      };
    }
    if (receipt.grantId !== undefined) {
      const grant = this.#grants.find((item) => item.id === receipt.grantId);
      if (
        grant?.revoked ||
        (receipt.grantId.startsWith("standing_") &&
          !this.#findStandingPermission(receipt.request, receipt.grantId))
      ) {
        receipt.consumed = true;
        this.#receipts.delete(receiptId);
        return {
          ok: false,
          reason: "Approval grant was revoked before execution.",
        };
      }
    }
    if (receipt.expiresAt !== undefined) {
      const expiresMs = Date.parse(receipt.expiresAt);
      if (Number.isNaN(expiresMs) || this.#now().getTime() >= expiresMs) {
        receipt.consumed = true;
        this.#receipts.delete(receiptId);
        return {
          ok: false,
          reason: "Approval execution receipt has expired.",
        };
      }
    }
    if (currentPayloadHash !== receipt.payloadHash) {
      return {
        ok: false,
        reason: "Tool payload changed after approval.",
      };
    }
    if (
      receipt.expectedHeadSha !== undefined &&
      (hasHeadShaArg || currentHeadSha !== undefined) &&
      currentHeadSha !== receipt.expectedHeadSha
    ) {
      return {
        ok: false,
        reason: "Repository HEAD SHA changed after approval.",
      };
    }
    const blocked = this.#checkPolicyBlock(receipt.request);
    if (blocked) {
      receipt.consumed = true;
      this.#receipts.delete(receiptId);
      return {
        ok: false,
        reason: blocked.reason,
      };
    }

    // Atomic single-use consumption in one synchronous JS turn.
    receipt.consumed = true;
    this.#receipts.delete(receiptId);
    return { ok: true };
  }

  #emitChanged(): void {
    if (this.#subscribers.size === 0) return;
    const snapshot: ApprovalBrokerChangeEventV1 = {
      pending: this.listPending(),
      sessionRules: this.listSessionRules(),
    };
    for (const subscriber of [...this.#subscribers]) {
      try {
        subscriber(snapshot);
      } catch {
        // One subscriber failing must not prevent other subscribers from updating.
      }
    }
  }
}

function buildSessionResourceScope(
  extracted: ApprovalResourceScopeV1,
): ApprovalResourceScopeV1 {
  return {
    ...(extracted.operation !== undefined
      ? { operation: extracted.operation }
      : {}),
    ...(extracted.permittedDomains !== undefined
      ? { permittedDomains: [...extracted.permittedDomains] }
      : {}),
    ...(extracted.projectId !== undefined
      ? { projectId: extracted.projectId }
      : {}),
    ...(extracted.targetBranch !== undefined
      ? { targetBranch: extracted.targetBranch }
      : {}),
    ...(extracted.targetOrigin !== undefined
      ? { targetOrigin: extracted.targetOrigin }
      : {}),
    ...(extracted.workspaceId !== undefined
      ? { workspaceId: extracted.workspaceId }
      : {}),
    ...(extracted.worktreePath !== undefined
      ? { worktreePath: extracted.worktreePath }
      : {}),
  };
}

function validateGrantToolName(value: unknown): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new TypeError("Approval grant toolName must be a non-empty string.");
  }
  return value.trim();
}

function validateAndNormalizeScope(
  scope: ApprovalResourceScopeV1 | undefined,
  effect: ApprovalGrantEffectV1,
): ApprovalResourceScopeV1 {
  if (!scope) return {};
  if (scope.expiresAt !== undefined) {
    if (
      typeof scope.expiresAt !== "string" ||
      Number.isNaN(Date.parse(scope.expiresAt))
    ) {
      throw new TypeError("Approval scope expiresAt must be a valid ISO date.");
    }
  }
  if (scope.maxUses !== undefined) {
    if (
      typeof scope.maxUses !== "number" ||
      !Number.isInteger(scope.maxUses) ||
      scope.maxUses < 1
    ) {
      throw new TypeError("Approval scope maxUses must be a positive integer.");
    }
  }
  let safePattern: string | undefined;
  if (scope.argumentPattern !== undefined) {
    safePattern =
      effect === "allow"
        ? assertSafeCommandPattern(scope.argumentPattern)
        : scope.argumentPattern.trim();
  }
  return normalizeApprovalScope({
    ...scope,
    ...(safePattern !== undefined ? { argumentPattern: safePattern } : {}),
  });
}

function validateDecisionBounds(
  input: ApprovalDecisionInputV1,
): ApprovalResourceScopeV1 {
  const combined: ApprovalResourceScopeV1 = {
    ...(input.scope ?? {}),
    ...(input.expiresAt !== undefined ? { expiresAt: input.expiresAt } : {}),
    ...(input.maxUses !== undefined ? { maxUses: input.maxUses } : {}),
  };
  const effect: ApprovalGrantEffectV1 =
    input.decision === "deny" || input.decision === "deny_session"
      ? "deny"
      : "allow";
  return validateAndNormalizeScope(combined, effect);
}

function narrowDecisionScope(
  base: ApprovalResourceScopeV1,
  bounds: ApprovalResourceScopeV1,
): ApprovalResourceScopeV1 | null {
  if (Object.keys(bounds).length === 0) return normalizeApprovalScope(base);
  return intersectApprovalScopes(base, bounds);
}

function cloneScope(scope: ApprovalResourceScopeV1): ApprovalResourceScopeV1 {
  return {
    ...scope,
    ...(scope.permittedDomains !== undefined
      ? { permittedDomains: [...scope.permittedDomains] }
      : {}),
  };
}

function snapshotGrant(record: MutableApprovalGrantRecord): ApprovalGrantV1 {
  return {
    createdAt: record.createdAt,
    effect: record.effect,
    id: record.id,
    ...(record.reason !== undefined ? { reason: record.reason } : {}),
    ...(record.revoked ? { revoked: true } : {}),
    scope: cloneScope(record.scope),
    source: record.source,
    toolName: record.toolName,
    useCount: record.useCount,
    ...(record.usesRemaining !== undefined
      ? { usesRemaining: record.usesRemaining }
      : {}),
  };
}

function toSessionRuleView(
  record: MutableApprovalGrantRecord,
): ApprovalSessionRuleV1 {
  return {
    createdAt: record.createdAt,
    effect: record.effect,
    ...(record.scope.expiresAt !== undefined
      ? { expiresAt: record.scope.expiresAt }
      : {}),
    id: record.id,
    kind: record.source === "pattern" ? "pattern" : "tool",
    ...(record.scope.maxUses !== undefined
      ? { maxUses: record.scope.maxUses }
      : {}),
    ...(record.scope.argumentPattern !== undefined
      ? { pattern: record.scope.argumentPattern }
      : {}),
    scope: cloneScope(record.scope),
    toolName: record.toolName,
    ...(record.usesRemaining !== undefined
      ? { usesRemaining: record.usesRemaining }
      : {}),
  };
}

function scopesEqual(
  a: ApprovalResourceScopeV1,
  b: ApprovalResourceScopeV1,
): boolean {
  return (
    a.projectId === b.projectId &&
    a.workspaceId === b.workspaceId &&
    a.worktreePath === b.worktreePath &&
    a.operation === b.operation &&
    a.argumentPattern === b.argumentPattern &&
    a.targetOrigin === b.targetOrigin &&
    a.targetBranch === b.targetBranch &&
    a.expiresAt === b.expiresAt &&
    a.maxUses === b.maxUses &&
    arraysEqual(a.permittedDomains, b.permittedDomains)
  );
}

function arraysEqual(
  a: readonly string[] | undefined,
  b: readonly string[] | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  return a.every((value, index) => value === b[index]);
}

function inferEffectClass(request: ToolWriteRequestV1): ApprovalEffectClassV1 {
  if (
    request.kind === "code.host_run" ||
    request.kind === "code.network_run" ||
    request.kind === "code.network_process" ||
    request.kind === "code.clone" ||
    request.kind === "git.fetch" ||
    request.kind === "git.pull"
  ) {
    return "network";
  }
  if (
    request.kind.startsWith("google.") ||
    request.kind.startsWith("microsoft.") ||
    request.kind.startsWith("github.") ||
    request.kind.startsWith("notion.") ||
    request.kind.startsWith("mcp.")
  ) {
    return "external";
  }
  return "write";
}

function sha256Buffer(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}
