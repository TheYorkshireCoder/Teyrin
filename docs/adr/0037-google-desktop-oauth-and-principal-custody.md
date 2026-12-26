# ADR-0037: Google desktop OAuth and principal credential custody

- Status: accepted for Epic 11C live activation
- Date: 2026-08-21
- Owners: Teyrin maintainers
- Related ADRs: ADR-0010, ADR-0033, ADR-0036
- Security review: Sol architecture/security gate completed before implementation

## Context

ADR-0036 approved a public-client Google Workspace adapter with fixed read-only
scopes, exact workspace grants and no client secret. The foundation adapter was
deliberately not registered in Electron main while the Google Cloud app did not
exist. A Desktop OAuth client now exists, so activation makes refresh-token
custody, workspace switching and revocation reachable product boundaries.

The foundation repository kept account projections beside workspace grants.
That was sufficient for isolated adapter tests but would duplicate one Google
account across workspaces and make account revocation workspace-local. Live
activation must correct that boundary rather than exposing it through UI.

## Decision

Google uses one Electron-main-owned OAuth 2.0 public-client flow:

- the source-controlled public client ID has no secret and may be overridden by
  `TEYRIN_GOOGLE_CLIENT_ID` for forks and test builds;
- authorisation uses PKCE S256, a random state, an ephemeral exact
  `127.0.0.1` loopback port and an HTTPS Google Accounts origin;
- requested authority is fixed to `openid`, `email`, `profile`,
  `drive.readonly`, `gmail.readonly` and `calendar.readonly`;
- returned identity and granted scopes are validated before any credential is
  committed; provider write, contact and arbitrary scopes fail closed;
- refresh credentials are encrypted with Electron `safeStorage`, never cross
  preload/renderer/model/sandbox boundaries and are never logged.

Account connection state and its authoritative encrypted refresh credential are
principal-owned. Workspace grants, encrypted credential projections, evidence
generations and source locators remain exact-workspace. Resource discovery may
use the principal credential only to present bounded choices. Sync and source
opening require an active exact grant and a credential copy sealed to that
workspace and grant. A workspace without a grant therefore has no decryptable
credential usable for retrieval.

The Google adapter receives separate principal-discovery and
workspace-retrieval token resolvers. Renderer requests contain only opaque
connection, option and grant identifiers. Electron main validates the current
session and native-confirms sign-in, grant and disconnect. Workspace switching
closes the old Google runtime and re-creates it against the reissued session;
late OAuth completion or operations from the old epoch are rejected.

Account disconnect marks the principal connection revoked before credential
deletion. That principal state makes every workspace fail before provider
access even if an encrypted historical workspace copy remains pending cleanup.
Grant revocation deletes its exact workspace credential copy before the grant
can be used again. Provider-side token revocation is attempted through Google's
fixed HTTPS endpoint, while local authority removal remains fail closed.

## Consequences

The Connector Store can truthfully offer Google sign-in and exact Drive,
Gmail-label and Calendar selection. A person connects once and grants resources
separately in each workspace. No client secret or Google write path ships.

Account and workspace state are intentionally stored through different
canonical repositories. This adds a small adapter seam, but prevents the more
dangerous alternatives of duplicating principal authority or letting one
workspace read another workspace's credential.

## Rejected alternatives

- Store the refresh token in renderer storage: violates the reusable-secret
  boundary.
- Use one workspace credential for discovery and sync everywhere: turns account
  sign-in into an implicit cross-workspace grant.
- Keep account projections in every workspace: creates conflicting revocation
  authority and duplicate identities.
- Ship a client secret: a desktop binary cannot keep it secret and the accepted
  Google app is a public client.
- Add People/contact or write scopes to simplify discovery: unnecessary and
  outside Epic 11C.
