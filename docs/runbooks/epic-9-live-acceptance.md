# Epic 9 live Microsoft acceptance runbook

## Purpose

Use this runbook to prove the fixture-backed Microsoft read connector against a
dedicated founder tenant. It is an acceptance procedure, not a way to weaken
the connector when tenant features are unavailable.

The run must cover delegated consent, Outlook catch-up, selected OneDrive and
SharePoint evidence, incremental sync, provider-side permission loss, token
revocation, and conditional-access behaviour. A missing live check keeps Epic 9
open.

## Evidence and secret handling

- Use a unique run ID such as `E9-YYYYMMDD-HHMM` in every synthetic fixture.
- Store working evidence under `artifacts/epic-9-live/<run-id>/`; `artifacts/`
  is ignored by Git.
- Record the tested commit and installer SHA-256, UTC timestamps, public
  connection health, capability names, selected-root IDs, source IDs, provider
  request IDs, and pass/fail outcomes.
- Redact email addresses, tenant/client IDs, filenames, message bodies, document
  text, browser session details, and personal identifiers from any committed
  summary.
- Never capture or commit passwords, refresh/access tokens, authorisation codes,
  PKCE verifiers, cookies, encrypted credential envelopes, or raw Graph errors.
- Screenshots are optional local evidence. Crop or redact unrelated content and
  do not commit source-bearing screenshots.

## Prerequisites

1. Use the dedicated Teyrin tenant, not a former employer or education tenant.
2. Provision an **internal work-or-school user**. A personal Microsoft account
   represented as a B2B external `#EXT#` user is not sufficient.
3. Assign a Microsoft 365 licence that provisions Exchange Online, OneDrive,
   and SharePoint for that internal user. Confirm the user can open Outlook,
   OneDrive, SharePoint, and Microsoft 365 Admin with the work-or-school UPN.
4. Keep a separate verified administrator available for permission-loss,
   session-revocation, and recovery steps. Do not use the connector identity as
   the only tenant administrator during destructive identity tests.
5. Confirm the `Teyrin Desktop` registration is single-tenant, uses the native
   public-client loopback redirect, and has delegated permissions only:
   `User.Read`, `Mail.Read`, `Files.Read`, and separately requested
   `Sites.Read.All`. It must have no client secret or application permission.
6. Build or install the exact commit under test and record its SHA-256.
7. Prepare synthetic, non-sensitive fixtures with the run ID:
   - one Inbox message and attachment;
   - one OneDrive file;
   - one file in a dedicated SharePoint document library;
   - one object under an unselected root for a negative-scope check;
   - one SharePoint object whose access the separate administrator can revoke.
8. If Conditional Access is in scope, use a licensed test policy targeted only
   at the dedicated acceptance user and test application path. Use report-only
   mode first and keep a recovery administrator excluded from the policy.

## 1. Record the build

From a clean worktree, create the ignored local run record. If the Windows
installer already exists, supply its repository-relative path so the initializer
records its SHA-256 without printing file contents:

```powershell
pnpm epic9:run:init -- --installer apps/desktop/release/Teyrin-0.0.0-win-x64.exe
```

The initializer refuses a dirty worktree, an installer outside the repository,
an invalid run ID, or an existing run record. It creates a local `run.md`
and a versioned `acceptance-results.json` ledger containing every mandatory
live and local gate. The run record contains:

```text
Run ID:
UTC start:
Git commit:
Installer path:
Installer SHA-256:
Tenant label (redacted):
Acceptance user (redacted):
Operator:
```

The worktree must be clean and the commit must already have passed CI.

Update only the gate `status`, `completedAt`, and `evidence` fields in
`acceptance-results.json` as the run proceeds. A completed gate must use
`"status": "passed"`, an ISO-8601 UTC completion time, and one or more short,
redacted evidence references. Do not remove a gate, add a substitute gate, or
record raw source/provider data. The finalizer rejects incomplete or altered
gate sets.

## 2. Initial delegated consent

1. Open **Connections** in Teyrin.
2. Enter the public directory and application identifiers and select
   **Save Microsoft setup**. Never enter a client secret.
3. Select **Connect Microsoft 365**.
4. In the system browser, sign in with the internal acceptance user and verify
   the displayed tenant and account before consenting.
5. Confirm the initial request is delegated and limited to identity, mail, and
   files. Do not grant tenant-wide admin consent.
6. Return to Teyrin and record the public connection state, health, UPN domain
   only, connection ID, capabilities, and UTC time.

Pass when the same internal tenant/user identity returns to Teyrin as
`connected` with `identity`, `mail`, and `files`, while renderer-visible state
contains no credential field.

## 3. Incremental SharePoint consent

1. Select **Enable SharePoint** on the existing connection.
2. Verify the browser shows the same tenant and user.
3. Confirm the request adds delegated `Sites.Read.All` without replacing the
   connection identity or requesting write/application permission.
4. Record the unchanged connection ID and the resulting `sites` capability.

Pass when the capability union is present on the original connection and no
parallel identity or broader permission is created.

## 4. Select roots and run cited search

