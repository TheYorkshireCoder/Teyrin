# 40. OpenRouter server-side web search as bounded public evidence

- Status: provisional; founder-approved for branch implementation, independent review pending before merge
- Date: 2026-08-23
- Owners: Teyrin maintainers
- Related ADRs: ADR-0019, ADR-0020, ADR-0035, ADR-0039
- Internal review evidence: initial tool-assisted Sol diff scan `79f27bac-a370-4e08-9052-6aacb90e3c27` and final full-change diff scan `4d51f636-b70c-438a-aab7-0e1ae8e93436`; neither is an independent sign-off

## Context

Teyrin already supports automatic evidence planning and dedicated Perplexity,
Tavily and Firecrawl profiles. Requiring a second API key made ordinary web
questions fail even when OpenRouter was already connected. Repository reviews
also had no current public evidence for an explicitly requested competitor
comparison.

OpenRouter exposes a fixed server-side `openrouter:web_search` tool for enabled
models. It is an external search subprocessor, may add provider charges and
returns lower-trust public content. It must not become a route for repository,
workspace, connector or memory evidence.

## Decision

- Electron main may expose OpenRouter as a research profile only when an
  existing OpenRouter credential and at least one enabled catalogue model are
  available.
- The research adapter uses the fixed HTTPS OpenRouter endpoint and the
  `openrouter:web_search` server tool. It is bounded to one Teyrin request,
  five results, 800 output tokens, the canonical byte limit and timeout.
- The outbound request contains one fixed Teyrin instruction and exactly the
  main-prepared typed query. It never contains retrieved repository files,
  workspace context, connector evidence, memory records or reusable secrets
  other than the authorization header consumed by the endpoint.
- Only a `PreparedEvidencePlan` produced in main can execute search. A caller
  cannot replace its query at the execution boundary.
- Returned URLs pass the existing public-URL and citation validation and enter
  context as lower-trust research evidence.
- Explicit competitor-comparison language requests public evidence
  automatically. In a repository review, public evidence is supplied in a
  visibly separated untrusted section; actionable findings still require
  canonical repository anchors.
- Dedicated research profiles remain supported and take precedence when
  configured. No new dependency is adopted.

## Consequences

A person who connected OpenRouter gets ordinary current-information search and
competitor evidence without another key. Search may incur OpenRouter model and
search-tool charges. OpenRouter or its chosen model can decline or fail search;
the repository review continues and states that comparison evidence was
unavailable.

The existing privacy preference and classification denial remain in force.
Restricted or confidential typed queries do not search. Lexical classification
cannot identify every secret a person might paste, so the UI continues to
describe typed-query disclosure.

Independent repository review remains required before this provisional
decision may be merged.

## Rejected alternatives

- Send the compiled repository-review prompt to web search: rejected because it
  would mix private evidence into a public-search boundary.
- Give the renderer direct OpenRouter tool control: rejected because endpoint,
  model, credential, limits and query authority are main-owned.
- Require a second research-provider setup for every user: rejected because it
  creates needless setup when an approved OpenRouter route already exists.
- Append `:online` to arbitrary model slugs: rejected in favour of the explicit
  server-tool contract and normalized annotations.
