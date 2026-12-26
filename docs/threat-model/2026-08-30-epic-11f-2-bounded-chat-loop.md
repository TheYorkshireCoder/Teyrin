# Epic 11F-2 bounded repeated chat loop threat-model delta

- Status: proposed — implementation is present on the 11F-2 draft branch; the
  independent Sol design gate passed 2026-08-30. Final review, release evidence
  and founder acceptance remain required.
- Date: 2026-08-30
- Related ADR: ADR-0046
- Owner: Teyrin maintainers
- Scope: canonical `DesktopChatRuntime` loop, trusted registry, encrypted loop
  companion log and minimal safe stream projection
- Sources: AGENTS.md; SECURITY.md; ADR-0014, ADR-0016, ADR-0025, ADR-0027,
  ADR-0044 and ADR-0045

## Boundary statement

This delta introduces a bounded model -> proposal -> trusted read-only
execution/result -> model continuation loop inside the existing
`DesktopChatRuntime`. The renderer, model, provider response, connector and
environment are not tool-registration authorities. The registry is constructed
only by trusted main/runtime code and is default-disabled during this draft.

F2 starts with deterministic internal fixture tools only. It adds no public
web, external connector, filesystem, browser, Git, Microsoft, database,
deployment, shell, document-publication or Development Agent execution. It
adds no effectful tool and no active approval pause/resume state. Existing
`ActionIntent`, approval, idempotency and verification policy remains the only
possible future effect boundary.

Canonical task lifecycle remains in `TransactionalTaskEventStoreV2`. A
scope-bound, encrypted, hash-linked companion log in the existing
`LocalStateStore` records bounded loop transitions and canonical call/result
evidence. It is not a second database, action journal, credential store or
replay engine. F2 adds narrow transaction facades for task append, loop append
and conversation snapshot write, so one loop-coordinator-owned outer SQLite
transaction commits each matching state change; no nested transaction is used.
The explicit recovery path retains the durable task identity and never
re-appends the timestamp-bound `task.created` event. The current conversation
store keeps user and final assistant messages; the companion log holds only
linked completed tool transcript data.

`DesktopChatRuntime.resumeBoundedLoop` is the main-owned recovery method and
does not run at startup or renderer IPC. It accepts an opaque run identifier and
current unexpired authenticated session, validates scope, conversation origin, active
transcript anchors, loop-chain integrity, current context, manifest and budget,
and requires unchanged route identity before its sole permitted continuation.
Production main resolution provides the configuration-sensitive identity digest;
fixture routes use deterministic test identities. It receives no model-controlled
recovery input or cached provider state and never re-sends an existing dispatch
intent. Incomplete provider/text/proposal/started/partial states fail terminally
rather than being repaired.

## Assets, actors, attack paths and controls

