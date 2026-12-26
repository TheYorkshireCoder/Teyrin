# ADR-0033: Unified Connector Store, account connections and provenance-aware model routing

- Status: accepted
- Date: 2026-08-15
- Owners: Teyrin maintainers
- Related epic: Epic 11A.1 - Unified Connector and Model Experience
- Security review: required (Sol architecture and secret-boundary gate)
- Supersedes presentation decisions in: ADR-0032 (its authority model is retained
  unchanged), ADR-0027 (generic provider consent remains, but is demoted to
  Advanced)

## Context

Epic 11A delivered a bounded developer connection and evidence fabric behind a
separate "Development" destination. Founder review accepted the authority model
and rejected the product metaphor: connected services and independent review
should surface inside normal workspaces and chat rather than in a parallel
developer application.

Three properties of the implemented system constrain how that consolidation can
be done, and they are not visible from the user interface:

1. **Connections are workspace-owned in storage, not account-owned.** Every
   `ConnectionProfileV1` carries a `CanonicalScopeV2` of
   `{tenantId, userId, workspaceId}`, and `DeveloperIntelligenceRepository`
   rejects any profile, grant, envelope or snapshot whose scope differs from the
   repository's own. The encrypted state store is created per workspace at
   `secure/workspaces/<workspaceId>/development/`, and each credential broker is
   constructed with a `binding` of `tenantId:userId:workspaceId` that it refuses
   to decrypt across. "Connect once, grant resources per workspace" is therefore
   a credential-custody and storage change, not a navigation change.

2. **Capability manifests are hash-bound to stored connections.**
   `upsertConnection` treats `capabilityManifestId` and `capabilityManifestHash`
   as immutable authority fields. Any edit to a compiled manifest - including
   adding a read method or changing a documented limit - changes its hash and
   makes every previously stored connection unreadable.

3. **Evidence identity is content-addressed while freshness is current-state.**
   Envelope and snapshot identifiers hash content only. Observation time,
   freshness and the bound permission snapshot are refreshed by re-observation
   and are stored beside the immutable record rather than inside it.

The model side has a matching gap. `CapabilityRegistry` records roles, vision,
tool calling, JSON schema and pricing, but not model family, correlation group,
context window, residency, retention or provenance. Automatic selection resolves
to the first classification-compatible approved profile, and the OpenRouter
profile permits exactly one model identifier, so an OpenRouter key does not yet
deliver the catalogue a user expects.

## Decision

### 1. One Connector Store, one authority model

Microsoft 365, GitHub, Supabase, Cloudflare and every later provider are
presented through a single Connector Store. Presentation is additive: a new
`ConnectorDefinitionV1` carries catalogue category, brand, setup method,
plain-English read capabilities, denied capabilities and connection UX copy.

`ConnectorDefinitionV1` grants no runtime authority. The compiled
`ConnectionCapabilityManifestV1` remains the only source of permitted methods,
and main continues to intersect provider permission with an active resource
grant before every request. A presentation record that disagrees with a manifest
is a build failure, not a permission.

The separate Development destination is removed from primary navigation. Its
evidence capability is retained in full.

### 2. Account connections project into workspace grants

A connection acquires an account-scoped identity `{tenantId, userId}` and a
per-workspace projection, so the user authenticates once and each workspace
receives exact resource grants.

**Amended 15 August 2026, before implementation.** This record originally moved
the credential broker binding to `tenantId:userId`. Writing the cross-workspace
isolation tests first, as this ADR requires, showed why that is the wrong
mechanism.

Today every developer credential is sealed to `tenantId:userId:workspaceId`. A
second workspace cannot read the first workspace's credential even with the same
connection identifier and direct access to the encrypted file, because the
binding is checked inside the envelope after decryption. That isolation is
cryptographic. Rebinding to `tenantId:userId` would make every workspace able to
decrypt every credential under the account, leaving `ResourceGrantV1` resolution
as the only thing standing between a workspace and a credential it was never
granted. The net authority would be unchanged when the code is correct, but the
enforcement would move from a mechanical property to a code path, and a single
mistaken scope check would then be sufficient to cross workspaces. That is a
real loss of defence in depth for a presentation goal.

The decision instead is **connect once, re-wrap per grant**. The account holds
the authoritative credential under an account binding that only main reads. When
a user grants a workspace access to a resource, main re-wraps that credential
under the workspace's own `tenantId:userId:workspaceId` binding. Revoking the
grant deletes the workspace's wrapped copy, and the account copy is removed only
when the connection itself is disconnected.

**Clarified 21 August 2026 during installed GitHub acceptance.** The GitHub
reference adapter's account connection record is canonicalised to the reserved V1 scope
`{tenantId,userId,workspaceId:"workspace_account"}`. Installation/resource
discovery is account-owned and may resolve the authoritative account credential
inside Electron main. Repository content, evidence, sync and source opening may
not use that resolver: they require the active workspace's exact grant,
permission snapshot and credential projection before the provider is called.
The two credential purposes are separate broker methods, not a caller flag.

