# Teyrin

[![License: Apache-2.0](https://img.shields.io/badge/License-Apache_2.0-2b7de9.svg)](LICENSE)
[![Latest Release](https://img.shields.io/github/v/release/TheYorkshireCoder/Teyrin?label=Release&color=1f883d)](https://github.com/TheYorkshireCoder/Teyrin/releases/latest)
[![Platform](https://img.shields.io/badge/Desktop-macOS_%26_Linux-111827.svg)](https://teyrin.app/download)
[![Google Play](https://img.shields.io/badge/Android-Google_Play-01875f.svg)](https://play.google.com/store/apps/details?id=com.teyrin.companion)

**One Apache-2.0 desktop AI workspace for documents, research, everyday administration, browser and app automation, and parallel coding teams — free with your own API keys, subscriptions, or local models.**

[Website](https://teyrin.app) · [Download (Mac & Linux)](https://teyrin.app/download) · [Connections (48 & MCP)](https://teyrin.app/connections) · [Android Companion (Google Play)](https://play.google.com/store/apps/details?id=com.teyrin.companion) · [Developers](https://teyrin.app/developers) · [Compare Alternatives](https://teyrin.app/compare) · [User Guide](docs/USER_GUIDE.md)

![Teyrin parallel coding workspace](site/img/code-dark.webp)

---

## Install in seconds

**macOS & Linux (checksum-verified installer):**

```sh
curl -fsSL https://teyrin.app/install.sh | sh
```

**macOS via Homebrew (signed & notarised by Apple):**

```sh
brew install --cask theyorkshirecoder/teyrin/teyrin
```

Prefer manual downloads? Grab the signed Apple silicon `.dmg` or Debian/Ubuntu `.deb` and Fedora/RHEL `.rpm` packages (x64 & ARM64) at **[teyrin.app/download](https://teyrin.app/download)**, and pair your phone with **[Teyrin Companion on Google Play](https://play.google.com/store/apps/details?id=com.teyrin.companion)** (iPhone app awaiting App Store review; Windows is in private beta while Microsoft Store verification completes).

---

## Why Teyrin

Most AI tools force you to split your work across a terminal coding agent, a document chat window, and separate cloud subscriptions that lock in your history. **Teyrin brings your choice of AI models, verifiable work, documents, research, everyday administration, and a quiet Chief of Staff into one encrypted desktop workspace** — synced across your computer and phone with no Teyrin account required and zero app analytics.

| Area                                             | What Teyrin ships out of the box                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Parallel verified coding teams**               | Run parallel AI coding workers in isolated Git worktrees, inspect clean diffs, run independent build/test verification, and approve exact commits before merging. Use Teyrin's native coding engine alongside Claude Code, Codex, and Gemini CLI inside the same workspace.                                                                                                                                                                                                                                                                                                                                                          |
| **Cited research, live search & visual answers** | Signed-in Claude and ChatGPT desktop accounts can use their own built-in web search alongside saved memories (with strict rules keeping health, personal names, finances and file contents out of search queries). Built-in Teyrin Cloud Search (powered by **Brave Search** with Tavily fallback) works out of the box alongside Open-Meteo weather forecasts, verified Wikimedia Commons attraction galleries, deterministic VAT/delivery quote comparisons, and readable link parsing — with zero-retention plans and strict spend caps.                                                                                          |
| **Private memory you control**                   | Quietly learns durable facts from your own messages — in 20-second batches, with an off switch, across your API keys, local models, or signed-in Claude and ChatGPT accounts. Clear facts save with **Saved · Undo**, replaced facts show **Removed · Undo**, and sensitive details (health, allergies, beliefs, finances or similar details for anyone mentioned) stay in temporary memory behind **Remember this?** until you approve. Passwords, PINs, card/bank details and ID numbers are refused everywhere. Every reply that uses memory shows an expandable **Used** pill linking straight back to the source chat and date. |
| **Documents, spreadsheets & everyday admin**     | Create and edit real Word documents (including tracked changes and comments), live-formula Excel workbooks (including auditable multi-quote comparisons that catch missing items, duplicates and edits automatically), PowerPoint decks, PDFs, email/calendar drafting, and Work Studio tables — **no Python, LibreOffice, or VM required**.                                                                                                                                                                                                                                                                                         |
| **48 Connections & custom MCP servers**          | Connect everyday work and developer tools (Microsoft 365, GitHub, GitLab, Notion, Linear, Stripe, Supabase, Cloudflare, Vercel, Sentry, Jira, Confluence, Google Workspace\* and more) with official logos, browser sign-in for hosted apps, built-in official MCP Registry search, and custom remote/local MCP servers.                                                                                                                                                                                                                                                                                                             |
| **Your daily brief, on desktop and phone**       | Review what needs attention, ask a specialist to prepare a draft and see the estimated cost before you approve. Choose your model and turn on local follow-up tracking when it helps — with clear notes when a calendar or mailbox check is off, paused, stale or unavailable.                                                                                                                                                                                                                                                                                                                                                       |
| **Any model, local or cloud**                    | Connect **Mistral AI** (including Mistral 5 Flash & Nano), DeepSeek, Anthropic, OpenAI, Google Gemini, OpenRouter, existing Claude/ChatGPT/Gemini plans, or auto-detected local models (**Ollama, LM Studio, MLX-LM, llama.cpp, Jan**). Pin favourites, search models and chats, configure worldwide **Region & Units** (unit system, country, currency display and date format synced encrypted across Mac and Android), or choose optional zero-retention plans (**Cloud Sync £7/mo**, **Plus £12/mo**, **Pro £30/mo**, or the free starter model) right inside Settings.                                                          |
| **Browser, app control & scheduled work**        | Built-in side-pane browser, Chrome extension support, desktop app control, and local scheduled automations — always paired with a visible **Stop** button, a global halt hotkey, and a guided two-step setup.                                                                                                                                                                                                                                                                                                                                                                                                                        |
| **Encrypted sync & standalone mobile chat**      | Use the **Android** or **iPhone** app on its own with standalone Cloud Chat & Cloud Search even when your computer is off, or pair over an encrypted phone link to monitor jobs, approve actions on the go, and sync memories directly between Mac and phone without needing Cloud Sync. Optional end-to-end encrypted Cloud Sync keeps chats, projects, custom skills and Region & Units preferences aligned across devices with 30-day or 365-day backups.                                                                                                                                                                         |
| **Hard security & privacy floors**               | AES-256-GCM local database encryption, OS keychain secret storage, privacy-scoped local memory (never reading untrusted web pages, files, emails, Incognito, Private Vault or Google-isolated chats, and refusing passwords, PINs, card/bank and ID numbers everywhere), Google Workspace Limited Use isolation (verified ZDR/local routes only), OS coding sandboxes (macOS Seatbelt / Linux bubblewrap / Windows WSL), undo checkpoints, and hardened **Working Without Asking** safety floors covering destructive shell, cloud, DB, force-push, and unannotated MCP calls.                                                       |

![Teyrin comparing three supplier quotes side by side](site/img/quotes-dark.webp)

---

## What works where

| Capability                                          | macOS (Apple silicon) | Linux (x64, ARM64)    | Windows (x64)                  |
| --------------------------------------------------- | --------------------- | --------------------- | ------------------------------ |
| Status                                              | Public beta           | Preview               | Private beta, Store build next |
| Documents, research, connections, automations       | Yes                   | Yes                   | Yes                            |
| Coding in local repositories, parallel coding teams | Yes                   | Yes                   | Yes                            |
| Isolated coding sandbox                             | Yes (Seatbelt)        | Yes (bubblewrap)      | With WSL                       |
| Claude Code, Codex or Gemini CLI as coding engine   | Yes                   | Yes                   | Not yet                        |
| Browser control and control of other apps           | Yes                   | Yes                   | Yes                            |
| On-device speech recognition                        | With whisper.cpp      | With whisper.cpp      | Yes                            |
| App updates                                         | Installed for you     | Notice, then download | Sent to testers                |

---

## Quick start (end users)

1. **Install Teyrin** using the terminal command, Homebrew, or a direct download from **[teyrin.app/download](https://teyrin.app/download)**.
2. **Open Teyrin** and pick how you want to start:
   - Open a project folder to code, write documents, manage everyday admin, or research a topic.
   - Try the built-in **offline quote-comparison example** (zero internet or AI needed) straight from the welcome screen.
   - Connect your own API key, an existing Claude/ChatGPT/Gemini subscription, or a local model — or open **Teyrin Plans** in the sidebar for the free starter model or optional Cloud Sync, Plus or Pro plans.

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
corepack pnpm run check                              # Contracts, formatting, lint, visual tokens, contrast, typecheck, tests & secret scan
corepack pnpm --filter @teyrin/desktop run test:ui   # Playwright desktop UI suite
corepack pnpm run eval:core                          # Core offline evaluation suite
```

---

## Repository layout

```text
apps/desktop/     Electron + React + TypeScript desktop workspace
apps/android/     Native Kotlin + Jetpack Compose Android companion
apps/ios/         Native SwiftUI iPhone companion
apps/collab-web/  Page that opens a shared project
packages/         Shared contracts, chat/task/model/release runtimes, cloud-sync, memory, office-writer & evals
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
