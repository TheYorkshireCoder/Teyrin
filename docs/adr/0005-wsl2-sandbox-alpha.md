# ADR-0005: WSL2 sandbox alpha

- Status: accepted
- Date: 2026-08-11
- Owners: Teyrin maintainers
- Related epic: Epic 6 - sandbox execution
- Security review: completed

## Context

The Windows alpha needs to execute only vetted document recipes without giving
the model, task runtime, or local bridge a raw host shell. The development
device has WSL 2 installed, but its Docker Desktop distribution is not an
acceptable product sandbox: it is neither dedicated nor owned by Teyrin.

## Decision

Use the dedicated `Ubuntu-24.04` WSL 2 distribution installed exclusively for
Teyrin alpha/founder dogfood (identified inside the guest as `TeyrinSandbox`).
Its only application entrypoint is a non-root guest agent at a fixed path. The
host invokes that fixed entrypoint with a versioned,
size-bounded recipe envelope; neither the recipe nor an IPC caller can supply a
host command, Linux executable, shell fragment, mount path, environment value,
or egress command.

The guest disables broad Windows-drive automounting, rejects inherited secret
environment values, creates a disposable per-job overlay, applies process,
memory, CPU and wall-clock limits, and supports `none` egress only for the
initial document recipe. Input and output are copied through explicitly
declared job data, not a broad `/mnt/c` mount. The guest emits a bounded command
audit and output-change manifest. Any unavailable isolation primitive fails the
job closed.

`sandbox.execute_recipe` is a separate authenticated local-bridge capability
grant. The bridge constructs the canonical sandbox request itself after device,
scope, grant, token, nonce and expiry validation; it does not pass a caller's
opaque command or execution configuration into the guest.

## Consequences

The initial recipe is an offline text-document conversion proof, not a general
terminal. Package installation, external egress, persistent overlays, write
mounts, browser execution, Docker access, and arbitrary command execution are
deferred. WSL2 is an alpha boundary only; a production Windows release requires
an HCS/Hyper-V or equivalent VM-boundary review.
