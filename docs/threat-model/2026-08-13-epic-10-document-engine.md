# Threat model - Epic 10 document engine v1

## Scope

Canonical artifact/template state, encrypted local artifact persistence,
macro-free DOCX template mapping, bounded PDF extraction/creation, isolated
rendering, preview, open and explicit Save As. Scheduling, connector upload,
save-back, Office automation, external writes and raw shell are excluded.

## Assets and actors

- tenant/user/workspace/task scope and source permission lineage;
- approved template branding, field schema and protected-part hashes;
- source contents, generated DOCX/PDF bytes and page previews;
- artifact versions, source manifest, verification evidence and task events;
- local profile encryption key and worker/sandbox policy;
- malicious source/template/PDF content, compromised renderer, model output,
  local unprivileged process, and faulty/compromised conversion library.

## Attack paths, controls and gates

| Attack path                                                                    | Canonical control                                                                                                               | Required verification                                                        | Release gate                                                        |
| ------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| ZIP traversal/bomb or malformed OOXML exhausts host                            | Worker-only parsing; entry/count/expanded-byte/ratio/time/process limits; no host paths                                         | traversal, duplicate entry, huge ratio, malformed XML and cancellation tests | zero unbounded parser input in Electron main                        |
| Macro, DDE, OLE, ActiveX, external relationship or `altChunk` executes/fetches | macro-free DOCX allow-list; external relationships and active content rejected; network namespace has no egress                 | adversarial template corpus and fetch spy                                    | every active-content fixture fails closed                           |
| PDF JavaScript/action, attachment, encryption or parser bomb                   | bounded preflight; encrypted/active/embedded PDFs rejected; Poppler only in disposable guest                                    | malicious PDF, page/byte/time and crash recovery tests                       | worker survives and next clean job succeeds                         |
| Model value injects OOXML/field code/relationship                              | typed field values escaped as data; raw markup and undeclared fields prohibited                                                 | XML/HTML/field-code injection fixtures                                       | branding parts and relationship graph unchanged                     |
| Branding or template structure silently drifts                                 | protected-part and section/style/theme/header/footer/media hashes; structural validator; render goldens                         | fixed-template hash and visual diff tests                                    | no unresolved field or protected-part drift                         |
| Forged renderer scope/path/verification/source manifest                        | exact IPC sender/session capability; main derives scope/IDs/template/lineage and recomputes all hashes                          | cross-scope, forged path/status/hash and stale-session tests                 | no renderer-owned authority field accepted                          |
| Artifact bytes leak at rest or across workspace                                | existing encrypted LocalStateStore with scope/resource AAD; exact workspace queries; bounded safe summaries                     | ciphertext, swap, restart and cross-workspace tests                          | foreign artifact/template ID fails closed                           |
| Worker escapes to host or inherits credentials                                 | fixed entrypoint, non-root, PID/mount/network namespaces, no Windows mounts, minimal environment, no job install                | command/path/env injection, mount, egress and secret-marker tests            | no raw shell or reusable secret reaches guest                       |
| Tampered/truncated worker output accepted                                      | framed output limits; strict manifest; main recomputes media type, size and SHA-256; terminal-state enforcement                 | altered hash/type/count, partial output and duplicate completion tests       | only verified immutable version becomes ready                       |
| Preview/open/save writes arbitrary host path                                   | app-owned preview; `shell.openPath` only for app-owned decrypted temp copy; Save As uses native dialog and exact verified bytes | renderer path spoof, temp cleanup and cancel tests                           | no caller-supplied output path crosses IPC                          |
| Source deleted or permission revoked after generation                          | immutable manifest retains provenance; new generation revalidates access; derived cache invalidates                             | revocation/deletion/regeneration tests                                       | old artifact remains labelled historical, never used as live source |

## Privacy and observability

Audit and telemetry record identifiers, hashes, byte/page counts, recipe/tool
versions, duration, outcome and redacted failure class. Source/template/artifact
bodies, field values, host paths and credentials are excluded. Content
diagnostics require an explicit future consent design.

## Deferred risk

WSL2 is accepted for founder dogfood only. LibreOffice/Poppler defects are
contained but not eliminated. OCR, forms, macro documents, native Word/Office
automation and connector save-back require separate threat-model extensions.
