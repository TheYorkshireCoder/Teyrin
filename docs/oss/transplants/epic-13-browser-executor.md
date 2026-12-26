# Epic 13 browser-executor reference brief

- Upstream: `coasty-ai/open-cowork`, `fbbc6713912f28db593b2954cdf270c601f3dd5e`
- Candidate path: `packages/executor/src/browser.ts`
- Licence: MIT root; no source copied.
- Verdict: REFERENCE only.

Teyrin keeps the hierarchy: structured API, DOM/semantic locator,
accessibility, then visual-coordinate fallback. Any future adapter must reject
raw code, validate URLs and targets, bind a browser/window grant, enforce
deadline/cancellation and emit canonical task/action audit events. Test
redirects, private targets, stale dimensions, cancellation and no action
outside the granted page.
