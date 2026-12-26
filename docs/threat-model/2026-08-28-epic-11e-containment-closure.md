# Epic 11E containment-closure threat-model delta

Date: 2026-08-28
Status: current containment control; Epic 11E is CONTAINED / DEFERRED

## Scope

This delta closes residual containment gaps after PR #83. It does not enable
Development Agent, add a sandbox, add a tool, add a connector/model capability,
or alter ordinary assistant authority.

## Threats and controls

| Threat                                                                                       | Containment control                                                                                                                                                                                                                                                                   |
| -------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A future internal caller reaches the old default validation runner                           | DevelopmentValidationRunner throws the typed development_validation_sandbox_unavailable error before it reads recipe, worktree, source, package metadata, executable path or abort state. It cannot return a passing validation result.                                               |
| Validation causes host execution through Node, Corepack, pnpm, package scripts or Playwright | The validator has no host executor, no constructor injection and no production alternate executor. Validation-only Corepack/Node resolution and lifecycle checks are removed.                                                                                                         |
| Disabled IPC does work before rejecting                                                      | Real registered handler tests invoke get-state, registration, start, validate and cancel callbacks with a poison call ledger. The ledger proves zero picker, confirmation, runtime, repository, Git, worktree, credential, provider, model, validation, process and filesystem calls. |
| Reading disabled state accidentally restores persisted agent custody                         | The registered get-state handler returns the compiled disabled projection without constructing DevelopmentAgentDesktopRuntime. The zero-call startup/recovery test proves no recovery, credential or Git access.                                                                      |
| Ordinary Teyrin discussion is treated as source-mutation authority                           | The disabled-only recogniser requires an explicit Development Agent, repository, code or source subject plus a mutation verb. App and desktop wording alone is insufficient. Exact ordinary-chat regressions run through the normal Chat bridge.                                      |
| Mission Control starts or cancels a dormant agent                                            | Mission Control remains attached only to ordinary chat and scheduled-task sources. It has no Development Agent cancellation source.                                                                                                                                                   |
| Packaged output diverges from source containment                                             | The final Windows NSIS package, ASAR inspection and installed smoke are release evidence for the exact commit and hashes.                                                                                                                                                             |

## Preserved invariants

- The source-controlled false main-process gate remains the only enablement
  decision; renderer, environment, preferences, command line, development
  server and packaged-build inputs cannot enable it.
- No model or retrieved content can grant repository, worktree, process,
  credential, provider, validation or filesystem authority.
- Existing fixed Git safety and read-only developer intelligence remain
  unchanged.
- No reusable secret enters a model, sandbox or committed test fixture.

## Deferred work

A reviewed isolated execution environment would require a new explicit
architecture/security decision. It is not designed or implemented here. PR #82
remains superseded/reference-only. The next product priority after founder
acceptance of this closure is Core Experience Recovery, not self-development.
