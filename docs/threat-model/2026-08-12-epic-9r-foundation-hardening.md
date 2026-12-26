# Epic 9R threat-model update - Foundation Hardening and Integrated Vertical Slice

- Date: 2026-08-12
- Review gate: Sol-required; conditionally accepted before implementation
- Related decisions: ADR-0010 through ADR-0015

## Assets and boundaries

Protected assets are canonical task events, local founder identity/session,
scope/grants, local files, Microsoft evidence and cursors, memory,
conversations, checkpoints, cache metadata, telemetry, endpoint profiles, and
provider responses. Electron main, `LocalStateStore`, canonical policy engines,
and the typed host/sandbox boundaries are trusted Teyrin components. Renderer,
loopback callers, retrieved content, providers, endpoint operators, files below
an untrusted/reparse path, and all external connector responses are untrusted.

## Threats and controls

| Threat                                                                                               | Control                                                                                                                          | Verification                                                      |
| ---------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| Caller forges or mixes `x-teyrin-*` scope headers                                                    | Authenticated Electron-main session derives scope; headers exist only in explicit tests; default deny                            | spoofed, absent, expired, and mismatched-scope tests              |
| A renderer subframe, dev page, or another window invokes sensitive IPC                               | exact registered `WebContents` + main-frame + packaged/configured-origin validation; sender-bound streams                        | origin, subframe, window, and stream-sender tests                 |
| Event rows are relabelled, swapped, truncated, or concurrently reordered                             | embedded immutable scope, scoped partition, transaction, sequence, request hash, and event hash chain                            | cross-scope, concurrent append, restart, chain/torn-write tests   |
| Idempotency key replays a different operation                                                        | scope/task/key uniqueness and canonical request-hash comparison                                                                  | changed-payload conflict and duplicate-completion tests           |
| Encrypted local rows are copied between scopes/tables or rollback/key loss is hidden                 | AEAD AAD binds schema/table/scope/resource/sequence; integrity check and fail-closed recovery                                    | row-swap, auth-failure, rollback, and key-loss tests              |
| Symlink, junction, reparse point, case variant, or TOCTOU escapes a grant                            | shared realpath/lstat/native-containment/open-handle validation                                                                  | symlink, junction/reparse, case, traversal, and replacement tests |
| Cursor resumes with no durable evidence baseline                                                     | atomic records/tombstones/baseline/cursor transaction; incomplete baseline resets/rebuilds                                       | sync-search-restart-unchanged-delta golden and rollback tests     |
| Deleted, deselected, or permission-lost Microsoft content remains available                          | tombstone/purge and index rebuild before retrieval                                                                               | deletion, deselection, permission-loss tests                      |
| Persistent memory is poisoned, stale, or changes with model choice                                   | original memory policy plus durable hash-chained events, scope/provenance filtering, invalidation, and model-independent records | poison, expiry/revocation, restart, model-switch tests            |
| Stale cache/checkpoint leaks revoked content                                                         | durable metadata has scoped source lineage; compiler rechecks permission and invalidates                                         | cache/checkpoint revocation and restart tests                     |
| Provider slowloris, oversized data, redirect/SSRF, malformed events, or cancellation leaks resources | approved profiles, HTTPS/redirect policy, timeout/cancellation, byte/chunk/token bounds, strict event state machine              | timeout, abort, oversize, redirect, malformed-event tests         |
| Host bridge/sandbox reuses a key under altered device/scope/grant/task request                       | idempotency fingerprint includes device, canonical scope, grant, task, and request hash                                          | cross-device/scope/grant and modified-payload tests               |
| Retrieved email, document, or memory text attempts to become product policy                          | dedicated system-policy message; source/memory remains typed lower-trust data with stable provenance                             | adversarial prompt-injection and unrelated-context tests          |
| Provider or network closes a stream without a valid terminal event                                   | explicit terminal-state machine; EOF is failure; no retry after visible delta; durable failed/cancelled task terminal            | EOF, partial-output, cancellation, and retry tests                |
| Provider sends one unbounded line/event before outer stream accounting                               | raw transport enforces cumulative bytes plus line/event/chunk/prompt/completion ceilings and cancels the reader                  | unterminated-line, oversized-event, framing, and cancel tests     |
| Microsoft token or Graph request stalls and blocks later evidence operations                         | linked per-attempt/overall deadlines; bounded readers; cancellation releases the serialized operation queue                      | stalled token/Graph, oversized refresh, and queue-recovery tests  |
| Authenticated bridge requests exhaust replay, cache, or audit memory                                 | bounded TTL/capacity, expiry clamped to token/grant, per-device/task limits, and purge on revocation/stop                        | capacity, far-future-expiry, rate, revocation, and stop tests     |
| Packaged Electron inherits an attacker-chosen development renderer URL                               | packaged mode ignores development URL; development accepts one exact loopback URL; IPC also checks session capability            | packaged-env, exact-URL, frame, window, and capability tests      |

## Release blockers

Any caller-controlled production scope, IPC sender bypass, evidence promoted
to system trust, cross-scope event or
retrieval result, integrity-chain failure accepted as valid, filesystem grant
escape, cursor without a matching durable baseline, secret disclosure,
unbounded or uncancellable external stream, false provider completion,
altered-payload idempotency reuse, impossible task/tool lifecycle, unbounded
replay state, or lost canonical memory/conversation evidence is
release-blocking. Raw host shell remains prohibited.
