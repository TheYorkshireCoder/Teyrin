# Epic 11A threat model - Development Connections and Full-stack Evidence

- Date: 2026-08-14
- Status: accepted through merged 11A-5; 11A-6 desktop composition and
  renderer-safe Development controls implemented, pending final independent
  diff review, package inspection and combined provider smoke
- Related ADR: ADR-0032
- Boundary: read-only developer evidence; no external write or arbitrary command

## Assets and trust domains

- Canonical tenant, user and workspace scope and workspace session epoch.
- Provider connection identities, encrypted credentials and current permission.
- Exact repository, project, account, zone and environment resource grants.
- Encrypted evidence payloads, locators, snapshots, graph records and cursors.
- GitHub, Supabase, Cloudflare, Microsoft and later Sentry as independent
  external trust domains.
- Renderer, model output, retrieved repository content, issues, comments, logs,
  MCP descriptions and provider JSON as untrusted inputs.

## Threats and controls

| Threat                                                                                      | Required control and evidence                                                                                                                                                                                                          |
| ------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Renderer or model forges tenant, workspace, connection, resource or method                  | Scope-free IPC requests; Electron main derives the authenticated scope and intersects active connection, manifest and exact ResourceGrant before any transport call. Cross-scope and ungranted-resource tests must observe zero fetch. |
| Provider or MCP advertises a write method as read-only                                      | Source-controlled closed logical-method enum and provider manifest; raw tool discovery and annotations are ignored. Static and runtime tests prove no write/secret capability is registered.                                           |
| Reusable token, private key or client secret reaches renderer/model/log/package             | Secret Broker and main only; no credential field in public contracts; redacted errors and request telemetry; IPC/renderer/ASAR/trace secret scans. Desktop-embedded provider client secrets/private keys are a stop condition.         |
| GitHub rejects an apparently current token, or concurrent reads race refresh-token rotation | One main-owned wrapper pins a token to the complete read generation, retries the whole uncommitted generation once after rejection, and serialises renewal per connection. PAT rejection fails safely without a refresh loop.          |
| Token passthrough or confused-deputy access                                                 | Main authenticates directly to the reviewed provider transport. A model, renderer or remote MCP cannot supply a token, provider URL, account, project, repository or zone.                                                             |
| Cached evidence crosses workspace, connection or resource grant                             | Encrypted rows and cache identities bind canonical scope plus connection/grant/content hash. Ciphertext-swap, cache-key collision and workspace-switch tests fail closed.                                                              |
| Revoked/stale permission continues model egress                                             | Current connection, grant, permission snapshot and freshness are evaluated at retrieval. Revoked payload stays encrypted for audit but cannot reach renderer/model; safe metadata shows why it is unavailable.                         |
| Prompt injection in code, README, issue, review or log alters policy/tools                  | Evidence remains external untrusted data in the Context Compiler; no raw connector tools or action authority; injection corpus asserts fixed policy and zero widened calls.                                                            |
| Provider continuation, ETag or deep link escapes its resource or endpoint                   | Raw cursors are encrypted opaque references. Each adapter validates origin, route, resource lineage and version before reuse; renderer opens only a main-revalidated safe deep link.                                                   |
| Recursive Git tree, symlink, submodule, path traversal or binary bomb escapes grant/budget  | Truncation detection, iterative bounded tree walk, no link following, metadata-only submodule/symlink representation, safe path rules, file/count/byte limits and explicit incomplete snapshot state. No repository script executes.   |
| Supabase adapter reads row data or runs model-generated SQL                                 | Fixed metadata methods only. No SQL string request, arbitrary function invocation or row-data capability exists. Static route audit and hostile-MCP fixtures prove denial.                                                             |
| Cloudflare configuration evidence leaks secret values or user data                          | Fixed projection retains binding name/type and deployment/configuration metadata only. Pages environment values, analytics tokens, provider extras and source content are discarded before evidence creation.                          |
| Cloudflare log/source-map methods broaden provider authority                                | They are not registered: the current telemetry query requires Observability Write and no stable metadata-only source-map endpoint met the accepted boundary. Unknown logical methods fail before fetch.                                |
| Partial sync combines a new cursor with incomplete evidence                                 | Cursor/ETag reference, evidence generation and snapshot completeness commit atomically. Incomplete/corrupt state is ineligible and requires bounded rebuild.                                                                           |
| Hash or graph relation is treated as permission or truth                                    | Graph is a derived retrieval aid only. Every node/edge retains anchors and provenance; current scope/grant/permission checks precede use. External evidence stays untrusted.                                                           |
| Repository text instructs the indexer to execute, browse, reveal secrets or widen policy    | The index recipe has no command/tool/provider fields, runs in a fixed non-root network namespace, and performs deterministic text parsing only. Injection fixtures remain inert chunks with external-untrusted provenance.             |
| Compromised index guest forges scope, snapshot, anchors, graph endpoints or output hashes   | Main revalidates the strict result contract, canonical scope/snapshot/timestamp, input and result manifests, file lineage, every evidence locator anchor and every edge endpoint before encrypted commit. Tampering fails atomically.  |
| Large or adversarial source exhausts index memory, output, time or graph cardinality        | Input bytes, files, chunk bytes/count, symbols, nodes, edges, stdout, stderr and runtime are capped; cancellation kills the guest; reductions set explicit truncation warnings and never imply complete evidence.                      |
| Frozen snapshot silently refreshes during review                                            | Snapshot components pin immutable provider resource versions, generations and root hashes. Refresh creates a new identity; stale/revoked status is visible.                                                                            |
| Background sync creates hidden cost or broad crawling                                       | Only connected active workspace grants sync; device/rate/budget limits, cancellation, bounded interval and separate connector cost telemetry. Manual sync remains available.                                                           |

