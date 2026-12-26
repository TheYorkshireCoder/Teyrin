# Epic 1 desktop shell threat-model update

## Assets and boundary

The Electron process and packaged renderer are the only assets introduced in
this epic. The renderer is treated as untrusted. No credentials, user files,
task state, source content, model access, or local capabilities are present.

## Threats and controls

| Threat                               | Control                                                                 | Verification                    |
| ------------------------------------ | ----------------------------------------------------------------------- | ------------------------------- |
| Renderer gains Node or host access   | `sandbox`, `contextIsolation`, and `nodeIntegration: false`             | Static review of `main.ts`      |
| Untrusted navigation or popup        | Deny all new windows; only open HTTPS URLs externally; block navigation | Shell review                    |
| Script/content injection             | Local bundled assets and restrictive CSP                                | Vite build and CSP review       |
| Unsigned artifact treated as trusted | Package workflow labels outputs as development artifacts                | Signing required before release |

## Release gate

No production distribution, auto-update, local bridge, or privileged IPC is
permitted from this baseline. Those changes require a dedicated review.
