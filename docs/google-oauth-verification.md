# Google OAuth verification guide

Copy-paste checklist for opening Teyrin's Google Workspace sign-in (Gmail,
Google Drive and Google Calendar) beyond Testing mode for **FIELDRADAR LTD**
(company number `17347198`).

## 1. Verify domain ownership (do this first)

No `google-site-verification` DNS TXT record exists on `teyrin.app` yet.

1. Open [Google Search Console](https://search.google.com/search-console) and
   sign in with the Google account that owns the Google Cloud project.
2. Choose **Add property** → **Domain** and enter `teyrin.app`.
3. Copy the single TXT verification value Google displays (it starts with
   `google-site-verification=`).
4. Add it as a DNS TXT record on `teyrin.app` in Cloudflare (no proxy, default
   TTL), wait a minute, and click **Verify** in Google Search Console.

## 2. Google Auth Platform → Branding values

| Field                         | Exact value                                                          |
| ----------------------------- | -------------------------------------------------------------------- |
| App name                      | `Teyrin`                                                             |
| User support email            | `hello@teyrin.app`                                                   |
| App logo                      | `docs/assets/teyrin-google-logo-120.png` (120 × 120 PNG, under 1 MB) |
| App domain — Homepage         | `https://teyrin.app`                                                 |
| App domain — Privacy policy   | `https://teyrin.app/privacy`                                         |
| App domain — Terms of service | Optional (not currently published)                                   |
| Authorised domain             | `teyrin.app`                                                         |
| Developer contact email       | `hello@teyrin.app`                                                   |

Double-check that `https://teyrin.app` and `https://teyrin.app/privacy` are
reachable publicly and show **Privacy Policy** in the footer, and that
`hello@teyrin.app` forwarding delivers to your inbox (tested 23 December 2026).

## 3. Data Access — requested scopes & justifications

Teyrin requests `openid email profile` alongside these five Google Workspace
scopes. Confirm no extra scopes appear under **Google Auth Platform → Data
Access**.

### `https://www.googleapis.com/auth/gmail.readonly` (Restricted)

> Teyrin is a local desktop AI workspace that runs directly on the user's own
> Mac with no Teyrin server holding user data. When a user explicitly connects
> Google Workspace and asks Teyrin to search, read or summarise messages in
> their inbox, Teyrin uses `gmail.readonly` directly from the user's computer
> to fetch only the requested e-mails. OAuth tokens are stored encrypted in the
> operating system's protected keychain. FIELDRADAR LTD never receives, reads,
> sells or uses Gmail data for advertising or generalised AI/ML model training.

### `https://www.googleapis.com/auth/gmail.compose` (Restricted)

> When a user explicitly asks Teyrin to draft or send an e-mail reply or new
> message, Teyrin uses `gmail.compose` to create drafts or send messages on
> the user's behalf. Teyrin displays a clear approval card showing the
> recipient, subject and body before sending any e-mail unless the user has
> explicitly enabled a standing permission inside Teyrin's own Settings UI.
> No Teyrin server handles message contents, and Gmail data is never used for
> advertising or generalised AI/ML model training.

### `https://www.googleapis.com/auth/drive.readonly` (Restricted)

> When a user explicitly asks Teyrin to find, read or summarise a document,
> spreadsheet or presentation from their Google Drive, Teyrin uses
> `drive.readonly` directly from the user's computer to retrieve the requested
> files for that user-facing task. No Teyrin server stores or accesses Google
> Drive files, and Drive content is never used for advertising or generalised
> AI/ML model training.

### `https://www.googleapis.com/auth/calendar.readonly` (Sensitive)

> When a user explicitly asks Teyrin to check their schedule, find availability
> or summarise upcoming meetings, Teyrin uses `calendar.readonly` directly from
> the user's computer to read the relevant Google Calendar events and display
> them inside the app. No Teyrin server receives or stores calendar data.

### `https://www.googleapis.com/auth/calendar.events` (Sensitive)

> When a user explicitly asks Teyrin to create, update or cancel a meeting on
> their Google Calendar, Teyrin uses `calendar.events` to apply the change.
> Teyrin shows an approval card detailing the exact event changes before
> modifying the user's calendar unless the user has explicitly granted a
> standing permission in Settings. No Teyrin server stores calendar data.

## 4. Demo video script (unlisted YouTube, English, 2–3 minutes)

Google's reviewers reject videos that hide the consent screen URL or skip a
requested scope. Record your screen at 1080p with clear audio or concise
on-screen captions:

1. **Open Google sign-in from Teyrin (15–20 s):** Open Teyrin → Settings →
   Connections → Google Workspace and click Sign in so the system browser opens
   Google's OAuth consent screen.
2. **Pause on the consent screen (5–10 s):** Keep the full browser address bar
   visible (showing `client_id` and `accounts.google.com`) and scroll through
   every requested permission (Gmail read/compose, Drive read, Calendar read and
   events) before clicking Continue.
3. **Gmail read (`gmail.readonly`, 25 s):** Ask Teyrin to summarise a recent test
   e-mail thread and show the result on screen.
4. **Gmail compose (`gmail.compose`, 30 s):** Ask Teyrin to draft a reply to
   that test message; show the approval card with recipient, subject and body
   before approving (or saving as a draft).
5. **Google Drive read (`drive.readonly`, 25 s):** Ask Teyrin to find and
   summarise a test document stored in Google Drive.
6. **Google Calendar read (`calendar.readonly`, 20 s):** Ask Teyrin what is on
   your calendar for the next few days and show the returned events.
7. **Google Calendar write (`calendar.events`, 25 s):** Ask Teyrin to add a test
   event, show the approval card, approve it, and briefly show the created event
   in Google Calendar.
8. **Disconnect / revoke note (10 s):** Briefly show the Disconnect control in
   Teyrin's Settings so reviewers see how users remove access at any time.

Upload the recording to YouTube as **Unlisted** (not Private).

## 5. Publish and submit for verification

1. In Google Cloud Console → **Google Auth Platform → Audience**, switch
   **Publishing status** from **Testing** to **In production**.
2. Open **Google Auth Platform → Verification Centre**.
3. Confirm the app details, paste the unlisted YouTube demo video link and the
   scope justifications from section 3 above, and submit.
4. Monitor `hello@teyrin.app` (and your Google Cloud project owner inbox) for
   emails from Google's Trust & Safety team and reply promptly.

## 6. What to expect after submitting (CASA Tier 2)

- Because `gmail.readonly`, `gmail.compose` and `drive.readonly` are
  **restricted scopes**, after Google finishes its initial review it emails
  instructions to complete an independent **CASA Tier 2** security assessment
  through a Google / App Defense Alliance authorised lab (such as TAC Security
  or NowSecure).
- Indicative cost is roughly **\$500–\$900 / £400–£750 per year**, renewed
  every 12 months, and typically takes several weeks end to end (DAST/security
  scan plus a ~50-question assessment questionnaire and Letter of Validation).
- While testing with up to **100 named Google accounts**, staying in **Testing**
  mode is free and skips CASA (test users just reconnect every 7 days).
- If you ever wanted a faster phased launch, Google Calendar alone uses only
  sensitive scopes (no CASA requirement), whereas any Gmail read/compose or full
  Drive read scope triggers CASA Tier 2.
