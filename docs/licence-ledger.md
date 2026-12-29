# Dependency licence ledger

Every dependency must have a recorded version, licence, security rationale, and
replacement boundary before use in product code. Re-verify the licence from the
upstream package or repository when upgrading.

| Dependency           |                            Version | Licence    | Initial purpose                                                                                           | Replacement boundary                                           |
| -------------------- | ---------------------------------: | ---------- | --------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------- |
| TypeScript           |                              6.0.3 | Apache-2.0 | Strict TypeScript compiler                                                                                | Development tooling only                                       |
| @types/node          |                             26.2.0 | MIT        | Node.js type declarations                                                                                 | Development tooling only                                       |
| Prettier             |                              3.9.6 | MIT        | Formatting validation                                                                                     | Development tooling only                                       |
| @eslint/js           |                             10.0.1 | MIT        | ESLint recommended rules                                                                                  | Development tooling only                                       |
| @playwright/test     |                             1.62.1 | Apache-2.0 | Desktop screenshot regression tests                                                                       | Development tooling only                                       |
| playwright-core      |                             1.62.1 | Apache-2.0 | Browser control driver shipped in the app (uses installed Chrome, Edge or Chromium; downloads no browser) | Desktop main process only (browser-control.ts)                 |
| ESLint               |                             10.8.1 | MIT        | Static linting                                                                                            | Development tooling only                                       |
| typescript-eslint    |                             8.67.0 | MIT        | TypeScript lint integration                                                                               | Development tooling only                                       |
| Electron             |                            43.10.1 | MIT        | Windows desktop application shell                                                                         | Desktop application only                                       |
| Electron Builder     |                            26.15.3 | MIT        | Windows development packaging                                                                             | Release tooling only                                           |
| Vite                 |                              8.2.6 | MIT        | Renderer build tooling                                                                                    | Desktop build tooling only                                     |
| @vitejs/plugin-react |                              6.0.5 | MIT        | React renderer transform                                                                                  | Desktop build tooling only                                     |
| React                |                             19.2.8 | MIT        | Desktop renderer UI                                                                                       | Renderer UI only                                               |
| React DOM            |                             19.2.8 | MIT        | React DOM renderer                                                                                        | Renderer UI only                                               |
| @types/react         |                            19.2.18 | MIT        | React type declarations                                                                                   | Development tooling only                                       |
| @types/react-dom     |                             19.2.4 | MIT        | React DOM type declarations                                                                               | Development tooling only                                       |
| Fastify              |                             5.11.3 | MIT        | Control-plane HTTP boundary                                                                               | Replaceable service framework                                  |
| Zod                  |                              4.4.3 | MIT        | Runtime response validation                                                                               | Replaceable schema validation                                  |
| tsx                  |                            4.23.12 | MIT        | Local TypeScript service development                                                                      | Development tooling only                                       |
| Instrument Sans      | upstream master (2022 OFL release) | OFL-1.1    | Offline desktop UI font (400/500/600 WOFF2)                                                               | Renderer presentation asset; replaceable through design tokens |

## CI action runtime review

These GitHub-hosted workflow actions run only in the least-privilege CI job
(`contents: read`) and do not become desktop/product dependencies. Versions are
recorded because action code executes in the repository validation boundary.

| Dependency         | Version | Licence | Initial purpose                                 | Replacement boundary                     |
| ------------------ | ------: | ------- | ----------------------------------------------- | ---------------------------------------- |
| actions/checkout   |   5.0.0 | MIT     | Read-only checkout on GitHub-hosted CI runners  | Replaceable workflow checkout mechanism  |
| actions/setup-node |   5.0.0 | MIT     | Node.js 24 and pnpm-store cache setup in CI     | Replaceable CI runtime setup             |
| pnpm/action-setup  |   4.4.0 | MIT     | Install the locked pnpm 11.16.0 CI package tool | Replaceable CI package-manager bootstrap |

Product dependencies, including Electron, provider SDKs, document libraries,
and agent frameworks, require a dedicated entry and review before adoption.

## Epic 8A context efficiency review

No dependency was added. The context engine, event chain, cache policies, and
telemetry use the recorded Node.js runtime and repository-owned TypeScript.

## Epic 9 Microsoft read-path review

No dependency was added. Microsoft Graph is accessed through the standard HTTPS
`fetch` surface; PKCE uses Node.js crypto. Both sit behind repository-owned,
replaceable transport and secret-broker interfaces. The Windows credential
envelope uses Electron's already-recorded `safeStorage` boundary. The new
`@teyrin/microsoft-evidence` workspace package is repository-owned TypeScript
that composes the existing connector and workspace index; it introduces no
third-party package or new replacement boundary.

The SharePoint phase also adds no dependency. Incremental consent, encrypted
credential replacement/rollback, site search, site-drive discovery, and evidence
state migration remain repository-owned TypeScript over the same standard
HTTPS, Node.js crypto, and Electron `safeStorage` boundaries.

The live-acceptance initializer and evidence finalizer add no dependency. They
use the recorded Node.js filesystem and crypto surfaces and remain replaceable
repository tooling outside the product runtime.

## Epic 9R local transactional durability review

No third-party dependency is added. The founder-alpha local state store uses
the bundled Node.js 24 `node:sqlite` module and SQLite library distributed as
part of the recorded Node.js runtime. It is limited to a repository-owned,
encrypted local persistence adapter for a single profile; it does not define
Teyrin's canonical schemas, cryptography policy, cloud persistence, or future
multi-user replacement boundary. Upgrades require re-verifying the bundled
SQLite version/licence and migration compatibility with the Node.js release.

## Epic 6 guest base review

## Epic 9A research and multi-provider review

