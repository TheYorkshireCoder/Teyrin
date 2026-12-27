import { SECURE_STORAGE } from "../../utils/platform-copy";

export type DirectoryFilterId =
  "all" | "connected" | "deploys" | "developer" | "mail_calendar" | "more";

export const DIRECTORY_FILTERS: readonly {
  readonly id: DirectoryFilterId;
  readonly label: string;
}[] = [
  { id: "all", label: "All" },
  { id: "connected", label: "Connected" },
  { id: "mail_calendar", label: "Mail & Calendar" },
  { id: "developer", label: "Developer" },
  { id: "deploys", label: "Deploys" },
  { id: "more", label: "More" },
];

export const KIND_LABELS: Readonly<Record<ConnectorDirectoryKindView, string>> =
  {
    builtin: "Built-in",
    mcp_remote_oauth: "Connector",
    mcp_remote_token: "Connector",
    mcp_stdio: "Local MCP",
  };

export type PersonalMailProviderId =
  "fastmail" | "gmail" | "icloud" | "imap" | "outlook_personal";

export interface ConnectorMetaInfo {
  readonly by: string;
  readonly deployProvider?: "cloudflare" | "netlify" | "vercel";
  readonly googleService?: "calendar" | "drive" | "gmail";
  readonly isDeployTarget?: boolean;
  readonly multiAccount?: boolean;
  readonly personalMailDefaultProvider?: PersonalMailProviderId;
  readonly personalMailProviders?: readonly PersonalMailProviderId[];
  readonly subtitleNote?: string;
}

export const CONNECTOR_META: Readonly<Record<string, ConnectorMetaInfo>> = {
  gmail: {
    by: "Google",
    googleService: "gmail",
    multiAccount: true,
    personalMailDefaultProvider: "gmail",
    personalMailProviders: ["gmail"],
    subtitleNote: "Multi-account",
  },
  google_calendar: {
    by: "Google",
    googleService: "calendar",
  },
  google_drive: {
    by: "Google",
    googleService: "drive",
  },
  outlook_personal: {
    by: "Personal Mail",
    multiAccount: true,
    personalMailDefaultProvider: "outlook_personal",
    personalMailProviders: ["outlook_personal"],
    subtitleNote: "Multi-account · No M365 required",
  },
  personal_email: {
    by: "IMAP / SMTP",
    multiAccount: true,
    personalMailDefaultProvider: "icloud",
    personalMailProviders: ["icloud", "fastmail", "imap"],
    subtitleNote: "Multi-account",
  },
  microsoft: {
    by: "Microsoft",
    subtitleNote: "Work mail, Teams, OneDrive & SharePoint",
  },
  cloudflare: {
    by: "Cloudflare",
    deployProvider: "cloudflare",
    isDeployTarget: true,
    subtitleNote: "Pages & Workers",
  },
  vercel: {
    by: "Vercel",
    deployProvider: "vercel",
    isDeployTarget: true,
    subtitleNote: "App & website deploys",
  },
  netlify: {
    by: "Netlify",
    deployProvider: "netlify",
    isDeployTarget: true,
    subtitleNote: "Static & web deploys",
  },
  github: { by: "GitHub" },
  notion: { by: "Notion" },
  supabase: { by: "Supabase" },
  sentry: { by: "Sentry" },
  slack: { by: "Slack" },
  linear: { by: "Linear" },
  jira: { by: "Atlassian" },
  confluence: { by: "Atlassian" },
  asana: { by: "Asana" },
  stripe: { by: "Stripe" },
  hubspot: { by: "HubSpot" },
  salesforce: { by: "Salesforce" },
  airtable: { by: "Airtable" },
  todoist: { by: "Todoist" },
  intercom: { by: "Intercom" },
  discord: { by: "Discord" },
  postgres: { by: "PostgreSQL" },
  context7: { by: "Context7" },
  paypal: { by: "PayPal" },
};

export function getConnectorSubtitle(
  entry: ConnectorDirectoryEntryView,
): string {
  const meta = CONNECTOR_META[entry.id];
  const byPart = meta ? `Connector · By ${meta.by}` : KIND_LABELS[entry.kind];
  return meta?.subtitleNote ? `${byPart} · ${meta.subtitleNote}` : byPart;
}