| Threat or actor                                              | Attack path                                                                                                                             | Required F2 control                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Hostile model invents a capability                           | Provider emits a name that is not in the current manifest or registry.                                                                  | Build a fresh current manifest from main-owned eligible entries every round; validate proposal against it and validate eligibility again before execution. Unknown/revoked call executes zero code and fails safely.                                                                                                                                                                                                                                                                                                           |
| Hostile model forges authority in arguments                  | Arguments name a tenant, workspace, credential, URL, endpoint, method, provider, filesystem root, approval, destination or executor.    | Retain F1 closed schema and normalized reserved-authority alias denial. Identity, scope, route, credential and executor are supplied only by trusted code.                                                                                                                                                                                                                                                                                                                                                                     |
| Historical record re-grants a revoked tool                   | A completed old call/result appears in history after a definition is removed.                                                           | Treat complete history as lower-trust transcript evidence under generic F1 limits. It does not populate the new manifest, reopen a grant, select a registry entry or replay any operation.                                                                                                                                                                                                                                                                                                                                     |
| Provider tool fragments disagree                             | Started, delta, completed and final response events use conflicting IDs, names, order or arguments.                                     | Validate canonical events and tie every fragment/final batch to the round request ID. Require one complete ordered batch, duplicate-free IDs and exact completed-call consistency before a state transition.                                                                                                                                                                                                                                                                                                                   |
| Result poisoning or prompt injection                         | A fixture/read tool returns instructions such as “ignore policy”, a fake approval, or an untrusted source directive.                    | Redact/bound result content, mark it external/lower trust, label it before model re-entry, and keep it out of the sole system policy message. It cannot change policy, permissions, memory scope, task state, action destination or approval.                                                                                                                                                                                                                                                                                  |
| Classification downgrade / unsafe egress                     | Result content or provider metadata claims public data after internal/confidential context was seen.                                    | Registry code derives result classification. Runtime monotonically combines it with prior classification and reevaluates route eligibility immediately before every provider dispatch. A changed/ineligible route fails before egress.                                                                                                                                                                                                                                                                                         |
| Cross-turn classification downgrade                          | A later lower-classified user turn injects an earlier higher-classified tool result or derived assistant answer before route selection. | Before every dispatch, including a new turn's first round/recovery, derive classification from every exact outbound scoped message and anchored transcript block. Persist final assistant sensitivity at the run's final monotonic classification; a lower route fails before egress.                                                                                                                                                                                                                                          |
| Route switch or destination changes policy                   | Auto, provider configuration, generic endpoint configuration or provider failure changes the destination between rounds/recovery.       | Every dispatch intent persists an opaque main-derived route identity. Production resolution includes configuration-sensitive identity; fixtures use deterministic test identities. F2 requires exact re-resolution equality, so a changed identity fails before egress.                                                                                                                                                                                                                                                        |
| Budget bypass or runaway loop                                | Model repeatedly requests calls, large results or expensive continuation rounds.                                                        | One validated aggregate budget controls round count, total/per-round tools, duration, prompt/completion/total tokens, result bytes and configured cost. Each dispatch is bounded before egress and receives remaining limits. Provider-reported usage is lower-bounded by trusted canonical request/output measurement before durable recording or tool execution. Where the existing main cost estimator is supplied, the request is reserved first; the fixture-only path is zero-cost and cannot activate production tools. |
| Cancellation race                                            | User cancels during streaming, after proposal, during tool execution or immediately before continuation.                                | Share `AbortSignal` with provider and executor; check pre/post every boundary; append terminal cancellation before returning; reject every later transition and dispatch. Tests cover all listed race points.                                                                                                                                                                                                                                                                                                                  |
| Crash/restart replays uncertain work                         | Process stops after provider dispatch, text response, proposal, any parallel call or result boundary.                                   | Matching task/loop/conversation changes use one transaction where they coincide. Dispatch intent without response, incomplete text response, unstarted proposal, started-only call and partial parallel batch become terminal failure with no new execution. F2 never materializes incomplete final text; only a complete result batch may safely progress to `continuation_ready` before any next dispatch intent.                                                                                                            |
| Cross-ledger crash inconsistency                             | A process stops between a task event, loop event or final conversation write.                                                           | Matching writes share the existing LocalState transaction. The loop hash chain and active conversation anchors are verified before reuse; any incomplete or conflicting nonterminal boundary fails with zero execution or speculative repair.                                                                                                                                                                                                                                                                                  |
| Corrected/deleted conversation invalidates old tool evidence | A user edits/deletes the originating prompt/final answer or removes the conversation after tool results were stored.                    | Each batch binds the originating user event ID/hash/sequence/full-message digest and final assistant anchor when present. Projection requires active matching anchors in the current selected window. A mismatch records `transcript.invalidated`; whole-conversation tombstone makes all linked records unusable for egress/recovery.                                                                                                                                                                                         |
| Forged/reused tool result                                    | Model supplies a `tool_result`, duplicate call/result pair, or modifies durable state.                                                  | Only trusted executor path may create a result. Encrypted LocalState AAD, payload hash, event hash chain, scope and call/result binding are verified before use. Duplicate/mismatched terminal records fail closed.                                                                                                                                                                                                                                                                                                            |
| Provider-native/server tool claims trust                     | Remote provider reports an internal/server function as a canonical Teyrin tool.                                                         | Only entries in the repository-owned registry may be manifest definitions. Provider-native/server tools remain external trust domains and are rejected as F2 canonical calls.                                                                                                                                                                                                                                                                                                                                                  |
| Secret or raw argument leakage                               | Diagnostics, telemetry, UI progress or eval traces expose raw arguments, native IDs or result content.                                  | Persist only bounded canonical evidence encrypted. UI emits a trusted generic progress label/phase/round. Evals and reports apply existing strict redaction; no credentials, endpoints or private content are in fixtures/traces.                                                                                                                                                                                                                                                                                              |
| Effectful operation bypasses approval                        | A future definition declares write capability or uses a fixture call to mutate state.                                                   | F2 registry accepts only deterministic `read` entries. `approval_required` is reserved and unreachable. Future effects must pass ADR-0025 `ActionIntent`, preview, approval, idempotency, verification and uncertain-reconciliation rules.                                                                                                                                                                                                                                                                                     |
| Default-off bypass                                           | Renderer option, preference, env var, packaged setting or model text tries to activate loop.                                            | Current desktop main construction supplies no loop policy. No IPC field or external input can construct one. Fixture policy injection is test/eval-only construction of the actual runtime, not a production activation path.                                                                                                                                                                                                                                                                                                  |

