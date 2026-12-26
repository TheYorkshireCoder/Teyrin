# OpenCowork OSS acceleration audit

## Scope and method

- Audit date: 2026-08-13
- Teyrin stage: Epic 9A only; Epic 10 and later epics remain out of scope.
- Upstream snapshots inspected without checkout or execution:
  - `coasty-ai/open-cowork` at `fbbc6713912f28db593b2954cdf270c601f3dd5e`
  - `OpenCoworkAI/open-cowork` at `ec5bd270861fd4531bda44554766b8b5bd009242`
- Root licence of both snapshots: MIT.

This is an architecture and provenance audit, not a fork. Teyrin canonical
identity, scope, classification, permission, task, conversation, memory,
secret, approval and audit models remain authoritative. No upstream dependency
or source code is imported by this audit.

## Mandatory exclusion

`OpenCoworkAI/open-cowork` contains a nested Anthropic licence in each of the
following trees. It prohibits copying, derivative works and redistribution;
the repository-level MIT licence does not override it.

- `.claude/skills/docx/**`
- `.claude/skills/pptx/**`
- `.claude/skills/xlsx/**`
- `.claude/skills/pdf/**`

Classification: **REJECT — NON-REUSABLE**. No code, prompts, assets, schemas,
scripts or derived implementation will enter Teyrin. Epic 10 must use
independently licensed libraries and Teyrin-authored implementation.

## Transplant ledger

| Upstream repository / pinned path                                                      | Licence                            | Teyrin epic / component                | Classification                   | Reason and security implication                                                                                                                                                                       | Dependencies / attribution                                                   | Estimated saving                       | Required Teyrin boundary and tests                                                                                                                                               |
| -------------------------------------------------------------------------------------- | ---------------------------------- | -------------------------------------- | -------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- | -------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Coasty `fbbc671`, `packages/core/src/providers.ts`                                     | MIT                                | 9A / provider metadata                 | REFERENCE                        | One metadata table is a sound mechanical pattern. Teyrin already has approved profiles and main-owned secret custody; upstream environment-variable assumptions are incompatible.                     | None; no code copied, so no notice yet.                                      | 1–2 days of future refactor discovery  | Teyrin endpoint profiles, classification eligibility and safeStorage stay authoritative. Test configured/unconfigured, no credential in metadata, and exact transport selection. |
| Coasty `fbbc671`, `packages/llm/src/capabilities.ts`, `modelCatalog.ts`, `registry.ts` | MIT                                | 9A / capability resolver               | ADAPT candidate, not implemented | Layered evidence (`live → explicit signal → reviewed catalogue → family → unknown`) is useful. Generated catalogue provenance and claims must be independently licensed and reviewed before bundling. | No dependency; attribution required only if source is substantially adapted. | 2–4 days                               | `unknown` must fail closed for safety-critical capability use; no heuristic can widen provider or action authority. Add false-positive and false-negative family tests.          |
| Coasty `fbbc671`, `packages/llm/src/modelCatalog.generated.ts`                         | Unverified aggregate provenance    | 9A / offline catalogue                 | REJECT pending provenance        | The generated data has upstream inputs not independently cleared for Teyrin redistribution.                                                                                                           | None.                                                                        | Avoids legal/supply-chain risk         | Prefer provider-owned live metadata; retain `unknown` when evidence is unavailable.                                                                                              |
| Coasty executor/local/windows/browser files                                            | MIT                                | 13 / 14 / browser and visual executors | REFERENCE                        | Screenshot, dimensions and disposal are useful mechanical seams. Raw click/type primitives cannot be model-facing or authority-bearing.                                                               | None.                                                                        | 1–2 weeks later                        | Teyrin ActionIntent, app/window grants, approval, emergency stop, audit, region containment and verification remain above any executor.                                          |
| Coasty `packages/core/src/agentLoop.ts`                                                | MIT                                | 13 / 14 / 16 guardrails                | ADAPT candidate, later           | Deadlines, repeat detection and cancellation are reusable concepts, but must emit Teyrin hash-chained task events rather than adopt the upstream run model.                                           | None.                                                                        | 3–5 days later                         | Typed stalled/deadline/repeated-action events; resource, cancellation and no-duplicate-action tests.                                                                             |
| OpenCoworkAI MCP manager/OAuth/config paths                                            | MIT except nested exclusions above | 13A / connections store                | REFERENCE                        | Transport lifecycle and PKCE are useful references. Plain config secrets, arbitrary commands, broad environment, automatic `npx` and automatic tool exposure are rejected.                            | None.                                                                        | 1–2 weeks later                        | Secret Broker, executable trust policy, canonical capability record and ActionIntent approval remain authoritative.                                                              |
| OpenCoworkAI scheduler paths                                                           | MIT                                | 10A / Scheduled Tasks Lite             | REFERENCE                        | Basic lifecycle and overlap concepts may inform design only. Timezones, DST, idempotency, paired-desktop and read-only allow-list need Teyrin-native semantics.                                       | None.                                                                        | 3–5 days later                         | Normal task runtime only; schedule policy and deterministic run identity tests.                                                                                                  |
| OpenCoworkAI remote/mobile paths                                                       | MIT                                | Remote Lite / later                    | REFERENCE                        | Cursor-based event replay is a useful future concept. Coasty cloud, account, key and encrypted-config assumptions are unsuitable.                                                                     | None.                                                                        | 1–2 weeks later                        | Teyrin-owned service, device binding and no provider/Microsoft/desktop-control credential on mobile.                                                                             |
| Either upstream memory/task state/UI                                                   | MIT but strategically incompatible | N/A                                    | REJECT                           | Teyrin's scoped, temporal, provenance-aware MemoryEngine and hash-chained task/conversation models are strategic authority. Vector is founder-accepted visual direction.                              | None.                                                                        | Avoids costly architectural divergence | No transplant; use only as comparative evaluation material.                                                                                                                      |

## Workstream A decision

Teyrin already has immutable approved provider profiles, explicit transport
serialization, a main-owned resolver, safe credential custody and bounded
provider dispatch. The audit finds no small upstream source transplant that
would improve that authority now. Rewriting the existing registry around an
upstream-shaped metadata table would create churn during the final Epic 9A
acceptance gate.

The approved near-term action is therefore **REFERENCE**, not a source import:
when Teyrin expands beyond its reviewed DeepSeek/OpenRouter/Ollama/generic
profiles, introduce one Teyrin-owned metadata and capability contract first,
with capability values supported by explicit provenance or `unknown`.

## Attribution and dependency disposition

No upstream source, asset, generated data or dependency was copied, vendored or
added. `THIRD_PARTY_NOTICES.md` therefore has no entry from this audit. If a
future implementation substantially adapts MIT source, preserve its copyright
and MIT licence text, add a path-and-commit notice, and update the licence
ledger in the same change.

## Result

The current Epic 9A sequence remains safe. The audit identifies useful future
mechanics while rejecting the paths that would create licence, secret-custody,
scope, action-authority or product-identity risks.
