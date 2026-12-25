<p align="center">
  <img src="site/img/icon-180.png" width="88" alt="Teyrin logo">
</p>

<h1 align="center">Teyrin</h1>

<p align="center">
  <strong>The open-source AI assistant for real work, not just code.</strong><br>
  It reads your files, makes the document, and asks before it sends anything.
</p>

<p align="center">
  <a href="https://download.teyrin.app/Teyrin-0.10.4-mac-arm64.dmg"><strong>Download for Mac</strong></a>
  &nbsp;·&nbsp;
  <a href="https://teyrin.app/download">Linux preview</a>
  &nbsp;·&nbsp;
  <a href="https://play.google.com/store/apps/details?id=com.teyrin.companion">Android app</a>
  &nbsp;·&nbsp;
  <a href="https://teyrin.app">Website</a>
</p>

<!-- Replace this picture with the 60-second video once it is recorded. -->

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: light)" srcset="site/img/quotes-light.webp">
    <img src="site/img/quotes-dark.webp" width="860" alt="Teyrin comparing three builders' quotes, with the items missing from each one and a likely total">
  </picture>
</p>

Teyrin is a desktop app. You give it a job in plain English, and it works on your
own computer with your own files. Use an AI plan or key you already have, or run a
model on your own machine.

It's free, there's no Teyrin account, and it doesn't collect analytics.

## What people use it for

- **"Compare these three quotes. Which is the best value?"** It reads the PDFs, finds
  what each one leaves out, and gives you a spreadsheet with working formulas.
- **"Turn my notes into a proposal I can send."** You get a Word document you can
  edit, and it tells you where your notes disagree.
- **"Read these drawings and the specification, and give me a programme for Microsoft
  Project."** It builds linked activities with lead times, public holidays and the
  critical path, saved as Project XML, Primavera P6 XER, a PDF Gantt chart or Excel.
- **"Mark up this contract for the supplier."** Each edit is a Word tracked change you can
  accept or reject, with a comment saying why.
- **"Invoice the hotel for this week's deliveries."** Teyrin works out the lines, tax and
  total itself, in the currency and language you need.
- **"Fill in this supplier form from our files."** The layout stays the same, and
  signatures and missing answers are left for you.
- **"Every Monday, check these sites and tell me what changed."** It runs on a schedule
  while Teyrin is open, and lists its sources.
- **"Fix this bug and show me the tests passing."** Bigger jobs can be split between
  several AI workers, with a separate one checking the result before you merge it.

[See examples for construction, finance, property and other industries](https://teyrin.app/industries)

<p align="center">
  <img src="site/img/doc-programme.webp" width="860" alt="A Gantt chart Teyrin made for a sample school extension, with the critical path, float and milestones">
</p>

## You stay in charge

- **It asks first.** Sending, posting and deleting wait for your approval. You can allow
  routine actions in Settings, but purchases, payments and deleting your data always ask.
- **You can always stop it.** A Stop button stays on screen whenever Teyrin controls a
  browser or an app.
- **Your keys stay on your computer.** They never go into a prompt, a web page or a
  shell command.
- **Web pages can't give it orders.** Text in a website, e-mail or file can't change what
  Teyrin is allowed to do.
- **Approve from your phone.** Pair the Android app by scanning a code. Messages between
  your phone and computer are encrypted end to end.

[How Teyrin handles your data](docs/PRIVACY.md) · [Security policy](SECURITY.md)

## Get started

1. [Download Teyrin](https://teyrin.app/download) and open it.
2. Connect an AI. Any one of these works:
   - a Claude, ChatGPT or Gemini plan, through that company's own app
   - an API key, such as OpenAI, Anthropic, Google, DeepSeek or OpenRouter
   - a free model on your own computer, with Ollama, LM Studio, MLX-LM, llama.cpp or Jan
3. Drop in a file and ask for something.

You don't need Python, Docker or Microsoft Office.

| Platform                             | Status                                                                               |
| ------------------------------------ | ------------------------------------------------------------------------------------ |
| Mac with Apple silicon (M1 or later) | Public beta, signed and notarised by Apple                                           |
| Linux (Debian, Ubuntu, Fedora)       | Preview                                                                              |
| Windows                              | Private beta, [ask for a copy](mailto:hello@teyrin.app)                              |
| Android 9 or later                   | [On Google Play](https://play.google.com/store/apps/details?id=com.teyrin.companion) |
| iPhone and iPad                      | Waiting for Apple's review                                                           |

## Is it right for you?

**Teyrin is a good fit** if your work is a mix of documents, research, e-mail and some
code, and you want one app that shows you what it's about to do.

**Something else may suit you better** if you only write code and live in the terminal.
[OpenCode](https://github.com/anomalyco/opencode) is excellent at that.
[Here is how we compare](https://teyrin.app/compare), including where others are ahead.

Teyrin is a young project in beta. Expect rough edges, and please
[tell us about them](https://github.com/TheYorkshireCoder/Teyrin/issues).

## Build it yourself

You need Node.js 24. Corepack installs the right version of pnpm.

```bash
git clone https://github.com/TheYorkshireCoder/Teyrin.git
cd Teyrin
corepack enable
corepack pnpm install --frozen-lockfile
corepack pnpm run dev
```

Run `corepack pnpm run check` before opening a pull request.

<details>
<summary>What's in this repository</summary>

| Folder                | What it is                                         |
| --------------------- | -------------------------------------------------- |
| `apps/desktop`        | The desktop app (Electron and TypeScript)          |
| `apps/android`        | The Android app (Kotlin)                           |
| `apps/ios`            | The iPhone and iPad app (Swift)                    |
| `packages`            | Shared code: chat, models, memory and documents    |
| `services/phone-link` | The encrypted link between your phone and computer |
| `site`                | The teyrin.app website                             |

The billing service for our optional paid plans is kept in a private repository. The apps
don't need it.

</details>

## Contributing

Bug reports are the most useful thing you can send us right now. If you want to change
code, start with [CONTRIBUTING.md](CONTRIBUTING.md). Please report security problems
privately, as [SECURITY.md](SECURITY.md) explains.

Teyrin is made by FIELDRADAR LTD in the UK and released under the
[Apache License 2.0](LICENSE).
