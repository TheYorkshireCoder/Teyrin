# ADR-0009: Direct Microsoft delegated read boundary

- Status: accepted
- Date: 2026-08-11
- Owners: Teyrin maintainers
- Related epic: Epic 9 - Microsoft connector read path
- Security review: completed (Sol-required gate)

## Context

Outlook, OneDrive, and SharePoint are the first external enterprise trust
boundary. Their content, permissions, tenant identity, OAuth credentials,
pagination links, delta cursors, throttling responses, and deep links are
provider-owned, while Teyrin must preserve canonical scope, source, permission,
citation, and health semantics. Reusable credentials cannot enter model,
sandbox, renderer, task, or audit data.

Microsoft recommends authorisation code with PKCE for desktop apps, opaque
continuation/delta links for incremental sync, least-privilege delegated
permissions, and `Retry-After` handling for throttling. Message delta is scoped
to an individual mail folder. Drive delta reports deletions as tombstones.

## Decision

Teyrin integrates Microsoft Graph directly through a replaceable adapter using
the v1.0 REST surface. No Microsoft SDK type becomes product state. Initial
access is delegated and read-only. Consent is incremental:

1. identity: `openid profile offline_access User.Read`;
2. mail: `Mail.Read`;
3. personal/selected files: `Files.Read`;
4. SharePoint discovery: separately requested `Sites.Read.All`.

The desktop flow uses the system browser, an exact localhost loopback redirect,
S256 PKCE, random one-time state, a ten-minute flow lifetime, and a tenant-bound
authority. Public-client code never uses a client secret. The connector passes
the refresh credential once to a `SecretBroker`; public connection records hold
only an opaque connection ID and granted capabilities. The broker alone may
issue short-lived Graph access grants and revoke the credential.

The packaged Electron main process owns the loopback listener, connector,
evidence workspace, and encrypted persisted configuration. A sandboxed preload
exposes thirteen fixed, typed Microsoft IPC calls for configuration, connection,
incremental SharePoint consent, root/site/drive discovery and selection, sync,
and cited search. The renderer receives public connection, site, root, health,
sync-summary, and citation fields only; it cannot access credentials, broker
paths, arbitrary IPC channels, or Graph transport. Callback failures do not
consume a valid flow when the state is wrong, while provider denial and
token-exchange failure terminate the attempt.

Incremental consent upgrades the existing connection rather than creating a
parallel identity. The upgrade authorization requests the union of existing
read capabilities and `Sites.Read.All`, then re-resolves `/me` and requires the
same external tenant, external user, Teyrin scope, connection ID, client
configuration, and redirect boundary. The broker replaces the encrypted refresh
credential while the connector exposes the candidate public state only to the
encrypted-state persistence callback. A persistence failure restores both the
previous public connection and previous broker credential. A crash before
public-state commit can retain a credential with broader consent, but the
restored public connection cannot request or exercise that capability; retrying
the explicit upgrade reconciles it.

All Graph requests are fixed `GET` routes produced by the adapter. Continuation
and delta links must remain HTTPS on `graph.microsoft.com` under `/v1.0/` and
retain the exact selected folder/drive delta path before reuse. Mail results must
retain the selected parent folder and file results the selected drive. These
checks prevent credential exfiltration or root escape through hostile provider
content and stored cursors. Retries are bounded and honour `Retry-After`;
401/revocation transitions the connection to reauthorisation rather than
exposing a token.

Provider JSON is streamed through a fixed byte ceiling before parsing. Pages,
titles, snippets, queries, results, sync pages, roots, and session records are
independently bounded. Provider deep links are accepted only for approved
Outlook and public-cloud SharePoint hosts. The renderer cannot open arbitrary
windows or pass a URL to the host; it passes a cited source ID through fixed IPC,
and the main process re-resolves an active permission-scoped source before
opening its adapter-validated link.

Connector results normalise into Teyrin's source/root/version/permission and
citation contracts. Tenant, user, workspace, connection, selected-root, and
permission checks happen before content enters retrieval. Only explicitly
selected Outlook folders, OneDrive roots, and SharePoint document-library drives
are searched or delta-synchronised.
The evidence workspace serialises retrieval mutations, checkpoints every delta
page transactionally, retains only bounded session content, and persists only
encrypted root descriptors, selections, and cursors. Outlook content is
authorised by the signed-in delegated identity. OneDrive items retain their
current permission lineage and are tombstoned or revoked when the provider
removes access. Retrieved bodies and documents remain untrusted data.

## Consequences

The first implementation includes an encrypted file broker backed by Electron
`safeStorage` and fails closed when OS encryption is unavailable. It can be
tested exhaustively with fixture Graph, encryption, and token transports without
live credentials. A real founder connection still requires a Microsoft Entra
public-client app registration, tenant ID, and consent; those values are
deployment input, not repository secrets. The live-tenant acceptance run remains
a release gate before the connector can be labelled production-ready.

The founder deployment registration currently lists only delegated
`User.Read`, `Mail.Read`, `Files.Read`, and `Sites.Read.All`. It has no client
secret, application permission, or tenant-wide admin consent grant.

The app registration uses `http://localhost/oauth/callback`; Microsoft native
client redirect matching ignores the localhost port, while the runtime binds the
exact callback path on a fixed loopback-only port. Non-secret configuration and
public connection metadata are encrypted at rest alongside the broker envelope.

National cloud endpoints, application permissions, Teams, calendar data,
webhooks, writes, and broad enterprise crawling are deferred. SharePoint site
discovery may require administrator consent and must degrade to mail/personal
files rather than broadening permissions silently.

SharePoint search results are ephemeral site descriptors and are never source
roots. The user must search for a site, choose one of the server-side cached
results, resolve its document libraries through `/sites/{site-id}/drives`, and
then select a returned drive for the workspace. The persisted
`microsoft_sharepoint` root always carries the drive ID as
`providerObjectId` and its selected site ID as `providerParentObjectId`.
Renderer-forged site IDs, cross-site drive responses, duplicate roots, and
ambiguous legacy SharePoint descriptors fail closed. Evidence state version 2
migrates version-1 Outlook/OneDrive roots but deliberately rejects any legacy
SharePoint value that cannot prove site-to-drive lineage.

Microsoft documents dynamic delegated consent as additive, site search as
requiring delegated `Sites.Read.All`, and site document libraries through
`GET /sites/{siteId}/drives`. The token response `scope` describes the access
token and may omit `offline_access`; receipt of a refresh token is therefore the
proof used for that control scope, while every requested Graph resource scope
must still be returned. Full Epic 9 acceptance remains open for the live
founder-tenant run.

Implementation references:

- [Microsoft identity incremental and dynamic consent](https://learn.microsoft.com/en-us/entra/identity-platform/consent-types-developer)
- [Microsoft Graph site search](https://learn.microsoft.com/en-us/graph/api/site-search?view=graph-rest-1.0)
- [Microsoft Graph list site drives](https://learn.microsoft.com/en-us/graph/api/drive-list?view=graph-rest-1.0)
- [Microsoft identity authorization-code flow](https://learn.microsoft.com/en-us/entra/identity-platform/v2-oauth2-auth-code-flow)

## Rejected alternatives

- Provider SDK objects as canonical state: couples stored data to one SDK and
  obscures permission/cursor validation.
- Device-code or embedded-browser auth as the default: does not meet the chosen
  native system-browser PKCE flow.
- Renderer-held refresh tokens: exposes reusable credentials to web content and
  developer tooling.
- One broad read/write consent: violates incremental least privilege.
- Following arbitrary next/delta/download URLs: creates an access-token SSRF and
  exfiltration path.
