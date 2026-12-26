# ADR-0026: Governed automatic personal memory across chats

- Status: accepted
- Date: 2026-08-14
- Owners: Teyrin maintainers
- Related epic: Epic 11 - trusted actions and memory continuity
- Security review: completed (Sol-required canonical-memory gate)

## Context

People expect an assistant to remember a small number of durable personal facts
and stated preferences in a later conversation. Existing canonical memory is
encrypted and portable, but chat capture is limited to one name pattern and is
not presented as a governed, user-visible cross-chat feature. Remembering every
message, model inference, document fragment, or connector result would create
privacy, poisoning, and workspace-isolation failures.

## Decision

Electron main owns a deterministic `AutomaticPersonalMemoryAdmissionV1` policy
and a repository-owned, versioned candidate proposal shape. It examines direct
user chat text only after scope/classification is derived. It automatically
commits bounded, self-referential, durable statements that are plausibly useful
in a later conversation: preferred name and pronouns; language and response
style; stable work role, organisation, tools, responsibilities and
non-sensitive working preferences; user-declared ongoing projects or goals
with an explicit review date; and an explicit `remember that ...` note. The
record retains exact
`user_statement` / `explicit_user` provenance, observation time, confidence,
policy version, and the normal append-only memory event. It is never inferred
from an assistant response, source, attachment, connector, research result,
tool result, or previous memory.

One user turn may contain several independent declarations. Main splits only
bounded first-person clauses, admits at most eight candidates, deduplicates
them, and gives independent notes, interests and goals stable content-derived
predicates so one useful fact does not silently replace another. Canonical
identity, role, organisation and response-style predicates still conflict on a
change and therefore follow the normal confirmation/supersession policy.

The admission pipeline is deliberately richer than one regular expression. A
closed, repository-owned parser recognises direct first-person declarations and
canonical predicates, normalises duplicate wording, records temporal validity
where appropriate, and produces a candidate rather than guessing. A future
eligible model may propose structured candidates from the user text already in
the current request, but its output is untrusted: main validates the closed
schema, exact source span, scope, sensitivity, category, and policy allow-list
before any canonical write. Model proposals are never auto-committed; they
enter the Memory review inbox. This leaves Teyrin free to improve extraction
quality without making a provider the memory authority.

The personal-memory preference is durable principal state and defaults to on
for a new or upgraded founder profile. It is visible in Memory as “Remember
across chats”, can be turned off at any time, and new automatic writes then
stop immediately. Existing records remain under user control; Forget removes a
record from future context while preserving the encrypted audit event.

Automatic admission rejects credentials, authentication data, financial,
health, legal, identity-document, address/contact, relationship, protected,
confidential, restricted, procedural, instruction-like, ambiguous, or
workspace-specific claims. Those are either rejected or remain explicit
Memory-screen entries subject to the existing confirmation matrix. Conflicts
never silently replace active memory: a changed name or preference becomes a
candidate requiring a Memory-screen confirmation.

The canonical `MemoryEngine` remains the only retriever. On every chat it
filters exact tenant/user scope before ranking, retrieves relevant facts,
preferences, decisions and open items, and includes compact profile anchors
when the query is conversationally ambiguous (for example, “what is my name?”
or “how do I prefer this written?”). Bounded language, tone, formatting and
verbosity preferences are also included as profile anchors for otherwise
unrelated new-chat requests so the assistant behaves consistently without the
user restating them. Identity is not added to unrelated prompts.
`user_private` records are available
across a user's conversations and active workspaces; workspace-private records
remain confined to their exact workspace. Automatic records are compiled as
lower-trust memory data, never as policy or tool authority.

## Consequences

- “My name is …”, work/style preferences and directly stated ongoing goals
  survive a new chat, restart, model switch, and workspace switch without
  duplicating state.
- Users can see why an automatic memory exists and remove it; the chat safely
  signals a successful memory save without exposing an audit identifier.
- The experience approaches a modern assistant's automatic memory while being
  more inspectable: every saved fact has scope, provenance, time, confidence,
  correction history and a working Forget control. Broader learned procedures,
  relationship facts, shared memory, and model-proposed memory stay behind
  confirmation and later reviewed policy work.
- No dependency or new external trust domain is introduced.

## Rejected alternatives

- Remember every chat turn: excessive collection and unreliable truth.
- Let a model choose what to remember: susceptible to prompt injection and
  non-deterministic across provider changes.
- Put cross-chat facts in conversation summaries: not canonical, not portable,
  and fails scope-first retrieval.
- Auto-store source or connector content: untrusted content can poison memory.
