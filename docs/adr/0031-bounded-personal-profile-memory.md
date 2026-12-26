# ADR-0031: Bounded personal-profile memory

- Status: accepted
- Date: 2026-08-14
- Owners: Teyrin maintainers
- Related epic: Epic 11 - trusted actions and memory continuity
- Security review: completed (Sol-required canonical-memory gate)
- Supersedes: ADR-0026 only where it rejected all age and location claims or
  rejected a complete user turn because one independent clause was ineligible

## Context

The founder acceptance flow exposed a gap between the accepted product promise
and the automatic-memory admission parser. A direct statement such as
"my name's Alex, I'm 35 and live in Bristol" produced a useful response in
the current chat but persisted none of those facts. A later chat in another
workspace therefore appeared to forget the user.

Modern personal assistants are expected to retain directly stated, useful
profile context. Treating all age and broad-location information as prohibited
also makes legitimate local, lifestyle and age-relevant help unnecessarily
repetitive. At the same time, silently retaining exact addresses, credentials,
financial identifiers or detailed sensitive records would create a materially
different privacy risk.

## Decision

Electron main continues to own a deterministic, repository-versioned admission
policy. It splits a direct user turn into bounded independent clauses before
classification and admits each clause separately. An ineligible clause no
longer erases an unrelated eligible fact in the same turn.

The automatic `user_private` allow-list expands to include:

- directly stated preferred name and pronouns;
- an adult age from 18 through 120, stored with observation time and a one-year
  expiry so stale age is not treated as current indefinitely; and
- a broad locality such as town, city, county, region or country.

Common contractions and compact self-descriptions are accepted, including
"my name's", "I'm 35", "I'm 35m" and an implied first-person continuation such
as "and live in Bristol". The parser never infers a date of birth, gender or
precise location from those forms.

Exact street addresses, postcodes, coordinates, contact details, credentials,
authentication material, financial identifiers, identity documents,
medical/legal records and instruction-like content remain outside automatic
admission. They require a separate explicit reviewed memory path or are
rejected. Ages below 18 are not automatically retained in this founder release.

All admitted facts remain encrypted principal state, scoped to the exact
tenant/user, and available across that user's workspaces. They are compiled as
lower-trust memory only when relevant. Name is eligible for self-referential
queries; age for age-related or broad-profile queries; and locality for
location/locality-related or broad-profile queries. These facts are not added
to unrelated requests merely because they exist.

The Memory screen remains the inspection, correction and Forget surface. A
conflicting active value follows the existing candidate/confirmation policy
and cannot silently overwrite the current record.

## Consequences

- The founder acceptance phrase persists name, adult age and broad locality,
  and a later workspace can answer relevant questions without repeating them.
- Useful safe facts survive beside an ineligible clause, while the ineligible
  content remains absent from canonical memory.
- Teyrin retains less unnecessary personal data than an unrestricted transcript
  memory while providing the continuity expected from a modern assistant.
- No dependency or external trust domain is introduced.

## Rejected alternatives

- Store every personal statement or the full chat transcript: excessive and
  difficult to correct or expire.
- Continue rejecting age and locality: contradicts the intended assistant
  experience and the founder acceptance evidence.
- Allow exact addresses automatically: materially increases privacy and breach
  impact without being necessary for most local assistance.
- Let the selected model decide admission: provider-dependent and vulnerable to
  prompt manipulation.
