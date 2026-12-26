# ADR-0010: Authenticated local control-plane session and Electron IPC authority

- Status: accepted
- Date: 2026-08-12
- Owners: Teyrin maintainers
- Related epic: Epic 9R - Foundation Hardening and Integrated Vertical Slice
- Security review: completed (Sol-required)

## Context

The initial local control-plane accepts `x-teyrin-tenant-id`,
`x-teyrin-user-id`, and `x-teyrin-workspace-id` request headers. They are
useful fixture inputs, but are not authentication: any local caller can forge
or mix them. Electron IPC similarly needs a positive sender authority check,
not merely a typed preload method.

## Decision

Electron main owns the authenticated founder-alpha identity and creates a
short-lived, opaque local session containing canonical scope, device identity,
one process-instance identity, expiry, and an explicit capability set. The
renderer receives neither a bearer secret nor any way to supply tenant, user,
workspace, task, or idempotency authority. Electron main derives those values
and passes the authenticated session directly to repository services.

If the loopback control-plane is enabled, Electron main starts it, registers a
per-launch bearer known only to the main process and service, rotates it on
restart and sign-out, and revokes it on shutdown. The server binds the bearer
to the registered session/process instance, enforces expiry and revocation,
and rejects replayed request nonces. A bearer is never renderer state,
persisted profile data, a URL parameter, or a replacement for IPC sender
validation. Header-derived scope remains available only in an explicit
test-only identity-provider helper.

Every sensitive Electron handler validates its sender against the registered
main `WebContents`, exact main frame, exact expected URL, active session and
required capability. Packaged builds ignore `VITE_DEV_SERVER_URL` entirely.
Development builds accept only an exact configured loopback URL. A stream is
additionally bound to its sender, session, process instance and cancellation
signal.

## Consequences

ADR-0021 requires validated workspace selection to revoke and reissue the local
session with a new monotonic workspace epoch. A stored active-workspace
preference is not authority. Old sessions and late stream events fail after a
switch, and renderer input never supplies tenant/user scope.

This supersedes the caller-trusted local authority implied by the control-plane
portion of ADR-0003; its append-only event decision remains intact until
ADR-0012's migration. It requires session lifecycle, spoofing, cross-scope,
capability, subframe/origin, packaged-development-variable, replay,
other-process, rotation and expired-session tests. Loopback transport remains a
local implementation boundary rather than a general network API; remote
identity requires a separate reviewed ADR.
