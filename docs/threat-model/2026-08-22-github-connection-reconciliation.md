# GitHub connection reconciliation threat model

- Date: 2026-08-22
- Status: architecture/security gate accepted; implementation in progress
- Related ADRs: ADR-0032, ADR-0033, ADR-0034, ADR-0035, ADR-0039
- Boundary: read-only GitHub account discovery, exact workspace grants,
  encrypted credential projections, immutable archive-at-SHA evidence and
  confidential model egress consent

## Assets and trust domains

- Canonical tenant, user, workspace and desktop-session identity.
- Stable GitHub numeric principal ID and presentation login.
- Encrypted account credentials and exact-workspace credential projections.
- Installation-scoped repository visibility, exact grants, permission
  snapshots, complete evidence generations and source classifications.
- Exact confidential-egress consent and its revocation/audit history.
- GitHub and model providers are replaceable external trust domains. Renderer,
  retrieved source and model output are untrusted. Electron main and canonical
  repositories own authority.

## Threats and required controls

| Threat                                                              | Required control and evidence                                                                                                                                                                      |
| ------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Mutable or reused GitHub login selects the wrong account            | Persist and compare the numeric GitHub principal returned by `/user`; login is display-only; reject same-login/different-principal adoption.                                                       |
| A lifecycle string grants or removes repository authority           | Central policy treats status as health; prove exact identity, scope, grant, permission, projection, installation visibility and evidence for the requested operation. `revoked` always denies.     |
| Expired/degraded connection cannot be repaired                      | Dedicated reauthorisation assertion permits the repairable states, proves same principal and scope, and rejects revoked/different-principal replacement.                                           |
| PAT to device OAuth migration creates parallel authority            | Versioned reconciliation saga stores the winning credential first, atomically records canonical/superseded profiles, repairs grants, then removes obsolete credentials.                            |
| Crash between database and credential-file updates loses authority  | Durable phase journal; every phase is idempotent; restart resumes; cleanup never precedes durable replacement.                                                                                     |
| Credential under a connection ID belongs to another GitHub user     | Verify `/user.id` before discovery, projection, permission refresh and live content; bind permission principal to canonical connection principal.                                                  |
| Missing workspace projection bypassed with account credential       | Account credential may discover only. Live content requires exact active grant and projection; reconciler may recreate it only after principal/install/permission proof.                           |
| One removed repository hides every other repository                 | Separate account health from per-grant health; discovery retains successful repositories and attaches failure to the exact affected grant.                                                         |
| Stale failure survives a successful refresh                         | Successful verified discovery records fresh account health and clears prior recoverable failure transactionally.                                                                                   |
| Private repository evidence leaves the device without exact consent | Main checks durable consent bound to scope, grant, provider profile, endpoint digest, `confidential` and policy version immediately before dispatch; absent/revoked consent filters to local-only. |
| Endpoint/profile changes replay old consent                         | Endpoint-policy digest and policy version are consent identity fields; mismatch denies and requires a new native confirmation.                                                                     |
| Renderer forges consent, scope or diagnosis                         | Scope-free IPC; main derives session scope and route identity; native confirmation; strict contracts; safe diagnostic projection only.                                                             |
| Diagnostics leak tokens, source, paths or private names             | Allowlisted safe fields and hashes; no credentials, source bodies, local paths, headers or raw provider errors; contract and snapshot tests.                                                       |
| Migration rewrites immutable evidence                               | Evidence and audit are append-only. Replacement grants reference new authority while old records remain historical; migration records provenance and hash.                                         |
| Provider revocation leaves cached evidence readable                 | Provider/install/permission loss revokes only affected current authority before retrieval; cached evidence remains historical but unavailable.                                                     |

## Abuse cases and verification

- Reauthorise a legacy login with a different numeric principal: fail closed and
  retain the original canonical connection.
- Interrupt each migration phase and restart: resume to one canonical account,
  one usable credential and repaired projections without evidence loss.
- Remove FieldRadar while Teyrin remains installed: Teyrin stays discoverable;
  only FieldRadar becomes unreadable. Re-add it and explicit Refresh repairs it.
- Change the selected model endpoint after private-review consent: old consent
  cannot authorize the new endpoint.
- Request private review without consent: no source reaches a remote provider;
  a local eligible route may continue.

## Residual risk

- A user access token can be invalidated remotely between verification and the
  next provider call. Whole-generation retry remains bounded and failures are
  recorded without committing partial evidence.
- SQLite and secret storage are coordinated by a saga rather than one physical
  transaction. The journal reduces crash inconsistency but cannot make the two
  stores atomic.
- Provider installation visibility is observed, not pushed. Until a refresh or
  bounded pre-read check, UI state can be stale; authority checks still fail
  closed at use time.
- Windows package signing remains outside this focused repair.
