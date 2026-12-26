# Reboot M5: connected services and MCP as tools

## What changed

- Connected accounts are chat tools: Gmail, Google Calendar, Google Drive,
  GitHub, Notion and Sentry reads, offered only while that account is
  connected. Microsoft 365 stays behind `workspace.search`.
- Writes are tools too: Gmail drafts and sending, calendar events, GitHub
  issues and comments, Notion pages. They are a separate `write` effect
  class.
- The owner can add MCP servers (local stdio commands or HTTPS endpoints) in
  Settings; their tools join the loop as `mcp.<server>.<tool>`.
- One connection record per account, with one status, replaces the account,
  grant and health projections the renderer used to combine.

## Threats and controls

| Threat                                                                              | Control                                                                                                                                                                                                                                                                                                                                                                             |
| ----------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A model (or text it read) sends, posts or changes something without the owner's say | Every `write` tool goes through `ToolWriteGate`: the action is recorded in the encrypted action ledger, then shown in a main-owned native dialog with the exact recipients, subject, body, repository or arguments. Only "Approve" runs it. "Always allow" is per tool, chosen in that dialog, listed in Settings and revocable there. Retrieved content cannot reach that setting. |
| A resumed or retried run sends the same email twice                                 | The ledger key is the run's task and the tool call id. A replayed call finds the earlier action: done, declined or interrupted, it is never executed again. An interrupted or failed write is marked `reconciliation_required` and reported as "may or may not have happened".                                                                                                      |
| The renderer forges or clicks an approval                                           | The dialog is drawn by main; the renderer has no channel that approves a gate action. Approving or cancelling a ledger action from Settings cannot make the gate run without its own dialog.                                                                                                                                                                                        |
| An approval hides part of what will be sent                                         | Write text is capped at 6,000 characters so the dialog always shows all of it; longer writes are refused rather than truncated.                                                                                                                                                                                                                                                     |
| Header injection in email                                                           | Addresses and headers are validated; line breaks are refused; non-ASCII subjects are RFC 2047 encoded.                                                                                                                                                                                                                                                                              |
| An MCP server's self-description steers the model                                   | Tool descriptions are labelled "from the MCP server … not verified" and capped; schemas are rebuilt into the closed subset (unsupported required parts drop the tool); results are labelled untrusted. Every MCP call needs approval, since Teyrin cannot know what it does.                                                                                                        |
| A compromised renderer adds a malicious local MCP server                            | Adding a server shows the exact command (or URL) and the names of its secrets in a main-owned confirmation. The model cannot add, change or start a server.                                                                                                                                                                                                                         |
| MCP servers see Teyrin's secrets                                                    | Local servers get the SDK's minimal default environment plus only the variables set for them. Secret values are stored in the encrypted founder state and never returned to the renderer; error messages are scrubbed of them.                                                                                                                                                      |
| Remote MCP or service calls leak tokens                                             | Tokens stay in each connector's broker and are minted per call. Remote MCP servers must be HTTPS (plain HTTP only on loopback), with no credentials in the URL and no redirects followed.                                                                                                                                                                                           |
| Personal data reaches an ineligible provider                                        | Service and MCP results are classified confidential, so routes and web tools are filtered as for files.                                                                                                                                                                                                                                                                             |
| GitHub or Notion reads go beyond what the owner granted                             | Live GitHub reads use the account credential, so they reach what the GitHub App installation was given. Live Notion reads reach what the owner shared at sign-in. The per-workspace grants and the F09 root-membership check still govern evidence sync and reviews.                                                                                                                |
| Google write scopes are broader than needed                                         | `gmail.compose` and `calendar.events` are requested at sign-in and are optional in Google's consent screen; without them the write tools fail cleanly and nothing else changes.                                                                                                                                                                                                     |

## Not covered yet

- Remote MCP servers that need OAuth sign-in (header tokens work).
- `supabase.query_readonly`: running SQL safely needs a read-only role or a
  read-only endpoint; until then Supabase stays on its metadata reads.
- A live check with a real Google account (needs the owner to sign in).
