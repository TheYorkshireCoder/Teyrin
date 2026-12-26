import { createHash, randomUUID } from "node:crypto";

import {
  ACTION_INTENT_V1_CONTRACT_VERSION,
  assertActionDraftV1,
  assertActionIntentV1,
  assertCanonicalScopeV2,
  riskForActionKindV1,
  type ActionApprovalV1,
  type ActionDraftV1,
  type ActionIntentV1,
  type ActionStatusV1,
  type ActionVerificationV1,
  type CanonicalScopeV2,
} from "@teyrin/contracts";
import type {
  LocalStateStore,
  LocalStateTransaction,
} from "@teyrin/local-state";

const ACTION_TABLE = "trusted_actions";
const ACTION_LEDGER_RESOURCE = "action_ledger";
const ACTION_POLICY_VERSION = "action-policy/2026-08-14";
const ACTION_TTL_MS = 5 * 60_000;

/** Version of durable execution-lease audit metadata on command executions. */
export const ACTION_EXECUTION_LEASE_CONTRACT_VERSION = "2026-12-21" as const;
/**
 * Hard ceiling on how long an already-started command execution may remain
 * eligible to record its terminal receipt after the pre-dispatch approval TTL
 * elapses (15m sandbox limit + 1m process-tree shutdown margin).
 */
export const MAX_COMMAND_EXECUTION_RUNTIME_MS = 16 * 60_000;

/**
 * Only command-execution kinds whose approval was validated at dispatch may
 * record a legitimate late completion after approval TTL expiry. Non-coding
 * consequential actions (email, deletion, posting, merging, permissions, etc.)
 * remain strictly bound to approval TTL.
 */
const LATE_COMPLETION_ALLOWED_KINDS: ReadonlySet<ActionIntentV1["kind"]> =
  new Set(["code.host_run", "code.network_run"]);

export type ActionExecutionOutcomeKindV1 =
  | "completed"
  | "failed"
  | "interrupted"
  | "revoked"
  | "stopped"
  | "timed_out"
  | "unknown";

export interface ActionExecutionLeaseV1 {
  readonly actionId: string;
  readonly actionRevision: number;
  readonly approvalExpiresAt: string;
  readonly contractVersion: typeof ACTION_EXECUTION_LEASE_CONTRACT_VERSION;
  readonly deviceId: string;
  readonly executionId: string;
  readonly kind: ActionIntentV1["kind"];
  readonly lateCompletionPolicy: "approval_ttl_only" | "command_execution_only";
  readonly maxExecutionRuntimeMs: number;
  readonly payloadHash: string;
  readonly policyDecisionHash: string;
  readonly scope: CanonicalScopeV2;
  readonly sessionEpoch: number;
  readonly startedAt: string;
}

export interface ActionExecutionCompletionBindingV1 {
  readonly executionId: string;
  readonly outcomeKind?: ActionExecutionOutcomeKindV1;
  readonly payloadHash?: string;
  readonly policyDecisionHash?: string;
  readonly revision?: number;
  readonly runtimeLimitMs?: number;
}

export interface ActionReconciliationDetailsV1 {
  readonly executionId?: string;
  readonly outcomeKind?: ActionExecutionOutcomeKindV1;
  readonly reason?: string;
}

export interface ActionExecutionStartResultV1 {
  readonly action: ActionIntentV1;
  readonly executionId: string;
  readonly lease: ActionExecutionLeaseV1;
}

type ActionAuditTypeV1 =
  | "action.approved"
  | "action.cancelled"
  | "action.expired"
  | "action.execution_started"
  | "action.proposed"
  | "action.reconciliation_required"
  | "action.revised"
  | "action.verified";

