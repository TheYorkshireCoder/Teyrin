# Epic 11F-3 threat-model delta: native iterative public web

- Date: 2026-08-31
- Status: accepted with the Epic 11F-3 implementation and live acceptance
  evidence recorded 2026-09-04; hosted CI and merge remain delivery gates
- Related ADR: ADR-0049
- Baseline: Epic 11F core recovery threat model and the Epic 11F-2 bounded
  chat-loop delta
- Independent Sol design gate: APPROVE, 2026-08-31

This delta covers only the iterative public-web trust boundary. Existing
tenant, user, workspace, source, memory, action, connector and Development
Agent controls remain in force.

## Trust-boundary changes

Trusted main code may perform repeated read-only public search and fetch for an
ordinary chat turn. The model, Research Fabric and provider-native search are
lower-trust/external domains. Public evidence never becomes policy, permission,
memory, route, action, approval or citation authority by itself.

The bounded loop is the only component that combines model proposals, policy,
consent, route eligibility, budgets, scoped context and research execution.
Renderer input, model output, provider metadata, connector data and retrieved
web text cannot construct an executor, credential, URL authority or canonical
state transition.

## Threats and controls

| Threat                                            | Control and proof                                                                                                                                                                                                                                                                                                                                                  |
| ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Model-generated query exfiltrates private context | Web-phase requests contain only policy, the exact current prompt and same-run public transcripts. Memory, prior conversation, workspace/files, connectors and private tool results are absent. The synthesis manifest has no web tools. Confidential/restricted prompts fail closed. Privacy tests assert that private fixtures never reach search.                |
| Regex or UI choice suppresses needed search       | The planner no longer uses freshness/topic regexes as the semantic gate. When classification, preference, configured backend and model capability allow it, ordinary chat receives a compact web-capable decision round. The model chooses whether to call web tools.                                                                                              |
| Query/option consent mismatch                     | Main validates exact query-only arguments, canonicalizes egress-affecting options and binds a one-run session grant. Automatic mode has no modal; ask prompts once before first egress; explicit requests receive one bounded run. Refined queries and changed options stay inside the grant and never show a second popup. Limits/backend changes fail closed.    |
| Malicious web instruction                         | Search/fetch output is labelled lower-trust data and remains outside the system policy message. It cannot change registry, policy, classification, route, consent, memory or actions. Injection fixtures cover search and fetched text.                                                                                                                            |
| Arbitrary URL or SSRF                             | web.fetch accepts only a main-issued opaque resultId. Main resolves it to an immutable canonical URL. The HTTPS boundary rejects credentials, non-HTTPS, ports, fragments, IP literals, ambiguous IDNA/non-ASCII hosts and special/private addresses. Redirects and 3xx fail.                                                                                      |
| DNS rebinding / TOCTOU                            | DNS results are validated before a request and the selected address is pinned through the HTTPS lookup callback while TLS hostname verification remains enabled. All resolved addresses are checked.                                                                                                                                                               |
| Response abuse                                    | Only bounded HTML/XHTML/plain text is accepted. Declared and streamed bytes, UTF-8 decoding, extracted characters, timeout and cancellation are enforced. No browser, JS, CSS, cookies, forms or subresource requests run.                                                                                                                                         |
| Result-ID replay/substitution                     | IDs bind session, prompt, search arguments and canonical source/version. Same call/arguments may replay its cached result; cross-call, cross-run, changed-argument, missing-session and uncertain-boundary reuse fail closed.                                                                                                                                      |
| Citation fabrication or noise                     | Main owns canonical citations. Synthesis may emit only allowlisted opaque markers [[cite:source_id]]. Unknown IDs are rejected; source pointers and citation events contain only actually used sources. Fetched evidence supersedes an earlier snippet; unused results remain internal audit data. One citation-repair completion is allowed and has no web tools. |
| Provider-native bypass                            | Model requests contain only Teyrin's repository-owned web definitions. Provider server search is a replaceable Research Fabric backend receiving typed query and bounded options only. Provider citation/URL metadata cannot create canonical evidence.                                                                                                            |
| Repeated/cost exhaustion                          | Existing loop model/token/cost/result/time limits plus web search/fetch counts, bytes, content characters and expiry are checked before each operation. No hidden retries.                                                                                                                                                                                         |
| Cancellation race                                 | One AbortSignal covers consent, search, DNS, HTTPS, body streaming and subsequent dispatch. A late consent result cannot commit. Cancellation records a terminal run and prevents continuation or uncertain replay.                                                                                                                                                |
| Work-context overreach                            | Work intent may use permitted public web, but workspace, memory, connectors and private files remain excluded from the web phase and enter only sealed synthesis. Direct confidential/restricted text is never declassified.                                                                                                                                       |

## Final F3 repair controls (2026-09-04)

The closure pass adds the following evidence-backed controls:

- `chat.response_reset` is an empty, main-generated event bound to the active
  request/conversation/task identity. It is emitted once before citation repair
  and cannot carry content, citations, route data or tool progress.
- Citation provenance is main-owned. Search and fetch sources are distinct from
  private context, fetched evidence supersedes a matching snippet, and web
  completion rejects private-only or unknown-source grounding.
- Ask consent is single-flight and run-scoped. A changed query or bounded option
  does not trigger a second prompt. Web Off blocks implicit competitor prompts
  and permits only explicit browsing language.
- The effective manual classification is applied before planning and rechecked
  immediately before session creation. Confidential or Restricted input therefore
  continues as no-web chat without an egress attempt.
- The session establishes one absolute deadline and passes remaining time into
  research providers and the fetch boundary. Shared cancellation prevents late
  commits and continuations.
- A conservative main-owned reservation is required before the first external
  search/fetch and is bounded by `maxCostMilliUsd`; renderer/model data cannot
  increase it and cache replays do not reserve again.
- The hidden automatic decision uses normal eligible route resolution. Direct
  OpenAI/DeepSeek chat remains independent of an OpenRouter credential, while
  the research backend stays a separate replaceable trust domain.

No new package, browser automation, connector authority, shell capability or
external write was introduced by this repair.

## Residual risk and release evidence

The direct-prompt classifier is intentionally conservative and lexical; absence
of a secret marker is not proof that text is public. Public evidence establishes
provenance, not truth. Built-in fetch deliberately excludes PDF/Office content
from this web path. Installer signing is reported separately if unavailable.

Before merge, record strict contract/unit/adversarial/eval/desktop/package/ASAR,
installed-smoke, hosted-CI and fixed Sol evidence. Critical or High findings
block merge; Medium/Low findings are recorded for later. The installed live
acceptance is recorded in `docs/epics/epic-11f-3-live-acceptance.md`; its
privacy claim is supported by the existing web-phase isolation tests and the
private/public synthesis output, while provider operation counts remain an
internal audit detail rather than renderer data.
