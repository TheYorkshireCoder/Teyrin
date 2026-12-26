# Epic 3 provider-fabric threat-model assessment

## Assets and actors

The assets introduced in this epic are canonical model requests, streamed
responses, usage records, provider capability metadata, local Ollama discovery,
and a request-scoped provider credential. Threat actors include a compromised
or unreliable provider, a network attacker, a malicious compatible endpoint,
and a user-supplied endpoint configuration in a later epic.

## Threats and controls

| Threat                                                           | Control                                                                                                       | Verification                    |
| ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- | ------------------------------- |
| Reusable provider credential enters product state or errors      | Credential is a call-only argument; errors and usage records are redacted/provider-neutral                    | Conformance and redaction tests |
| Provider-specific SDK or wire shape leaks into durable state     | Versioned Teyrin contracts own request, event, and usage types                                                | Contract and adapter tests      |
| Cleartext remote provider endpoint                               | Non-loopback endpoints require HTTPS                                                                          | Adapter validation              |
| Local model discovery scans the network                          | Ollama discovery accepts loopback endpoints only                                                              | Ollama adversarial test         |
| Provider outage exposes raw failure details or blocks all routes | Normalised error taxonomy plus bounded retry/fallback helper                                                  | Fallback conformance test       |
| Retrieved data bypasses existing policy                          | This epic accepts only caller-provided canonical messages; retrieval, policy, and credentials remain deferred | Boundary review                 |

## Release gate

No provider credential source, user configuration UI, or renderer-to-provider
path is permitted until a credential-broker and data-egress policy review
defines the caller identity, destination policy, audit trail, and revocation
behaviour. The current adapters are a library-only boundary exercised with
fixture transports.
