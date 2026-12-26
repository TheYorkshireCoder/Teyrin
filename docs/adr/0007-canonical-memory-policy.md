# ADR-0007: Canonical memory policy and event model

- Status: accepted
- Date: 2026-08-11
- Owners: Teyrin maintainers
- Related epic: Epic 8 - memory v1
- Security review: completed (Sol-required gate)

## Context

Memory influences future model behaviour and can outlive both a conversation and
the model that observed it. Treating chat summaries, embeddings, provider state,
or retrieved instructions as canonical memory would create scope, poisoning,
portability, and temporal-correctness failures.

## Decision

Teyrin owns the versioned `MemoryRecord`, `MemoryEvent`, scope, provenance,
confirmation, retrieval, and `MemoryContextPackage` contracts. Every attempted
write passes through one deterministic policy engine. Records are projections;
their history is an append-only, hash-chained event stream.

Every record has exactly one primary scope, tenant, provenance set, confidence,
classification, temporal validity, and policy version. Scope and evidence
permission are filtered before ranking. Provider/model identifiers are absent
from canonical memory and context packages.

Explicit user requests may commit non-sensitive private/workspace memory.
Untrusted content and assistant inference can only create candidates, and
shared, team, organisation, sensitive, procedural, identity/relationship, and
policy-like changes require confirmation. A lower-trust conflict cannot replace
a higher-trust active record; it becomes a visible dispute. Supersession,
expiry, deletion, and source revocation preserve history while removing records
from future retrieval.

## Consequences

The first store is in-memory and replaceable. It provides deterministic lexical
and set-vector scoring to prove policy and model independence before embeddings
or graph storage are introduced. Persistent encrypted storage, retention/legal
hold, team role administration, graph adapters, and learned procedures require
later reviewed epics. Any replacement must replay the event history and preserve
scope-first filtering and the confirmation matrix.

## Rejected alternatives

- Provider-managed memory: not portable and not independently auditable.
- Conversation summaries as memory: confuses compaction with durable truth.
- Embedding-store metadata as policy: filtering after similarity search can leak
  cross-scope content.
- Destructive overwrite: loses temporal and conflict evidence.
