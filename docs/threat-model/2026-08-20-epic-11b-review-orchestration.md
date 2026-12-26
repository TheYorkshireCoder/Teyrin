# Epic 11B threat model - governed repository review

- Date: 2026-08-20
- Status: implemented; final package and founder live smoke pending
- Related ADRs: ADR-0032, ADR-0034, ADR-0035
- Boundary: read-only frozen developer evidence and derived review findings; no
  external writes or host execution

## Assets and trust domains

- Canonical tenant, user, workspace and workspace-session epoch.
- GitHub account connection, workspace grant, encrypted credential and current
  provider permission.
- Immutable commit snapshot, file evidence, classification and content hashes.
- Review prompt, reviewer/adjudicator output, deterministic checks, decisions,
  comparison, fix brief, citations and rerun history.
- Renderer, repository text, provider responses and model findings are
  untrusted. Electron main, repository contracts and policy own authority.

## Threats and controls

| Threat                                                                                        | Required control and evidence                                                                                                                                                                                                                                                                                                                                                                |
| --------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A private repository is labelled internal/public and later sent to an ineligible remote model | Provider privacy is retained in the frozen material; private evidence and derived transcript are confidential; grant ceilings cannot declassify; route eligibility is checked before credential use and dispatch.                                                                                                                                                                            |
| A review started as chat bypasses the workspace-source consent gate                           | Main infers review intent before the native confirmation and treats it as scoped source use; renderer cannot assert review authority or evidence scope.                                                                                                                                                                                                                                      |
| Renderer-selected model or follow-up prose changes repository authority                       | Main revalidates the exact model against the encrypted enabled catalogue and exact confidential-egress consent. Follow-ups derive only the latest explicit review target from the scoped durable transcript; the current prompt can ask a question but cannot choose another repository. Ordinary review uses one selected reviewer with no adjudicator; deep/release modes remain explicit. |
| Review runs or decisions cross a workspace switch                                             | ReviewStore binds exact canonical scope, filters restore, rejects foreign records and is recreated on every successful/rolled-back workspace transition. Renderer comparison/fix state is cleared on project/workspace change.                                                                                                                                                               |
| Direct and brokered routes to the same model appear independent                               | All route forms use the canonical model-family identity; duplicate families collapse before reviewer assignment and adjudicator selection.                                                                                                                                                                                                                                                   |
| Two unrelated claims near one line appear as cross-family agreement                           | Anchors must verify against the frozen snapshot and clustering also requires bounded semantic agreement. Co-location alone yields separate findings.                                                                                                                                                                                                                                         |
| A broad deterministic regex promotes an unrelated model claim                                 | Rule support requires evidence/path plus exact line overlap and fixed rule vocabulary matching the claim. Same-line semantic mismatch remains uncorroborated.                                                                                                                                                                                                                                |
| A model omits or invents a line but receives a verified citation                              | Reviewer findings require an integer in-bounds start line and non-decreasing end line; invalid findings are omitted before anchor verification and persistence.                                                                                                                                                                                                                              |
| Paid review is presented as free or the quote prices evidence that will not be sent           | The deterministic admitted chunk plan and actual reviewer/adjudicator routes are priced before confirmation; omitted files are excluded; chunk overhead is counted per request without multiplying the corpus; unknown price still requires confirmation.                                                                                                                                    |
| Archive bomb is buffered before size validation                                               | Tarball fetch checks declared length and counts streamed bytes under timeout/cancellation before constructing the response buffer; compressed and expanded archive budgets are enforced independently.                                                                                                                                                                                       |
| Duplicate or case-colliding paths shadow reviewed content                                     | Canonical archive paths are case-normalised for uniqueness and the complete snapshot fails closed on collision.                                                                                                                                                                                                                                                                              |
| Token refresh metadata is lost during custody projection                                      | Credential kind, client identifier, expiry and rotating refresh token remain encrypted and bound while public projections remain secret-free.                                                                                                                                                                                                                                                |
| One workspace disconnect silently revokes an account used elsewhere                           | Workspace disconnect withdraws only current workspace grants/credential copies; explicit account-level disconnect remains the separate destructive operation.                                                                                                                                                                                                                                |
| Provider errors or repository text reach logs/UI as control text                              | Main returns fixed review-stage errors and typed safe messages; raw diagnostics remain logs only under redaction and never become policy or system instructions.                                                                                                                                                                                                                             |

## Adversarial acceptance

- private versus public repository classification and lower-ceiling denial;
- streamed archive oversize, timeout, decompression bomb, duplicate and
  case-collision;
- cross-workspace store restore/record and workspace-switch UI reset;
- direct/OpenRouter aliases for one model family;
- unrelated same-anchor claims and same-line deterministic-rule mismatch;
- missing, out-of-range and decreasing line anchors;
- unknown and known paid-route estimates plus provider completion bounds;
- confidential follow-up conversation route eligibility;
- token refresh metadata continuity and workspace-only disconnect.

## Deferred risks

- Live GitHub App installation, private-repository review and provider billing
  still require a founder smoke against real external services.
- Authenticode signing is not configured. Any generated installer is suitable
  only for founder testing until a certificate and timestamping workflow exist.
- The strategic shared ConnectorAdapterV2 migration and Mission Control health
  surface are intentionally sequenced after Epic 11B; this epic does not create
  a second connector architecture.
