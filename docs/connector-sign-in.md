# Connector sign-in

Choose **Settings → Connections**, select a service and use its browser sign-in when available. Review the provider, account and requested access in your browser. If you cancel, the app should preserve the previous connection. Use **Sign in again** for an expired MCP session.

## Sign-in options by service

| Connection                                    | Recommended route                                                  | When additional setup is needed                                                                                                                                                       |
| --------------------------------------------- | ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| GitHub and Notion                             | GitHub device authorisation or Notion browser consent              | Choose the repositories or Notion pages to share.                                                                                                                                     |
| Gmail, Google Drive and Google Calendar       | Shared Google consent                                              | Requires the matching Google Desktop OAuth credentials in the main process. Google verification and test-account eligibility still apply. See [the Mac release path](release-mac.md). |
| Outlook, Hotmail and Microsoft 365            | Microsoft work or school sign-in                                   | Personal accounts need a compatible registration. Manage Outlook mail and OneDrive under Microsoft 365. Calendar permissions are separate.                                            |
| Airtable, Context7, Pipedrive and GitLab.com  | Hosted MCP sign-in                                                 | Provider eligibility, plan and administrator settings apply. Context7 also supports a separate public endpoint.                                                                       |
| Cloudflare, Supabase and Sentry               | Hosted MCP sign-in                                                 | Native account integrations are separate. Sentry’s native project option remains available.                                                                                           |
| Vercel and Netlify                            | Hosted MCP sign-in                                                 | The separate direct deployment tools still require their own deployment credentials.                                                                                                  |
| Salesforce                                    | Enter the organisation’s hosted MCP URL and select browser sign-in | The administrator must enable a compatible OAuth client.                                                                                                                              |
| Slack, Asana and HubSpot                      | Check the registered app requirements with the administrator first | A public client ID alone may be insufficient. Teyrin does not accept a confidential OAuth client secret in the MCP drawer.                                                            |
| Other mail, calendar feeds and local programs | Use a provider’s browser option where offered                      | IMAP, CalDAV, private calendar feeds and local programs can require separate credentials or configuration.                                                                            |

Microsoft 365 defaults to Teyrin’s work and school registration. A saved custom app takes precedence over deployment settings. A deployment can supply `TEYRIN_MICROSOFT_CLIENT_ID` and optionally `TEYRIN_MICROSOFT_TENANT_ID`. The tenant must match the accounts supported by the app registration. The default Microsoft sign-in requests profile, mail and file access. SharePoint requires a separate consent step.

### Custom MCP

Go to **Settings → Connections → ⋯ → Add your own**, choose a remote server and enter the HTTPS MCP address. Browser sign-in is the default. The registry under **For developers → Find more connections** opens the same form. Verify the publisher and address before proceeding. A registry listing does not guarantee browser support.

If a provider explicitly requires an API token, use the separate secure entry option. For a custom header use **For developers → MCP servers**. For local programs enter one argument per line and variable names only. Teyrin asks for the values separately. Never put credentials in server URLs, commands or arguments.

### Compatibility checks

Run `node scripts/check-connectors-health.mjs` to check public endpoints and registration metadata. A responding address does not establish a working account connection. With an authorised test account, check browser consent, a permitted read, cancellation, expiry, reconnect and revocation before promising compatibility.

## Native connector registrations

The following registration notes apply to the native provider integrations. Hosted MCP services have a separate browser flow.

Use public client registrations with PKCE or device authorisation where supported. Keep credentials in the main process. Never ship a confidential provider secret in the package.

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
