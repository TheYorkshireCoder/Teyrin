# ADR-0003: Append-only task event runtime

- Status: accepted
- Date: 2026-08-11
- Owners: Teyrin maintainers
- Related epic: Epic 4 - task event runtime
- Security review: completed

## Decision

`TaskRun` state is derived from an append-only, versioned event stream scoped
to tenant, user, and workspace. The initial development store is a file-backed
NDJSON ledger with idempotency keys and strict lifecycle validation; it is a
replaceable local implementation, not the future production database.

Events cannot be appended after a terminal state. Tool completion requires a
prior tool-start event. A duplicate idempotency key returns the original event,
which permits restart/retry without repeating a completed step.

## Consequences

The control-plane timeline endpoint requires all three scope values and returns
the safe projection, never hidden reasoning. PostgreSQL persistence, durable
leases, and distributed concurrency are deferred and require a migration ADR.
