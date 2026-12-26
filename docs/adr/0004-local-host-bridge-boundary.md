# ADR-0004: Local host bridge boundary

- Status: accepted
- Date: 2026-08-11
- Owners: Teyrin maintainers
- Related epic: Epic 5 - local host bridge
- Security review: completed

## Decision

The local bridge owns the mapping from an opaque grant identifier to a
user-selected canonical directory. A control-plane request carries only the
versioned `filesystem.read` capability, scope, grant identifier, task,
idempotency key, nonce, and expiry. It cannot carry a shell command, an
executable, an absolute host path, or an arbitrary capability name.

The bridge accepts requests only for a registered device using a short-lived,
in-memory device token. It checks protocol version, replay nonce, expiry,
tenant/user/workspace scope, capability grant, and resolved path containment
before reading. The local stop switch rejects all subsequent requests. Audit
events include identifiers and decisions, never document bodies or tokens.

The initial implementation is a dependency-free named-pipe/Unix-socket IPC
service with no inbound network listener. The pipe accepts only a bounded,
newline-framed typed envelope and then delegates it to the policy boundary.
A production reverse cloud channel and OS secret-store-backed device key are
separate work because they require identity, retention, and deployment review.

## Consequences

The only implemented filesystem operation is read-only and size-bounded. A
write, sandbox, browser, document-render, Electron preload surface, production
persistence, or remote control channel requires a new reviewed capability and,
where consequential, ActionIntent policy.

Development packaging remains explicitly untrusted until the repository owner
provides a Windows code-signing identity and release signing configuration. No
unsigned artifact may be represented as a release-ready local service.
