# 34. GitHub App installation-scoped repository access

- Status: accepted
- Date: 2026-08-16
- Supersedes the GitHub portion of [ADR 0033](0033-unified-connector-store-and-model-routing.md)

## Context

Teyrin's north-star flow is a repository review answered from committed
evidence. That flow does not work: a user signs in to GitHub successfully and
the workspace still cannot see their private repository.

Two defects combine to produce it.

The device authorization request carries a client identifier and no repository
scope. If that identifier belongs to an OAuth App, GitHub leaves private
repository contents unavailable, and the only way to reach them would be the
classic `repo` scope — which grants read _and write_ across every repository
the user can reach, including ones they never intended to share.

Repository discovery then calls `/user/repos`, which answers "what can this
user see?" rather than "what has this user granted Teyrin?". Those are
different questions, and only the second one is a permission boundary.

The result is a connector that reports success while holding no usable
authority, and a review path that correctly reports it has nothing to read.

## Decision

Teyrin registers as a **GitHub App**, not an OAuth App.

- **Permissions are read-only**: Metadata read, Contents read, Pull requests
  read, Checks read. Actions read only if workflow logs are surfaced, and
  Commit statuses read only if they are displayed. No write permission of any
  kind is requested in this epic.
- **Authorization uses GitHub App device flow**, which is appropriate for a
  desktop application with no confidential client. The resulting user access
  token is fine-grained by the intersection of what the user may reach and what
  the app was granted.
- **Installation is the permission boundary.** The user installs Teyrin on
  "Only select repositories", and the install screen — GitHub's own, not
  Teyrin's — is where they choose. Teyrin directs users toward selected
  repositories rather than all repositories.
- **Discovery is installation-scoped**: `GET /user/installations`, then
  `GET /user/installations/{installation_id}/repositories`. `/user/repos` is
  never treated as the source of truth for what Teyrin may read.
- **Discovery is principal-owned, content remains workspace-owned.** Main may
  use the account credential to authenticate, reauthorise and list the
  repositories exposed by the installation. It may not use that path to read a
  repository. Content and snapshot methods resolve only through the active
  workspace credential projection after an exact resource grant and current
  permission check.
- **No app private key ships in the desktop bundle.** App-only installation
  tokens require signing with that key. Signing belongs in a server-side broker
  and is deliberately out of scope while Teyrin is local-first: a private key
  in a distributed application is a shared secret, not a credential.
- **A fine-grained personal access token remains as a labelled advanced
  fallback**, limited to one repository and read-only, for founder testing and
  for enterprises that forbid app installation. It is not the recommended path
  and is not presented as one.

## Connection state is explicit

"Connected" is not a state this connector has. Authentication and authority are
separate, and the interface says which one is missing, because a user told only
that something failed cannot tell whether to sign in again, install the app, or
ask an organisation owner.

| State                           | Meaning                                    | Required action                            |
| ------------------------------- | ------------------------------------------ | ------------------------------------------ |
| `disconnected`                  | No usable credential.                      | Connect GitHub                             |
| `authorizing`                   | Device code issued, awaiting the user.     | Show code, expiry and cancel               |
| `authenticated_no_installation` | Identity valid, app not installed.         | Install GitHub App                         |
| `awaiting_org_approval`         | An organisation owner must approve.        | Show org and requested permissions         |
| `installed_no_repositories`     | Installed, nothing selected.               | Manage repository access                   |
| `repositories_available`        | Installation-scoped list loaded.           | Choose resources for this workspace        |
| `degraded`                      | Last-known-good list held, refresh failed. | Show staleness and the exact repair        |
| `revoked`                       | Authorization or installation removed.     | Re-authorize; deny cached evidence at once |

## Consequences

A failure to load repositories must never be represented as an empty list.
Load state is carried separately from data, so an authentication error, a SAML
requirement, a rate limit and a genuinely empty selection are distinguishable.
Converting an error into an empty result — and caching it — is what let a
broken connector look like a connected one with nothing in it.

Evidence already retrieved under an installation that is later revoked is
denied immediately rather than served from cache. Read access that has been
withdrawn is withdrawn, and a snapshot is not a licence to keep reading.

The user must complete an installation step that a bare OAuth sign-in would not
require. That cost is accepted: it is the step where they choose exactly which
repositories Teyrin may read, and moving that choice into GitHub's own screen is
what makes the grant honest rather than something Teyrin asserts about itself.

Because Teyrin holds no app private key, it cannot act without a user present.
Background repository sync is therefore bounded by user access token lifetime
and refresh, not by app-only authority.

A device-flow replacement credential is initially account-only. Reauthorising
the same GitHub identity adopts that temporary credential into the existing
canonical account connection before removing the temporary record; it does not
require or create a workspace projection. This preserves existing exact grants
without turning authentication into resource authority. A different GitHub
identity is rejected and cannot replace the connection.

Token expiry metadata is advisory rather than provider authority. Electron main
renews proactively when expiry is near, but a GitHub 401 may still arrive after
remote invalidation or clock/lifetime disagreement. The connector therefore
pins one token to a complete read generation, serialises rotating refresh-token
exchange per canonical connection, and retries that whole uncommitted
generation once with the replacement. It never resumes a partial snapshot with
a different token, never retries indefinitely, and never treats a fine-grained
PAT as renewable.
