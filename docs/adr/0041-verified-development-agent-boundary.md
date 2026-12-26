# ADR-0041: Verified self-development agent boundary

- Status: historical architecture record; implementation disabled by emergency containment; not accepted for current enablement
- Date: 2026-08-23
- Owners: Teyrin maintainers
- Related epic: Epic 11E - Verified Self-Development Agent
- Security review: Sol architecture/security gate completed before implementation

> **Emergency containment notice.** PR #76's implementation is not a current
> security or acceptance claim. Current `main` hard-disables the Development
> Agent after an audit found that model-written validation source could execute
> under the founder's Windows account. This ADR preserves the historical
> boundary decision and does not authorise re-enablement.

## Context

Epic 11E lets Teyrin modify its own source. Repository content, model output and validation output are untrusted data, while filesystem mutation, Git process execution, model egress and publication are new authority boundaries. Reusing GitHub read credentials, exposing a shell, or letting a model choose paths, commands, environment or Git flags would violate existing repository invariants.

## Decision

Electron main registers one local repository and issues an expiring `DevelopmentRepositoryGrantV1` bound to canonical tenant, user and workspace scope plus a verified repository identity. Each run receives one isolated main-created worktree and `codex/*` branch at an exact base commit. At most one active development run may hold the repository lease.

The repository identity is derived from one canonical, normalised GitHub
`origin`, never from a renderer label. The immutable grant fingerprint binds
the canonical local root to that remote identity. Recovery and every new run
revalidate both; a missing, ambiguous, changed or unsafe origin fails closed.

The model receives only repository evidence selected by a deterministic context compiler and proposes strict `DevelopmentPlanV1` and `DevelopmentOperationV1` values. A development-write capability resolves relative paths through the canonical filesystem policy, rejects `.git`, symlink/junction/reparse traversal and path escapes, enforces file/run budgets, and requires optimistic hashes for existing-file mutations. Sensitive paths pause before their first write for exact native approval.

Git is a fixed adapter, not a command facility. Its closed operations are repository identity inspection, worktree creation/removal, status, bounded diff, add exact paths and commit with a bounded message. The adapter uses a fixed executable and fixed arguments, disables hooks, pagers, credential helpers, filters, external diff and prompts, validates repository-local configuration, and never accepts model-supplied flags, environment, executable, remote URL, refspec or config. Global Git configuration is read only for diagnosis and is never mutated.

Validation runs only named source-controlled `DevelopmentValidationRecipeV1` recipes with fixed executable/arguments, working directory, environment allow-list, timeout, process-tree cancellation and output limits. Install and package lifecycle operations are not implicit validation and require separately reviewed elevation.

On Windows the runner never executes a `.cmd` shim and never enables a shell. Main searches only absolute directories from the inherited host `PATH`, canonicalises bounded `node.exe` and `corepack.cmd` candidates, rejects any candidate contained by the untrusted repository/worktree even when that root appears explicitly in `PATH`, requires both plain files to share one installation directory, resolves the contained canonical plain Corepack JavaScript entry, and invokes that entry with the matched absolute `node.exe` plus the fixed recipe arguments. Fixed Git uses the same canonical absolute host-executable resolver and containment denial, so repository-local binaries cannot replace it. Process-tree termination resolves `taskkill.exe` from the canonical Windows system directory rather than from the repository working directory or `PATH`.

`DevelopmentAgentRuntime` is a `development_agent` task family in the canonical encrypted hash-chained TaskEvent store. It durably records preflight, consent, planning, mutation, validation, independent review, repair, handoff and terminal stages. Mission Control is a projection and may cancel only a matching live controller.

Cloud coding requires a distinct `development_source` egress consent bound to canonical scope, repository grant, classification, model family, profile, endpoint-policy digest and policy version. The existing GitHub review consent cannot authorise coding. Implementer and required security reviewer use different model families; review findings require canonical repository anchors.

Completion produces a `DevelopmentHandoffV1` with exact branch, diff hash, changed files, validations and review evidence. Publication is a separate founder-controlled boundary. Founder alpha may prepare a `PublishDevelopmentBranchV1` intent, but it cannot merge or push a protected branch. If narrowly scoped publication authority cannot be added without weakening the GitHub read connector, publication remains deferred.

## Consequences

- No raw shell, arbitrary process, arbitrary Git, generic filesystem or reusable credential reaches a model.
- Cancellation, restart, stale hashes, workspace switches and changed consent fail closed and retain durable evidence.
- Package installation, dependency lifecycle scripts, broad GitHub write scopes, protected-branch push, deployment and merge remain outside founder-alpha authority.
- Release requires the full adversarial matrix, real temporary-repository vertical test, Windows package/ASAR inspection, installed smoke, independent repository review and founder acceptance.
- Desktop restart restores only exact encrypted repository, worktree and task
  custody. Mission Control cancellation must call the canonical development
  runtime; a projection-only cancellation is invalid.

## Rejected alternatives

- Give a coding model a terminal or Git CLI: unbounded host and repository authority.
- Reuse GitHub review consent: review and source modification are different purposes.
- Mutate the founder checkout: risks destroying active work and bypasses worktree isolation.
- Treat successful validation as publication approval: validation proves neither destination nor founder intent.
