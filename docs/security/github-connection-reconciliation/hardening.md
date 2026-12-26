# GitHub connection reconciliation hardening proposal

## Outcome

Select **GCR-001: canonical principal reconciliation and exact egress
consent**. It corrects the missing trust boundary rather than making lifecycle
labels agree by convention.

## Options

| Option                                               | Security                                                                                   | Recovery                                 | Complexity       | Decision |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------------ | ---------------------------------------- | ---------------- | -------- |
| GCR-001 canonical principal + durable reconciliation | Stable identity, exact proof per operation, restart-safe repair, exact confidential egress | Repairs installed state and future drift | Highest          | Selected |
| GCR-002 status compatibility patches                 | Leaves mutable identity and duplicate/projection defects                                   | Partial and fragile                      | Low              | Rejected |
| GCR-003 reset and reconnect                          | No structural improvement; history loss                                                    | Manual only                              | Medium user cost | Rejected |

## Selected security properties

1. A GitHub login never identifies authority; numeric provider principal does.
2. A health label never substitutes for identity, scope, grant, permission,
   projection, installation or evidence proof.
3. Reauthorisation cannot cross tenant/user or provider principal.
4. A crash cannot remove the only usable credential before replacement state is
   durable.
5. One repository's failure cannot hide or revoke unrelated repository access.
6. Confidential evidence cannot reach a remote endpoint without exact,
   revocable, digest-bound consent.
7. Renderer and model never receive credentials or invent canonical scope.

## Verification strategy

Contract and repository tests prove strict schemas and append-only transitions.
Connector tests prove principal binding, reauthorisation and installation
pagination. Runtime tests prove startup/refresh/pre-read projection repair and
partial failure isolation. Routing tests prove exact consent and local-only
fallback. Playwright, Windows package/ASAR inspection and the installed founder
smoke prove the shipped vertical.
