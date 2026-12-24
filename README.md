# Teyrin

**Apache-2.0 desktop AI workspace for documents, research and code.**

[![License: Apache-2.0](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](LICENSE)
[![Website](https://img.shields.io/badge/website-teyrin.app-0e6585)](https://teyrin.app)
[![Download](https://img.shields.io/badge/download-0.10.1-1686ad)](https://teyrin.app/download)

Teyrin brings native Office documents, cited web research, browser and background Mac app control, parallel verified coding teams, smart model routing, scheduled automations and encrypted mobile companions into one calm desktop application for **macOS** (Apple silicon public beta), **Linux** (Preview) and **Windows** (private beta).

Use your own API keys, supported subscriptions or local models — **no Teyrin account required, AES-256 local encryption, and zero telemetry**.

![Teyrin desktop workspace comparing three supplier quotes](site/img/quotes-dark.webp)

---

## Why Teyrin

- **Parallel AI teams with independent checking:** Stay in one calm conversation. Simple jobs stay fast on a single agent; complex work fans out across parallel specialist workers with live milestones, mid-run steering, isolated Git worktrees and independent verification before merge.
- **Smart Auto routing & clear cost disclosure:** Switch between five presets (`Auto Economy`, `Auto Balanced`, `Auto Maximum`, `Auto Local only` and `Manual lock`) or assign Custom specialist roles. Every reply shows why that model ran, how long it took and known spend in GBP or USD.
- **Native Office Work Studio (zero setup):** Generate editable Word (`.docx`), Excel (`.xlsx` with live formulas) and PowerPoint (`.pptx` with charts) files plus PDF, CSV, XML and Markdown on a fresh install — with scanned-PDF text recognition and pre-share quality checks. No Python, LibreOffice or VM needed.
- **Auto-detected local AI & Local-only Incognito:** Automatically discovers **Ollama**, **LM Studio**, **MLX-LM**, **llama.cpp** and **Jan**. Keep sensitive chats strictly on-device with Local-only Incognito and temporary-memory previews backed by AES-256 encryption.
- **Browser & background Mac app control with Stop bar:** Operate Teyrin’s isolated browser pane, your own Chrome tab via the companion extension, or background Mac applications. A visible Stop pill and global halt shortcut stay ready at all times.
- **Hard approval floor & secret redaction:** Purchases, payments and data deletion always ask individually. Detected passwords, tokens and private keys are blocked from cloud models.
- **Encrypted mobile companion (Android & iPhone):** Pair free over Teyrin’s open-source end-to-end encrypted phone link ([`services/phone-link`](services/phone-link)) — no VPN or tunnel setup required.

---

## Download

Get the latest signed and Apple-notarised macOS release and Linux preview packages at **[teyrin.app/download](https://teyrin.app/download)** (with published SHA-256 checksums), or browse [GitHub Releases](https://github.com/TheYorkshireCoder/Teyrin/releases).

For your phone, **[Teyrin for Android is live on Google Play](https://play.google.com/store/apps/details?id=com.teyrin.companion)** (Android 8.0+). The iPhone app is awaiting Apple App Store review.

Read more on [teyrin.app](https://teyrin.app): [Features](https://teyrin.app/features) · [Open Source](https://teyrin.app/open-source) · [Security](https://teyrin.app/security) · [Models](https://teyrin.app/models) · [Comparisons](https://teyrin.app/compare).

---

## Repository layout

```text
apps/desktop/          Electron + TypeScript desktop app (macOS, Windows, Linux)
apps/android/          Native Kotlin + Jetpack Compose Android companion
apps/ios/              Native Swift + SwiftUI iPhone & iPad companion
apps/collab-web/       Collaborative web client
packages/              Shared contracts, chat/task/release/model runtimes, memory & office-writer
services/phone-link/   Open-source end-to-end encrypted phone-link relay (Cloudflare Worker)
services/document-worker/ Optional isolated document helper
services/collab-relay/ Collaborative relay service
site/                  Static zero-JS website deployed at teyrin.app
scripts/               Checks, contract generator, secret scanner & packaging tools
docs/                  User guide, privacy policy, phone-link, release guides & licence ledger
```

> **Note:** Only the optional commercial hosted billing server and internal company operations live in a separate private repository. Every desktop feature, mobile app, local model integration and the encrypted phone-link relay are open source right here under Apache-2.0.

---

## Development

### Prerequisites

- **Node.js 24.x** (`>=24.0.0 <25`)
- **pnpm 11.x** via Corepack (`pnpm@11.16.0`)
- **Android SDK & JDK 21** only for `apps/android/`
- **Xcode** on macOS only for `apps/ios/`

End users installing Teyrin do **not** need Python, LibreOffice, Docker, a VM or developer tools.

### Commands

```bash
corepack enable
corepack pnpm install --frozen-lockfile
corepack pnpm run check
corepack pnpm run dev
corepack pnpm --filter @teyrin/desktop run test:ui
```

`corepack pnpm run check` verifies generated contracts, Prettier formatting, ESLint, visual tokens, contrast, all workspace typechecks, unit/integration tests, tooling tests and secret scanning.

---

## Security & privacy

- API keys and OAuth tokens stay encrypted in the operating system’s credential store and never enter renderer views, model prompts, logs, shell commands, sandboxes or web pages.
- Content from websites, emails, files and repositories is treated strictly as untrusted data and can never alter permissions or approval settings.
- Purchases, payments and deleting data always require explicit approval.
- Direct owner-opened folders default to secret-scrubbed host execution with per-command approval and full process-tree termination; switch any folder to OS sandboxing (macOS Seatbelt / Windows WSL) at any time.
- Please report security vulnerabilities privately — see [`SECURITY.md`](SECURITY.md).

---

## Contributing & licence

Contributions are welcome — see [`CONTRIBUTING.md`](CONTRIBUTING.md) and [`CODE_OF_CONDUCT.md`](CODE_OF_CONDUCT.md).

Licensed under the [Apache License, Version 2.0](LICENSE). See [`NOTICE`](NOTICE), [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md) and [`docs/licence-ledger.md`](docs/licence-ledger.md).
