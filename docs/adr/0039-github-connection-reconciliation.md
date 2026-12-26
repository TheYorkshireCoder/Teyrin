# 39. Canonical GitHub principal reconciliation and confidential egress consent

- Status: accepted for focused repair implementation
- Date: 2026-08-22
- Owners: Teyrin maintainers
- Related ADRs: ADR-0032, ADR-0033, ADR-0034, ADR-0035, ADR-0036
- Security review: Sol architecture/security gate completed before implementation

## Context

An installed GitHub App can expose all repositories while Teyrin shows only a
historical workspace grant. The defect is inside Teyrin: discovery, review,
canonical authority and Connector Fabric apply different lifecycle-status
tests; reauthorisation uses the normal active-connection assertion; account
matching uses a mutable login; and an old grant cannot repair a missing
workspace credential projection.

Lifecycle labels describe observed health. They are not authority. Treating a
label as authority both hides usable degraded connections and risks admitting a
credential which has not been bound to the stored provider principal.

Private repository evidence is `confidential`. ADR-0035 correctly prevents it
from using an ineligible route, but eligibility alone is not the user's exact
consent to send one repository to one external destination.

## Decision

Teyrin will use one canonical GitHub account-authority policy.

- GitHub's immutable numeric user ID is the provider principal. Login is
  presentation metadata only.
- A connection lifecycle label cannot independently grant or remove authority.
  `revoked` is a hard cut-off. Discovery, cached evidence reads and live
  content reads each prove the narrower facts they require.
- Reauthorisation has a dedicated transition. It accepts `connected`,
  `degraded`, `rate_limited` and `needs_reauthorisation`, rejects `revoked`,
  proves exact tenant/user account scope and the same numeric principal, and
  may deliberately migrate a fine-grained PAT to device OAuth.
- Duplicate connections for one principal are reconciled deterministically:
  current-workspace active-grant owner, valid workspace projection, verified
  usable account credential, then most recently verified. Losers are
  superseded only after replacement authority and projections are durable.
- A main-owned restart-safe reconciliation journal repairs existing founder
  state. It is idempotent and records prepare, credential adoption, canonical
  authority, projection repair, obsolete-credential cleanup and completion.
- Existing exact grants can recreate a missing workspace credential projection
  only from a verified account credential for the same canonical principal.
  Repository visibility and permission are rechecked before the grant is used.
- Account authentication/discovery health and per-repository grant/sync health
  are separate. Failure of one repository cannot hide another.
- Sending confidential GitHub evidence to a non-local model requires a durable,
  revocable consent bound to tenant, user, workspace, repository grant,
  provider profile, endpoint-policy digest, classification and policy version.
  Without that exact consent, the route set is local-only.
- Connector diagnostics contain safe identity hashes and state facts, never
  tokens, source bodies, local paths or reusable secrets.
- An ordinary repository review is a single-model operation using the exact model
  the person selected (or one main-selected eligible route in Auto). Main validates
  that model against the encrypted enabled catalogue and the exact confidential
  destination consent. Multi-model review and adjudication occur only for an
  explicit deep, second-opinion, incident or release review. Repository follow-ups
  remain on this path by deriving the latest explicit target from the scoped durable
  transcript; follow-up prose cannot replace repository authority.

The Octokit transport, installation-scoped discovery, archive-at-SHA snapshot,
immutable evidence lineage and exact workspace-grant boundary remain unchanged.
No GitHub write capability is introduced.

## Consequences

Installed state can self-heal without deleting app data or asking the user to
regrant an already proven repository. A provider login rename cannot create a
new authority identity, and a reused login cannot replace another person.

SQLite state and encrypted credential files cannot share one atomic commit, so
the durable saga deliberately exposes resumable intermediate phases. The
winner credential is made durable before any obsolete credential is removed.

Private cloud review may prompt once per exact grant and endpoint-policy digest.
A model/provider change or policy change requires new consent. Revocation makes
the previous consent unusable immediately.

## Rejected alternatives

- Patch each `status === "connected"` check: leaves contradictory policy and
  mutable-login identity intact.
- Delete local state and reconnect: destroys evidence/audit history and does
  not fix future drift.
- Make the account credential directly readable by every workspace: collapses
  sign-in into repository authority and violates ADR-0033/0034.
- Trust GitHub login as identity: logins can change and can later be reused.
- Permit confidential egress based only on provider classification support:
  eligibility is not exact user consent.
