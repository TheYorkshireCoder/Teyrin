import type { SkillRecordV1 } from "./skills-studio.js";

/**
 * Universal, sector-agnostic business operations, marketing, and publication
 * starter playbooks (works for every user in every industry: trades, agencies,
 * SaaS, consulting, retail, hospitality, healthcare admin, freelancers, etc.).
 *
 * Security invariant (AGENTS.md Rule 2 & 3):
 * - Guidance only (`canModifyPermissions: false`).
 * - Always drafts external messages, posts, or updates for human approval;
 *   never sends, publishes, deletes, or spends autonomously.
 */
export const BUSINESS_PLAYBOOKS_V1: readonly SkillRecordV1[] = [
  {
    body: [
      "Prepare a calm, honest Morning Business Pulse for {{business_focus}}.",
      "",
      "Scope & connected tools: {{sources}}",
      "",
      "Steps:",
      "1. Check every connected source relevant to the business (payments/billing such as Stripe or accounting, issue/error trackers such as Sentry/GitHub/Linear, inbox/support messages, upcoming calendar deadlines, and due items from the follow-up ledger).",
      "2. Report honestly which sources were checked and flag clearly if any source was paused, disconnected, or unavailable — never claim an 'all clear' when a source could not be checked.",
      "3. Summarise what changed since the last brief in four tight sections:",
      "   - **Revenue & Customers** — new sales, trials, renewals, failed payments, refunds, or invoices overdue.",
      "   - **Customer & Operational Urgencies** — support messages waiting, critical errors, or deadlines within 48 hours.",
      "   - **Follow-Ups Due Today** — leads, quotes, or partners ready for one polite check-in (with drafted replies ready to review).",
      "   - **Top 1–3 Priorities Today** — ordered by business impact.",
      "4. Draft any recommended email replies or follow-up notes for owner review only. Never send or charge without explicit owner approval.",
    ].join("\n"),
    canModifyPermissions: false,
    category: "Business Ops",
    description:
      "Daily executive pulse across revenue, errors, inbox, calendar deadlines, and due client follow-ups with honest source status.",
    inputs: [
      {
        defaultValue: "my active business operations",
        key: "business_focus",
        label: "Business or portfolio",
        placeholder: "e.g. client agency, online store, software products",
      },
      {
        defaultValue: "all connected business tools and follow-ups",
        key: "sources",
        label: "Sources to check",
        placeholder: "e.g. Stripe, inbox, calendar, GitHub, follow-up ledger",
      },
    ],
    mode: "ask",
    name: "morning-business-brief",
    readOnly: false,
    requestedTools: ["followups.list"],
    slashCommand: "/morning-business-brief",
    source: "built_in",
    title: "Morning Business Pulse",
    trust: "built_in",
  },
  {
    body: [
      "Prepare this week's Marketing & Outreach Pack for {{offering}}.",
      "",
      "Target audience & voice: {{audience_voice}}",
      "",
      "Deliver a ready-to-review pack containing:",
      "1. **Outreach / Peer-Feedback Drafts (3–5 notes)** — personalised, low-pressure messages written in plain language tailored to real people or organisations (ask for honest perspective or offer clear value; zero pushy sales jargon). Log new targets in the follow-up ledger only if asked.",
      "2. **1–2 Practical Social Posts** — grounded in real customer problems, behind-the-scenes proof, or honest lessons learned (incorporate real buyer phrases captured in memory or follow-up notes), plus a concrete suggestion for the accompanying screenshot, photo, or short video clip.",
      "3. **1 Evergreen Guide / Content Outline** — targeting high-intent search questions buyers actually type when looking for a solution, with clear headings, practical takeaways, and a gentle call to action.",
      "4. **Review Checklist** — highlight any facts, statistics, or links that need owner verification before publishing.",
      "",
      "Draft only: never auto-send outreach, never automate LinkedIn/social posting, and keep all personal/private customer records out of public searches.",
    ].join("\n"),
    canModifyPermissions: false,
    category: "Marketing",
    description:
      "Draft weekly personalised outreach notes, practical social posts, and an evergreen search-guide outline in the owner's voice.",
    inputs: [
      {
        defaultValue: "our main product or service",
        key: "offering",
        label: "Product or service",
        placeholder: "e.g. B2B service, local trade firm, SaaS product",
      },
      {
        defaultValue: "practical, honest, jargon-free tone",
        key: "audience_voice",
        label: "Audience & tone",
        placeholder: "e.g. UK small business owners, calm plain English",
      },
    ],
    mode: "ask",
    name: "weekly-marketing-prep",
    readOnly: false,
    requestedTools: ["web.search", "followups.list"],
    slashCommand: "/weekly-marketing-prep",
    source: "built_in",
    title: "Weekly Marketing & Outreach Pack",
    trust: "built_in",
  },
  {
    body: [
      "Build the Weekly Business Scorecard for {{period}}.",
      "",
      "Tracked metrics & goals: {{targets}}",
      "",
      "Deliver:",
      "1. **Five-Number Executive Table** — traffic/enquiries, trials or quotes issued, outreach notes sent & replies received, active paying customers/clients, and monthly revenue run-rate (or the owner's chosen 5 KPIs), comparing this week vs last week and against quarterly goals.",
      "2. **What Worked & What Stalled** — highlight real conversion wins, buyer feedback phrases, and the single biggest bottleneck to fix next week.",
      "3. **Tracker Update** — if an existing scorecard spreadsheet or workspace table is attached or connected, prepare the updated row with formulas intact (never overwrite historical rows).",
      "4. **One Focus for Next Week** — recommend the single highest-leverage action for the coming week.",
    ].join("\n"),
    canModifyPermissions: false,
    category: "Business Ops",
    description:
      "Weekly KPI scorecard comparing revenue, pipeline, outreach replies, and quarterly targets, highlighting the #1 bottleneck.",
    inputs: [
      {
        defaultValue: "this week",
        key: "period",
        label: "Week or period",
        placeholder: "e.g. Week ending Friday",
      },
      {
        defaultValue:
          "revenue, active customers, leads/trials, outreach replies, top priority",
        key: "targets",
        label: "Key metrics & targets",
        placeholder: "e.g. Q1 target £5k/mo, 5 outreach notes/week",
      },
    ],
    mode: "ask",
    name: "weekly-business-scorecard",
    readOnly: false,
    requestedTools: ["followups.list"],
    slashCommand: "/weekly-business-scorecard",
    source: "built_in",
    title: "Weekly Business Scorecard",
    trust: "built_in",
  },
  {
    body: [
      "Produce a publication-grade Executive PDF for {{document_purpose}}.",
      "",
      "Audience & style: {{audience}}",
      "",
      "Design rules for boardroom and grant-ready PDF quality:",
      '1. **Hero Cover Page** — use `coverPage.style: "executive_dark"` with a concise `eyebrow`, clear title & subtitle, 2–4 `highlights` pills, 3–4 cover `metrics` KPI tiles, and complete footer metadata (`organization`, `author`, `date`, `version`).',
      "2. **Executive Summary & Visual Rhythm** — open with a tight summary, a 4-item `metrics` strip, and a `callout` box highlighting the core rule or thesis.",
      "3. **Rich Visual Components (never walls of plain text)**:",
      "   - Use `card_grid` (2 or 3 columns) for roadmaps, option comparisons, playbooks, and quarterly themes.",
      "   - Use `table` with `badgeColumns` for colour-coded priority, margin, or status pills (`URGENT`, `HIGH`, `QUICK WIN`, `APPLY NOW`).",
      "   - Use `figure` charts (`stacked_bar`, `bar`, `line`) with a dashed `goalLine` target whenever showing forecasts or budgets.",
      '   - Use `allocation_bar` (`variant: "segmented"` for budget/revenue splits; `variant: "horizontal"` for weekly hours or capacity breakdowns).',
      '   - Use `architecture_layers` for layered system/workflow diagrams, `numbered_steps` for crisp 01/02/03 lifecycle timelines, `code_block` (`theme: "dark"`) for formulas/contracts/schemas, and `palette: "teal"` for clean modern editorial architecture specs.',
      "   - End with a printable `checklist` block for Week 1 actions or a desk scorecard.",
      "4. **Pagination Discipline** — use `page_break` intentionally between major sections so tables, charts, and cards never split awkwardly across pages. Never invent unverified figures: mark missing numbers clearly as `[to confirm]`.",
    ].join("\n"),
    canModifyPermissions: false,
    category: "Documents",
    description:
      "Design publication-grade PDFs (business plans, client proposals, grant bids, annual reports) with hero covers, KPI tiles, charts, and checklists.",
    inputs: [
      {
        defaultValue: "an executive business plan or client proposal",
        key: "document_purpose",
        label: "Document purpose",
        placeholder:
          "e.g. 2027 growth plan, grant application, client proposal",
      },
      {
        defaultValue: "decision-makers, clients, or grant advisers",
        key: "audience",
        label: "Target reader",
        placeholder: "e.g. commercial director, local business adviser, client",
      },
    ],
    mode: "ask",
    name: "executive-publication-pdf",
    readOnly: false,
    slashCommand: "/executive-publication-pdf",
    source: "built_in",
    title: "Publication-Grade Executive PDF",
    trust: "built_in",
  },
  {
    body: [
      "Manage client, lead, quote, or partner follow-ups for {{context}}.",
      "",
      "Cadence & rules: {{cadence}}",
      "",
      "How to work:",
      "1. Use `followups.list` to check who is due for a follow-up today or overdue, and `followups.log` / `followups.update` to keep the ledger accurate whenever messages are sent, replies arrive, or someone declines.",
      "2. Respect a calm, polite follow-up limit (default: one brief, respectful nudge after 7–10 days, then close cleanly if there is no reply — never pester).",
      "3. Whenever a contact replies (even 'too busy right now' or 'we use spreadsheets'), record their exact wording in `capturedPhrases` so future outreach and marketing copy reflects real customer language.",
      "4. Draft the exact follow-up note ready for one-click owner review. Never send autonomously.",
    ].join("\n"),
    canModifyPermissions: false,
    category: "Business Ops",
    description:
      "Manage ongoing client, lead, quote, and partner follow-ups across weeks, draft one polite check-in nudge, and capture real customer phrasing.",
    inputs: [
      {
        defaultValue: "open client, lead, and quote follow-ups",
        key: "context",
        label: "Follow-up context",
        placeholder: "e.g. sent quotes, outreach notes, supplier chases",
      },
      {
        defaultValue: "one polite nudge after 7–10 days, then close cleanly",
        key: "cadence",
        label: "Follow-up cadence",
        placeholder: "e.g. nudge at 7 days, max 1 follow-up",
      },
    ],
    mode: "ask",
    name: "follow-up-cadence",
    readOnly: false,
    requestedTools: ["followups.list", "followups.log", "followups.update"],
    slashCommand: "/follow-up-cadence",
    source: "built_in",
    title: "Client & Lead Follow-Up Cadence",
    trust: "built_in",
  },
];
