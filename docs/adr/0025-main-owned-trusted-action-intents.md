# ADR-0025: Main-owned trusted action intents

- Status: accepted
- Date: 2026-08-14
- Owners: Teyrin maintainers
- Related epic: Epic 11 - trusted actions
- Security review: completed (Sol-required architecture gate)

## Context

Teyrin can now retrieve evidence, create verified local artifacts, and schedule
read-only work. It must gain a reusable approval foundation before any
connector, browser, desktop, or automation path can make an external change.
Renderer input, model output, retrieved evidence, and connector suggestions are
untrusted proposals, not write authority. A generic confirmation dialog cannot
bind an approval to a stable scope, exact destination, or retriable operation.

## Decision

Teyrin owns versioned `ActionIntentV1`, `ActionPolicyDecisionV1`,
`ActionApprovalV1`, `ActionExecutionRecordV1`, `ActionVerificationV1`, and
`ActionAuditEventV1` contracts. Electron main derives the authenticated
tenant/user/workspace/device/session boundary, task identity, capability grant,
destination, payload hash, request fingerprint, idempotency partition, policy
version, expiry, and risk tier. The renderer, model, source, research adapter,
and sandbox can only submit a scope-free typed draft; they cannot supply a
risk tier, approval state, canonical destination, idempotency identity, or
verification result.

The canonical lifecycle is:

`proposed -> awaiting_approval -> approved -> executing -> succeeded_unverified -> verified`

with terminal alternatives `rejected`, `expired`, `cancelled`, and
`reconciliation_required`. Policy derives a tier from a closed action kind and
destination classification: observe (0), prepare (1), reversible internal (2),
external/destructive (3), or critical (4). Tier 4 is refused. Tier 3 always
requires an exact native approval; Tier 2 is approval-required in founder alpha
unless a future reviewed policy says otherwise. An approval contains the
canonical payload hash, expiry, action revision, session epoch, preview hash,
and policy decision hash. Any material mutation creates a new revision and
invalidates prior approval.

State is encrypted and transactionally stored through `LocalStateStore`,
partitioned by canonical scope plus action ID. Append-only audit events use a
hash chain. Idempotency is bound to scope, device, grant, task, action kind,
destination, and canonical payload fingerprint. A matching retry returns its
existing outcome; changed input using a key is rejected. An executor may run
only after a current approval and creates a durable `executing` event before
any side effect. Ambiguous results become `reconciliation_required`, never an
automatic retry. Verification is a typed repository-owned interface; it must
query a system-of-record adapter before marking an action verified. A
compensating action is a separate intent with its own policy and approval.

Epic 11 introduces no external write executor. It delivers the closed policy,
approval, audit, idempotency, reconciliation, and verification seams, plus an
honest desktop action tray. Epic 12 can add narrowly scoped Microsoft write
adapters only through this boundary.

## Consequences

- No model, schedule, remote bridge, connector, browser, or renderer path can
  send, publish, upload, delete, or change permissions directly.
- Approval UI always presents a safe projection: action, destination, data
  summary, reversibility, risk, expiry, and verification status, never secrets
  or raw provider diagnostics.
- Action records retain encrypted audit history. Hard deletion and central
  retention remain future decisions.
- New executors must provide a versioned destination parser, canonical payload
  builder, idempotency strategy, verifier, failure/reconciliation behaviour,
  and adversarial tests before they are registered.

## Rejected alternatives

- Renderer-owned approval flags or modal state: forgeable and not durable.
- Model-approved tool calls: lets untrusted output define its own authority.
- Retrying an uncertain remote write: can duplicate consequential actions.
- A generic web/host command executor: violates the closed capability model.
