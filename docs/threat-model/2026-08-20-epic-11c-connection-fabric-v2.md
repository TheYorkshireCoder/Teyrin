# Epic 11C threat model - Connection Fabric v2

- Date: 2026-08-20
- Status: architecture/security gate accepted; implementation in progress
- Related ADRs: ADR-0009, ADR-0015, ADR-0032, ADR-0033, ADR-0036
- Boundary: read-only provider connections and evidence; no external writes,
  raw host execution or dynamic tool authority

## Assets and trust domains

- Authenticated tenant, user, workspace, session epoch and principal identity.
- Account connections, exact workspace resource grants and workspace-rewrapped
  encrypted credentials.
- Capability manifests, current provider permission, health and lifecycle
  projections.
- Sync cursors, complete evidence generations, omissions, classifications,
  hashes and safe source locators.
- Provider transports, SDKs, hosted MCP servers and provider responses are
  replaceable external trust domains. Renderer, model and retrieved content are
  untrusted. Electron main and repository contracts own authority.

## Threats and controls

| Threat                                                                                                                   | Required control and evidence                                                                                                                                                                                                                                                                                                                                                                                                                             |
| ------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Renderer/model supplies scope, credential, provider URL, method or tool name                                             | Scope-free strict requests; main-bound adapter dependencies; unknown fields fail before broker or network access.                                                                                                                                                                                                                                                                                                                                         |
| Remote discovery adds a write or secret capability                                                                       | Source-controlled hash-bound manifest and exact read-method mapping; remote metadata can only reduce availability.                                                                                                                                                                                                                                                                                                                                        |
| Authentication success is presented as Ready without a usable grant/evidence                                             | One lifecycle reducer requires active grant, current permission and eligible complete generation before `ready`.                                                                                                                                                                                                                                                                                                                                          |
| Principal credential is resolved by an ungranted workspace                                                               | Connect-once/re-wrap-per-grant custody; no workspace copy before grant; cross-workspace credential and zero-fetch tests.                                                                                                                                                                                                                                                                                                                                  |
| A workspace switch races connect/sync and commits into the new workspace                                                 | Operation captures session epoch; switching cancels and awaits terminal state; late events and commits are rejected.                                                                                                                                                                                                                                                                                                                                      |
| V1 and V2 transports create split or duplicate authority                                                                 | V1 remains canonical until verified activation; shadow output is non-authoritative; one idempotent marker and rollback flag.                                                                                                                                                                                                                                                                                                                              |
| Manifest update silently broadens an existing connection                                                                 | New manifest ID/hash and explicit re-consent; old connections remain pinned.                                                                                                                                                                                                                                                                                                                                                                              |
| SDK response drift or unexpected fields enter canonical evidence                                                         | Exact provider normalisers, response/item/byte ceilings and unexpected-field rejection before commit.                                                                                                                                                                                                                                                                                                                                                     |
| Partial optional provider failure makes source snapshot unusable or falsely complete                                     | Required component commits atomically; optional components become explicit omissions with bounded safe reasons.                                                                                                                                                                                                                                                                                                                                           |
| Retry/refresh combines credential generations                                                                            | One credential generation per sync; rejection restarts the uncommitted operation once; rotating refresh is serialised.                                                                                                                                                                                                                                                                                                                                    |
| Cached evidence remains usable after revoke or permission loss                                                           | Current connection, grant, permission and classification rechecked before every retrieval/open/model egress.                                                                                                                                                                                                                                                                                                                                              |
| Provider error leaks tokens, URLs, source text or tenant details                                                         | Stable safe error taxonomy; bounded correlation metadata; raw redacted diagnostics remain local only.                                                                                                                                                                                                                                                                                                                                                     |
| Store renderer receives canonical scope or provider authority                                                            | Main projects an explicit safe allow-list; tenant/user/workspace, manifests, provider resource IDs and capability methods are omitted and regression tested.                                                                                                                                                                                                                                                                                              |
| Hosted MCP/SDK introduces process execution or broad code-mode authority                                                 | Official generic MCP SDK remains rejected; no stdio/process spawner; hosted tools are source allowlisted and observational.                                                                                                                                                                                                                                                                                                                               |
| Dependency adoption silently enlarges package or changes licence                                                         | Exact pinned version, licence/transitive/size entry and ASAR inspection before registration.                                                                                                                                                                                                                                                                                                                                                              |
| Google consent or remote metadata widens the requested scope                                                             | PKCE public-client helper accepts only source-controlled read scopes; incremental consent cannot name write/contact scopes and provider metadata grants nothing.                                                                                                                                                                                                                                                                                          |
| A revoked or foreign Google workspace reuses cached evidence or a credential                                             | Encrypted exact-workspace rows, active-grant revalidation on sync/open, request-hash idempotency and zero-fetch cross-workspace/revocation tests.                                                                                                                                                                                                                                                                                                         |
| Google account authority is duplicated or revoked in only one workspace                                                  | Principal-owned connection state and authoritative refresh credential; workspace rows contain only exact-grant credential projections and evidence.                                                                                                                                                                                                                                                                                                       |
| OAuth callback is injected, replayed or completes after a workspace switch                                               | Random PKCE/state, exact loopback callback, one pending flow, bounded timeout and captured session epoch revalidation before credential/state commit.                                                                                                                                                                                                                                                                                                     |
| Renderer supplies a Google scope, provider URL or resource identifier                                                    | Fixed main-owned scope/origin allow-list; renderer sees opaque option identifiers which main re-discovers and validates before an exact grant.                                                                                                                                                                                                                                                                                                            |
| Google refresh token or token endpoint response leaks across IPC or diagnostics                                          | `safeStorage` encrypted main-only custody, bounded fixed-origin token exchange, safe errors and adversarial preload/log/package secret inspection.                                                                                                                                                                                                                                                                                                        |
| A rotating GitHub App refresh credential leaves an exact-workspace projection stale                                      | The workspace vault remains the exact-grant proof, while the principal vault is authoritative for the current rotating token pair; another workspace still fails before account credential issue.                                                                                                                                                                                                                                                         |
| Changing a GitHub App installation silently grants every workspace repository access                                     | Account-level discovery may widen after browser approval, but each repository remains unavailable until main records an exact workspace grant; refresh is read-only and grants nothing.                                                                                                                                                                                                                                                                   |
| An OAuth token exchange fails after the browser callback but the browser reports success                                 | The loopback receiver consumes a valid callback before exchange, renders success only after the connector persists a validated credential, and exposes only stable safe failure text.                                                                                                                                                                                                                                                                     |
| A forged OAuth state either consumes the real flow or reaches token exchange                                             | Exact state is checked by the shared loopback receiver; mismatches never invoke exchange, connector promises terminate safely, and unrelated wrong paths do not consume the pending flow.                                                                                                                                                                                                                                                                 |
| Enabled broker models are omitted or remote catalogue data becomes route authority                                       | Main projects only the locally selected, non-retired OpenRouter model identifiers; renderer displays that safe projection and cannot add an endpoint or eligible route.                                                                                                                                                                                                                                                                                   |
| Provider-sized resource identifiers make a local disconnect mutation invalid                                             | Main generates a bounded opaque mutation key independent of provider/resource text; canonical revoke still binds the full request hash, exact scope, connection and grant before committing.                                                                                                                                                                                                                                                              |
| A stale GitHub credential is presented as connected with no recovery path, or reauthorisation strands existing grants    | Repository discovery records a stable main-owned recovery code; browser reauthorisation is explicitly confirmed and rotates a same-identity device credential into the existing canonical connection only after scope/identity validation. The temporary credential is removed only after the replacement is stored; raw provider failures remain local, and GitHub App installation changes still require exact workspace repository approval in Teyrin. |
| A workspace-created GitHub connection is rejected or silently rebound when another workspace discovers account resources | Connection profiles are canonical account-scope records. A versioned same-principal migration changes only the profile payload under the same identifier; exact grants, evidence and workspace credential projections remain unchanged. Cross-principal input fails before broker or provider access.                                                                                                                                                     |
| Account discovery credential is reused to read repository content without a workspace grant                              | Separate main-only broker methods bind account discovery/reauthorisation and exact-workspace content use. Listing and access diagnosis may use only the discovery resolver; snapshot, sync and source methods may use only the workspace resolver after exact grant and current permission validation. Ungranted/revoked workspace content tests assert zero provider fetch.                                                                              |
| A temporary device credential cannot be adopted because it has no workspace projection                                   | Same-identity adoption resolves the temporary credential through the account discovery path, stores it under the existing connection identifier and removes the temporary record only after success. Real encrypted-custody composition tests cover the account-only replacement.                                                                                                                                                                         |

