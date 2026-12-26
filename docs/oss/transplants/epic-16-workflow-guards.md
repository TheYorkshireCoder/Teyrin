# Epic 16 workflow-guard reference brief

- Upstream: `coasty-ai/open-cowork`, `fbbc6713912f28db593b2954cdf270c601f3dd5e`
- Candidate path: `packages/core/src/agentLoop.ts`
- Licence: MIT root; no source copied.
- Verdict: ADAPT candidate, later.

Bounded steps, wall-clock deadlines, consecutive-failure limits, idle/repeat
detection and cooperative cancellation are useful patterns. Teyrin must express
them through TaskEvent v2 as typed stalled/deadline/repeated-action records,
not import an upstream run schema. Retries, approvals, idempotency,
reconciliation and compensating actions remain Teyrin-owned.
