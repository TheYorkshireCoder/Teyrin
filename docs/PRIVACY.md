# Teyrin privacy policy

Last updated: 28 December 2026.

Teyrin is made by FIELDRADAR LTD, a company registered in England and Wales
(number 17347198). In this policy, "we" means FIELDRADAR LTD. You can reach us at
hello@teyrin.app.

## In short

Teyrin runs on your computer. By default there is no Teyrin account and no
Teyrin server holding your data. If you choose an optional paid plan and turn on
Cloud Sync & Encrypted Backups, only your end-to-end encrypted chats, projects
and custom skills are stored on our sync service — encrypted with a recovery key
we never see. The desktop and phone apps have no analytics, no advertising and
no automatic crash reports.

## What is kept on your computer

- **Chats, memory, projects and settings** are in a local database whose contents
  are encrypted (AES-256-GCM).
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
- **Your phone**, if you pair one, keeps its pairing key in protected storage. An
  Android phone also keeps recent chats, encrypted with a key held by Android; an
  iPhone does not. Files you open from either are saved in the app's private
  storage. Unpairing clears them.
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

- **AI providers.** Your message, and the parts of chats, files, memory or
  screenshots the task needs, go to the provider of the model that answers. If
  you choose Auto, Teyrin picks among the providers you connected. The model
  picker says where each model runs. With a local model, the message is not sent
  to an AI provider. Providers handle what they receive under their own policies.
- **Private-looking work.** Teyrin marks some messages and files as confidential.
  The cloud providers you connect may receive these unless you untick them,
  during setup or in Settings. Anything marked restricted is never sent to one.
- **Subscriptions.** If you use Claude, ChatGPT or Gemini through a plan you pay
  for, the message goes through that company's own app on your computer. That app
  may keep its own history and send its own usage information.
- **Services you connect**, such as e-mail, calendars, GitHub or MCP servers,
  when you or a task you started uses them.
- **Web search, place photos and browsing.** Unless you connect your own search
  provider (Perplexity, Tavily, Firecrawl or OpenRouter), built-in web search
  works as follows: when you are signed in with a Teyrin plan or free pass,
  search queries go first to Teyrin's zero-logging cloud search service
  (billing.teyrin.app, hosted on Cloudflare Workers), which forwards only the
  search query to Brave Search (with Tavily as backup) and does not log your
  queries; if cloud search is unavailable or you are not signed in, Teyrin falls
  back to Exa's hosted search, DuckDuckGo and Wikipedia. When you ask about a
  confirmed public visitor attraction, Teyrin may fetch public thumbnail photos
  from Wikipedia and Wikimedia Commons (never for private visits, people or
  private addresses). Pages you or Teyrin open load from their own sites as
  they would in any browser.
- **Weather.** Asking about the weather sends the place you name to Open-Meteo.
- **Your own Chrome**, only if you install Teyrin's extension and choose it. The
  extension talks to Teyrin on the same computer.
- **Voice.** Speech uses your computer's own tools, or OpenAI or Google if you
  select or have connected them for voice.
- **Your phone and invited people.** The phone apps and shared projects can connect
  to your computer directly or through a tunnel you set up. Some of those tunnels
  are run by other companies, such as Tailscale or Cloudflare.
- **Our phone connection**, only if you turn it on in Settings → Phone. Your phone
  and computer then meet through our own service, which runs on Cloudflare. What
  they send is encrypted between the two, so neither we nor Cloudflare can read
  it. The service sees both network addresses while they are connected. It keeps a
  daily count of how much each computer sends, under a random-looking number and
  not your name.
- **Reporting a reply.** If you report a reply, your reason, any
  note and the app version are e-mailed to us. The reply is included only if you
  choose. We use reports to make Teyrin safer.
