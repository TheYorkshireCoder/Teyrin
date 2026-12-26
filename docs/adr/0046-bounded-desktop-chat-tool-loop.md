# ADR-0046: Bounded repeated DesktopChatRuntime model-tool-result loop

- Status: proposed — implementation is present on the 11F-2 draft branch; the
  independent Sol design gate passed 2026-08-30. Final Sol review, release
  evidence and founder acceptance remain required.
- Date: 2026-08-30
- Owners: Teyrin maintainers
- Related epic: Epic 11F-2, bounded repeated chat tool loop
- Supersedes: no ADR; extends ADR-0014 and ADR-0045

## Context

ADR-0044 established the measured Core Experience Recovery baseline and kept
ordinary chat on the existing `DesktopChatRuntime`. ADR-0045 then defined the
repository-owned, lower-trust model-tool protocol without an executor or
ordinary-chat tool loop. Its final historical/current-capability rule is
preserved here: a completed historical tool record is transcript evidence; it
never grants current capability or replay authority.

The current runtime prepares scoped context, resolves one approved route, sends
one model request and completes. That cannot perform a bounded follow-up after
a model proposes an approved operation. Replacing it with a parallel "agent"
runtime would duplicate conversation, task, classification, routing and action
boundaries. It would also make cancellation and recovery ambiguous.

This ADR defines the smallest durable extension of the canonical runtime. It
proves the loop only with deterministic, read-only fixture tools. It does not
enable iterative public web, connectors, filesystem access, browser control,
external writes, approval UX, Development Agent work or Epic 12.

## Decision

### 1. One canonical runtime, staged and default-off

`DesktopChatRuntime` remains the sole desktop chat orchestration path. The
loop is an internal stateful mode of that runtime, not a new agent, task type,
renderer surface or provider API. Existing one-shot chat stays the default
production path during this draft-PR/founder-review stage.

The loop mode is absent from every current desktop main-process construction.
`chatLoopPolicy` is a code-only constructor dependency with no renderer IPC,
prompt, model, provider metadata, connector, preference, environment,
development-server, packaged-build or command-line activation path. Without
that main-owned policy, `DesktopChatRuntime` retains the existing one-shot,
tool-free path. Tests and `@teyrin/evals` may inject only the closed,
deterministic fixture policy into the real runtime; this is not a production
activation path and imports no eval framework into production.

Founder acceptance of this draft does not itself flip the compiled default. A
subsequent explicitly reviewed enablement decision must provide its own rollout
and package evidence. Rollback before that point is a main-owned disablement:
no new manifests are offered and active loops cancel before their next model or
tool boundary. Completed lower-trust records remain readable evidence but are
never re-executed.

### 2. Repository-owned loop state and explicit state machine

`@teyrin/contracts` owns a versioned `chat-loop-v1` envelope, validators,
budget snapshot and event vocabulary. `@teyrin/chat-runtime` owns the
state-machine implementation and a small encrypted companion log using the
existing `LocalStateStore`; it is not a new database. The existing
`TransactionalTaskEventStoreV2` remains canonical for task lifecycle,
idempotency and terminal status.

Every companion-log event is scope-bound, sequence-ordered and hash-linked.
The dispatch intent and its resulting tool-batch proposal explicitly bind the
conversation, task, opaque loop run, round, canonical request ID, current
manifest digest, effective classification and active budget; the semantic chain
requires the batch to match its exact dispatch. Every dispatch intent carries a
SHA-256 route identity digest over the approved provider/profile, model,
endpoint-profile identity, destination/configuration digest and relevant data
policy—not the endpoint or credential itself. The log holds only bounded
canonical call/result transcript evidence,
redacted tool result data and trusted state transitions. It holds no reusable
credential, endpoint, approval, workspace selector, provider-native ID or
executor command.

Where a boundary changes both loop and task/conversation state, the matching
records are committed in one `LocalStateStore` SQLite transaction through narrow
repository-owned transaction facades. The runtime never repairs an ambiguous gap
by re-running a provider or tool call. The explicit recovery path never
re-appends `task.created`; it retains the persisted task identity and writes only
the required terminal task event when it fails closed.

