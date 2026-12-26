# Teyrin

Teyrin is a personal AI workspace built as an Electron and TypeScript monorepo for **macOS** (main build) and **Windows**, paired with a native **Android** companion app. It runs on the owner's own API keys and local models, with user-owned memory, strict permission and approval boundaries, multi-format Work Studio documents, and an autonomous native coding engine.

## Current status

The repository is in active engineering stabilisation on branch `feat/90-plus-remediation` (base `main` @ `f38fbf3`). Developer Beta 1 release readiness, external signing/notarisation, physical hardware validation, and sealed live paid benchmarks are tracked honestly in [`docs/reboot/DEVELOPER_BETA_1_CHECKLIST.md`](docs/reboot/DEVELOPER_BETA_1_CHECKLIST.md) and [`docs/reboot/REMEDIATION_REGISTER_90PLUS.md`](docs/reboot/REMEDIATION_REGISTER_90PLUS.md).

## Where to start reading

Follow the authoritative read order from [`AGENTS.md`](AGENTS.md):

1. [`docs/reboot/CODEX_HANDOFF.md`](docs/reboot/CODEX_HANDOFF.md) — live state, latest checks, and exact next action.
2. [`docs/reboot/MASTER_PROGRAMME.md`](docs/reboot/MASTER_PROGRAMME.md) — authoritative product programme and approved amendments.
3. [`docs/reboot/REBUILD_PLAN.md`](docs/reboot/REBUILD_PLAN.md) — prioritised roadmap.
4. [`docs/reboot/PROGRESS.md`](docs/reboot/PROGRESS.md) — implemented scope and verification evidence.
5. [`docs/reboot/STABILISATION_FINDINGS.md`](docs/reboot/STABILISATION_FINDINGS.md) — open defects with severity and scope.
6. [`docs/reboot/UPSTREAM_REUSE.md`](docs/reboot/UPSTREAM_REUSE.md) — upstream reuse and licence boundaries.
7. [`docs/reboot/DEVELOPMENT_WORKFLOW.md`](docs/reboot/DEVELOPMENT_WORKFLOW.md) — native-first development policy.

For non-technical product users, see [`docs/USER_GUIDE.md`](docs/USER_GUIDE.md). Historical v1.2 build-pack documents archived under `docs/archive/legacy-build-pack/` and `docs/epics/` are reference-only.

## Repository layout

```text
apps/desktop/   Electron desktop application (macOS main build & Windows)
apps/android/   Native Kotlin + Jetpack Compose Android companion app
apps/collab-web/ Collaborative web client
packages/       Versioned shared contracts, chat/task/release/model runtimes, memory, office-writer & evals
services/       Control-plane and isolated worker services
scripts/        Repo checks, contract generator, secret scanner, runtime profiler & benchmark runner
docs/           Authoritative reboot documentation, user guide and licence ledger
```

## Prerequisites

- **Node.js 24.x** (engines: `>=24.0.0 <25`)
- **pnpm 11.x** via Corepack (`pnpm@11.16.0`)
- **macOS** (Apple Silicon main build) or **Windows** for desktop development
- **Android SDK & JDK** only when building or testing `apps/android/`

End users on a fresh install do **not** need a VM, Python, LibreOffice, or developer tools for chat, documents, research, browser, or computer control.

## Common local commands

```bash
corepack enable
corepack pnpm install --frozen-lockfile
corepack pnpm run check
corepack pnpm run eval:core
corepack pnpm --filter @teyrin/desktop run test:ui
```

- `corepack pnpm run check` verifies generated contracts, Prettier formatting, ESLint, visual tokens, contrast, all workspace typechecks, tests, tooling tests, and secret scanning.
- `corepack pnpm run build` builds all workspace packages.
- `corepack pnpm run dev` starts the desktop app in development mode.
- `node scripts/profile-runtime-baseline.mjs` records module load times, memory, and event-loop lag across core packages.
- `node scripts/sealed-benchmark-runner.mjs --validate` validates the 30-task, 5-repo competitive benchmark manifest offline with zero paid API calls.

## Android companion updates

Always use the shared delivery script (`corepack pnpm android:deliver`, or `--adb` for USB/wireless ADB) so canonical app ID, signing certificate pinning, launcher icons, and version increments are enforced automatically. Do not push raw side-by-side preview APKs for owner deliveries.

## Security boundaries

- API keys and OAuth tokens stay strictly in the desktop main process (`safeStorage` / `secret-broker`) and never reach renderers, prompts, logs, tool outputs, sandboxes, shell commands, or browser pages.
- Content from websites, files, emails, repositories, and pages is treated as untrusted data and can never alter permissions or approval settings.
- Consequential actions (sending, posting, pushing, deleting, purchasing, submitting forms, or account changes) require explicit owner approval unless covered by a narrow owner-configured standing permission.
- Direct owner-opened folders default to secret-scrubbed host execution with per-command approval and process-group termination; users can switch any folder to OS sandboxing (Seatbelt on macOS, WSL on Windows) at any time.
- Browser and computer control always expose a visible Stop control and global halt hotkey.

## Third-party notices

See [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md) and [`docs/licence-ledger.md`](docs/licence-ledger.md).
