# ADR-0023: Isolated document worker and canonical artifact vault

- Status: accepted
- Date: 2026-08-13
- Owners: Teyrin maintainers
- Related epic: Epic 10 - document engine v1
- Security review: completed (Sol)

## Context

Epic 10 must create branded DOCX and PDF artifacts from approved templates,
extract bounded PDF text, render outputs, and prove structural and visual
quality. Office and PDF containers are attacker-controlled parser inputs. A
renderer, model, provider, or template must never gain host paths, reusable
secrets, shell authority, source permissions, or the ability to publish a file.

The repository already owns canonical workspace scope, task events, encrypted
local state, canonical filesystem grants, and a closed WSL2 sandbox-recipe
boundary. Creating a parallel document database, exposing raw conversion
commands, or running an untrusted template directly in Electron main would
violate those decisions.

## Decision

Teyrin owns versioned `Artifact`, `ArtifactVersion`, `TemplateDefinition`,
`DocumentJob`, `SourceManifest`, and `VerificationReport` contracts. Every
record is immutably bound to tenant, user, workspace, task, content hash,
classification, provenance, and producing recipe/tool versions. Provider or
library types never enter these contracts.

Electron main is the local authority. It derives scope from the authenticated
session, issues artifact/version/job identifiers, resolves an approved
template, and persists encrypted canonical artifact bytes and metadata. The
renderer receives safe summaries and preview bytes only. It cannot submit
scope, host paths, executables, environment, output locations, verification
results, source lineage, or worker policy.

Untrusted document processing runs in the dedicated Teyrin WSL2 guest through
fixed, versioned, no-egress recipes. The host starts one reviewed entrypoint as
the non-root `teyrin` account in a fresh PID/mount/network namespace with a
minimal environment, resource limits, bounded framed stdin/stdout, cancellation,
and a declared output manifest. No broad Windows mount, package installation at
job time, arbitrary command, macro execution, external relationship fetch, or
persistent job directory is allowed.

The initial approved pipelines are:

1. Import and validate a macro-free `.docx` template. Reject path traversal,
   duplicate ZIP entries, excessive entry count/expanded size/compression ratio,
   encryption, macros, ActiveX/OLE, `altChunk`, DDE fields, external
   relationships, embedded packages, and undeclared content controls.
2. Map typed values only into tagged Teyrin content controls. Values are text,
   tables, or bounded lists validated by a template field schema; raw OOXML,
   HTML, field codes, relationships, and scripts are prohibited. Fixed branding
   parts are hash-compared before and after mapping.
3. Create PDF only from a structurally valid DOCX through pinned LibreOffice.
   Extract PDF text through pinned Poppler after page, byte, encryption,
   attachment, JavaScript/action, and timeout checks. OCR and fillable forms are
   excluded from v1.
4. Render DOCX/PDF to bounded page PNGs inside the guest. Electron main
   independently verifies output count, sizes, media types, hashes, page limits,
   placeholder absence, and the worker manifest before accepting a version.

Founder-alpha artifact bytes and previews are stored as bounded base64 payloads
inside the existing scope-bound encrypted transactional `LocalStateStore`.
This avoids a second key hierarchy. A later object-store/blob adapter may
replace the byte payload without changing canonical contracts. Saving outside
app-owned state is an explicit user-initiated Save As operation in Electron
main; it writes the already verified immutable bytes selected by artifact ID.
There is no connector upload or save-back authority in Epic 10.

Templates are approved per workspace. Import uses the canonical filesystem
grant policy and a native file picker; a template is not executable policy.
Creating an artifact always emits task lifecycle and artifact/verification
events. Completion is prohibited until structural checks and every expected
render page have passed.

## Consequences

- The worker can be replaced without migrating canonical artifact records.
- Template fidelity is measurable: protected part hashes, required fields,
  unresolved placeholders, structural checks, render page count, and visual
  goldens are durable evidence.
- WSL2 remains a founder-alpha isolation boundary. Wider release still requires
  the existing HCS/Hyper-V review.
- LibreOffice and Poppler are pinned guest-image dependencies and must be
  recorded with exact versions/licences before provisioning. No job can install
  or update them.
- DOCX macro documents, encrypted PDFs, OCR, forms, XLSX, PPTX, document editing,
  connector upload/save-back, and external writes are deferred.
- Rollback disables the document capability, retains encrypted prior versions,
  and restores the previous signed/pinned guest image and contract reader.