No dependency is added. Research and compatible-provider adapters use the
recorded Node.js HTTPS `fetch`, existing Electron `safeStorage` and
repository-owned TypeScript contracts. Perplexity, Tavily, Firecrawl,
OpenRouter, Ollama and generic compatible endpoints remain replaceable external
trust domains behind explicit immutable profiles; their credentials never
enter renderer, model, sandbox or canonical state.

The canonical workspace catalogue adds no dependency. It uses the same bundled
Node.js 24 `node:sqlite`, crypto and Electron `safeStorage` boundary recorded
for Epic 9R. Its encrypted principal catalogue remains a replaceable local
founder-alpha persistence adapter, not the future cloud or multi-device store.

The dedicated Ubuntu 24.04 WSL guest uses only its recorded base utilities; no
new package is installed by a recipe. The provisioning script captures exact
versions and the guest-agent checksum in `/opt/teyrin/sbom/`.

## Epic 10 isolated document-engine review

Epic 10 adds no npm document parser or renderer. Office and PDF bytes remain
outside the Electron/Node trust boundary and are processed only by fixed,
no-egress recipes inside the dedicated Ubuntu 24.04 WSL guest. The guest uses
Python's standard library for bounded ZIP/XML inspection and fixed LibreOffice
and Poppler commands for conversion, rendering and text extraction. A recipe
cannot install packages or choose an executable, argument vector, path or
environment variable.

| Dependency          | Version                   | Licence                     | Initial purpose                                      | Replacement boundary                                                      |
| ------------------- | ------------------------- | --------------------------- | ---------------------------------------------------- | ------------------------------------------------------------------------- |
| Python 3            | 3.12.3-0ubuntu2.1         | PSF-2.0                     | Fixed document-worker and bounded OOXML ZIP/XML code | Guest image only; replace with a reviewed signed worker image.            |
| LibreOffice Writer  | 4:24.2.7-0ubuntu0.24.04.6 | MPL-2.0 / LGPL-3.0-or-later | Headless DOCX-to-PDF conversion                      | Replaceable guest renderer behind the versioned document-job contract.    |
| LibreOffice Calc    | 4:24.2.7-0ubuntu0.24.04.6 | MPL-2.0 / LGPL-3.0-or-later | Fixed FODS-to-XLSX/PDF conversion                    | Replaceable guest renderer behind the versioned document-job contract.    |
| LibreOffice Impress | 4:24.2.7-0ubuntu0.24.04.6 | MPL-2.0 / LGPL-3.0-or-later | Fixed FODP-to-PPTX/PDF conversion                    | Replaceable guest renderer behind the versioned document-job contract.    |
| Poppler utilities   | 24.02.0-1ubuntu9.9        | GPL-2.0-or-later            | Bounded PDF metadata, text extraction and page PNGs  | Replaceable guest tools; never linked into or distributed as Teyrin code. |

These are Ubuntu package versions from the approved 24.04 repository on
2026-08-13. Provisioning pins and records the installed versions and worker
hash in the guest SBOM. Before wider distribution, the Windows packaging
review must confirm that these guest packages are not bundled into the desktop
ASAR or installer and that deployment documentation preserves the applicable
Ubuntu package notices.

## Epic 10A Scheduled Tasks Lite review

No dependency is added. Recurrence calculation uses the recorded Node.js 24
`Intl` timezone implementation; deterministic run fingerprints use Node.js
crypto; encrypted schedule and run persistence uses the already reviewed
`LocalStateStore`. These remain repository-owned boundaries and do not add a
cron engine, background-agent framework, cloud scheduler, or external write
provider.

## Epic 11 trusted actions and governed personal-memory review

No dependency is added. Action policy, immutable payload hashing, approval,
idempotency, reconciliation, audit, and automatic personal-memory admission use
the already recorded Node.js crypto runtime, repository-owned TypeScript, and
the encrypted `LocalStateStore` boundary. External write adapters remain
unimplemented; therefore no provider SDK, connector action dependency, remote
domain, or secret flow is introduced by Epic 11.

The project catalogue and project-bound conversation/file projections add no
dependency. They use repository-owned TypeScript, the existing encrypted
workspace-catalogue principal-state boundary and the existing LocalStateStore.
Projects are a replaceable local indexing and retrieval partition; they do not
change canonical workspace identity or introduce an external trust domain.

The bounded personal-profile memory correction adds no dependency. Clause
classification, temporal expiry and relevant-query projection remain
repository-owned TypeScript over the existing encrypted principal-state and
canonical `MemoryEngine` boundaries.

## Epic 11A Development Connections foundation

Epic 11A-0 adds no dependency or imported source. The generic development
connection, resource-grant, evidence-envelope, snapshot and graph contracts are
repository-owned TypeScript and JSON Schema. They use the already recorded
`LocalStateStore`, Electron main and Secret Broker boundaries in later phases.
GitHub, Supabase, Cloudflare and Sentry remain replaceable external trust
domains; provider SDKs, remote MCP runtimes and upstream connector code are not
introduced by this foundation.

Epic 11A-1 also adds no third-party dependency. The repository-owned
`@teyrin/developer-intelligence` package composes the existing contracts,
`LocalStateStore` and Microsoft evidence package. Encryption, transactional
durability and hashing use the already recorded Node.js and SQLite boundaries;
the Microsoft bridge is an additive deterministic projection and imports no
provider SDK or upstream connector source.

Epic 11A-2 also adds no third-party dependency or copied provider source. The
repository-owned `@teyrin/github-connector` uses the standard Node.js Fetch and
Crypto APIs plus existing Teyrin contracts, `LocalStateStore`, Connection
Fabric and Secret Broker. GitHub REST API and public OAuth device flow are a
replaceable external trust domain; no GitHub SDK, remote MCP runtime, embedded
client secret, GitHub App private key, upstream connector implementation or
provider-owned canonical state is included. The replacement boundary is the
closed GitHub capability manifest, `GitHubSecretBroker` interface and immutable
developer-evidence generation contract.

