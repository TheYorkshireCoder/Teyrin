# 35. Scoped review orchestration and private-repository classification

- Status: accepted
- Date: 2026-08-20
- Owners: Teyrin
- Related epic: Epic 11B
- Security review: completed (Codex Security scan
  `52a6d580-2267-4074-b02b-495b08dd13ad`)

## Context

Epic 11B turns immutable developer evidence into a durable, multi-model review.
That creates two derived-data boundaries which earlier developer-evidence ADRs
did not settle completely.

First, private-repository source and the findings derived from it can contain
confidential material even when the user later asks an ordinary chat question.
A grant classification is an eligibility ceiling, not permission to relabel
the source or its review as less sensitive. Second, a review run is workspace
state: keeping one process-global review store while sessions switch workspaces
would separate the durable active workspace from the authority used to read and
write review decisions.

The review also combines model agreement, deterministic checks and route-family
identity. Co-location is not semantic agreement, and two routes to the same
model are not independent reviewers.

## Decision

- Public GitHub repository evidence is at least `internal`; private repository
  evidence is `confidential`. A resource grant may reject evidence above its
  ceiling but can never lower the evidence classification.
- Review prompts and answers retain the highest classification of the frozen
  evidence used by the run. Subsequent conversation context and provider
  routing evaluate that retained classification before credential use or
  egress.
- The review store is constructed for one canonical tenant/user/workspace
  scope. Restore, record, decision, compare and fix-brief operations reject or
  ignore runs outside that scope. Workspace switching destroys and recreates
  the store with the new session-bound runtimes.
- Review intent is a workspace-context operation. Main owns the intent
  inference and requires the same native source-use consent as other scoped
  retrieval before collecting developer evidence.
- Review routes use canonical model-family identity across direct, brokered and
  local routes. The same underlying model family counts once.
- Cross-family corroboration requires a verified code anchor and bounded
  semantic agreement. Sharing a ten-line bucket alone is insufficient.
- Deterministic support requires an exact anchor overlap and a fixed,
  repository-owned rule vocabulary which matches the claim. Provider/model
  prose cannot invent a deterministic rule.
- A reported code finding requires a valid in-bounds line. Missing or malformed
  line claims are omitted rather than retained as apparently verified
  file-level findings.
- Paid-route cost is not assumed to be zero. Unknown pricing requires native
  confirmation; known pricing is read from the model catalogue. Provider
  requests carry the same completion-token ceiling used by the estimator.
- GitHub archive downloads are bounded while streaming, before the compressed
  body is fully buffered. Duplicate and case-colliding archive paths fail the
  snapshot rather than shadowing one another.

This ADR extends ADR-0016, ADR-0032, ADR-0033 and ADR-0034. It does not grant a
connector write capability or begin the strategic Connection Fabric migration.

## Consequences

Private repositories require a confidential-capable route, normally a local
model under the founder-alpha policy. A cloud-only configuration may therefore
refuse a private-repository review rather than silently downgrading it.

Conservative semantic clustering can leave two differently worded reports as
credible minority findings. That is preferable to falsely claiming independent
agreement. Route pricing which is unavailable causes one additional native
confirmation instead of an untrue zero-cost estimate.

Regression evidence must cover streamed archive limits, classification
monotonicity, workspace isolation/restart, model-family aliases, semantic
corroboration, deterministic-rule meaning, line grounding, cost uncertainty and
workspace-context consent. Windows packaging remains unsigned until an
Authenticode certificate and timestamping workflow are supplied.
