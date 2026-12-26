# ADR-0024: Main-owned Scheduled Tasks Lite

- Status: accepted
- Date: 2026-08-13
- Owners: Teyrin maintainers
- Related epic: Epic 10A - Scheduled Tasks Lite
- Security review: completed (Sol architecture gate)

## Context

Teyrin needs one-off, daily, and weekly unattended work without creating a
second agent, permission system, provider path, source store, or execution
boundary. A schedule can cause recurring cost and can execute after the user
has changed workspace, source permissions, model policy, device state, or
network availability. Treating a renderer timer, model-authored tool call, or
arbitrary command as the scheduling authority would bypass the authenticated
session, canonical task runtime, task-event chain, and approval boundaries.

Epic 10A is intentionally narrower than full automation. It may read, search,
analyse, and create a verified local artifact. It must not send, upload,
publish, delete, perform browser or desktop writes, or execute a privileged
command. External writes remain reserved for the future trusted-action path.

## Decision

Teyrin owns versioned schedule, recurrence, budget, device-binding, and run
history contracts. Electron main derives canonical tenant, user, and workspace
scope from the active authenticated session. The renderer may submit a bounded
task description and timing preference; it cannot submit scope, credentials,
device identity, grants, tools, destinations, task IDs, run IDs, or execution
policy.

Schedules and run history are encrypted in the existing transactional
`LocalStateStore`, partitioned by canonical scope and schedule ID. Mutations use
expected revisions and scope-bound request hashes. Deletion is an auditable
tombstone that prevents future enqueue; it is not physical audit erasure.

The main-owned scheduler supports one-off, daily, and weekly recurrence in an
IANA timezone. Local wall-clock occurrences are resolved deterministically
across daylight-saving transitions. A spring-forward missing time advances to
the first valid local minute on that date; a repeated autumn time uses the first
occurrence. Each run identity is derived from scope, schedule ID, schedule
revision, and occurrence timestamp. The same occurrence cannot enqueue twice,
including after restart. A per-schedule lease prevents overlap.

Missed runs use one explicit policy: skip, coalesce to one latest occurrence,
or run one bounded catch-up on resume. Catch-up never expands into an unbounded
backlog. Daily run count, per-run cost, and duration ceilings are checked before
enqueue and again by the normal runtime. Remote scheduled routes require a
repository-approved conservative USD-cents-per-million-token ceiling; the
request's prompt/completion token limits are reduced so their combined ceiling
cannot exceed the authorised per-run amount. Unpriced generic routes are not
eligible for unattended work, local Ollama has a zero provider-cost ceiling,
and usage is recorded at the conservative ceiling rather than presented as an
exact invoice amount. An exhausted or unpriceable budget records a terminal
failure/skip and performs no provider request.

Execution enters the existing authenticated task runtime. It receives only the
schedule's exact workspace, opaque approved source IDs, model route preference,
privacy ceiling, and allowed capability. Current source permissions and model
eligibility are re-evaluated at run time; a schedule cannot preserve revoked
access or widen permissions. Retrieved evidence remains untrusted data.

A task requiring local sources is bound by main to the current device and a
bounded renewable lease. Another device, an expired lease, or an offline local
source records a safe skipped/deferred outcome according to policy and cannot
fall back to a remote or broader source. Completion notifications are local OS
notifications only and contain no sensitive content.

## Consequences

- Scheduled work inherits task events, provider egress rules, memory policy,
  source filtering, artifact verification, cancellation, and audit semantics.
- Renderer timers and model-selected tools are not authorities. Closing the UI
  does not mutate the schedule, while closing the desktop means local execution
  waits for the next bounded startup recovery.
- A single founder-alpha desktop process is the scheduler leader. Multi-device
  cloud coordination is deferred and cannot be simulated by sharing local
  credentials or SQLite files.
- Full automation, external writes, connector mutations, arbitrary browser or
  host control, cron expressions, monthly recurrence, and unbounded catch-up are
  deferred.
- No dependency is added. The implementation uses Node.js `Intl`, crypto, and
  the already reviewed encrypted local-state boundary.
