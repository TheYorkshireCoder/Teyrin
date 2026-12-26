# Epic 11F Core Experience Recovery threat-model delta

- Status: accepted 11F-0 delta
- Date: 2026-08-29
- Scope: evaluation baseline only; no production assistant behaviour change
- Related ADR: ADR-0044
- Acceptance evidence: founder accepted 11F-0 and directed continuation on
  2026-08-30; PR #85 merged to `origin/main` at
  `99d8ba580e722f06a489ceea4e11d4a3bbac9ff7` on 2026-08-30.

## Boundary statement

The 11F-0 evaluator is a development-only observational package. It has
one-way dependencies into existing production contracts and runtimes. It is
not canonical task state, an action ledger, a source store, a memory store, a
provider adapter, or a tool executor.

Fixtures are data only. Fixed package code may load four known compiled desktop
helpers after the root command builds desktop main, but no fixture can choose a
path, module, import, script, environment variable, command, URL, endpoint,
credential, header or executable recipe.

## 11F-0 threats and implemented controls

| Threat                                                | 11F-0 control                                                                                                                                                                     |
| ----------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Fixture causes code, network or process execution     | Strict fixture schema and adversarial validator reject executable, egress, path, module, script, environment and secret-like data.                                                |
| Fixture or scripted provider output contains a secret | Fixtures contain synthetic non-sensitive data; traces use a small allow-list; redaction runs before persistence; tests cover private-key, API-key and Bearer-token patterns.      |
| Trace becomes a second task/audit record              | Traces are ignored derived artifacts, not canonical TaskEventV2 data; replay only parses redacted data and cannot dispatch anything.                                              |
| Replay re-invokes a provider or connector             | Replay is pure structural validation and cloning only. It has no credentials, executor, Electron or provider dependency.                                                          |
| Report disguises a current product limitation         | Baseline gaps are a distinct outcome. A run is successful only when the harness is valid and deterministic, not when all product scores pass.                                     |
| Known-good baseline silently regresses                | Every source-controlled expected observation is compared only after real runtime observation. Regressions and unexpected observation shapes make the core eval command fail.      |
| Report and trace files become stale or mismatched     | Trace and canonical trace-bundle SHA-256 digests bind each result to exactly one redacted trace before artifact persistence. Digests detect tampering, not unsigned authenticity. |
| Report claims an unevaluated source revision          | The evaluator records the frozen baseline separately from a fixed Git-resolved clean checked-out revision; CI verifies it against GitHub's checked-out SHA.                       |
| Scorer configuration is influenced by source text     | Scorers and thresholds are source-controlled package code; fixture text is data and cannot alter them.                                                                            |
| Fixture size creates denial of service                | Scenario, event, source, output, trace-entry, string and nesting bounds are validated before execution.                                                                           |

## Future 11F threats represented by scenarios, not implemented in 11F-0

| Future risk                      | Required invariant for the implementing sub-epic                                                                                                                                  |
| -------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Model-generated tool arguments   | Treat every argument as hostile lower-trust data. It cannot choose identity, scope, grants, credentials, destinations, executor, classification or approval status.               |
| Repeated provider turns          | Persist canonical round, call, time, cost and cancellation bounds. Restart cannot reset a budget or silently repeat uncertain work.                                               |
| Result classification escalation | Classify every tool result before provider egress, recompute route eligibility, and preserve monotonic classification under ADR-0016.                                             |
| Web-query egress                 | Main derives a typed exact outbound query after consent, classification, redaction, destination and budget policy. Source, memory and connector content never silently enters it. |
| Tool-output prompt injection     | Tool and source output stays lower-trust evidence and cannot become system policy, permissions, durable memory, action authority or a destination.                                |
| Replay and idempotency           | Reuse the canonical task and ActionIntent lifecycle. Read replay may be safe; uncertain or non-idempotent effects require reconciliation rather than blind retry.                 |
| Approval pause and resume        | Reuse canonical ActionIntent payload hashes, expiry, idempotency and verification. Do not create an eval-owned approval record.                                                   |
| Provider-native or server tools  | Treat them as replaceable external implementation details. They cannot become canonical tool state, permissions, approvals, citations or audit.                                   |

## Preserved current controls

The current sender-bound IPC checks, encrypted local state, authenticated
scope, permission-filtered retrieval, lower-trust context labelling, provider
classification policy, cancellation events, ActionIntent controls, isolated
document worker and hard-disabled Development Agent remain unchanged.

No 11F-0 fixture grants a model a new capability. No real external write,
connector read, Microsoft operation, browser control, provider request,
credential read or host execution occurs.

The founder worksheet remains manual and blinded. It was not automated by
11F-0, and acceptance does not claim that it was.

## Required reviews

Before a later 11F sub-epic introduces a new trust boundary, the repository
must update this delta, add adversarial scenarios and obtain its required
Sol architecture/security review. Live-provider smoke remains separately
opt-in. Founder comparison remains manual and blinded; it must not automate
ChatGPT, Claude or another private product.
