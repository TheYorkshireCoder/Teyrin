# ADR-0051: Bounded current state projections and explicit retention lifecycle

- Status: accepted for the founder-approved local R3 implementation
- Date: 2026-10-07
- Owners: Teyrin maintainers
- Related package: audit remediation R3 (Findings F03, F17)
- Extends: ADR-0007, ADR-0011, ADR-0047, ADR-0050

## Context

Prior LocalState and WorkspaceCatalogue implementations scanned historical
encrypted rows sequentially to discover present state. For high-churn resources,
locating the active record required decrypting $O(\text{history})$ ciphertexts.
Furthermore, allocating the next monotonic sequence number in LocalState required
reading all past rows.

Regarding data retention (F17), the desktop previously materialized unmanaged
plaintext previews under `artifact-previews` on opening an artifact without a
bounded deletion or retention policy. User deletion of conversations or forgetting
of memories also lacked truthful user-facing explanation of the underlying cryptographic
audit preservation invariants.

R3 remedies F03 and F17 under the approved R3 review packet (revision 4) while
strictly preserving audit immutability, tenant/principal isolation, and zero
live-profile automated migration.

## Decision

### 1. Bounded LocalState V2 Architecture

LocalState introduces five V2 SQLite structures alongside unmodified V1 tables:

- `local_state_resource_authority_v2`: keyed by `(table_name, scope_key, resource_key)`,
  storing plaintext mode (`legacy_v1` or `current_v2`), policy version, source sequence,
  current revision, payload hash, and an HMAC computed over all fields using the profile key.
- `local_state_current_rows_v2`: keyed by resource tuple, containing one domain-separated
  AEAD encrypted current projection and revision.
- `local_state_history_heads_v2`: keyed by resource tuple, storing latest sequence and
  terminal digest for history projection tables.
- `local_state_current_receipts_v2`: bounded idempotency receipts (maximum 256 per resource,
  30-day TTL).
- `local_state_migration_jobs_v2`: transactional recovery journal.

Operations are bounded:

- `latestHistory<T>`: indexed `LIMIT 1` descending query decrypting at most 1 row ($O(1)$).
- `tailHistory<T>(limit)`: indexed bounded query for bounded windows (e.g. latest 32 review runs).
- Transactional `appendHistory<T>`: reads only the indexed maximum sequence while
  holding an immediate writer lock, eliminating full-history scans.
- `readCurrent<T>` and `replaceCurrent<T>`: read and write single current rows for resources
  governed by the explicit policy matrix in `@teyrin/local-state/policy-matrix`.

### 2. Closed Principal State V2 and Cross-Owner Fallback

`WorkspaceCatalogueRepository` introduces `principal_state_authority_v2`,
`principal_state_current_v2`, and `principal_state_migration_jobs_v2`.

- `readPrincipalStateResult<T>` returns a closed algebraic result:
  `{ status: "absent" } | { status: "present"; value; revision; updatedAt }`.
- Any cutover mismatch or corrupted current state fails closed (throws), never
  falling back to LocalState or returning `absent`.
- Cross-owner fallback from principal state to LocalState (`memory.snapshot` and
  `founder.preferences`) occurs strictly when the principal result is `absent`.
  Once seeded or marked in principal state, LocalState fallback is permanently closed.
- Seeding covers all four principal preferences: `memory`, `appearance`, `web-research`,
  and `automatic-memory`.

### 3. Direct $O(1)$ Public Evidence Receipts

`PublicEvidenceReceiptStoreV1.verifiedSourcesForParent` computes the deterministic
receipt run ID (`receiptRunIdFor(...)`) and checks the current index before reading
only that single 3-event chain, reducing present-state lookup from $O(\text{receipts})$
to $O(1)$.

### 4. Artifact Open and Export Lifecycle ("Save and open")

The automatic unmanaged materialization of disk files in `artifact-previews` is eliminated:

- Opening an artifact becomes **Save and open**: the user selects a destination via
  the native Save file dialog.
- Destination paths resolving inside the reserved `artifact-previews` directory are rejected.
- Verified artifact bytes are written to the user-chosen export path and opened via `shell.openPath`
  only after the write succeeds.
- If the dialog is cancelled, nothing is written or opened.

### 5. Truthful Retention Copy

User interfaces and confirmation dialogs reflect exact retention behavior:

- Memory Forget: explains retrieval suppression while encrypted history remains for accountability.
- Conversation Removal: relabeled from "Delete chat" to "Remove conversation from view",
  explaining that active work settles, continuation is tombstoned, and encrypted
  audit history remains preserved.
- Hard erasure remains unavailable in R3.

## Consequences

- Database operations for present state and sequence allocation operate in $O(1)$ time.
- No unmanaged plaintext preview files are written to disk.
- User-facing actions accurately reflect storage and audit invariants.
- Live founder profiles remain on legacy structures until explicitly authorized; all V2
  tests operate on disposable temporary profiles.
