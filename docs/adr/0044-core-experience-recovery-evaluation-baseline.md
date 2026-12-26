# ADR-0044: Core Experience Recovery sequencing, evaluation baseline, and staged extension of the canonical chat runtime

- Status: accepted — Epic 11F-0 only
- Date: 2026-08-29
- Owners: Teyrin maintainers
- Related epic: Epic 11F-0, Core Experience Recovery baseline
- Security review: not re-assessed by this documentation update; no final Sol
  diff review is asserted.
- Acceptance evidence: founder accepted 11F-0 and directed continuation on
  2026-08-30; PR #85 merged to `origin/main` at
  `99d8ba580e722f06a489ceea4e11d4a3bbac9ff7` on 2026-08-30.

## Context

The current ordinary assistant is a carefully bounded completion runtime. It
preserves scope, source trust, classification, credential custody, cancellation
and canonical task events, but it does not yet compose the repository's
research, files, memories and connector capabilities through a repeated,
model-visible tool loop.

The 2026-08-27 recovery audit found that the next product-risk reduction is a
measured recovery of the ordinary experience, not more breadth. Epic 12 and
later work therefore need a founder-gated recovery programme before further
write, browser, connector or release expansion.

This decision started from the accepted main base
2b1986fbf99b59e30532d6c553537ca7e4fd697c. The accepted 11F-0 implementation
merged as PR #85 at `99d8ba580e722f06a489ceea4e11d4a3bbac9ff7` on 2026-08-30.
PR #76 is historical only; its unsafe self-development validation path was
contained and then closed by PR #84. Draft PR #82 remains reference-only and
must not be merged or imported.

## Decision

1. Insert Epic 11F before Epic 12 and freeze Epic 12 and every later epic
   until the Epic 11F-8 founder release gate is explicitly accepted.
2. Keep DesktopChatRuntime as the canonical ordinary-chat orchestration path.
   Future recovery work extends it through versioned repository-owned
   contracts; it does not replace it with a parallel assistant, external
   agent framework, provider-owned state machine, or renderer-owned runtime.
3. Approve only the 11F-0 evaluation architecture in this ADR. It adds no
   tool-call contract, repeated model loop, executor, canonical task state,
   connector capability, approval flow, runtime feature, or UI redesign.
4. Add a private development-only @teyrin/evals package with one-way
   dependencies into existing production contracts and runtimes. No production
   package may import it.
5. The baseline invokes only existing production runtime seams with scripted
   fixture ModelEvent streams and fixed compiled desktop helper modules. It
   never accesses real user state, Electron APIs, credentials, providers,
   connectors, executors, network destinations or private traces.
6. Capture baseline gaps as visible report data. The command may succeed when
   the harness faithfully reproduces current gaps or observes an improvement.
   A known-good observation regressing, an unexpected observation shape, schema,
   redaction, provenance, trace-binding, determinism or replay failure is a
   blocking evaluation failure.
7. No runtime feature flag is needed in 11F-0 because no runtime behaviour
   changes. A later migration may introduce one main-owned, default-off
   legacy-to-staged-runtime flag only after the relevant 11F sub-epic receives
   its own architecture/security gate and founder acceptance.

## Acceptance evidence

The founder explicitly accepted 11F-0 and directed continuation in the
2026-08-30 task. PR #85 merged the implementation to `origin/main` at
`99d8ba580e722f06a489ceea4e11d4a3bbac9ff7` on the same date. The founder
worksheet remains a manual, blinded acceptance input; 11F-0 did not automate
it and this ADR does not claim otherwise.

## Preserved invariants

- Authenticated main-owned scope, permission filtering and session authority
  remain outside model and renderer control.
- Source, tool and memory material remains lower-trust evidence. It cannot
  alter policy, permissions, memory scope, action authority or destinations.
- Classification remains monotonic and provider eligibility remains checked
  before egress.
- Provider SDK types remain outside canonical state.
- Canonical task, memory, workspace, source, permission, action and audit
  models remain repository-owned.
- ActionIntent approval binding, idempotency and verification remain the sole
  future action lifecycle; evaluation does not create a competing approval
  record.
- Document isolation, encrypted local state, sender-bound IPC and the
  hard-disabled Development Agent gate remain unchanged.

## Sequencing and migration

Epic 11F proceeds as 11F-0 through 11F-8. Each sub-epic has one bounded
branch and pull request, independent review, tests, redacted evidence and a
founder acceptance gate. No later sub-epic starts automatically.

11F-0 establishes the baseline. 11F-1 may define canonical tool contracts;
11F-2 may add a bounded repeated runtime; later sub-epics address native web,
routing/context, files, memory/connectors, renderer experience, approvals and
release hardening in that order. The existing DesktopChatRuntime remains the
legacy path until a later main-owned staged flag is accepted.

## Consequences

The repository gains a reproducible product-quality measurement foundation and
CI artifact without changing the current assistant. Reports retain both the
frozen baseline revision and the clean checked-out revision actually exercised;
their trace bundle is SHA-256-bound to result references before artifact
persistence. Existing gaps remain explicitly visible, so a future
implementation cannot claim recovery solely from a design document or a green
unit suite.

The cost is deliberate sequencing discipline: Epic 12 and later breadth remain
frozen, and future runtime work must use the baseline to prove an improvement
without weakening trust controls.

## Rollback

11F-0 has no product-state migration, feature flag or user-data transformation.
Rollback removes the eval package, root command, CI artifact step and related
documentation in one bounded change. Existing production state and runtime
behaviour remain unaffected.

## Rejected alternatives

- Replace DesktopChatRuntime with a second agent runtime: this would duplicate
  canonical scope, context, persistence and task semantics.
- Copy an external eval or agent framework: it would create an unnecessary
  dependency and competing ownership boundary before requirements are settled.
- Treat provider-native or server tools as canonical Teyrin tools: provider
  protocol details cannot own product state, authority or audit.
- Hide known gaps behind passing baseline status: reproducibility is not a
  quality claim.
