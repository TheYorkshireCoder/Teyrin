# GCR-001: canonical principal reconciliation and exact egress consent

## Before

Connection ID plus mutable login stands in for account identity. Several
callers independently filter lifecycle labels. A grant-time-only projection
step leaves old grants stranded, and private route eligibility stands in for
exact egress consent.

## After

- Account profile carries stable provider principal identity and current login.
- A shared policy exposes operation-specific proof predicates.
- Repository-owned, append-only reconciliation state coordinates database and
  credential custody.
- Main reconciles on startup, authentication, installation/Refresh, pre-read
  and background sync.
- Health is split into account discovery and exact resource grant/sync state.
- Confidential remote dispatch requires exact durable consent.

## Tradeoffs

- Adds contracts, state and migration code rather than a small UI fix.
- Requires a saga because encrypted credentials and canonical SQLite state are
  distinct durable stores.
- Existing records without stable principal identity must be verified live or
  fail closed; identity cannot be guessed from login.
- Exact provider/endpoint consent may add a prompt on the first private review
  and after a meaningful route-policy change.

## Rollback

Do not delete historical records. A code rollback can ignore new additive
tables and optional profile fields. Once old credentials are superseded, the
journal retains the winner and provenance; rollback must not reactivate a
losing connection automatically.
