# ADR-0036: Connection Fabric v2 strangler boundary

- Status: accepted for Epic 11C implementation
- Date: 2026-08-20
- Owners: Teyrin maintainers
- Related epic: Epic 11C - Strategic Connection Fabric migration
- Security review: completed at the architecture/contract gate

## Context

Teyrin already has canonical connection profiles, exact workspace resource
grants, encrypted credential custody, permission snapshots and immutable
evidence. Provider packages nevertheless expose different public method shapes,
status vocabularies and error types. Replacing those packages with one new
state store would create a second authority model and risk weakening the
Microsoft and developer-evidence boundaries accepted in ADR-0009, ADR-0015,
ADR-0032 and ADR-0033.

The Connection Fabric plan proposes one `ConnectorAdapterV2` contract and
official provider transports. Some transport recommendations have already been
reviewed and deliberately rejected in the licence ledger: the generic MCP SDK
adds server frameworks and a process spawner which Teyrin does not need, and the
complete Cloudflare SDK is disproportionate to the bounded metadata surface.
Transport consistency cannot override those recorded security and packaging
decisions.

## Decision

### One runtime seam, existing canonical authority

`@teyrin/connector-fabric` owns the provider-independent runtime seam and a
conformance kit. Canonical serialisable records remain in
`@teyrin/contracts`. Provider SDK types, provider errors and credentials never
enter either package.

An adapter instance is constructed inside Electron main for one authenticated
principal and active workspace. Canonical scope, secret brokers, repositories,
clocks, limits and transports are constructor-owned dependencies. Public
adapter requests may contain only validated Teyrin identifiers and bounded
user intent; they cannot contain scope, a provider URL, an HTTP method, a raw
tool name, a credential, a continuation token or provider client object.

The shared interface is deliberately observational:

- connect or refresh an account connection through a main-owned auth flow;
- discover bounded resource options;
- grant or revoke an exact workspace resource;
- sync one exact grant into a complete evidence generation or explicit bounded
  omissions;
- project safe health and lifecycle state;
- open a currently eligible source through a revalidated locator.

It registers no write method and cannot invoke Epic 11 action execution.

### Versioned manifest and lifecycle projection

`ConnectorManifestV2` is source controlled and hash bound. It declares the
provider, transport kind, authentication modes, exact resource kinds, read
methods, denied capabilities, data classifications, limits, retry policy and
normaliser version. Remote discovery and provider metadata may reduce
availability but can never add authority.

The product lifecycle is one derived projection:
`unavailable`, `connectable`, `authenticating`, `connected_no_resources`,
`selecting_resources`, `syncing`, `ready`, `stale`, `degraded`,
`reconnect_required` or `revoked`. `ready` requires an active connection, at
least one active exact grant, current permission and one eligible complete
evidence generation. A provider reporting authentication success is not enough.

Connector failures map to the stable safe taxonomy `action_required`,
`permission_denied`, `unavailable`, `rate_limited`, `invalid_response`,
`stale`, `revoked` or `configuration`. Public errors contain a fixed safe
message, recovery action, optional retry time and bounded provider-safe
correlation metadata. Raw causes remain local diagnostics under redaction.

### Account connection and workspace grant remain different records

An account connection is principal-owned. Each workspace receives authority
only through an exact resource grant and a credential re-wrapped to that
workspace as required by ADR-0033. The adapter cannot infer a grant from a
connection, copy grants during workspace creation or use a principal credential
without a current workspace projection.

Renderer-facing summaries omit canonical tenant/user identifiers. Main issues
identifiers and validates their lineage before every adapter operation. Session
epoch changes cancel or reject in-flight operations and suppress late events.

### Strangler migration, not a second store

V1 profiles, grants, health, cursors, evidence and Microsoft state remain
readable. Initial V2 adapters project those canonical records into strict V2
summaries and do not duplicate them. A provider may adopt new durable V2 rows
only through an idempotent versioned migration with a verified activation
marker. Until activation, V1 remains authoritative; after activation, rollback
must disable V2 without deleting V1 or weakening revocation.

Dual transport comparison may read the same currently authorised resource but
must never create duplicate connections, grants or visible evidence. Shadow
results are non-authoritative and encrypted or discarded. Old transport code is
removed only after the documented rollback window and packaged upgrade,
restart, revocation and parity evidence.

### Provider sequence

1. Wrap the already adopted Octokit/archive GitHub transport and use it as the
   conformance reference.
2. Migrate Microsoft transport behind the seam only after MSAL/Graph parity
   proves that selected-root, cursor and evidence semantics are unchanged and
   no confidential client secret ships.
3. Evaluate the official Notion client behind exact roots and fixed response
   normalisers; hosted MCP remains optional and source-allowlisted.
4. Retain the bounded Supabase, Cloudflare and Sentry transports where an SDK
   would widen authority, licensing risk or package size. Conformance does not
   require identical implementation technology.
5. Add Google only through discrete reviewed API packages, incremental read
   scopes and exact workspace grants. It receives no write capability.
6. Keep the official generic MCP SDK rejected under the licence-ledger decision.
   Hosted MCP transports may use Teyrin's bounded HTTPS JSON-RPC client with a
   source-controlled declaration; remote discovery grants nothing.

Mission Control, broad marketplace expansion and external connector writes are
not part of Epic 11C.

## Conformance and release evidence

Every registered adapter must pass the same contract suite:

- strict manifest and request validation, including unknown-field rejection;
- no-fetch assertions for foreign scope, stale session, missing/revoked grant,
  expired permission, unsupported method and ineligible classification;
- complete versus omitted evidence generation semantics;
- timeout, cancellation, byte/item bounds and bounded retry;
- safe error mapping and secret-free public projections;
- lifecycle transition truth, restart and rollback behavior;
- workspace credential/evidence isolation and revocation;
- package dependency, source-map, test and secret inspection.

## Consequences

Provider transport becomes replaceable without making the abstraction a
permission system. Some adapters will continue using fixed REST because the
narrowest safe transport is more important than uniform dependencies. The V2
surface is additive and initially more code, but it supplies the parity and
rollback evidence required to delete provider-specific orchestration safely.

## Rejected alternatives

- Replace V1 state with a new generic connector database: creates split
  authority and a high-risk migration with no product benefit.
- Pass scope or credentials into each method: makes compromised callers part of
  the trust boundary.
- Treat remote MCP discovery as the manifest: lets an external server expand
  authority dynamically.
- Require official SDKs for every provider: ignores package size, licensing and
  authority differences already recorded in the licence ledger.
- Delete old transports immediately after unit parity: removes the only safe
  rollback before packaged upgrade and live-provider evidence.
