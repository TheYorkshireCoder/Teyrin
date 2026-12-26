# ADR-0006: Workspace and source scope

- Status: accepted
- Date: 2026-08-11
- Owners: Teyrin maintainers
- Related epic: Epic 7 - workspace and source model
- Security review: completed

## Decision

Teyrin owns versioned `Workspace`, `SourceRoot`, `SourceObject`, `SourceChunk`,
`SourceVersion`, `PermissionSnapshot`, and citation contracts. The local-first
index keeps canonical local paths private to its source-root record; citations
expose only an opaque source identifier, safe relative locator, checksum,
version and user-facing title.

Every workspace and retrieval operation requires the exact tenant, user and
workspace scope. A query first checks workspace ownership, then excludes
deleted, unextracted or permission-revoked sources before lexical or
deterministic-vector scoring. Scores are never used to widen candidate scope.
The first index supports UTF-8 text documents only and uses an in-memory,
replaceable store with explicit source/version/checksum state.

## Consequences

ADR-0021 replaces the founder-alpha singleton selection with a durable
principal-owned workspace catalogue. Every source grant remains bound to the
exact workspace ID in the authenticated session. Creating or selecting a
workspace never copies an existing grant; archived workspaces cannot retrieve.

Local source-root selection remains a user-mediated grant. Connector roots,
binary/OCR extraction, persistent database/vector storage, cloud sync, and
semantic embeddings are deferred. Any replacement store must preserve the
scope-first query contract and source-permission lineage.
