# ADR-0008: Derived context efficiency boundary

- Status: accepted
- Date: 2026-08-11
- Owners: Teyrin maintainers
- Related epic: Epic 8A - context efficiency engine
- Security review: completed (Sol-required gate)

## Context

Long conversations and repeatedly processed sources make model requests slow and
expensive. Provider-side prompt caching alone cannot provide portable behaviour,
permission revocation, deterministic budgets, or reliable source attribution.
Treating a summary or cache as canonical would also collapse the separation
between conversation history, memory, evidence, policy, and task state.

## Decision

Teyrin owns an append-only, hash-chained conversation event history. Checkpoint
summaries are versioned derived projections with exact event hashes and source
pointers; they are invalidated when covered content is corrected, deleted, or
revoked. They never become canonical memory or replace the source events.

A deterministic context compiler assembles separately typed layers in the order
system/policy, task state, memory, recent conversation, checkpoint, source
evidence, and tool schemas. Scope and source permission are filtered before
selection. The compiler enforces a hard token budget, keeps required layers,
and admits both sides of a relevant contradiction as one atomic bundle.

Application caches are content-addressed by tenant, workspace, source, source
version, artifact kind, and SHA-256 content hash. Reads recheck permission.
Deletion, source revision, permission revocation, and retention expiry invalidate
entries. Provider prompt caching is a capability-and-policy decision with route,
classification, identical-response, and retention controls; it is never a
source of truth. Telemetry records token, cache, cost, latency, and quality
effects without storing prompt content.

The initial estimator is a deterministic conservative character estimator. It
is an explicitly replaceable boundary: future provider tokenisers may improve
packing but must preserve hard-budget enforcement and deterministic golden-task
behaviour for a fixed tokenizer/version.

## Consequences

Context packages are reproducible for the same timestamp, inputs, policy, and
compiler version, regardless of the selected model. Cache hits cannot bypass
scope or permission checks. More compact packages remain explainable through
item IDs, omissions, source pointers, and metrics. Persistent event/cache
storage and provider-specific tokenisers require reviewed adapters rather than
changes to canonical contracts.

## Rejected alternatives

- Provider prompt caching as the primary design: provider-specific and unable to
  guarantee deletion or permission semantics.
- Destructive conversation summarisation: loses correction, audit, and citation
  evidence.
- One undifferentiated prompt blob: makes policy ordering and omissions opaque.
- Similarity-first cache or retrieval: risks cross-scope and revoked-content
  disclosure before authorisation is evaluated.
