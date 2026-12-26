# Threat model — Epic 9A unified assistant and Research Fabric

## Scope

One desktop composer, main-owned model routing, remote research adapters,
provider diagnostics, theme/settings persistence and native context menus.
No trusted action, arbitrary browser control, shell access or Epic 10 document
work is included.

## Assets

- authenticated tenant/user/workspace scope and selected-source grants;
- provider and research API credentials held by the main-process broker;
- classified Microsoft/local/research evidence and canonical citations;
- durable conversation, task, memory, cache and routing telemetry;
- local model endpoint and external-link navigation authority.

## Threats and required controls

| Threat                                                     | Required control                                                                                                                                                    |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Renderer forges scope, provider, endpoint or secret        | Main owns session/scope, profile registry, credentials and IPC sender validation; renderer uses opaque IDs only.                                                    |
| Model switch bypasses classification                       | Derive effective classification from actual context and enforce it immediately before every provider fetch.                                                         |
| Pasted confidential text is treated as ordinary chat       | Trusted main classifies direct input before routing; renderer hints can only raise sensitivity; explicit secrets and large pasted material escalate conservatively. |
| Earlier sensitive turns leak after a model switch          | Compile bounded recent turns/checkpoints with their stored classifications; route on the highest represented class and make assistant output inherit it.            |
| Sensitive memory is sent to an ineligible remote profile   | Retrieve permitted memory inside trusted main with preserved classification, then select an eligible route before any credential read or provider fetch.            |
| Research request becomes SSRF or arbitrary crawl           | Fixed profile origins, public HTTPS URL parsing, redirect rejection, DNS/IP screening and hard page/byte/depth/time limits.                                         |
| Research response injects policy or memory                 | Treat all response text and citations as external evidence; no automatic memory/action/tool route.                                                                  |
| Provider error leaks credentials or raw response           | Redacted typed errors only; no API key, header, body or broker path enters renderer/telemetry.                                                                      |
| Cached research is served after policy change              | Cache fingerprint includes profile/policy/classification and uses expiry/invalidation.                                                                              |
| Native context menu opens unsafe URL or diagnostics        | Main builds role-based menu from validated selection/link metadata; external navigation revalidates URL; no inspect/shell items in production.                      |
| Theme/settings storage corrupts state                      | Persist only validated enum preference in founder state; default to system on invalid/missing data.                                                                 |
| Automatic research leaks a private prompt                  | Classify the query separately; confidential/restricted prompts fail closed; standing consent covers bounded public/internal prompt-only queries.                    |
| Workspace, Microsoft or memory text enters a query         | Planning receives user prompt only; main rejects source/memory-derived query material and never supplies those stores to the planning phase.                        |
| Model forges freshness, permission or limits               | A model proposal is untrusted; main owns the final decision, profile, consent, classification, limits and query hash.                                               |
| Research recursively triggers more research                | Enforce one research phase per task; returned evidence cannot enter the planning input or invoke tools.                                                             |
| Hidden network activity or surprise billing                | Durable Ask/Automatic/Off preference, visible planning/search state, cancellation and hard request/result/byte/time/cost budgets.                                   |
| Stale or poisoned evidence is treated as fresh             | Policy/profile/consent-bound cache fingerprint, short freshness horizon, canonical provenance and lower-trust context placement.                                    |
| Renderer forges evidence plan or consent                   | Renderer sends prompt/intent only; main validates IPC sender, loads durable consent and constructs the decision.                                                    |
| Renderer forges workspace ownership or status              | Main accepts only opaque IDs/names, validates principal catalogue membership and derives session scope.                                                             |
| Old session races a workspace switch                       | Serialized quiesce, terminal cancellation, session revocation, monotonic epoch and suppression of late old-epoch events.                                            |
| Conversation/source/cache crosses workspace                | Exact-workspace partitions, conversation-origin binding and empty grants for every newly created workspace.                                                         |
| Renderer invents a canonical conversation identity         | Main alone issues new IDs; supplied continuation IDs require an existing principal origin and current-workspace conversation before task creation.                  |
| Two desktop processes retain different workspace authority | Electron single-instance lock is acquired before startup/session issuance; subsequent launches only focus the primary process.                                      |
| Catalogue migration rewrites durable evidence              | Idempotent legacy entry keeps `founder_workspace`; task/source/Microsoft/conversation partitions and hashes are never rewritten.                                    |
| Archive race leaves no usable workspace                    | Revision-checked mutations; archived selection denied; the final active workspace cannot be archived.                                                               |
| Provider key is exposed through ordinary product UI        | A dedicated, single-use sandboxed key-entry window has no normal bridge, navigation, popup or DevTools access; main accepts only its exact sender.                  |
| Stale or forged key-entry window submits a secret          | One active flow, exact `WebContents` sender check, one-time completion, shape validation and native confirmation before secure storage.                             |

## Security acceptance cases

1. Confidential Microsoft and classified research evidence cannot be routed to
   an ineligible profile; a fetch spy records zero calls.
2. A renderer-provided generic endpoint, API key, research URL or claimed
   classification cannot alter main-owned policy.
3. Redirect, loopback/private-IP, credentialed URL, oversized body, crawl depth,
   timeout and cancellation paths fail closed with redacted messages.
4. Research citations retain provenance/classification and cannot become
   system-trust text or active memory without explicit main-owned confirmation.
5. Context menus expose only safe native roles and validated external links.
6. Automatic research performs zero fetches for off/unconfigured,
   confidential/restricted, over-budget or ineligible requests; it cannot use
   Microsoft, memory or local-source fixture markers in a query.
7. Ask/Automatic/Off, one-phase recursion prevention, cancellation, durable
   audit/restart and visible cited-search states have automated coverage.
8. Catalogue isolation, stale-session rejection, restart selection,
   cross-workspace conversation/source/cache denial, migration idempotency and
   archive/restore revision conflicts have automated coverage.
9. Arbitrary renderer conversation IDs fail without creating an origin, task or
   conversation, and a second desktop process cannot issue workspace authority.
10. A primary renderer cannot submit an API key through the normal IPC bridge;
    a stale, second or non-entry `WebContents` is rejected by the dedicated
    key-entry handler.
11. Two-turn tests prove prior user/assistant content reaches the next model
    request, sensitive output remains sensitive, renderer hints cannot lower a
    main decision and restricted memory forces an eligible local route.
