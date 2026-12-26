# ADR-0011: Encrypted transactional local state store

- Status: accepted
- Date: 2026-08-12
- Owners: Teyrin maintainers
- Related epic: Epic 9R - Foundation Hardening and Integrated Vertical Slice
- Security review: completed (Sol-required)

## Context

Several canonical founder-alpha stores are memory-only or use independent
NDJSON/JSON snapshots. They cannot jointly recover durable task, evidence,
memory, conversation, checkpoint, cache, and telemetry state, and incomplete
writes can separate a cursor from the evidence that makes it meaningful.

## Decision

Teyrin owns a versioned `LocalStateStore` implemented with the bundled Node 24
`node:sqlite` API: one database per local profile, WAL mode, `FULL`
synchronous durability, foreign keys, a bounded busy policy, `BEGIN IMMEDIATE`
transactions, startup integrity checking, and a fail-closed corruption state.

Sensitive payloads use AES-256-GCM under a profile key wrapped by Electron
`safeStorage`; authenticated additional data includes schema version, table,
canonical scope, resource ID, and sequence. HMAC-derived partition and
idempotency values prevent plaintext correlation across stored rows. Canonical
tables cover tasks/events, memory/events, conversations/events, checkpoints,
cache metadata, telemetry, and Microsoft evidence. The repository, not SQLite,
owns all canonical schemas and migrations.

## Consequences

ADR-0021 adds separately encrypted principal-scoped catalogue and preference
state. Workspace-partitioned rows retain their existing canonical scope and are
not relabelled during selection or migration.

This replaces founder-alpha NDJSON and separate JSON snapshots only through
explicit, testable migrations. Recovery verifies SQLite integrity and AEAD
authentication; an incomplete legacy final NDJSON record is discarded only when
its preceding valid chain verifies. Key loss, integrity failure, or migration
failure blocks retrieval and offers a rebuild/reauthorisation path rather than
silently using partial state. SQLite is a local implementation boundary, not a
future team/cloud database contract.
