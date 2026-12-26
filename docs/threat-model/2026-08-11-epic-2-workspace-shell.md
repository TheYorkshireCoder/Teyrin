# Epic 2 workspace-shell threat-model assessment

## Assessment

Epic 2 is a renderer-only, read-only prototype. It introduces presentation
state, keyboard navigation, a local static server used only by Playwright, and
a screenshot baseline. It introduces no production listener, IPC channel,
credential, connector, user content, model call, persistence, or external
action.

## Verified boundary

The existing Electron boundary remains unchanged: the renderer is sandboxed,
context-isolated, and has no Node integration or preload bridge. The workspace
shell displays only fixed mock data and cannot cause a consequential write.

## Verification and release gate

`pnpm check` verifies strict TypeScript, linting, unit checks, and secret
scanning. The desktop Playwright suite verifies the accessible route keyboard
interaction and the 1280 by 800 visual baseline. Any later change that adds
real evidence retrieval, model execution, persistence, or approval execution
requires a dedicated security review before implementation.
