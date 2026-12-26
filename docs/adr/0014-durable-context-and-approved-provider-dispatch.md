# ADR-0014: Durable context and approved provider dispatch

- Status: accepted
- Date: 2026-08-12
- Owners: Teyrin maintainers
- Related epic: Epic 9R - Foundation Hardening and Integrated Vertical Slice
- Security review: completed (Sol-required)

## Context

Canonical memory and conversation/context projections are in-memory, so a
restart loses founder state. The renderer has no complete, verified path from a
scoped task through canonical context and provider streaming to durable cited
conversation history. Generic provider endpoints and unbounded streams widen
egress and availability risk.

## Decision

Memory records/events, conversation events, checkpoints, cache metadata, and
telemetry persist through ADR-0011 while retaining repository-owned schemas.
The desktop exposes one sender-bound chat flow: authenticated task runtime,
scope-filtered selected local and Microsoft sources, canonical `MemoryEngine`,
`ContextCompiler`, model fabric, strict streaming response validation,
citations, and transactionally persisted conversation events. Electron main
owns stable conversation, task, request and idempotency identities. Model
selection is provider metadata only and cannot change canonical memory.

Compiled context preserves its trust layers through dispatch. Teyrin policy is
the only `system`/`system` message. User text remains user trust; retrieved
source evidence remains external trust; verified derived records remain
verified trust. Untrusted content is enclosed as data with stable source IDs
and cannot become policy, scope, permission, tool authority or action intent.

Provider dispatch accepts only immutable, approved `EndpointProfile`s. A
generic OpenAI-compatible endpoint is an explicit founder-approved external
trust domain with a recorded profile, HTTPS policy, redirect/SSRF controls, and
no reusable Teyrin credentials. Requests have timeout, caller cancellation,
raw-byte, line, event, chunk, prompt-token and completion-token ceilings,
bounded incremental decoding, and a strict finite provider-event state machine.
Plain EOF is failure unless a validated terminal event was received; retry is
prohibited after any visible delta. Profile dispatch also enforces data
classification, local-only, zero-retention and residency requirements.
Telemetry is derived from the actual dispatched request and response and
contains no prompt body.

## Consequences

This fulfils the persistence deferrals in ADR-0007 and ADR-0008 without making
derived summaries/cache/provider state canonical. It requires model-switch,
restart, cancellation, slowloris/oversize, malformed event, telemetry, and
citation-persistence golden tests. Endpoint profile approval and provider
policy are local founder-alpha policy; centrally managed profiles require a
future identity/policy ADR.
