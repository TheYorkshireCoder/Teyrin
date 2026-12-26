# After: canonical principal and proof-per-operation

```mermaid
flowchart LR
  UI[Connector Store safe view] --> R[Main-owned reconciler]
  R --> P[Stable GitHub numeric principal]
  P --> AC[Verified account credential]
  AC --> GH[GitHub App installations]
  GH --> D[Installation-scoped discovery]
  P --> G[Exact workspace grant]
  G --> PM[Current permission]
  PM --> WP[Exact workspace projection]
  WP --> S[Archive-at-SHA snapshot]
  S --> E[Immutable classified evidence]
  AH[Account discovery health] --> UI
  RH[Per-grant read/sync health] --> UI
  E --> C{Exact confidential egress consent?}
  C -->|yes: grant + profile + endpoint digest| MP[Eligible remote model]
  C -->|no| LM[Local-only route]
  J[Restart-safe reconciliation journal] --> R
```
