# ADR-0029: Projects as workspace retrieval partitions

- Status: accepted
- Date: 2026-08-14
- Owners: Teyrin maintainers
- Related epic: Epic 11 experience and memory completion
- Security review: architecture/security gate completed on 2026-08-14

## Context

People need one work identity and source boundary while keeping individual jobs
such as Gapton Hall separate. Treating every job as a workspace forces repeated
connector setup and makes personal-versus-work organisation unclear. Treating a
project as a renderer label would be worse: chats and attachments could appear
separate while retrieval still mixed them.

Workspace remains Teyrin's identity, authorisation, connector, Microsoft grant
and encryption scope. A project must not become a second caller-supplied
security identity or grant access to content outside that workspace.

## Decision

Teyrin adds a versioned, encrypted, main-owned project catalogue for each exact
workspace. Project identifiers, status, revision, timestamps and the active
selection are main-owned. Renderer mutations contain only an opaque project ID,
display name, expected revision and request-bound idempotency key. The catalogue
keeps a validated hash-chained event history and supports reversible archive and
restore; hard deletion is not introduced.

A project is a narrowing retrieval partition, not an authorisation scope.
Canonical tenant, user and workspace scope remains unchanged. Electron main
selects the active project, quiesces active chat/file operations, rebuilds the
workspace's conversation and file projection, and emits only a safe catalogue.
Late or foreign-project continuations are refused. A project selection can
remove eligible context but can never add a workspace source, permission,
provider route or capability.

New conversations and imported files are bound to the active project. Their
principal origin/index metadata carries the opaque project ID, and list,
continuation, delete and context retrieval require an exact active-project
match. Existing records remain in the workspace root with no project ID; there
is no silent migration or broadening. Selecting “workspace root” returns to
that unassigned partition.

`user_private` personal memory remains principal-scoped and is available across
workspaces and projects after tenant/user filtering. `workspace_private` memory
remains exact-workspace scoped. This phase does not pretend that
workspace-private records are project-private; project-private memory requires
a versioned memory scope and migration ADR rather than an untyped tag.
Microsoft grants and workspace source roots remain workspace-wide in this
phase. They are not copied into a project, and an active project does not grant
new sources. Future per-project source selection may only select from already
approved workspace roots and must remain main-owned.

## Consequences

- Recommended structure is Personal workspace plus Work workspace, with jobs
  represented as projects inside Work.
- Chats and native attachments created in one project cannot appear, continue
  or be removed from another project.
- Existing workspace-root chats and files remain intact and visible only from
  the root partition.
- Personal memories such as the user's name and response preferences continue
  across project and workspace switches; workspace-private memory does not
  cross a workspace.
- No dependency or external trust domain is added.

## Rejected alternatives

- One workspace per job: repeats identity/grants and creates unnecessary setup.
- Renderer-only project labels: visual separation without retrieval isolation.
- Add `projectId` to `CanonicalScopeV2`: incorrectly makes a project an
  authorisation identity and would rewrite task/source/memory trust boundaries.
- Silently tag old data into the first project: changes retrieval semantics and
  provenance without user intent.