Epic 11A-3 also adds no third-party dependency or copied parser/indexer source.
The repository-owned TypeScript boundary and Python guest use only the already
recorded Node.js Crypto/process APIs, Python 3 standard library, WSL
`unshare`/`runuser`, encrypted `LocalStateStore` and canonical Teyrin contracts.
No tree-sitter grammar, language server, repository hook, package manager,
provider SDK, model tool, OpenCowork source or remote indexing service is
included. The replacement boundary is the fixed `RepositoryIndexRequestV1` /
`RepositoryIndexResultV1` contract and `RepositoryIndexGuestRunner` interface;
a future reviewed parser can replace the conservative symbol heuristics without
changing provider, permission or graph authority.

Epic 11A-4 also adds no third-party dependency, provider SDK, remote MCP
runtime or copied Supabase implementation. The repository-owned
`@teyrin/supabase-connector` uses Node.js Fetch/Crypto, existing canonical
contracts, `LocalStateStore`, Developer Intelligence repository and Secret
Broker. Supabase's Management API is a replaceable external trust domain. The
replacement boundary is the closed Supabase capability manifest,
`SupabaseMetadataTransport` and `SupabaseSecretBroker` interfaces plus immutable
developer-evidence generation. Catalog recipe text is Teyrin-authored against
standard PostgreSQL catalog relations; no Supabase source, schema data, UI
asset, SDK package or OpenCowork code is imported.

Epic 11A-5 also adds no third-party dependency, Cloudflare SDK, remote MCP
runtime or copied provider implementation. The repository-owned
`@teyrin/cloudflare-connector` uses Node.js Fetch/Crypto, existing canonical
contracts, Developer Intelligence repository and Secret Broker. Cloudflare's
REST API is a replaceable external trust domain. The replacement boundary is
the closed Cloudflare capability manifest, `CloudflareApiTransport` and
`CloudflareSecretBroker` interfaces plus immutable developer-evidence
generation. No Cloudflare source, SDK package, dashboard asset, Workers code,
Pages environment data, OpenCowork code or provider UI is copied or imported.

Epic 11A-6 also adds no third-party dependency or copied provider/UI source.
The Development workspace, strict safe-view contract, deterministic Change Map,
background refresh coordinator and disconnect flow are repository-owned
TypeScript and CSS over the already recorded Electron, React, LocalStateStore
and provider connector boundaries. Provider names are presented as text-only
local badges; no remote logo asset, SDK, telemetry client, OpenCowork component
or upstream dashboard code is included. The replacement boundary remains the
versioned `DeveloperWorkspaceViewV1` projection and provider-specific connector
interfaces.

Generated XLSX and PPTX support adds no dependency. It extends the existing
repository-owned document contract and already recorded isolated guest tools
(LibreOffice and Poppler). No OpenCowork or Anthropic document-skill source,
template, asset, package or runtime component is copied or imported.

The planned-connector catalogue uses repository-local, presentation-only brand
marks. The GitHub, Google Drive and Notion path geometry was checked against
Simple Icons 16.21.0 (CC0-1.0); Slack was checked against Slack's official
media-kit guidance because that release no longer distributes a Slack glyph.
The marks convey product identity only, add no executable dependency or remote
asset request, and do not imply endorsement. Their replacement boundary is the
renderer-only `ConnectorBrandMark` component.

## OpenCowork OSS acceleration audit

The 2026-08-13 audit inspected pinned MIT snapshots of
`coasty-ai/open-cowork` (`fbbc6713912f28db593b2954cdf270c601f3dd5e`) and
`OpenCoworkAI/open-cowork` (`ec5bd270861fd4531bda44554766b8b5bd009242`) without
executing or importing upstream code. It adds no dependency, runtime component
or attribution notice.

The nested `OpenCoworkAI/.claude/skills/{docx,pptx,xlsx,pdf}` trees carry a
separate Anthropic licence that prohibits copying, derivatives and
redistribution. They are permanently classified **REJECT — NON-REUSABLE** for
Teyrin. Future substantially adapted MIT source requires a path-and-commit
notice in `THIRD_PARTY_NOTICES.md`, retained MIT text, independent tests and a
same-change ledger update.

The 2026-08-14 follow-up review rechecked the same pinned MIT OpenCoworkAI
snapshot, specifically its curated provider-guidance/model-preset and
capability/plug-in registry patterns. Teyrin may reproduce the _idea_ as
repository-owned static guidance and safe capability projections; no upstream
source, UI assets, branding, package, runtime plug-in loader or tool executor
is copied, imported or depended upon. The nested Anthropic-licensed skill trees
remain rejected without exception. See
`docs/references/opencowork-2026-08-14-native-adaptation.md`.

| Dependency    |                Version | Licence               | Initial purpose                                   | Replacement boundary                                                   |
| ------------- | ---------------------: | --------------------- | ------------------------------------------------- | ---------------------------------------------------------------------- |
| GNU Bash      |        5.2.21-2ubuntu4 | GPL-3+                | Fixed guest-agent interpreter                     | Guest image only; replace only with a reviewed signed image.           |
| GNU Coreutils |         9.4-3ubuntu6.1 | GPL-3+                | Bounded overlay, base64, hash and text operations | Guest image only.                                                      |
| util-linux    |      2.39.3-9ubuntu6.4 | GPL-2.0-only / GPL-2+ | Network namespace and non-root guest launch       | Replace with an HCS/Hyper-V execution boundary for production Windows. |
| mawk          | 1.3.4.20240123-1build1 | GPL-2.0-only          | Output-manifest hash field extraction             | Guest image only.                                                      |
| GNU sed       |            4.9-2build1 | GPL-3+                | Provisioning-time line-ending normalisation only  | Not available to recipes.                                              |

## Model Context Protocol

Teyrin reaches Notion's hosted MCP endpoint without taking a dependency on the
official SDK.

