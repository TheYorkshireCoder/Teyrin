# Epic 6 sandbox execution threat-model assessment

## Assets, actors, and boundary

Assets are host files, host credentials, the dedicated WSL distribution, recipe
manifest, guest agent, per-job overlay, output manifest, and command audit.
Threat actors include a malicious model output, malicious document, compromised
guest process, local attacker, accidental broad mount, and a recipe attempting
network or metadata access.

## Attack paths and controls

| Attack path                            | Control                                                                                                             | Verification                                      | Owner              | Release gate                                                  |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------- | ------------------ | ------------------------------------------------------------- |
| Arbitrary host/guest command           | Closed recipe union, separately granted bridge capability, fixed guest-agent executable, argument-array spawn only. | Recipe contract, bridge-grant and injection tests | Execution platform | General terminal requires a separately authorised capability. |
| Broad Windows-drive or Docker access   | Dedicated distribution, automount disabled, no `/mnt/c`/Docker socket, explicit copied job data only.               | WSL provisioning and mount inspection             | Execution platform | Windows-device integration test.                              |
| Secret inheritance                     | Sanitised child environment and no credential material in recipe/task payload.                                      | Environment adversarial test, secret scan         | Execution platform | OS secret broker review before any credentialed tool.         |
| Metadata/network exfiltration          | Initial policy permits `none` only; guest fails closed if its network namespace cannot be isolated.                 | Egress policy and metadata denial tests           | Execution platform | Firewall/domain allow-list design for egress expansion.       |
| Overlay escapes or writes survive task | Per-job root owned by guest, declared output paths only, cleanup trap, change manifest.                             | Traversal and cleanup tests                       | Execution platform | Host-backed write requires ActionIntent and verification.     |
| Resource exhaustion                    | Bounded request, timeout, CPU/memory/process limits and stop signal.                                                | Limit and cancellation tests                      | Execution platform | Load/soak tests before team beta.                             |

## Release gates

WSL2 is restricted to alpha/founder dogfood. A production Windows release needs
independent HCS/Hyper-V or equivalent isolation review, platform-specific escape
testing, signed image provenance/SBOM, update/rollback design, and an external
security assessment. Docker Desktop's internal distribution is never a Teyrin
sandbox.
