# ADR-0002: Provider fabric trust boundary

- Status: accepted
- Date: 2026-08-11
- Owners: Teyrin maintainers
- Related epic: Epic 3 - provider fabric
- Security review: completed

## Context

Model providers are external data destinations with different capabilities,
retention postures, availability, and streaming protocols. Their SDK types,
wire formats, reusable credentials, and error payloads must not become product
state. The product must retain a provider-independent task record and allow
routing or replacement without losing its model history.

## Decision

Teyrin owns versioned canonical request and event contracts. Provider adapters
translate those contracts at the edge and accept an API credential only as a
request-scoped argument. They do not persist credentials or expose them through
events, errors, usage records, capability entries, or renderer state.

The first adapters use OpenAI-compatible streaming at their HTTP edge:
OpenRouter, a direct OpenAI route, and an explicit generic compatible endpoint.
All non-loopback endpoints must use HTTPS. Ollama discovery is limited to a
loopback endpoint. Provider errors are normalised and redacted before they
become a canonical failure event. There is no desktop IPC, user credential UI,
or live provider configuration in this epic.

## Consequences

The provider fabric can be exercised with injected transports and fixtures,
which makes conformance tests independent of external accounts and prevents
test credentials from entering the repository. A later credential broker,
provider-policy layer, routing persistence, or renderer configuration surface
requires a new security review. The request-scoped credential boundary remains
an adapter seam and may be replaced by a secret broker without changing
canonical contracts.
