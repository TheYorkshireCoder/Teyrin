# Reboot M4: understanding files

## What changed

- PDF, Word, PowerPoint, Excel, text, code and image files are imported from
  the picker or by dropping them on the composer. PDFs and Office files are
  read into pages, sections, slides and sheets in the main process.
- Each chat request carries a list of the files it may read; short files are
  included whole and longer ones are read through `files.list`,
  `files.search` and `files.read`.
- Search is BM25 over chunks, plus cosine similarity when a local Ollama
  embedding model is installed. Vectors are stored per file revision.
- Attached images are sent to the model only when a vision-capable route is
  approved for their classification.

## Threats and controls

| Threat                                                                  | Control                                                                                                                                                                                                                                                                            |
| ----------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A hostile file exploits a parser (zip bomb, deep XML, pathological PDF) | Office containers are capped by entry count, per-entry and total inflated size before parsing; PDFs use pdf.js with eval, XFA and font loading off, a 2,000-page cap and a 60 s timeout. Import is capped at 32 MB. A file that fails to parse is stored as `failed`, not retried. |
| A file's name lies about its type                                       | The leading bytes must match the extension (PDF, PNG, JPEG, WebP, ZIP-based Office) or the import is refused.                                                                                                                                                                      |
| A compromised renderer imports arbitrary paths                          | The page never handles a path. The preload derives it with `webUtils.getPathForFile` from a real dropped `File`; main checks it is absolute, has no NUL and names a regular file, then reads it through a scoped filesystem grant like the picker.                                 |
| Instructions inside a file steer the assistant                          | File text reaches the model only as external-trust user content or tool results, labelled untrusted; it cannot change tools, classification or destinations.                                                                                                                       |
| A chat attachment leaks into another conversation                       | `chat_only` files are visible only to their own conversation, for listing, search, reading, images and citation resolution; project knowledge is visible to the active project only.                                                                                               |
| Confidential file text reaches a provider or the public web             | Files are stored and propagated as `confidential`. The run takes the highest classification of its files, so routes and web tools are filtered as before. Embeddings go only to a loopback Ollama endpoint.                                                                        |
| Citations point at text that changed                                    | A citation names the file revision and checksum; it resolves only while both still match the stored file.                                                                                                                                                                          |

## Not covered yet

- Scanned PDFs without a text layer are stored with an honest summary; no OCR.
- Embeddings with a cloud model are deferred; only local models are used.