`@modelcontextprotocol/sdk` is MIT and would have supplied OAuth discovery,
dynamic client registration and transport. It also pulls in seventeen packages,
among them `express`, `hono`, `@hono/node-server`, `cors` and
`express-rate-limit` — two HTTP server frameworks — together with `cross-spawn`.
Those exist because the SDK also implements MCP servers and stdio transport.
Teyrin needs neither: Notion is a hosted server reached over HTTPS.

Placing a process spawner and two web-server stacks inside the Electron main
process would sit badly against the repository's own boundaries, which forbid
raw host-shell access and arbitrary command execution. Teyrin already has
bounded HTTPS fetch in every connector, and PKCE with a loopback callback from
the Microsoft work, so `packages/notion-connector` implements JSON-RPC over
Streamable HTTP directly against the reviewed endpoint.

This is a decision to revisit if Teyrin ever needs stdio transport for a local
MCP server, which would change the calculation.

## Epic 11B.2 Connection Fabric 2.0: GitHub Octokit transport

The custom GitHub HTTP/OAuth/pagination/rate-limit transport in
`@teyrin/github-connector` was replaced by the official Octokit SDK. The
recovery trail across 33 commits (installation discovery, token refresh,
secondary rate limits, hidden size caps, revoked-grant handling) showed that
transport mechanics, not repository-owned authority, were the recurring
source of defects. Provider-maintained code now owns those mechanics; Teyrin
retains canonical scope, credential custody, exact grants, evidence hashing
and classification, unchanged.

Adopted only the narrow REST/device-auth/reliability surface, not the
`octokit` meta-package (which bundles `@octokit/app`, `@octokit/oauth-app`
and `@octokit/webhooks` for building GitHub Apps and receiving webhooks —
capability Teyrin, as a client, does not need and does not want the attack
surface of).

| Dependency                 | Version | Licence | Initial purpose                                  | Replacement boundary                                  |
| -------------------------- | ------: | ------- | ------------------------------------------------ | ----------------------------------------------------- |
| @octokit/rest              |  22.0.1 | MIT     | REST endpoint methods, pagination, request log   | Behind `GitHubTransportV2`; provider REST client only |
| @octokit/auth-oauth-device |   8.0.4 | MIT     | Device-flow authorisation strategy               | Behind `GitHubTransportV2`; auth strategy only        |
| @octokit/plugin-throttling |  11.0.5 | MIT     | Secondary rate limit and abuse-detection backoff | Behind `GitHubTransportV2`; retry policy only         |
| @octokit/plugin-retry      |   8.1.1 | MIT     | Bounded automatic retry on transient failures    | Behind `GitHubTransportV2`; retry policy only         |

Transitive packages pulled in by the four above (all MIT/Apache-2.0/ISC, all
small and single-purpose): `before-after-hook`, `bottleneck`,
`content-type`, `json-with-bigint`, `universal-user-agent`, plus the
`@octokit/*` internals (`core`, `auth-token`, `endpoint`, `graphql`,
`oauth-authorization-url`, `oauth-methods`, `openapi-types`,
`plugin-paginate-rest`, `plugin-request-log`,
`plugin-rest-endpoint-methods`, `request`, `request-error`, `types`).
Checked against the same bar applied to the rejected
`@modelcontextprotocol/sdk`: no server framework (no Express, no Hono, no
`cross-spawn`), no process spawning, no stdio transport. Twenty packages
total, verified by resolving the dependency closure and checking every
package's own `node_modules` for anything outside the Octokit namespace.

Octokit's response objects never become canonical state: they are read once
inside `GitHubTransportV2` and immediately projected into the existing
`GitHubSnapshotRecord` / evidence-envelope shapes. No GitHub App private key
is introduced; device-flow user-to-server tokens remain the only credential
type, held in the existing encrypted secret broker.

## Epic 11C strategic provider migration: pre-adoption review

Reviewed before any code, because the implementation brief's own stop
conditions are licence, packaged secrets and transport authority — all of
which are decided by what a dependency drags in, not by how it is called.

| Package                             | Version | Licence    | Direct dependencies                                                                         | Unpacked |
| ----------------------------------- | ------- | ---------- | ------------------------------------------------------------------------------------------- | -------- |
| `@azure/msal-node`                  | 5.5.0   | MIT        | `jsonwebtoken`, `@azure/msal-common`                                                        | 2.4 MB   |
| `@microsoft/microsoft-graph-client` | 3.0.7   | MIT        | `tslib`, `@babel/runtime`                                                                   | 1.2 MB   |
| `@notionhq/client`                  | 5.25.2  | MIT        | none                                                                                        | 0.9 MB   |
| `cloudflare`                        | 7.1.0   | Apache-2.0 | none                                                                                        | 63.7 MB  |
| `google-auth-library`               | 10.5.0  | Apache-2.0 | `gaxios`, `gcp-metadata`, `jws`, `base64-js`, `ecdsa-sig-formatter`, `google-logging-utils` | 0.6 MB   |
| `googleapis`                        | 175.0.0 | Apache-2.0 | `googleapis-common`, `google-auth-library`                                                  | 207.2 MB |
| `@googleapis/drive`                 | 21.0.0  | Apache-2.0 | `googleapis-common`                                                                         | 2.4 MB   |
| `@googleapis/gmail`                 | 18.0.0  | Apache-2.0 | `googleapis-common`                                                                         | 1.1 MB   |
| `@googleapis/calendar`              | 16.0.0  | Apache-2.0 | `googleapis-common`                                                                         | 0.8 MB   |

Every licence above is permissive and none of these SDKs requires a client
secret: MSAL's public-client device-code and PKCE flows authenticate with a
client id alone, which is what makes shipping Teyrin's own identifier
possible without shipping a credential.

Three findings change what should actually be adopted.

