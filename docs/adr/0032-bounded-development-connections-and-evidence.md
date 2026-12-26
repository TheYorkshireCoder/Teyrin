# ADR-0032: Bounded development connections and full-stack evidence

- Status: accepted
- Date: 2026-08-14
- Owners: Teyrin maintainers
- Related epic: Epic 11A - Developer Connections and Full-stack Evidence
- Security review: completed (Sol-required architecture and secret-boundary gate)

## Context

Epic 11A connects source control, data-platform metadata, deployment metadata
and bounded runtime summaries to one canonical workspace. These systems expose
different authentication models, resource hierarchies, continuation state and
provider objects. Treating them as raw model tools or a generic arbitrary API
would let an untrusted request select credentials, methods or resources.

The current Microsoft connector already has a hardened delegated-read boundary,
provider-specific contracts, encrypted evidence durability and exact selected
roots. It must not be weakened or rewritten to fit a lowest-common-denominator
connector abstraction.

## Decision

Teyrin owns two additive, provider-independent contract families:

1. Development Connections describe a safe public connection profile, a
   source-controlled closed read-capability manifest, exact workspace resource
   grants, permission snapshots, health and opaque sync-cursor references.
2. Full-stack Evidence describes immutable evidence envelopes and locators,
   coherent snapshot identities, and typed evidence-graph nodes and edges.

Electron main remains the only connector authority. It derives canonical
tenant/user/workspace scope, owns authentication flows and Secret Broker access,
intersects provider permission with an active Teyrin resource grant before every
provider request, applies the fixed method allow-list, rate limits and redaction,
and emits canonical contracts. The renderer and model submit intent only. They
never receive credentials, provider clients, raw MCP tool discovery, arbitrary
URLs, provider continuation values or a way to supply scope.

Allowed logical methods are a repository-owned closed enum. Every provider
manifest also records its explicit denied write and secret capabilities. A
method absent from the compiled manifest cannot be invoked, even when provider
metadata, an MCP annotation or retrieved content claims it is safe. Epic 11A
registers no external write executor and cannot use Epic 11 action approvals to
expand connector methods.

Resource grants are main-issued and bind an exact provider resource to one
canonical workspace and connection. Optional selectors can narrow a repository
ref, path or environment but cannot widen the provider resource. New workspaces
receive no copied grants. Archived workspaces, revoked connections, revoked
grants and stale permission snapshots fail before provider access or model
egress.

Every provider response is bounded and normalised into an `EvidenceEnvelopeV1`.
Its authenticated encrypted payload is content-addressed but remains partitioned
by canonical scope, connection and grant. The envelope records classification,
permission snapshot, freshness, redaction, truncation, provider version and
hash. Provider content is external untrusted data unless a deterministic Teyrin
check explicitly creates a verified derived record.

An immutable `SnapshotIdentityV1` pins the exact provider resources, versions,
generations and hashes that form a coherent review scope. The typed evidence
graph stores only canonical nodes, edges and anchors; it does not become a
permission system and cannot make an ineligible payload retrievable. The Context
Compiler must re-check current connection, grant, permission and classification
eligibility before evidence reaches a model.

Microsoft remains behind ADR-0009 and ADR-0015. An additive bridge projects its
existing connections, roots, permission snapshots and evidence into the shared
vocabulary. Existing Microsoft storage and public types are not relabelled or
rewritten. Any generic-fabric failure leaves the Microsoft path recoverable and
does not broaden its fixed Graph routes.

GitHub founder authentication may use public OAuth device flow or an explicitly
labelled fine-grained personal-token fallback; no GitHub App private key or
client secret is shipped. Supabase custom OAuth that requires an embedded client
secret is prohibited; a later adapter may wrap an official browser-authorised
transport or accept a project-scoped token through Secret Broker. Cloudflare
uses a resource-scoped read-only API token. Provider-specific transports remain
replaceable and cannot own canonical Teyrin state.

## Migration and rollback

The migration is additive. Epic 11A creates new versioned encrypted resources
for connection profiles, manifests, grants, evidence envelopes, snapshots,
graph records and migration markers through the existing `LocalStateStore`.
Existing Microsoft, task, memory, conversation, artifact, workspace and action
partitions are not rewritten.

The Microsoft bridge is idempotent and records source version, projected record
counts and a manifest hash before becoming active. An unknown version,
interrupted projection, hash mismatch or invalid grant leaves the shared view
disabled and the existing Microsoft path unchanged. Rollback disables the
generic development fabric and retains encrypted additive rows for forward
recovery; it does not delete or downgrade provider state.

## Consequences

- GitHub, Supabase, Cloudflare and optional Sentry adapters can share canonical
  isolation, permission, evidence and freshness semantics without exposing a
  generic tool shell.
- Revocation preserves encrypted audit hashes but immediately blocks cached
  payload retrieval and model egress.
- Frozen snapshots are reproducible and can explain stale, omitted or revoked
  evidence without silently refreshing mid-review.
- Provider adapters must supply method, resource, response, deep-link and
  redaction validation plus adversarial fixtures before registration.
