# Epic 9 threat-model update - Microsoft delegated read connector

- Date: 2026-08-11
- Review gate: Sol-required; completed before implementation
- Release review: direct Sol diff review completed; automated workbench launch
  rejected the valid local worktree before issuing a scan ID
- Related decision: ADR-0009

## Assets and boundaries

Protected assets are refresh/access tokens, OAuth state/verifier, external and
Teyrin tenant identities, consent scopes, Graph cursors, Microsoft content,
permission lineage, selected roots, citations, and diagnostics. The system
browser and Microsoft identity/Graph services are external. The renderer, model,
sandbox, source content, callback parameters, and provider responses are
untrusted.

## Threats and controls

| Threat                                                                         | Control                                                                                                                                                                                | Verification                                     |
| ------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------ |
| OAuth interception or login CSRF                                               | S256 PKCE, random one-time state, exact localhost redirect, short flow expiry                                                                                                          | callback replay/state/verifier tests             |
| Incremental consent substitutes another account or connection                  | existing connection/tenant/scope binding, union-only capability request, `/me` external-user equality, same connection ID                                                              | upgrade identity/scope tests                     |
| Credential upgrade loses the working connection on disk failure                | broker replacement wraps encrypted public-state persistence; both credential and in-memory connection roll back on failure                                                             | broker and connector rollback tests              |
| Hostile local callback consumes or stalls a valid flow                         | loopback-only exact path; wrong state is non-consuming; denial/exchange failure terminates; fixed expiry                                                                               | loopback lifecycle/adversarial tests             |
| Renderer invokes credential or arbitrary host actions                          | sandboxed preload exposes ten fixed typed Microsoft methods; public state omits secrets and broker details                                                                             | preload shape and desktop UI tests               |
| Cross-tenant account substitution                                              | tenant-bound authority and exact Teyrin scope/connection binding                                                                                                                       | tenant/scope adversarial tests                   |
| Refresh token reaches model, renderer, logs, or sandbox                        | secret-broker handoff; public records and redacted errors contain no token fields                                                                                                      | secret-shape and scan tests                      |
| Token exfiltration or root escape through hostile provider data                | HTTPS `graph.microsoft.com/v1.0` allow-list, exact selected folder/drive cursor path, mail parent-folder check, and file drive check                                                   | hostile host/root-path/result tests              |
| Revoked or deselected source remains retrievable                               | provider permission snapshot, delta tombstone, deselection purge, and permission-first source search                                                                                   | tombstone/deselect then search tests             |
| Reauthorisation records retain unusable credentials or cannot be removed       | explicit disconnect revokes the broker credential idempotently for connected, reauthorisation, or already-revoked lifecycle states before removing public metadata                     | connector lifecycle and desktop disconnect tests |
| Malicious email/document changes policy                                        | connector output is untrusted source data only and cannot define tools, policy, memory scope, or routes                                                                                | injection fixture test                           |
| Throttling causes retry storm                                                  | bounded attempts, capped `Retry-After`, health transition, no write retries                                                                                                            | 429/503 recovery tests                           |
| Cursor replay duplicates, crosses a root, or resurrects deletion               | connection/root/scope-bound exact-path cursor, per-page transactional checkpoint, provider-ID upsert, last occurrence wins, explicit tombstones                                        | resume/root-escape/duplicate tests               |
| Provider content causes memory/egress abuse                                    | streaming response-byte ceiling plus page/title/snippet/query/result/sync/root/session caps; selected roots; later document worker boundary                                            | oversized response and bounds tests              |
| Concurrent renderer calls corrupt evidence state                               | evidence mutations are serialised; encrypted persistence failure rolls roots, records, index, and cursor back                                                                          | persistence rollback test                        |
| SharePoint site ID is treated as a drive ID                                    | site results remain ephemeral; only a cached chosen site can resolve drives; persisted drive root carries parent site ID                                                               | forged-site/site-drive lineage tests             |
| Renderer forges a permitted-looking SharePoint site                            | drive discovery accepts only a site ID from the main-process search cache; cross-site and duplicate drive responses fail closed                                                        | forged-site/duplicate-root tests                 |
| Legacy state silently changes SharePoint root meaning                          | evidence state v2 migrates Outlook/OneDrive only and rejects ambiguous v1 SharePoint descriptors                                                                                       | migration/adversarial state tests                |
| Provider or renderer opens an arbitrary external URL                           | adapter allows only Outlook/SharePoint deep-link hosts; window opens are denied; typed IPC accepts a source ID and main rechecks active evidence                                       | hostile-link and source-open UI tests            |
| Renderer asks Teyrin to read selected evidence without current founder intent  | evidence search, sync, root selection, disconnect and chat retrieval require sender validation plus a native main-process confirmation                                                 | IPC source review and desktop acceptance tests   |
| Renderer supplies a hostile URL as a SharePoint site                           | exact resolver accepts only canonical HTTPS `*.sharepoint.com` tenant paths, rejects credentials/query/fragment/traversal/suffix spoofing, and rechecks the returned Graph tenant host | URL parser and site resolution adversarial tests |
| Confidential Microsoft content is relabelled internal before provider dispatch | classification is retained on retrieval/citations/context; trusted code derives the canonical effective maximum; endpoint policy rejects before fetch                                  | chat, contract and zero-dispatch provider tests  |
| Diagnostics disclose content or identity secrets                               | structured codes/request IDs/counts only; no bodies, tokens, or raw provider errors                                                                                                    | redaction assertions                             |
| Incomplete or mutated live evidence is presented as acceptance                 | versioned exact gate ledger; pass-only finalization; installer re-hash; text-only secret/identifier screening; sorted file hashes and bundle hash                                      | finalizer adversarial tests                      |

## Release blockers

Any credential disclosure, cross-tenant result, state replay, unvalidated Graph
continuation, selected-root or selected-site escape, revoked-source result,
unbounded retry, or write-capable scope is release-blocking. Fixture-backed
SharePoint incremental consent and site-to-drive selection are complete. A
real-user label remains blocked until live tenant consent, conditional-access,
Outlook/OneDrive/SharePoint sync and search, permission loss, and revocation
tests pass. A missing/failed evidence gate, rejected sensitive evidence, or
post-finalization manifest mismatch also blocks the completion record.
