# ADR-0030: Generated Office artifacts through the isolated worker

- Status: accepted
- Date: 2026-08-14
- Owners: Teyrin maintainers
- Related epic: Epic 11 experience and memory completion
- Security review: architecture/security gate completed on 2026-08-14

## Context

Teyrin already creates a mapped DOCX and render-verified PDF through the fixed,
no-egress document worker. People also expect an explicit request in Chat or
Work to produce a downloadable Excel workbook or PowerPoint presentation
without first visiting Files. Sending arbitrary model-authored scripts,
templates, commands or host paths to the worker would cross the canonical host
and artifact trust boundaries.

## Decision

The repository adds version two of the document-generation contract alongside
the existing mapped-document contract. Version two accepts only one of two
closed structured content shapes: a bounded table for an XLSX workbook, or a
bounded title/slide/bullet structure for a PPTX presentation. Electron main
owns intent recognition, identifiers, scope, task lifecycle, limits, recipe
selection and persistence. The renderer supplies only ordinary chat text.

The existing isolated WSL worker receives the structured request on standard
input and supports exactly `xlsx.create-render-v2` and
`pptx.create-render-v2`. It constructs a flat OpenDocument source internally,
converts it using the pinned LibreOffice installation, validates the resulting
OOXML archive for traversal, macros, ActiveX, embedded objects and external
relationships, converts a PDF copy, and renders page previews. Network remains
absent. No arbitrary executable, argument, path, macro, template or package is
accepted from the caller.

Untrusted worker output is accepted only after strict schema validation,
request/result binding, byte-count and SHA-256 recomputation, media/recipe
matching, a structural pass and at least one rendered preview. The verified
XLSX or PPTX bytes and previews are then encrypted in the canonical artifact
vault under exact tenant/user/workspace scope. Chat returns only the safe
artifact projection. Files is a library for already-created outputs, not the
primary creation workflow.

## Consequences

- Explicit Chat and Work requests can create verified DOCX/PDF/XLSX/PPTX
  outputs and return them inline.
- Version one mapped DOCX/PDF records remain readable without migration.
- Spreadsheet formula execution, VBA, external data connections, arbitrary
  layouts and model-authored code remain unsupported.
- Higher-fidelity branded templates can be added only as pinned, reviewed
  repository assets with their own structural and rendered golden tests.
- No new runtime dependency or external trust domain is introduced.

## Rejected alternatives

- Generate Office files in the renderer: exposes content and file authority to
  the untrusted UI process.
- Let the model emit Python, JavaScript or LibreOffice commands: creates an
  unbounded execution boundary and makes output policy non-deterministic.
- Copy third-party document skills: the audited OpenCowork nested skills are
  not licensed for Teyrin reuse and do not own Teyrin's trust model.
- Store only the PDF rendition: fails the user's requirement for an editable
  native Office artifact.
