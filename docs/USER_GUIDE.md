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
