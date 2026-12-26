# ADR-0015: Microsoft evidence v3 atomic baseline and cursor persistence

- Status: accepted
- Date: 2026-08-12
- Owners: Teyrin maintainers
- Related epic: Epic 9R - Foundation Hardening and Integrated Vertical Slice
- Security review: completed (Sol-required)

## Context

Microsoft evidence state persists selected roots and cursors but not the
normalised evidence/index to which a cursor refers. After restart, an unchanged
delta can preserve a cursor while the in-memory index has forgotten historical
evidence, causing loss or inconsistent retrieval.

## Decision

Evidence state v3 persists encrypted normalised records, tombstones, selected
root baseline generation/digest/completeness, and each root cursor atomically
through `LocalStateStore`. Startup rebuilds the in-memory index from verified
durable records. A cursor is accepted only with a complete matching baseline;
legacy or incomplete cursor state is reset and rebuilt before delta use.
Deselection purges the root's records and cursor; permission loss writes a
tombstone and removes future retrieval. Sync rollback restores records,
baseline, and cursor together.

Token exchange, refresh, Graph fetch and body consumption share bounded
per-attempt and overall deadlines. Cancellation releases the serialized
evidence operation queue into an explicit retry or reauthorisation state.
OAuth and Graph bodies are read incrementally under response-size ceilings.

## Consequences

ADR-0009's encrypted evidence-state decision is superseded for durability
format and restart semantics; its delegated read/secret boundary continues.
Required golden evidence is: sync, search, restart, unchanged delta sync, and
the same source searchable exactly once. Deletion, deselection, permission
loss, baseline corruption, and persistence rollback are release-blocking test
cases. Interrupted multi-page sync, stalled request, oversized refresh body,
token revocation, and queue recovery after cancellation are also required.
