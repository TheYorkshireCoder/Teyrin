# Epic 10A scheduler reference brief

- Upstream: `OpenCoworkAI/open-cowork`, `ec5bd270861fd4531bda44554766b8b5bd009242`
- Candidate paths: `src/main/schedule/scheduled-task-manager.ts`, `src/main/schedule/scheduled-task-store.ts`
- Licence: MIT root; no source copied.
- Verdict: REFERENCE only.

Potential commodity ideas are schedule CRUD, enable/disable, run-now, overlap
guards and lifecycle handling. Teyrin must independently implement IANA
timezones, DST, missed-run behaviour, deterministic idempotency, paired-device
availability, workspace/provider/source/privacy/budget scope and an explicit
read-only allow-list. Every run enters the canonical task runtime; it may not
use an upstream run/store schema. Re-audit security, dependencies and exact
source provenance before any adaptation.
