# ADR-0027: Generic provider destination-bound consent

- Status: accepted
- Date: 2026-08-14
- Owners: Teyrin maintainers
- Related epic: Epic 11 - product hardening
- Security review: main-owned configuration and credential-binding review

## Context

ADR-0022 isolates API-key entry from the product renderer. The original generic
OpenAI-compatible flow still described its destination only as “generic
provider”, and a stored key was not bound to a particular endpoint/model. That
left a material consent ambiguity if configuration changed after key entry.

## Decision

Electron main canonicalises a generic configuration before key entry. A valid
configuration has an HTTPS host, no credentials/port/query/fragment, a bounded
safe OpenAI-compatible `/chat/completions` path, and a bounded provider model
identifier. Main computes an immutable SHA-256 digest over the versioned
canonical endpoint and model.

The isolated key-entry window and the native confirmation display the exact
canonical host, path and model. The encrypted generic credential is an envelope
containing the configuration digest. Dispatch compares the selected immutable
profile digest with the credential envelope and fails closed if they differ.
Changing endpoint, path or model therefore requires a fresh key-entry and
native consent flow. The renderer never receives the digest-bound credential.

## Consequences

- Generic provider consent is legible, exact and resistant to configuration
  mutation between setup and use.
- Legacy generic profile/credential pairs are treated as unconfigured until
  saved again through this flow.
- Redirects remain disabled by the model adapter; endpoint validation rejects
  insecure URLs, embedded credentials, ports, queries and fragments before a
  key-entry window is opened.
