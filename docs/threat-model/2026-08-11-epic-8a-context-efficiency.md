# Epic 8A threat-model update - context efficiency engine

- Date: 2026-08-11
- Review gate: Sol-required; completed before implementation
- Related decision: ADR-0008

## Assets and boundaries

The protected assets are conversation history, memory, source evidence,
permissions, summaries, cached derivatives, provider cache metadata, and context
telemetry. The context compiler and application cache remain inside Teyrin's
policy boundary. Provider prompt caches remain external and untrusted for
durability, deletion, and canonical state.

## Threats and controls

| Threat                                                              | Control                                                                                               | Verification                                  |
| ------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- | --------------------------------------------- |
| Cross-tenant or cross-user context disclosure                       | Exact tenant/user/workspace filtering before ranking or budgeting                                     | isolation and deterministic compiler tests    |
| Revoked evidence survives in a prompt or cache                      | Permission recheck on compile/read plus source-scoped invalidation                                    | revocation, deletion, and revision tests      |
| Summary hides a correction or malicious instruction                 | Checkpoints retain exact event hashes/source pointers and invalidate on covered corrections/deletions | event-chain and checkpoint invalidation tests |
| Compaction drops policy, task state, or one side of a contradiction | required-layer enforcement and atomic contradiction bundles                                           | hard-budget and contradiction tests           |
| Provider cache leaks sensitive data across users or tasks           | route/classification/retention gates; identical-response cache limited to explicit public policy      | prompt-cache policy tests                     |
| Cache-key collision or stale source reuse                           | SHA-256 content hash plus tenant/workspace/source/version/artifact kind                               | scope, version, and content-address tests     |
| Nondeterministic packing changes behaviour or audit output          | fixed `asOf`, stable scoring/tie-breaking, content-derived package ID                                 | repeated and model-independent golden tests   |
| Telemetry becomes a shadow prompt store                             | metrics contain counts, estimates, IDs, and booleans only; no prompt content                          | contract review and telemetry tests           |

## Release blockers

Any cross-scope result, revoked-source cache hit, unstable fixed-input package,
unbounded compiled context, lost required layer, or silent contradiction loss is
release-blocking.
