# ADR-0021: Canonical workspace catalogue and session switching

- Status: accepted
- Date: 2026-08-13
- Owners: Teyrin maintainers
- Related epic: Epic 9A — Unified Assistant, Research Fabric and Founder Product Gate
- Security review: Sol-approved on 2026-08-13

## Context

The desktop currently has one hard-coded workspace scope. Rendering an Add
workspace control without replacing that authority would create a cosmetic
label over shared conversations, sources, evidence and memory. Workspace
selection changes identity and authorisation scope, not merely navigation.

## Decision

Teyrin adds an encrypted, repository-owned workspace catalogue keyed by the
authenticated principal `{tenantId, userId}`. It stores versioned workspace
records, an append-only event chain and one durable active selection. Workspace
IDs, status, revision and timestamps are main-generated. Renderer mutations
contain only an opaque ID, display name, expected revision and idempotency key.

Electron main validates ownership and active status before issuing a session.
The desktop holds Electron's single-instance lock before startup can issue any
workspace authority. A later launch focuses the existing primary window and
cannot create a competing process-local session over the principal's one
durable active selection.
Selection is serialized: validate catalogue revision, quiesce active scoped
operations, persist terminal cancellation, cancel supported streams and await
non-cancellable bounded Microsoft operations, close pending workspace OAuth
receivers, revoke the old session, persist selection, issue a new session with a
monotonic workspace epoch, rebuild scoped runtimes, then publish a safe summary.
If quiescing fails, switching fails. Late events from an old epoch are dropped.

Sources, filesystem grants, Microsoft evidence, tasks, conversations, context
metadata, caches and workspace-private memory remain exact-workspace scoped.
New conversation IDs are issued only by main and durably bound to their
originating workspace. A renderer-supplied continuation is accepted only when
both its principal origin and current-workspace conversation already exist; it
cannot create or continue an identity elsewhere. Provider credentials,
appearance and automatic-web consent
are principal/profile state. User-private memory is principal state filtered by
the active workspace access context; it is not duplicated per workspace.

Migration transactionally creates `founder_workspace` named `Personal
workspace`, selects it and records a migration marker without rewriting any
existing workspace-partitioned task, conversation, source, evidence or hash
chain. Existing Microsoft grants stay attached to Personal workspace. New
workspaces begin without source or Microsoft grants.

Workspace removal is reversible Archive/Restore. Archived workspaces cannot be
selected or used for new work. The final active workspace cannot be archived;
archiving the selected workspace requires another active selection. Permanent
deletion is refused until a retention and per-workspace cryptographic-erasure
ADR exists.

## Consequences

The active-selection preference is never read authority; startup revalidates it
before session issuance. Every catalogue mutation is revision checked,
serialized and idempotently bound to a request hash. Corrupt catalogues fail
closed. Multi-workspace adds no provider dependency and no new external trust
domain.

Switching interrupts active work by design. The product explains this before a
switch only when work is active, and otherwise makes selection immediate. The
UI may display and manage safe summaries but cannot assert scope or status.