| State                     | Trusted transition and meaning                                                                                                                  |
| ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `preparing`               | Main-authenticated input, scoped context and initial budget are being assembled.                                                                |
| `model_running`           | A single canonical request has been durably recorded before dispatch.                                                                           |
| `model_response_recorded` | A verified normalized provider response and usage are durable; it is either awaiting final local materialization or a tool-proposal transition. |
| `tool_calls_proposed`     | A complete, ordered, current-manifest-valid batch was received; it is still only a proposal.                                                    |
| `tool_execution`          | A registry-resolved read-only operation has a durable `tool.started` record.                                                                    |
| `tool_results_ready`      | Every call in the batch has one immutable, bounded success/error result.                                                                        |
| `model_continuation`      | A complete prior batch is ready to be included as lower-trust history in one next request.                                                      |
| `completed`               | A text completion was durably persisted and the task is terminally completed.                                                                   |
| `failed`                  | A redacted terminal failure was durably recorded; no automatic reset occurs.                                                                    |
| `cancelled`               | Cancellation was observed and made terminal; no further dispatch or execution occurs.                                                           |
| `approval_required`       | Future-only design concept; deliberately absent from the F2 state/event schema.                                                                 |

Only runtime code performs transitions. Provider/model events are validated as
lower-trust inputs and cannot assert a state, task completion, approval or
budget value. A response whose tool fragments, completed calls, final
`finishReason`, request ID or batch ordering disagree fails closed.

### 2A. Atomic boundary protocol, reconciliation and recovery entry point

The existing transaction wrappers cannot be nested. F2 therefore first adds
narrow repository-owned transaction facades over the one existing
`LocalStateStore`: `TransactionalTaskEventStoreV2` appends within a supplied
transaction, `FounderStateRepository` saves a conversation snapshot within that
same transaction, and the loop companion log appends within it too. The
runtime's loop coordinator owns the outer transaction. It never calls the
public transaction-wrapping methods from inside that transaction, and no
renderer/provider/model callback receives the transaction facade.

Implemented write-ahead order is exact at each durable boundary:

1. New run: atomically persist the authenticated input fingerprint, linked user
   conversation message, `task.created` and `run.prepared`.
2. Each model dispatch: atomically persist `round.dispatch_intent` before the
   provider request. A normalized response is persisted before a tool proposal;
   the proposed batch is then persisted before any tool can begin.
3. Tool start: atomically persist matching `tool.started` task and loop events;
   execute outside that transaction only after it commits.
4. Tool terminal: atomically persist the matching task terminal event and loop
   result. `round.results_ready` is written only after every call has a terminal
   result, and `round.continuation_ready` is a separate durable boundary.
5. Final answer/cancellation/failure: atomically persist the final linked
   conversation projection where applicable, the loop terminal state and the
   matching terminal task event. Non-authority telemetry may be written later.

A provider request with a durable dispatch intent but no durable response is
uncertain and is never sent again.

The implemented recovery matrix is deliberately narrower and fail-closed:

| Durable observation after authenticated scope/origin/route validation                                                                                                                            | F2 recovery action                                                                                                                                                                                  |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| No dispatch intent, any incomplete provider response, stop/text response without terminal materialization, unstarted proposal, started-only tool, partial batch, invalid chain or invalid anchor | Append a terminal recovery failure; perform no provider or tool execution.                                                                                                                          |
| Complete, exact ordered terminal tool batch with an active origin anchor and no later dispatch intent                                                                                            | Reuse the immutable lower-trust result only. If needed, write `round.results_ready` once, then `round.continuation_ready`, re-evaluate current route/manifest/budget and dispatch one continuation. |
| Completed, cancelled or failed run                                                                                                                                                               | Reject resume as terminal; do not transition, dispatch or execute.                                                                                                                                  |
| Changed route identity, conflicting scope/hash/sequence, missing conversation origin or unusable transcript                                                                                      | Fail closed before egress or execution.                                                                                                                                                             |

`DesktopChatRuntime.resumeBoundedLoop` is the explicit main-owned recovery
method. It is not wired to renderer IPC or automatic startup. It accepts only a
current unexpired authenticated session and opaque run ID, rebinds the persisted scope and
active origin anchor, then re-evaluates the current route, manifest and budget
before the sole permitted continuation. It uses no cached provider payload,
credential, native provider state or model-controlled recovery input. F2 does
not materialize an incomplete final text response and never re-sends an existing
dispatch intent.