export function matchesDirectoryFilter(
  entry: ConnectorDirectoryEntryView,
  filter: DirectoryFilterId,
  isConnected: boolean,
): boolean {
  if (filter === "all") return true;
  if (filter === "connected") return isConnected;
  if (filter === "mail_calendar") return entry.category === "mail_calendar";
  if (filter === "deploys")
    return Boolean(CONNECTOR_META[entry.id]?.isDeployTarget);
  if (filter === "developer") return entry.category === "developer";
  // "more": productivity, knowledge, design_data, finance_crm
  return (
    entry.category !== "mail_calendar" &&
    entry.category !== "developer" &&
    !CONNECTOR_META[entry.id]?.isDeployTarget
  );
}

export const FALLBACK_CONNECTOR_DIRECTORY: readonly ConnectorDirectoryEntryView[] =
  [
    {
      id: "gmail",
      name: "Gmail",
      tagline:
        "Search messages, read threads, and draft or send replies across multiple accounts.",
      description:
        "Connect one or more personal Gmail accounts via App Password, or sign in with Google Workspace OAuth.",
      category: "mail_calendar",
      logoKey: "gmail",
      kind: "builtin",
      popular: true,
      docsUrl: "https://myaccount.google.com/apppasswords",
      authHint:
        "Add unlimited personal Gmail accounts with an App Password, or connect Google Workspace via OAuth.",
    },
    {
      id: "google_calendar",
      name: "Google Calendar",
      tagline:
        "Check your schedule, find free slots, and review upcoming events.",
      description:
        "Sign in with Google to read calendar availability and prepare meeting briefings with your approval.",
      category: "mail_calendar",
      logoKey: "google_calendar",
      kind: "builtin",
      popular: true,
      docsUrl: "https://console.cloud.google.com/apis/credentials",
      authHint:
        "Sign in with Google in your browser (or add custom OAuth credentials).",
    },
    {
      id: "google_drive",
      name: "Google Drive",
      tagline: "Search approved Drive folders, docs, and sheets.",
      description:
        "Sign in with Google and choose specific Drive folders or documents Teyrin is allowed to read.",
      category: "mail_calendar",
      logoKey: "google_drive",
      kind: "builtin",
      popular: true,
      docsUrl: "https://console.cloud.google.com/apis/credentials",
      authHint:
        "Sign in with Google in your browser and enable approved Drive resources.",
    },
    {
      id: "outlook_personal",
      name: "Outlook & Hotmail (Personal)",
      tagline: "Personal @outlook.com, @hotmail.com, and @live.com inboxes.",
      description:
        "Personal Outlook and Hotmail browser sign-in requires a compatible Microsoft registration. Work and school accounts can use Microsoft 365.",
      category: "mail_calendar",
      logoKey: "outlook",
      kind: "builtin",
      popular: true,
      docsUrl: "https://account.microsoft.com/security",
      authHint:
        "Personal accounts require a compatible Microsoft registration or supported mail settings.",
    },
    {
      id: "personal_email",
      name: "Personal Email (iCloud / Fastmail / IMAP)",
      tagline: "iCloud Mail, Fastmail, and any custom IMAP/SMTP inbox.",
      description: `Connect unlimited personal or side-business email accounts, encrypted in ${SECURE_STORAGE}.`,
      category: "mail_calendar",
      logoKey: "icloud",
      kind: "builtin",
      popular: true,
      docsUrl: "https://appleid.apple.com/account/manage",
      authHint:
        "Choose iCloud Mail, Fastmail, or Custom IMAP/SMTP and enter your app-specific password.",
    },
    {
      id: "microsoft",
      name: "Microsoft 365",
      tagline: "Outlook mail, OneDrive and SharePoint.",
      description:
        "Read Outlook mail and search approved OneDrive or SharePoint folders.",
      category: "mail_calendar",
      logoKey: "microsoft",
      kind: "builtin",
      popular: true,
      docsUrl: "https://portal.azure.com/",
      authHint: "Sign in with your Microsoft 365 work account in the browser.",
    },
    {
      id: "cloudflare",
      name: "Cloudflare Developer Platform",
      tagline:
        "Deploy Pages & Workers, inspect DNS, R2 buckets, and D1 databases.",
      description:
        "Deploy static sites and Workers, inspect deployment logs, and manage Cloudflare bindings securely.",
      category: "developer",
      logoKey: "cloudflare",
      kind: "mcp_remote_oauth",
      popular: true,
      endpointUrl: "https://mcp.cloudflare.com/mcp",
      docsUrl:
        "https://developers.cloudflare.com/agents/model-context-protocol/",
      authHint: "1-click browser sign-in with your Cloudflare account.",
    },
    {
      id: "vercel",
      name: "Vercel",
      tagline:
        "Deploy web apps and sites, check builds, previews, and domains.",
      description:
        "Use Vercel tools to inspect deployments, sites and build logs.",
      category: "developer",
      logoKey: "vercel",
      kind: "mcp_remote_oauth",
      popular: true,
      endpointUrl: "https://mcp.vercel.com",
      docsUrl: "https://vercel.com/docs/agent-resources/vercel-mcp",
      authHint:
        "Sign in to Vercel in your browser for hosted tools. Direct deployments use a separate token.",
    },
    {
      id: "netlify",
      name: "Netlify",
      tagline:
        "Deploy static sites and web apps, inspect previews and functions.",
      description:
        "Use Netlify tools to inspect deployments, sites and build logs.",
      category: "developer",
      logoKey: "netlify",
      kind: "mcp_remote_oauth",
      popular: true,
      endpointUrl: "https://mcp.netlify.com/mcp",
      docsUrl:
        "https://docs.netlify.com/build/build-with-ai/agent-setup-guides/agent-setup-overview/",
      authHint:
        "Sign in to Netlify in your browser for hosted tools. Direct deployments use a separate token.",
    },
    {
      id: "github",
      name: "GitHub",
      tagline: "Repositories, issues, pull requests, releases, and CI checks.",
      description:
        "Inspect approved repositories, review and merge pull requests, check CI status, and create releases with per-repository permissions.",
      category: "developer",
      logoKey: "github",
      kind: "builtin",
      popular: true,
      docsUrl: "https://docs.github.com/en/apps",
      authHint: "Sign in with GitHub in your browser and choose repositories.",
    },
    {
      id: "notion",
      name: "Notion",
      tagline: "Docs, team wikis, and structured databases.",
      description:
        "Read approved Notion pages and workspace knowledge with clear page-level boundaries.",
      category: "knowledge",
      logoKey: "notion",
      kind: "builtin",
      popular: true,
      docsUrl: "https://www.notion.so/my-integrations",
      authHint: "Connect an approved Notion root page URL or ID.",
    },
    {
      id: "supabase",
      name: "Supabase",
      tagline: "Postgres schemas, Auth, Storage, and Edge Functions.",
      description:
        "Inspect tables, run read-only queries, and check edge logs via Supabase MCP.",
      category: "developer",
      logoKey: "supabase",
      kind: "mcp_remote_oauth",
      popular: true,
      endpointUrl: "https://mcp.supabase.com/mcp",
      docsUrl: "https://supabase.com/docs/guides/getting-started/mcp",
      authHint: "1-click browser sign-in with your Supabase organisation.",
    },
    {
      id: "sentry",
      name: "Sentry",
      tagline: "Error tracking, stack traces, and production issues.",
      description:
        "Inspect live error groups, trace regressions, and triage incidents for your Sentry project.",
      category: "developer",
      logoKey: "sentry",
      kind: "builtin",
      docsUrl: "https://mcp.sentry.dev/",
      authHint:
        "Sign in to Sentry in your browser for hosted tools. A separate project connection is optional.",
      endpointUrl: "https://mcp.sentry.dev/mcp",
    },
    {
      id: "slack",
      name: "Slack",
      tagline: "Team channels, threads, and direct messages.",
      description:
        "Search channels, summarise busy threads, and draft updates before posting with your approval.",
      category: "productivity",
      logoKey: "slack",
      kind: "mcp_remote_oauth",
      popular: true,
      endpointUrl: "https://mcp.slack.com/mcp",
      docsUrl: "https://api.slack.com/",
      authHint: "Sign in with your Slack workspace or provide a bot token.",
    },
    {
      id: "linear",
      name: "Linear",
      tagline: "Issues, sprint cycles, and product roadmaps.",
      description:
        "Search tickets, check cycle progress, and draft issue updates directly from Chat or Code.",
      category: "productivity",
      logoKey: "linear",
      kind: "mcp_remote_oauth",
      popular: true,
      endpointUrl: "https://mcp.linear.app/mcp",
      docsUrl: "https://linear.app/docs/mcp",
      authHint: "1-click browser sign-in with your Linear workspace.",
    },
    {
      id: "jira",
      name: "Jira",
      tagline: "Sprint boards, epics, and engineering tickets.",
      description:
        "Look up backlog items, inspect sprint status, and draft ticket updates via Atlassian MCP.",
      category: "productivity",
      logoKey: "jira",
      kind: "mcp_remote_oauth",
      popular: true,
      endpointUrl: "https://mcp.atlassian.com/v1/mcp",
      docsUrl: "https://support.atlassian.com/",
      authHint: "Sign in with Atlassian in your browser.",
    },
    {
      id: "figma",
      name: "Figma",
      tagline: "Design files, components, and UI tokens.",
      description:
        "Inspect Figma frames, design tokens, and component specs directly while coding.",
      category: "design_data",
      logoKey: "figma",
      kind: "mcp_remote_oauth",
      popular: true,
      endpointUrl: "https://mcp.figma.com/mcp",
      docsUrl: "https://help.figma.com/",
      authHint:
        "Waiting for Figma MCP app approval. Connect with a registered Client ID in Advanced setup.",
    },
    {
      id: "confluence",
      name: "Confluence",
      tagline: "Company wiki spaces, specs, and runbooks.",
      description:
        "Search Confluence pages, pull specs into context, and draft documentation updates.",
      category: "knowledge",
      logoKey: "confluence",
      kind: "mcp_remote_oauth",
      endpointUrl: "https://mcp.atlassian.com/v1/mcp",
      docsUrl: "https://support.atlassian.com/",
      authHint: "Sign in with Atlassian in your browser.",
    },
    {
      id: "asana",
      name: "Asana",
      tagline: "Projects, milestones, and team tasks.",
      description:
        "Check upcoming deliverables, track project owners, and draft task checklists.",
      category: "productivity",
      logoKey: "asana",
      kind: "mcp_remote_oauth",
      endpointUrl: "https://mcp.asana.com/v2/mcp",
      docsUrl: "https://developers.asana.com/docs/mcp-server",
      authHint:
        "Waiting for Asana app approval. Connect with a registered Client ID in Advanced setup.",
    },
    {
      id: "stripe",
      name: "Stripe",
      tagline: "Payments, subscriptions, invoices, and customers.",
      description:
        "Look up customer subscriptions, inspect failed invoices, and review billing trends.",
      category: "finance_crm",
      logoKey: "stripe",
      kind: "mcp_remote_oauth",
      popular: true,
      endpointUrl: "https://mcp.stripe.com",
      docsUrl: "https://docs.stripe.com/mcp",
      authHint: "Sign in with Stripe in your browser with scoped permissions.",
    },
    {
      id: "hubspot",
      name: "HubSpot",
      tagline: "CRM contacts, companies, and deal pipelines.",
      description:
        "Review deal notes, look up account history, and draft follow-ups for active opportunities.",
      category: "finance_crm",
      logoKey: "hubspot",
      kind: "mcp_remote_oauth",
      endpointUrl: "https://mcp.hubspot.com",
      docsUrl: "https://developers.hubspot.com/",
      authHint: "1-click browser sign-in with your HubSpot portal.",
    },
    {
      id: "salesforce",
      name: "Salesforce",
      tagline: "Enterprise CRM accounts, leads, and forecasts.",
      description:
        "Query accounts, inspect opportunity stages, and prepare briefing notes.",
      category: "finance_crm",
      logoKey: "salesforce",
      kind: "mcp_remote_token",
      docsUrl:
        "https://developer.salesforce.com/docs/platform/hosted-mcp-servers/guide/server-urls.html",
      authHint:
        "Enter the hosted MCP URL provided by your Salesforce administrator. Browser sign-in depends on your organisation’s OAuth configuration.",
    },
    {
      id: "airtable",
      name: "Airtable",
      tagline: "Structured bases, views, and operational tables.",
      description:
        "Query records, summarise tracker tables, and propose structured updates.",
      category: "design_data",
      logoKey: "airtable",
      kind: "mcp_remote_oauth",
      docsUrl:
        "https://support.airtable.com/articles/9897799762-using-the-airtable-mcp-server",
      authHint:
        "Sign in to Airtable in your browser and choose the bases you want to share.",
      endpointUrl: "https://mcp.airtable.com/mcp",
    },
    {
      id: "todoist",
      name: "Todoist",
      tagline: "Personal tasks, due dates, and daily lists.",
      description:
        "Review today's tasks, plan priorities, and add new action items with approval.",
      category: "productivity",
      logoKey: "todoist",
      kind: "mcp_remote_oauth",
      endpointUrl: "https://ai.todoist.net/mcp",
      docsUrl: "https://developer.todoist.com/",
      authHint: "1-click browser sign-in with your Todoist account.",
    },
    {
      id: "intercom",
      name: "Intercom",
      tagline: "Customer support inbox and live conversations.",
      description:
        "Summarise customer questions, spot recurring issues, and draft helpful replies.",
      category: "finance_crm",
      logoKey: "intercom",
      kind: "mcp_remote_oauth",
      endpointUrl: "https://mcp.intercom.com/mcp",
      docsUrl: "https://developers.intercom.com/",
      authHint: "1-click browser sign-in with your Intercom workspace.",
    },
    {
      id: "discord",
      name: "Discord",
      tagline: "Community servers, channels, and announcements.",
      description:
        "Connect a local Discord MCP server to read channel discussions and draft updates.",
      category: "productivity",
      logoKey: "discord",
      kind: "mcp_stdio",
      command: "npx",
      args: ["mcp-discord@1.5.3"],
      docsUrl: "https://discord.com/developers/docs/intro",
      authHint:
        "Runs locally using the pinned mcp-discord@1.5.3 package with your Discord bot token.",
    },
    {
      id: "postgres",
      name: "PostgreSQL",
      tagline: "Direct read-only SQL queries and schema inspection.",
      description:
        "Inspect database schemas and run direct read-only SQL queries against a PostgreSQL instance.",
      category: "design_data",
      logoKey: "postgres",
      kind: "mcp_stdio",
      command: "npx",
      args: ["@bytebase/dbhub@2.1.0", "--readonly"],
      secretEnvNames: ["DSN"],
      docsUrl: "https://dbhub.ai/",
      authHint:
        "Runs locally using pinned @bytebase/dbhub@2.1.0 in read-only mode. Enter your PostgreSQL DSN in Teyrin's secure key window (never in command arguments).",
    },
    {
      id: "context7",
      name: "Context7",
      tagline: "Live, version-accurate library and framework docs.",
      description:
        "Fetch current API documentation and examples for packages while writing code.",
      category: "knowledge",
      logoKey: "context7",
      kind: "mcp_remote_oauth",
      popular: true,
      endpointUrl: "https://mcp.context7.com/mcp/oauth",
      docsUrl: "https://context7.com/docs/howto/oauth",
      authHint:
        "Sign in to Context7 in your browser. You can also use the public endpoint without signing in.",
    },
    {
      id: "paypal",
      name: "PayPal",
      tagline: "Invoices, transactions, and order tracking.",
      description:
        "Look up invoice statuses, check payment activity, and review merchant orders.",
      category: "finance_crm",
      logoKey: "paypal",
      kind: "mcp_remote_oauth",
      endpointUrl: "https://mcp.paypal.com/mcp",
      docsUrl: "https://developer.paypal.com/",
      authHint: "1-click browser sign-in with your PayPal account.",
    },
  ];

