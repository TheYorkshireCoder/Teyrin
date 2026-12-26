# Epic 10A Scheduled Tasks Lite threat-model change

## Assets and trust boundaries

- Canonical schedule definitions, active status, revisions, occurrence cursor,
  deterministic run identities, encrypted run history, and task-event linkage.
- The Electron-main authenticated session and workspace epoch remain the only
  local scheduling authority.
- Renderer schedule input, task prompts, retrieved sources, model output, and
  recurrence labels are untrusted.
- Provider, research, connector, sandbox, and document-worker boundaries remain
  replaceable and do not own schedule state.

## Threats and controls

| Threat                                                                                           | Required control and evidence                                                                                                                                                                                                                                                                           |
| ------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Renderer forges tenant, user, workspace, device, grant, run, or task scope                       | Strict create/mutation contracts exclude authority fields. Main derives scope/device from the authenticated session and validates the exact IPC sender. Spoofing tests fail closed.                                                                                                                     |
| Duplicate timer/startup events create duplicate work or cost                                     | Run identity binds scope, schedule ID, revision, and occurrence. Encrypted transactional append and a per-schedule overlap lease make enqueue idempotent. Concurrent/restart tests prove one enqueue.                                                                                                   |
| Schedule preserves access after source permission is revoked                                     | Store only opaque selected source IDs. Re-resolve grants and classification at each run through the normal runtime; no evidence is embedded in the schedule. Permission-loss test records a safe failure/skip.                                                                                          |
| Prompt uses scheduled mode to send, publish, delete, automate a browser/desktop, or run commands | Contract capability allow-list and runtime capability policy expose only read/search/analyse/create-artifact. Obvious write-intent input is rejected; no write tool exists at execution. Adversarial tests cover every prohibited class.                                                                |
| Offline or second device silently widens a local-source job                                      | Local-source schedules bind to the main-owned device ID and expiring lease. Wrong device/offline/expired lease never falls back to cloud or another source.                                                                                                                                             |
| DST or timezone change causes repeated or missing unexpected work                                | Persist IANA timezone and local recurrence. Deterministic spring-gap and autumn-overlap rules plus run identity tests. Changing a schedule increments revision and recomputes next occurrence.                                                                                                          |
| Long outage creates an unbounded catch-up and cost burst                                         | Explicit skip/coalesce/single-run-on-resume policy; maximum one recovered occurrence per tick; daily and cost caps checked before enqueue.                                                                                                                                                              |
| A scheduled provider route incurs uncontrolled or unpriced spend                                 | Built-in remote routes have a conservative approved pricing ceiling; prompt and completion token limits are reduced before credential use/dispatch to fit the per-run budget. Generic routes fail closed until priced; Ollama is local/zero-provider-cost. Completion usage is recorded at the ceiling. |
| Disabled/deleted schedule continues to run                                                       | Status and revision are read transactionally before lease acquisition and again before enqueue. Disable/delete race tests prove no future enqueue.                                                                                                                                                      |
| Late result from old workspace/session is displayed or persisted in the new workspace            | A run captures exact authenticated scope/epoch. Workspace switching cancels/blocks active operations and late events are scope/epoch filtered.                                                                                                                                                          |
| Notification leaks sensitive task content                                                        | Local notification contains schedule name and status only; no prompt, evidence, memory, citation, or artifact content.                                                                                                                                                                                  |

## Deferred risks

- Founder-alpha scheduling runs only while the paired desktop process can own
  the local leader lock. Durable cloud coordination and push wake-up are not
  claimed.
- Natural-language intent rejection is defence in depth. The decisive boundary
  is absence of external-write capabilities from the scheduled executor.
- Per-workspace tombstones retain encrypted audit history; cryptographic erasure
  remains a future retention ADR.
