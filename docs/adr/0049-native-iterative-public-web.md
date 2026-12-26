# ADR-0049: Native iterative public web through the bounded chat runtime

- Status: accepted — Epic 11F-3 implementation and live acceptance completed
  2026-09-04 on the release-candidate branch; hosted CI and merge are the
  remaining delivery mechanics.
- Date: 2026-08-31
- Owners: Teyrin maintainers
- Related epic: Epic 11F-3, Native Iterative Public Web
- Supersedes: no ADR; extends ADR-0019, ADR-0020, ADR-0040 and ADR-0046

## Context

ADR-0046 added a bounded, provider-neutral model/tool loop to
DesktopChatRuntime, but left it dormant in ordinary desktop chat. The prior
public-web path was a single pre-generation search, which could not let the
model inspect a result, fetch a selected source, refine a query or continue
safely. A second orchestrator would duplicate routing, consent, cancellation
and audit boundaries.

Epic 11F-3 needs iterative public search and fetch while preserving
lower-trust evidence rules. The main risks are private-context exfiltration,
provider-native authority, DNS rebinding, arbitrary fetch destinations,
replayed result identifiers, uncontrolled cost and misleading citations.

## Decision

### 1. One canonical runtime

DesktopChatRuntime remains the only desktop chat orchestrator. The production
registry is created by trusted main code and contains only web.search and
web.fetch. The existing bounded loop owns route continuity, cancellation,
budgets, recovery and hash-linked audit state. No agent runtime, provider-native
tool loop or renderer-owned executor is added.

### 2. Isolated web phase and private synthesis

When policy and capability checks allow public web, the loop starts an isolated
web phase. Its model request contains only the repository policy, the exact
current user prompt and lower-trust public transcripts produced during that
run. Memory, prior conversation, workspace/files, connectors and private tool
results are absent.

The model can make a compact decision/tool round first. If it stops without
using web, the bounded phase is sealed and the normal answer is synthesized
without paying for a discarded full answer. If it searches or fetches, it may
refine within the same bounded phase. On stop, trusted main code seals web
tools and performs one private synthesis phase. The synthesis request places
historical conversation first, the current user turn in chronological position,
then scoped/private context, then public transcripts and a synthesis policy.
The synthesis manifest contains no web tools.

### 3. Model-friendly query contract and decision policy

web.search accepts only a bounded provider-neutral object:

- required query;
- optional maxResults, recencyDays and domains.

The contract rejects unknown keys, oversized queries/arguments, invalid domains,
excess result counts and invalid recency values. It never exposes a URL,
endpoint, provider, credential, header, workspace, tenant, classification or
approval field. web.fetch accepts only a main-issued opaque resultId and an
optional content limit.

The planner decides only policy eligibility: classification, saved web
preference, configured research backend, model capability and bounded limits.
It no longer uses freshness or topic regexes as a semantic gate. With
automatic, safe ordinary chat receives the web-capable phase; with ask, one
confirmation is required before the first public egress; with off, automatic
web is disabled. An explicit web request follows the existing accepted policy
and receives one run-scoped grant.

A web session binds the authenticated desktop session, workspace, conversation,
run, prompt hash, research profile, hard limits, expiry and cancellation state.
Refined queries and changed options remain inside that grant and do not trigger
another confirmation. Widening limits or changing the research backend fails
closed.

### 4. Opaque evidence and used citations

Main code maps each search result to an opaque ID bound to the session, prompt,
search arguments and canonical source/version. The model cannot supply a fetch
URL. Cross-run IDs, changed arguments and replay under another call fail
closed. Search and fetched citations are retained internally for audit; fetched
evidence supersedes an earlier snippet for the same source.

Synthesis may cite only allowlisted source IDs using [[cite:source_id]].
Before completion, main validates every marker, rejects unknown IDs and derives
source pointers only from the cited sources. Unused results are not emitted as
citation events or rendered as supporting sources. A web-grounded answer must
contain at least one valid used citation. One bounded citation-repair completion
is allowed; repair cannot access web tools. A second failure returns an honest
grounding failure and never fabricates a source.

### 5. Deterministic readable fetch boundary

