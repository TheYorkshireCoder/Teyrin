# ADR-0042: Exact development-source egress binding

- Status: historical Epic 11E design record; Development Agent disabled by emergency containment
- Date: 2026-08-23
- Owners: Teyrin maintainers
- Supersedes: the less-specific egress tuple described in ADR-0041

> **Emergency containment notice.** The exact-egress controls below are
> historical design constraints, not evidence that the former Development
> Agent is safe or enabled. Current `main` rejects the capability before
> source, credential, provider or validation work can begin.

## Context

Binding development-source consent only to a repository grant, classification,
model profile and endpoint-policy digest leaves room for the selected source
payload or provider destination to drift after approval. Source code is
confidential and must not leave the device under a broad repository label.

## Decision

Every `DevelopmentEgressConsentV1` additionally binds the SHA-256 hash of the
exact bounded source snapshot, the exact HTTPS origin and the required
`zero_retention` policy. Main recomputes the source hash and derives the origin
from the approved provider adapter immediately before obtaining request-scoped
credentials. Any payload, destination, model, profile, classification, scope,
grant, retention or policy drift fails before credential access and provider
dispatch.

For OpenRouter, a zero-retention-approved development profile is truthful only
when the exact outbound request also contains the documented provider-routing
controls `provider.zdr: true` and `provider.data_collection: "deny"`. The
bounded adapter emits those fields only when the trusted canonical request
requires zero retention and the immutable execution policy and endpoint
profile both attest it. A request that requires zero retention against an
ordinary profile fails before any network call. Ordinary chat and repository
review requests remain unchanged.

This decision relies on OpenRouter's documented per-request routing semantics:
`zdr: true` restricts routing to zero-data-retention endpoints and
`data_collection: "deny"` excludes providers that may store data. If those
semantics change, the development profile must fail closed until this ADR and
its tests are reviewed again.

Repository content is represented as external, untrusted model data beneath a
fixed system policy. Consent never grants filesystem, Git, process,
publication, credential or task authority. Revocation and expiry remain
fail-closed and append-only.

## Consequences

- Consent is deliberately snapshot-specific and must be renewed when the
  compiled source bundle changes.
- Provider aliases cannot silently redirect approved source to a different
  origin.
- Tests must prove zero credential reads and zero dispatch for missing consent,
  changed source, changed destination and changed provider/model profiles.
- OpenRouter development requests have an exact, testable outbound data-policy
  envelope instead of relying on an account-wide setting or UI state.
