# ADR-0043: Chat and Work entry to the verified development agent

- Status: historical Epic 11E entry-point record; Development Agent disabled by emergency containment
- Date: 2026-08-24
- Owners: Teyrin maintainers
- Amends: ADR-0041
- Security review: Sol architecture/security gate completed before implementation

> **Emergency containment notice.** The former Chat/Work entry is retained for
> traceability only. Current `main` detects explicit development requests
> before evidence preparation and returns a disabled response; ordinary prose
> does not become source-modification authority.

## Context

Epic 11E initially exposed the verified development runtime through a dedicated
desktop screen. That made the safe capability discoverable to tests but not
natural to use. A person should be able to request a Teyrin code change from
the ordinary Chat or Work composer without learning a second interface.

The composer and conversation remain untrusted renderer input. A language
model must not decide that prose implied filesystem, Git, process, credential,
model-egress or publication authority.

## Decision

Electron main applies a deterministic, deliberately narrow intent recogniser
before ordinary chat, document and repository-review routing. It recognises
only an explicit mutation verb combined with an explicit Teyrin/development
agent source subject. Review, inspection, explanation and ordinary assistance
continue through their existing read-only paths.

A recognised request carries only the exact bounded objective into the existing
`DevelopmentAgentDesktopRuntime`. Main retains every authority decision:

1. If no repository is registered, main opens the native folder picker and
   asks for native confirmation before deriving the canonical grant.
2. Main asks for native confirmation containing the exact objective before it
   creates a branch or isolated worktree.
3. Main revalidates the authenticated desktop session after every native
   confirmation.
4. The existing exact-snapshot development egress consent, different-family
   review, named validation, cancellation and handoff rules remain unchanged.
5. Chat receives progress and the renderer-safe handoff only. It receives no
   worktree path, source body, credential, adapter, consent or publication
   capability.

Aborting or switching the authenticated session cancels the matching canonical
run. The worktree is preserved for inspection and no publication is inferred.
The resulting exchange is persisted in the ordinary scoped conversation so a
restart does not erase what the person requested or what Teyrin handed back.

## Consequences

- Chat and Work are a convenient entry point, not a new execution boundary.
- Ambiguous requests remain ordinary chat instead of silently mutating source.
- A false positive still cannot mutate source without an exact native approval.
- The dedicated development screen may remain an advanced diagnostic surface;
  it is not required for the founder workflow.
- Push, merge, deployment, protected-branch mutation and raw shell access remain
  outside this amendment.

## Rejected alternatives

- Let a model classify mutation intent: untrusted model output would control the
  entrance to a filesystem authority boundary.
- Treat every imperative in Work as a development task: ordinary document and
  analysis requests would cause surprising native prompts.
- Reimplement development in the renderer: duplicates the canonical runtime and
  exposes authority to an untrusted process.