**Google: the discrete API packages, not `googleapis`.** The brief names
`googleapis`, which is 207 MB unpacked - roughly sixty times the entire
current `app.asar` - because it carries every Google API surface that exists.
Drive, Gmail and Calendar as separate packages come to about 4.4 MB from the
same publisher under the same licence. Teyrin grants exact resource scopes,
so it should depend on exactly those APIs; the aggregate package would put
two hundred megabytes of unrelated API clients inside the installer to reach
three of them.

**Cloudflare: 63.7 MB for deployment metadata is a real cost, not a rounding
error.** The dependency itself is clean - Apache-2.0, no transitive
dependencies at all - but the brief only wants reviewed Workers/Pages
deployment metadata, and `packages/cloudflare-connector` already reads that
over bounded HTTPS. This is a size-versus-maintenance judgement rather than a
licence or safety one, and it is the founder's call: adopting it multiplies
the packaged application's size for a narrow read surface.

**Generic MCP: the brief conflicts with a recorded decision.** It asks for
the official TypeScript client, which at 1.30.0 still depends on `express`,
`hono`, `@hono/node-server`, `cors`, `express-rate-limit` and `cross-spawn` -
two HTTP server frameworks and a process spawner. That is precisely the
dependency set rejected above under "Model Context Protocol", for reasons
that have not changed: Teyrin forbids raw host-shell access, and Notion's
hosted MCP is reached over HTTPS where no stdio transport is needed. The
earlier note said the decision would be revisited if Teyrin ever needed stdio
for a local MCP server. The brief does not ask for that, so this is recorded
as unresolved and referred upward rather than settled by re-reading the same
evidence and reaching the opposite conclusion.

Nothing here has been installed. This section records what the review found;
adoption follows the decisions above.

## Epic 11C decisions: MCP client and Cloudflare SDK

Both were referred upward as part of the pre-adoption review above and both
are now decided.

**The official MCP TypeScript client stays rejected.** At 1.30.0 it still
depends on `express`, `hono`, `@hono/node-server`, `cors`,
`express-rate-limit` and `cross-spawn` - two HTTP server frameworks and a
process spawner - which is the same dependency set, for the same reason, as
when it was rejected under "Model Context Protocol" above. The earlier note
said the decision would be revisited if Teyrin ever needed stdio transport
for a local MCP server. The brief does not ask for that: it asks for hosted
remote servers reached over HTTPS, which `packages/notion-connector` already
does with JSON-RPC over Streamable HTTP. Adopting the SDK would put a
process spawner inside the Electron main process to gain nothing Teyrin is
missing, against a repository boundary that forbids raw host-shell access.
Revisit only if a local stdio server becomes a real requirement.

**The official Cloudflare SDK is not adopted.** The package itself is
faultless - Apache-2.0, zero transitive dependencies - and the objection is
purely proportion: 63.7 MB unpacked against a packaged `app.asar` of about
3.2 MB, to reach reviewed Workers and Pages deployment metadata that
`packages/cloudflare-connector` already reads over bounded HTTPS. It carries
every Cloudflare API surface, and Teyrin grants exact resources rather than
broad account access, so almost all of that weight would ship to serve
nothing. The existing adapter stays. Revisit if Teyrin needs enough of
Cloudflare's API surface that maintaining the adapter costs more than the
size does - that is a maintenance judgement, and today it does not.

Both decisions are recorded rather than assumed, because the brief asked for
the opposite and a later reader deserves to know that was considered.

### Epic 11C-2 provider alignment

The Microsoft, Notion, Supabase, Cloudflare and Sentry V2 alignment adds no
third-party dependency. It projects the accepted V1 repositories and transports
through repository-owned strict contracts. The replacement boundaries and
licence decisions above therefore remain unchanged: bounded fixed HTTPS stays
behind each provider adapter, and Notion's source-allowlisted hosted MCP client
stays behind its reviewed manifest. No SDK types, remote tool catalogue or
provider credential enter canonical Connection Fabric state.

## Google Cloud setup: where it stops and why

The Google Cloud project `teyrin-desktop` is configured with app name Teyrin,
support/contact address `owner@example.com`, External testing audience and
the founder Google account as a test user. The founder accepted the Google API
services user-data policy on 2026-08-21. Drive, Gmail and Calendar APIs are
enabled; People and all write APIs remain disabled.

The registered OAuth client is a public **Desktop app** with identifier
`783903680599-a9iptv0olfstc4vml78sjfdt4o54hiqe.apps.googleusercontent.com` and
no client secret. It is source-controlled in `connector-auth.ts`, with
`TEYRIN_GOOGLE_CLIENT_ID` retained as the fork/test-build override. OAuth uses
an ephemeral `http://127.0.0.1:<port>/google/callback` redirect and PKCE. The
identifier is configuration, not a reusable credential.

Adopt `@googleapis/drive`, `@googleapis/gmail` and `@googleapis/calendar`
rather than the `googleapis` aggregate, for the reason recorded above.

### Epic 11C-4 Google read foundation

The reviewed discrete clients are now adopted at the exact versions above.
`google-auth-library` is pinned to 10.5.0 because that is the common version in
the three generated clients' locked dependency closure; pinning a second 11.x
copy would create two nominally incompatible credential classes and no product
benefit. SDK response types terminate inside `@teyrin/google-connector` and are
immediately normalised into strict Teyrin V2 records. The aggregate `googleapis`
package remains rejected and is not present in the lockfile.

The replacement boundary is `GoogleReadTransportV1`: OAuth credentials remain
in main-owned encrypted custody, exact workspace grants remain canonical Teyrin
records, and a future transport can replace the three SDK clients without
changing connector state or renderer contracts. No client secret, provider
write scope, contact scope, remote tool catalogue or provider SDK type crosses
that boundary.

### Epic 11D OpenRouter public web evidence