- **Optional Cloud Sync and encrypted cloud backups.** Only if you subscribe to
  Cloud Sync, Plus or Pro and turn on Cloud Sync in Settings → Backups & Cloud
  Sync. Teyrin then uploads only your ordinary chats, projects and custom skills
  (plus automatic daily and manual backup snapshots of those same items) to our
  sync service (sync.teyrin.app), hosted on Cloudflare Workers and Cloudflare
  D1. Everything is encrypted on your computer (AES-256-GCM) before upload using
  a key derived from your Cloud Sync recovery key. We never receive or store
  your recovery key and cannot read the contents of your chats, projects, skills
  or backups. "Local only" chats, Incognito and Private Vault chats, local
  files, memories, automations, passwords, OAuth tokens, local CLI logins and
  local folder permissions are never uploaded. AI model API keys stay strictly
  on each device by default; only if you explicitly opt in to **Encrypted API
  Key Sync** in Settings → Backups & Cloud Sync does Teyrin upload your approved
  model provider API keys encrypted under a separate vault key derived from your
  Sync Recovery Key (never included in cloud backups, and never readable by
  Teyrin). If you lose a device while Encrypted API Key Sync is enabled, revoke
  that device in Settings and rotate synced keys with your model providers.
  When using **Cloud Chat** on the phone app without a computer online, prompts
  go either to Teyrin's zero-retention hosted model service (for Teyrin plan or
  free starter models) or directly over HTTPS from your phone to your chosen
  model provider using your own API key. **Optional phone location and
  notifications:** location sharing on Android and iPhone is strictly off by
  default and never runs in the background. If you turn it on in Settings,
  Teyrin reads your approximate city-level location (rounded to roughly 1 km)
  only while the app is open to help answer nearby questions in standard chats
  (never in Incognito or Local-only chats), and Teyrin does not store location
  history. Phone notifications use neutral lock-screen text and never expose
  private prompts or secrets. Our sync service can still see
  technical routing metadata needed to deliver updates and enforce plan limits:
  your opaque subscription ID, device ID, computer name, operating system,
  opaque vault namespace ID, record kind and ID, revision numbers, timestamps,
  backup snapshot labels and expiry times, and your IP address while syncing.
  Encrypted automatic backup snapshots are kept on a fixed retention schedule:
  30 daily restore points (plus up to 5 separate manual snapshots, expiring
  after 30 days) on Cloud Sync and Plus plans, or 30 daily plus 12 monthly
  restore points spanning up to 365 days (plus up to 10 separate manual
  snapshots, expiring after 365 days) on Pro plans. Manual snapshots use
  dedicated slots and never overwrite or displace automatic restore points.
  If a paid plan ends, synced records, backups and device records are
  automatically deleted 30 days after the paid period finishes. You can delete all of your synced cloud data and backups
  immediately at any time from Settings → Backups & Cloud Sync → Delete all
  synced cloud data, even after turning Cloud Sync off on a computer or after a
  plan ends.
- **Optional paid plans and free starter model.** If you subscribe to Teyrin
  Cloud Sync, Plus or Pro, buy Extra AI Credit, or explicitly turn on the free
  starter model, purchases are sold through Onelink (Stripe Managed Payments)
  acting as Merchant of Record on behalf of FIELDRADAR LTD (shown as “Sold
  through Onelink” at checkout).
  Our billing service on Cloudflare stores only opaque subscription and device
  IDs plus anonymous usage totals — never your name, e-mail address, card
  details or chat contents. For the free starter model, the billing service also
  stores a daily one-way hash of your network (IP) address to prevent abuse of
  the free daily limit; old daily counters are deleted automatically after two
  days. Included model requests go through that service to DeepInfra, a company in the United States that runs the models on its own computers there. It agrees to keep what you send only for as long as it takes to answer, except where the law, security or abuse checks require more, and not to train AI models with it. If you do not subscribe, opt into the free
  starter model, or choose to view plans in Settings, your computer never
  contacts our billing service.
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
optional Cloud Sync & Encrypted Backups, you can delete every encrypted record,
backup snapshot and device registration from our sync server immediately in
Settings → Backups & Cloud Sync → Delete all synced cloud data (this works even
if you have already turned Cloud Sync off or your plan has ended; lapsed
accounts are also purged automatically 30 days after the paid period ends).
Aside from encrypted sync ciphertext you choose to store, FIELDRADAR LTD holds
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