### 3. Main-owned trusted registry and execution authority

The runtime receives an immutable main-owned registry. A registry entry has a
canonical name, bounded model-visible description and closed input schema,
effect class, maximum result bytes, applicable classifications, trusted
eligibility predicate, trusted executor, cancellation behaviour, trusted
progress label and result-classification derivation. Only trusted main/runtime
code constructs entries or selects their eligibility. The runtime options do not
accept arbitrary executor callbacks: a closed repository-owned factory creates
one of the bounded deterministic fixture registries from validated fixture data.
Production main construction supplies no loop policy or registry. Tests select a
fixture data set, never a host callback or arbitrary capability.

A canonical `tool_call` is a proposal only. At each round the runtime first
re-derives the effective classification from the exact outbound context, then
builds a fresh manifest from main-owned eligible entries and records its stable
digest. F2's closed fixture predicate uses only that classification and trusted
round policy; authenticated session, scope and route are bound by the enclosing
runtime and are inputs a future production registry must also make explicit.
The runtime validates every proposed call against the active definition and
revalidates eligibility immediately before execution. A missing, revoked,
malformed, oversized, duplicate or otherwise unavailable call executes zero
code and becomes a bounded lower-trust error result; only the normal bounded
continuation/failure policy decides what happens next.

The model cannot select a tenant, user, workspace, connector grant, credential,
endpoint, URL, HTTP method, filesystem root, executable, provider, approval,
classification, destination or executor. F1's normalised reserved-authority
argument denial remains mandatory. Main-owned context supplies identity and
scope; arguments are only schema-valid lower-trust data.

F2 registers only deterministic synthetic read-only tools such as
`fixture.lookup` and `fixture.calculate`. They require no network, credential,
connector, browser, filesystem mutation, Git access or external mutation.
The closed F2 factory has no input shape for an effectful definition. A later
accepted ADR would need to add a separate production registry path bound to the
existing `ActionIntent`/approval/idempotency/verification controls. No approval
pause/resume implementation is activated here.

### 4. Model rounds, transcript integrity and result trust

For each model dispatch the runtime constructs one canonical `ModelRequest`.
It uses the current manifest only for new provider proposals. A tool response
must contain a complete canonical call batch, then the runtime records one
lower-trust `tool` result per call in canonical order before it can continue.
The assistant call message and result messages are saved in the encrypted
conversation companion log and injected beside their linked user turn for later
history. Every batch binds the immutable originating user
`ConversationProjectionMessage` ID, event hash, sequence and stable full-message
digest; a completed final answer also binds its assistant projection. The
existing `ConversationEventStore` continues to own those user/final-assistant
messages; the companion log is subordinate loop evidence, not a second
conversation model.

Before recovery or provider egress, the runtime loads the current projected
conversation and requires each anchor it re-enters to remain active, in the
authenticated conversation origin, at the same event hash/sequence/message
digest and inside the bounded recent-context window. Correction changes the
linked message digest and deletion removes the projection, so either makes the
batch unusable. An unusable completed historical transcript is skipped and an
immutable `transcript.invalidated` event is recorded in the current run; an
invalid active recovery anchor fails the run before egress. Retention of the
encrypted record is separate from its usability: deleted, corrected, unselected
or cross-workspace records never enter recovery or provider egress.

Only fully verified completed call/result pairs with valid active anchors are
reconstructed into a later request. A historical pair remains readable while
its anchors are eligible even if its definition disappears, but it does not
cause the disappeared tool to reappear in the new manifest and cannot be
replayed. Tool-result text is explicitly labelled as lower-trust data before
provider re-entry. It cannot become system policy, memory, permission, action
authority, citation truth or destination authority.

Before every route resolution and provider dispatch—including the first round of
a new chat turn and recovery—the runtime derives requirements from the exact
set of scoped messages and companion transcript blocks it will send. Each
injected assistant call/result carries its persisted trusted classification, so
no higher-classified historical result or answer derived from it can be hidden
behind the current user input's lower classification. The provider route is
selected only after that full monotonic aggregate is known. The final assistant
conversation message is persisted with the run's final effective classification,
not the classification calculated before a later tool result raised it.

The runtime accepts trusted executor output only after bounded redaction,
canonical result validation and a content hash. Result classification is derived
by trusted registry code and is combined monotonically with the run's current
classification. A result can raise, never lower, the effective classification.
The model never supplies a result, result classification or result hash.

