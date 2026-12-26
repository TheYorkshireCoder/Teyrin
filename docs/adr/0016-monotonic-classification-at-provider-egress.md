# ADR-0016: Monotonic classification at provider egress

- Status: accepted
- Date: 2026-08-13
- Owners: Teyrin maintainers
- Related work: Epic 9 family closure
- Security review: completed (Sol-required)

## Context

Microsoft evidence is confidential at ingestion, but the founder chat adapter
previously projected retrieved evidence as internal before provider dispatch.
The model request did not state the effective classification of the actual
outbound material. That allowed a lower-classified provider profile to appear
eligible for higher-classified content.

## Decision

Teyrin defines one canonical monotonic ordering: `public < internal <
confidential < restricted`. Classification is carried on source objects,
chunks, retrieval results, citations, context items and outbound model
requests. Trusted main-process code derives both the complete represented set
and its effective maximum. The versioned model-request validator rejects a
claimed effective value that is below any represented classification.

Immediately before network dispatch, the bounded provider adapter validates
the request and checks every represented classification against both the local
data-egress policy and the immutable endpoint profile. Rejection occurs before
credential use or network I/O and reports only the classification and a safe
eligibility error. Provider selection and model switching cannot lower the
request classification.

## Consequences

Model requests use contract version `2026-08-13`. Producers must retain source
and memory classification rather than substituting a convenient default.
Derived caches must retain the source classification and be invalidated when a
source revision, deletion, permission change or classification change makes
the cached projection stale. Attachments and artifacts must join this same
derivation when introduced; they must not create a parallel policy.