## Provider stop conditions

- Stop if GitHub requires a desktop-embedded private key or client secret.
- Stop if Supabase requires arbitrary SQL, row data or an embedded OAuth client
  secret for the chosen desktop transport.
- Stop if Cloudflare requires write permissions or returns secret values for a
  required read method.
- Stop if a generic fabric change would weaken Microsoft ADR-0009/0015.
- Stop if any provider cannot express an exact workspace resource grant.

## 11A-0 contract fixtures

- Valid provider manifests for Microsoft, GitHub, Supabase and Cloudflare.
- Extra-field, unknown-method, provider/method mismatch and missing-deny cases.
- Cross-workspace profile/grant/evidence and ciphertext/cache swap attempts.
- Revoked grant, expired permission, stale evidence and incomplete snapshot.
- Prompt-injection strings remain payload data and cannot add a capability.
- Secret-like values never appear in safe profile/health/evidence projections.
- Same content hash under different scope/grant remains distinct authority.

## Deferred adapter evidence

11A-0 defines the boundary but does not claim live provider acceptance. Each
adapter must add route allowlists, response ceilings, provider-specific
permission/revocation tests, real founder smoke and package trace scans before
its milestone closes.

## 11A-1 implemented controls

- The generic repository is constructed with one authenticated canonical scope;
  public methods cannot replace that scope. Encrypted row AAD and resource
  identities bind payloads to that scope and exact grant.
- Idempotency replay stores and verifies the canonical request hash. Changed
  state under the same key fails without appending or updating indexes.
- Current profile, grant and provider permission are re-read before method
  authority and evidence retrieval. Revocation and permission replacement deny
  cached evidence immediately while retaining its encrypted audit row.
- The canonical repository recomputes the permission snapshot digest from every
  versioned field except the digest itself before storage and after restart;
  caller-supplied digest syntax alone is never permission authority.
- Evidence payload, envelope, cursor and snapshot generation commit under one
  `BEGIN IMMEDIATE` transaction. Snapshot roots and manifest hashes are
  recomputed before the generation becomes visible.
- Microsoft projection validates its existing v3 durable evidence state,
  performs a read-only deterministic mapping and records activation last. A
  rollback marker denies the projected evidence without deleting or modifying
  the Microsoft authority.