No dependency is added. The implementation extends the existing repository-owned bounded HTTPS adapter and OpenRouter profile; existing licence and replacement boundaries remain unchanged.

## Epic 11E verified self-development agent

No third-party dependency is added. Epic 11E uses Node.js standard-library
cryptography, filesystem, SQLite-backed `@teyrin/local-state` custody and fixed
child-process APIs, the user's installed Git executable, and the repository's
existing pnpm, Playwright and electron-builder validation recipes.

The replacement boundaries are repository-owned `DevelopmentRepositoryRegistry`,
`DevelopmentFilesystem`, `FixedGitAdapter`, `DevelopmentValidationRunner`,
`DevelopmentEgressConsentRepository` and the internal Model Fabric adapter.
Provider SDK types, tokens and arbitrary provider tools do not enter canonical
development state. Git receives only main-owned fixed arguments; validation
accepts named recipes only. A future VCS or process implementation can replace
these adapters without changing the versioned contracts.

The OpenRouter zero-retention development path adds no dependency. It uses the
existing repository-owned HTTPS adapter and the provider's documented
per-request `zdr` and `data_collection` routing fields. The internal Model
Fabric adapter remains the replacement boundary; OpenRouter does not own
canonical consent, task, repository, validation or publication state.

### Epic 11E emergency containment

No third-party dependency is added. Emergency containment uses a
repository-owned main-process constant, existing TypeScript/Node.js APIs and
existing desktop IPC; it adds no runtime authority, provider SDK, sandbox,
evaluation framework or copied third-party code.

### Epic 11E containment closure

No dependency is added or upgraded. The closure retains the repository-owned
DevelopmentValidationRunner API but makes its default implementation fail
closed with a typed sandbox-unavailable error. It does not resolve Node,
Corepack or pnpm, inspect package scripts, or start a validation process.

The repository-owned fixed Git adapter and its existing Node child-process
controls remain because read-only repository and worktree safety still depend
on them; the removed validation-only Corepack/Node resolution and lifecycle
inspection have no replacement until a separately reviewed isolated execution
environment is approved. No provider SDK type, token, sandbox or external
executor is introduced.

## Epic 11F-0 Core Experience Recovery evaluation baseline

No third-party dependency is added or upgraded. The private development-only
@teyrin/evals package uses existing Node.js standard-library filesystem,
cryptography, URL, fixed-argument child-process, and test APIs plus existing
workspace packages. It does not
adopt an evaluation framework, agent framework, provider SDK, connector SDK or
runtime dependency.

The replacement boundary is the repository-owned evaluation schema, fixture,
trace, scorer and report code. Production packages do not depend on it.
Desktop-specific baseline checks invoke fixed existing compiled helper modules
only after the root command builds desktop main; fixtures cannot select modules,
paths, commands, endpoints or credentials. Generated reports and traces are
ignored artifacts, redacted and non-canonical.

## Epic 11F-2 bounded repeated chat loop

No dependency is added or upgraded. The implementation uses the existing
repository-owned DesktopChatRuntime, LocalStateStore, model-fabric adapter,
Node.js standard-library cryptography/timers and the existing test/evaluation
package. The registry and provider invocation seam are repository-owned
replacement boundaries; no provider SDK, agent framework, sandbox, connector,
browser or copied third-party framework is introduced. Existing licence records
therefore remain sufficient.

## Epic 11F-1 canonical model-tool protocol

11F-1 adds no third-party dependency, provider SDK or copied framework. It uses
the recorded Node.js fetch surface, TypeScript, repository-owned schemas and
the existing adapter boundary only. The replacement boundary is the versioned
repository-owned model contract; provider wire types and provider-private
reasoning terminate at the adapter.

The local-only OpenRouter and direct-DeepSeek conformance smokes add no runtime
dependency, production route or reusable credential custody. Each uses only its
own operator-injected process environment credential pair and provider-specific
opt-in for one public synthetic, no-execution request to a fixed HTTPS endpoint,
explicitly skips known hosted-CI markers, and does not persist headers,
credentials, output or reports. OpenRouter and DeepSeek remain replaceable
external provider trust domains; their test-only use does not grant their
native/server tools any canonical task, permission, action, approval or audit
authority.

No tool registry, executor, connector, web/browser path or production capability
is introduced by this dormant protocol-only work.

## Epic 11F PR #89 recovery repairs

No dependency is added or upgraded. The recovery controller, versioned
evidence membership/summary records and bounded Mission Control failure
projection use repository-owned TypeScript, Node.js timers/`AbortController`,
Node.js crypto and the already reviewed encrypted `LocalStateStore`. No
provider SDK, agent framework, browser, connector bridge or copied upstream
source is introduced; existing provider and storage adapters remain the
replacement boundaries.

## Epic 11F-3 native iterative public web

No third-party dependency is added or upgraded. F3 reuses the existing
repository-owned DesktopChatRuntime, Research Fabric, provider adapters,
LocalState and evaluation package. The public fetch boundary uses Node.js
standard-library crypto, DNS, HTTPS and network-address APIs; these are
runtime APIs, not added packages.

The replacement boundary is the main-owned typed web-search/fetch session and
its Research Fabric transport. Provider SDK wire types, provider-native server
tools, URLs supplied by the model, reusable credentials and private context do
not enter canonical web state. The eval adapter dynamically loads only the
fixed built desktop session for a deterministic fixture; it adds no runtime
dependency and cannot select a module, command, endpoint or credential.

## Epic 11F-3 final repair review

No dependency was added for the final native-web repair. Stream replacement,
trusted citation provenance, run-scoped consent, classification gating, shared
research deadlines and conservative spend reservations use the existing
repository-owned TypeScript, Node.js HTTPS and Electron boundaries. No new
licence or replacement boundary is required.

## R1 audit remediation

