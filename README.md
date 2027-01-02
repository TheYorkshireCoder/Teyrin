# Teyrin

[![License: Apache-2.0](https://img.shields.io/badge/License-Apache_2.0-2b7de9.svg)](LICENSE)
[![Latest Release](https://img.shields.io/github/v/release/TheYorkshireCoder/Teyrin?label=Release&color=1f883d)](https://github.com/TheYorkshireCoder/Teyrin/releases/latest)
[![Platform](https://img.shields.io/badge/Desktop-macOS_%26_Linux-111827.svg)](https://teyrin.app/download)
[![Google Play](https://img.shields.io/badge/Android-Google_Play-01875f.svg)](https://play.google.com/store/apps/details?id=com.teyrin.companion)

**One open-source AI workspace for chat, documents, research, everyday admin and coding teams, on your computer and your phone. Free with your own API keys, a Claude, ChatGPT or Gemini plan, or local models.**

[Website](https://teyrin.app) · [Download (Mac & Linux)](https://teyrin.app/download) · [Connections (50 & MCP)](https://teyrin.app/connections) · [Android Companion (Google Play)](https://play.google.com/store/apps/details?id=com.teyrin.companion) · [Developers](https://teyrin.app/developers) · [Compare Alternatives](https://teyrin.app/compare) · [User Guide](docs/USER_GUIDE.md)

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

## What it does

|                                 |                                                                                                                                                                                                                                                                                 |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Chat with real answers**      | Charts, maps, attributed everyday photos, calculators, weather, diagrams, product cards and live Plan checklists across Desktop, Android and iPhone, with links to sources. Edit or ask again without losing the old version.                                                   |
| **Memory & continuity**         | Learns everyday facts across every chat and project, with Undo. New chats in a project recognise recent project reviews and documents, and you can download a full portable Markdown + JSON backup anytime. Passwords, bank details and ID numbers are never saved.             |
| **Any model**                   | Claude, ChatGPT, Gemini, DeepSeek, Mistral, OpenRouter, custom endpoints, and local models from Ollama, LM Studio, MLX-LM, llama.cpp and Jan. Auto picks one, and each reply shows the model and the cost. Free models have their own section.                                  |
| **Publication documents**       | Executive PDFs (dark hero covers, card grids, allocation bars, layered architecture diagrams, numbered roadmaps, code panels, status pills and target lines), editable Word (tracked changes, comments), Excel (live formulas) and PowerPoint — no Python or LibreOffice.       |
| **Coding teams**                | Agents work in parallel Git worktrees with lossless state tracking across long sessions, a separate checker runs your tests, and you approve the exact commit. Works with Claude Code, Codex and Gemini CLI on Mac and Linux.                                                   |
| **Browser and app control**     | Uses its own browser, your Chrome, and apps on Mac, Windows and Linux. A Stop button is always on screen.                                                                                                                                                                       |
| **50 connections and MCP**      | Microsoft 365, GitHub, Notion, Linear, Stripe, Mailchimp, Xero, Jira and more, plus the official MCP Registry and your own servers. Google Workspace\* is waiting for Google's review.                                                                                          |
| **Proactive ops & playbooks**   | Quiet Chief of Staff daily brief, client follow-up ledger, plain-English standing rules, marketing/sales/operations specialists, and approval-gated self-learning `SKILL.md` playbooks with full diff previews. Jobs run every 1 to 12 hours, daily or weekly, with spend caps. |
| **Pictures, voice and sharing** | Create and edit pictures, talk hands-free, share a project by link, and import chats from ChatGPT or Claude.                                                                                                                                                                    |
| **Phone app**                   | Android works on its own or paired with your computer over an encrypted link, free. iPhone is waiting for App Store review.                                                                                                                                                     |
| **Syncing (paid plans)**        | Chats, projects, memories, skills and AI model keys follow you to your other computers and phones, locked with a key Teyrin doesn't hold. Connected apps work on your other computers too, and on your phone while your computer is off.                                        |
| **Private and careful**         | AES-256 encryption on your computer, keys in the system keychain, Incognito and a Private Vault, no analytics. Payments, purchases and deleting data always ask.                                                                                                                |

\* Until then, Gmail, Drive and Calendar work with your own Google OAuth app or as a registered tester.

The apps are free. Optional plans on the website are Cloud Sync £7, Plus £12 and Pro £30 a month, including VAT. See [pricing](https://teyrin.app/pricing).

![Teyrin comparing three supplier quotes side by side](site/img/quotes-dark.webp)

---

## What works where

| Capability                                          | macOS (Apple silicon) | Linux (x64, ARM64)    | Windows (x64)                  |
| --------------------------------------------------- | --------------------- | --------------------- | ------------------------------ |
| Status                                              | Public beta           | Public beta           | Private beta, Store build next |
| Documents, research, connections, automations       | Yes                   | Yes                   | Yes                            |
| Coding in local repositories, parallel coding teams | Yes                   | Yes                   | Yes                            |
| Isolated coding sandbox                             | Yes (Seatbelt)        | Yes (bubblewrap)      | With WSL                       |
| Claude Code, Codex or Gemini CLI as coding engine   | Yes                   | Yes                   | Not yet                        |
| Browser control and control of other apps           | Yes                   | Yes                   | Yes                            |
| On-device speech recognition                        | With whisper.cpp      | With whisper.cpp      | Yes                            |
| App updates                                         | Installed for you     | Notice, then download | Sent to testers                |

Linux has had the coding sandbox, outside coding engines, app control and speech recognition since 0.10.5. It is tested on Ubuntu 24.04 ARM64 with GNOME; the Fedora and Intel/AMD packages are checked for clean installing and removing. Older changelog entries describe what was missing on their date, not today.

---

## Quick start (end users)

1. **Install Teyrin** using the terminal command, Homebrew, or a direct download from **[teyrin.app/download](https://teyrin.app/download)**.
2. **Open Teyrin** and pick how you want to start:
   - Open a project folder to code, write documents, manage everyday admin, or research a topic.
   - Try the built-in **offline quote-comparison example** (zero internet or AI needed) straight from the welcome screen.
   - Connect your own API key, an existing Claude/ChatGPT/Gemini subscription, or a local model — or open **Teyrin Plans** in the sidebar for the free starter model or optional Cloud Sync, Plus or Pro plans.

No Teyrin account is required, and nothing leaves your computer unless you connect a cloud model or service, or choose a plan that syncs. See [Privacy Policy](docs/PRIVACY.md) and [Security](SECURITY.md).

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
