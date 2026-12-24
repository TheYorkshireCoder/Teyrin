# Connector sign-in

Teyrin's aim is the same as any good connector experience: click the service,
sign in through a browser you already trust, done. No API keys typed into the
app.

GitHub, Google, Microsoft and Notion reach that today. Teyrin's Google and
Microsoft registrations have their own limits on who may use them; see step 7 of
[the Mac release path](release-mac.md) for Google.

| Connector     | How it signs in                      | Needs Teyrin to register? |
| ------------- | ------------------------------------ | ------------------------- |
| Microsoft 365 | Delegated browser consent            | No                        |
| Notion        | Browser, dynamic client registration | No                        |
| Google        | Browser, OAuth with PKCE             | Done                      |
| GitHub        | Browser, OAuth device flow           | Done                      |
| Cloudflare    | Browser, OAuth                       | **Yes**                   |
| Sentry        | Browser, OAuth                       | **Yes**                   |
| Supabase      | Browser, OAuth                       | **Yes**                   |

## Why three of them still ask for a token

Browser sign-in requires the application to be registered with the provider
first, and that registration belongs to Teyrin rather than to a user. Notion is
the exception because its authorisation server offers dynamic client
registration, so Teyrin registers itself at the moment of connecting. The others
have no such endpoint, so somebody has to create one application per provider,
once, under a Teyrin account.

This is the same shape as any product offering one-click connectors: the vendor
registered the applications, which is why the user never sees a client
identifier.

Until that is done, those connectors offer "Connect with a token" and say why.
They do not silently present a token box as though it were the intended
experience.

## Registering them

Each registration produces a public client identifier. There is no secret to
protect: Teyrin connects as a public client and uses PKCE or the device flow, so
nothing confidential is shipped in the package.

| Provider   | Register at                                | Redirect / flow                               |
| ---------- | ------------------------------------------ | --------------------------------------------- |
| GitHub     | Settings → Developer settings → OAuth Apps | Enable device flow; no redirect needed        |
| Cloudflare | Cloudflare dashboard OAuth application     | `http://127.0.0.1/<ephemeral>/callback`, PKCE |
| Sentry     | Organisation settings → Developer settings | Loopback redirect, PKCE                       |
| Supabase   | Supabase dashboard → OAuth apps            | Loopback redirect, PKCE                       |

Provide the identifiers to the build through the environment:

```
TEYRIN_GITHUB_CLIENT_ID=...
TEYRIN_CLOUDFLARE_CLIENT_ID=...
TEYRIN_SENTRY_CLIENT_ID=...
TEYRIN_SUPABASE_CLIENT_ID=...
```

`connectorSignIn` reads these at runtime, so a build with an identifier offers
browser sign-in and one without offers a token and explains itself. A malformed
identifier is refused rather than sent to the provider.

No client secret belongs in the repository, in the package, or in these
variables. If a provider will not issue a public client, that is a reason to
escalate rather than to ship a secret.