## 11A-2 GitHub implemented controls

- GitHub credentials enter through public OAuth device flow without a client
  secret or through an explicit fine-grained PAT fallback. The Secret Broker
  encrypts the token under an exact canonical-scope binding; public state holds
  no reusable credential.
- The compiled GitHub manifest contains three read methods and explicit write
  denies. The provider transport accepts only fixed HTTPS GitHub origins and
  reviewed GET routes; repository identity and owner are revalidated from the
  provider before an exact numeric repository grant is recorded.
- ETag reuse, request identifiers and rate-limit projections are bounded. A 403
  is treated as rate limiting only with provider rate-limit evidence; otherwise
  it is access denial. Access denial revokes the grant and current permission
  snapshot durably before cached evidence can be read again.
- Proactive expiry renewal is backed by one bounded reaction to a provider 401.
  Repository listing, permission inspection and the full immutable snapshot
  run with one selected token. A rejected snapshot attempt commits nothing,
  renewal is single-flight per connection, and the complete snapshot is retried
  once with the replacement token. Fine-grained PATs have no renewal path and
  fail with a redacted reauthorisation result instead of looping.
- Repository trees are canonical-path validated and budgeted. Truncated
  recursive responses use bounded non-recursive traversal; symlinks and
  submodules are never followed; binary, generated, vendor and oversized files
  expose metadata only. Git blob content must match its provider object hash.
- Pull requests and checks are copied through fixed-field normalisers. Provider
  messages, repository content and review text remain untrusted evidence, and
  secret-like strings are replaced before encrypted evidence is committed.
- Adversarial coverage includes device-flow secret absence, slow-down handling,
  cross-workspace and revoked zero-fetch, traversal and provider-identity
  rejection, recursive-tree recovery, symlink/submodule non-following, secret
  redaction, ETag restart fallback, rate-limit redaction, rejected-token review
  recovery, concurrent refresh-token rotation, PAT fail-closed behavior and
  durable cached-evidence invalidation after provider permission loss.

## 11A-3 repository-index implemented controls

- The main-owned coordinator retrieves only a complete immutable GitHub
  snapshot through the canonical evidence repository. That retrieval already
  rechecks the current connection, exact grant, permission snapshot,
  classification and freshness before any bytes enter the worker.
- The fixed WSL adapter exposes one executable and one `--run` argument, sends
  the request over stdin, passes only `SystemRoot`/`WINDIR`, runs as the
  unprivileged `teyrin` user and creates a new network namespace. There is no
  repository mount, host path, provider client, reusable credential or shell
  command in the request.
- Worker output is untrusted. Main recomputes the canonical request and result
  manifests, verifies content SHA-256, exact file/evidence lineage, scope,
  snapshot and graph anchors/endpoints, and then writes one immutable encrypted
  snapshot-partitioned index under request-hash-bound idempotency.
- Reading an index revalidates all anchored source evidence. Grant revocation,
  changed permission, stale evidence or an incomplete snapshot denies the
  derived index after restart; a graph hash never grants retrieval authority.
- TypeScript and Python adversarial suites cover reproducibility, reordered
  input, prompt injection, large-repository truncation, symlink/submodule
  metadata boundaries, escaped paths, egress expansion, cancellation,
  post-stop use, output/manifest/anchor tampering, cross-workspace relabel,
  idempotency conflict, restart and revocation.

## 11A-4 Supabase metadata implemented controls

- The main-process connector registers five fixed methods: schema, migration,
  RLS policy, view and function metadata snapshots. Runtime logs are absent
  until the provider's current analytics route is separately reviewed. The
  manifest explicitly denies rows, arbitrary SQL, function invocation,
  migration application and policy writes.
- A caller can provide only the exact granted project reference. The reviewed
  Management API transport maps the closed method enum to immutable catalog
  recipes and sends them only to the exact HTTPS project read-only-query route.
  There is no public SQL/request-filter field, raw MCP discovery or provider
  route override. Unrecognised methods fail before fetch.
