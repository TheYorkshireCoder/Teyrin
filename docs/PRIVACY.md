# Teyrin privacy policy

Last updated: 31 December 2026.

Teyrin is made by FIELDRADAR LTD, a company registered in England and Wales
(number 17347198). In this policy, "we" means FIELDRADAR LTD. You can reach us at
hello@teyrin.app.

## In short

Teyrin runs on your computer. By default there is no Teyrin account and no
Teyrin server holding your data. If you choose an optional paid plan, Cloud Sync
& Encrypted Backups start with it: your chats, projects, portable personal
memories, custom skills and AI model API keys are stored on our sync service,
end-to-end encrypted with a recovery key we never see. If you have connected
apps such as GitHub or Notion, our service also keeps an encrypted copy of those
sign-ins, which it can use for you while your computer is off. If you add a
passkey to sign in on other devices, we keep what is needed to recognise it, and
it can't open anything for us. You can turn any of this off in Settings. The desktop and phone apps have no analytics, no
advertising and no automatic crash reports.

## What is kept on your computer

- **Chats, memory, projects and settings** are in a local database whose contents
  are encrypted (AES-256-GCM).
- **Automatic memory, sensitive-fact prompts and cross-project recall.** When
  automatic memory is switched on (you can turn it off at any time in Settings →
  Memory → Remember things about me), Teyrin batches **only your own chat
  messages** — never web pages, files, e-mails, connector tool outputs,
  Incognito or Private Vault chats, or Google Workspace isolated chats — and
  uses a small model to recognise durable facts and preferences. On your
  computer this is a local Ollama model or the cheapest suitable account you
  have connected (a signed-in Claude or ChatGPT account, your API key, or a
  Teyrin plan), which may not be the one answering your chat; on your phone it
  is the service answering the chat. Messages marked confidential are only ever
  read by a local model, and messages that appear to contain a password, PIN or
  bank or ID number are left out. Your most recent messages wait, encrypted on
  your computer, until that pass has read them, including if you quit first.
  Clear everyday facts save straight away with a subtle **Saved · Undo** notice
  in chat (time-bound plans such as next-week trips carry an automatic expiry
  date); clicking **Undo** removes the fact immediately, restores any earlier
  fact it replaced, stops Teyrin saving that fact again unless you ask it to,
  and syncs the removal across your linked devices and Cloud Sync. Sensitive
  facts — health (including allergies, medical conditions and disabilities),
  religion or beliefs, political opinions, ethnicity, sexuality, gender
  identity, personal finances or debt, and criminal or immigration matters — are
  held only in temporary in-memory state and ask **“Remember this?”** first
  (unless you explicitly typed “remember that…”); if you choose **Don't save**,
  nothing is written to the memory database or included in prompts. Passwords,
  API keys, recovery keys, bank or card numbers, and government ID numbers are
  never saved to memory, even if you ask Teyrin to remember them, unless you add
  the item yourself in the desktop app's memory settings and keep it on that
  computer only. Teyrin recognises these by their wording, so an unusual one
  could be missed; you can delete any memory at any time. If you say a saved
  fact is no longer true, Teyrin removes it and shows Removed · Undo. New
  installations enable cross-project recall by default so Teyrin can draw on
  saved project facts and past chats across your projects (showing the short
  label, project badge, source chat title and date under **Used: …**), while
  existing users are shown a one-time choice (**Turn on** or **Keep separate**)
  and can switch it on or off at any time in Settings → Memory; private,
  Incognito, Private Vault and Google Workspace isolated chats are always
  excluded.
- **API keys and sign-in tokens** are encrypted with your computer's own
  protected storage. They are not shown to web pages, documents, commands or AI
  models.
- **Files** stay where they are. Teyrin works only in folders you choose.
- **Files Teyrin makes for you**, previews of them, and a record of what each
  task cost are ordinary files on your computer. They are not encrypted by
  Teyrin.
- **Teyrin's own browser** keeps its cookies and sign-ins on your computer, apart
  from your everyday browser. Settings → Safety & Spending signs out of all of
  them at once.
- **Your phone**, if you use Teyrin on Android or iPhone, keeps its pairing key,
  API keys and sign-in tokens in hardware-backed protected storage (Android
  Keystore or iOS Keychain). Android keeps cached chats, projects and portable
  memories encrypted with a key held by Android; iPhone stores cached Cloud Sync
  chats, projects and portable memories in app-private storage under iOS
  Complete File Protection, excluded from iCloud backups. Files you open from
  either are saved in the app's private storage. For standalone mobile Cloud
  Chat, attached images are resized and normalised on-device (capped at 1,568 px
  longest edge, with EXIF metadata stripped), attached PDF, Office (`.docx`,
  `.xlsx`, `.pptx`) and plain-text documents have their text extracted locally
  on your phone with strict size and decompression caps (raw documents are never
  sent to a Teyrin parsing server), and exporting generated documents or
  artifacts to PDF, Word (`.docx`) or Markdown (`.md`) runs entirely on-device
  into app-private storage until you explicitly choose Save or Share. Any
  AI-generated images saved during chat are cached only in app-private storage.
  Signing out or unpairing clears cached chats, projects, memories and files.
