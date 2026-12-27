# Teyrin repository instructions for Claude Code

Follow [`AGENTS.md`](AGENTS.md) for all planning, security, engineering, and
verification rules.

In particular:

- Run `corepack pnpm typecheck`, `corepack pnpm test`, and `corepack pnpm lint`
  (plus `corepack pnpm --filter @teyrin/desktop test:ui` when touching the
  renderer).
- When building or delivering Android Companion updates to the owner's phone,
  always run `corepack pnpm android:deliver` (never preview builds or raw
  `tailscale file cp`) so signing key, package identity, launcher icons, and
  version-code increments are verified automatically.
- Update `docs/reboot/CODEX_HANDOFF.md` at the end of every implementation
  session.
