# Security policy

## Reporting a vulnerability

Do not disclose vulnerabilities in public issues, pull requests, screenshots,
or discussions. Use GitHub private vulnerability reporting for this repository
once it has been enabled. Until then, contact the repository owner privately
through GitHub and share only the minimum detail needed to establish a secure
reporting channel.

Include an affected version or commit, impact, reproduction steps, and any
proof-of-concept. Do not access data that you do not own and do not attempt to
escalate access.

## Security boundaries

The product must preserve the invariants in `AGENTS.md` and the detailed threat
model in `06_SECURITY_THREAT_MODEL.md`. High-risk paths include identity,
authorisation, tenant isolation, source retrieval, secret storage, local IPC,
sandbox execution, data egress, provider adapters, memory policy, external
actions, telemetry, updates, and third-party dependencies.

## Supported versions

Only the `main` branch is supported until a release policy is established.
