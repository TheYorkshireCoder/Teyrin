# Remote Lite architecture reference brief

- Upstream: `coasty-ai/open-cowork` and `OpenCoworkAI/open-cowork` at the audit pins.
- Candidate areas: durable event replay, cursor resume, remote status and cancellation.
- Licence: MIT roots; no source copied.
- Verdict: REFERENCE only.

Remote Lite is a later Teyrin-owned service: desktop-local canonical task events
flow to a Teyrin service, then replay to a paired client by cursor with polling
fallback. A phone never holds provider keys, Microsoft refresh credentials or
reusable desktop-control credentials. Coasty cloud/accounts/keys and encrypted
configuration are not dependencies or authority for Teyrin.