- **Local Undo snapshots and Work Studio drafts.** When you let Teyrin edit an
  ordinary folder that does not use Git, Teyrin keeps private Undo snapshots on
  your computer (inside Teyrin's `code-snapshots` folder with owner-only
  permissions, capped at about 50 MB per folder) so changes can be reversed
  safely. Unsaved edits in Work Studio are also kept locally in the app's
  storage on your computer so work is not lost if you switch tabs.
- **Diagnostic and crash records** are plain text files in Teyrin's `logs`
  folder. They say what failed and where in Teyrin's code. Keys, e-mail addresses
  and home folder names are removed, but an error message can occasionally quote
  other text, so read a record before you share it. If Teyrin itself crashes, a
  technical crash file is saved in its `Crashpad` folder. It can hold pieces of
  what was in memory, so don't share it unless you trust who gets it. Nothing
  sends any of these for you.

## What leaves your computer, and when

- **AI providers.** Your message, and the parts of chats, files, memory (up to
  around 40 short active saved facts, excluding local-only facts, restricted
  items, Incognito and Private Vault chats, and Google Workspace isolated chats,
  so the model can use what matters to your question) or screenshots the task
  needs, go to the provider of the model that answers. When automatic memory is
  on in Settings → Memory, a zero-tool background pass also sends only your own
  non-private chat messages (never web pages, files, e-mails, Incognito or
  Private Vault chats, or Google Workspace isolated chats) to a small model,
  chosen as described above, to extract durable memories, along with up to 60 of
  the most relevant facts already saved, so it can update them instead of saving
  them twice. Facts kept on one device only and restricted facts are never
  included. If you choose Auto, Teyrin picks among the providers you connected.
  The model picker says where each model runs. With a local model, the message
  is not sent to an AI provider. Providers handle what they receive under their
  own policies.
- **Private-looking work.** Teyrin marks some messages and files as confidential.
  The cloud providers you connect may receive these unless you untick them,
  during setup or in Settings. Anything marked restricted is never sent to one.
- **Subscriptions.** If you use Claude, ChatGPT or Gemini through a plan you pay
  for, the message goes through that company's own app on your computer (and,
  when automatic memory is on with a signed-in Claude or ChatGPT account, a
  small-model zero-tool background pass over your own non-private messages may
  run through that same signed-in account unless switched off in Settings →
  Memory). That app
  may keep its own history and send its own usage information.
- **Services you connect**, such as e-mail, calendars, GitHub or MCP servers,
  when you or a task you started uses them.
- **Making pictures.** When you ask for a picture on Desktop, your description,
  and any picture you ask to change, go to whichever of these you have: the
  ChatGPT account you signed in with, your own OpenAI, Google or OpenRouter key,
  or your Teyrin plan. This can be a different service from the one answering
  the chat. OpenRouter is told not to use pictures for training, and not to keep
  private ones. The Teyrin plan only makes new pictures, as described under
  paid-plan image generation below, so your own pictures are never sent to it.
  Desktop never does this in Incognito, Private Vault or Local-only chats.
