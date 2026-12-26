# Epic 11E Chat/Work entry threat-model amendment

Date: 2026-08-24  
Status: historical entry-point amendment; Development Agent disabled by emergency containment

> **Current security posture.** The former Chat/Work route is not enabled in
> current `main`. Explicit development requests stop before evidence planning
> or model dispatch, and ordinary product prose remains on ordinary routes.

## Boundary

This amendment covers normal Chat and Work composer input entering the already
approved verified development-agent runtime. It adds no filesystem, Git,
process, credential, provider, connector or publication capability.

## Threats and required controls

| Threat                                                              | Required control                                                                                                                                                    |
| ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Ordinary chat is mistaken for permission to edit source             | Deterministic main-owned recogniser requires an explicit mutation verb and explicit Teyrin/development source subject; model classification is never authoritative. |
| Repository text or model output asks Teyrin to invoke its own agent | Only the authenticated user's composer prompt is classified; retrieved evidence and model output remain external data.                                              |
| Renderer forges a task, path, branch, scope or approval             | Composer supplies only a bounded objective. Main derives session, scope, repository grant, task, branch and worktree, and uses native confirmations.                |
| Session changes while a native confirmation is open                 | Main rechecks the exact initiating desktop session after confirmation and before registration or run creation.                                                      |
| User cancels or navigates away while a provider is responding       | The chat abort signal calls canonical runtime cancellation; late provider output cannot regain revoked authority and the isolated worktree remains inspectable.     |
| Progress text is mistaken for completion or publication             | Chat completion returns only the canonical handoff projection and states that nothing was pushed, merged, deployed or published.                                    |
| A review/explanation request accidentally enters mutation           | Non-mutating leading intent remains on the read-only route unless it also contains an explicit subsequent mutation instruction.                                     |
| A second request collides with an active or preserved run           | The canonical single-run lease fails closed and Chat reports the existing handoff/needs-attention state.                                                            |
| Conversation persistence elevates model output to policy            | The turn is stored as scoped user/external conversation data; it is not system policy, memory authority or approval evidence.                                       |

## Acceptance expectations

- Explicit Teyrin mutation requests are recognised; ordinary chat, document
  creation and repository review prompts are not.
- The same normal composer path is used in both Chat and Work.
- Registration and start require native approval and same-session revalidation.
- Cancellation preserves custody, prevents later mutation and never publishes.
- A successful run returns branch, diff hash, changed files, named validations
  and grounded independent-review evidence inside the conversation.
