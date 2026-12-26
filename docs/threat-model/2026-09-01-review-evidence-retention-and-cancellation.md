# Review evidence retention and cancellation threat-model delta

- Status: accepted for PR #89 on 2026-09-02.
- Date: 2026-09-01 (accepted 2026-09-02)
- Related ADR: ADR-0047
- Scope: review-run controller, encrypted evidence indexes/membership/summaries,
  historical review reads, one-time working-index reconciliation, GitHub
  cancellation propagation and Mission Control failure projection.

## Boundary and assets

The trusted boundary is the desktop main process, the authenticated canonical
scope and the existing encrypted `LocalStateStore`. Provider responses,
repository content, model output and historical evidence are lower-trust data.
The assets are review-run terminal truth, snapshot/evidence lineage, bounded
retention indexes, privacy state and renderer-safe Mission Control telemetry.
No provider credential, reusable OAuth token, endpoint secret or raw provider
diagnostic is introduced by this change.

## Threats and controls

| Threat                                                                                       | Control                                                                                                                                                                                                                                                     |
| -------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A nested provider/search stage outlives a timed-out review and commits success               | One absolute run deadline and shared abort signal are passed to every stage; terminal state is checked before commit and late work cannot resolve the run as successful.                                                                                    |
| A non-cooperative operation permits a duplicate review to race the first                     | Opaque per-conversation and per-grant leases remain held until late work settles; duplicate acquisition fails while cleanup is active.                                                                                                                      |
| A stale native confirmation creates authority                                                | Confirmation completion rechecks controller state, desktop session, exact repository grant and signal before any grant, egress or paid-review effect.                                                                                                       |
| Retention evicts a grant's only usable history                                               | Prospective retention ranks snapshots independently for every represented grant and retains a snapshot if any grant needs it. The incoming snapshot is reserved before the global cap is applied.                                                           |
| Evidence referenced by a retained snapshot is removed                                        | Retained membership is collected before index replacement; evidence is removed only when it is not protected by any retained snapshot. Unknown legacy membership causes conservative retention.                                                             |
| A forged or malformed membership record causes cross-snapshot reads                          | Membership has a strict version, exact keys, sorted bounded IDs and snapshot identity; every selected envelope must still carry the matching snapshot locator. Malformed records fail closed.                                                               |
| Empty membership falls back to a whole-store scan or accidentally returns unrelated evidence | Empty membership is an explicit present record. The legacy fallback runs only when the record is absent, never when it is explicitly empty.                                                                                                                 |
| A summary says zero when data is missing or corrupt                                          | Summary V2 validates exact totals, grant/family/provider bounds and plain-object keys. Missing/corrupt summaries are marked unknown; construction starts from every snapshot component.                                                                     |
| Historical review data is silently made unreachable                                          | Immutable snapshot, membership, summary, envelope and payload rows remain in encrypted state. Working indexes may retire rows, but direct snapshot-ID reads continue to verify current scope, grant and permission.                                         |
| Working-index reconciliation deletes immutable history or publishes a partial result         | The versioned marker plans first, validates every envelope and snapshot, checks cancellation before the final transaction, and atomically replaces only the working evidence index. Restart before commit keeps the old index; completed reruns are no-ops. |
| Current Change Map or health counts stale/shared evidence twice                              | Projection selects the newest valid complete snapshot per active grant and counts a shared component only for the grant whose latest snapshot owns it.                                                                                                      |
| Raw provider/task failure data leaks through Mission Control                                 | Main maps internal identifiers to a closed failure-code vocabulary. The contract requires a code for failed runs and the renderer uses fixed human wording with a safe unknown fallback.                                                                    |
| Privacy copy implies an unapproved local-only guarantee                                      | Copy describes future-work use and model/privacy-settings sharing without changing policy, routing or connector authority.                                                                                                                                  |

## Required evidence

- Controller tests cover shared nested deadlines, cancellation, late
  non-cooperative settlement and duplicate conversation/grant lease rejection.
- Contract tests reject unknown failure codes, codes on non-failed runs and
  failed runs without a code.
- Storage tests cover multi-grant retention, explicit empty/malformed
  membership, summary total/prototype-pollution corruption, direct historical
  addressability, no broad evidence read for current projections and the
  bounded reconciliation marker.
- Connector/desktop tests cover abort propagation through principal
  verification, discovery, inspection, sync and archive/tree/file retrieval.
- Release evidence reports focused/full tests, package/ASAR inspection and the
  profile backup/migration record honestly; no acceptance is inferred from a
  UI-only run.

## Residual risk

Provider cancellation depends on cooperative signal handling for prompt resource
release, although the leases and terminal checks preserve correctness. The
remaining normal GitHub display discovery latency is intentionally outside this
PR and is handled by the separately authorised Stage B responsiveness change.
