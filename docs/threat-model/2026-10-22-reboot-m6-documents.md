# Reboot M6: documents the model writes

## What changed

- `documents.create` takes a structured plan the model writes (blocks,
  slides, sheets with formulas, charts). `@teyrin/office-writer` builds the
  DOCX, PPTX or XLSX in main.
- `documents.edit` edits an attached Office file or an earlier artifact by
  changing its XML in place, and saves the result as a new artifact.
  `documents.read` lets the model read an artifact it made before revising.
- The isolated WSL worker gains `office.render-v3`: it checks the file,
  renders it to PDF with LibreOffice and returns page previews. Nothing is
  stored without passing it.
- The regex document recipes are gone; scheduled tasks create documents
  through the same loop tool.

## Threats and controls

| Threat                                                     | Control                                                                                                                                                                                                                                                  |
| ---------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A plan smuggles code, paths or templates into the file     | The plan is data in a fixed shape, checked field by field with bounds (`parseDocumentPlan`); control characters are stripped; formulas are stored as text for the spreadsheet program to evaluate. No path, template, macro or command can be named.     |
| A formula reaches outside the workbook                     | Formulas are written as typed. The cached-value evaluator only reads cells in the same workbook; external references and unknown functions are left uncached. The render runs with no network, so a linked reference cannot fetch anything.              |
| An attached file carries active content into a new version | Editing refuses files with macros. The renderer refuses macros, ActiveX, OLE objects, alt-chunks, DDE fields and any external relationship except a plain hyperlink. The only embedding allowed is a chart's data workbook, itself checked the same way. |
| A hostile file attacks the XML editor                      | Files are unzipped with entry-count and expanded-size caps before parsing; only the parts an operation names are parsed. Results are re-rendered by the worker before storage.                                                                           |
| A render result is swapped for another file's              | The worker returns the SHA-256 of the bytes it read; main recomputes it and the output hashes before storing (`verifyOfficeRenderJobResultV3`).                                                                                                          |
| The original is overwritten                                | Edits read the source and always store a new artifact; tests check the attached file's bytes are unchanged and the earlier artifact version is kept.                                                                                                     |
| A document built from private data is shared too widely    | Created and edited documents are classified confidential, whatever the request's starting classification, because their content may come from mail, files or connected services.                                                                         |
| The sandbox worker drifts from the repository              | `scripts/update-document-worker.mjs` installs the repository's worker into the sandbox with its hash checked and recorded in the SBOM; the acceptance test detects whether the installed worker supports the recipe.                                     |

## Not covered yet

- Charts added to existing decks or workbooks (new files can have charts).
- Images in generated documents.
- Editing a table inside a Word document cell by cell.
