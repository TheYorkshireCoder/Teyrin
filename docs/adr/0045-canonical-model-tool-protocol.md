# ADR-0045: Canonical versioned model-tool protocol

- Status: proposed — Epic 11F-1 protocol-only work
- Date: 2026-08-30
- Owners: Teyrin maintainers
- Related epic: Epic 11F-1, Canonical model-tool protocol
- Security review: independent Sol architecture/security review conditionally
  approved this dormant provider-conformance scope only. A fresh final Sol diff
  review and founder acceptance are required before 11F-1 is accepted.

## Context

ADR-0044 accepted the 11F-0 evaluation baseline without adding a tool-call
contract or changing ordinary chat. The next bounded step is to define the
repository-owned protocol that future model adapters may conform to. It must
not make a provider's tool wire format, SDK types, native tools, server tools,
or execution semantics canonical.

ADR-0014 retains the current `DesktopChatRuntime` and strict provider-stream
boundary. ADR-0016 requires monotonic classification at egress, ADR-0025
owns action intent and approval, and ADR-0027 owns generic-provider
destination-bound consent. Those boundaries remain in force.

## Decision

1. Define a repository-owned, versioned model contract for future provider
   conformance. ModelRequest.contractVersion versions the envelope; its
   lower-trust bindings are ModelToolCallContentBlock and
   ModelToolResultContentBlock. Nested blocks inherit their enclosing request
   version. A transcript state machine permits an assistant call batch only
   when no batch is pending, then requires exactly one ID/name-matching result
   for each call in emitted order before any next message. An unresolved,
   partial, duplicate, premature, mismatched, out-of-order or interrupted
   batch is invalid.
   Completed historical call/result rounds are lower-trust conversation
   evidence, so they remain structurally valid after their tool is disabled or
   revoked. They are validated with the generic canonical argument limits and
   never require a future request to advertise the historical tool. The
   current ModelRequest.tools manifest governs only new provider proposals: it
   cannot reinterpret historical arguments using a changed schema, re-grant a
   capability, reopen a connector or grant, or replay a prior effect.
2. Define closed, bounded schemas for request envelopes, choices, calls and
   results. Tool input schemas are repository-owned and require
   additionalProperties: false. Original property names may use bounded
   camelCase or snake_case identifiers and each schema node may carry one
   bounded description; names remain exact for schema binding and provider
   payloads. Runtime normalises only for authority denial (lowercase and remove
   underscores), so aliases such as workspace_id, workspaceId, WorkspaceID and
   u_r_l still cannot select identity, tenant, workspace, grant, credential,
   destination, URL/endpoint, method, classification, executor, approval or
   policy. The published JSON Schema supplies lexical validation and an exact
   reserved-name metadata list; the runtime validator is explicitly
   authoritative for normalised-alias denial.
3. A request that offers a tool manifest must make tool selection explicit:
   `none`, `auto`, `required`, or one declared tool name. It must also declare
   `parallelToolCalls`. The adapter validates provider output against that
   same policy: `none` rejects every call; an exact selection rejects every
   other name and requires that selected tool; `required` requires at least one
   call; and `false` rejects more than one proposed call. Neither policy value
   authorises execution, shared-state access, ordering assumptions or a loop.
4. The existing OpenAI-compatible adapter is a replaceable boundary. It
   translates compatible wire events to and from the repository contract, but
   payload types terminate there. The adapter retains a raw provider call ID
   only to validate streamed fragments, then derives an opaque deterministic
   canonical call ID from the canonical request and call index. No provider
   SDK type, provider call ID or provider-specific schema becomes canonical.
5. Provider-native and server-resident tools remain external trust domains.
   They are neither declared repository tools nor canonical calls/results.
   A later approved boundary must decide whether and how their lower-trust
   evidence can be represented.
6. A dormant direct DeepSeek conformance adapter accepts only the fixed
   https://api.deepseek.com/chat/completions endpoint. For a request with a
   tool manifest it emits the adapter-private thinking disabled control and
   rejects non-empty reasoning_content; reasoning never enters canonical state.
   DeepSeek thinking-plus-tools and any required reasoning replay are
   explicitly unsupported until an accepted 11F-2 boundary.