1. Open **Files** and select **Discover sources**.
2. Select only the synthetic Inbox/OneDrive roots needed for the run.
3. Identify the dedicated SharePoint site using either method:
   - paste its exact HTTPS site URL, such as
     `https://tenant.sharepoint.com/sites/project`; or
   - use keyword search when Microsoft's site index returns it.
4. Choose the resolved site, discover its document libraries, and select only
   the prepared library. Exact URL resolution uses Microsoft Graph's supported
   site-by-hostname/path operation and does not fetch the supplied URL.
5. Select **Run catch-up**.
6. Search separately for the mail, OneDrive, and SharePoint run-ID markers.
7. For each result, record the source ID, version/checksum indicator, permission
   status, title/locator after redaction, and whether **Open source** resolves to
   the authoritative Microsoft object.
8. Search for the marker stored under the unselected root.

Pass when all three selected-source markers return authoritative citations and
the unselected-root marker does not return.

The canonical product property is explicit, scope-bound site/drive selection
followed by permission-aware cited evidence. Microsoft keyword search is an
optional discovery convenience, not a guarantee Teyrin can make about the
provider's search index. When exact URL resolution is used, record that fact
and any observed keyword-index lag honestly; never record keyword discovery as
passed unless Microsoft actually returned the site.

## 5. Delta resume and duplicate suppression

1. Run catch-up again without changing fixtures and record result counts.
2. Restart Teyrin, then run catch-up again to exercise encrypted cursor resume.
3. Modify one synthetic object and add one new object with the run ID.
4. Run catch-up and search again.

Pass when unchanged runs create no duplicate source, restart resumes from the
stored cursor, the changed object advances version/checksum, and the new object
appears exactly once.

## 6. Provider-side permission loss

Use the separate administrator and the dedicated synthetic SharePoint object.
Do not revoke the only administrator or use production content.

1. Record that the object is currently returned by cited search.
2. Remove the acceptance user's provider-side access to the dedicated object or
   containing test scope.
3. Run catch-up and repeat the exact search.
4. Record the public health/result state and provider request ID if available.

Pass when the previously visible object is no longer retrievable and no cached
snippet/citation survives. Restoring access later must require a fresh provider
observation; it must not resurrect stale cached content silently.

## 7. Token/session revocation

This action signs the acceptance user out and must be performed only against
the dedicated test identity.

1. Ensure the separate administrator can recover the tenant.
2. Revoke the acceptance user's sessions or delegated grant from the Microsoft
   administration surface.
3. In Teyrin, run catch-up once; do not repeatedly retry.
4. Record the public health transition and redacted diagnostic code.

Pass when Teyrin enters `needs_reauthorisation`, performs no unbounded retry,
and exposes no token or raw provider error. Reconnect only through a new PKCE
flow.

## 8. Conditional Access

1. If licensed, enable the prepared report-only policy and inspect the test
   user's sign-in log before enforcing it.
2. Apply one bounded policy condition to the dedicated acceptance path while a
   recovery administrator remains excluded.
3. Exercise connect/reauthorise and record the Microsoft result plus Teyrin's
   safe user-facing state.
4. Remove or return the test policy to report-only after evidence is captured.

Pass when a permitted sign-in completes normally and a blocked/challenged
sign-in fails closed without consuming another user's connection or exposing
credentials. If the tenant lacks the required licence or policy capability,
record the external gate and keep Epic 9 open; do not substitute a fixture for
this live check.

## 9. Cleanup and completion record

- Disconnect the acceptance connection in Teyrin.
- Remove synthetic messages/files and test-only permissions using the system of
  record after retaining redacted hashes/IDs needed for the acceptance record.
- Remove or disable the test Conditional Access policy.
- Confirm no reusable secret exists in the evidence directory or repository.
- Run `pnpm check` and the desktop UI suite on the accepted commit.
- Set every required entry in `acceptance-results.json` to `passed` only after
  its direct evidence is recorded. A fixture result cannot satisfy a live gate.
- Finalize the ignored evidence bundle exactly once:

  ```powershell
  pnpm epic9:evidence:finalize -- --run-id E9-YYYYMMDD-HHMM
  pnpm epic9:evidence:verify -- --run-id E9-YYYYMMDD-HHMM
  ```

  Finalization permits UTF-8 `.json`, `.md`, and `.txt` evidence only; rejects
  symlinks, unsupported files, common credential shapes, email addresses, and
  UUID identifiers; re-hashes the recorded repository-local installer; and
  writes `evidence-manifest.json` with sorted per-file hashes plus one
  deterministic bundle SHA-256. Verification fails if the installer or any
  evidence file changes afterward. Keep the manifest local with the ignored
  evidence bundle.

- Add a redacted summary to `docs/epics/epic-9.md` only after every live gate
  passes and both commands succeed. Include dates, tested commit, the manifest's
  `bundleSha256`, limitations, and rollback/cleanup result. Do not commit the
  manifest or its source evidence.

Epic 9 is complete only when all live checks pass with no unresolved critical
security issue. A successful consent screen or one cited search is not enough.
