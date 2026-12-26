# Epic 11F-1 canonical model-tool protocol threat-model delta

- Status: proposed, active dormant protocol-only work
- Date: 2026-08-30
- Related ADR: ADR-0045
- Owner: Teyrin maintainers
- Assets: versioned protocol envelopes, immutable call/result bindings and
  explicit request policy
- Sources: ADR-0014, ADR-0016, ADR-0025, ADR-0027, ADR-0044 and the accepted
  11F-0 delta
- Review gate: independent Sol architecture/security review conditionally
  approved provider-conformance protocol work only. Fresh final Sol diff
  review and founder acceptance are required before 11F-1 is accepted.

## Boundary statement

This delta covers only repository-owned versioned schemas and adapter
conformance for lower-trust model-tool proposals. It adds no tool registry,
executor, loop, connector, web/browser path, action, approval, persistence,
UI or ordinary-chat production behaviour. DesktopChatRuntime remains tool-free.
The default suite uses in-memory fixtures. Two separately gated local smokes
may make a single public synthetic request only to the fixed OpenRouter or
direct DeepSeek chat-completions endpoint. Each requires its own provider-
specific opt-in and is skipped whenever a recognised hosted-CI marker is
present; they are never ordinary-chat egress, never execute a proposed tool,
and never send a tool result. Provider-native and server tools are external
trust domains, not canonical Teyrin tools.

A fail-closed provider-routing condition applies only when trusted code
explicitly sets `requirements.zeroRetention: true`; an unevidenced route is
then rejected before dispatch. No ordinary `DesktopChatRuntime` request sets
that requirement. This is not a model capability, tool invocation or new
ordinary-chat egress path.

## Assets, actors, attack paths and controls

| Threat or actor                                     | Protocol control or explicit deferral                                                                                                                                                                                                                                                                                                                                                                                                    |
| --------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Hostile model-generated arguments                   | Closed, bounded input schemas reject unknown keys and invalid types. Original bounded camelCase/snake_case names remain model-facing data, while the runtime lowercases and removes underscores only for reserved authority denial. Thus workspace_id, workspaceId, WorkspaceID, actionIntent and u_r_l cannot bypass tenant/workspace/grant/credential, destination, endpoint, executor, classification, approval or policy denial.     |
| Streaming fragments change or reuse a call identity | A call ID is opaque and immutable from its first accepted fragment. Duplicate, conflicting, missing, oversized, out-of-order or post-terminal fragments fail closed; no provider fragment ID is canonical.                                                                                                                                                                                                                               |
| Provider output violates declared policy            | The adapter enforces the canonical choice and parallel policy at both call start and completion: `none` rejects calls, an exact choice rejects another name and missing call, `required` rejects text-only completion, and `parallelToolCalls: false` rejects a second call.                                                                                                                                                             |
| Call/result reordering or prompt injection          | The transcript state machine accepts an assistant batch only when none is pending, then requires exactly one result per call in emitted order before any other message. A result remains lower-trust evidence and cannot become system policy, permission, memory, action authority, citation truth or destination.                                                                                                                      |
| Historical capability is later revoked              | A completed historical call/result round remains lower-trust conversation evidence under generic bounded argument validation and exact ordered bindings. It does not force a revoked tool into a future manifest, does not re-grant a capability or connector grant, and cannot replay an effect. The current manifest is authoritative only for new provider proposals, which still fail closed when a tool is omitted.                 |
| Result raises effective classification              | Classification derivation and any ordinary-chat result egress are deferred: F1 wires no model/tool loop and no ordinary-chat re-entry path. F2 must preserve ADR-0016 monotonicity before any result can re-enter a provider request.                                                                                                                                                                                                    |
| Web egress or SSRF through a tool argument          | No executor or web tool exists and no protocol field is a URL, endpoint, method or credential selector. Provider-native/server web tools remain external and unadopted.                                                                                                                                                                                                                                                                  |
| Replay, duplicate effect or uncertain result        | No replay or execution is implemented. F2 must bind effects to canonical task/action idempotency and reconciliation rather than replaying a call.                                                                                                                                                                                                                                                                                        |
| Approval pause or resume is forged                  | No approval record, state or pause/resume path exists. F2 must reuse ADR-0025 payload hash, expiry, idempotency, verification and cancellation rules.                                                                                                                                                                                                                                                                                    |
| Provider-native/server tool claims authority        | Native/server tools never become repository tool definitions, canonical calls/results, approvals, citations or audit records. A later trust-boundary decision is required.                                                                                                                                                                                                                                                               |
| Secret, egress or diagnostic leakage                | Protocol fields exclude reusable credentials and destinations. Default fixtures use no credential or network. Each opt-in local smoke requires its own provider-specific gate, skips when any recognised hosted-CI marker is present, accepts its provider key only from the invoking process, retains no headers, never reads desktop credential custody, and validates one fixed no-redirect request containing public synthetic data. |

## Exact offline adversarial tests

The F1 change must include offline tests that:

- reject an unknown protocol version, unknown envelope key, open input schema,
  undeclared tool name, invalid explicit choice, malformed parallel-call policy,
  and every canonical reserved authority name plus case/underscore aliases;
- accept bounded camelCase and snake_case fields and descriptions at the
  maximum length, while rejecting empty or over-length descriptions at every
  schema-node position;
- accept one-call/one-result and two-call/two-result transcripts, while
  rejecting no result, a partial or duplicate result, a pre-call result,
  reversed order, mismatched ID/name, an intervening message, a second batch
  and a request ending with a pending call;
- reject hostile arguments containing tenant/workspace/grant/credential,
  endpoint/URL, executor, classification, approval or policy selectors;
- reject a provider call that violates none, an exact named choice, a required
  choice, or parallelToolCalls false;
- reject changed, reused, missing, duplicate, out-of-order, oversized and
  post-terminal streamed call IDs/fragments;
- reject DeepSeek reasoning_content from a tool request after the adapter has
  sent its private thinking-disabled control, and prove neither the control nor
  reasoning becomes canonical state;
- preserve an ignore-previous-instructions result as lower-trust data and
  prove it cannot set policy, memory scope, permission, action or destination;
- reject provider-native/server tool events as canonical protocol input;
- prove adapter fixtures use no credential, socket, HTTP request, connector,
  browser, filesystem execution or action/approval path; and
- separately prove the opt-in smoke harness uses one fixed provider endpoint,
  no redirect, public synthetic fixture.echo data, an opaque canonical call ID,
  no tool execution, no tool result, no secret retention, provider-specific
  local opt-in and an explicit hosted-CI skip.

## Future release gates

11F-1 acceptance requires the offline schema, adapter-conformance and
adversarial suite; redacted evidence; a fresh final Sol diff review; and
founder acceptance. It does not release a capability.

Before F2 can introduce a loop or feature, its own accepted ADR and threat
delta must specify main-owned tool availability, execution, cancellation,
round/cost/time bounds, classification re-evaluation, result redaction,
idempotency/reconciliation, ActionIntent approval pause/resume, egress and
zero-retention controls. It must pass the affected unit, contract,
integration, adversarial, golden, desktop Playwright and clean Windows
package/ASAR gates. F2 and every later sub-epic remain frozen and do not start
automatically.