7. 11F-1 creates no tool registry, executor, model/tool loop, connector, web
   or browser path, new ordinary-chat egress path, action, approval, UI,
   persistence, migration or DesktopChatRuntime tool capability. It retains a
   fail-closed dispatch check that a trusted explicit zeroRetention requirement
   can select only an evidenced zero-retention route. No current ordinary
   DesktopChatRuntime request makes that requirement, so this does not activate
   tools or change ordinary-chat routing.

## Consequences

The protocol gives future adapters a stable conformance target without
granting a model a capability. Protocol parsing, fragment assembly and
validation are deterministic. The default conformance suite uses in-memory
fetch fixtures only. Two independent provider-specific local-only smokes are
available through the root smoke:tool-protocol:openrouter and
smoke:tool-protocol:deepseek commands. Each requires only its own API-key,
model and provider-specific opt-in value of 1; enabling one does not select the
other. Each sends only the public synthetic fixture.echo request with
WILLOW-27, makes one bounded no-redirect request, validates a canonical call,
and never executes the proposed tool or sends a result. The harness skips both
smokes whenever a recognised hosted-CI marker is present, as well as in normal
tests. Keys are supplied only to the invoking process, are never read from
desktop credential custody, persisted, logged, included in a command line or
report, and are not a substitute for offline tests or final review.
Classification and zero-retention eligibility remain checked at the
provider-dispatch boundary. The zero-retention condition is a conservative
internal routing guard only when trusted code asks for it; it adds no
ordinary-chat request. Protocol values are lower-trust data and must be
redacted before any future diagnostic retention.

## Local live conformance invocation

An operator who has independently approved a small paid provider request may
run either provider smoke locally, never from a hosted CI environment.

For OpenRouter, inject only TEYRIN_TOOL_PROTOCOL_LIVE_OPENROUTER_SMOKE=1,
TEYRIN_TOOL_PROTOCOL_LIVE_OPENROUTER_API_KEY and
TEYRIN_TOOL_PROTOCOL_LIVE_OPENROUTER_MODEL into the process that starts:
pnpm smoke:tool-protocol:openrouter.

For direct DeepSeek, inject only TEYRIN_TOOL_PROTOCOL_LIVE_DEEPSEEK_SMOKE=1,
TEYRIN_TOOL_PROTOCOL_LIVE_DEEPSEEK_API_KEY and
TEYRIN_TOOL_PROTOCOL_LIVE_DEEPSEEK_MODEL into the process that starts:
pnpm smoke:tool-protocol:deepseek.

Each command fails if its provider does not produce exactly one fixture.echo
proposal with the public WILLOW-27 argument. Do not put credentials in a source
file, package script, command history, report, fixture, desktop credential store
or captured test output. If either provider is unavailable, leave only that
provider smoke unrun and record the absence; it does not enable any product
feature.

## Contract-version supersession

ADR-0016's `2026-08-13` identifier remains the historical contract version it
approved. This ADR introduces the separate `2026-08-30` version explicitly; it
does not rewrite ADR-0016 or silently reinterpret stored historical records.
F1 adds no persisted tool-call state or migration. Any reader compatibility or
migration decision for persisted data requires a later accepted ADR.

## Rejected alternatives

- Adopt an agent framework, provider SDK, provider-native tool catalogue or
  server tool as the canonical protocol: each would move ownership or trust
  outside the repository.
- Add a tool registry or executor with the protocol: that would introduce an
  authority and execution boundary before the required F2 gate.
- Infer tool choice or parallelism from a provider default: the policy must be
  visible in the canonical request and enforced against provider output.

## Rollback

Before 11F-2, rollback is removal of the dormant protocol contracts, adapter
conformance work, opt-in smoke command and documentation in one bounded change.
There is no feature flag, persisted state, migration, ordinary-chat behaviour
or user-data transformation to reverse. An already completed optional smoke is
a public, non-executing provider request and has no Teyrin-side effect to
reconcile.
