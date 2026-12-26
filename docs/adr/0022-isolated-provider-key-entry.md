# ADR-0022: Isolated provider key-entry window

- Status: accepted
- Date: 2026-08-13
- Owners: Teyrin maintainers
- Related epic: Epic 9A — Unified Assistant, Research Fabric and Founder Product Gate
- Security review: Sol-approved on 2026-08-13

## Context

Clipboard-only setup made a founder-alpha provider configuration hard to
discover and difficult to use. A normal API-key field in the Teyrin renderer
would put a reusable provider credential in the broad application UI, React
state and its normal IPC surface, contradicting ADR-0001, ADR-0002 and the
repository secret boundary.

## Decision

Electron main opens one short-lived, modal key-entry window only after a
capability-checked provider-configuration request from the trusted primary
window. It is a dedicated static `data:` document with a restrictive CSP,
sandboxing, context isolation, no Node integration, no DevTools, no navigation,
no popups and a separate preload containing one fixed `submit` IPC call.

The special window owns a password input only for the lifetime of the form. It
cannot inspect, call or receive the primary renderer bridge. Main identifies
the sender by the exact `WebContents` ID of the active entry window, permits one
submission, validates the secret shape and asks for native confirmation before
calling the existing main-owned credential broker. The key is not copied to
logs, telemetry, task state, memory, renderer state or the normal preload.
Closing the window rejects the pending setup request; a second window cannot be
opened while a flow is active.

## Consequences

Provider setup is as direct as other desktop applications: select “Enter key,”
paste/type once, then confirm. The product no longer depends on clipboard state
or clears a user’s clipboard. The secure capture window is an explicit narrow
exception to the normal renderer prohibition: it is not product state, has no
general bridge and transmits only a one-time secret directly to Electron main.

No new dependency, remote domain or provider authority is introduced. Existing
approved-profile, classification and secure-storage checks remain canonical.
