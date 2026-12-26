# ADR-0018: Unified assistant routing and one canonical composer

- Status: accepted
- Date: 2026-08-13
- Owners: Teyrin maintainers
- Related epic: Epic 9A — Unified Assistant, Research Fabric and Founder Product Gate
- Security review: Sol-required

## Context

Teyrin has a hardened vertical chat slice and separately rendered founder and
Vector interaction surfaces. This makes normal use feel like a test harness
rather than one assistant. Provider selection is also presented as a fixed
configuration detail rather than a policy-controlled product decision.

## Decision

The desktop has exactly one production composer. New Task centres that composer
until the first request; the same composer then becomes the active
conversation's bottom composer. Secondary routes do not render it.

The renderer submits only an intent (`auto`, `work` or `research`), prompt,
optional chosen route identifier and conversation continuation identifier.
Electron main derives authenticated scope, task/request identities, selected
workspace, available profiles and every security-relevant constraint. A
repository-owned route resolver chooses or validates a profile from immutable
approved profiles, effective classification, residency, zero-retention,
local-only, required capability, cost/latency envelope and availability.

The resolved provider/model is durable, attached to the task and shown under
Details. Changing it mid-conversation creates a later routed request, not a
new identity, workspace, memory engine or source grant. A user preference is
not permission to downgrade classification or widen source access.

Direct user text is classified in trusted main before route selection. The
renderer may explicitly raise sensitivity to confidential or restricted but
cannot lower main's decision. Main conservatively escalates explicit secret or
confidential signals and large pasted material; absence of a keyword is never
treated as proof that content is public. The effective classification is the
highest classification actually represented by current user input, selected
memory/source context, active checkpoint summaries and selected recent turns.
Assistant output inherits at least that effective classification.

Recent raw turns and active checkpoint summaries enter the existing
`ContextCompiler` budget rather than bypassing it or growing without bound.
Only selected recent turns are sent with their original canonical roles and
trust. Sensitive memory is retrieved inside trusted main before routing and is
sent only when the resolver selects an eligible profile.

Chat deletion is a canonical workspace-bound lifecycle transition, not a
renderer-only hide. Main validates the current conversation origin, requires a
native confirmation, removes it from the active index and writes an encrypted
tombstone so the identifier cannot be continued or reused. Existing append-only
audit records remain encrypted under the documented retention boundary; a
future hard purge requires a separate cryptographic-retention decision.

## Consequences

Provider profiles and diagnostics are main-owned and return only safe summaries
to the renderer. Auto routing is deterministic for a fixed profile snapshot
and records its reason. General chat starts with an empty source set. Under
ADR-0020, a main-owned evidence plan may add one bounded public-web research
phase after enforcing query classification, standing consent, fixed-profile
eligibility and budgets. Source retrieval remains optional and citations appear
only when evidence is used.
The existing `DesktopChatRuntime` remains the canonical persistence/context
path and is extended rather than replaced.

ADR-0021 binds every conversation to the workspace session that created it.
Selecting another workspace reissues the session and shows only that
workspace's conversation index. A continuation identifier cannot cross that
boundary.