Legacy same-principal GitHub connection profiles whose payload retained the workspace
that first created them are migrated transactionally and idempotently to the
reserved account scope under the same connection identifier. Grants, permission
snapshots, evidence and workspace credential copies are not rebound or copied.
The encrypted migration record retains each exact prior profile and its
legacy/canonical hashes for the rollback window. A bounded transactional
rollback appends those exact prior rows only when the current profiles still
match the migration hashes; it never moves grants, evidence or credentials and
records an idempotent `rolled_back` marker for a controlled binary downgrade.

Other provider V1 adapters retain their previously accepted scope shape until
their own strangler migration proves the same account/workspace split. The
shared lineage validators therefore accept the exact legacy workspace scope for
those providers but require GitHub to use the reserved account scope; this is a
temporary compatibility seam, not permission to infer a resource grant.

This delivers the product promise without relaxing anything: the user
authenticates once, each workspace's on-disk credential stays sealed to that
workspace, and a workspace with no grant has no decryptable copy at all rather
than merely no code path to one.

This is a versioned migration with a rollback path. Where a provider's own
semantics make safe account-level reuse impossible, the connection stays
workspace-scoped and the store says so truthfully rather than implying reuse.

Cross-workspace isolation tests are extended before the migration lands, not
after: a workspace must never resolve a grant, evidence row or credential
belonging to another workspace under the same account. Those tests exist in
`packages/secret-broker/src/secret-broker.test.ts` and must keep passing
unchanged through the migration; needing to weaken one is the signal to stop.

### 2a. MCP is a transport, and not a dependency either

**Added 15 August 2026.** Notion is reached over its hosted MCP endpoint without
the official SDK. The SDK carries two HTTP server frameworks and a process
spawner, because it also implements servers and stdio transport; Teyrin needs
only a JSON-RPC client over HTTPS and already owns bounded fetch and PKCE. The
reasoning is recorded in `docs/licence-ledger.md`.

The server's advertised tool list is never requested, never shown to a model and
never consulted when choosing what to call. Tool selection comes from a
source-controlled allow-list, so a server that starts advertising a write tool,
or renames an existing one, changes nothing about what Teyrin can do.

### 3. Manifest changes are versioned, never edited

Adding a read method or a provider produces a new manifest identifier and a new
hash alongside the old one. Stored connections keep referencing the manifest
they were created under until an explicit, user-visible re-consent moves them.
Manifests are never mutated in place.

### 4. Capability Registry v2 is provenance-aware

`ModelCapability` is extended, not replaced, with identity
(`underlyingModelFamily`, `correlationGroup`), capability (context window,
modalities, structured output, reasoning), policy (classification, residency,
retention evidence, local-only), economics, Teyrin evaluation evidence and
provenance (`source`, `effectiveFrom`, `expiresAt`, `confidence`).

Evidence hierarchy is fixed: live provider metadata may describe availability
and narrow supported parameters; Teyrin's reviewed metadata and evaluation
results decide task eligibility. Provider metadata never grants tool or action
authority, and unknown safety-critical capability fails closed.

Two routes that resolve to the same `correlationGroup` count as one reviewer for
independence purposes.

### 5. Automatic routing is a deterministic policy pipeline

Automatic selection becomes an ordered, traceable pipeline: hard eligibility
(classification, residency, retention, credential availability, model status,
modality, tools, context, task role), then independence requirements, then
Teyrin golden-set quality for the task family, then cost and latency, then user
policy. Given the same registry, evaluations, policy and request, the chosen
route is reproducible and its reason is renderable in plain English. Fallback
routes satisfy the same policy independently.

### 6. Chat is source-aware without a developer mode

The context planner may select evidence from the authenticated workspace's
active grants during normal chat. The composer shows a compact source indicator;
the expanded view shows exact sources, freshness, classification and what was
sent. Retrieved content stays untrusted evidence with no tool or action
authority.

## Consequences

- Connector presentation, connector authority and model eligibility become three
  separately reviewable layers.
- The account-connection migration is the highest-risk item in Epic 11A.1 and
  gates the Connector Store's central promise; it is sequenced first and behind
  explicit isolation tests.
- Extending rather than replacing `CapabilityRegistry` keeps one model contract
  for BYOK today and managed inference later, so a billing change cannot fork
  the safety architecture.
- Epic 11A.1 and Epic 11B remain observational. No external write executor is
  registered, and Epic 12 remains the first narrow trusted-write implementation.
- Teyrin-managed provider credentials are never shipped in the desktop package.
  The managed route is a contract seam only until a server-side gateway exists.
