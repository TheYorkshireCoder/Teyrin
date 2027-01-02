# Changelog

All notable changes are recorded here using the Keep a Changelog structure.

## Unreleased

## 0.10.39 (2 January 2027)

### Added

- **Publication-grade executive PDFs & Word documents (`packages/office-writer`, `apps/desktop`):** Added dark hero executive covers (`coverPage.style: "executive_dark"` with eyebrow, highlights and KPI metrics), the deep teal editorial palette, multi-column card grids, segmented and horizontal allocation bars, printable checklists, layered architecture diagrams, numbered process steps, dark/light code panels, status-pill tables and chart target lines — wired end-to-end through the chat document tools.
- **Self-learning procedural playbooks (`apps/desktop`):** Reusable preferences and workflow corrections stage approval-gated plain-text `SKILL.md` updates with full diff previews inside Settings → Skills (hidden completely when nothing is pending), rejecting secrets, permission escalations and silent overwrites while preserving disabled status and project scope.
- **Proactive business operations (`apps/desktop`):** Added Marketing Manager, Sales & Outreach, and Operations & Admin specialist templates, a quiet client & quote follow-up ledger with buyer-phrasing insights and strict project/classification isolation, plain-English standing rules folded cleanly inside Automations, and two newly documented connections (Mailchimp and Xero — 50 curated integrations in total).
- **Project continuity, portable backups & coding reliability (`apps/desktop`, `packages/chat-runtime`, `packages/evals`):** Fresh chats inside a project now recognise recent verified-safe project chats and saved documents when you refer to earlier work, Settings → Memory exports a redacted full portable JSON backup alongside `MEMORY.md`, long coding sessions pin a lossless Structured State Ledger across compaction, and added parallel verified candidate selection, a four-pillar quality benchmark lab and an always-on headless background runner CLI.
- **Mobile parity (`apps/android`, `apps/ios`):** Added live Plan checklists matching Desktop on Android and iPhone, expanded general everyday photo lookups to work across public topics with Wikimedia Commons fallback even when the Mac is off, aligned phone-to-Desktop rich-card sync formatting, and tightened Android's Wikimedia HTTP timeout to 1.4 seconds.

### Fixed

- **Privacy & cross-device reliability:** Extracted sentence-start personal names and multi-word project titles across Desktop, Android and iPhone so personal names never reach external photo searches, prevented coding-session streamed output from disappearing during retries or rate limits, persisted standing orders and follow-up monitor toggles across restarts, and tightened `site/robots.txt` to protect sign-in and shared-invite paths and opt out of bulk AI training scrapers.

## 0.10.38 (2 January 2027)

- Project pages show documents made in that project. A phone without a project selection starts in Recent chats.
- Android follows the Mac's coding plan, accepts guidance mid-reply, and keeps follow-ups queued until the Mac is ready. Build replies use the current mode.
- Follow-ups can make styled PDFs directly from saved HTML and inspect the rendered drawings.
- Rich answers support collection cards, attributed photos and serving calculations. Phone map cards show relative locations, with directions in the maps app.
- General photo searches use a fixed list of public subjects. Phone card renderers only use images and product links from verified reply content.
- Conflicting quote labels trigger a request to distinguish the quotes. Temporary chat instructions stay out of automatic memory.

## 0.10.37 (1 January 2027)

- New Android chats start without the last coding folder. Ordinary replies now finish with an answer, including when research runs reach a limit.
- With Always Allow enabled, public browsing opens in an isolated session. Signed-in Chrome keeps its site permissions.
- PDFs and Word documents support labelled layouts, dimensions and exploded views. Failed drawing exports explain what happened.
- Opt-in calendar preparation flags upcoming meetings and deadlines. Completed drafts are easier to read and copy on Android.
- Automations exclude Claude subscription plans. Scheduled instructions stay out of automatic memory.
- Quota exhaustion shows a message about model limits.
- Teyrin reviews new documents for consistency, calculations and missing evidence before handing them over.

## 0.10.35 (31 December 2026)

### Added

- **Connected apps follow you to your other computers (`apps/desktop`, `packages/cloud-sync`):** with a plan, an app you connect on one computer appears on the others by itself. Fixed keys travel end-to-end encrypted. Sign-ins that renew themselves stay in Teyrin Cloud's encrypted vault, and another computer borrows short-lived access. Google Workspace, programs that run on one computer and permission choices stay where they are.

### Fixed

- A second computer signed in to a different GitHub or Microsoft account could be given the first computer's account, and disconnecting there could remove the first computer's cloud copy.

## 0.10.34 (31 December 2026)

### Added

- **Sign in with a passkey (`services/billing`, `site/sign-in`, `packages/cloud-sync`, `apps/desktop`, `apps/android`, `apps/ios`):** people with a plan can add a passkey once, then bring their plan and synced chats to another computer or phone with a fingerprint, face or PIN. It is optional, and one computer still needs no sign-in.
- **Pair a computer later on iPhone (`apps/ios`):** Settings can now pair a computer without clearing the app first.

### Changed

- **Natural voice is on by default (`apps/desktop`, `apps/android`, `apps/ios`):** Plus and Pro subscribers hear it without turning anything on. Private, Incognito, Google and on-device chats, and languages other than English, use the device's own voice. Voice mode on a computer now answers out loud from the start.
- **Simpler phone Settings (`apps/android`, `apps/ios`):** plan, sync, memory and voice are grouped in plain words, and codes and keys are folded away.
- **Linux is a public beta**, no longer labelled a preview. It has had the same features as the Mac version since 0.10.5.
- The website, `llms.txt` and store listings describe what Teyrin does today.

### Fixed

- Memory saves ordinary facts without marking everyday phrases such as "home office" sensitive, files with any name open on the phone, and Teyrin can read back its own PDFs.
- Messages on iPhone, such as a pairing link that isn't valid, now appear while Settings is open. Before, Settings closed and the message was lost.
- Android voice chat could repeat an earlier reply.

## 0.10.33 (31 December 2026)

### Added

- **Fast automatic multi-device sync (`services/sync`, `packages/cloud-sync`, `apps/desktop`, Android `1.5.18`, `apps/ios`):**
  - Desktop changes now push within about five seconds and check for updates every 20 seconds while in front (every minute in the background, plus on focus and wake) using the lightweight `GET /v1/sync/pull?...&peek=1` endpoint.
  - Android and iOS perform a full sync on open and check every 20 seconds while on screen (deferring active replies) and stop completely when backgrounded.
- **Free models section & OpenRouter routers (`apps/desktop`, Android `1.5.18`, `apps/ios`):**
  - Added a dedicated Free section in the model picker with daily-limit and training notices (never chosen by default, never sent photos or Google data) and friendly names for OpenRouter Auto, Auto Code and Free.
  - Standalone Android and iOS refresh OpenRouter's public free-model list every six hours without sending a key.
- **iPhone full feature parity (`apps/ios`):**
  - Added nested foldable projects, collapsible/searchable model picker with favourites and Free models, drawn charts/product cards/place lists, automatic background memory saving with Undo and sensitive-fact prompts, Region & Units sync, today's date and country-aware place lookup, unfinished-answer Try again, expandable Used memory pills, automatic plan setup with single plan+sync code, past-chat search, exact VAT/delivery quote calculations, smooth streaming and card placement, generated-image cross-device cards, queued in-flight and offline waiting messages, and computer connections sharing.

### Fixed

- **Two-computer & phone project sync (`apps/desktop`, Android `1.5.18`, `apps/ios`):**
  - Merged computer and cloud project copies on phones into one nested tree (`ProjectCopies.kt` / `ProjectCopies.swift`).
  - Carried project moves, un-parenting, renames, archive/restore and chat moves between computers (`followsPlaces`, `parentProjectId`, `formerIds`), stopped endless re-uploading after continuing a chat, and stopped sync from switching the active project.
- **Light theme, memory accuracy & everyday polish (`apps/desktop`, Android `1.5.18`, `apps/ios`):**
  - Updated Android and iOS light mode to match desktop's white and cool greys (enforced by `check:visual-tokens`).
  - Preserved passing-fact end dates across cloud sync, fixed replaced-fact tombstones so new facts are not deleted, stopped Android from calling paid small models for memory on free OpenRouter models, ensured clearing a cloud plan on a phone sticks, and passed chosen currency and date style to models on Desktop and Android.
  - Joined clashing helper edits in coding teams, added saved open items to Chief of Staff briefings after model output, explained why Incognito chats cannot use Chrome, fixed resting-mouse selection hijacking in the model picker and command search (`mouse-moved.ts`), protected the owner profile from truncation ahead of long web pages on small local models, and closed `openrouter/free` privacy and music-model "Free" label gaps.

## 0.10.32 (31 December 2026)

### Added

- **End-to-end encrypted project sharing by link (`apps/collab-web`, `packages/collab-protocol`, `services/phone-link`, `apps/desktop`):**
  - Owners can share a project by link, choose what to show, allow read-only or read-and-message access, and set a 1-, 7- or 30-day expiry. Guests open the share page at `teyrin.app/share/` via the phone link's new `/v1/guest/` route; guest messages never run anything.
- **Model picker, product/set-up cards & Android `1.5.17` (`apps/desktop`, `apps/android`):**
  - Added collapsible service groups, search and favourites in the model picker on Desktop and Android `1.5.17 (31)`.
  - Added verified product and set-up cards (`teyrin-cards`) drawn on Desktop and Android (`DrawnAnswerCards.kt`), alongside drawn charts and place lists on Android.
- **Hourly checks, picture generation, chat import & text sizing (`apps/desktop`, `packages/scheduler`):**
  - Added hourly recurring automations (every 1 to 12 hours) with per-run and daily cost caps and quiet repeat checks when nothing changed.
  - Added picture generation and editing via OpenRouter keys (`data_collection: "deny"`, zero-data-retention when confidential) and picture generation on Desktop via the paid Teyrin plan (`/v1/images`).
  - Chat import now accepts ChatGPT and Claude `.zip` exports directly (up to 10,000 chats, keeping original dates and skipping duplicates).
  - Restored desktop text to its designed 14px / 15px / 13px scale and added a Compact option in Settings → Appearance.

### Fixed

- **Android project routing & visual design audit (`apps/android`, `apps/desktop`):**
  - Fixed Android replies going to the currently selected project instead of the chat's own project and code folder.
  - Applied visual design audit improvements including stacked approval buttons and starters at large text, a scrolling Android welcome screen, a centred jump arrow, file-named Cancel-first discard prompts, no green "Reconciled" label on interrupted merges, reduced-motion fade removal, and active page markers.
