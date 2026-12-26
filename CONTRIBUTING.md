# Contributing to Teyrin

## Before you start

1. Read `AGENTS.md`, `SECURITY.md`, the relevant product documents, and recent
   ADRs.
2. Confirm the current roadmap epic and its acceptance criteria.
3. Check `docs/licence-ledger.md` before adding or upgrading a dependency.
4. Open an ADR before any irreversible architectural or trust-boundary choice.

## Development standards

- Use TypeScript in strict mode.
- Keep product schemas provider-independent and versioned.
- Prefer an explicit contract and a focused implementation over framework-owned
  state.
- Use conventional commit messages when commits begin.
- Include focused tests and update documentation in the same change.
- Run `pnpm check` before requesting review.

## Changes requiring security review

Security review is required for authentication, authorisation, tenancy,
retrieval permissions, secret storage, egress, sandboxing, local IPC, external
writes, memory policy, telemetry, updater/signing, or dependency supply chain
changes. Do not weaken an invariant to make a demonstration pass.

## Definition of done

A change is complete only when its acceptance criteria, tests, documentation,
threat-model impact, licence decision, and rollback or recovery path are clear.