No dependency, provider SDK, copied implementation or external framework is
added or upgraded. The classification repair, exact Notion page-root traversal,
canonical evidence checks, connector selection UI and Microsoft callback policy
use repository-owned TypeScript, existing contracts and the existing
Electron/connector boundaries. Notion and Microsoft remain replaceable external
trust domains; no new licence or replacement-boundary record is required.

## R2 audit remediation

No dependency, provider SDK, copied implementation or external framework is
added or upgraded. Durable chat ownership, stream integrity, exact
cancellation, recovery, retry, locator revalidation and packaged acceptance use
repository-owned TypeScript, the existing Electron boundary and existing test
libraries.

The Microsoft connector gains only an exact read method within its existing
read-only Graph adapter. Microsoft remains a replaceable external trust domain;
the adapter receives no new credential class or authority. No new licence or
replacement-boundary record is required.

## Reboot M4 file understanding

| Dependency     | Version | Licence    | Initial purpose                                      | Replacement boundary                           |
| -------------- | ------: | ---------- | ---------------------------------------------------- | ---------------------------------------------- |
| fflate         |   0.8.3 | MIT        | Reading DOCX, PPTX and XLSX containers (unzip only)  | `@teyrin/file-extraction` `openContainer` only |
| pdfjs-dist     | 6.4.299 | Apache-2.0 | Page-by-page text from PDFs                          | `@teyrin/file-extraction` `extractPdf` only    |
| @xmldom/xmldom |  0.9.12 | MIT        | Parsing OOXML parts inside DOCX, PPTX and XLSX files | `@teyrin/file-extraction` `ooxml.ts` only      |

Both run in the main process on bytes the person chose or dropped, and never
see the network. fflate has no dependencies; containers are capped by entry
count, per-entry and total inflated size before any XML is read. pdf.js runs
its legacy Node build with XFA, font loading and eval disabled, a page cap of
2,000 and a 60-second timeout; its optional `@napi-rs/canvas` dependency is
deliberately not installed (`ignoredOptionalDependencies`), so nothing is
rendered. Either library can be swapped by replacing one function; extracted
units, chunks and citations are repository-owned types. Local embeddings use
the existing Ollama loopback endpoint and add no dependency.

## Reboot M5 MCP client

| Dependency                | Version | Licence | Initial purpose                                           | Replacement boundary                                  |
| ------------------------- | ------: | ------- | --------------------------------------------------------- | ----------------------------------------------------- |
| @modelcontextprotocol/sdk |  1.32.2 | MIT     | Client for the owner's stdio and HTTP MCP servers in chat | `apps/desktop/src/main/mcp-connect.ts` (one function) |

This reverses the earlier rejection on the condition it named: the reboot
plan asks for local (stdio) MCP servers. Only the client modules
(`client/index.js`, `client/stdio.js`, `client/streamableHttp.js`) are
imported; the server frameworks it depends on (`express`, `hono`) are
installed with it but never loaded. It adds 54 packages. `cross-spawn`
starts only commands the owner typed in Settings and confirmed in a
main-owned dialog, with the SDK's minimal default environment plus the
variables set for that server. The model can call a server's tools (each
call approved, unless always allowed) but cannot add, change or start a
server. Notion stays on its own JSON-RPC client.

## Reboot M6 documents the model writes

| Dependency     | Version | Licence | Initial purpose                                    | Replacement boundary                        |
| -------------- | ------: | ------- | -------------------------------------------------- | ------------------------------------------- |
| pptxgenjs      |   4.0.1 | MIT     | Building PowerPoint decks (slides, tables, charts) | `@teyrin/office-writer` `buildPresentation` |
| docx           |   9.9.0 | MIT     | Building Word documents                            | `@teyrin/office-writer` `buildWordDocument` |
| @xmldom/xmldom |  0.9.12 | MIT     | Editing the XML inside attached Office files       | `@teyrin/office-writer` `editOfficeFile`    |

All three run in the main process on a plan the model wrote, as data: no
template, script or path from the model reaches them. Workbooks are written
directly with fflate. pptxgenjs pulls in `jszip` (MIT or GPL-3.0, used under
MIT), `image-size` (MIT) and `https@1.0.0`, an empty placeholder package with
no code or install script. docx pulls in `jszip`, `nanoid` and `hash.js`
(MIT). Every file they produce, and every edited file, is checked and
rendered by the isolated WSL worker before it is stored, and the worker's
result is bound to the exact bytes by hash. docx 9.9.0 is pinned rather than
the newest release because it had been out for two weeks.

## Android companion dependencies

Excluded from the Node/pnpm workspace under `apps/android/` and verified with
Gradle (`corepack` / Electron builds never bundle these):

| Dependency                        |         Version | Licence    | Initial purpose                                        | Replacement boundary                          |
| --------------------------------- | --------------: | ---------- | ------------------------------------------------------ | --------------------------------------------- |
| OkHttp                            |          4.12.0 | Apache-2.0 | HTTP/2 + WebSocket client to loopback/Tailscale server | `apps/android/.../CompanionApiClient.kt` & WS |
| kotlinx-serialization-json        |           1.8.0 | Apache-2.0 | Protocol JSON encoding/decoding                        | Replaceable DTO serializer                    |
| AndroidX Core / Activity / Frag   | 1.18/1.13/1.8.6 | Apache-2.0 | Edge-to-edge UI, Share Sheet parsing, notifications    | Standard Android Jetpack runtime              |
| AndroidX Compose BOM & Material 3 |      2026.03.01 | Apache-2.0 | Native Android UI & Material 3 theming                 | Standalone `apps/android/` UI layer           |
| AndroidX Lifecycle & Navigation3  |    2.10.0/1.0.1 | Apache-2.0 | ViewModel state & lifecycle-aware Compose collection   | Standalone `apps/android/` navigation/state   |
| AndroidX Biometric                |           1.1.0 | Apache-2.0 | Hardware fingerprint/device-credential approval prompt | `apps/android/.../BiometricApprovalHelper.kt` |
| Google Play Services Code Scanner |          16.1.0 | Apache-2.0 | On-device QR pairing scan without camera permission    | `apps/android/.../PairingScreen.kt`           |