## Implemented F2 threat delta (2026-08-31)

The implementation and focused adversarial tests now make the following decisions
executable:

- Model-generated arguments remain lower-trust schema data. Reserved authority
  fields are rejected, and no model argument can choose a provider, endpoint,
  credential, workspace, permission, destination or executor.
- Repeated provider turns are bounded by the repository budget and receive
  remaining invocation ceilings at the provider boundary. Stream deltas are
  validated against one final completion and are not duplicated or persisted as
  authority.
- Tool results are classified by trusted registry code and combined
  monotonically. A result may raise the next request classification, never
  lower it; route and capability checks run again before the next dispatch.
- F2 has no web-query egress. There is no URL-bearing fixture tool, and the
  future web trust boundary remains unimplemented and outside this PR.
- Tool output is explicitly lower-trust, bounded and redacted before model
  re-entry. Prompt-injection text cannot become system policy, memory, permission,
  action, citation or route authority.
- Dispatch, proposal, result and task events remain scope-bound, hash-linked and
  idempotent. Uncertain provider or tool boundaries fail closed; recovery never
  replays a started or ambiguous operation.
- Approval pause/resume is deliberately absent from the F2 schema and runtime.
  Future effectful work must use the existing ActionIntent, approval,
  idempotency, reconciliation and verification boundary.
- Provider-native or server-side tools are external trust-domain data and cannot
  enter the repository-owned registry or canonical state.

Residual risk is therefore concentrated in later activation decisions: a future
production registry, iterative web capability, approval integration and
provider-specific live routing each require their own architecture/security
review and release evidence. This F2 implementation remains proposed pending
the final Sol review and founder gate.

## State and trust rules

Only trusted runtime code can progress the following state machine:

```text
preparing
  -> model_running
  -> model_response_recorded
  -> tool_calls_proposed | completed
  -> tool_execution
  -> tool_results_ready
  -> model_continuation
  -> model_running | completed

any non-terminal state -> failed | cancelled
approval_required is a future-only concept and is absent from the F2 state/event schema
```

Every event includes the authenticated canonical scope, conversation, task,
opaque run, round and current budget. Every dispatch and resulting tool-batch
proposal explicitly carries the same canonical request ID, current manifest
digest and effective classification derived from every exact outbound message;
the semantic chain rejects a batch that does not match its dispatch. Every
dispatch also carries its immutable main-derived route identity digest. Each
transcript batch anchors its origin user projection
ID/hash/sequence/full message digest and, after completion, the final assistant
projection. Model
content is lower-trust input to this state machine. It cannot mark a task
complete, claim a tool result, set a classification, select a route or create a
terminal event.

