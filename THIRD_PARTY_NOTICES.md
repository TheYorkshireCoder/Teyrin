# Third-Party Notices

This notice summarises third-party packages and fonts used in Teyrin, grounded directly in [`docs/licence-ledger.md`](docs/licence-ledger.md) and the repository's workspace `package.json` manifests as of **26 December 2026**. Verify upstream licence texts before public distribution or when upgrading dependencies.

## Runtime dependencies (npm)

| Package                      |                                     Version | Licence      | Scope                                                                     |
| ---------------------------- | ------------------------------------------: | ------------ | ------------------------------------------------------------------------- |
| `react`                      |                                    `19.2.8` | MIT          | Desktop renderer UI                                                       |
| `react-dom`                  |                                    `19.2.8` | MIT          | Desktop renderer DOM bindings                                             |
| `playwright-core`            |                                    `1.62.1` | Apache-2.0   | Main-process browser control driver (uses installed Chrome/Edge/Chromium) |
| `@modelcontextprotocol/sdk`  |                                    `1.32.2` | MIT          | Owner-configured MCP server client in desktop main                        |
| `@octokit/rest`              |                                    `22.0.1` | MIT          | GitHub REST client behind `GitHubTransportV2`                             |
| `@octokit/auth-oauth-device` |                                     `8.0.4` | MIT          | GitHub device-flow authentication                                         |
| `@octokit/plugin-throttling` |                                    `11.0.5` | MIT          | GitHub secondary rate-limit backoff                                       |
| `@octokit/plugin-retry`      |                                     `8.1.1` | MIT          | GitHub bounded transient retry policy                                     |
| `google-auth-library`        |                                    `10.5.0` | Apache-2.0   | Google OAuth authentication                                               |
| `@googleapis/drive`          |                                    `21.0.0` | Apache-2.0   | Google Drive connector                                                    |
| `@googleapis/gmail`          |                                    `18.0.0` | Apache-2.0   | Gmail connector                                                           |
| `@googleapis/calendar`       |                                    `16.0.0` | Apache-2.0   | Google Calendar connector                                                 |
| `fflate`                     |                                     `0.8.3` | MIT          | OOXML container unzipping (`@teyrin/file-extraction`)                     |
| `pdfjs-dist`                 |                                   `6.4.299` | Apache-2.0   | PDF text extraction (`@teyrin/file-extraction`)                           |
| `@xmldom/xmldom`             |                                    `0.9.12` | MIT          | OOXML XML parsing and editing                                             |
| `docx`                       |                                     `9.9.0` | MIT          | Word document generation (`@teyrin/office-writer`)                        |
| `pptxgenjs`                  |                                     `4.0.1` | MIT          | PowerPoint presentation generation (`@teyrin/office-writer`)              |
| `marked`                     |                                    `18.4.0` | MIT          | Markdown lexer rendered as safe React elements                            |
| `katex`                      |                                    `0.19.1` | MIT          | LaTeX math rendering (`trust: false`, MathML output)                      |
| `highlight.js`               |                                   `11.12.0` | BSD-3-Clause | Code syntax highlighting (`core` + 16 language packs)                     |
| `fastify`                    |                                    `5.11.3` | MIT          | Control-plane HTTP boundary (recorded in licence ledger)                  |
| `zod`                        | `4.6.6` (override; ledger baseline `4.4.3`) | MIT          | Runtime schema validation                                                 |

## Development, build & test tooling (npm)