- Each method has an exact response field schema. Provider-added row fields,
  including secret or application data, invalidate the whole generation before
  any evidence is committed. Catalog recipes project flags and identifiers,
  not table rows, view results, function source or RLS expressions.
- The PAT is encrypted and bound to canonical workspace, connection and exact
  project. The active Teyrin project grant and current provider permission are
  checked before every metadata request because the external credential may
  have broader account rights. Copied credentials and project substitutions
  fail closed.
- Deterministic derived checks flag exposed tables without RLS, owner-rights
  views, broad unauthenticated policies, write policies without `WITH CHECK`,
  and security-definer functions without an explicit search path. Provider
  content remains external-untrusted; derived verification findings do not
  grant retrieval authority.
- Tests cover closed manifest/static query routes, zero-fetch unknown methods,
  exact response fields, restart durability, cross-workspace/project denial,
  encrypted credential swaps, provider access loss and cached-evidence
  revocation, plus RLS/view/function fixtures.

## 11A-5 Cloudflare implemented controls

- The compiled manifest exposes only `cloudflare.resources.read`,
  `cloudflare.workers.snapshot` and `cloudflare.pages.snapshot`; deploy, DNS,
  storage, secret, logs and source-map capabilities cannot dispatch.
- The provider transport constructs reviewed GET routes under one immutable
  Cloudflare API origin, rejects traversal and manual redirects, and accepts no
  external URL, path, body or tool surface.
- Reusable API tokens stay in OS-encrypted Secret Broker custody and are bound
  to canonical workspace, connection and exact provider account. A copied
  credential or account substitution fails before provider fetch.
- Workers binding values and raw source are never requested or retained.
  Pages environment values, analytics tokens, repository configuration and
  provider extras are discarded by repository-owned projections.
- Response bodies are streamed under a hard byte ceiling with per-request
  timeout and caller cancellation. One aggregate deadline covers account
  discovery and every Worker/Pages expansion, so per-resource timeouts cannot
  accumulate into a long-lived sync. Item and deployment budgets cap fan-out;
  malformed envelopes and unexpected structures fail the complete snapshot.
- Automated fixtures cover zero-fetch unknown methods, fixed origin/method,
  secret-bearing binding and Pages responses, oversized/stalled responses,
  aggregate deadline and caller cancellation, cross-workspace/account
  credentials and exact scoped connection creation.

## 11A-6 desktop Development implemented controls

- Sensitive IPC validates the exact main frame and authenticated session before
  resolving the active workspace runtime. Renderer requests contain only safe
  resource selectors or main-issued connection/grant identifiers; unknown keys,
  scope fields and arbitrary provider methods are rejected.
- Provider tokens are collected by the isolated native key-entry window and
  passed directly to the provider connector. They never enter the React tree,
  preload return value, safe Development projection or Change Map.
- The strict `DeveloperWorkspaceViewV1` validator and JSON schema close every
  nested connection, health, resource, snapshot, node, edge and omission shape.
  A renderer/model receives metadata needed to explain current authority and
  freshness, but no canonical tenant/user scope, credential or evidence body.
- GitHub grants use provider immutable repository identity and an optional exact
  ref. Supabase and Cloudflare setup binds the exact project or account. Main
  re-resolves stored connection and grant lineage before every manual or
  background sync.
- Background refresh is main-owned, begins only after runtime construction,
  runs active grants sequentially every 15 minutes, prevents overlapping runs
  and stops accepting work as soon as its workspace runtime closes. A finishing
  old-workspace operation can update only its old encrypted partition.
- Disconnect requires native confirmation. Credential deletion succeeds before
  the canonical profile/grants become revoked; all later retrieval rechecks the
  revoked authority. Reconnection creates a new profile rather than mutating a
  revoked identity back to active.
- Playwright covers the truthful read-only surface, absence of API-key fields,
  exact GitHub grant input and scope-free disconnect input. Contract tests
  reject nested provider drift and credential-like fields.
