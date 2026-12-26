# R1 audit remediation threat-model delta

- Date: 2026-09-05
- Status: R1 implementation independently reviewed; local verification complete
- Audit findings: F01, F09, F13
- Revalidated base: `05f33f16649ef5fb5b02c22a6f75fd9e1731c769`
- Boundary: persisted conversation classification, exact Notion page-root reads,
  canonical evidence admission, and Microsoft loopback OAuth callback handling

## Assets and trust domains

- Canonical conversation events, their classification, and append-only
  correction history.
- Exact tenant, user, workspace, connection, resource-grant, permission and
  evidence lineage.
- Microsoft OAuth state nonce, authorization code and pending callback receiver.
- Renderer input, historical under-classified records, connector content and
  local callback traffic are untrusted. Electron main and the canonical
  repositories continue to own policy and authority.
- Notion and Microsoft remain replaceable external trust domains. No reusable
  credential enters the renderer, model context or a test fixture.

## Threats and controls

| Threat                                                                                                                               | Control and evidence                                                                                                                                                                                                                                                                                       |
| ------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A sensitive document prompt is stored as `internal` when generation fails, then reaches an ineligible provider after retry or reload | Persist the trusted-main computed classification with the user event before generation. Before any later document or model egress, lazily repair legacy turns monotonically through append-only correction events. Ambiguous unattested legacy document intents are conservatively raised to `restricted`. |
| A stale conversation writer overwrites a classification correction                                                                   | Every full-snapshot save checks, inside the owning transaction, that current canonical history is an exact prefix of the proposed history. Stale replacement is rejected.                                                                                                                                  |
| A broad Notion token uses search results as proof that a page belongs under a narrow selected root                                   | A grant contains a canonical compact page UUID, one `notion.page.fetch` method and one versioned selector. Sync fetches the selected root directly and follows only structural child-page references from verified content.                                                                                |
| A moved or forged Notion descendant is admitted under the selected grant                                                             | Every descendant response must attest the complete selected-root-relative ancestor suffix. Identity mismatch, missing lineage, cycles, truncation, unknown subtrees and traversal limits fail the generation before commit.                                                                                |
| Historical or widened Notion grants make retained evidence readable                                                                  | The canonical Notion grant predicate runs at authority resolution, evidence read and every generation entry/component commit. Account-only connections remain in `selecting_resources` until a page is explicitly chosen in the connector UI.                                                              |
| A local wrong- or missing-state Microsoft callback cancels a legitimate sign-in                                                      | Microsoft's receiver ignores non-matching callbacks, including the pre-state startup interval. Only a non-empty exact state can consume the callback. Valid provider denial, terminal exchange failure, explicit close and expiry remain terminal.                                                         |

## Abuse cases and verification

- Seed a secret-bearing and an ambiguous document turn as legacy `internal`
  data; repair raises both, is idempotent, and a later downgraded write is
  repaired before egress.
- Race two conversation snapshots; the stale writer cannot replace the newer
  correction.
- Present escaped, mentioned and fenced Notion page text; no descendant fetch
  occurs.
- Present a direct child moved outside the root and a deeper leaf with a forged
  immediate parent but wrong root; both fail full-lineage re-attestation.
- Widen a canonical Notion grant after evidence commit; retained evidence is no
  longer readable.
- Send missing and wrong OAuth states before expected state initialization,
  then the legitimate state; hostile callbacks do not exchange or terminate,
  while the valid callback completes.

## Recovery and residual limitations

- Historical conversation content is never deleted or rewritten. Repair is
  lazy and runs on the next egress-bearing load. Until that load, old
  classifications remain stored but cannot be compiled for egress through the
  repaired runtime path.
- Ambiguous legacy document turns may be over-classified as `restricted`
  because their original explicit classification was not retained.
- Existing non-canonical Notion grants and their historical evidence remain
  append-only but are ineligible. The person must select a page URL or UUID
  again; R1 performs no live-profile migration or provider write.
- Notion trees over 50 pages, deeper than eight levels, truncated, malformed or
  lacking a provable lineage fail closed.
- Microsoft fixed-loopback-port occupation and the existing ten-minute
  authorization expiry remain availability limits.
