# Epic 8 memory threat-model assessment

## Boundary

The memory policy engine owns canonical write decisions, scope checks, temporal
state, conflict resolution, event history, retrieval, and context assembly.
Users, models, connectors, and all retrieved source content are untrusted at the
boundary; a model is never the system of record.

| Attack path                                                        | Control                                                                                                                        | Verification                                                  | Later release gate                             |
| ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------- | ---------------------------------------------- |
| Cross-tenant/private-scope retrieval                               | Exact access/scope filter runs before scoring.                                                                                 | Tenant, workspace, user, team, and session adversarial tests. | Database RLS and independent isolation review. |
| Document tells the assistant to remember policy or exfiltrate data | Low-trust observations never auto-commit; instruction/secret patterns are rejected with content hashes only.                   | Malicious-document poisoning tests.                           | Independent prompt-injection corpus.           |
| Lower-trust contradiction silently overwrites truth                | Trust-ranked conflict becomes a dispute; active record remains until confirmation.                                             | Conflict/supersession golden test.                            | Admin conflict workflow.                       |
| Stale memory remains active                                        | `validFrom`, `validTo`, and `expiresAt` are enforced as of the query time with expiry events.                                  | Temporal golden test.                                         | Persistent expiry job and clock-skew tests.    |
| Deleted or permission-revoked evidence remains usable              | Delete/revoke changes projection state and future retrieval excludes it before scoring.                                        | Forget and source-revocation tests.                           | Cache/embedding erasure and retention policy.  |
| Provider changes canonical state                                   | Contracts and context package contain no provider type or model identifier.                                                    | Model-switch equality golden test.                            | Multi-provider evaluation suite.               |
| Event history is edited or reordered                               | Per-tenant sequence plus previous/event hash chaining.                                                                         | Chain verification test.                                      | Durable append-only store and signed batches.  |
| Sensitive/shared candidate silently changes future behaviour       | Confirmation matrix requires explicit approval for sensitive, shared, procedural, relationship, team, and organisation writes. | Confirmation-policy tests.                                    | Identity/RBAC and admin policy epic.           |

## Residual risk

The alpha store is process-memory only and therefore is not durable, encrypted,
or suitable for multiple users. This epic proves the canonical rules and test
suite; production persistence remains a do-not-ship dependency for real user
memory. The loopback control plane currently treats scope headers as an alpha
carrier, not authenticated identity; real authentication and authorisation are
mandatory before any non-local or multi-user deployment.
