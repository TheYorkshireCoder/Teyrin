# R2 durable chat ownership threat-model delta

- Date: 2026-09-12
- Scope: F02, the durable-state portion of F10, and the focused F15 chat
  lifecycle slice
- Review boundary: approved R2 review packet revision 3

## Assets and trust boundaries

Canonical conversation events, chat runs and attempts, task events, source and
artifact locators, cancellation state, and audit records remain encrypted,
repository-owned main-process data. Renderer input, provider events, retrieved
content, restored locator fields, preview data, and deep links remain untrusted.
Reusable provider and connector credentials remain inside their existing
brokers and are never persisted in a chat run or stream event.

## Threats and controls

| Threat                                                                           | Control                                                                                                                                    | Verification                                                                      |
| -------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------- |
| A delayed event mutates the conversation currently visible instead of its origin | Full main-issued identity on every event; hash-linked sequence; conversation/run keyed renderer projection                                 | delayed A to B and A to New Playwright acceptance; packaged navigation case       |
| A duplicated, reordered, missing, or conflicting event corrupts partial state    | Main SHA-256 event chain; preload contiguous-sequence verifier; bounded accepted-digest window                                             | stream-integrity and preload tests; packaged duplicate transport                  |
| A stale renderer, other window, old session, or prior retry cancels current work | Main-only capability plus exact sender, current session, and full attempt identity                                                         | cancellation-authorizer tests and packaged cancellation                           |
| A provider ignores cancellation and later completes                              | Abort plus main operation assertion at every result/commit boundary; lease retained until settlement                                       | non-cooperative runtime test; active deletion and workspace-switch packaged cases |
| Crash creates an orphan user event or false completion                           | Initial atomic transaction precedes dispatch; active startup recovery becomes interrupted/retryable; terminal commits are idempotent       | founder-state, chat-runtime recovery, restart/reopen packaged acceptance          |
| Retry duplicates the user request or reruns completed work                       | Retry accepts logical run ID, reuses exact user-event anchor, creates fresh attempt/task/request/stream, and rejects completed runs        | contract/runtime tests and packaged retry request inspection                      |
| A stale source locator restores revoked or changed private content               | Existing source owner revalidates current scope and permission plus exact source/version/checksum/locator; failure is withheld and counted | workspace-file, Microsoft connector/evidence, and conversation projection tests   |
| A stale artifact locator opens another task's output or current version          | Document owner requires exact scope, artifact/version/hash, ready state, passed verification, and creating task                            | desktop document-runtime restoration/action tests                                 |
| Workspace switch relabels old work into the new scope                            | Cancel and await every old-session chat completion before session revocation/runtime replacement; repositories enforce scope               | packaged switch-away/switch-back acceptance                                       |
| Active deletion recreates a tombstoned conversation through late completion      | Record cancellation, await settlement, then apply existing tombstone; continuation and late writes fail                                    | packaged active-deletion acceptance and founder-state tombstone tests             |
| A chat path creates a parallel task/run owner                                    | One parent execution is passed through ordinary, bounded-loop, review, document, and disabled-development paths                            | parent one-shot/bounded-loop and desktop route tests                              |

## Residual constraints

- R2 retains append-only run history. Retention and physical erasure belong to
  R3.
- A connector source that cannot be proved by a current exact provider read is
  shown as unavailable even if its historical locator was once valid.
- At most one chat attempt is exposed by the current founder UI at a time;
  main and durable projection identities remain per run and conversation.
- The local Windows package is unsigned and suitable only for founder/internal
  acceptance. Signing and clean-machine distribution remain R11 work.
