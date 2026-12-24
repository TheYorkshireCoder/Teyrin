# Security policy

## Reporting a vulnerability

Do **not** disclose vulnerabilities in public issues, pull requests, screenshots or discussions.

Please report security issues privately using either:

- **GitHub Private Vulnerability Reporting:** [Open a private advisory](https://github.com/TheYorkshireCoder/Teyrin/security/advisories/new)
- **Email:** **hello@teyrin.app**

Include the affected version or commit, impact, reproduction steps and only the minimum proof-of-concept needed. Please do not access data that does not belong to you.

## Core security boundaries

- API keys and OAuth tokens stay strictly in the desktop main process (`safeStorage` / `secret-broker`) and never reach renderers, prompts, logs, tool results, sandboxes, shell commands or web pages.
- Content from websites, emails, files and repositories is treated as untrusted data and can never alter permissions or approval settings.
- Consequential actions (sending, posting, pushing, deleting, purchasing, submitting forms or account changes) require explicit approval unless covered by a narrow desktop-configured standing permission. Purchases, payments and deleting data always ask.
- Shell commands are confined to granted folders with secret-scrubbed environments and full process-group termination, with OS sandboxing (macOS Seatbelt / Windows WSL) available at any time.
- Browser and computer control always display a visible Stop button and support a global halt shortcut.

## Supported versions

The latest published release on `main` receives security fixes.
