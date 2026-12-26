# ADR-0012: Task event v2 scope, integrity chain, and idempotency

- Status: accepted
- Date: 2026-08-12
- Owners: Teyrin maintainers
- Related epic: Epic 9R - Foundation Hardening and Integrated Vertical Slice
- Security review: completed (Sol-required)

## Context

The file-backed task ledger partitions only by task ID, stores scope outside the
event, accepts a caller's scope when reading prior events, and treats an
idempotency-key collision as safe without comparing its request. Concurrent
append and a truncated final NDJSON line are not safely recoverable.

## Decision

Task event contract version `2026-08-12` embeds immutable `tenantId`, `userId`,
and `workspaceId` in every event. An event contains `id`, `taskId`, scope,
sequence, occurrence time, idempotency key, canonical request hash, previous
event hash, event hash, and validated payload. Hashes are SHA-256 over canonical
JSON; the event hash includes the previous hash. Storage partitions by canonical
scope and task ID, derives read authority before lookup, and never relabels a
stored event using a caller input.

Task and tool lifecycles are typed rather than inferred from arbitrary payload
labels. Tasks end exactly once in `task.completed`, `task.failed`, or
`task.cancelled`. A tool call must move from `tool.started` to exactly one of
`tool.completed` or `tool.failed`; a terminal tool event without one matching
active start is invalid.

Append runs in one SQLite transaction with sequence allocation, lifecycle and
terminal-state validation, chain update, and idempotency insertion. An idempotency key is
unique for scope/task/key and permanently bound to its request hash: same hash
returns the original result; a changed request is a conflict. Duplicate tool
completion is rejected even when a lifecycle retry is otherwise valid.

## Consequences

ADR-0003 is superseded for event representation, local store implementation,
and idempotency semantics; its event-derived task-state principle continues.
Migration verifies legacy records before conversion; an incomplete final line
is recovered by discarding it only after verifying the valid prefix, otherwise
the task partition is quarantined. Required coverage includes cross-tenant,
cross-user, cross-workspace, restart, concurrent append, cancellation, tool
completion without start, duplicate/concurrent completion, request-change, and
truncated-write cases. Every runtime exit path must prove that one durable task
terminal was committed before it reports completion.
