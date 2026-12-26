# Epic 14 Windows visual-executor reference brief

- Upstream: `coasty-ai/open-cowork`, `fbbc6713912f28db593b2954cdf270c601f3dd5e`
- Candidate paths: `packages/executor/src/executor.ts`, `local/localExecutor.ts`, `local/windowsBridge.ts`
- Licence: MIT root; no source copied.
- Verdict: REFERENCE / possible narrow ADAPT after Sol review.

The useful mechanical shape is capture, dimensions, typed low-level action and
dispose. Windows UI Automation remains preferred; visual coordinates are a
fallback. A Teyrin adapter needs app/window and region grants, secure-window
blocking, visible control indicator, emergency stop, ActionIntent validation,
approval where required, post-action verification and typed audit events.
Required tests cover 100/125/150/200% scaling, multi-monitor offsets, changed
dimensions, out-of-bounds coordinates and cancellation.
