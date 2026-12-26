# ADR-0048: Responsive GitHub discovery state with encrypted last-known-good cache

- Status: accepted
- Date: 2026-09-02
- Owners: Teyrin
- Related epic: Epic 11F Phase B — GitHub state responsive
- Security review: completed

## Context

The desktop state read was waiting for live GitHub installation and repository
discovery before the shell could render. That made startup, connector pages,
and ordinary chat/work state depend on network latency and provider availability.
A cached display can improve responsiveness, but GitHub discovery is an
external trust domain and cached data must not become read authority. Connection
profiles, workspace grants, permission checks, snapshots, and live review
checks remain canonical in Teyrin.

## Decision

`DeveloperDesktopRuntime.getState()` is a local/cache-only projection. It does
not perform live GitHub discovery. `refreshConnections()`, sign-in, grants,
sync, review preparation, and other authority-changing paths explicitly request
live authority and await one main-owned refresh per canonical connection.

Teyrin stores only the account-scoped, encrypted
`DeveloperGitHubDiscoveryCacheV1` metadata contract. It contains bounded,
deterministically sorted repository descriptors, installation counts and safe
fingerprints; it contains no token, credential, path outside repository
metadata, or provider SDK object. A stale cache is displayed as last-known-good
metadata and starts one coalesced background refresh. The renderer receives
only `refreshing` and `stale` flags and polls the normal local state read while
refreshing.

A revoked or obsolete connection cannot project cached repositories. A refresh
that finishes after disconnect, revocation, or principal replacement is
discarded before health, cache, or in-memory state is written.

## Consequences

- Startup and repeated state reads are available without network access.
- Users see explicit stale/updating status rather than an unexplained spinner.
- Cache size, repository count, installation count, fingerprints and sort order
  are contract-bounded and strictly validated.
- Refresh failures leave the last-known-good metadata visible but never grant
  access; authority and review paths still fail closed or require live checks.
- Cache invalidation is append-only and preserves audit/LKG history; disconnect
  and revocation hide it from display immediately.
- No new dependency or external trust domain was added.
