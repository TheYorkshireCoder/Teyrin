# ADR-0028: Canonical workspace files and chat attachments

- Status: accepted
- Date: 2026-08-14
- Owners: Teyrin maintainers
- Related work: Epic 11 experience and artifact extension
- Security review: Sol design gate accepted 2026-08-14

## Context

Teyrin currently has a verified DOCX/PDF artifact vault and an in-memory,
text-only local source index. That is not enough for a normal work experience:
users need to attach an existing file to a chat, save useful files to a
workspace, retrieve prior outputs in Files, and create a spreadsheet or deck
through the same trusted product path. A renderer-owned file upload or a second
file database would bypass the canonical workspace, filesystem-grant,
classification and provider-egress rules.

## Decision

Electron main owns one versioned `WorkspaceFileV1` and `ChatAttachmentV1`
catalogue over the existing encrypted `LocalStateStore`. Each record is bound
to canonical tenant, user and workspace scope; each chat attachment also has an
immutable conversation origin. Main creates all identifiers, hashes, revisions,
classification, provenance and lifecycle events. The renderer receives only a
safe summary and opaque identifier; it never receives or submits a host path,
stored byte payload, source scope, classification, extraction result or
provider-eligibility claim.

Native file selection is main-owned. Local selection first creates or uses the
existing canonical `FilesystemGrant`, then reads a single validated file
through that grant. Directory import, path traversal, symlink/junction/reparse
escape, MIME trust by filename, and silent retry are refused. The importer
records an immutable content hash, verified media type, byte count and source
provenance. At-rest bytes and derived bounded text are encrypted in the same
scope-bound local state store; no raw local path is persisted in the catalogue,
shown in a citation, sent to a model or handed to a worker.

An attachment initially has the `chat_only` destination. It may be used only by
its originating conversation after an explicit main-owned confirmation showing
the exact safe file summary, selected provider profile and effective
classification. `workspace_knowledge` is a separate, explicit promotion that
creates a canonical workspace source version after extraction and makes the
file eligible for scoped retrieval. Promotion never retroactively changes an
already-created chat attachment. Delete removes the safe index entry and adds
an encrypted tombstone; it cannot be continued or re-promoted. Existing
append-only audit state remains under the current retention boundary.

Only fixed, versioned, no-egress document-worker recipes may parse a supported
file type. Each recipe declares accepted media types, input/output/page/byte
limits, required structural checks and a derived-content contract. Main fails
closed when a request requires a capability that has no eligible recipe,
provider profile or approved classification route. It may not silently omit an
attachment, fall back to a lower classification, or substitute a different
format.

Artifact generation extends the existing canonical artifact vault rather than
writing files directly from chat. DOCX/PDF, XLSX and PPTX support is added only
as separately declared fixed recipes with format-specific structural and visual
verification. A request reports an honest `ready`, `needs_information`,
`unsupported`, `failed`, or `verification_failed` outcome; it never calls a
generic template a finished professional document. Files is the workspace
library for artifacts and saved workspace files. Creation belongs in the one
composer and work flow.

## Consequences

- Attachment, source, memory, artifact and provider egress classification are
  derived together under ADR-0016; an attachment cannot create a parallel
  lower-trust path.
- All chat/work file actions use the existing authenticated session, workspace
  epoch, conversation-origin and task-event boundaries.
- New parsers and office renderers require a pinned recipe, source/licence
  ledger entry, adversarial container tests and updated worker SBOM before
  registration. No renderer-side library or arbitrary host executable is
  permitted.
- Existing in-memory `WorkspaceSourceIndex` becomes a compatibility retrieval
  projection. Durable workspace-file records, not an additional UI cache, own
  the canonical import lifecycle.
- Folder import, OCR, macros, encrypted documents, connector save-back, and
  external publishing remain outside this decision until separately approved.

## Rejected alternatives

- Browser/renderer file bytes and paths as product state: cannot prove the
  filesystem grant or session scope.
- A generic file-conversion command or broad host shell: violates the fixed
  recipe and no-raw-host-execution boundary.
- Sending every attachment straight to the selected model: leaks data and
  bypasses classification/profile eligibility.
- A new attachment database or external file store: duplicates canonical
  workspace/artifact state and encryption authority.