- **Everyday reliability & consistent AI services (`apps/desktop`, `packages/chat-runtime`, `packages/model-fabric`):**
  - Auto now prefers the Teyrin plan first across quality levels (except where pinned, or where Maximum chooses a stronger paid model).
  - Kept cards visible in Incognito and Private chats (`finalContent`), kept instructions/tools and responses consistent across DeepSeek, OpenRouter, AllModels and the Teyrin plan, and ensured unticked welcome-screen accounts stay off.
  - Fixed `agents.run` helpers using isolated memory stores with returned source links, removed sidebar clutter and `$0` plan labels from Compare, routed translation off the quick model, allowed specialists to use the owner's plan on direct asks, prompted up front for `"Allow my plan"` on plan-only automations, saw commits through when asked (`asksForCommitV1`), eliminated duplicate `"(sync copy)"` chats, clarified offline and 401/402 Teyrin plan errors, and updated `docs/PRIVACY.md` and `site/privacy.html`.

## 0.10.31 (30 December 2026)

### Added

- **Richer everyday answers with charts, styled worldwide maps & early photos (`apps/desktop`, `services/places`):**
  - Added interactive line and bar charts (`teyrin-chart`) with tooltips, legend filters and table views for non-coding turns.
  - Added styled worldwide maps (`teyrin-map`) with numbered place pins, photos and links for places named in answers, backed by a shared caching service at `places.teyrin.app` (with direct fallback until the map finishes copying).
  - Photos and weather cards now appear as soon as they arrive, before the first word of the reply (`chat.early_card`); phones receive charts and maps as readable tables and lists.
- **Non-destructive chat versions (`packages/context-engine`, `apps/desktop`):**
  - Editing or regenerating a message keeps the previous version and shows `‹ 2 / 3 ›` navigation without deleting stored history.