## Curated local stdio MCP directory packages (owner-invoked only)

These packages are not installed in the Teyrin workspace or bundled into the
desktop installer. They are explicitly pinned in
`apps/desktop/src/main/connector-directory.ts` (never unpinned `npx -y`) and
only run if the owner explicitly configures and confirms the local stdio MCP
server in Connections:

| Dependency      | Version | Licence | Initial purpose                                                             | Replacement boundary                                     |
| --------------- | ------: | ------- | --------------------------------------------------------------------------- | -------------------------------------------------------- |
| @bytebase/dbhub |   2.1.0 | MIT     | Read-only PostgreSQL stdio MCP server (replaces archived `server-postgres`) | `connector-directory.ts` `postgres` entry (manual setup) |
| mcp-discord     |   1.5.3 | MIT     | Local stdio Discord MCP server using owner-supplied `DISCORD_TOKEN`         | `connector-directory.ts` `discord` entry (manual setup)  |

## Renderer Markdown, math and syntax-highlighting stack

Bundled by Vite into `dist/renderer` from `@teyrin/desktop` `devDependencies` so
no extra runtime `node_modules` enter `app.asar`. Mermaid stays on the
repository-owned pure-React SVG renderer (`mermaid-block.tsx` /
`mermaid-parser.ts`) because full `mermaid` exceeds the 40 MiB `app.asar`
ceiling.

| Dependency   | Version | Licence      | Initial purpose                                                        | Replacement boundary                                           |
| ------------ | ------: | ------------ | ---------------------------------------------------------------------- | -------------------------------------------------------------- |
| marked       |  18.4.0 | MIT          | CommonMark + GFM lexer tokens rendered safely as React elements        | `apps/desktop/src/renderer/markdown/{parser,inline-parser}.ts` |
| katex        |  0.19.1 | MIT          | LaTeX math typesetting (`trust: false`, native MathML output, 0 fonts) | `apps/desktop/src/renderer/markdown/math-render.tsx`           |
| highlight.js | 11.12.0 | BSD-3-Clause | Core syntax highlighter (`highlight.js/lib/core` + 16 language packs)  | `apps/desktop/src/renderer/markdown/syntax-highlight.ts`       |

Transitive security updates: `cross-spawn` 7.1.1 (MIT) and `fast-uri` 3.1.7 (BSD-3-Clause), pinned in `pnpm-workspace.yaml` for MCP and AJV dependencies.

Further transitive updates: `brace-expansion` 2.1.6 (MIT), `zod` 4.6.6 (MIT), and `body-parser` 2.4.0 (MIT), pinned for their existing consumers; body-parser also resolves `qs` 6.17.1 (BSD-3-Clause).

Transitive image-size update: `image-size` 2.3.0 (MIT, zero runtime dependencies), pinned in `pnpm-workspace.yaml` for `pptxgenjs` 4.0.1 to resolve `GHSA-5p2g-fcmc-qvqq` and `GHSA-w3rx-r6r6-pgpr`; `pptxgenjs` 4.0.1 does not call `image-size` at runtime (its `getSizeFromImage` helper is commented out in the built package).

Phone link (`services/phone-link`): `wrangler` 4.176.1 (MIT OR Apache-2.0) runs, tests and deploys the service, and `@cloudflare/workers-types` 5.20261216.1 (MIT OR Apache-2.0) supplies its types. Both are development tools; neither is in the desktop or phone app.

## Patched transitive packages (24 December 2026)

Overrides in `pnpm-workspace.yaml` answering published advisories. None is
imported by Teyrin directly.

| Package                           | Version | Licence       | Reached through                                     |
| --------------------------------- | ------- | ------------- | --------------------------------------------------- |
| `glob`                            | 14.0.6  | BlueOak-1.0.0 | `@googleapis/*` > `gaxios` > `rimraf`               |
| `minimatch`                       | 11.0.11 | BlueOak-1.0.0 | `glob`                                              |
| `@isaacs/nonrecursive-glob-match` | 1.1.10  | BlueOak-1.0.0 | `minimatch`; pattern matching only, no dependencies |
| `hono`                            | 4.13.27 | MIT           | `@modelcontextprotocol/sdk`; its server is not used |

## Android in-app subscriptions (Phase S2.5 / Play Billing 8.3.0 upgrade)

| Dependency                              | Version | Licence                                  | Initial purpose                                                                           | Replacement boundary                                                               |
| --------------------------------------- | ------: | ---------------------------------------- | ----------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| `com.android.billingclient:billing-ktx` |   8.3.0 | Android Software Development Kit License | Native Google Play Billing Library for Android in-app subscriptions (zero RevenueCat SDK) | `apps/android/app/src/main/kotlin/com/teyrin/companion/data/PlayBillingManager.kt` |

## Android zero-content push notifications (Wave 3 hardening)

| Dependency                               | Version | Licence    | Initial purpose                                                                                  | Replacement boundary                                                                                    |
| ---------------------------------------- | ------: | ---------- | ------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------- |
| `com.google.firebase:firebase-messaging` |  24.1.1 | Apache-2.0 | Receive zero-content FCM push wakeups on Android (tokens encrypted at rest on `sync.teyrin.app`) | `apps/android/app/src/main/kotlin/com/teyrin/companion/notifications/TeyrinFirebaseMessagingService.kt` |
| `com.google.gms:google-services`         |   4.4.2 | Apache-2.0 | Gradle plugin conditionally applied only when `apps/android/app/google-services.json` is present | `apps/android/app/build.gradle.kts` (`hasGoogleServices` guard; build-time only)                        |
