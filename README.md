# Teyrin

**The Apache-2.0 desktop AI workspace for specialist documents, research, browser and computer automation, and parallel coding teams — free with your own API keys, subscriptions, or local models.**

[Website](https://teyrin.app) · [Download (Mac & Linux)](https://teyrin.app/download) · [Android Companion (Google Play)](https://play.google.com/store/apps/details?id=com.teyrin.companion) · [Developer Showcase](https://teyrin.app/developers) · [Compare Alternatives](https://teyrin.app/compare) · [User Guide](docs/USER_GUIDE.md)

![Teyrin comparing three supplier quotes side by side](site/img/quotes-dark.webp)

---

## Why Teyrin

Most open-source AI tools force you to choose between a developer terminal agent, a document chat wrapper, or a cloud subscription that locks in your history. **Teyrin puts everything under one roof on your own computer**, encrypted locally, with no account required and zero app analytics.

| Area                                          | What Teyrin ships out of the box                                                                                                                                                                                                                                                                                                                   |
| --------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Specialist Office & industry deliverables** | Word tracked changes with redline comments, auditable multi-quote comparisons with live-recalculating Excel formulas, priced invoices & bills of quantities, Microsoft Project XML & Primavera P6 XER schedules with critical path, PDF/DXF drawing measurements, and Work Studio live table editing — **no Python, LibreOffice, or VM required**. |
| **Parallel verified coding teams**            | Run parallel AI coding workers in isolated Git worktrees, review diffs, verify builds and tests independently, and approve exact commits before merging. Use Teyrin's native coding engine or Claude Code, Codex, and Gemini CLI inside the same workspace.                                                                                        |
| **Any model, local or cloud**                 | Connect **Mistral AI**, Anthropic, OpenAI, Google Gemini, DeepSeek, OpenRouter, existing Claude/ChatGPT/Gemini plans, or local models via **Ollama / LM Studio** — plus optional zero-retention hosted plans (Plus £12/mo, Pro £30/mo, or the free starter model) directly inside **Settings → Plans & Usage**.                                    |
| **Browser & computer control**                | Built-in side-pane browser, Chrome extension support, and desktop app control — always paired with a visible **Stop** bar, a global halt hotkey, and an optional two-step onboarding walkthrough.                                                                                                                                                  |
| **Encrypted phone companion**                 | Pair your **Android** (live on Google Play) or **iPhone** app over an end-to-end encrypted link to chat, monitor jobs, and approve sensitive actions away from your desk.                                                                                                                                                                          |
| **Hard security & privacy floors**            | AES-256-GCM local database encryption, OS keychain secret storage, Local-only Incognito mode, OS-level coding sandboxes (macOS Seatbelt / Windows WSL), undo checkpoints, and hard approval rules — payments and deleting your data always ask.                                                                                                    |

![Teyrin parallel coding workspace](site/img/code-dark.webp)

---

## Quick start (end users)

1. **Download Teyrin:**
   - **macOS (Apple silicon, signed & notarised by Apple):** [Download from teyrin.app/download](https://teyrin.app/download)
   - **Linux (Preview — Debian/Ubuntu `.deb` & Fedora/RHEL `.rpm` for x64 and ARM64):** [Download from teyrin.app/download#linux](https://teyrin.app/download#linux)
   - **Windows:** Private beta on request while Microsoft Store verification completes.
   - **Android Companion:** [Google Play](https://play.google.com/store/apps/details?id=com.teyrin.companion)
2. **Open Teyrin** and pick how you want to start:
   - Try the built-in **offline quote-comparison example** (zero internet or AI needed), or download the [3-quote sample pack](https://teyrin.app/download#samples).
   - Connect your own API key (Mistral AI, DeepSeek, Anthropic, OpenAI, Gemini, OpenRouter), an existing subscription, or a local model.
   - Or open **Teyrin Plans** in the sidebar to try the free starter model or optional Plus/Pro plans with zero data retention.

No Teyrin account is required, and nothing leaves your computer unless you connect a cloud model or service. See [Privacy Policy](docs/PRIVACY.md) and [Security](SECURITY.md).

---

## Building from source (developers)

### Prerequisites

- **Node.js 24.x** (`>=24.0.0 <25`)
- **pnpm 11.x** via Corepack (`pnpm@11.16.0`)
- **macOS**, **Linux**, or **Windows** for desktop development
- **Android SDK & JDK** only if building `apps/android/`

```bash
corepack enable
corepack pnpm install --frozen-lockfile
corepack pnpm run dev
```

### Verification commands

```bash
corepack pnpm run check          # Contracts, formatting, lint, visual tokens, contrast, typecheck, tests & secret scan
corepack pnpm --filter @teyrin/desktop run test:ui   # Playwright desktop UI suite
corepack pnpm run eval:core      # Core offline evaluation suite
```

---

## Repository layout

```text
apps/desktop/     Electron + React + TypeScript desktop workspace
apps/android/     Native Kotlin + Jetpack Compose Android companion
apps/ios/         Native SwiftUI iPhone companion
apps/collab-web/  Collaborative web client
packages/         Shared contracts, chat/task/model/release runtimes, memory, office-writer & evals
services/         Collab relay, isolated document worker, and encrypted phone-link relay
site/             Static website source (https://teyrin.app)
docs/             User guide, privacy policy, release guides and third-party licence ledger
```

---

## Security & licence

- **Licence:** [Apache-2.0](LICENSE) — every desktop feature and the phone companion stay free under Apache-2.0.
- **Security policy:** [SECURITY.md](SECURITY.md)
- **Privacy policy:** [docs/PRIVACY.md](docs/PRIVACY.md)
- **Third-party notices:** [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) and [docs/licence-ledger.md](docs/licence-ledger.md)
- **Contact:** [hello@teyrin.app](mailto:hello@teyrin.app)

### Install from the terminal

**macOS (Homebrew):**
```bash
brew install --cask theyorkshirecoder/teyrin/teyrin
```

**Linux & macOS (SHA-256 verified script — [view script](https://teyrin.app/install.sh)):**
```bash
curl -fsSL https://teyrin.app/install.sh | sh
```