| Package                |   Version | Licence    | Scope                                        |
| ---------------------- | --------: | ---------- | -------------------------------------------- |
| `typescript`           |   `6.0.3` | Apache-2.0 | TypeScript compiler                          |
| `eslint`               |  `10.8.1` | MIT        | Static linting                               |
| `@eslint/js`           |  `10.0.1` | MIT        | ESLint recommended rules                     |
| `typescript-eslint`    |  `8.67.0` | MIT        | TypeScript ESLint integration                |
| `prettier`             |   `3.9.6` | MIT        | Code formatting                              |
| `electron`             |  `43.9.1` | MIT        | Desktop application shell                    |
| `electron-builder`     | `26.15.3` | MIT        | Desktop packaging                            |
| `vite`                 |   `8.2.6` | MIT        | Renderer build tooling                       |
| `@vitejs/plugin-react` |   `6.0.5` | MIT        | React Vite transform                         |
| `@playwright/test`     |  `1.62.1` | Apache-2.0 | Desktop UI regression suite                  |
| `tsx`                  | `4.23.12` | MIT        | Local TypeScript development runner (ledger) |
| `@types/node`          |  `26.2.0` | MIT        | Node.js type definitions                     |
| `@types/react`         | `19.2.18` | MIT        | React type definitions                       |
| `@types/react-dom`     |  `19.2.4` | MIT        | React DOM type definitions                   |

## Android companion dependencies

| Component                           |                   Version | Licence    | Scope                                               |
| ----------------------------------- | ------------------------: | ---------- | --------------------------------------------------- |
| OkHttp                              |                  `4.12.0` | Apache-2.0 | HTTP/2 and WebSocket client                         |
| kotlinx-serialization-json          |                   `1.8.0` | Apache-2.0 | Protocol JSON serialisation                         |
| AndroidX Core / Activity / Fragment | `1.18` / `1.13` / `1.8.6` | Apache-2.0 | Core Android integration                            |
| AndroidX Compose BOM & Material 3   |              `2026.03.01` | Apache-2.0 | Native Android UI                                   |
| AndroidX Lifecycle & Navigation3    |        `2.10.0` / `1.0.1` | Apache-2.0 | ViewModel & navigation                              |
| AndroidX Biometric                  |                   `1.1.0` | Apache-2.0 | Hardware biometric approval prompt                  |
| Google Play Services Code Scanner   |                  `16.1.0` | Apache-2.0 | On-device QR pairing scan without camera permission |

## Development-only service tooling (Cloudflare Workers)

| Package                     |        Version | Licence           | Scope                                           |
| --------------------------- | -------------: | ----------------- | ----------------------------------------------- |
| `wrangler`                  |      `4.176.1` | MIT OR Apache-2.0 | Runs, tests and deploys `services/phone-link`   |
| `@cloudflare/workers-types` | `5.20261216.1` | MIT OR Apache-2.0 | TypeScript types for Cloudflare Worker services |

## Assets & pinned transitive security overrides

- **Instrument Sans** (upstream 2022 OFL release) — **OFL-1.1** — bundled offline desktop UI font (400/500/600 WOFF2).
- **Mem0 prompt pattern reference** (`mem0ai/mem0`) — **Apache-2.0** — memory extraction and ADD/UPDATE/DELETE/NOOP reconciliation prompt patterns adapted in `packages/memory/src/extraction-policy.ts` (no AGPL-3.0 code included).
- Pinned transitive overrides recorded in [`docs/licence-ledger.md`](docs/licence-ledger.md): `cross-spawn@7.1.1` (MIT), `fast-uri@3.1.7` (BSD-3-Clause), `brace-expansion@2.1.6` (MIT), `body-parser@2.4.0` (MIT), `qs@6.17.1` (BSD-3-Clause), `image-size@2.3.0` (MIT), `glob@14.0.6` (BlueOak-1.0.0), `minimatch@11.0.11` (BlueOak-1.0.0), `@isaacs/nonrecursive-glob-match@1.1.10` (BlueOak-1.0.0), and `hono@4.13.27` (MIT).
- Optional connector packages listed in the ledger (`@azure/msal-node`, `@microsoft/microsoft-graph-client`, `@notionhq/client`, `cloudflare`, `googleapis`) should be re-audited from lockfile contents before public installer packaging.

## Licence note

Standard permissive licences above (MIT, Apache-2.0, BSD-3-Clause, OFL-1.1) require preserving upstream copyright notices in distributed packages. Confirm full transitive licence text bundle generation prior to Developer Beta 1 public release.
