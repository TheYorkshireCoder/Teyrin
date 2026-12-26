# Epic 7 workspace/source threat-model assessment

## Boundary

The source index owns workspace scope, local-root path mapping, source/version
checksum state, chunks, permission snapshots and citations. Query callers,
models and source content are untrusted until scope and permission checks pass.

| Attack path                         | Control                                                                                | Verification                                        | Release gate                                              |
| ----------------------------------- | -------------------------------------------------------------------------------------- | --------------------------------------------------- | --------------------------------------------------------- |
| Cross-workspace keyword collision   | Exact tenant/user/workspace filter precedes lexical/vector scoring.                    | Two-workspace overlapping-keyword integration test. | Database/RLS store preserves this predicate.              |
| Local root traversal                | Resolve then containment-check relative paths under a selected root.                   | `../` import adversarial test.                      | Add symlink coverage for Windows release.                 |
| Revoked content remains retrievable | Active permission status and authorised user required for every query.                 | Revoke then search test.                            | Connector permission revalidation and cache invalidation. |
| Host path leaks in citation         | Root path is private; citations use opaque root/source IDs and relative locators.      | Citation assertion in integration test.             | UI/source browser review.                                 |
| Retrieved source alters policy      | Source is content/chunk data only; it cannot alter scope, permission or query filters. | Contract/static review.                             | Prompt-injection golden tasks.                            |
