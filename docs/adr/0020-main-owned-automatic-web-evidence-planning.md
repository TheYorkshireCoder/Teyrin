# ADR-0020: Main-owned automatic web evidence planning

- Status: accepted
- Date: 2026-08-13
- Owners: Teyrin maintainers
- Related epic: Epic 9A — Unified Assistant, Research Fabric and Founder Product Gate
- Security review: Sol-approved on 2026-08-13

## Context

People expect an assistant to recognise when an answer depends on current public
information without first changing modes. Requiring a provider or research-mode
choice for every question exposes plumbing and reduces use. Silently allowing a
renderer or model to browse would create an uncontrolled privacy, egress and
billing boundary. A web query is outbound data in its own right.

## Decision

Electron main owns one versioned `EvidencePlanDecision`. The renderer supplies
only the user prompt and an intent preference. A deterministic local planner may
identify explicit web requests and freshness-sensitive questions. A future
eligible planning model may propose a plan from the user prompt alone, but its
proposal is untrusted and cannot invoke research. Main validates and decides.

The plan records workspace policy, public-web policy, a main-owned reason code,
query classification, query hash, research profile, freshness horizon, request,
result, byte, time and cost ceilings, and the consent-policy version. Raw query
text is not written to task audit events. At most one bounded Research Fabric
phase may run for an assistant request.

Automatic research is controlled by a durable `ask | automatic | off` profile
preference. Existing and new profiles default to `ask`. Choosing `automatic` is
standing consent for a bounded public or internal query derived only from the
text the user typed to be sent to the displayed approved research trust domain.
Confidential and restricted prompts fail closed. Microsoft evidence, local
sources, memory and prior research evidence may never contribute text to the
research query. Explicit Web search remains an override, subject to the same
classification, profile and limit checks.

Research results remain lower-trust public evidence with canonical citations.
They cannot trigger another research phase, become policy/system text, activate
memory, select credentials or endpoints, invoke a tool, access host/sandbox
capabilities or cause an external write. Cancellation covers planning, research
and response generation. The UI shows when web research is planned and used.

## Consequences

General Chat starts source-free but may add bounded public-web evidence after a
main-owned decision. Workspace and Microsoft retrieval remain a separate
approved path. Provider controls can move to advanced settings because ordinary
Chat no longer requires a mode or research-provider selection.

Automatic research can consume provider credits and disclose the bounded query
to a second trust domain. That is why standing consent, fixed endpoint profiles,
query classification, visible activity, hard budgets and durable audit evidence
are mandatory. Enterprise policy may narrow or disable the preference but may
not silently widen it.

## Rejected alternatives

- Renderer-triggered browsing: lets untrusted UI input choose the trust boundary.
- Model/tool-triggered browsing: delegates permission, cost and recursion control.
- Queries derived from workspace context: risks confidential-source exfiltration.
- Always-on research without consent: creates invisible network and billing use.
- Lexical declassification: keyword absence is not proof that text is public.