## Adversarial acceptance

- extra request fields for scope, URL, method, credential and tool name;
- same account with two workspaces, one grant and copied credential envelope;
- connect/sync/revoke racing workspace switch and late provider completion;
- revoked grant, expired permission, stale generation and classification denial
  all produce zero provider fetch/model egress;
- remote manifest/tool mutation cannot add a logical method;
- migration replay, interrupted activation, corrupt marker and rollback restart;
- provider timeout, cancellation, malformed response, byte/item overflow,
  rate-limit and unsafe raw error fixtures;
- lifecycle reducer negative transitions, especially authenticated-without-grant
  and complete-evidence-with-revoked-permission;
- GitHub access-token rotation with an older workspace projection, plus an
  ungranted second workspace that must still fail before credential issue;
- OAuth state mismatch, exchange failure, omitted token-response scope and
  false-success regression fixtures;
- multiple explicitly enabled OpenRouter models projected into the provider
  picker without permitting unselected catalogue entries;
- ASAR scan for reusable credentials, provider diagnostics, source maps,
  unapproved binaries and dependency drift.
- account-scoped GitHub discovery from two same-principal workspaces with no
  workspace credential or evidence created by listing;
- real encrypted-custody same-identity reauthorisation where the temporary
  credential has no workspace projection, plus foreign-identity rejection;
