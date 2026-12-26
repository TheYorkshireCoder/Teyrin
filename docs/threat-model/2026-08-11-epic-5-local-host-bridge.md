# Epic 5 local host bridge threat-model assessment

## Assets, actors, and boundary

The bridge holds a device registration, short-lived token hashes, opaque grant
metadata, a canonical local grant root, a nonce cache, and a redacted audit
trail. The control plane and any IPC peer are untrusted until the bridge
validates the typed envelope. Threat actors include a compromised renderer,
another local process, a replaying cloud connection, a malicious model output,
and a user who selects a broader directory than intended.

## Attack paths and controls

| Attack path                                   | Control                                                                                                         | Verification                                                | Owner          | Release gate                                                                      |
| --------------------------------------------- | --------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------- | -------------- | --------------------------------------------------------------------------------- |
| Arbitrary host command or executable          | The canonical request is a closed `filesystem.read` union with no command, executable, or absolute path field.  | Contract/static review and IPC integration test             | Local platform | No write or execute capability without reviewed contract and ActionIntent policy. |
| A peer reaches the service over a public port | The IPC endpoint permits only a Windows named pipe or Unix-domain socket; TCP endpoints are rejected.           | Endpoint-construction test and source review                | Local platform | Reverse cloud channel needs separate identity and egress review.                  |
| Stolen or replayed request                    | Token hashes are memory-only and short-lived; nonce, expiry, and device ID are checked before the grant.        | Invalid-token and replay tests                              | Local platform | Move token material to OS secret storage before persistent pairing.               |
| Path traversal or symlink escape              | The selected root and target are canonicalised; resolved target containment and a read-size limit are enforced. | Traversal test; symlink test required for release packaging | Local platform | Run platform-specific symlink adversarial tests in Windows release CI.            |
| Tenant/workspace confusion                    | Device, request, and grant scopes must exactly match.                                                           | Scope mismatch contract test                                | Control plane  | Replace header/test identities with reviewed auth before cloud connection.        |
| Continued local authority after user stop     | Stop clears tokens and rejects every later request.                                                             | Stop-switch adversarial test                                | Desktop        | Wire the stop control to the signed desktop UI before release.                    |
| Sensitive file contents enter logs            | Audits store decision identifiers and reason only; responses are never appended to audit events.                | Audit-shape test and secret scan                            | Local platform | Add production log-retention policy before distribution.                          |

## Release gates

The current service is a development implementation. Trusted distribution is
blocked on a Windows code-signing identity, protected signing workflow,
signature verification, OS secret-store-backed persistent device keys,
platform-specific symlink coverage, and a reviewed authenticated reverse cloud
channel. No unsigned local bridge artifact may be presented as release-ready.
