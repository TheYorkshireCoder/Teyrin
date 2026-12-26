# Epic 11E exact development-source egress amendment

Date: 2026-08-23  
Status: historical amendment; Development Agent disabled by emergency containment

> **Current security posture.** The controls in this historical amendment do
> not authorise the former Development Agent. Current `main` hard-disables the
> capability before source, credential, provider or validation access after an
> audit found unsafe host execution of model-written validation source.

The provider boundary now requires an encrypted, append-only consent whose
tuple contains canonical tenant/user/workspace scope, repository grant, exact
source-snapshot hash, classification, model family, provider profile, exact
HTTPS origin, endpoint-policy digest, zero-retention policy, expiry and policy
version. Main re-resolves this tuple before credentials and dispatch.

The principal attacker stories are a changed source bundle replaying an older
consent, an approved provider alias redirecting to another origin, a model/profile
swap, a revoked consent racing dispatch, and repository prompt injection trying
to become system policy. Each must cause zero dispatch. Source is always an
external-trust user-data message and cannot change policy, grants, operations,
validation recipes, Git targets or publication authority.

A further attacker story is a canonical development request asking for zero
retention while an ordinary cloud profile or provider default silently permits
storage. Model Fabric now rejects that mismatch before the network boundary.
For the reviewed OpenRouter development route, the exact request carries both
`provider.zdr: true` and `provider.data_collection: "deny"`; unit evidence
proves ordinary OpenRouter traffic does not inherit those fields and a
non-attesting profile produces zero dispatch. Renderer state and account-wide
privacy settings are not trusted as proof of this property.

Residual risk is limited to the approved remote provider receiving the exact
founder-approved snapshot during the consent lifetime. The source body and
credentials are never stored in TaskEvents, audit messages or renderer state.