interface ActionLedgerEventV1 {
  readonly action: ActionIntentV1;
  readonly approval?: ActionApprovalV1;
  readonly eventHash: string;
  readonly executionLease?: ActionExecutionLeaseV1;
  readonly id: string;
  readonly occurredAt: string;
  readonly previousHash?: string;
  readonly reconciliation?: ActionReconciliationDetailsV1;
  readonly type: ActionAuditTypeV1;
  readonly verification?: ActionVerificationV1;
}

export interface ActionAuthorityContextV1 {
  readonly deviceId: string;
  readonly sessionEpoch: number;
  readonly scope: CanonicalScopeV2;
}

export interface ActionSummaryV1 {
  readonly actionId: string;
  readonly destinationLabel: string;
  readonly expiresAt: string;
  readonly kind: ActionIntentV1["kind"];
  readonly preview: string;
  readonly requiresApproval: boolean;
  readonly riskTier: number;
  readonly status: ActionStatusV1;
  readonly taskId: string;
  readonly updatedAt: string;
}

export class ActionConflictError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "ActionConflictError";
  }
}

export class ActionPolicyError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "ActionPolicyError";
  }
}

/**
 * Repository-owned encrypted action ledger. It intentionally has no external
 * executor: Epic 11 establishes approval/reconciliation before Epic 12 adds
 * a connector write adapter.
 */
export class TrustedActionRepositoryV1 {
  readonly #now: () => Date;
  readonly #scope: CanonicalScopeV2;
  readonly #store: LocalStateStore;
  #warmPromise: Promise<void> | undefined;
  /**
   * The history this process has already checked, from the first event. It is
   * only used while its last event is still the one saved in that place, so a
   * rolled back write can never be believed.
   */
  #verified: readonly ActionLedgerEventV1[] = [];

  public constructor(
    store: LocalStateStore,
    scope: CanonicalScopeV2,
    now: () => Date = () => new Date(),
  ) {
    assertCanonicalScopeV2(scope, "Trusted-action repository scope");
    this.#store = store;
    this.#scope = { ...scope };
    this.#now = now;
  }