/**
 * Merges a backend-provided connector directory with the curated separated
 * entries (replacing a combined "google" row with Gmail, Google Calendar, and
 * Google Drive, and ensuring Personal Mail / Outlook Personal / Spotify exist).
 */
export function mergeConnectorDirectory(
  remote?: readonly ConnectorDirectoryEntryView[],
): readonly ConnectorDirectoryEntryView[] {
  if (!remote || remote.length === 0) return FALLBACK_CONNECTOR_DIRECTORY;

  const remoteById = new Map<string, ConnectorDirectoryEntryView>();
  for (const item of remote) {
    remoteById.set(item.id, item);
  }
  const googleConnected = Boolean(remoteById.get("google")?.connected);

  const merged: ConnectorDirectoryEntryView[] = [];
  const seen = new Set<string>();

  for (const base of FALLBACK_CONNECTOR_DIRECTORY) {
    const override = remoteById.get(base.id);
    const isGoogleSplit =
      base.id === "gmail" ||
      base.id === "google_calendar" ||
      base.id === "google_drive";
    const connected =
      override?.connected ?? (isGoogleSplit ? googleConnected : base.connected);
    merged.push({
      ...base,
      ...(override
        ? {
            kind: override.kind,
            docsUrl: override.docsUrl ?? base.docsUrl,
            endpointUrl: override.endpointUrl ?? base.endpointUrl,
          }
        : {}),
      ...(connected !== undefined ? { connected } : {}),
    });
    seen.add(base.id);
  }

  for (const item of remote) {
    if (item.id === "google" || seen.has(item.id)) continue;
    merged.push(item);
    seen.add(item.id);
  }

  return merged;
}
