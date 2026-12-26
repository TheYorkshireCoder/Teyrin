# ADR-0047: Bounded review evidence retention, membership and run cancellation

- Status: accepted for PR #89 on 2026-09-02; implementation is merge-ready.
- Date: 2026-09-01 (accepted 2026-09-02)
- Owners: Teyrin maintainers
- Related epic: Epic 11F recovery / review-run reliability
- Related ADRs: ADR-0011, ADR-0015, ADR-0032, ADR-0035, ADR-0046

## Context

The repository review path can be long-running and can capture many immutable
evidence generations. The previous implementation used independently timed
stages and a coarse working index. A late provider or tool completion could
outlive the user-visible run, repeated generations could evict another grant's
history, and rendering a workspace summary could decrypt the whole evidence
store. Historical review references also needed a durable way to address the
exact snapshot they cited.

Mission Control additionally needs to project failures without allowing raw
provider/task identifiers or diagnostics to cross the main-process boundary.

## Decision

1. **One review controller.** Each review run has one absolute monotonic
   deadline, one shared `AbortSignal`, a current stage, and an opaque lease.
   Every nested provider/search/review stage receives the same signal and
   deadline. Cancellation and timeout are terminal. A lease remains occupied
   until a non-cooperative operation settles, preventing a duplicate run from
   racing the old one. Late completions cannot commit success.

2. **Confirmation lifetime.** Native repository-grant, confidential-egress and
   paid-review confirmations are part of the same controller lifetime. The
   initiating session, target grant and signal are checked again after a dialog
   resolves, so a stale approval has no effect.

3. **Atomic, prospective retention.** Before writing a generation, the main
   repository computes the next snapshot and evidence indexes. Each grant is
   ranked independently by `createdAt` and stable ID; a snapshot is retained
   when it is among the bounded newest generations for any represented grant.
   The incoming generation is always reserved, the global cap is deterministic,
   and evidence is removed only when no retained snapshot references it. If
   legacy membership is unknown, retention keeps the snapshot/evidence rather
   than guessing. Index replacement and immutable writes occur in one existing
   `LocalStateStore` transaction.

4. **Explicit snapshot membership.** Every new generation writes a versioned,
   sorted membership record, including an empty generation. Reads use that
   record and verify each envelope's snapshot locator. Legacy rows are read via
   a conservative one-time fallback only when explicit membership is absent;
   malformed membership fails closed. Historical snapshot and evidence rows are
   not destroyed, so an exact prior review can still resolve its snapshot ID.

5. **Summary V2 and current projections.** Capture writes a strict per-snapshot
   summary partitioned by grant and evidence family, with freshness, revocation
   and truncation counts. Summary construction starts from snapshot components,
   so a valid empty component is known zero rather than unknown. Current Change
   Map and GitHub health use only the newest valid complete snapshot per active
   grant; retained older snapshots stay available for audit/history.

6. **One-time working-index reconciliation.** A bounded,
   `DeveloperEvidenceWorkingSetReconciliationV1` marker plans and replaces
   only the broad working evidence index. It backfills provable legacy
   membership, preserves immutable rows, is restart-safe and checks cancellation
   before the final transaction. Startup schedules it after the shell is usable;
   an incomplete or failed attempt leaves the old index authoritative.

7. **Bounded Mission Control failures.** Failed run projections carry only the
   closed `MissionControlFailureCodeV1` vocabulary. Raw task/provider error
   strings are mapped in main and are never persisted or rendered as a failure
   reason. The renderer maps unknown codes to a safe generic message.

8. **Privacy wording.** The memory surface explains that saved information can
   be used in future work and is shared only according to the selected model and
   privacy settings. This is explanatory copy, not a new authority or egress
   grant.

## Consequences

- A review has one auditable lifetime and cancellation boundary rather than
  several races. Non-cooperative providers still consume their lease until
  settlement, but cannot mutate the completed run.
- The working indexes stay bounded without sacrificing direct historical
  addressability. Append-only encrypted state and existing scope/permission
  checks remain the source of truth.
- Summary reads are constant in the number of evidence payloads, while old
  pre-membership snapshots are reported conservatively until migrated.
- The closed failure vocabulary intentionally loses provider-specific detail;
  diagnostics remain an internal troubleshooting concern and are not part of
  the Mission Control contract.

## Alternatives rejected

- Independent per-stage timers: they permit nested work to outlive the parent
  and make timeout ownership ambiguous.
- Deleting old evidence rows: it breaks audit/history and makes prior review
  citations unaddressable.
- A global newest-N snapshot list: it lets a busy grant evict another grant's
  history.
- Reconstructing membership by scanning on every read: it is unbounded and
  causes summary rendering to scale with encrypted payload volume.
- Passing raw failure strings to the renderer: it leaks provider diagnostics and
  makes the contract open-ended.

## Rollback

Disable the recovery path at the main-owned review entry point and stop new
generation writes. Existing versioned membership, summaries and indexes remain
readable by their validators; no destructive data migration is required. Any
future schema change needs a new ADR and an explicit migration/rollback plan.
