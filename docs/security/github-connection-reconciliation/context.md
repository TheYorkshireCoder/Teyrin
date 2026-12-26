# Security hardening context

## Inputs

- Founder repair brief, SHA-256
  `e420dc2af812cf44216be13459ac1b1ab4fd9db90d763d9594fa9d6f632b4dda`.
- Base repository commit `acae187fab2d4aacd1e416fac694a89ccffa5140`.
- `SECURITY.md`, ADR-0032 through ADR-0037, the Epic 11A/11B/11C threat
  models, canonical contracts, connector/repository/custody code and tests.

## Observed state

- Discovery and diagnosis require literal `connected` while canonical read
  authority and the GitHub connector accept `connected` and `degraded`.
- Reauthorisation calls the normal active assertion and cannot adopt
  `needs_reauthorisation` or `rate_limited` state.
- GitHub `/user.id` is fetched but discarded; login is used for adoption and
  duplicate selection.
- PAT-to-device adoption changes an otherwise immutable authentication type.
- Existing grants create a workspace credential projection only at initial
  grant time; startup and Refresh do not repair a missing copy.
- Repository failure is stored as account health, so one grant can degrade the
  apparent account.
- Private evidence is classified correctly, but no durable exact
  grant-and-endpoint consent exists for confidential model egress.

## Inferred root cause

The product has canonical grants and credential custody but no canonical
GitHub account-principal binding or reconciliation state machine. Presentation
lifecycle and mutable login filled that gap in several callers, creating
policy drift and unrecoverable installed state.

## Proposed boundary

Add a stable provider-principal binding, one operation-specific authority
policy, a restart-safe reconciliation saga, exact confidential egress consent
and separate account/grant health. Keep all authority and credentials in
Electron main/canonical repositories; keep renderer, provider data and models
untrusted.