- **Web search, place photos and browsing.** Unless you connect your own search
  provider (Brave Search, Perplexity, Tavily, Firecrawl or OpenRouter — any
  optional API key you add on Desktop stays encrypted in your computer's own
  protected `safeStorage` via `secret-broker` and is never exposed to pages or
  models, and syncs only as part of Encrypted API Key Sync, described below),
  built-in web search works as follows: on both desktop and standalone mobile
  Cloud Chat, the AI model decides when public web facts are needed and
  constructs short, public search queries — Teyrin never puts your saved
  memories or private history into outgoing web or weather queries, and skips public search for Local-only chats and, on a phone, for Incognito ones. An Incognito chat on desktop can still look things up unless you keep it local; its searches aren't saved. When you chat on desktop
  through your own signed-in Claude or ChatGPT account, that account may search
  the web itself, under its provider's own privacy terms — including in Project
  chats and when saved memories are active. Teyrin instructs the model never to
  put personal names, health conditions linked to a person, savings or financial
  figures, private details or file contents into any web search query, never
  sends local-only memories or restricted items to cloud providers, and shows
  the searches made under the answer. Because Teyrin cannot check provider-run
  queries before they are sent, this remains switched off for coding, Google
  Workspace isolated, Incognito and Private Vault chats, whenever files or
  pictures are attached, once private tool results such as email have been read,
  and when your message contains sensitive data (where public lookup runs
  separately through Teyrin's own inspected search if allowed). On desktop, fast
  public venue and weather shortcuts filter out personal phrasing, private and
  sensitive topics (including crisis and support venues), two-word names ending
  in common surname-like place words (unless on our known landmarks list), and
  bare generic place words before running automatic lookups, requiring positive
  evidence of a specific public destination (such as a named venue or landmark,
  a known retail brand, or a place already confirmed in the conversation). In
  Google Workspace isolated chats, web search, web fetch, weather, image
  generation and memory saving are completely blocked. In ordinary standalone
  mobile chats, once a chat contains private connector results or untrusted
  fetched web content, Teyrin restricts web page fetches to URLs you typed or
  that came from verified search results unless you explicitly approve opening
  another address, requires explicit confirmation before any web search, weather
  lookup (except weather places explicitly typed in your current message) or
  image generation following private connector results, and holds model-proposed
  personal memories as suggestions requiring your explicit confirmation before
  becoming active. Private-connector and untrusted-content protection flags sync
  monotonically across devices (with automatic fallback detection for legacy or
  desktop chats containing connector activity) so those confirmation gates stay
  intact when you continue a chat on another device. When you are signed in with
  a Teyrin plan or free pass, those short search queries go first to Teyrin's
  zero-logging cloud search service (billing.teyrin.app, hosted on Cloudflare
  Workers), which forwards only the search query to Brave Search (with Tavily as
  backup) and does not log your queries; if cloud search is unavailable or you
  are not signed in on desktop, Teyrin falls back to Exa's hosted search,
  DuckDuckGo and Wikipedia. When you ask about a confirmed public visitor
  attraction, Teyrin may fetch public thumbnail photos from Wikipedia and
  Wikimedia Commons (filtering out personal phrasing, common personal names,
  private topics and private addresses); place photo galleries store only
  validated HTTPS Wikimedia URLs (never inline base64 image data embedded in
  chat history or forwarded to AI models or sync; cleaning of legacy inline
  base64 thumbnails applies strictly to Teyrin's own earlier assistant
  `teyrin-gallery` cards, so user messages, pasted code, CSS/HTML/TypeScript/SVG
  data URIs and tool results are never modified). When you ask about visiting a
  town, Teyrin looks up that town and the places around it, and may show them on
  a map. Only the town's name, the places' names and the map squares on screen
  are sent, never your message or account. They go to Teyrin's own places server
  (places.teyrin.app, hosted on Cloudflare Workers), which keeps public answers
  so it can share them, keeps no request logs and stores nothing about who
  asked. If that server is not available, they go to Wikipedia and OpenStreetMap
  directly. When a desktop answer shows product cards, Teyrin
  opens the product page the answer used and the photo that page shares, straight
  from this computer. When a shop refuses, it uses the picture your AI plan's own
  web search showed for that page. The photos are kept encrypted on this computer, never
  synced, and never fetched in private or Incognito chats. Pages you or Teyrin open load from their own sites as they would in
  any browser (on standalone mobile Cloud Chat, clean public HTTPS page reads go
  through `/v1/fetch` on `billing.teyrin.app`, which strips common tracking
  parameters and blocks local or private network addresses).
- **Weather.** Asking about the weather sends the confirmed public place you
  name to Open-Meteo (fast shortcuts filter out personal phrasing, private
  topics, two-word names ending in common surname-like place words (unless on
  our known landmarks list), and bare generic place words, and saved
  memories or private history are never included in outgoing weather queries).
- **Your own Chrome**, only if you install Teyrin's extension and choose it. The
  extension talks to Teyrin on the same computer.
- **Voice.** What you say is turned into text by the speech tools built into
  your device. On some phones Apple or Google does this online. On a computer
  with an OpenAI or Google key connected, that service does it instead, unless
  you choose this computer in the voice settings. Replies are read aloud by your
  device's own voice, or, with Plus, Pro or Business, by Teyrin's natural voice.
  That is on when you have one of those plans, and you can switch it off in
  Settings on a phone or in the voice settings on a computer. For the natural
  voice, only the words of the reply are sent (`POST /v1/audio/speech`, made by
  DeepInfra with Kokoro-82M), never your recording. It is not used for Incognito
  or local-only chats, answers from a model on your computer, chats that hold
  Google Workspace data, answers that cite files marked confidential or
  restricted, replies with a detected secret in them, or replies that are not in
  English. Teyrin and Cloudflare keep neither the words nor the audio.
- **Your phone.** The phone apps can connect
  to your computer directly or through a tunnel you set up. Some of those tunnels
  are run by other companies, such as Tailscale or Cloudflare. When your phone
  is paired directly with your computer, portable personal memories, **Undo**
  removals and **“Remember this?”** decisions sync directly over that encrypted
  paired link without requiring a paid Cloud Sync subscription — strictly
  excluding local-only memories, restricted items, Incognito and Private Vault
  chats, and Google Workspace isolated items.
- **Our phone connection**, only if you turn it on in Settings → Phone. Your phone
  and computer then meet through our own service, which runs on Cloudflare. What
  they send is encrypted between the two, so neither we nor Cloudflare can read
  it. The service sees both network addresses while they are connected. It keeps a
  daily count of how much each computer sends, under a random-looking number and
  not your name.
- **People you share a project with**, only once you make a link in Projects →
  Share. They open it in their browser, and what you ticked goes from your
  computer to theirs through the same service. It is encrypted between the two,
  so neither we nor Cloudflare can read it on the way. Nothing is stored there,
  and it works only while Teyrin is open on your computer. Teyrin tries to take
  passwords and keys out of chats first, but check what you share: people can
  copy what they see. Your computer keeps the names they give and the messages
  you write to each other until you stop sharing. Private Vault, Incognito and
  Google Workspace isolated chats are never offered, and files you added are
  shared only if you tick each one.
- **Reporting a reply.** If you report a reply, your reason, any
  note and the app version are e-mailed to us. The reply is included only if you
  choose. We use reports to make Teyrin safer.
- **Optional Cloud Sync and encrypted cloud backups.** Only if you subscribe to
  Cloud Sync, Plus, Pro or a Business plan. Subscribing starts it, as the plan
  screen says beside the Subscribe button, and you can turn it off in Settings →
  Backups & Cloud Sync. If you subscribed before a plan included all of this,
  Teyrin asks you once and adds nothing until you say yes. Teyrin then uploads
  only your ordinary chats, end-to-end encrypted projects (`kind: "project"` —
  project name, instructions and linked ordinary conversation IDs, strictly
  excluding Incognito, Local-only and Google Workspace isolated chats), portable
  personal memories (`kind: "memory"` — profile, preferences, family, projects
  and general slots) and custom skills (plus automatic daily and manual backup
  snapshots of those same items) to our sync service (sync.teyrin.app), hosted
  on Cloudflare Workers and Cloudflare D1. Everything is encrypted on your
  device (AES-256-GCM) before upload using a key derived from your Cloud Sync
  recovery key. We never receive your recovery key in a form we can open, and
  cannot read the contents of your chats, projects, memories, skills or backups. "Local only"
  chats and local-only memories, Incognito and Private Vault chats, Google
  Workspace isolated conversations and memories, restricted or secret items,
  repo-specific coding diagnostics, local files, automations, passwords,
  desktop-only OAuth tokens, local CLI logins and local folder permissions are
  never uploaded. Without a plan, AI model API keys stay strictly on each
  device. With one, **Encrypted API Key Sync** lets your other devices use them:
  Teyrin uploads your model provider API keys encrypted under a separate vault
  key derived from your Sync Recovery Key (never included in cloud backups, and
  never readable by Teyrin). You can turn it off, or remove the synced keys, in
  Settings → Backups & Cloud Sync. The iPhone app asks you before it uses this.
  Apps you connect on one computer also appear on your
  other computers. What each needs (its name, address and, for an app that uses a
  fixed key, that key) is encrypted under the same separate vault key, so Teyrin
  cannot read that copy. Sign-ins that renew themselves are never copied between
  computers: another computer borrows short-lived access from the encrypted copy
  in Teyrin Cloud described below. Google Workspace, apps that run as a program on
  one computer, and your permission choices are never carried over.
  If you lose a device while Encrypted API Key Sync is enabled, revoke that
  device in Settings and rotate synced keys with your model providers. When
  using **Cloud Chat** on the phone app without a computer online, prompts —
  together with any images resized on-device (max 1,568 px, EXIF stripped) or
  PDF/Office/plain-text document text extracted locally on-device that you
  attach to a message — go either to Teyrin's zero-retention hosted model
  service (for Teyrin plan or free starter models) or directly over HTTPS from
  your phone to your chosen model provider using your own API key. Standalone
  mobile Cloud Chat can also use Teyrin's zero-logging Cloud Web Search
  (`/v1/search`, sending only AI-constructed short public queries and never
  verbatim private prompts) and clean public HTTPS page reader (`/v1/fetch`,
  which strips common tracking parameters and blocks local/private addresses) to
  provide verified clickable citations and live weather or public attraction
  photos — strictly disabled in Incognito and Local-only chats, and switchable
  in Settings. **Paid-plan FLUX image generation:** on eligible paid plans (Plus
  or Pro; strictly disabled on Free, Cloud Sync and Incognito chats), in-chat
  image generation sends your image prompt through `billing.teyrin.app`
  (`/v1/images`) to DeepInfra's FLUX models (`FLUX-1-schnell` or `FLUX-1-dev`)
  requesting inline `b64_json` data only. Prompts containing detected secrets
  (private keys, API keys, tokens or credentials) are blocked before any
  upstream call, and zero generated images are stored on Cloudflare or upstream
  servers. **Cloud Connectors & Single-Authority Cloud Token Vault:** without a
  plan, sign-ins stay on your computer. With one, your connections also work
  while your computers are off, and Cloud Sync (with a shared Recovery Key) is
  required for this so desktop and phone share the same owner scope. A phone you
  have already paired with your computer joins your plan by itself, once; after
  that, your computer asks you first. During Cloud Sync setup on Desktop, Teyrin
  persists an encrypted pending recovery key locally before calling
  `POST /v1/cloud-owner/migrate` (re-encrypting owner-bound blobs on the server)
  so an interrupted setup resumes with the exact same key and clears the pending
  key only after setup and sync complete. Single-computer vaults move connectors
  and briefings automatically when changing vaults, and automatic purchase
  recovery keys on iPhone and Android are marked unshared until paired or synced
  with another device so joining a computer's vault migrates the phone's
  existing connectors, approvals, briefings and push registrations cleanly. To
  detect whether a vault is shared even before another device adds chats,
  Desktop writes an end-to-end encrypted per-device vault membership marker when
  creating or joining a vault. Opening Cloud Sync settings returns your locally
  saved status immediately with zero network downloads; bounded (5-second)
  incremental vault-membership verification runs only when turning sync off or
  switching vaults — failing closed to an explicit choice ("Move to new vault",
  "Keep on old vault", or "Cancel") whenever a vault is shared or solo ownership
  cannot be confirmed, never moving shared connectors or briefings away from
  other devices without your explicit choice, and showing a notice with a quick
  option to pause briefings left behind on the old vault (which pauses those
  briefings for all devices still connected to that old vault). This covers all
  your connections, including any you connect later, unless you turn it off for
  all of them or for one at a time in Settings → Connections (supported
  connectors: GitHub, Notion, Linear, Stripe, Microsoft 365, or a public HTTPS
  remote MCP server). For each one it covers, Teyrin stores the connector's
  OAuth token bundle or API credential in the Single-Authority Cloud Token Vault
  on `sync.teyrin.app`, envelope-encrypted at rest (AES-256-GCM under a
  dedicated master key, stored separately from your end-to-end encrypted sync
  vault). While phone access is enabled for an OAuth connector, Desktop fetches
  short-lived access tokens from `sync.teyrin.app` rather than refreshing its
  own copy; token refreshes are synchronised with a database-backed lock across
  server instances so concurrent desktop and phone requests never race to
  invalidate rotating refresh tokens. Turning phone access off uses a safe
  two-phase handback (`/demote` → verified desktop `safeStorage` save →
  `/demote-confirm`) so cloud credentials are revoked and wiped only after your
  computer confirms saving its live rotated sign-in (and missing connectors
  return `404` rather than reporting false success). Disconnecting something on
  your computer deletes its copy too, or as soon as the computer is next online,
  and pausing it while everything is shared removes the copy until you resume
  it. Fixed API keys (such as Stripe or Linear API keys) are never exported from
  the cloud token route — they are used only inside `sync.teyrin.app` to run
  approved connector actions. **Per-owner Team isolation:** on multi-seat /
  Business Team plans, Cloud Connectors, pending approvals, push device
  registrations and 24/7 Cloud Briefings are scoped strictly to the individual
  member who added them and cannot be listed, invoked, briefed from or
  downloaded by colleagues on the same Team subscription. **Google Workspace is
  strictly excluded from Cloud Connectors, the Cloud Token Vault and 24/7 Cloud
  Briefings** (desktop-only, blocked on both clients and `sync.teyrin.app`)
  until Google CASA Tier 2 verification covers `sync.teyrin.app`. Every write,
  send, post, delete, payment, or unannotated remote MCP action requires
  explicit one-tap approval showing the full unredacted action details before
  running. While awaiting your decision (up to 15 minutes), pending approval
  payloads are AES-256-GCM encrypted at rest on `sync.teyrin.app` (bound to your
  subscription, owner scope and approval ID, with no plaintext argument previews
  stored in the database) and are immediately purged upon resolution, denial,
  connector-edit invalidation, or expiry; only minimal non-content audit
  metadata remains (approval ID, connector name and revision, tool name, status,
  SHA-256 argument digest, and timestamps). **Optional 24/7 Cloud Briefings:**
  paid-plan subscribers can schedule optional read-only daily, weekday or weekly
  Cloud Briefings on `sync.teyrin.app` using local time and an IANA timezone
  (adjusting automatically across Daylight Saving Time changes). Active
  subscription entitlement (honouring the same 14-day renewal grace period as
  billing) is verified before every scheduled run and every manual run-now,
  immediately pausing the briefing with zero external calls only if a plan has
  ended or been refunded — transient server, network or configuration errors
  (`401`, `403`, `5xx`) never pause briefings, and paused briefings resume
  automatically once a plan is renewed. Shortened briefing item lists show exact
  "and N more" counts. Cloud Briefings enforce a strict read-only safety floor
  (optional Open-Meteo weather plus strictly allowlisted read-only tools on
  promoted Cloud Connectors — never unattended writes, sends, deletions or
  payments, and never Google Workspace until CASA Tier 2 clears). Both completed
  briefing results (including run titles) and sensitive briefing configuration
  (title, Focus prompt and weather location) are AES-256-GCM encrypted at rest
  on `sync.teyrin.app` (bound to your subscription, owner scope and briefing/run
  ID); only minimal non-sensitive scheduling fields needed to trigger runs
  (local hour and minute, IANA timezone, cadence, enabled/paused state, selected
  connector IDs and timestamps) remain stored in plaintext. Completed briefing
  runs are automatically purged after 30 days, and deleted immediately if you
  delete the briefing or delete your synced cloud data. **Optional phone
  location and zero-content push notifications:** location sharing on Android
  and iPhone is strictly off by default and never runs in the background. If you
  turn it on in Settings, Teyrin reads your approximate city-level location
  (rounded to roughly 1 km) only while the app is open to help answer nearby
  questions in standard chats (never in Incognito or Local-only chats), and
  Teyrin does not store location history. Optional APNs (iPhone) and FCM
  (Android) push wake notifications (for approvals needed, finished tasks, new
  replies or ready briefings) are strictly zero-content: push device tokens are
  AES-256-GCM encrypted at rest on `sync.teyrin.app` (bound to your
  subscription, owner scope and device ID, never returned by any API, and
  deleted automatically when unregistered), and the server strictly rejects
  custom titles, bodies or extra fields — Apple and Google receive only fixed
  generic server-side wake text (such as "Approval needed in Teyrin" or "Your
  briefing is ready") plus an optional opaque target ID, never message text,
  emails, memories, diffs, prompts or secrets. You can set quiet hours or turn
  off push wake alerts in Settings on phone or desktop. **Deleting synced cloud
  data (single-seat vs Team plans):** on single-seat plans, choosing "Delete all
  synced cloud data" immediately deletes all synced records, backups, device
  registrations, cloud connectors, approvals, encrypted push device tokens and
  cloud briefings/runs for that subscription. On multi-seat / Business Team
  plans, "Delete all synced cloud data" deletes ONLY the calling member's own
  connectors, approvals, briefings, briefing runs, push registrations and their
  namespace's synced chats and backups — colleagues' data and devices remain
  untouched, and team-wide deletion is refused (`403 team_owner_required`) until
  a verified plan-owner role exists. Our sync service can still see technical
  routing metadata needed to deliver updates, detect shared-vault membership and
  enforce plan limits: your opaque subscription ID, device ID, computer name,
  operating system, opaque vault namespace ID (including per-vault active device
  membership timestamps on existing vaults), record kind and ID, revision
  numbers, timestamps, backup snapshot labels and expiry times, and your IP
  address while syncing. Encrypted automatic backup snapshots are kept on a
  fixed retention schedule: 30 daily restore points (plus up to 5 separate
  manual snapshots, expiring after 30 days) on Cloud Sync and Plus plans, or 30
  daily plus 12 monthly restore points spanning up to 365 days (plus up to 10
  separate manual snapshots, expiring after 365 days) on Pro plans. Manual
  snapshots use dedicated slots and never overwrite or displace automatic
  restore points. If a paid plan ends, synced records, backups and device
  records are automatically deleted 30 days after the paid period finishes. You
  can delete all of your synced cloud data and backups immediately at any time
  from Settings → Backups & Cloud Sync → Delete all synced cloud data, even
  after turning Cloud Sync off on a computer or after a plan ends.
- **Signing in with a passkey, if you add one.** A passkey is optional and only
  for people with a plan. It puts your plan on another of your devices and
  unlocks your synced chats there. Our billing service (billing.teyrin.app) keeps
  the passkey's public key and its random number, the kind of device it was added
  on, when it was added and last used, a one-way code that keeps your passkeys
  apart from a colleague's, and a copy of your recovery key. Your device locks
  that copy with a secret that only your passkey gives, and we never receive the
  secret, so we can't open the copy or your chats. We never receive your
  fingerprint, face or PIN. You sign in on our page teyrin.app/sign-in, which has
  no cookies or analytics. You can remove a passkey in Settings → Plans & Usage.
  Deleting your synced cloud data removes them all, and they are deleted 30 days
  after a plan ends. Your passwords app, such as Google Password Manager or Apple
  Passwords, keeps its own copy until you delete it there.
- **Optional paid plans and free starter model.** If you subscribe to Teyrin
  Cloud Sync, Plus or Pro, buy Extra AI Credit, or explicitly turn on the free
  starter model on the web, purchases are sold through Onelink (Stripe Managed
  Payments) acting as Merchant of Record on behalf of FIELDRADAR LTD (shown as
  “Sold through Onelink” at checkout). If you subscribe directly inside the
  iPhone or Android app, purchases are processed by the Apple App Store or
  Google Play acting as Merchant of Record and verified directly by our billing
  service (`billing.teyrin.app`) without third-party subscription analytics or
  tracking SDKs. To protect mobile store purchases against unauthorised sharing
  without locking out paying owners, Teyrin generates your Recovery Key prior to
  your first purchase and binds the subscription to a one-way hash of that
  account secret (rotating the stored hash if an already-known device updates
  its key). Adding a second phone uses your Recovery Key or a short-lived
  one-time transfer code created from any linked device (including a linked
  computer; limited to 5 failed guesses per 15 minutes, invalidating active
  codes on lockout). If you delete and reinstall the app on a phone, "Move my
  plan to this phone" verifies your store receipt, signs out the previous lost
  phone, and moves your plan to the reinstalled phone (capped at 3 moves per 30
  days). On iPhone, participating in Apple's App Store Consumption API
  during refund reviews is optional and off by default. Changing this toggle in
  Settings syncs your choice live to `billing.teyrin.app` (showing a pending
  state if offline rather than assuming it took effect), and withdrawing consent
  stops future reports from being sent. When enabled and Apple requests
  consumption data for a specific transaction ID, `billing.teyrin.app` sends
  only the transaction-linked fields we can substantiate — the transaction ID,
  your opaque app account token (when bound), coarse account-tenure bucket,
  allowance consumption status (`Not consumed`, `Partially consumed`, or
  `Fully consumed`), `customerConsented: true`, `deliveryStatus: 0`,
  `platform: 1`, and `sampleContentProvided: false` — and explicitly sends `0`
  (Undeclared) for all unsubstantiated fields (`lifetimeDollarsPurchased`,
  `lifetimeDollarsRefunded`, `playTime`, and `userStatus`). It never includes
  chats, prompts, files, or personal details.
  Our billing service on Cloudflare stores only opaque subscription and device
  IDs plus anonymous usage totals — never your name, e-mail address, card
  details or chat contents. Optional internal billing alerts (`subscribed`,
  `plan_changed`, `canceled` — including immediate cancellation notices —
  `unpaid` and `refunded`) and aggregate usage statistics
  (`GET /v1/internal/stats`) expose strictly non-PII plan, store, seat and
  aggregate count metadata — never customer names, e-mail addresses, payment
  details, receipts, tokens or secrets; alert deduplication stores only non-PII
  event keys (`owner_alert_events`, automatically pruned after 90 days). For the
  free starter model, the billing service also stores a daily one-way hash of
  your network (IP) address (`free_spending`) to prevent abuse of the free daily
  limit; old daily IP-hash counters are deleted automatically after two days,
  while strictly hash-free daily aggregate integer totals (`free_daily_totals`,
  containing zero IP hashes, addresses or identifiers and automatically pruned
  after 30 days) power the optional 7-day aggregate service statistics. Included
  model requests go through that service to DeepInfra, a company in the United
  States that runs the models on its own computers there. It agrees to keep what
  you send only for as long as it takes to answer, except where the law,
  security or abuse checks require more, and not to train AI models with it. If
  you do not subscribe, opt into the free starter model, or choose to view plans
  in Settings, your computer never contacts our billing service.
- **Model lists and prices.** Once you connect a cloud provider, Teyrin
  regularly downloads public model information from that provider, OpenRouter and
  models.dev. If you add an Artificial Analysis key, it also downloads their
  model ratings. These requests contain no chats or files.
- **Updates.** A released copy asks the update address built into it for the
  latest version when it opens, about once an hour while it stays open, and when you open
  Settings → About. The update server sees your IP address, as any web server
  does.

A new copy with nothing connected contacts nobody except, in a released copy, the
update address.

## Google Workspace and Google APIs

Connecting Google Workspace (Gmail, Google Drive and Google Calendar) is
optional. If you connect it, Teyrin requests only the permissions needed for the
features you use: reading Gmail messages (`gmail.readonly`), creating drafts or
sending Gmail messages with your approval (`gmail.compose`), searching and
reading Google Drive files (`drive.readonly`), listing calendars and viewing
events (`calendar.readonly`), and creating Google Calendar events with your
approval (`calendar.events`).

The use of raw or derived user data received from Workspace APIs will adhere to
the
[Google API Services User Data Policy](https://developers.google.com/terms/api-services-user-data-policy),
including the Limited Use requirements.

- **Only for features you trigger.** Teyrin accesses Google data only to carry
  out the user-facing features you explicitly request inside the app. Sending an
  e-mail or creating a calendar event asks for your approval first unless you
  choose otherwise in Settings.
- **No server and no human reading.** Because Teyrin runs on your computer with
  no Teyrin server holding your data, FIELDRADAR LTD does not receive, store or
  read your Gmail, Drive or Calendar data. Humans at FIELDRADAR LTD never read
  Google user data.
- **No advertising or data sales.** We never use or transfer Google user data for
  serving advertising (including personalised or interest-based ads) and never
  sell Google user data.
- **Auditable AI/ML data isolation (no general training).** Raw, aggregated, or
  derived Google Workspace user data is never used to train generalised artificial
  intelligence (AI) or machine learning (ML) models and is never transferred to
  third-party AI providers or tiers that train on customer data. Any
  conversation that accesses Gmail, Google Drive, or Google Calendar is durably
  marked as Google Workspace isolated inside Teyrin's local encrypted database
  and restricted strictly to five verified routes:
  - **Ollama (local / offline):** loopback-only local execution on your own
    computer.
  - **OpenRouter:** strictly with mandatory per-request Zero Data Retention and
    no-collection payload flags (`provider.data_collection = "deny"` and
    `provider.zdr = true`); free (`:free`) endpoints are blocked.
  - **Anthropic Commercial API** (`api.anthropic.com`, paid commercial API terms
    — no model training).
  - **OpenAI Commercial API** (`api.openai.com`, paid API terms — no model
    training).
  - **Teyrin hosted plans & free starter** (`billing.teyrin.app` → DeepInfra
    commercial Zero Data Retention and no-training inference, with zero prompt
    logging).
    All other AI providers — DeepSeek, Google Gemini BYOK API, Mistral AI BYOK
    API, Alibaba Cloud, MiniMax, NVIDIA, AllModels, custom generic endpoints, and
    consumer CLI subscriptions (Claude, ChatGPT / Codex, Gemini, Antigravity, and
    OpenCode CLIs) — are technically blocked from Google Workspace tools,
    conversations, memory, and cross-conversation recall. Isolated Google
    Workspace conversations also remain local on your computer and are excluded
    from Cloud Sync, automatic memory extraction, web search, background
    compaction, and multi-agent Orchestrate.
- **Self-hosted and offline models (Ollama).** You may optionally run
  open-weight, self-hosted, or offline AI models locally on your own computer
  via Ollama (`http://127.0.0.1:11434`, strict loopback-only) — including
  open-weight model families whose separate commercial or cloud services may
  train on user data (such as DeepSeek, Qwen, Mistral, Llama, or Gemma weights).
  In this strictly offline local mode, Google user data is processed solely on
  your own machine and is never transmitted back to the model creator or any
  third-party API for training or secondary purposes.
- **Disconnecting and revoking access.** You can disconnect Google in Teyrin's
  Settings at any time, which removes the saved sign-in tokens from your
  computer. You can also revoke Teyrin's access at any time from your
  [Google Account permissions](https://myaccount.google.com/permissions).

## Things Teyrin will not do without asking

Purchases, payments and deleting your data always need your approval, even with
approvals switched off. The one exception is deleting a file with the coding
tools in a folder you opened for coding: that follows your approval setting, and
Undo restores it. Passwords and private keys that Teyrin detects in content are
not sent to cloud models. Detection is not perfect, so avoid pasting them.

## Your choices

Delete a chat or memory in the app; disconnect a provider or service in Settings;
use a chat in Incognito, or a local model, for things you want kept closer.
Removing Teyrin's data folder removes what Teyrin stored on that computer.
Information already sent to a provider or service has to be deleted there.

## Deleting your data

Teyrin has no accounts, and your local chats and files stay on your own computer
and phone, so you can delete those yourself as described above. If you turned on
optional Cloud Sync & Encrypted Backups, you can delete your synced cloud data
immediately in Settings → Backups & Cloud Sync → Delete all synced cloud data
(this works even if you have already turned Cloud Sync off or your plan has
ended; lapsed accounts are also purged automatically 30 days after the paid
period ends). On single-seat plans this deletes every encrypted record, backup
snapshot, device registration, cloud connector, approval, push device token and
briefing for the subscription; on multi-seat / Business Team plans it deletes
ONLY your own member-scoped connectors, approvals, briefings, push registrations
and your namespace's synced chats and backups while leaving colleagues' data and
devices untouched (team-wide deletion is refused until a verified plan-owner
role exists). Aside from encrypted sync ciphertext you choose to store,
FIELDRADAR LTD holds
only the e-mails and reply reports you send us. To have those deleted:

1. E-mail hello@teyrin.app with the subject "Delete my data".
2. For e-mails, write from the address you used. For a reply report, say roughly
   when you sent it and what it was about, because reports don't carry your name.

We delete what you ask for and tell you when it is done, within one month. Reports
and e-mails you don't ask about are kept while we need them to answer you or make
Teyrin safer.

## This website and e-mail

teyrin.app sets no cookies and does not track you across sites. It uses
privacy-first Cloudflare Web Analytics (cookie-free, aggregated page views and
performance counts without personal profiles or advertising) to understand how
visitors find and read the site. Cloudflare hosts the site and, like any web
host, handles your IP address to deliver the pages and keep them secure.

If you e-mail us, Cloudflare passes the message on and Google stores it in our
mailbox. We use your address and what you wrote to answer you and to run
testing, because we have a legitimate interest in doing so. We keep it while it
is needed for that, and delete it if you ask.

## Your rights

You can ask us for a copy of the personal information we hold about you, or ask
us to correct it, delete it or stop using it. E-mail hello@teyrin.app. We hold
only what you send us: we can't see what is in your copy of Teyrin. If you are
unhappy with our answer, you can complain to the Information Commissioner's
Office at ico.org.uk.
