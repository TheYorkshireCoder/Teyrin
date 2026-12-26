# Before: split GitHub authority

```mermaid
flowchart LR
  UI[Connector Store] -->|status == connected| DR[Discovery runtime]
  UI -->|status == connected| RV[Review eligibility]
  DR --> L[Mutable login selection]
  L --> AC[Account credential]
  AC --> GH[GitHub installations]
  G[Exact workspace grant] --> WP[Workspace projection]
  WP -. created only at grant time .-> GH
  H[One account health row] --> DR
  H --> G
  E[Confidential evidence] -->|classification eligible| MP[Remote model]
```
