# 0038. Mission Control as a governed projection

Date: 2026-08-21

## Status

Accepted for Epic 11D closure on 2026-08-23.

## Context

Teyrin needs one operational view across interactive tasks, schedules and trusted actions. The first implementation held mutable run and cost maps in Electron main. Those maps were not fed by the canonical runtimes, disappeared on restart, double-counted updated costs and could present pause/resume/retry controls without a corresponding execution controller. That is not an acceptable trust boundary.

## Decision

1. Mission Control is a read projection, never a second task system. Its run history comes from `TransactionalTaskEventStoreV2` and `ScheduledTasksRepositoryV1`; pending approvals come from `TrustedActionRepositoryV1`.
2. `TransactionalTaskEventStoreV2` maintains a transactionally updated, encrypted task-ID index partitioned by the authenticated canonical tenant/user/workspace scope. Callers cannot provide scope.
3. A task-created event may carry a bounded descriptor (family, display name and optional parent task). A completed event may carry provider-neutral measured usage and a locally calculated cost estimate. Both remain inside the hash-chained task event.
4. Every Mission Control read receives the current authenticated control-plane session. Renderer input cannot label a different scope.
5. An intervention is enabled only when main owns a matching live controller. In founder alpha, streaming chat supports cancellation. Pause, resume and retry fail closed until a step runtime supplies durable checkpoints and explicit handlers.
6. Cancelling aborts the real provider request. The owning runtime writes the terminal TaskEvent; Mission Control does not manufacture a competing terminal event.
7. Action approval continues through the canonical trusted-action repository. The UI shows destination, preview, revision, payload hash and preview hash. Mission Control cannot execute the action.
8. Costs are labelled estimates and are calculated only from measured completed-response token usage and main-owned route pricing. Re-reading or updating a run cannot add cost again.
9. The renderer receives bounded projections and safe errors only. Existing sensitive IPC sender, frame, origin, session and capability checks remain mandatory.

## Consequences

- Restart, duplicate refresh and workspace-switch behaviour derives from durable canonical records.
- Legacy tasks written before the index are not guessed into the view; new canonical executions are indexed as they append.
- Unsupported controls are visibly absent and are refused by main if invoked directly.
- Epic 12 may consume the same approval ledger, but cannot add write authority to Mission Control or bypass payload-bound approval.
