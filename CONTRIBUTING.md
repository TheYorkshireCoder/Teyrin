# Contributing to Teyrin

Thank you for your interest in contributing to Teyrin!

## Before you start

1. Read [`README.md`](README.md) and [`SECURITY.md`](SECURITY.md).
2. Check open issues and pull requests so work does not overlap.
3. Check [`docs/licence-ledger.md`](docs/licence-ledger.md) before adding or upgrading any dependency (prefer maintained, permissively licensed packages pinned to exact versions).

## Development standards

- Use TypeScript in strict mode.
- Keep public schemas and IPC contracts versioned.
- Write focused tests proportional to risk (unit tests for logic and an integration test for each new end-to-end path).
- Keep fresh-install UX free of mandatory developer tool dependencies (Python, LibreOffice, Docker or VMs may remain optional extras, never gates).
- Use concise imperative commit messages, optionally prefixed with the area (for example, `documents: ...` or `code: ...`).
- Run `corepack pnpm run check` before opening a pull request. Run `corepack pnpm --filter @teyrin/desktop run test:ui` as well when touching the renderer.

## Changes requiring extra security review

Any change touching authentication, authorisation, secret storage, data egress, sandboxing, local IPC, external writes, memory policy, telemetry, updates/signing or third-party dependencies requires careful security review. Never weaken an existing boundary to make a test or demo pass.

## Licence

By contributing, you agree that your contributions will be licensed under the [Apache License, Version 2.0](LICENSE).
