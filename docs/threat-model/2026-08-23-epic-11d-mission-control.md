# Epic 11D Mission Control threat-model delta

Date: 2026-08-23

## Protected assets

Canonical task-event chains, authenticated scope, live cancellation controllers, scheduled-run history, trusted action intents, approval bindings, provider usage and cost projections.

## Trust boundaries

- Renderer to sensitive Electron IPC: untrusted presentation input to authenticated main-owned authority.
- Mission Control projection to task/schedule/action repositories: read-only composition over encrypted canonical state.
- Main to provider stream: cancellable bounded request whose completion supplies measured usage.

## Threats and controls

| Threat                                                       | Control                                                                                                                                                                                                                                                                                                                      |
| ------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Renderer labels another tenant/user/workspace                | Every method takes the active authenticated session; repository reads use its exact canonical scope.                                                                                                                                                                                                                         |
| A parallel run map diverges after restart                    | No canonical run map exists; runs project from hash-chained task events and schedule history.                                                                                                                                                                                                                                |
| Task enumeration leaks another scope                         | Task IDs are indexed inside the same encrypted transaction and scope partition as the first event.                                                                                                                                                                                                                           |
| Cost refresh or status update double-counts spend            | Rollups are recomputed from one terminal usage record per task; UI labels the result estimated.                                                                                                                                                                                                                              |
| Provider or renderer fabricates prices                       | Tokens come from the validated completion event; pricing comes from the main-owned approved profile.                                                                                                                                                                                                                         |
| Pause/resume/retry changes a badge but not work              | Unsupported operations are absent and fail closed; only a matching live cancellation controller is actionable.                                                                                                                                                                                                               |
| Cancellation creates contradictory terminal events           | Mission Control aborts the owning controller; the task runtime alone appends cancelled.                                                                                                                                                                                                                                      |
| Approval changes after preview                               | Canonical approval binds revision, payload hash, preview hash, policy hash, actor, device and session epoch. Mission Control displays the binding and delegates approval.                                                                                                                                                    |
| Approval queue becomes an external-write bypass              | Mission Control has no executor and creates no new action authority. Epic 12 adapters must use the trusted-action state machine.                                                                                                                                                                                             |
| Stale renderer polls after workspace switch                  | Main re-derives the current session on every IPC; repository scope prevents stale data disclosure.                                                                                                                                                                                                                           |
| Renderer-selected model bypasses provider policy             | Manual selection is only a preference. Main resolves it against configured, approved and eligible routes; an unavailable exact selection fails closed.                                                                                                                                                                       |
| Review follow-up selects an ungranted repository             | Target history is read only from the authenticated scoped conversation and can select only among repositories already returned by the permission-checked connector.                                                                                                                                                          |
| Clarification loses review consent or depth                  | Main resolves the authenticated durable review seed before workspace consent and preserves its original depth and comparison intent through the clarification turn.                                                                                                                                                          |
| Clarification resends sensitive text under a lower label     | Structured durable messages preserve stored sensitivity. Main takes the monotonic maximum across the seed, current turn and repository evidence for routing, every model request and the saved answer.                                                                                                                       |
| Unrelated later chat silently launches another review        | Durable continuation is accepted only when the immediately preceding verified Teyrin-authored assistant turn follows a user-authored review request, asks for a repository and the reply exactly matches one listed choice.                                                                                                  |
| Model output forges a repository clarification control       | Conversation projection preserves source trust. External assistant text cannot satisfy the verified Teyrin clarification marker even if it reproduces the same words and repository labels.                                                                                                                                  |
| Assistant output injects active markup                       | The renderer constructs bounded React elements from parsed text and never evaluates raw HTML or uses `dangerouslySetInnerHTML`.                                                                                                                                                                                              |
| Review event clears the readable assistant response          | The review event retains a compact text lead and renders the interactive card; the durable saved response remains available after refresh.                                                                                                                                                                                   |
| Malformed reviewer output appears as a clean review          | A non-empty findings response whose entries all fail canonical evidence/citation parsing fails the reviewer; it cannot become an empty successful run.                                                                                                                                                                       |
| A narrow scan is presented as a complete review              | Exact coverage is labelled full or partial in the response and card. Bounded selection cycles across repository areas, code, contracts, tests, documentation and configuration.                                                                                                                                              |
| One large file crowds every other quick-review surface out   | A multi-file quick review defers any single file that would consume over half of its sole request and reports the omission.                                                                                                                                                                                                  |
| Private evidence leaks through automatic web search          | Ordinary repository review records a repository-only evidence plan before consent or dispatch. Only an explicit competitor comparison may use the bounded public-search path.                                                                                                                                                |
| Comparison denial is parsed as search consent                | Only affirmative comparison language authorizes the comparison path; nearby denial language fails closed.                                                                                                                                                                                                                    |
| Search permission and outbound query use different turns     | Main prepares the evidence plan from the exact resolved durable review request, binding comparison intent, query and classification before consent or dispatch.                                                                                                                                                              |
| Public search text changes policy or findings                | Search results are lower-trust evidence, separated in the reviewer prompt; every actionable finding still requires an in-bounds canonical repository anchor.                                                                                                                                                                 |
| A saved comparison citation loses its evidence after restart | Direct review search writes a separate versioned three-event receipt atomically with the assistant message and parent completion. Restoration requires exact scope, parent run/attempt/task, active user and assistant anchors, completion hash, public search/fetch provenance, manifest hash and monotonic classification. |
| A forged or partial receipt makes an arbitrary URL trusted   | Receipt sources must be active, public HTTPS search/fetch citations. The ledger has exactly three hash-linked events and deterministic parent-bound identity; partial, mixed, changed, downgraded or mismatched receipts are withheld.                                                                                       |
| A new receipt event breaks rollback chat-loop readers        | Receipts use a separate versioned contract and table. The closed 2026-08-30 chat-loop event set is unchanged and never indexes receipt runs.                                                                                                                                                                                 |