### 5. Boundaries and unavoidable budgets

`DEFAULT_CHAT_LOOP_LIMITS_V1` is a single validated repository constant.
The draft's hard ceilings are:

| Limit                            |       Ceiling |
| -------------------------------- | ------------: |
| Model rounds                     |             8 |
| Total tool calls                 |            16 |
| Tool calls in one round          |             8 |
| Wall-clock duration              |    120,000 ms |
| Total provider prompt tokens     |        32,000 |
| Total provider completion tokens |         8,000 |
| Total provider tokens            |        40,000 |
| Total tool-result bytes          | 524,288 bytes |
| One tool result                  |  32,768 bytes |
| Estimated remote model cost      |  25 USD cents |

Before each dispatch, the runtime calculates remaining aggregate wall-clock,
prompt/completion/total-token and configured cost budgets, including canonical
message and tool-schema overhead. It passes tighter remaining prompt,
completion and wall-clock limits to the provider boundary. Provider-reported usage is lower-bounded by the trusted canonical request/output measurement before the completion is persisted or a proposal can execute. When the existing
main-owned cost estimator is supplied, it reserves the requested dispatch before
egress and reconciles normalized usage afterwards; the reservation can never
retrospectively authorize another request. The F2 fixture-only path is
zero-cost. Any future production activation must separately require a
conservative remote pricing policy rather than treating this fixture policy as
such. Exhaustion, time overrun or an invalid estimate produces terminal failure
with no retry. These counters are not a parallel cost ledger: final task usage
continues to use the existing task-event completion record.

### 6. Classification and route continuity

The context compiler first selects scoped source, memory and recent-conversation
items. The runtime then adds only eligible anchored companion transcript blocks
and derives requirements from every actual outbound message. Before every
subsequent dispatch, it repeats that exact-message derivation from current
scoped context plus completed lower-trust tool results. It invokes the existing
main-owned route eligibility resolver only after the complete monotonic aggregate
is known. F2 requires the resolved provider/profile/model route identity to
remain exactly equal to its initial identity; it does not implement an Auto
quality/cost reroute or fallback. Production main resolution supplies a
destination/configuration-sensitive identity digest; deterministic fixtures use
test identities. In either case, an identity change fails before egress. Tool
eligibility and support are regenerated on every round.

This preserves ADR-0016 monotonic classification and ADR-0027's provider
destination boundary. It deliberately defers 11F-4's intelligent Auto routing
and any approved fallback policy.

### 7. Cancellation, failures and restart

The caller's existing `AbortSignal` flows to every provider dispatch and every
registry executor. The runtime checks it before and after context preparation,
provider dispatch, proposal validation, each tool start/completion, result
assembly and continuation. Once seen, it durably transitions to `cancelled`,
appends the existing task cancellation event and makes no later model request,
tool call or side effect. An aborted operation is never retried automatically.

Terminal failures distinguish invalid provider proposal, unavailable tool,
schema-invalid arguments, tool error, malformed trusted result, provider
failure, classification/egress denial, route continuity loss, budget/limit
exhaustion, cancellation and recovery uncertainty. There is no hidden retry or
automatic loop reset. The chat stream projects a concise safe failure and the
task is terminal.

Recovery verifies the encrypted companion log's scope, sequence, hash chain,
call/result links, immutable result hashes and active conversation anchors
before any use. The narrower reconciliation matrix above is exhaustive for F2:
incomplete provider/text/proposal/started/partial states fail terminally with
zero new execution; only a complete result batch may progress from
`tool_results_ready` to `continuation_ready` and resume before a later dispatch
intent. Completed, cancelled and failed runs accept no further transition. Any
future effectful operation must use ADR-0025 reconciliation and is never
covered by F2 recovery.

### 8. Minimal streaming projection and observability

The independently versioned desktop chat stream moves atomically from V3 to a
minimal V4 contract with `chat.tool_progress`. Its trusted payload is a bounded
generic status label, phase and round number, for example "Checking fixture
information…". It never includes raw arguments, provider-native IDs,
credentials, URLs, private reasoning, source contents or an approval state.
All local producers and consumers—runtime, main-process forwarding, preload,
renderer and tests—move in the same packaged release. Stream events are
volatile and app reload aborts active streams, so F2 provides no V3/V4 bridge;
an unexpected V3 event is rejected rather than reinterpreted. Existing started,
routed, citation, delta and completed projections remain compatible in meaning;
no renderer redesign is authorized.