  public propose(
    draft: ActionDraftV1,
    authority: ActionAuthorityContextV1,
  ): ActionIntentV1 {
    assertActionDraftV1(draft);
    this.#assertAuthority(authority);
    const requestFingerprint = sha256(stableJson({ draft, authority }));
    return this.#store.transaction((transaction) => {
      const replay = transaction.byIdempotency<ActionLedgerEventV1>(
        ACTION_TABLE,
        this.#scope,
        ACTION_LEDGER_RESOURCE,
        draft.idempotencyKey,
      );
      if (replay) {
        if (
          replay.payload.action.idempotencyFingerprint !== requestFingerprint
        ) {
          throw new ActionConflictError(
            "Action idempotency key was reused with a changed request.",
          );
        }
        return replay.payload.action;
      }
      const now = this.#now().toISOString();
      const riskTier = riskForActionKindV1(draft.kind);
      const requiresApproval = riskTier >= 2;
      const policy = {
        decisionHash: sha256(
          stableJson({
            actionKind: draft.kind,
            policyVersion: ACTION_POLICY_VERSION,
            requiresApproval,
            riskTier,
          }),
        ),
        policyVersion: ACTION_POLICY_VERSION,
        reasonCode: requiresApproval
          ? ("approval_required" as const)
          : ("prepare_allowed" as const),
        requiresApproval,
        riskTier,
      };
      const action: ActionIntentV1 = {
        actionId: `action_${randomUUID()}`,
        contractVersion: ACTION_INTENT_V1_CONTRACT_VERSION,
        createdAt: now,
        destinationLabel: draft.destinationLabel.trim(),
        deviceId: authority.deviceId,
        expiresAt: new Date(
          this.#now().getTime() + ACTION_TTL_MS,
        ).toISOString(),
        idempotencyFingerprint: requestFingerprint,
        kind: draft.kind,
        payload: draft.payload,
        payloadHash: sha256(stableJson(draft.payload)),
        policy,
        preview: draft.preview.trim(),
        previewHash: sha256(draft.preview.trim()),
        revision: 1,
        scope: this.#scope,
        sessionEpoch: authority.sessionEpoch,
        status: requiresApproval ? "awaiting_approval" : "approved",
        taskId: draft.taskId,
        updatedAt: now,
      };
      assertActionIntentV1(action);
      return this.#append(
        transaction,
        action,
        "action.proposed",
        draft.idempotencyKey,
      );
    });
  }

  public list(): readonly ActionSummaryV1[] {
    return [...this.#currentActions().values()]
      .map(toSummary)
      .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
  }

  public get(actionId: string): ActionIntentV1 {
    return this.#requireAction(actionId);
  }

  public approve(
    actionId: string,
    authority: ActionAuthorityContextV1,
  ): ActionIntentV1 {
    this.#assertAuthority(authority);
    return this.#store.transaction((transaction) => {
      const current = this.#requireAction(actionId, transaction);
      this.#assertCurrent(current, authority);
      if (current.status === "approved") return current;
      if (current.status !== "awaiting_approval") {
        throw new ActionConflictError("Action is not awaiting approval.");
      }
      const now = this.#now().toISOString();
      const approval: ActionApprovalV1 = {
        actionId: current.actionId,
        actionRevision: current.revision,
        actorUserId: this.#scope.userId,
        approvedAt: now,
        contractVersion: ACTION_INTENT_V1_CONTRACT_VERSION,
        deviceId: authority.deviceId,
        expiresAt: current.expiresAt,
        payloadHash: current.payloadHash,
        policyDecisionHash: current.policy.decisionHash,
        previewHash: current.previewHash,
        sessionEpoch: authority.sessionEpoch,
      };
      const approved = {
        ...current,
        status: "approved" as const,
        updatedAt: now,
      };
      assertActionIntentV1(approved);
      return this.#append(
        transaction,
        approved,
        "action.approved",
        `approve_${current.actionId}_${current.revision}_${current.payloadHash.slice(0, 20)}`,
        approval,
      );
    });
  }

  public revise(
    actionId: string,
    draft: ActionDraftV1,
    authority: ActionAuthorityContextV1,
  ): ActionIntentV1 {
    assertActionDraftV1(draft);
    this.#assertAuthority(authority);
    return this.#store.transaction((transaction) => {
      const current = this.#requireAction(actionId, transaction);
      this.#assertCurrent(current, authority);
      if (current.kind !== draft.kind || current.taskId !== draft.taskId) {
        throw new ActionPolicyError("Action kind and task are immutable.");
      }
      const changed = {
        ...current,
        destinationLabel: draft.destinationLabel.trim(),
        expiresAt: new Date(
          this.#now().getTime() + ACTION_TTL_MS,
        ).toISOString(),
        idempotencyFingerprint: sha256(stableJson({ draft, authority })),
        payload: draft.payload,
        payloadHash: sha256(stableJson(draft.payload)),
        preview: draft.preview.trim(),
        previewHash: sha256(draft.preview.trim()),
        revision: current.revision + 1,
        status: current.policy.requiresApproval
          ? ("awaiting_approval" as const)
          : ("approved" as const),
        updatedAt: this.#now().toISOString(),
      };
      assertActionIntentV1(changed);
      return this.#append(
        transaction,
        changed,
        "action.revised",
        `revise_${current.actionId}_${changed.revision}_${changed.payloadHash.slice(0, 20)}`,
      );
    });
  }

  public cancel(
    actionId: string,
    authority: ActionAuthorityContextV1,
  ): ActionIntentV1 {
    this.#assertAuthority(authority);
    return this.#transition(
      actionId,
      authority,
      "cancelled",
      "action.cancelled",
    );
  }

  /** An executor may call this only after obtaining a current exact approval. */
  public beginExecution(
    actionId: string,
    authority: ActionAuthorityContextV1,
  ): ActionIntentV1 {
    return this.beginExecutionWithLease(actionId, authority).action;
  }

  /**
   * Atomically validates exact current approval at dispatch, transitions the
   * action to `executing`, and records a durable execution lease binding any
   * later completion or reconciliation receipt to this exact running attempt.
   */
  public beginExecutionWithLease(
    actionId: string,
    authority: ActionAuthorityContextV1,
    options?: { readonly maxRuntimeMs?: number },
  ): ActionExecutionStartResultV1 {
    this.#assertAuthority(authority);
    return this.#store.transaction((transaction) => {
      const current = this.#requireAction(actionId, transaction);
      this.#assertAuthorityMatchesAction(current, authority);
      if (
        [
          "cancelled",
          "executing",
          "expired",
          "reconciliation_required",
          "rejected",
          "verified",
        ].includes(current.status)
      ) {
        throw new ActionConflictError(
          "Action cannot be retried until its outcome is reconciled.",
        );
      }
      this.#assertCurrent(current, authority);
      if (current.policy.requiresApproval && current.status !== "approved") {
        throw new ActionPolicyError(
          "Action requires an exact current approval.",
        );
      }
      if (current.status !== "approved") {
        throw new ActionConflictError("Action is not executable.");
      }
      const startedAt = this.#now().toISOString();
      const requestedRuntime = options?.maxRuntimeMs;
      const maxExecutionRuntimeMs =
        requestedRuntime !== undefined && Number.isFinite(requestedRuntime)
          ? Math.min(
              Math.max(1_000, Math.floor(requestedRuntime)),
              MAX_COMMAND_EXECUTION_RUNTIME_MS,
            )
          : MAX_COMMAND_EXECUTION_RUNTIME_MS;
      const lease: ActionExecutionLeaseV1 = {
        actionId: current.actionId,
        actionRevision: current.revision,
        approvalExpiresAt: current.expiresAt,
        contractVersion: ACTION_EXECUTION_LEASE_CONTRACT_VERSION,
        deviceId: authority.deviceId,
        executionId: `exec_${randomUUID()}`,
        kind: current.kind,
        lateCompletionPolicy: LATE_COMPLETION_ALLOWED_KINDS.has(current.kind)
          ? "command_execution_only"
          : "approval_ttl_only",
        maxExecutionRuntimeMs,
        payloadHash: current.payloadHash,
        policyDecisionHash: current.policy.decisionHash,
        scope: { ...this.#scope },
        sessionEpoch: authority.sessionEpoch,
        startedAt,
      };
      const action = this.#append(
        transaction,
        {
          ...current,
          status: "executing",
          updatedAt: startedAt,
        },
        "action.execution_started",
        `execute_${current.actionId}_${current.revision}_${current.payloadHash.slice(0, 20)}`,
        undefined,
        undefined,
        lease,
      );
      return { action, executionId: lease.executionId, lease };
    });
  }

  public getExecutionLease(
    actionId: string,
  ): ActionExecutionLeaseV1 | undefined {
    this.#requireAction(actionId);
    const events = this.#rows().filter(
      (event) =>
        event.action.actionId === actionId &&
        event.type === "action.execution_started",
    );
    return structuredClone(events.at(-1)?.executionLease);
  }

  public markReconciliationRequired(
    actionId: string,
    authority: ActionAuthorityContextV1,
    details?: ActionReconciliationDetailsV1,
  ): ActionIntentV1 {
    this.#assertAuthority(authority);
    return this.#store.transaction((transaction) => {
      const current = this.#requireAction(actionId, transaction);
      this.#assertAuthorityMatchesAction(current, authority);
      if (
        ["verified", "cancelled", "expired", "rejected"].includes(
          current.status,
        )
      ) {
        throw new ActionConflictError("Action is already terminal.");
      }
      const lease = this.#latestExecutionLease(
        transaction,
        current.actionId,
        current.revision,
      );
      if (
        details?.executionId !== undefined &&
        (!lease || details.executionId !== lease.executionId)
      ) {
        throw new ActionPolicyError(
          "Reconciliation receipt does not match the active execution.",
        );
      }
      if (current.status === "reconciliation_required") {
        return current;
      }
      // Once an execution has already started, recording an ambiguous, failed,
      // stopped, or interrupted outcome must always succeed even after the
      // pre-dispatch approval TTL elapses so it cannot stay orphaned in
      // `executing`. Reconciliation never grants permission to start again.
      if (
        current.status !== "executing" &&
        current.status !== "succeeded_unverified"
      ) {
        this.#assertCurrent(current, authority);
      }
      const reconciliation: ActionReconciliationDetailsV1 | undefined = details
        ? {
            ...(details.executionId !== undefined
              ? { executionId: details.executionId }
              : {}),
            ...(details.outcomeKind !== undefined
              ? { outcomeKind: details.outcomeKind }
              : {}),
            ...(details.reason !== undefined
              ? { reason: details.reason.slice(0, 300) }
              : {}),
          }
        : lease
          ? { executionId: lease.executionId, outcomeKind: "unknown" }
          : undefined;
      return this.#append(
        transaction,
        {
          ...current,
          status: "reconciliation_required",
          updatedAt: this.#now().toISOString(),
        },
        "action.reconciliation_required",
        `action_reconciliation_required_${current.actionId}_${lease?.executionId ?? current.revision}`,
        undefined,
        undefined,
        undefined,
        reconciliation,
      );
    });
  }

  /**
   * Transitions abandoned `executing` actions for this authority (e.g. after a
   * process crash or app restart) into `reconciliation_required` so no action
   * remains orphaned and none can be automatically retried.
   */
  public reconcileAbandonedExecutions(
    authority: ActionAuthorityContextV1,
    reason = "Execution was interrupted by a restart or lost connection.",
  ): readonly ActionIntentV1[] {
    this.#assertAuthority(authority);
    const candidates = [...this.#currentActions().values()].filter(
      (action) =>
        action.status === "executing" &&
        action.deviceId === authority.deviceId &&
        action.sessionEpoch === authority.sessionEpoch,
    );
    const reconciled: ActionIntentV1[] = [];
    for (const action of candidates) {
      const lease = this.getExecutionLease(action.actionId);
      reconciled.push(
        this.markReconciliationRequired(action.actionId, authority, {
          ...(lease ? { executionId: lease.executionId } : {}),
          outcomeKind: "interrupted",
          reason,
        }),
      );
    }
    return reconciled;
  }

  public verify(
    actionId: string,
    authority: ActionAuthorityContextV1,
    verification: ActionVerificationV1,
    binding?: ActionExecutionCompletionBindingV1,
  ): ActionIntentV1 {
    this.#assertAuthority(authority);
    return this.#store.transaction((transaction) => {
      const current = this.#requireAction(actionId, transaction);
      this.#assertAuthorityMatchesAction(current, authority);
      if (current.status === "verified") {
        const priorVerified = this.#actionEvents(transaction, current.actionId)
          .reverse()
          .find((event) => event.type === "action.verified")?.verification;
        if (
          priorVerified &&
          priorVerified.verificationHash !== verification.verificationHash
        ) {
          throw new ActionConflictError(
            "Conflicting execution receipt rejected.",
          );
        }
        throw new ActionConflictError(
          "Action execution was already finalized.",
        );
      }
      if (
        current.status !== "executing" &&
        current.status !== "succeeded_unverified"
      ) {
        throw new ActionConflictError(
          "Only a completed action can be verified.",
        );
      }
      if (
        verification.actionId !== current.actionId ||
        verification.result !== "verified"
      ) {
        throw new ActionPolicyError("Verification does not prove this action.");
      }
      const lease = this.#latestExecutionLease(
        transaction,
        current.actionId,
        current.revision,
      );
      if (binding) {
        if (!lease || binding.executionId !== lease.executionId) {
          throw new ActionPolicyError(
            "Execution receipt does not match the active execution.",
          );
        }
        if (
          binding.payloadHash !== undefined &&
          binding.payloadHash !== current.payloadHash
        ) {
          throw new ActionPolicyError(
            "Execution receipt payload does not match.",
          );
        }
        if (
          binding.revision !== undefined &&
          binding.revision !== current.revision
        ) {
          throw new ActionPolicyError(
            "Execution receipt revision does not match.",
          );
        }
        if (
          binding.policyDecisionHash !== undefined &&
          binding.policyDecisionHash !== current.policy.decisionHash
        ) {
          throw new ActionPolicyError(
            "Execution receipt policy does not match.",
          );
        }
        if (
          binding.outcomeKind !== undefined &&
          binding.outcomeKind !== "completed"
        ) {
          throw new ActionPolicyError(
            "Non-completed execution outcome cannot be verified.",
          );
        }
      }
      const nowMs = this.#now().getTime();
      if (Date.parse(current.expiresAt) <= nowMs) {
        const eligibleForLateCommandCompletion =
          lease !== undefined &&
          lease.lateCompletionPolicy === "command_execution_only" &&
          binding !== undefined &&
          binding.executionId === lease.executionId &&
          lease.actionRevision === current.revision &&
          lease.payloadHash === current.payloadHash &&
          lease.policyDecisionHash === current.policy.decisionHash;
        if (!eligibleForLateCommandCompletion) {
          throw new ActionPolicyError("Action approval has expired.");
        }
        const effectiveRuntimeCeilingMs = Math.min(
          binding.runtimeLimitMs ?? lease.maxExecutionRuntimeMs,
          lease.maxExecutionRuntimeMs,
          MAX_COMMAND_EXECUTION_RUNTIME_MS,
        );
        if (nowMs - Date.parse(lease.startedAt) > effectiveRuntimeCeilingMs) {
          throw new ActionPolicyError(
            "Action execution exceeded its maximum runtime limit.",
          );
        }
      }
      return this.#append(
        transaction,
        {
          ...current,
          status: "verified",
          updatedAt: this.#now().toISOString(),
        },
        "action.verified",
        `verify_${current.actionId}_${lease?.executionId ?? current.revision}_${verification.verificationHash.slice(0, 20)}`,
        undefined,
        verification,
      );
    });
  }

  public audit(actionId: string): readonly ActionLedgerEventV1[] {
    this.#requireAction(actionId);
    return structuredClone(
      this.#rows().filter((event) => event.action.actionId === actionId),
    );
  }

  #transition(
    actionId: string,
    authority: ActionAuthorityContextV1,
    status: ActionStatusV1,
    type: ActionAuditTypeV1,
  ): ActionIntentV1 {
    return this.#store.transaction((transaction) => {
      const current = this.#requireAction(actionId, transaction);
      this.#assertCurrent(current, authority);
      if (
        ["verified", "cancelled", "expired", "rejected"].includes(
          current.status,
        )
      ) {
        throw new ActionConflictError("Action is already terminal.");
      }
      return this.#append(
        transaction,
        { ...current, status, updatedAt: this.#now().toISOString() },
        type,
        `${type.replaceAll(".", "_")}_${current.actionId}_${current.revision}`,
      );
    });
  }

  #append(
    transaction: LocalStateTransaction,
    action: ActionIntentV1,
    type: ActionAuditTypeV1,
    idempotencyKey: string,
    approval?: ActionApprovalV1,
    verification?: ActionVerificationV1,
    executionLease?: ActionExecutionLeaseV1,
    reconciliation?: ActionReconciliationDetailsV1,
  ): ActionIntentV1 {
    assertActionIntentV1(action);
    const previousHash = transaction.latestHistory<ActionLedgerEventV1>(
      ACTION_TABLE,
      this.#scope,
      ACTION_LEDGER_RESOURCE,
    )?.payload.eventHash;
    const payload = {
      action,
      ...(approval ? { approval } : {}),
      ...(executionLease ? { executionLease } : {}),
      id: `action_event_${randomUUID()}`,
      occurredAt: this.#now().toISOString(),
      ...(previousHash ? { previousHash } : {}),
      ...(reconciliation ? { reconciliation } : {}),
      type,
      ...(verification ? { verification } : {}),
    };
    const event: ActionLedgerEventV1 = {
      ...payload,
      eventHash: sha256(stableJson(payload)),
    };
    transaction.appendHistory({
      idempotencyKey,
      payload: event,
      resourceId: ACTION_LEDGER_RESOURCE,
      scope: this.#scope,
      table: ACTION_TABLE,
    });
    return action;
  }

  /**
   * Pre-warms and verifies the action audit chain in small yielded chunks so
   * large histories (e.g. 28,000+ entries) never freeze the main event loop
   * when the first command runs after launch.
   */
  public warmVerifiedChain(chunkSize = 400): Promise<void> {
    if (this.#verified.length > 0) return Promise.resolve();
    if (this.#warmPromise) return this.#warmPromise;
    const boundedChunk = Math.max(50, Math.min(2_000, Math.trunc(chunkSize)));
    this.#warmPromise = (async () => {
      try {
        const collected: ActionLedgerEventV1[] = [];
        let afterSequence = 0;
        let previousHash: string | undefined;
        while (true) {
          if (this.#verified.length > 0) return;
          const page = this.#store.listHistoryPage<ActionLedgerEventV1>(
            ACTION_TABLE,
            this.#scope,
            ACTION_LEDGER_RESOURCE,
            afterSequence,
            boundedChunk,
          );
          if (page.length === 0) break;
          const payloads = page.map((row) => row.payload);
          assertLedgerChain(payloads, previousHash);
          previousHash = payloads.at(-1)?.eventHash;
          collected.push(...payloads);
          afterSequence = page.at(-1)!.sequence;
          if (page.length < boundedChunk) break;
          await new Promise<void>((resolve) => setImmediate(resolve));
        }
        if (this.#verified.length === 0 && collected.length > 0) {
          this.#verified = collected;
        }
      } catch {
        // Leave #verified empty so #rows() performs a full fail-closed check on demand.
      } finally {
        this.#warmPromise = undefined;
      }
    })();
    return this.#warmPromise;
  }

  /**
   * Every event, with the chain checked. Each approved command reads this
   * several times, so only events added since the last check are read again;
   * anything unexpected falls back to checking the whole chain.
   */
  #rows(reader: LedgerReader = this.#store): readonly ActionLedgerEventV1[] {
    const newest = reader.latestHistory<ActionLedgerEventV1>(
      ACTION_TABLE,
      this.#scope,
      ACTION_LEDGER_RESOURCE,
    );
    const known = this.#verified;
    const added = newest ? newest.sequence - known.length : -1;
    if (newest && known.length > 0 && added >= 0) {
      // Always include the last known event, to prove it is still the one saved.
      const tail = reader
        .tailHistory<ActionLedgerEventV1>(
          ACTION_TABLE,
          this.#scope,
          ACTION_LEDGER_RESOURCE,
          added + 1,
        )
        .map((row) => row.payload);
      const last = known.at(-1)!;
      if (tail.length === added + 1 && tail[0]?.eventHash === last.eventHash) {
        assertLedgerChain(tail, last.previousHash);
        if (added > 0) this.#verified = [...known, ...tail.slice(1)];
        return this.#verified;
      }
    }
    const events = reader
      .list<ActionLedgerEventV1>(
        ACTION_TABLE,
        this.#scope,
        ACTION_LEDGER_RESOURCE,
      )
      .map((row) => row.payload);
    assertLedgerChain(events, undefined);
    this.#verified = events;
    return events;
  }

  #currentActions(): Map<string, ActionIntentV1> {
    const current = new Map<string, ActionIntentV1>();
    for (const event of this.#rows())
      current.set(event.action.actionId, event.action);
    return current;
  }

  #requireAction(actionId: string, reader?: LedgerReader): ActionIntentV1 {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(actionId)) {
      throw new TypeError("Action identifier is invalid.");
    }
    const action = this.#rows(reader).findLast(
      (event) => event.action.actionId === actionId,
    )?.action;
    if (!action)
      throw new ActionPolicyError("Action is unavailable in this scope.");
    // A copy, so no caller can change the checked history.
    return structuredClone(action);
  }

  #assertAuthority(authority: ActionAuthorityContextV1): void {
    assertCanonicalScopeV2(authority.scope, "Action authority scope");
    if (
      authority.scope.tenantId !== this.#scope.tenantId ||
      authority.scope.userId !== this.#scope.userId ||
      authority.scope.workspaceId !== this.#scope.workspaceId
    ) {
      throw new ActionPolicyError(
        "Action authority scope does not match repository scope.",
      );
    }
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(authority.deviceId)) {
      throw new TypeError("Action authority device is invalid.");
    }
    if (
      !Number.isSafeInteger(authority.sessionEpoch) ||
      authority.sessionEpoch < 1
    ) {
      throw new TypeError("Action authority session epoch is invalid.");
    }
  }

  #actionEvents(reader: LedgerReader, actionId: string): ActionLedgerEventV1[] {
    return this.#rows(reader).filter(
      (event) => event.action.actionId === actionId,
    );
  }

  #latestExecutionLease(
    reader: LedgerReader,
    actionId: string,
    revision: number,
  ): ActionExecutionLeaseV1 | undefined {
    return this.#actionEvents(reader, actionId).findLast(
      (event) =>
        event.type === "action.execution_started" &&
        event.executionLease?.actionRevision === revision,
    )?.executionLease;
  }

  #assertAuthorityMatchesAction(
    action: ActionIntentV1,
    authority: ActionAuthorityContextV1,
  ): void {
    if (
      action.deviceId !== authority.deviceId ||
      action.sessionEpoch !== authority.sessionEpoch
    ) {
      throw new ActionPolicyError("Action authority is no longer current.");
    }
  }

  #assertCurrent(
    action: ActionIntentV1,
    authority: ActionAuthorityContextV1,
  ): void {
    this.#assertAuthorityMatchesAction(action, authority);
    if (Date.parse(action.expiresAt) <= this.#now().getTime()) {
      throw new ActionPolicyError("Action approval has expired.");
    }
  }
}

type LedgerReader = Pick<
  LocalStateTransaction,
  "latestHistory" | "list" | "tailHistory"
>;

/** Checks that events follow on from each other and none has been changed. */
function assertLedgerChain(
  events: readonly ActionLedgerEventV1[],
  start: string | undefined,
): void {
  let previousHash = start;
  for (const event of events) {
    const { eventHash, ...payload } = event;
    if (
      payload.previousHash !== previousHash ||
      sha256(stableJson(payload)) !== eventHash
    ) {
      throw new ActionPolicyError("Trusted-action audit chain is invalid.");
    }
    assertActionIntentV1(event.action);
    previousHash = eventHash;
  }
}

function toSummary(action: ActionIntentV1): ActionSummaryV1 {
  return {
    actionId: action.actionId,
    destinationLabel: action.destinationLabel,
    expiresAt: action.expiresAt,
    kind: action.kind,
    preview: action.preview,
    requiresApproval: action.policy.requiresApproval,
    riskTier: action.policy.riskTier,
    status: action.status,
    taskId: action.taskId,
    updatedAt: action.updatedAt,
  };
}

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, item]) => `${JSON.stringify(key)}:${stableJson(item)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}
