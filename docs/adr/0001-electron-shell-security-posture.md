# ADR-0001: Electron shell security posture

- Status: accepted
- Date: 2026-08-11
- Owners: Teyrin maintainers
- Related epic: Epic 1 - monorepo and CI
- Security review: completed against `04_TECHNICAL_ARCHITECTURE.md` and
  `06_SECURITY_THREAT_MODEL.md`

## Context

The approved build pack selects Electron, React, and TypeScript for the
Windows-first desktop application. Electron is a security-sensitive application
shell even before local host capabilities are introduced.

## Decision

The initial shell uses sandboxed renderers, context isolation, disabled Node
integration, enabled web security, a restrictive renderer CSP, denied popup
creation, and same-document-only navigation. It exposes no preload or IPC API,
does not load remote content, and has no model, connector, secret, file-system,
or local-host capability.

## Consequences

Any future IPC surface, local bridge, browser operation, updater, external
navigation exception, or renderer privilege change requires a new ADR,
threat-model update, adversarial tests, and security review. The development
package workflow is unsigned until an approved signing certificate is configured;
it must not be distributed as a trusted release artifact.
