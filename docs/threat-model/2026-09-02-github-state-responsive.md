# Threat model delta: responsive GitHub discovery state

Date: 2026-09-02
Related decision: ADR-0048
Related work: Epic 11F Phase B

## Assets and boundaries

The protected assets are GitHub connection identity, workspace repository grants,
permission snapshots, evidence and credentials. GitHub remains an external trust
domain. The new cache is encrypted local account metadata and is lower trust than
canonical connection/grant state. The renderer receives a safe projection only.

## Threats and controls

| Threat                                                    | Control                                                                                                                                      |
| --------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| A stale repository list is mistaken for current authority | `getState()` labels stale data; every read/review/grant path uses live authority and canonical grant checks.                                 |
| A revoked account remains visible through cache           | Revoked profiles return no cached repositories; invalidation hides the in-memory cache immediately.                                          |
| A refresh races disconnect or principal replacement       | The main process compares the current GitHub profile and principal before writing health, cache or state.                                    |
| Cached content injects credentials or provider authority  | Strict `DeveloperGitHubDiscoveryCacheV1` keys and bounded metadata reject secrets, unknown fields, duplicates and malformed fingerprints.    |
| Provider/network latency blocks startup                   | Live discovery is absent from ordinary `getState()`; stale refresh is background and coalesced per connection.                               |
| Many renderer callers create a refresh storm              | Main-owned refresh promises are keyed by canonical connection id.                                                                            |
| Cache is used across accounts/workspaces                  | Cache table is account-scoped by canonical local-state scope and still bound to the connection id; workspace grants remain workspace-scoped. |

## Residual risk and response

The display may be out of date until an explicit refresh completes. The UI
communicates this as saved/stale or updating. A failed refresh never upgrades
permission, projection, evidence, or read authority. A user can use the
Connections refresh action to obtain a live projection; failures remain
bounded and retryable.

No reusable OAuth token, API key, or secret-store credential crosses the cache
contract or renderer boundary.
