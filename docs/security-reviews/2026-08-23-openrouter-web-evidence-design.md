# OpenRouter public web evidence - internal design review

Date: 2026-08-23
Model gate: Sol-required
Status: internal tool-assisted review completed; independent sign-off pending
Scan: `79f27bac-a370-4e08-9052-6aacb90e3c27`
Snapshot: `codex-security-snapshot/v1:sha256:083840bcbc4511858545ecf826bb889e13d0809f95481ff0cbee87a31dcbbabc`
Final diff scan: `4d51f636-b70c-438a-aab7-0e1ae8e93436`

## Scope and result

The internal review covered all seven files in the initial boundary patch:
provider contract, fixed endpoint adapter, credential reuse, main-owned model
selection, renderer projection and exact outbound-request tests. The scan
reported no candidate findings. This evidence is useful but is not an
independent repository review or permission to merge.

The final internal diff scan covered all ten changed implementation and test
files after review integration was complete. It recorded ten reviewed surfaces,
no candidate findings and no reportable findings. `corepack pnpm check`, all 39
desktop Playwright tests, the Windows NSIS build and packaged ASAR inspection
also passed. This remains internal evidence rather than independent sign-off.

## Controls required by the review

- Credentials remain in Electron main and enter only the HTTPS authorization
  header.
- The endpoint is fixed, redirects are rejected, and timeout, response bytes,
  result count and output tokens are bounded.
- Outbound model content is a fixed Teyrin instruction plus the exact
  main-prepared typed query.
- Repository, workspace, connector and memory evidence never enters the public
  search request.
- URLs pass canonical public citation validation.
- Search output stays lower-trust and cannot replace repository anchors or
  alter policy, permissions, memory or action authority.

## Residual risks

- OpenRouter model and search-tool charges are external. Local bounds reduce
  but cannot guarantee the final provider charge.
- Lexical classification cannot detect every secret a person may paste.
- Search availability and citation quality are external; degradation must be
  visible.
- The local config-preflight helper could not start because the desktop command
  runner failed during setup refresh. Native scan inventory and semantic review
  completed and recorded the warning.
- Independent review remains required before merge.
