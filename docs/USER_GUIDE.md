# Teyrin User Guide

Welcome to Teyrin — your personal AI workspace for chat, research, document creation, coding, and safe automation using your own AI provider keys or local models.

## Getting started

You can launch Teyrin right away without installing Python, LibreOffice, virtual machines, or developer tools.

- **With a plan you already pay for:** Choose Claude, ChatGPT or Gemini on the welcome screen and sign in through that company's own app.
- **With an API key:** Choose "Add a key" on the welcome screen, or open Settings → Models & Keys at any time (for example OpenAI, Anthropic, Google, DeepSeek, or OpenRouter). By default, ready cloud providers are available for confidential work unless you untick them in Settings. Teyrin never sends detected secrets such as passwords or private keys to cloud models.
- **Free, on your own computer:** Install Ollama, LM Studio, MLX-LM, llama.cpp, or Jan and Teyrin finds its models by itself.
- **Just looking:** Choose "Look around first". "Connect an AI" on a new chat brings the welcome screen back.

## Choosing a model (Auto presets, Manual, and Custom team)

Teyrin gives you three simple ways to pick which AI model handles a task:

- **Auto Economy:** Picks the lowest verified-cost suitable model for everyday work.
- **Auto Balanced (default):** Balances speed, reliability, and cost automatically.
- **Auto Maximum:** Prefers flagship quality models for demanding reasoning and complex tasks.
- **Auto Local only:** Keeps work strictly on models running on your own computer.
- **Manual lock:** Pins one specific model and refuses silent switching unless you opt in to fallback.
- **Custom team:** Lets you choose preferred models for different roles such as planning, building, reviewing, and repair.

Every reply includes a clear disclosure showing why that model was chosen, how long it took, and any known or partial spend in your chosen currency display (GBP or USD).

## Work Studio and documents

Work Studio creates, edits, checks, and exports documents in multiple formats including Word, Excel, PowerPoint, PDF, CSV, XML, and Markdown.

**Construction documents.** Ask for an RFI, WBS, method statement and risk assessment (RAMS), variation, delay notice, register, snag list, inspection and test plan, procurement schedule, site diary or progress report. Attach the drawings and specification first so Teyrin can quote them. Anything it can't find is marked to be confirmed. A competent person must check and sign safety documents, and whoever runs the contract should check notices, before you use them.

**Programmes of work.** Attach the drawings (as PDF or DXF), specification, schedule of works and contract dates, then ask, for example, "Produce a detailed programme for Microsoft Project". You get a Project XML file, which Asta Powerproject and Primavera P6 can also import, and an A3 Gantt chart PDF. Mention P6 to get an XER file too, or Excel to get a workbook with the activities, a work breakdown and a Gantt chart drawn in the cells. Typing a new date in the workbook moves that bar only; ask Teyrin for the change to move the later work too. Say where the job is and Teyrin keeps that country's public holidays, working week and paper size. Attach a Project XML or P6 XER file to have it read or changed. Check the durations and links before you rely on them.

**Drawings and measuring.** Teyrin looks at PDF drawings and opens CAD drawings saved as DXF. It can measure lengths, areas and counts once the scale is known; check them against a written dimension. It can't open DWG, IFC or `.mpp` files: save a drawing as DXF or PDF, and a programme as Project XML.

**Quotes, invoices, payment applications and bills of quantities.** Give the quantities, prices and tax rates, or attach the file they are in. Teyrin works out the totals, tax, discount and retention, and makes a PDF and an Excel workbook with live formulas. For the next payment application, say what has moved on since the last. Say which country it is for if that isn't where your computer is. These are printed documents: where the law requires structured e-invoices, send them through an approved system. Check tax rates yourself or with your accountant.

**Marking up a Word document.** Attach a contract, policy or tender and say what you want changed. The changes are tracked, with comments giving the reasons, so you or the other side can accept or reject each one in Word. Teyrin does not give legal advice.

**Filling in a form.** Attach a PDF form, Word template or questionnaire and give the answers, or the files they are in. The layout stays as it was and you get a new copy. Signatures, declarations and anything you haven't answered are left for you.

**Help for your trade.** Teyrin also has built-in guidance for tenders and contracts, property reports, manufacturing quality, accounts and cash flow, and food and hospitality. It is used when your request calls for it. A qualified person should check safety, food safety, accounts and contract documents before you use them.

- Large tables show the full filtered count with a button to load additional rows instead of hiding data silently.
- Built-in quality checks flag broken charts, missing fields, or likely text overflow before you share a file.
- Sensitive (confidential or restricted) generated previews — including structured exports, generated images, and browser screenshots — are kept strictly in temporary bounded memory rather than written as plain text to disk, so they do not persist across app restarts.

## Privacy, Incognito mode, and approvals

- **Your keys stay safe:** API keys and sign-in tokens are stored only in your computer's encrypted system store and are never exposed to web pages, documents, shell commands, or AI prompts.
- **Incognito chats:** Keep temporary conversations and memory separate from your project history. Choosing local-only incognito keeps everything on your computer.
- **Clear approvals:** Reading, searching, analysing, and drafting happen automatically. Sending messages, pushing code, deleting files, buying anything, submitting forms, or changing account settings always ask for your clear one-click approval first, unless you have set a narrow standing permission in Settings.
- **Immediate Stop:** Browser and computer control always display a visible Stop button and support a global halt shortcut.

## Browser and computer control

Settings → Safety & Spending is where you turn these on and choose where web tasks happen: Teyrin's own browser pane, a separate Chrome window, or your own Chrome with Teyrin's extension. On a Mac, Teyrin can work in an app that is behind the one you are using. It can't work while the screen is locked. Purchases, payments and deleting your data always ask you first, whatever your other settings.

## Working on folders and code

When you open a project folder, Teyrin defaults to running approved commands directly inside that folder with sensitive environment variables stripped out. You can switch any folder to Sandbox mode at any time. When multi-step orchestration runs on a direct project, checks run inside an isolated copy of the Git branch and require your approval before merging exact verified changes.

## Android companion app

You can pair your Android phone with your desktop app over your private network using a short-lived QR code. From your phone you can:

- Check recent chats, projects, and active tasks, and switch between Auto presets.
- Continue reading and drafting messages while offline — queued messages stay visible when you reopen a chat and send once reconnected.
- Review and decide approvals with biometric confirmation where supported.
- Remove a conversation or unpair your phone at any time, clearing cached chats, documents, and downloaded build files from the phone.

## Need help or want to manage spending?

Teyrin keeps Bring Your Own Key usage flexible — there are no mandatory spending limits forced upon you. Optional budget warnings and controls are available in Settings so you stay in charge of costs, and known spend from completed rounds is always preserved even if a later step does not report a price.