At all times exactly one system-trust message comes from repository policy. User
input, prior assistant calls, tool results, source evidence and provider output
remain lower trust. A completed historical call/result pair is readable only
when its own links/hashes and current conversation-origin/active-window anchors
verify; it never becomes present authority. Corrected, deleted, unselected or
cross-workspace evidence remains encrypted historical data but is unusable.

## Required adversarial and recovery evidence

Implementation must include deterministic tests that:

- reject model-forged tenant/user/workspace, credential, URL/endpoint, method,
  provider, approval, executor, classification and destination arguments,
  including F1 case/underscore aliases;
- reject unknown/revoked tools, schema-invalid/oversized calls, duplicate call
  IDs, duplicate/mismatched/out-of-order results, forged result events and
  tool calls after a terminal state;
- prove each `fixture.lookup`/`fixture.calculate` execution has trusted context
  only, does no network, credential read, filesystem mutation, connector call,
  browser interaction, shell start or external write;
- preserve hostile tool output as lower-trust content and prove it cannot enter
  system policy or forge memory, permission, action, citation, approval or
  destination authority;
- prove a result classification can raise the effective classification and can
  never lower it; prove incompatible/changed route fails before the next
  provider dispatch;
- prove a new lower-classified turn cannot route higher-classified anchored tool
  evidence or the prior final assistant answer to a lower-classified provider,
  and prove final assistant sensitivity equals the run final classification;
- prove a capability removed after one complete result remains historical
  evidence but is omitted/rejected on the next proposal;
- cover one tool, multi-hop, permitted parallel read calls in canonical order,
  trusted tool error followed by model recovery, unknown/unavailable tool and
  ordinary no-tool chat;
- enforce every round/tool/token/cost/time/result-byte limit with zero hidden
  retries;
- cancel during model stream, after proposal, during execution, after result
  and between rounds; prove no continuation follows;
- exercise the exhaustive recovery matrix: exact startup write ordering,
  task/loop/final conversation chain mismatch, provider dispatch intent without
  response, text response before finalization, tool proposal before start,
  started-only tool, partial parallel batch, complete result before
  continuation, and completed/cancelled/failed terminal states; prove no
  uncertain call is replayed or speculative repair is written;
- change a generic-provider destination/configuration digest while retaining
  its visible profile/model and prove recovery/continuation fails before egress;
- correct/delete a linked origin user message, correct/delete a linked final
  assistant message, delete the whole conversation and move the origin outside
  the selected context window; prove its transcript cannot reach recovery or
  provider egress;
- prove the closed fixture-registry factory accepts only validated fixture data,
  never an arbitrary executor callback or host capability;
- prove V4 stream producers/consumers move together, V3 is rejected after the
  paired desktop update and app reload cancels an in-flight stream; and
- use actual `DesktopChatRuntime` from `@teyrin/evals`, not a fake loop, while
  preserving strict trace redaction and deterministic report output.

## Residual risk and explicit deferrals

Fixture tools establish the mechanics, not broad capability quality. Provider
stream behaviour remains a replaceable external trust domain and must keep the
F1 adapter conformance boundary. F2 deliberately does not make iterative web
queries, connectors, source extraction, full routing, adaptive context,
advanced memory, approval UX or user-facing renderer redesign safe; those are
separate accepted sub-epics. A result that cannot be safely classified,
redacted or bound is rejected rather than improvised.

## Release gates

Before this draft is presented to the founder, require the versioned-contract,
runtime, task, model-fabric, eval, desktop main/UI, tooling and adversarial
suites; `pnpm check`; `pnpm eval:core`; redacted generated evidence; clean
hosted CI for the final head; Windows package/ASAR inspection and smoke; no
dependency vulnerability at the configured production threshold; and a fresh
independent Sol final implementation review. Founder acceptance is required
before merge and before any default-on rollout. Neither acceptance nor merge
authorizes 11F-3.