- Epic 11B may consume only canonical 11A snapshots and evidence; it cannot call
  provider APIs or Secret Broker directly.

### 11A-3 implementation note

Repository indexing is a fixed, no-egress derived-evidence recipe. Main obtains
currently eligible bytes from a complete immutable snapshot and sends only the
versioned bounded request to an unprivileged isolated guest. Repository content
is never a command. Guest output has no authority until main independently
verifies its canonical manifests, exact scope/snapshot lineage, file hashes,
graph anchors and endpoints, then commits it to the encrypted snapshot
partition. Every later index read rechecks its source evidence eligibility, so
durability never becomes continuing permission.

### 11A-4 implementation note

The founder Supabase path uses the provider Management API through a
repository-owned `SupabaseMetadataTransport`. Public callers select only a
closed logical method and exact granted project. Each logical method maps in
the adapter to one immutable catalog recipe over `pg_catalog` or Supabase's
migration metadata; there is no public SQL, table, filter, URL or raw MCP-tool
field. Responses must contain the exact fixed field set for that method before
they can become external-untrusted evidence.

The personal access token remains in the OS-encrypted Secret Broker and is
bound to canonical workspace, connection and project reference. A provider PAT
can carry broader external permission than one project, so Teyrin never treats
the credential alone as authority: the exact active project grant and current
permission snapshot are re-evaluated before each recipe. Custom OAuth remains
prohibited because a distributed desktop cannot safely custody the required
client secret. The official remote MCP remains replaceable future transport,
but its raw tool catalogue is not exposed or imported.

The approved founder manifest includes schema, migration, RLS, view and
function metadata only. Runtime logs are deliberately withheld until the
provider's replacement analytics endpoint and response contract are reviewed;
the recently retired `logs.all` route is not retained as a compatibility path.
No row contents, arbitrary function execution, migration/policy mutation or
model-generated SQL exists in the connector API.

### 11A-5 implementation note

The founder Cloudflare path uses direct REST through a repository-owned,
fixed-origin transport and a resource-scoped API token encrypted by Secret
Broker. The token is bound to canonical workspace, connection and exact
Cloudflare account. Teyrin separately requires a current account grant and
permission snapshot before retrieval; possession of a provider token is never
canonical authority.

The registered founder manifest exposes only account-resource verification,
Workers configuration/deployment snapshots and Pages project/deployment
snapshots. Requests are fixed to `api.cloudflare.com/client/v4`, use `GET`,
refuse redirects, and accept no caller URL, path, query, body or provider tool
name. The approved provider token permissions are `Workers Scripts Read` and
`Pages Read`. Deploy, DNS, route, storage/database and secret capabilities are
explicitly absent.

Every logical read shares one aggregate deadline across its account list and
all per-resource expansion. A caller cancellation signal is combined with that
deadline and propagated through each provider fetch and streamed body read.
Per-request timeouts, byte limits and item ceilings remain defence in depth;
they cannot accumulate into an effectively unbounded sync.

Provider responses are projected into Teyrin-owned exact records before they
become external-untrusted evidence. Worker binding output retains name and type
only. Pages environment variables, secret/plain values, analytics tokens,
repository configuration, author identity and provider extras are discarded.
Raw script/source content is never requested.

Cloudflare Workers Observability telemetry querying is deliberately withheld:
the current API is a `POST` requiring `Workers Observability Write`, which is
incompatible with this observational read boundary. Source-map discovery is
also withheld until Cloudflare documents a stable, narrowly permissioned
metadata-only endpoint. Neither logical method is silently simulated.

### 11A-6 implementation note

The desktop Development workspace is a presentation of canonical encrypted
11A state, not a second connector authority. Electron main creates its runtime
from the authenticated local session and returns only the strict versioned
`DeveloperWorkspaceViewV1` projection. Renderer IPC has no scope, credential,
provider URL, arbitrary method or evidence-payload field. Reusable provider
credentials enter through the isolated native key window and are written
directly to provider-specific OS-encrypted brokers.

The first founder Change Map is deterministic and deliberately conservative:
it summarises evidence families, freshness and explicit omissions from current
immutable snapshots. It does not infer permission, silently refresh a pinned
snapshot or treat provider relationships as truth. Manual refresh is always
available; a bounded main-owned interval refreshes only active exact grants,
serially and without renderer/model involvement.

Disconnect is a canonical authority transition. After native confirmation,
main removes the encrypted provider credential, revokes every resource grant
for that connection and records revoked health. Historical encrypted evidence
and hashes remain for audit but current retrieval eligibility blocks them. A
new connection receives a new identity rather than reactivating the revoked
profile in place.

## Rejected alternatives

- Expose MCP tools directly to the model: annotations are untrusted and the
  surface can include arbitrary execution or write methods.
- Replace Microsoft with the generic fabric: risks regression in its proven
  consent, cursor, selected-root and evidence durability controls.
- Store one global content-addressed cache: hashes do not provide tenant,
  workspace, grant or revocation isolation.
- Embed provider client secrets or private keys in the desktop: reusable secret
  material would be extractable from a distributed client.
- Let frozen evidence bypass current permission checks: reproducibility is not
  continuing authority.