## Adversarial acceptance

- cross-tenant, cross-user and cross-workspace task enumeration returns no run;
- task index survives restart and duplicate task-created replay does not duplicate it;
- repeated cost reads are identical;
- changed intervention payload under the same key is rejected;
- direct pause/resume/retry calls without a live handler are rejected;
- cancellation targets only a matching current live task;
- approval projection exposes exact hashes but no action payload secrets;
- packaged renderer cannot supply scope, provider price or task status;
- non-empty malformed reviewer findings fail visibly, while genuine empty and verification-rejected results use distinct summaries;
- the reviewer request contains the fixed broad engineering rubric and every persisted finding retains an in-bounds evidence anchor.
- bounded quick-review selection includes production code, contracts, tests and
  documentation before exhausting its request budget, independent of incoming
  evidence order;
- one-word clarification retains the original review mode and is treated as
  repository work before workspace-context consent;
- a restricted clarification seed keeps reviewer route probes, reviewer and
  adjudicator requests, and the saved answer restricted; an unrelated turn
  after a completed review does not start another review;
- an external-trust assistant message that reproduces the clarification marker
  and repository labels cannot authorize a one-word review continuation;
- OpenRouter search receives one fixed instruction and exactly the typed query, with five-result, 800-output-token, byte, timeout and no-redirect bounds;
- an ordinary repository review records `repository_review_only` and performs
  no public search, while an explicit competitor-comparison prompt plans public
  search, explicit comparison denial stays offline, and a restricted or
  confidential query fails closed;
- a near-budget first file cannot crowd code, contract, test, documentation and
  configuration representatives out of a one-request quick review;
- public comparison evidence can cite the web but cannot replace the repository anchor required for an actionable finding.
- a completed direct comparison receipt survives restart only while its
  parent attempt, active conversation anchors, completion hash and exact public
  locator manifest still match;
- partial, changed, inactive, private, internal-host and parent-mismatched
  receipts restore no citation, and a failed parent transaction leaves no
  receipt rows.

## Deferred risk

- Durable step checkpoints for true pause/resume/retry remain outside founder-alpha 11D. Those controls must remain disabled until a canonical step runtime exists.
- Installer signing remains required before public release.