- **Automatic plan, sync & connection setup (`apps/desktop`, `docs/PRIVACY.md`, `site/privacy.html`):**
  - Subscribing now automatically enables Cloud Sync, encrypted AI model key sync, and one-switch phone connection sharing; "Add a computer" issues a single setup code carrying the plan and chat key (while Business colleague codes never carry the owner's key). Existing subscribers see one explicit opt-in card. Updated privacy disclosures in lockstep.

### Fixed

- **Dependable Auto routing for everyday chat (`apps/desktop`, `services/billing`):**
  - Preferred paid plan models and connected accounts over the free starter model for quick questions, raised the free starter output limit in `teyrin-billing` to `8,192` tokens, fixed empty-reply fallback across all `auto:*` levels (`auto:economy`, `auto:maximum`, etc.), ranked `<=14B` local models behind healthy cloud models on Auto, named the chosen Auto level in reply disclosures, and expanded `weather.forecast` to seven days including weekend names.
- **Diagrams, browser forms, memory flush & everyday reliability (`apps/desktop`):**
  - Rewrote Mermaid flowchart and sequence diagram layout so labels wrap cleanly without overflowing boxes or dropping loops.
  - Fixed second Incognito messages, research tool-withdrawal errors, page-reading allowance exhaustion, holiday/meal plans misclassified as coding plans, and hidden-file diagram promises.
  - Made browser form inspection/filling handle text boxes, checkboxes, radio buttons, and downloaded files (`read: true`) cleanly with clear approval cards, nudged replies that stop short with only promises, flushed memory immediately when switching chats, joined rules into numbered Word lists, improved quick-search ranking, excluded skipped welcome-screen plans from the model picker, and cleared cost on stopped replies.

## 0.10.30 (30 December 2026)

### Added

- **Automatic background memory saving & direct Mac↔Phone sync (`packages/contracts`, `packages/memory`, `packages/founder-state`, `packages/companion-protocol`, `apps/desktop`, Android `1.5.16`):**
  - Added batched background memory extraction from the owner's own words only (20-second quiet timer, off switch, never reading web pages, files, emails, Incognito, Private Vault, or isolated Google chats), including small background routes on signed-in Claude (`haiku`) and ChatGPT (`gpt-6-luna`) accounts.
  - Clear everyday facts save automatically with **Saved · Undo**; replaced or retracted facts show **Removed · Undo** with persistent undo suppression; sensitive facts (health, allergies, disabilities, beliefs, finances, and similar details for anyone mentioned) stay in temporary memory only behind **Remember this?**; passwords, PINs, API keys, bank/card/IBAN, and ID numbers are blocked everywhere including `memory_save`.
  - Shared personal memory across projects with `[Project: <name>]` labels for project facts, cross-project past-chat search defaulted on for new users (with a one-time prompt for existing users), and direct encrypted Mac↔Phone memory sync (`/api/v1/memories/sync`, `/undo`, `/pending/respond`, live WebSocket notices) without requiring Cloud Sync.
  - Added expandable **Used** memory pills under answers showing source chat title, date, project, and a jump button, kept provider-native web search enabled alongside saved memories (with strict privacy exclusions for health, personal names, finances, and file contents), and updated `docs/PRIVACY.md` and `site/privacy.html`.

### Fixed

- **Automatic memory reliability fixes (Mac & Android `1.5.16`):**
  - Prevented background saving from overwriting concurrent owner edits, scoped `"remember that..."` strictly to the message it appeared in, ensured the model's `sensitive` flag can only add caution, excluded local-only/confidential/restricted facts from background prompts (routing confidential messages to local models only), deduplicated rephrased facts across Mac and phone, persisted unread extraction queues encrypted across Mac restarts, avoided repeated notices on phone-link restarts, and kept health details out of web searches unless asked.
- **Everyday chat, quote accuracy, sync & UX polish (`apps/desktop`, Android `1.5.16`):**
  - Rejected past events in everyday outing answers and prevented unrelated past outing chats from hijacking short follow-up turns (including Bullions Farm / Gibside follow-ups).
  - Rendered bare `<br>` HTML tags as clean line breaks on Desktop and Android, split web-read vs browser-step activity labels, fixed negative temperature range formatting (`-2 to -1°C`), suppressed robotic preference meta-talk and bottom duplicate Sources lists, and added smooth frame-paced answer streaming with gentle auto-scroll.
  - Added deterministic integer minor-unit VAT & delivery quote comparison, verdict-first placement of weather/photo cards on Android, width-aware tables and cleaner chart labels, bare/table preview stripping across Mac and Android, Cloud Sync handoff forwarding and explicit 1-click setup, auto-hiding recovery keys and transfer codes, and reconciled 3/3/5 plan device counts across Desktop, licensing, and Android `1.5.16 (30)`.

## 0.10.29 (30 December 2026)

### Added

- **Worldwide Region & Units with cross-device Cloud Sync (`packages/founder-state`, `packages/local-state`, `apps/desktop`, Android `1.5.15`):**
  - Added **Region & Units** settings (**Appearance → Region & Units** on Desktop; **Settings → Region and units** on Android) covering unit system (`auto`, `uk`, `metric`, `us`), region country, display currency (`AUTO`, `GBP`, `USD`, `EUR`, `AUD`, `CAD`), and date format (`auto`, `dmy`, `mdy`, `iso`).
  - Wired live Region & Units formatting across Desktop weather cards, Plan & Usage, Safety spending, Automations, Mission Control, orchestration budgets, Backup, Cloud Sync, App Updates, model catalogues, chats, memory timestamps, shared projects, and Git panel (keeping `"AUTO"` truthfully in USD for API billing until the owner picks another display currency).
  - Synced Region & Units preferences end-to-end encrypted across Mac and Android via existing `favourite_models:prefs_regional_v1` records with last-write-wins timestamps (untouched defaults never overwrite saved choices, zero server schema changes).
- **Simplified plan, checkout & billing copy (`packages/licensing`, `services/billing`, `apps/desktop`, `site/`):**
  - Removed raw wholesale USD figures and fixed UTC block formulas from plan cards, usage rows, checkout pages, and website copy in favour of percentages and request counts; removed leftover `$0.05 per UTC day` text from `cloud_sync` refusal and updated image/speech/transcription refusal messages from retired plan names to Plus, Pro, and Business.

### Fixed

- **Trust, privacy, citation & opening-hours hardening (`packages/founder-state`, `apps/desktop`, Android `1.5.15`):**
  - Blocked person+shop spatial lookups and bare chain brand lookups from outbound web prefetch, weather geocoding, and place galleries (asking locally for town/branch clarification with zero outbound calls), plus blocked weather idioms (`"under the weather"`) and vague local suffixes (`"Sarah's bakery in town"`).
  - Excluded provider-native web search whenever saved personal memory context applies, with matching disclosures in `docs/PRIVACY.md` and `site/privacy.html`.
  - Persisted verified citation URLs, titles, and claims across reopen, sync, and Markdown/DOCX/PDF export, labelling missing-URL markers honestly as `Unverified` and stripping stray `[[source:...]]` placeholders outside code blocks.
  - Added opening-hours × weather window intersection, fixed inverted `"closed Mondays except bank holidays"`, split comma-separated seasonal hours, handled parenthetical/period/comma closures, scoped seasonal last-entry hours strictly to the matching clause, handled afternoon shorthand (`1-5pm`), and scoped evidence filtering to `requestedDay`.
  - Fixed international city/state disambiguation across Mac and Android (`Perth, WA` vs `Seattle, WA`, `Berlin, DE` / `Munich, DE`, `Northumberland, PA` under UK overrides) and prevented duplicate feels-like ranges, `°F` double-conversion, decimal rounding bugs, and non-temperature range conversions (`20-30% rain`, `10 to 12 km/h`, `9–5`).
- **Quiet-day Chief of Staff briefings & everyday chat tone (`apps/desktop`, Android `1.5.15`):**
  - Stopped Chief of Staff from feeding its own prior `kind === "briefing"` log back into the next brief, skipped AI synthesis on quiet days (`"Ready when you are."` / `"All quiet today."` with source-accurate connected inbox/calendar wording), filtered empty placeholder bullets while preserving real actionable `"No ..."` items, and removed standalone `Commitments: off` clutter on quiet cards.
  - Updated everyday chat prompts on Mac and Android to lead straight with the direct answer (no tool-narration preamble such as `"I've got the live weather..."`) and weave the 1–3 most relevant remembered facts naturally without announcing `"from your saved memories"`.
- **Android-to-Mac direct routing & cloud follow-ups (`apps/desktop`, Android `1.5.15`):**
  - Fixed `direct:<provider>:<model>` route parsing on both Android (including `mistral` and `deepseek` and outbox sanitization) and Desktop (`normalizeCompanionChatRoute`).
  - Stripped echoed `teyrin-weather`/`teyrin-gallery` blocks from follow-ups, normalised cross-device weather keys, isolated `Try again` strictly to original message attachments with completed side-effect non-replay, and guaranteed blank non-streaming/tool-loop replies throw empty-reply errors so single retry and `outcome = "failed"` trigger reliably.
  - Built and signed Android `1.5.15 (29)` Play bundle.

## 0.10.28 (30 December 2026)

### Added

- **Account web search & lighter chat payloads (`packages/model-fabric`, `apps/desktop`):**
  - Signed-in Claude and ChatGPT desktop accounts now use their own built-in web search first (with Teyrin's `web.search` / Brave Search as backup), while staying off for coding, Project, Google Workspace isolated, Incognito, Private Vault, attachment, sensitive-text, and post-private-tool chats. Updated `docs/PRIVACY.md` and `site/privacy.html` in lockstep.
  - Added compact tool schema type signatures for CLI accounts and everyday lean document tool schemas when no files, project, or document talk are present (roughly halving prompt overhead for simple questions).
- **Live Mac ↔ phone chat sync & unfinished-answer clarity (`packages/companion-protocol`, `apps/desktop`, Android `1.5.13`):**
  - Open desktop chats now refresh live when messages arrive from a paired phone (guarded against out-of-order reloads), keep unsaved error drafts visible, and wait cleanly behind in-flight phone replies instead of refusing concurrent messages.
  - Stopped, interrupted, and failed answers now explain what happened on Android with a **Try again** button, and Stop is no longer logged as an error.
  - Marked Android microphone and location hardware features as `required="false"` so devices without them can install from Google Play.

### Fixed

- **Opening-hours exceptions, future closures & UK place lookups (`apps/desktop`):**
  - Evaluated `"open daily except ..."` exceptions by the day named (including Christmas Day, Boxing Day, New Year's Day, and weekdays) and ignored closures inside `"closed <date> ... reopens <date>"` that have not started yet.
  - Restored the quick route for well-known UK/global parks, halls, hills, bays, and towns while keeping two-word personal names private, added English county weather fallbacks (`Kent`, `Norfolk`, `Suffolk`, `Essex`, `Surrey`, `Sussex`, etc.), and supported `"place, area"` geocoding (`"Lewisham, London"`).
- **Billing supplier start timeout & clean error codes (`services/billing`):**
  - Added a 45-second supplier start timeout (`SUPPLIER_START_TIMEOUT_MS = 45_000`) with automatic failover on silent suppliers (started streams are untouched), mapping timeouts to HTTP `504 supplier_timeout` and transport/redirect errors to HTTP `502 supplier_unavailable` with reservations cleanly released.
- **Pre-release review hardening (`packages/model-fabric`, `apps/desktop`):**
  - Preserved distinct Claude assistant messages around non-streamed native `WebSearch` events without dropping follow-up text, scoped opening-hours exception checks before `"closed"`/`"shut"` only to the main clause, blocked native CLI search inside Project chats, and added monotonic sequencing on desktop companion hydration.

## 0.10.27 (29 December 2026)

### Added

- **First-class Brave Search on Mac, opt-in Cloud Search & mobile standalone parity foundations (`services/billing`, `services/sync`, `packages/contracts`, `packages/research-fabric`, `packages/model-fabric`, `apps/desktop`, Android `1.5.12`, iOS):**
  - Added direct Brave Search support on Mac (`safeStorage`/`secret-broker`, Settings → Models → Web search, `#1` in automatic search ranking) alongside strictly opt-in Teyrin Cloud Search (`/v1/search` and `/v1/fetch` with zero billing contact on fresh installs or when Free Starter is off, 1.5-second pass timeout, 10-minute failure cooldown, and isolated daily pools of `1,000` free and `2,500` paid requests).
  - Built Phase S2.5 cloud service foundations across `services/sync` and `services/billing`: opt-in encrypted cloud connectors with digest-pinned Rule 3 approvals, zero-content push device registry, 24/7 read-only scheduled briefings, single-authority vault migration (`/v1/cloud-owner/migrate`) with `sync_vault_members` shared-vault detection, cross-worker atomic mobile device reclaim leases (`store_reclaim_leases`), hash-free 30-day `free_daily_totals`, and zero-PII owner subscription alert deduplication (`owner_alert_events`) plus `/v1/internal/stats`.
  - Added `BILLING_INTERNAL_URL` configuration on `teyrin-sync` and provisioned encrypted internal sync↔billing and cloud-connector keys (external Apple/Google store webhooks, FCM/APNs push, and owner alert email/webhook remain optional until configured).
  - Preserved Ollama Qwen 3 / Qwen 3.5 thinking on coding, research, and high-effort turns via `ProviderInvocationOptionsV1.thinkingStallTimeoutMs`, with a 20-second thinking-stall retry on quick turns.

### Fixed

- **Everyday chat accuracy, privacy & safety hardening (`apps/desktop`, `apps/android`, `apps/ios`):**
  - Replaced finite first-name allowlists with a fair surname-like place-word rule across quick weather and gallery lookups while keeping known UK landmarks fast, blocked personal/private/crisis prompts and ambiguous names (`Stanley`, `Chester`, `Preston`, `Lincoln`, `Perth`, `Kingston`), resolved global capitals/metropolises accurately, and added verified UK constituent nation, Crown Dependency, and attraction/broad-region weather fallbacks (`Cornwall`, `Lake District`, `Northumberland`, `Gibside`) shared with the direct weather tool.
  - Upgraded opening-hours and dog-policy evidence checks to handle clause-scoped weekday checks, `1990+` stale years, `"closed until"`, `"reopens"`, and `"open every day except"` ranges, non-destructive one-word follow-up clarifications, scoped superseded-draft decontamination, and surgical assistant-only `teyrin-gallery` legacy base64 cleanup.
  - Hardened single-PC vs shared-vault sync switching (`ownerScopeSharedUnverified` auto-clearing after solo confirmation, zero-network `status()`, bounded 5s incremental vault-transition probes, resumable encrypted setup keys, and multi-device old-vault briefing pause copy).
  - Fixed Android narrow-screen table wrapping, citation pill clamping, `[[source:ID]]` stripping outside code spans/fences, offline rich-card resilience, and standalone Incognito wording/footer (`"Incognito · Requires paired computer"`).
  - Updated `docs/PRIVACY.md` and `site/privacy.html` in lockstep with Wave 1–9 disclosures.

## 0.10.26 (29 December 2026)

### Added

- **Everyday chat speed, Cloud Search & verified visual cards (`services/billing`, `packages/research-fabric`, `apps/desktop`, Android `1.5.11`, iOS):**
  - Enabled Teyrin Cloud Search (`/v1/search`) backed by Brave Search with Tavily fallback, strict subscription validity checks, computer-limit enforcement, atomic D1 daily rate limits (`15`/day Free Starter, `150`/day paid plans, `2,500`/day global cap), and automatic quota refunds on upstream failure.
  - Added fast personal everyday routing (`EVERYDAY_PERSONAL_JUDGEMENT_GUIDANCE_V1`), compact Open-Meteo `teyrin-weather` cards (09:00+ tomorrow windows with rain and wind detail), verified public attraction `teyrin-gallery` photo cards (`upload.wikimedia.org` & `thumb.wikimedia.org` with tracking params stripped and inline CSP thumbnails on Desktop), and `teyrin-bars` value-comparison cards.
  - Expanded privacy disclosures (`site/privacy.html`, `docs/PRIVACY.md`, Settings → Web search) to name Teyrin Cloud Search (Brave Search / Tavily fallback), Exa, DuckDuckGo, Wikipedia, Open-Meteo, and Wikimedia Commons.

### Fixed

- **Security, safety floor & runtime hardening (`packages/research-fabric`, `services/sync`, `apps/desktop`, Android `1.5.11`, iOS):**
  - Hardened the Working Without Asking (`bypassPermissions`) safety floor across shell commands (`terraform destroy`, `gh repo delete`, `dropdb`, `kubectl delete`, `git push --force`, `docker compose down -v`, output redirection clobbers, `stripe refunds`), recursive MCP arguments/GraphQL mutations, and unannotated non-read MCP tools.
  - Replaced backtracking HTML regexes in `readableHtmlTextV1` with a linear O(n) state-machine scanner (2 MB adversarial inputs finish in milliseconds).
  - Scoped explicit family/pet memory slots (`user.family.pet.dog` vs `cat`) cleanly, isolated coding and third-party questions from household/savings memories (including inside `memory_search`), and preserved connected service/browser booking tool availability.
  - Enforced strict public-attraction photo privacy (zero lookups for personal names, legal/medical topics, support groups, or addresses), stripped AI-authored `teyrin-gallery` fences, kept sanitised public `web.search`/`web.fetch` working when attaching confidential screenshots, repaired missing or malformed streamed rich cards before persistence, protected paired-phone auth stores across transient keychain errors, preserved `.env.local` during idle worktree cleanup, and enforced per-subscription Cloud Sync namespace (`16`) and storage (`250 MB`) quotas.

## 0.10.25 (28 December 2026)

### Added

- **Quiet Chief of Staff & Automations overhaul (Desktop, Android `1.5.10`, iOS):**
  - Reorganised Automations around a calm briefing card (`Today`, `Waiting on you`, `Open commitments`, `What moved`), clear `Needs you` approvals, scheduled tasks, and collapsed disclosures for `Watch`, `Specialists`, and `Coding team runs`, fixing Android's vertical `SectionLabel` spacing bug and adding a subtle Daily Brief button and sheet on iOS Home.
  - Added read-only, Google-isolated specialist tooling (`specialist-tools.ts`, up to 3 observations / 5 attempts) with strict capability-based specialist routing and AI-synthesised briefings with deterministic offline fallback.
  - Added conservative stale temp-run cleanup and manual **Discard** / **Clear stale** actions with confirmation dialogs, ensuring real user repositories are never deleted and missing-worktree runs cannot be merged or inflate badge counts.
  - Added opt-in local follow-up commitment scanning (`monitors.commitments`, off by default) across eligible non-archived, non-isolated chats, tracking multiple open promises per conversation and resolving items only on explicit unique matches rather than absence from a scan.
- **Per-source & per-account coverage honesty (`packages/founder-state`, `packages/companion-protocol`, `apps/desktop`, Android, iOS):**
  - Checks Google and Microsoft mail and calendar independently with explicit per-source/per-account outcomes (`fresh`, `off`, `paused`, `never_checked`, `stale`, `partial`, `failed`, `unavailable`, `not_connected`, `demo`), surfacing consequence-first warnings with last-checked times and Retry actions, and refusing falsely quiet `"Everything is quiet today."` summaries when coverage is incomplete or approvals are waiting.
- **Durable shared proposal execution & stale-dismiss protection (`apps/desktop`, Android, iOS):**
  - Persists deterministic proposal IDs and durable pre-execution `claimed` records (with a 5-minute active-claim lease and restart reconciliation to `interrupted`) before running approved actions, rejecting stale overwrites of `claimed` or `completed` items, keeping finished drafts visible as `Draft ready` until explicitly hidden, and guarding mobile refreshes against stale responses across pairing/demo switches.
- **Website & Connections parity:**
  - Reached **48/48** parity on the Connections page against the desktop connector directory, added Slack, Asana, and HubSpot logos, updated `Connections` navigation across all 23 site pages, and refreshed README and site copy for the quiet Chief of Staff experience.

### Fixed

- **Google Workspace consent, routing, pagination & onboarding polish (`packages/google-connector`, `apps/desktop`):**
  - Disabled `include_granted_scopes`, drove consent confirmation copy directly from exact requested scopes, widened calendar pagination (up to 250 active events / 10 pages with secondary calendar support and structured metadata headers), tightened implicit account-access detection so ordinary prompts no longer trigger Google isolation, and preserved typed route-blocked errors with recovery actions.
  - Fixed calendar and connector result byte clamping (`<= 65,536` bytes with displayed/omitted counts), safe `ENOENT`/`ENOTDIR` checks during worktree cleanup, and refreshed first-launch onboarding with three clear starting options.

## 0.10.24 (28 December 2026)

### Added

- **Auditable Google Workspace AI/ML data isolation (`packages/founder-state`, `apps/desktop`):**
  - Durably and monotonically marks any conversation that accesses Gmail, Google Drive, or Google Calendar so isolation persists across turns and restarts and can never downgrade.
  - Enforces a strict fail-closed 5-route allowlist across four independent layers (pre-flight explicit-route check, Google tool stripping on non-compliant routes, Auto/explicit/subagent allowlist filtering, and final outbound egress gate including Round 1): `ollama` (strict loopback-only local/offline), `teyrin` (DeepInfra commercial Zero Data Retention), `openrouter` (with `:free` models stripped and forced `provider: { data_collection: "deny", zdr: true }`), `anthropic` (commercial paid API), and `openai` (commercial paid API).
  - Hard-blocks 13 non-compliant routes (`deepseek`, `google`, `mistral`, `alibaba`, `minimax`, `nvidia`, `allmodels`, `generic`, `claude-cli`, `codex-cli`, `gemini-cli`, `antigravity-cli`, `opencode-cli`) before data leaves the computer, recording secret-free `[google-workspace-isolation]` audit log events.
  - Automatically excludes Google Workspace isolated conversations from Cloud Sync, automatic memory extraction, cross-conversation recall, web search/fetch, background compaction, background vision description, and multi-agent Orchestrate.
  - Displays a visible `"Google Workspace protected · Non-training / ZDR only"` badge inside isolated chats and AI data isolation policy notices in Settings → Connections → Google Workspace (before and after connecting).

### Changed

- **Privacy Policy & Google Limited Use disclosure (`site/privacy.html`, `docs/PRIVACY.md`):**
  - Added Google's exact affirmative Limited Use compliance statement, explicit allowed/blocked AI routes table, self-hosted/offline Ollama disclosure, and accurate `calendar.events` create-only wording.

## 0.10.23 (28 December 2026)

### Added

- **General-purpose Word reading, editing, and branded creation (`packages/file-extraction`, `packages/office-writer`, `apps/desktop`):**
  - Richer Word extraction with `mc:Choice`/`mc:Fallback` deduplication plus trailing `Headers & footers`, `Diagrams & SmartArt`, and `Document structure` sections (1-based table/picture numbering and highlighted paragraphs).
  - Upgraded in-place Word editing: 200-operation batches, `append_table_rows`, `insert_table_row` (`rowCells`), `delete_table_row` (refusing the last active row), `highlight_text`, `clear_highlights`, `replace_diagram_text` (SmartArt `data*.xml`/`drawing*.xml` + DrawingML shapes/text boxes), header/footer `replace_image`, inline `==highlight==`, strict OOXML run formatting, and `<w:updateFields w:val="true"/>` so Word refreshes tables of contents automatically on open.
  - Branded Word creation across all document types: up to 1,500 blocks, running headers with scaled logo and version text, cover pages with company/client logos and control tables, real Word tables of contents, shaded section banners, key-value detail grids, red danger callouts, custom check/arrow/square/dash bullets, page breaks, and a deterministic SVG renderer (`org_chart`, `flowchart`, `process`, `timeline`) rasterised to crisp PNGs with dynamic box heights for multi-line subtitles.
- **Desktop Phone Link migration banner (`apps/desktop`):** Added a one-click prompt in Settings → Mobile to switch from Tailscale Serve to Teyrin's built-in direct Phone Link when Tailscale is still active.

### Fixed

- **Word document integrity & Round 6 review fixes (`packages/office-writer`, `apps/desktop`):**
  - Pre-validated row widths atomically before appending or inserting table rows, refused template rows containing merged cells (`w:vMerge`, `w:gridSpan > 1`) or nested tables, and rebuilt cloned cells cleanly from direct run styles only (ignoring hyperlinks) so omitted multi-paragraph cells stay completely blank and never leak prior notes or links (verified via LibreOffice PDF rendering).
  - Tracked standalone row insertions and deletions (`<w:trPr><w:ins>`/`<w:del>`) and skipped detached nodes during settlement so accepting or rejecting row additions, insertions, and deletions preserves exact row counts, order, and multi-paragraph text with zero empty ghost rows.
  - Deferred SmartArt XML writes and refused tracked edits (`trackChanges: true`) that touch SmartArt diagrams, DrawingML shapes, or text boxes before mutating or saving, naming every affected part.
  - Restricted highlight and text-colour formatting on `replace_text`, `replace_paragraph`, and `replace_table_cell` strictly to newly replaced/inserted spans so pre-existing identical text is untouched and rejecting tracked edits restores original unhighlighted text.
  - Deduplicated repeated trailing `(edited)` filename suffixes when revising an already-edited artifact.
- **Claude Code CLI connector discovery & Chat-mode reuse (`packages/model-fabric`, `apps/desktop`):**
  - Stripped wrapped HTTP 502 error JSON noise and ANSI sequences during `claude mcp list` parsing and increased discovery timeout from 12s to 25s.
  - Fixed Chat mode dropping to `--strict-mcp-config` when no coding folder was open by provisioning an empty read-only sandboxed temporary directory, keeping Claude Code connectors (such as Microsoft 365) accessible in both Chat and Code modes.
- **macOS sandbox containment & Android polish (`packages/model-fabric`, `apps/android` 1.5.9):**
  - Hardened the macOS Seatbelt profile to deny reads under `/Volumes` outside the owner-granted workspace folder.
  - Added horizontal safe-drawing insets on Android (fixing landscape edge/menu clipping), updated standalone Cloud Chat status pills (including open-chat top bars) to display `"Cloud chat active"`, and added clearer unpaired cards in Settings and Connections.

## 0.10.22 (28 December 2026)

### Changed

- **Faster everyday general chat on signed-in subscriptions (`apps/desktop`, `packages/model-fabric`):**
  - Casual everyday chat prompts on signed-in subscription CLIs now automatically route to each provider's fast-tier model (`gemini-4-hydrogen-low`, `haiku`, `gpt-6-luna`, `gemini-3.8-flash`) with `--effort low` and `--resume` session reuse across tool rounds.
  - Full flagship models and full reasoning depth remain unchanged for coding, research, thorough/plan/max-quality turns, explicit model picks, saved custom CLI defaults, pooled interactive sessions, and short follow-ups inside complex conversations or conversations that previously used a stronger model.
  - Reuses turn-scoped local CLI adapter instances across tool rounds so session caching and binary discovery persist throughout a reply.
- **Faster, cleaner web search (`packages/research-fabric`, `apps/desktop`):**
  - Added immediate process-wide cooldowns when search backends rate-limit (Exa MCP soft rate limits and DuckDuckGo HTML HTTP 202), removed wasted retry sleeps, and tightened everyday chat search budgets without unnecessary page-fetch fan-out — eliminating `"temporary error"` and `"search reached its limit"` messages in everyday replies.

### Fixed

- **Strict quote-comparison tool schema (`apps/desktop`):**
  - Replaced the remaining JSON Schema type-array fields in `documents.compare_quotes` with single-type fields (optional numeric `amount`, string `sourcePage` and `sourceRow`), preserving numeric reference normalisation and unresolved unpriced rows (`null`, never `£0.00`).
- **Per-message shared-transcript isolation & Cloud Chat citation hygiene (`apps/android` 1.5.8, `apps/ios` 1.0.0 Build 3):**
  - Stored message provenance per message alongside message content so a streamed paired-computer reply arriving on a shared chat can never promote earlier cloud-vault messages to computer origin across sign-out, manual vault switch, mid-reply switch, pairing handoff, or cold restart.
  - Replaced blank/unmatched `[source]` pills on Android, stripped internal `[[cite:...]]` markers from direct Cloud Chat history and replies on both platforms, and added an offline reconnect prompt when a shared chat has no confirmed computer history cached.
- **Test reliability & documentation housekeeping (`apps/desktop`, `packages/licensing`, `docs/reboot`):**
  - Serialised Electron test binary warmup before parallel test workers to avoid fresh-clone extraction races.
  - Anchored packaged smoke test paths to the test module directory so they run cleanly from the repository root, and checked `canReportReplies` against the packaged phone-link configuration.
  - Updated the stale licensing tier doc comment from `"Always-on"` to `"Daily-capped"` and removed trailing whitespace in the multi-PC roadmap document.

## 0.10.21 (27 December 2026)

### Added

- **Standalone mobile Cloud Chat, Direct Phone Cloud Sync, Opt-In Encrypted API Key Sync, Push Notifications & Optional Approximate Location (`packages/cloud-sync`, `services/sync`, `services/billing`, `apps/desktop`, `apps/android` 1.5.7, `apps/ios` 1.0.0 Build 2):**
  - Teyrin Companion on Android and iPhone now works standalone even when your computer is turned off — chat directly using the free starter model, Teyrin Plus/Pro, or your own API keys (OpenAI, Anthropic, Mistral, DeepSeek, Gemini, OpenRouter), and sync encrypted chats and projects directly with Teyrin Cloud Sync.
  - Added optional, off-by-default **Encrypted API Key Sync** using a dedicated domain-separated vault key (`HKDF-SHA256`), strictly scoped to approved model API keys and excluded from cloud backups across three enforcement layers. Desktop one-tap phone handoff requires native confirmation on your computer and separate phone-side consent before importing synced API keys.
  - Added dedicated companion mobile device slots (`2 × seats`) alongside desktop slots in `services/billing` and `services/sync`.
  - Added zero-content reply notifications and opt-in "When In Use" approximate location (~1 km rounded, 30-minute freshness cap, disabled in Incognito/Local-only chats, with visible place preview in Settings) on both Android and iPhone.

### Fixed

- **Mobile safety, offline queue isolation & paired-vs-cloud history separation (Android & iOS):**
  - Prevented silent attachment drops on text-only direct phone routes (preserving draft and attachments with clear destination cues `" · Text only"` and a one-tap `"Use <Computer>"` switcher when paired).
  - Hardened both apps against delayed network replies during sign-out, key-sync opt-off, and account switching; bound offline pending sync writes to their origin account/vault across unified vault transitions; and strictly separated independently paired computer history from cloud-only history across immediate sign-out and cold offline restarts.
  - Added full cold-start encrypted local persistence on iOS, bidirectional key push and removal scope dialogs on both phones, and explicit provider-switch confirmation dialogs.
- **Full Excel/Calc sheet-boundary workbook overflow guard (`packages/office-writer`):** Extended live `COUNTA` overflow detection on `Source Index` and `Assumptions` all the way to row `1,048,576` with a fast sparse formula evaluator (verified across 8 live headless LibreOffice Calc recalculations with cleared caches).
- **Broader first-screen & website balance (`apps/desktop`, `site/`):** Balanced desktop welcome actions and website homepage showcase (`Coding team` default above the fold), replaced `"45+ one-click"` copy with `"48 integrations, browser sign-in where available, plus custom MCP servers"`, and updated the Privacy Policy for standalone mobile Cloud Chat, opt-in key sync, notifications and optional approximate location.

## 0.10.20 (27 December 2026)

### Fixed

- **Exported spreadsheet edit safety & file-level quote evidence (`packages/office-writer`, `document-authoring.ts`, `chat-tools.ts`):**
  - Replaced fixed end-row totals with expanding scan ranges and per-row `Row Check` / `Row Action` formulas on `Source Index`. Appending a valid priced row recalculates totals and flips the leader cleanly; appending a row without a source reference or with an unrecognised supplier pauses ranking and identifies the exact row; pasting one line over another flags both rows as duplicates and pauses ranking; and clearing a source reference flags the missing source and pauses ranking.
  - Added a shared revision ID (`REV-XXXXXXXX`) linking each exported comparison workbook and Word decision brief, making clear the brief is a snapshot of that workbook revision.
  - Tied cross-supplier evidence checks to the specific supplier document, revision, page and row so genuinely separate quotes sharing a generic `"Page 2"` citation and identical amount no longer false-pause, while replayed quotes always pause.
- **Explicit manual vs automatic backup tracking (`packages/cloud-sync`, `services/sync`, `cloud-sync-runtime.ts`, `CloudSyncCard.tsx`):** Persisted `kind: "manual" | "automatic"` independently of backup labels across the sync service and desktop app. Manual backups named with an `"Automatic daily backup"` prefix stay marked as `Manual`, retain their Delete control, never block automatic daily backups, and are never removed by automatic rotation; older ambiguous legacy backups are preserved safely.
- **Clearer plan cards, sync checklist, instant sample & mobile homepage (`PlanCard.tsx`, `CloudSyncCard.tsx`, `ChatView.tsx`, `OfflineQuoteExampleCard.tsx`, `site/`):** Led plan cards with plain-English headlines (`Use your own AI`, `AI included`, `More AI & 1-year history`), removed repeated limit text and `E2EE` shorthand, added a clear Cloud Sync included/excluded scope checklist and 30-day post-cancellation notice, wired clicking **Compare three quotes** with no files attached to open the dismissible built-in sample, and tightened the mobile homepage hero so the product preview appears clearly above the fold.
- **Renderer entry maintainability (`apps/desktop/src/renderer/main.tsx`, `useMainShellChrome.ts`):** Extracted shell preferences and listeners into a dedicated tested hook, bringing `main.tsx` below the 1,000-line complexity threshold with zero open core-evaluation gaps.

## 0.10.19 (27 December 2026)

### Added

- **Official brand logos across all Connections & MCP integrations (`BrandLogos.tsx`, `tokens.css`):** Upgraded all 23 remaining directory connectors from single-letter monogram tiles to crisp tokenised vector marks plus the official Model Context Protocol logo, and sent connector `logoKey` metadata to mobile companions.
- **Phone-to-desktop connection setup launcher (`POST /api/v1/connections/:id/open`):** Tapping **Open setup** or **Manage** on a connector in Teyrin Companion now brings Teyrin Desktop forward straight to **Settings → Connections** focused on that exact connector.
- **Upfront connector setup badges (`ConnectionsSettingsTab.tsx`):** Disconnected connector cards now display their real setup requirement (`Browser sign-in`, `Browser / admin approval`, `Org URL & token`, `API token`, `Local setup`, or `Google review pending`) before the Connect button.

### Fixed

- **Pro 365-day backup retention & commit-before-prune (`cloud-sync-runtime.ts`, `services/sync`, `CloudSyncCard.tsx`):** Replaced the flat 30-snapshot cap with Grandfather-Father-Son retention (`30 daily + 5 separate manual snapshots` on Cloud Sync & Plus; `30 daily + 12 monthly restore points spanning up to 365 days + 10 separate manual snapshots` on Pro). New automatic backups now upload, commit, and verify before any older automatic copy is pruned; manual backups have dedicated slots with individual delete controls; and last successful backup, oldest restore point, and failed/skipped backup runs surface separately from sync status.
- **Quote comparison duplicate line & overlapping bid protection (`packages/office-writer`, `document-authoring.ts`):** Required unique line IDs per bid, flagged lines matching source spans and amounts (or label/amount/unit) even with distinct IDs, and flagged replayed supplier bids sharing source evidence across distinct supplier IDs. Unresolved duplicates now pause ranking in both the live-formula Excel workbook and the Word decision brief; explicit confirmed repeats or discarded duplicates record a visible reason in both outputs.
- **Accurate free model caps & consistent plan presentation (`PlanCard.tsx`, `PlanUsageRow.tsx`, `Sidebar.tsx`, `ChatView.tsx`):** Replaced "always-on" wording with exact daily limits (`20 calls or $0.03/UTC day` starter; `40 calls or $0.05/UTC day` paid plans), added Cloud Sync (£7) consistently across the sidebar and pricing metadata, aligned the three paid plan cards cleanly on desktop screens, and replaced the vague "Create something" welcome button with **Compare three quotes** and **Turn notes into a brief**.

## 0.10.18 (27 December 2026)

### Fixed

- **Cloud Sync privacy, convergence, deletion, scale & backup hardening (all 11 0.10.17 review findings resolved):**
  - **Local-only protection & message sensitivity/trust preservation:** "Local only" (`restricted` / `auto:local`) chats never leave the computer in sync or backups. Synced messages carry and preserve their `sensitivity` (never downgrading `confidential`) and `sourceTrust` (never elevating `external` content to `user`), with full classification attestations on arrival.
  - **Deletion resilience & backup recovery:** Per-record isolation ensures a deleted chat never halts syncing for other chats; backup restore cleanly un-tombstones and recovers previously deleted chats without duplicating messages.
  - **Deterministic conflict convergence & zero idle re-upload loops:** Offline clashes between computers now resolve deterministically using the first differing message hash so every computer converges to the exact same primary chat plus one stable `(sync copy)` with zero idle uploads and zero extra copies as work continues. Projects map to canonical name-derived sync keys so same-named projects across computers never loop.
  - **Metadata & deletion sync:** Renames, pins and archives record their own monotonic `metadataUpdatedAt` timestamp so changes propagate cleanly in one sync and never revert; chat deletions sync cleanly across computers with an opt-out toggle in Settings → Backup & Data.
  - **Concurrent mid-sync safety:** The pull cursor now advances strictly to the pulled position (never the push cursor), so chats uploaded by another computer mid-sync are never missed.
  - **Checksummed recovery keys & vault existence check:** Recovery keys now include a 4-character SHA-256 check code that catches any typing mistake immediately; connecting an existing vault verifies the vault exists before saving or uploading anything.
  - **Guaranteed online deletion & automatic 30-day lapsed-account purge:** Customers can delete all online synced data, backups and device records at any time — even after turning Cloud Sync off or after a subscription ends (`DELETE /v1/sync/data` accepts expired signed licences). Lapsed subscriptions are also purged automatically 30 days after the paid period ends.
  - **Automatic daily backups & 300+ long-chat scale:** Cloud Sync now creates one automatic encrypted daily backup per vault (rotating oldest automatic snapshots cleanly); single chats over 250 KB split and reassemble transparently; multi-megabyte backups upload and restore via paginated chunks; and the Settings card states the exact backup scope plus accurate per-item skip reasons.
  - **Compact D1 storage & expanded secret screening:** Superseded envelope revisions from the same computer are pruned automatically on push, and GitLab (`glpat-`) and JWT (`eyJ...`) tokens are blocked before encryption.
- **Privacy Policy updated (`site/privacy.html`, `docs/PRIVACY.md`):** Documented optional Cloud Sync & encrypted cloud backups (what is uploaded, client-side AES-256-GCM encryption, visible routing metadata, 30/365-day backup retention + 30-day lapsed-account purge, and immediate deletion).
- **Coding MCP matching & connector safety (`founder-runtime-chat-tools.ts`, `mcp-hub.ts`, `ConnectorSetupDrawer.tsx`):** Direct requests such as `"Use Linear..."`, `"Check Linear..."`, `"What's in Neon..."`, and `"Why did the last deployment fail?"` now load the right MCP tools while `"stripe pattern"` and `"company field"` no longer false-trigger; compound sneaky tool names (`read_then_mark_done`) always ask for approval; `describeTarget` scrubs `--pat=`, `-k`, `-p`, `-t`, and bare tokens; and Settings now shows a collapsible log of recent automatic read-only MCP tool runs.

## 0.10.17 (27 December 2026)

### Added

- **End-to-end encrypted Cloud Sync & Encrypted Cloud Backups interface (`Settings → Backup & Data`):**
  - Full desktop `CloudSyncRuntime` and Settings UI (`CloudSyncCard`) connected to `sync.teyrin.app`: create a new encrypted sync vault (256-bit recovery key stored only in OS `safeStorage`), connect an existing vault through Teyrin's isolated Secure Key Entry window, sync chats, projects and custom skills across computers automatically and on demand, preserve divergent offline edits as labelled sync copies without overwriting local messages, create and restore point-in-time encrypted cloud backups (30-day retention on Cloud Sync and Plus; 365-day on Pro), inspect and remotely revoke connected computers, turn off sync on one computer, or permanently delete all synced cloud data.
  - Per-record client-side secret screening holds back only chats containing API keys, private keys, OAuth tokens or database credentials while syncing all clean items normally.
  - Wired `TEYRIN_SYNC_URL=https://sync.teyrin.app` into packaged releases and re-enabled the **Cloud Sync (£7/month inc. VAT)** subscription alongside **Plus (£12/month)** and **Pro (£30/month)**.

### Fixed

- **Hardened read-only MCP auto-run (`mcp-hub.ts`):** Replaced loose word-boundary checks with camelCase/snake_case word splitting, a strict safe read-only verb-prefix allowlist paired with an exhaustive unsafe-verb deny-list, digest-pinned per-tool approval snapshots at toggle time (newly added or mutated tools fail closed and ask again), and an in-memory audit trail (`listAutoReadOnlyRuns()`).
- **Hardened Cloud Sync service & client (`packages/cloud-sync`, `services/sync`):** Preserved conflicting offline edits across devices by scoping envelope uniqueness per device; expanded client-side secret blocking to OpenAI/DeepSeek, Anthropic, AWS, Google, GitHub, Slack, PEM private keys and credentialed database URIs; chunked large encrypted backup snapshots across `sync_snapshot_chunks` so backups never hit D1 row limits; enforced strict payload and snapshot count caps (`413`/`409`); added `DELETE /v1/sync/data` and scheduled expired-backup cleanup; disabled unfinished plaintext cloud automations (`501`).
- **Companion `/api/v1/connections` redaction & Postgres secret storage (`main-runtime-lifecycle.ts`, `mcp-hub.ts`, `connector-directory.ts`, `ConnectorSetupDrawer.tsx`):** Stripped all CLI arguments and credentials from target strings sent to mobile companions and moved PostgreSQL `DSN` configuration into Teyrin's secure environment secret window.
- **Follow-up MCP tool continuity & zero false-positive triggers (`mcp-hub.ts`, `founder-runtime-chat-tools.ts`):** `selectRelevantMcpTools` now considers the last 4 turns and recently used MCP tools with stable ordering so follow-ups like `"yes, go ahead"` keep active tools loaded; `isMcpToolExplicitlyRequested` blocks ambiguous English false positives (e.g. `"linear gradient"`, `"board layout"`, `"database helper"`, `"crashes"`).
- **Android multi-PC outbox isolation & single-computer revocation (`CompanionRepository.kt`, `LocalCacheStore.kt`, `ProtocolModels.kt`):** Bound every queued outbox item, snapshot, conversation cache and replay cursor to its target `computerId` so offline messages for Computer A are never sent to Computer B; revoking one computer removes only that pairing and switches cleanly to remaining paired computers.
- **Desktop UI polish (`AutomationsView.tsx`, `Sidebar.tsx`, Google drawers):** Added two-step confirmation before deleting paused automations, hid archived chats from project groups in the sidebar, and added clear Google Data Access verification-in-progress guidance on in-app Google sign-in cards.

## 0.10.16 (27 December 2026)

### Added

- **Cloud Sync subscription (£7/month inc. VAT) & zero-knowledge sync foundations:**
  - Added the optional **Cloud Sync** plan (£7/month inc. VAT, alongside Plus at £12/month and Pro at £30/month) across licensing, billing, and Settings → Plans & Usage, covering up to 3 computers with encrypted sync, 30-day encrypted backups, multi-PC phone link, and the always-on free starter model.
  - Built `@teyrin/cloud-sync` (client-side AES-256-GCM zero-knowledge sync, credential-stripped Git-remote project bindings, encrypted backup snapshots, and offline-PC cloud general chat) and deployed `sync.teyrin.app`.
  - Added multi-computer switching and target-computer badges (`Needs your approval · on <hostName>`) to the Android and iOS companion apps.
- **Chat archive & multi-select (Desktop + Android):** Persistent chat archiving with multi-select, select all, archive/restore, and bulk delete across Desktop and Android Companion.
- **Android Connection Library & Automations cleanup:** View and search desktop connections from the Android app (`/api/v1/connections`), toggle/test/remove MCP servers, clear all proactive inbox items (Desktop + Android), clear paused schedules, and collapse Starter ideas on Desktop Automations.
- **Browser-first Connections polish & build-time Google Desktop OAuth:**
  - Built-in Microsoft 365 work/school registration, live `https://teyrin.app/mcp-client.json` OAuth client metadata, 250-tool selective per-turn MCP loading, owner-only read-only MCP approval toggle, improved coding-chat MCP matching, visible "Add your own" custom connector entry, and build-time Google Desktop OAuth secret support for signed releases.

### Fixed

- Plain-English fallback card in Settings → Plans & Usage when plan billing is unavailable.
- Clarified XML tool-call override for read-only Codex CLI sandbox and fixed Windows path/mode checks in release-feed tests.

## 0.10.15 (26 December 2026)

### Fixed

- **Eliminated multi-second freezes with a connected phone and at launch:**
  - `companion-bridge.ts` now caches conversation previews by change stamp,
    coalesces bursts of simultaneous chat-list refreshes, and enriches missing
    previews one at a time in the background only while no AI chat is running
    (eliminating the 1.3–4.3 s freezes caused by opening 30 full chats on every
    chat start).
  - `rtConfiguredProviders` no longer blocks non-OpenRouter chats (such as
    DeepSeek, Claude, OpenAI, or local models) or warm cached catalogues waiting
    up to 3 seconds for OpenRouter's background refresh.
  - `TrustedActionRepositoryV1.warmVerifiedChain` pre-verifies large
    permissions histories (28,000+ entries) in small yielded chunks after
    launch so the first command never freezes.
  - Startup `recoverInterruptedChatRunsAsync` checks saved chats in small
    yielded batches instead of blocking the main thread at launch.
  - Added privacy-safe local step-timing logs (`timings.jsonl`, step names and
    timings only; skipped for incognito and vault chats).
- **Quote comparison omission safeguard (`office-writer`):** Supplier wording
  checks now always run before any AI-assigned `negativeLineKind` label, so an
  AI labelling `"Omit painting and decorating, by others"` as a discount can
  never hide omitted scope.
- **Local CLI timeout detection & per-tool cache (`model-fabric` &
  `local-cli-providers`):** `runSimpleCommand` now returns an explicit
  `timedOut` flag (verified with a real slow subprocess) so slow Antigravity
  probes reliably report `"unknown"` and preserve the last confirmed sign-in
  status; uninstalled tools no longer shorten the 6-hour cache TTL for
  installed signed-in tools.

## 0.10.14 (26 December 2026)

### Fixed

- **Long-chat prompt caching across topic changes (`skill-tools`):** Saved owner
  skills are now listed in a fixed alphabetical order (and pinned once per
  conversation when a library has more than 40 skills) instead of re-sorting on
  each new message, eliminating mid-chat cache invalidations when switching
  subjects.
- **Local CLI detection reliability (`model-fabric` & `local-cli-providers`):**
  - Slow or timed-out CLI probes (such as a 3-second Antigravity response) now
    report `"unknown"` instead of `"unauthenticated"` and preserve the last
    confirmed signed-in status while retrying quietly in the background.
  - Confirmed sign-ins stay cached for 6 hours while signed-out, missing, or
    timed-out states refresh in the background after 1 minute so signing in
    outside Teyrin is picked up promptly without delaying chat start.
- **Quote comparison negative-line classification (`office-writer` &
  `document-authoring`):** Added explicit `negativeLineKind`
  (`"discount" | "scope_omission" | "uncertain"`) support in
  `documents.compare_quotes` and expanded fallback wording to catch client-side
  omissions disguised as discounts (such as `"Discount - painting done by
client"`) while recognising non-English discounts (`"Rabatt"`, `"Special offer,
5% off"`).
- **Billing legacy charge lookup (`services/billing`):** When Stripe rejects
  legacy `charge.invoice` expansion (`400`/`404`), the lookup now carries on to
  the `payment_intent` fallback instead of stopping halfway.
- **Benchmark telemetry (`head-to-head.mjs`):** Removed the artificial 500 ms
  sleep on Teyrin turns and saved per-run `firstEventMs`, `firstTokenMs`,
  `cacheReadTokens`, `cacheHitRatio`, `retries`, and per-round `timeline`.

## 0.10.13 (26 December 2026)

### Fixed

- **Long-chat prompt caching & live context hygiene (`chat-runtime`):**
  - Static system rules (`coding_policy_*`, `chat_mode_policy_*`, worktree rules)
    now sit at the very start of the prompt before conversation history so
    follow-up turns keep byte-identical prefixes for maximum DeepSeek / Anthropic
    cache savings.
  - Deleted attached files, changed or deleted project instructions, switched-off
    skills, switched folders, and superseded project maps no longer replay from
    earlier turns.
  - History budgeting now accounts for workspace context notes and keeps at most
    one live project map so 60-turn sessions fit comfortably inside 8k, 16k, and
    32k local models.
  - Interrupting and resuming a run now preserves both coding system rules and
    attached pictures cleanly.
- **Faster chat start (`model-fabric` & local CLI detection):** Raised local CLI
  detection cache TTL to 6 hours with stale-while-revalidate (zero chat-start
  blocking on cache expiry) and stopped `agy models` from being called twice when
  a probe times out or exits non-zero.
- **Faster direct-folder code edits & cleaner Git Undo:**
  - Cached safe global Git core settings (`core.autocrlf`, `core.eol`,
    `core.excludesFile`) across local Git calls and added a warm checkpoint
    index with a fast unchanged-tree pre-step check (while still capturing manual
    edits made outside Teyrin).
  - Pre-step raw byte backups now skip `.gitignore`-ignored files (such as `.env`
    secrets) and normal files whose bytes match Git's stored blob, preserve POSIX
    executable permissions (`0o755`) across delete + undo, and clean up
    automatically on undo, checkpoint pruning, workspace unlink, and reopen.
- **Quote comparison safety (`office-writer`):** Narrowed the one-sided negative
  line rule so genuine discounts rank cleanly while negative scope omissions
  (such as `"Omit painting, by others: -£6,000"`) pause comparison and ask for
  clarification.
- **Find in chat keyboard & highlight polish:** Pressing `Escape` while the Find
  bar is open now closes only Find and never stops an active streaming reply;
  added word-level match highlighting and breathing room around matched message
  boxes.
- **Billing Stripe Basil & fail-safe legacy lookups (`services/billing`):**
  Treated network errors and `AbortError`/`TimeoutError` as transient, added
  Stripe Basil `/v1/invoice_payments` lookup before legacy `/charges` and
  `/payment_intents` fallbacks, and ensured an undetermined legacy `period_end`
  on an active subscription always returns HTTP 503 instead of revoking access.

## 0.10.12 (26 December 2026)

### Added

- **Model favourites & searchable Settings picker:** Pin any model with a star
  in the chat model picker or in Settings → Models & Keys so your regular
  models appear in a dedicated Favourites section right at the top (saved
  across restarts), and filter connected provider models by keyword right
  inside Settings.
- **Search in chat:** Press Cmd+F / Ctrl+F or click Find in the chat header to
  search across all messages in the active conversation with live match counts,
  Previous/Next navigation, and automatic scrolling to matching messages.
- **Mistral 5 models:** Added built-in support for `mistral-5-flash` and
  `mistral-5-nano` (1M-token context, vision, reasoning, tool calling, and
  prompt caching) alongside Mistral Large, Mistral Small, and Codestral.

### Fixed

- **Long-chat prompt caching (`chat-runtime`):** Workspace notes, project map,
  skills list, and each turn's local time footer now stay anchored where they
  were first sent on `run.prepared` instead of moving forward before the newest
  message on every turn, keeping earlier turns byte-identical for DeepSeek
  prefix prompt caching while preserving all untrusted data boundaries.
- **DeepSeek off-peak UTC pricing (`model-fabric` & desktop runtime):**
  Corrected DeepSeek's direct API off-peak schedule (peak is Monday–Friday
  01:00–04:00 and 06:00–10:00 UTC; all other times including weekends are 50%
  off) and wired the discount into live desktop cost accounting (`rtPriceFor`)
  for direct DeepSeek API keys while keeping Teyrin paid plans flat.
- **Legacy billing charge period lookup (`services/billing`):** When a refund
  or dispute arrives for a legacy charge recorded before `period_end` was
  persisted, the billing service now looks up the invoice period end from
  Stripe, backfills D1, and retries cleanly on transient Stripe 5xx errors
  before deciding whether to revoke or cancel.
- **Android Companion 1.5.3:** Approval button submission state is now tracked
  per approval inside `CompanionUiState` and always cleared in a `finally`
  block when `decideApprovalNow` finishes, preventing stuck `"Sending…"`
  buttons even across repeated identical errors or cancelled biometric prompts.
- **Quote comparison one-sided discounts, lossless Git Undo & Codestral:**
  One-sided negative supplier discounts are now treated as optional instead of
  pausing comparisons; Git Undo captures and restores exact raw pre-step bytes
  so original CRLF/LF line endings never flip; unconfirmed Codestral pricing is
  omitted until verified on Mistral's official pricing page.
- **Head-to-head benchmark accuracy:** Fixed `head-to-head.mjs` so compaction
  prompt sizes compare apples-to-apples across Teyrin and OpenCode and added
  first-token latency (`firstTokenMs`) recording.

## 0.10.11 (26 December 2026)

### Security

- **Electron 43.10.1:** Upgraded Electron from `43.9.1` to `43.10.1` for the
  latest Chromium and V8 security fixes.

### Fixed

- **Undo protects manual edits made between steps (Git and non-Git folders):**
  Teyrin now captures a pre-step snapshot before each direct-folder edit and
  undoes only the files touched by the undone step(s), preserving any manual
  edits or new files you created outside Teyrin. If an undone file was also
  edited by hand, Undo stops and lists it instead of overwriting your work.
- **Line-ending rules, Windows Git defaults, and personal ignore lists:** Undo
  now fingerprints working-tree files via `git hash-object --path` so
  `* text=auto`, `eol=crlf`, and `core.autocrlf=true` work cleanly. Local Git
  operations now safely honour your configured `core.autocrlf`, `core.eol`, and
  `core.excludesFile` (personal global `.gitignore`) without exposing other
  machine-wide settings.
- **Quote comparison scope omissions, discounts, and currencies:** Any line
  item priced by even one supplier is now checked across all other quotes
  (fixing two-quote and three-quote omissions); negative discount lines stay
  resolved in both chat and the live Excel workbook; unknown item statuses
  default to unresolved; and missing or mixed currencies pause ranking.
- **Billing reliability & fairness:** Refunding an older historical month never
  cuts off a customer who has already paid for the current month; full refunds
  covering the current month cancel the Stripe subscription automatically; won
  disputes restore access; failed renewals during the 14-day grace period stay
  pinned to the last paid month's remaining allowance; IPv6 free-starter usage
  is bucketed by `/64` connection prefix; and removed devices cannot mint
  resubscription links.
- **Returning-subscriber continuity & recovery:** Toggling the free starter
  model on and off after a paid plan ends now preserves the previous
  subscription record for credit carryover, and an explicit **Start a fresh
  subscription instead** opt-in is offered if an old record is unrecognised.
- **Model pricing accuracy & Android approval recovery:** Updated Mistral Large
  (`$0.70 / $2.10`) and Mistral Small (`$0.15 / $0.60`) catalogue prices, added
  DeepSeek UTC off-peak (16:30–00:30 UTC) cost awareness, and fixed Android
  approval cards sticking on "Sending…" after a failed network call.

## 0.10.10 (26 December 2026)

### Fixed

- **Fail-closed returning-subscriber checkout (B03):** If verifying a previous
  ended subscription returns an active-plan conflict (`409`), temporary outage
  (`503`), or unrecognised record (`404`), Teyrin no longer falls back silently
  to an unlinked checkout that could strand Extra AI Credit. Active conflicts
  refresh your plan and direct you to Manage billing; temporary outages preserve
  your local state for a clean retry; unrecognised records point to support
  recovery first.
- **Hardened live quote-comparison workbooks (W01 & W03):**
  - Every `Comparison`, `Assumptions`, and `Source Index` sheet now joins by an
    immutable `Supplier ID` column (rejecting duplicate IDs and disambiguating
    duplicate supplier display names) so two suppliers with the same name never
    double-count.
  - Clearing, deleting, or invalidating a quoted price in `Source Index` now
    increments `Unresolved Items` and pauses ranking immediately, matching the
    existing `Assumptions` guard.
  - Suppliers made solely of estimates (`inferred_allowance`) or confirmed
    figures without a traceable `sourceRef` can no longer be ranked as winners;
    genuine confirmed £0 lines with a source reference remain valid.
- **Single clear home for Plans & Usage and clearer overflow terms:** Removed
  the duplicate plan card from **Settings → About** (replacing it with a direct
  **Open Plans & Usage** button), aligned Plus and Pro computer-count badges
  (**Up to 3 computers** / **Up to 5 computers**), stated the exact daily free
  overflow cap (`40 calls or $0.05 per UTC day, whichever comes first`) directly
  on plan cards, and aligned supplier card alignment in the offline quote
  example.

## 0.10.9 (26 December 2026)

### Added

- **Dedicated Plans & Usage tab and sidebar shortcut:** Teyrin Plans now live
  in their own top-level **Settings → Plans & Usage** section with clear
  side-by-side Plus (£12/mo) and Pro (£30/mo) cards, plus a subtle
  **Teyrin Plans** shortcut in the left sidebar (zero background network traffic
  on startup).
- **Guided two-step onboarding walkthrough:** First-launch setup now includes an
  optional Step 2 walkthrough for **Browser control** and **Computer control**
  (including live macOS Accessibility and Screen Recording status with one-click
  System Settings buttons) so users never have to dig through Settings.
- **Wired `documents.compare_quotes` desktop tool with live Excel formulas:**
  Comparing two or more supplier quotes now runs directly through the audited
  exact-arithmetic comparison engine, producing a 4-tab Excel workbook whose
  confirmed totals, inferred allowances, unresolved checks, and winner/tie/paused
  verdict recalculate live when Assumptions cells are edited.

### Fixed

- **Returning-subscriber Extra AI Credit carryover:** Resubscribing from a Teyrin
  installation linked to an ended subscription now passes a signed verification
  token so Stripe Checkout reuses your verified Stripe Customer record and moves
  unused Extra AI Credit over automatically once (with full late-refund clawback).
- **Empty supplier quote protection:** Empty or unextracted supplier quotations
  and omitted expected scope lines are flagged as blocking exceptions and can
  never win at £0; at least two evidenced comparable bids are required.
- **Offline quote example precision and layout:** Currency parsing now uses
  exact integer pennies (showing 1p margins cleanly instead of £0), rejects
  ambiguous comma grouping with an inline explanation, and collapses the generic
  welcome header when open so all three supplier cards sit above the fold on
  1280×850 displays.
- **Exact pace-window disclosure:** Pricing and Terms now clearly publish fixed
  5-hour UTC and Monday 00:00 UTC weekly limits alongside monthly budgets.

## 0.10.8 (26 December 2026)

### Added

- **Optional hosted plans & free starter model:** Plus (£12/month inc. VAT,
  $6.50 wholesale monthly allowance on up to 3 computers), Pro (£30/month inc.
  VAT, $20 wholesale allowance on up to 5 computers), an optional anonymous free
  starter model, and optional £10 Extra AI Credit top-ups ($8 wholesale, never
  spent automatically — only when you set an explicit temporary spending cap in
  Settings). Powered by zero-retention DeepInfra models (DeepSeek V4.1 Flash,
  GLM-5.3, Kimi K3.1 Pro, and always-on Nemotron 3.5 Lightning Free) with
  automatic carryover of unused top-up credit.
- **Mistral AI provider:** built-in support for Mistral AI API keys (including
  Mistral Large, Mistral Small, Codestral and live model discovery).
- **Try an instant offline example on first launch:** explore a realistic
  interactive quote comparison right away before connecting any AI provider.
- **Auditable citations & 3-way spreadsheet merge:** per-message citation
  scoping, clickable workspace source links, stale-file notices when a cited
  file changes, exact minor-unit quote comparison workbooks, and 3-way merge on
  revised priced workbooks that preserves unrelated manual edits.

### Fixed

- **Work Studio & Split Pane:** persisted per-sheet drafts, per-file Undo/Redo,
  direct "Open in Work Studio" for tabular previews, and fixed an infinite
  reload when opening Work Studio inside the Split Pane.
- **Workspace undo & safety:** path-scoped Git undo preserves unrelated staged
  files across HEAD moves, non-Git snapshots verify SHA-256 digests, and
  streaming replies strip incomplete trailing citation tags cleanly.
- **Efficiency & cost accuracy:** deduplicated repeat read-only document/file
  inspections, added resumable batch agent runs, eliminated crash reservation
  leakage on resumed parallel campaigns, and updated monthly cost-per-task to
  reflect all-in spend.

## 0.10.7 (25 December 2026)

### Added

- Ask for a document "in this folder", or give it a file name, and Teyrin saves it
  straight into the project folder the chat has open: Word, PDF, Excel, PowerPoint,
  quotes and invoices, programmes and edited copies. "Save it in the folder" works
  afterwards too. A file already there is never overwritten; the new one gets a
  number instead. It appears under Changes, where it can be undone.
- A project folder now offers the document tools when you ask for a quote, an
  invoice, a risk assessment and the like, not only when you name Word or Excel.

### Fixed

- The code tools can no longer write plain text under a Word, Excel or PowerPoint
  name, which made a file that would not open.

## 0.10.6 (25 December 2026)

### Fixed

- Models that run on your own computer are much quicker on longer jobs. Teyrin no
  longer mistakes old data macOS left on disk for a shortage of memory, keeps the
  model loaded between the steps of a job, and gives it more room to work in.
- Ollama no longer drops the start of a long chat without saying so. Teyrin now
  asks it for the room the chat needs, and keeps a larger size you have set.
- A request that starts by reading, such as "read these notes and put the actions
  in a new file", can now make the file. Before, Teyrin could treat it as looking
  only.
- A model on your own computer that can see pictures is now allowed to. Before,
  attaching one, or making a document and checking its layout, ended in an error.
- A model on your own computer is offered only the tools a job needs, and side
  questions use the model already loaded instead of swapping it for another.
- Making a document no longer needs a second try because the AI wrote a price as a
  number in a table.
- Qwen 3.5 no longer ends some jobs with an empty reply.
- "A professional one-page quote" with prices in it uses the exact pricing tool,
  whatever words come before "quote".
- In a project folder, Teyrin adds up a file's figures with a script, not by eye,
  and finds a file when the AI puts the folder's own name in front of it.

## 0.10.5 (25 December 2026)

### Added

- Linux: Teyrin can work in your other apps. It opens them, reads their controls,
  clicks, types, scrolls and takes pictures, asking first as it does on a Mac or
  Windows. Your desktop asks you once each time Teyrin is started, and a Stop
  button stays on top. It works on GNOME, KDE Plasma and desktops that use X11.
- Linux: coding commands run in a sandbox that needs no setting up, away from your
  other files, your desktop and, unless you allow it, the internet.
- Linux: Claude Code, Codex, Gemini and OpenCode can do the coding, inside the same
  kind of sandbox.
- Linux: scanned pages are read on your computer, and speech is turned into text
  there if you have whisper.cpp.
- Linux and Windows: Teyrin says when a new version is out and opens the download
  page.

### Security

- The browser Teyrin controls now runs with the browser's own page sandbox on. It
  had been left off on every system.
- An outside coding engine can't reach Teyrin's own local services.

### Fixed

- Teyrin no longer closes when it is the first to use the built-in browser, before
  you have opened a page there yourself.
- Links in the built-in browser no longer take five seconds each, and Teyrin can
  use the browser at a normal pace while its window is closed or minimised.
- A model that names a file by its full path, as error messages do, is no longer
  refused when the file is inside the folder you chose.
- Python tests no longer leave cache files among your changes, and chat names keep
  the underscores in file names.
- If your saved work can't be opened at start-up, Teyrin now says so and what to do.
- Claude Code, used as the coding engine on a Mac, can read its own settings folder.
- Speech on a Mac with whisper.cpp now finds and uses its voice model.

## 0.10.4 (25 December 2026)

### Added

- Word tracked changes and comments. Ask for a contract, policy or tender to be
  marked up and Teyrin records each change for you to accept or reject, with the
  reason beside it. It can also answer, resolve, accept and reject.
- Quotes, invoices, credit notes, purchase orders, applications for payment and
  bills of quantities, as a PDF and an Excel workbook with live formulas, or Word.
  Teyrin works out every line, tax, discount, retention and total itself, and says
  what is missing. They are printed documents, not structured e-invoices.
- Filling in other people's forms: PDF forms, PDFs with no form fields, and Word
  templates and questionnaires. The original layout stays, and signatures and
  answers you haven't given are left for you.
- Measuring lengths, areas and counts from PDF drawings, once the scale is known.
- Opening CAD drawings saved as DXF, with sizes by layer, and Primavera P6 XER
  programmes, which can be changed and saved for P6 again.
- Built-in skills for tenders and contracts, property reports, manufacturing
  quality, accounts and cash flow, and food and hospitality.
- Contact, tax and bank details are printed on priced documents and forms only if
  you wrote them or they are in something Teyrin has read, so a model can't make
  them up.
- A clear "Update ready" card in the sidebar with an "Update now" button.

### Changed

- Programmes and documents follow the country they are for: public holidays,
  working week, currency, taxes, paper size, dates and numbers, in any script and
  from right to left where needed. The words Teyrin prints on priced documents and
  programmes are built in for 15 languages.
- Teyrin looks for updates about once an hour, not only when it opens.

## 0.10.3 (25 December 2026)

### Added

- Construction and project programmes. Ask for one from your drawings,
  specification and schedule of works and Teyrin makes a Project XML file for
  Microsoft Project, Asta Powerproject and Primavera P6, a P6 XER if you want it,
  an A3 Gantt chart PDF, and an Excel workbook with a Gantt chart if you want
  one. Teyrin works out the dates, float and critical path
  itself, allows for UK bank holidays and curing times, and says what it assumed
  and which deadlines are missed. Ask for a change and it updates the programme.
  It can also read and change a Project XML file you attach.
- A built-in Construction Documents skill for RFIs, WBS, method statements and
  risk assessments, variations, delay notices, registers, inspection plans,
  procurement schedules and site reports. It quotes the drawing or clause for
  each fact and marks anything it can't find as to be confirmed.
- Spreadsheet previews show colouring that depends on a formula.
- Models can look at PDF drawings, not only read their words: the whole sheet
  first, then any part of it close up. This also works for attached pictures.

## 0.10.2 (24 December 2026)

### Added

- Spreadsheets open as a live sheet beside the chat: sheet tabs, column letters,
  and a cell's formula when you choose it. CSV files open the same way.
- Word, PowerPoint and PDF pages are sharper, with page buttons and zoom from 50%
  to 300%. Markdown and web pages show both the finished page and the source.
- While a model writes out a document or code, the chat says so and how much is
  written, instead of only "Waiting for".

### Changed

- New documents, slides and spreadsheets have better type, tables, charts and
  number formats.
- Automations puts your own schedule first. "Needs you" now leaves out receipts,
  newsletters, codes and other bulk mail, and clears items that have passed.
- Copy pairing link makes a link that lasts ten minutes, so there is time to send
  it to a phone, and says what to do next beside the button. The QR code still
  lasts two minutes, and each works once.

### Fixed

- The model named before sending could differ from the one that did the work.
- Correct spreadsheets could be reported as having a formula mismatch, and some
  formulas were missing from the file.
- `glob`, `minimatch` and `hono` updated for published security advisories.

## 0.10.1 (24 December 2026)

### Added

- Stripe billing groundwork for optional Plus, Pro and Extra AI Credit plans
  (still switched off in normal builds until commercial supplier sign-off and
  live payment activation are complete). (The plans have been on sale since
  later in December 2026.)
- Honest model availability checks and free-model overflow isolation so future
  free starter usage never crowds out paying subscribers.

### Changed

- Refreshed built-in model catalogues across Alibaba, MiniMax, NVIDIA, Gemini
  CLI and Codex CLI, and updated Auto Balanced routing defaults.
- Updated Artificial Analysis v5.1 benchmark scores for reviewed models.
- Privacy settings check: Settings → About no longer contacts the billing
  service unless you subscribe, opt into free models, or choose to view plans.

### Fixed

- Linux: Teyrin's window, and the window for adding a key, now appear on desktops
  that use Wayland, such as Ubuntu's.
- Android Companion 1.5.1: the notice that the phone is connected now shows as soon
  as you allow notifications, instead of being lost during pairing. Demo mode uses
  plainer sample chats.

## 0.10.0 (24 December 2026)

### Added

- Connect a phone from anywhere without setting up a tunnel: Settings, Phone. What
  passes is encrypted between your phone and your computer.
- iPhones can pair as well as Android phones.

- Linux packages (`.deb` and `.rpm`, x64 and ARM64). The coding sandbox, Claude
  Code, Codex or Gemini CLI as the coding engine, control of other applications
  and on-device speech recognition are not on Linux yet. (All of these came to
  Linux in 0.10.5.)
- Groundwork for paid plans, switched off in normal builds. (The plans have been
  on sale since later in December 2026.)
- The Mac disk image is signed and notarised as well as the app inside it, and
  the app includes the Electron and Chromium licence notices.

### Changed

- Android Companion 1.3.0: redesigned screens, one simple message box, and a
  live line showing what Teyrin is doing.
- "Update ready" appears in the sidebar when a released copy has a newer version.
- Settings offers Sign in and Get it buttons for subscriptions.
- The Projects list shows only projects that stand on their own. Open one to see
  the projects inside it. The phone app (1.4.1) does the same.
- A project can be moved inside another one, or back out.
- File reads now return up to 2,000 lines by default (within the existing 96 KB
  size limit), avoiding extra round trips on medium-to-long files.
- A scanned PDF no longer reads as blank on a Mac whose accurate text recogniser
  is not ready. Teyrin uses the fast one instead.
- Trimmed unused third-party example and minified browser bundles from the
  desktop package to restore packaging headroom.

### Security

- New encrypted key files can be read only by the owner's account and are written
  in one step, so a crash can't leave a broken key.
- The Chrome extension bridge now tracks each tab's originating site and blocks
  remote websites from redirecting or loading subframes into local loopback
  addresses.
- The hard approval safety floor now covers destructive terminal deletion
  commands even when approvals are bypassed or a folder is always allowed.
- That check now reads commands as a shell does, so deletions inside loops, nested
  shells, `find -exec` and PowerShell are caught, and searching for "rm" is not.

### Fixed

- Settings → Connections lists each connection's real tools, so "Always ask" shows
  and changes the permission actually in force.
- The button for removing a folder or file from a project no longer hides until
  you point at it. A folder that no longer exists says "Not found".
- The same folder can no longer be added twice through a shortcut.
- The sidebar unfolds the parent of the project you are in, and keeps that
  parent's own chats under a line that says whose they are.
- A project or folder that will not open now says so on every page.
- With no AI connected, Teyrin says so and offers to connect one. It used to say
  the message looked private.
- Skipping setup no longer blocks an AI you sign in to later.
- A first message that fails before it starts can be sent again.
- Android: some headings in replies could freeze the app.
- Android: messages written while Teyrin is working are queued, not refused.

## 0.9.0 (24 December 2026)

### Added

- Built-in browser pane, control of your own Chrome through an extension, and
  background computer control on the Mac.
- Live plan, activity line and test progress while a task runs.
- Model picker showing speed, cost and where each model runs.
- Signed update channel for released Mac copies, local crash records, and a
  version number in Settings → About.

### Changed

- Chats are named after what makes them different.
- Activity and Projects are simpler; buttons and dropdowns look the same
  everywhere.

### Security

- Purchases, payments and data deletion always ask, even with approvals bypassed.
- A phone can no longer switch approvals off without confirmation on the Mac.

## Before 0.9.0

### Added

- Epic 1 monorepo, desktop shell, control-plane health service, quality gates,
  and Windows package workflow.
- Epics 2-7 founder workspace shell, provider fabric, append-only task runtime,
  authenticated host bridge, offline WSL2 sandbox, and scope-first sources.
- Epic 8 canonical scoped memory, append-only history, confirmation/poisoning
  policy, temporal retrieval, provider-neutral context packages, and memory UI.
- Epic 9 delegated Microsoft read path with desktop PKCE, encrypted credential
  custody, scoped Outlook/OneDrive evidence, and separately consented explicit
  SharePoint site-to-drive selection.
- Epic 9 live-acceptance gate ledger and deterministic, secret-screened evidence
  manifest finalization with installer re-verification.