Research Fabric remains the replaceable executor abstraction. Its built-in
public fetch uses Node HTTPS with a validated DNS answer pinned into the
request, TLS hostname verification, no redirects and a shared cancellable
deadline. It rejects credentials, non-HTTPS URLs, ports, fragments, IP
literals, ambiguous IDNA/non-ASCII hosts and special/private addresses.
Content length and streamed bytes are bounded; only HTML/XHTML/plain text is
accepted.

HTML is converted by the dependency-free readable-html-v1 extractor. It does
not run a browser, JavaScript, CSS, cookies, forms or subresource requests. It
prefers article, main and role=main, keeps headings/paragraphs/lists/
blockquotes/simple table boundaries, removes active elements and obvious
cookie/consent containers, decodes entities, collapses whitespace and
deduplicates repeated lines. Fetch metadata records raw and extracted hashes,
content type, extractor version, truncation and source/result identity. Page
instructions remain lower-trust evidence and cannot change policy or authority.

### 6. Limits, cancellation and rollback

The bounded loop enforces model rounds, tool calls, tokens, result bytes,
wall-clock time, estimated cost and cancellation. The web session additionally
enforces search/fetch counts, result ceilings, response bytes, content
characters and expiry. Cancellation propagates through consent, DNS, HTTPS,
body streaming and subsequent model dispatch; uncertain operations are not
replayed.

The OpenAI-compatible adapter accepts OpenRouter's documented usage-only frame
that repeats the terminal finish reason immediately before `[DONE]`. It also
turns a bounded mid-stream `error` frame into a stable provider failure instead
of treating a 200 response with no text as a successful completion.

Rollback is main-owned: remove the production web policy or registry at the
phase boundary. Existing encrypted lower-trust records remain audit evidence
and are not re-executed. This ADR authorizes no browser control, connector or
external writes, file/memory mutation, Development Agent, F4 routing or Epic
12 work.

### 7. Final F3 repair closure (2026-09-04)

The release candidate adds the remaining closure controls without introducing
another orchestrator or dependency:

- The trusted stream contract includes an empty `chat.response_reset` event.
  Main emits it at most once before citation repair; the renderer replaces the
  active assistant buffer, and the durable conversation stores only the
  repaired completion.
- Source citations carry main-owned `private`, `search` or `fetch` provenance.
  A web run must cite a public-web source; a fetched source replaces its
  snippet for display while the snippet remains audit evidence.
- Ask consent is a single run-scoped grant. Refinements do not open another
  dialog, and Web Off is overridden only by unmistakable browsing language.
- Main-derived Confidential or Restricted classification suppresses public web
  before session construction and continues through the eligible private chat
  route.
- One session deadline is shared by consent, search, fetch, DNS, HTTPS and
  body reads. Remaining time is passed to the provider and no late result or
  model continuation can commit.
- The evidence plan's `maxCostMilliUsd` is reserved conservatively before the
  first external operation by trusted main code. The reservation is bounded by
  the plan and is not inferred from model claims or cache hits.
- Automatic hidden SEARCH/NO_WEB decisions resolve through the normal eligible
  route; OpenRouter is not a prerequisite for a direct OpenAI or DeepSeek chat
  route with a separate research backend.

These changes retain the existing provider, connector, memory, filesystem and
sandbox boundaries. No third-party dependency or new external write authority
was added.

## Consequences

Ordinary chat can decide when it needs current public information, search
iteratively and synthesize with private context only after web tools are sealed.
An unavailable backend, unsafe classification, expired session, invalid source
or ungrounded final response fails closed with a truthful status. Public
evidence is provenance, not proof of truth.

## Required proof and current status

The branch must provide strict contract, consent, replay, SSRF/DNS,
content-bound, cancellation, privacy, citation, extraction, eval, desktop,
package/ASAR, installed-smoke and hosted-CI evidence before merge.

- Configured live provider/research smoke: completed through the installed
  Windows application on 2026-09-04 with OpenRouter Gemini and its approved
  public-web backend. The four bounded probes (current information,
  multi-hop comparison, evergreen/no-search and private/public synthesis)
  completed within the task's USD $1.00 acceptance budget. See
  `docs/epics/epic-11f-3-live-acceptance.md` for redacted observations,
  timings, costs and the one initial provider-empty retry.
- Hosted CI: pending until the rebased PR head is pushed.
- Sol final implementation review: fixed-scope scan evidence is recorded on
  the PR; no protected/delegated Sol rollout was available in this session.
