# ADR-0050: Canonical durable chat run ownership

- Status: accepted for the founder-approved local R2 implementation
- Date: 2026-09-12
- Amended: 2026-09-13 for direct public-evidence receipts
- Owners: Teyrin maintainers
- Related package: audit remediation R2
- Extends: ADR-0014, ADR-0046, ADR-0049

## Context

The desktop previously attached an in-flight answer to the renderer's visible
message array. Main issued no durable logical run or attempt identity before
provider work, cancellation was bound only to a request identifier, and retry
created another user event. Sources and artifacts could also disappear on
navigation because their renderer projections were treated as ownership.

R2 must repair F02, the durable-state portion of F10, and only the related F15
lifecycle coupling. It must keep the existing conversation, task, bounded-loop,
document, workspace-source, connector, permission, and audit owners.

## Decision

`ChatRunRecordV1` is the repository-owned logical chat request. It binds one
immutable scope, conversation, user-event digest, safe request snapshot, and an
append-only sequence of at most four attempts. Every attempt has fresh task,
request, stream, checkpoint, and lease identities. The encrypted founder-state
repository validates every revision and hash link.

Electron main prepares the user event, run, first attempt, classification
attestation, and `task.created` in one transaction before provider work. Main
owns the active operation, an unguessable cancellation capability, the exact
sender and authenticated session, and the full conversation/run/attempt/task/
request/stream tuple. Retry accepts only a logical run ID and reuses the
original user-event anchor while creating a fresh attempt.

The ordinary and bounded-loop chat paths receive the same parent execution.
Review, document, and safe disabled-development responses complete that parent
instead of synthesizing another lifecycle. Terminal persistence is idempotent;
conflicting replay fails. Cancellation keeps the attempt lease until execution
settles. Startup marks every active attempt retryable after reconciling any
artifact already committed for its task.

Stream messages are sequenced and SHA-256 linked over the complete public
identity and canonical payload. Preload accepts only a contiguous chain for the
identity returned by main, ignores exact duplicates, and requires reload on a
gap, reorder, or conflicting duplicate. Renderer projections are retained by
canonical conversation/run while the visible conversation pointer changes.

Persisted sources and artifacts are locators. Workspace/local sources are
resolved by the workspace-file owner. Microsoft connector sources are read
again through the existing Microsoft adapter and must match current scope,
permission, source, version, checksum, and canonical locator. Same-run public
web sources must match immutable subordinate-loop evidence. Artifacts must
match exact scope, artifact/version/content hash, ready state, render
verification, and creating task. Failed validation withholds the item and the
conversation view reports its unavailable-source count.

Direct main-owned public research paths that do not execute the bounded model
tool loop use a separate PublicEvidenceReceiptV1 ledger. This does not extend
the closed ChatLoopEventV1 contract or its 2026-08-30 event set, so rollback
readers ignore the new table. The parent ChatRunAttemptV1.sourceLocators remain
the canonical source owner; the receipt is immutable supporting proof.

Each receipt is exactly run.prepared -> evidence.recorded -> run.completed. It
is written in the same transaction as the assistant event, parent terminal
attempt and task completion. Its deterministic identity binds scope,
conversation, parent run, parent attempt and task. Its anchors bind the active
user and assistant messages, its completion hash binds the saved assistant
message, and its manifest hash binds the ordered active search/fetch source set
and public classification. A partial, mixed, downgraded, inactive, private,
non-HTTPS, changed or parent-mismatched receipt restores no citation.

## Consequences

Navigation, cancellation, restart, retry, source restoration, and artifact
restoration no longer depend on renderer memory. New chat executions add an
encrypted run record; existing conversations remain readable and are not
eagerly migrated. Startup recovery reads all active runs in the current scope
and does not inherit the 100-item UI list limit.

The Microsoft exact-read method is a narrow addition to the existing adapter,
not a second source catalogue. It performs read-only provider requests and
returns no reusable credential. Development Agent remains compiled off. R3 and
all external-write authority remain outside this decision.

Rollback ignores the additive run records and new projection fields. It does
not delete or rewrite conversation history. A rollback must not attempt to
continue an R2 active attempt without the R2 owner.

Rollback also ignores the separate public-evidence receipt table. It never
indexes receipt events as bounded-loop runs, so the older closed loop reader
does not encounter an unsupported event.
