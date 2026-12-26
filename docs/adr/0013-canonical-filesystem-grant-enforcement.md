# ADR-0013: Canonical filesystem grant enforcement

- Status: accepted
- Date: 2026-08-12
- Owners: Teyrin maintainers
- Related epic: Epic 9R - Foundation Hardening and Integrated Vertical Slice
- Security review: completed (Sol-required)

## Context

Lexical `resolve`/`relative` containment permits a source path to appear below
a selected root while a symlink, Windows junction/reparse point, case variant,
or time-of-check/time-of-use change directs access elsewhere. Workspace import
and host-bridge reads must share one policy rather than make independent path
interpretations.

## Decision

One repository-owned canonical filesystem grant policy is used by
`WorkspaceSourceIndex`, the host bridge, and every local file operation. It
records a native canonical root, resolves canonical targets with realpath,
uses `lstat` to reject symlinks, junctions and all reparse points at grant and
target traversal, performs Windows-normalised case-aware containment, then
opens and validates the selected file handle before reading. Opaque grant and
source IDs—not host paths—are indexed, cited, and audited.

Every operation has an explicit byte ceiling and reads incrementally from the
validated handle. Metadata checked before opening is revalidated against the
handle identity before content is accepted. Native filesystem errors are
mapped to redacted product error codes so a caller holding only an opaque grant
does not receive canonical host paths. Legacy migration readers accept a
canonical grant plus relative path, never an unrestricted host path.

## Consequences

Imports that cannot prove containment fail closed. Tests cover symlink,
junction/reparse-point, case-normalisation, traversal, file growth beyond the
limit, missing-file redaction, and deterministic replacement/TOCTOU attempts
on Windows. Raw host shell remains prohibited. Platform-specific
canonicalisation is isolated behind the grant policy so a future sandboxed
filesystem adapter has the same contract.
