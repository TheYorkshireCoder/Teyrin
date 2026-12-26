# ADR-0019: Research Fabric as bounded untrusted evidence

- Status: accepted
- Date: 2026-08-13
- Owners: Teyrin maintainers
- Related epic: Epic 9A — Unified Assistant, Research Fabric and Founder Product Gate
- Security review: Sol-required

## Context

Research needs provider independence while web pages and remote research APIs
are hostile external trust domains. Letting a renderer choose arbitrary URLs,
letting a provider own conversation state, or treating web content as model
instructions would violate Teyrin's core invariants.

## Decision

Teyrin introduces a repository-owned `ResearchProviderAdapter` contract.
Adapters normalise request progress, source material, grounded synthesis and
citations to repository contracts; no provider SDK type crosses this boundary.
Initial reviewed adapters target Perplexity Search/Sonar/Deep Research, Tavily
Search/Extract and Firecrawl Search/Scrape with bounded crawl support. They use
the standard HTTPS fetch surface and request-scoped brokered credentials; no
third-party runtime dependency is introduced.

Each profile fixes its base origin and allowed operation paths. Research queries
are bounded. URL targets must be public HTTPS addresses, have no credentials,
use no non-default port, pass hostname/IP SSRF screening and reject redirects.
Extract/scrape/crawl limits include depth, pages, bytes, time, response count
and cancellation. Provider responses and citations are size-bounded and
validated before persistence. Cache entries carry profile, request fingerprint,
classification, provenance and expiry. They are invalidated on policy/profile
change and never become canonical memory.

Research produces lower-trust source evidence only. It cannot create active
memory, alter policy/route/scope/permissions, call tools, invoke host/sandbox
access or issue an external write. Teyrin, not a research provider, decides
whether grounded evidence is included in the canonical context package.

Under ADR-0020, ordinary Chat may request a main-owned automatic evidence plan.
The renderer and model cannot execute that plan. Main classifies the outbound
query independently, enforces a durable `ask | automatic | off` consent policy,
fixed profile eligibility and per-task cost/size/time limits, and permits at
most one research phase. Queries may use only bounded user-prompt text; memory,
Microsoft, local-source and prior-research content is prohibited. The decision,
query hash, profile/policy versions and bounded usage are durable audit data.

## Consequences

The same conversation and citation UI serves work and research. A configured
research route is required for live research; otherwise the product reports an
honest no-credential state. At least two providers must prove conformance.
All remote services remain replaceable without migration of canonical Teyrin
state.