- legacy workspace-labelled account profile migration replay/restart with the
  same connection ID and unchanged exact grants/evidence, plus transactional
  migrate-to-rollback restart coverage that restores only the exact prior
  GitHub profiles.

## Stop conditions

- An SDK requires a client secret/private key in the desktop package.
- A provider migration requires broader normal-mode permission or weakens an
  existing isolation/revocation test.
- A remote tool catalogue must be trusted to make the integration work.
- V1 and V2 cannot be reconciled without duplicate canonical state.
- A provider response cannot be normalised within fixed limits.
- The Windows packaged upgrade/rollback path cannot be exercised.

## 11C-2 implemented controls

- The aligned Microsoft, Notion, Supabase, Cloudflare and Sentry manifests are
  source controlled, hash bound and retain every provider-specific write and
  secret deny from the accepted V1 boundary.
- Shared state projection calls the canonical local read-authority resolver for
  each active exact grant. It makes no provider request and emits no generation
  for an expired, revoked or otherwise ineligible grant.
- Evidence filtering binds both the immutable snapshot and the exact eligible
  grant. A mixed snapshot cannot make evidence from a revoked sibling grant
  appear eligible merely because another component remains active.
- Source opening delegates to canonical `readEvidence`, so current permission,
  snapshot completeness, classification and workspace scope are revalidated
  before any excerpt is returned.
- Electron main composes the reviewed manifests and projection function as
  constructor-owned dependencies. Renderer input cannot replace them.

## Deferred boundaries

- Mission Control 2.0 is a later epic.
- Supabase/Cloudflare code-mode MCP and every external write remain outside
  normal mode and outside Epic 11C.
- Installer signing remains a public-release dependency.