The run records deterministic metrics: model-round count, tool-call count,
tool execution duration, total loop duration, accumulated usage and budget
outcome. Metrics are redacted before eval traces or diagnostics.

### 9. Required proof and migration boundary

The real `DesktopChatRuntime` must be exercised through deterministic fixture
providers and fixture registries for one-tool, multi-hop, parallel read-only,
tool-error recovery, unavailable/malformed calls, cancellation, round/tool
limits, classification increase, mid-run revocation and historical-result
scenarios. Tests must prove that ordinary no-tool chat makes one request and
executes zero tools. They must also cover forged authority fields, duplicate
calls/results, result poisoning, cancellation races, every recovery-matrix
state, destination/configuration digest change, cross-turn classification
closure and provider incompatibility.

The final draft requires schema/contract/unit/integration/adversarial/eval,
desktop main and UI, tooling, secret scan, full `pnpm check`, hosted CI,
Windows package and ASAR evidence, plus a fresh independent Sol final review.
No 11F-3 work starts from this ADR or its implementation.

## F2 implementation status (2026-08-31)

The repair implementation on the 11F-2 branch now enforces the design boundary
described above at the actual provider and DesktopChatRuntime seams:

- each bounded dispatch receives non-widening prompt, completion and wall-clock
  ceilings, and the provider adapter applies those ceilings to its request body,
  stream reader and timeout;
- provider text deltas are projected immediately once, while only a fully
  validated completion is persisted;
- every bounded route requires a complete opaque SHA-256 identity digest, and
  the production digest covers the provider profile, model, endpoint profile,
  configuration identity, data policy, budgets and request requirements without
  persisting endpoint or credential data;
- the full model-requirements object, including tool-calling, structured-schema
  and context requirements, is passed to route resolution; provider capability
  eligibility is rechecked for each tool-capable dispatch;
- the registry is a generic repository-owned seam, but the only constructed
  entries remain deterministic fixture.lookup and fixture.calculate read-only
  entries;
- the expanded core evaluation corpus records invocation-budget, streaming,
  capability, schema-context and route-identity observations.

This remains proposed until the final local and hosted gates, package evidence,
independent Sol implementation review and founder acceptance are recorded. No
ordinary chat construction supplies the loop policy, and this status does not
authorise 11F-3.

## Consequences

The assistant gains a reviewed, measurable loop implementation while keeping
all capability choice and execution authority in trusted code. Its initial
fixture-only registry proves the vertical architecture without exposing any
real-world read or write surface. It adds durable encrypted local loop evidence
that is intentionally narrower than a general action journal and delegates
task lifecycle to the existing task-event store.

This introduces new versioned contracts, a small companion state log and a
minimal stream event. It does not add a runtime dependency; Node APIs and
existing workspace packages are used. The licence ledger therefore needs no
new dependency entry, but the final change must recheck that condition.

## Rejected alternatives

- Replace `DesktopChatRuntime` with a separate agent loop: this would duplicate
  canonical conversation, task, routing and cancellation authority.
- Let the renderer, model, provider metadata or an environment switch choose
  tools: each is lower trust or mutable outside the main-owned authority
  boundary.
- Store replayable executor context, credentials or provider-native IDs with a
  call: that would turn conversation data into authority.
- Re-run a started deterministic tool after a crash: a missing terminal result
  is uncertain and fails closed even though F2 tools are read-only.
- Silently select a different provider after a classification increase: that
  would implement routing policy before 11F-4 and risks weaker-data egress.
- Add web, connector, filesystem or effectful tools to demonstrate breadth:
  those are separate trust boundaries and later 11F sub-epics.

## Rollback

Before founder-approved enablement, rollback is a main-owned disabled policy
with an empty registry. Any in-flight loop receives cancellation and cannot
cross its next boundary. The companion log is retained encrypted as historical
lower-trust evidence; it is not replayed. A later data-retention decision, not
this ADR, governs deletion/migration of completed chat history. Removing the
dormant implementation is possible in a bounded change because it adds no
external side effect, connector grant, provider-native tool or user-data
transformation.
