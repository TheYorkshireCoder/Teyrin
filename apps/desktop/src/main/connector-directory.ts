/**
 * Curated 1-click Connector Directory (V1).
 *
 * Combines Teyrin's 5 built-in native connectors with curated MCP
 * connectors (remote OAuth 2.1, remote token, and local stdio) so the owner
 * can browse and connect everyday tools without hunting for server URLs or
 * package names.
 *
 * Presentation & discovery metadata only: never carries secrets, tokens, or
 * permission overrides. Every connected MCP tool still obeys Teyrin's
 * classification ceilings (F01) and explicit approval gates.
 */

export const CONNECTOR_DIRECTORY_CATEGORIES_V1 = [
  "mail_calendar",
  "productivity",
  "developer",
  "knowledge",
  "design_data",
  "finance_crm",
] as const;

export type ConnectorDirectoryCategoryV1 =
  (typeof CONNECTOR_DIRECTORY_CATEGORIES_V1)[number];

export const CONNECTOR_DIRECTORY_KINDS_V1 = [
  "native",
  "mcp_remote_oauth",
  "mcp_remote_token",
  "mcp_stdio",
] as const;

export type ConnectorDirectoryKindV1 =
  (typeof CONNECTOR_DIRECTORY_KINDS_V1)[number];

export const CONNECTOR_AUTH_AVAILABILITIES_V1 = [
  "ready",
  "requires_registered_app",
  "manual_setup",
] as const;

export type ConnectorAuthAvailabilityV1 =
  (typeof CONNECTOR_AUTH_AVAILABILITIES_V1)[number];

export interface ConnectorDirectoryEntryV1 {
  readonly args?: readonly string[];
  readonly authAvailability?: ConnectorAuthAvailabilityV1;
  readonly authHint: string;
  readonly category: ConnectorDirectoryCategoryV1;
  readonly command?: string;
  readonly description: string;
  readonly docsUrl: string;
  readonly endpointUrl?: string;
  readonly healthCheckUrl?: string;
  readonly hiddenByDefault?: boolean;
  readonly id: string;
  readonly kind: ConnectorDirectoryKindV1;
  readonly logoKey: string;
  readonly name: string;
  readonly oneClickSupported?: boolean;
  readonly popular: boolean;
  readonly secretEnvNames?: readonly string[];
  readonly tagline: string;
  readonly verifiedByTeyrin?: boolean;
}

const RAW_CONNECTOR_DIRECTORY_V1: readonly ConnectorDirectoryEntryV1[] = [
  // ── Built-in Native Connectors (5) ─────────────────────────────────────────
  {
    authAvailability: "ready",
    authHint:
      "Sign in once with your Google account for Gmail, Calendar, and Drive using a Desktop OAuth Client ID and Client Secret.",
    category: "mail_calendar",
    description:
      "Search and read Gmail threads, inspect Calendar schedules, and access granted Google Drive files with one-click approval for sends and event changes.",
    docsUrl: "https://developers.google.com/workspace",
    id: "google",
    kind: "native",
    logoKey: "google",
    name: "Google Workspace",
    oneClickSupported: true,
    popular: true,
    tagline: "Gmail, Calendar & Drive",
    verifiedByTeyrin: true,
  },
  {
    authAvailability: "ready",
    authHint:
      "Sign in with a Microsoft work or school account. Personal accounts require a compatible Microsoft app registration.",
    category: "mail_calendar",
    description:
      "Read Outlook mail and OneDrive files. Enable SharePoint separately for approved folders.",
    docsUrl: "https://learn.microsoft.com/en-us/graph/overview",
    id: "microsoft",
    kind: "native",
    logoKey: "microsoft",
    name: "Microsoft 365",
    oneClickSupported: true,
    popular: true,
    tagline: "Outlook, OneDrive & SharePoint",
    verifiedByTeyrin: true,
  },
  {
    authAvailability: "ready",
    authHint:
      "Sign in through GitHub's browser device flow and choose which repositories Teyrin can access.",
    category: "developer",
    description:
      "Inspect repositories, issues, pull requests, review comments, and CI workflow status directly inside your workspace.",
    docsUrl: "https://docs.github.com/en/apps",
    id: "github",
    kind: "native",
    logoKey: "github",
    name: "GitHub",
    oneClickSupported: true,
    popular: true,
    tagline: "Repos, Issues, PRs & Code",
    verifiedByTeyrin: true,
  },
  {
    authAvailability: "ready",
    authHint:
      "Sign in with Notion in the browser and pick the exact pages or databases to share.",
    category: "knowledge",
    description:
      "Read specs, team wikis, meeting notes, and databases from your approved Notion roots.",
    docsUrl: "https://developers.notion.com/",
    id: "notion",
    kind: "native",
    logoKey: "notion",
    name: "Notion",
    oneClickSupported: true,
    popular: true,
    tagline: "Docs, Wikis & Databases",
    verifiedByTeyrin: true,
  },
  {
    authAvailability: "ready",
    authHint:
      "Sign in to Sentry in your browser for hosted tools. A separate project connection is optional.",
    category: "developer",
    description:
      "Investigate live exceptions, releases, linked commits, and redacted stack traces without leaving Teyrin.",
    docsUrl: "https://mcp.sentry.dev/",
    id: "sentry",
    kind: "native",
    logoKey: "sentry",
    name: "Sentry",
    oneClickSupported: true,
    popular: false,
    tagline: "Error Tracking & Issues",
    verifiedByTeyrin: false,
    endpointUrl: "https://mcp.sentry.dev/mcp",
    healthCheckUrl: "https://mcp.sentry.dev/mcp",
  },

  // ── Curated MCP Connectors ────────────────────────────────────────────
  {
    authAvailability: "requires_registered_app",
    authHint:
      "Requires a registered Slack OAuth app Client ID or a scoped Slack token header in Custom MCP setup (one-click sign-in is not yet enabled).",
    category: "productivity",
    description:
      "Search channels, summarise threads, check unread discussions, and draft team updates with approval before posting.",
    docsUrl: "https://api.slack.com/docs",
    endpointUrl: "https://mcp.slack.com/mcp",
    healthCheckUrl: "https://mcp.slack.com/mcp",
    hiddenByDefault: true,
    id: "slack",
    kind: "mcp_remote_oauth",
    logoKey: "slack",
    name: "Slack",
    oneClickSupported: false,
    popular: false,
    tagline: "Team messaging & channels",
    verifiedByTeyrin: false,
  },
  {
    authAvailability: "ready",
    authHint: "1-click browser sign-in via Linear's hosted MCP OAuth 2.1.",
    category: "productivity",
    description:
      "Track engineering issues, triage bugs, inspect active cycles, and update project roadmaps.",
    docsUrl: "https://linear.app/docs/mcp",
    endpointUrl: "https://mcp.linear.app/mcp",
    healthCheckUrl: "https://mcp.linear.app/mcp",
    id: "linear",
    kind: "mcp_remote_oauth",
    logoKey: "linear",
    name: "Linear",
    oneClickSupported: true,
    popular: true,
    tagline: "Issues, cycles & roadmaps",
    verifiedByTeyrin: true,
  },
  {
    authAvailability: "ready",
    authHint: "1-click browser sign-in via Atlassian's remote MCP OAuth 2.1.",
    category: "productivity",
    description:
      "Query sprint boards, search tickets with JQL, review backlog priorities, and draft ticket updates.",
    docsUrl: "https://support.atlassian.com/atlassian-rovo-mcp-server/",
    endpointUrl: "https://mcp.atlassian.com/v1/mcp",
    healthCheckUrl: "https://mcp.atlassian.com/v1/mcp",
    id: "jira",
    kind: "mcp_remote_oauth",
    logoKey: "jira",
    name: "Jira",
    oneClickSupported: true,
    popular: true,
    tagline: "Sprint boards & tickets",
    verifiedByTeyrin: true,
  },
  {
    authAvailability: "ready",
    authHint: "1-click browser sign-in via Atlassian's remote MCP OAuth 2.1.",
    category: "knowledge",
    description:
      "Search team spaces, read runbooks and architecture docs, and draft documentation updates.",
    docsUrl: "https://support.atlassian.com/atlassian-rovo-mcp-server/",
    endpointUrl: "https://mcp.atlassian.com/v1/mcp",
    healthCheckUrl: "https://mcp.atlassian.com/v1/mcp",
    id: "confluence",
    kind: "mcp_remote_oauth",
    logoKey: "confluence",
    name: "Confluence",
    oneClickSupported: true,
    popular: false,
    tagline: "Team wiki & docs",
    verifiedByTeyrin: true,
  },
  {
    authAvailability: "requires_registered_app",
    authHint:
      "Asana's sign-in server does not allow automatic app registration: enter a registered Asana OAuth app Client ID in Custom MCP setup.",
    category: "productivity",
    description:
      "Review project timelines, check task assignees, summarise status updates, and create follow-up tasks.",
    docsUrl: "https://developers.asana.com/docs/mcp-server",
    endpointUrl: "https://mcp.asana.com/v2/mcp",
    healthCheckUrl: "https://mcp.asana.com/v2/mcp",
    hiddenByDefault: true,
    id: "asana",
    kind: "mcp_remote_oauth",
    logoKey: "asana",
    name: "Asana",
    oneClickSupported: false,
    popular: false,
    tagline: "Projects & tasks",
    verifiedByTeyrin: false,
  },
  {
    authAvailability: "requires_registered_app",
    authHint:
      "Waiting for Figma MCP app approval. Connect with your own Figma OAuth Client ID or token in Advanced setup.",
    category: "design_data",
    description:
      "Inspect frames, design tokens, component specs, and layout details directly from Figma files.",
    docsUrl: "https://help.figma.com/hc/en-us/articles/32132100833559",
    endpointUrl: "https://mcp.figma.com/mcp",
    healthCheckUrl: "https://mcp.figma.com/mcp",
    id: "figma",
    kind: "mcp_remote_oauth",
    logoKey: "figma",
    name: "Figma",
    oneClickSupported: false,
    popular: true,
    tagline: "Designs, components & tokens",
    verifiedByTeyrin: false,
  },
  {
    authAvailability: "ready",
    authHint:
      "1-click browser sign-in via Stripe's hosted MCP OAuth 2.1. Refunds, payment links and other money actions always ask first.",
    category: "finance_crm",
    description:
      "Inspect payments, subscriptions, invoices, and customer records with strict approval before any write action.",
    docsUrl: "https://docs.stripe.com/mcp",
    endpointUrl: "https://mcp.stripe.com",
    healthCheckUrl: "https://mcp.stripe.com",
    id: "stripe",
    kind: "mcp_remote_oauth",
    logoKey: "stripe",
    name: "Stripe",
    oneClickSupported: true,
    popular: false,
    tagline: "Payments, invoices & customers",
    verifiedByTeyrin: true,
  },
  {
    authAvailability: "requires_registered_app",
    authHint:
      "Requires a registered HubSpot OAuth app Client ID or private app token in Custom MCP setup (one-click sign-in is not yet enabled).",
    category: "finance_crm",
    description:
      "Look up CRM contacts, companies, pipelines, and deal notes to prepare briefings and follow-ups.",
    docsUrl: "https://developers.hubspot.com/mcp",
    endpointUrl: "https://mcp.hubspot.com",
    healthCheckUrl: "https://mcp.hubspot.com",
    hiddenByDefault: true,
    id: "hubspot",
    kind: "mcp_remote_oauth",
    logoKey: "hubspot",
    name: "HubSpot",
    oneClickSupported: false,
    popular: false,
    tagline: "CRM contacts & deals",
    verifiedByTeyrin: false,
  },
  {
    authAvailability: "manual_setup",
    authHint:
      "Enter the hosted MCP URL provided by your Salesforce administrator. Browser sign-in depends on your organisation’s OAuth configuration.",
    category: "finance_crm",
    description:
      "Query Salesforce accounts, opportunities, cases, and activity history from your organisation.",
    docsUrl:
      "https://developer.salesforce.com/docs/platform/hosted-mcp-servers/guide/server-urls.html",
    id: "salesforce",
    kind: "mcp_remote_token",
    logoKey: "salesforce",
    name: "Salesforce",
    oneClickSupported: false,
    popular: false,
    tagline: "CRM & accounts",
    verifiedByTeyrin: false,
  },
  {
    authAvailability: "ready",
    authHint:
      "Sign in to Airtable in your browser and choose the bases you want to share.",
    category: "design_data",
    description:
      "Browse bases, query table schemas and records, and update structured trackers with approval.",
    docsUrl:
      "https://support.airtable.com/articles/9897799762-using-the-airtable-mcp-server",
    id: "airtable",
    kind: "mcp_remote_oauth",
    logoKey: "airtable",
    name: "Airtable",
    oneClickSupported: true,
    popular: false,
    tagline: "Bases & tables",
    verifiedByTeyrin: false,
    endpointUrl: "https://mcp.airtable.com/mcp",
    healthCheckUrl: "https://mcp.airtable.com/mcp",
  },
  {
    authAvailability: "ready",
    authHint:
      "Sign in to Pipedrive in your browser and review the requested CRM access.",
    category: "finance_crm",
    description: "Review deals, contacts and sales activities in Pipedrive.",
    docsUrl: "https://support.pipedrive.com/en/article/mcp",
    endpointUrl: "https://mcp.pipedrive.ai/mcp",
    healthCheckUrl: "https://mcp.pipedrive.ai/mcp",
    id: "pipedrive",
    kind: "mcp_remote_oauth",
    logoKey: "pipedrive",
    name: "Pipedrive",
    oneClickSupported: true,
    popular: false,
    tagline: "Sales deals & activities",
    verifiedByTeyrin: false,
  },
  {
    authAvailability: "ready",
    authHint:
      "Sign in to GitLab.com in your browser. Your plan and group must allow MCP access.",
    category: "developer",
    description: "Review GitLab projects, merge requests and pipeline results.",
    docsUrl: "https://docs.gitlab.com/user/model_context_protocol/mcp_server/",
    endpointUrl: "https://gitlab.com/api/v4/mcp",
    healthCheckUrl: "https://gitlab.com/api/v4/mcp",
    id: "gitlab",
    kind: "mcp_remote_oauth",
    logoKey: "gitlab",
    name: "GitLab",
    oneClickSupported: true,
    popular: false,
    tagline: "Projects, merge requests & pipelines",
    verifiedByTeyrin: false,
  },
  {
    authAvailability: "ready",
    authHint: "1-click browser sign-in via Todoist's hosted MCP OAuth 2.1.",
    category: "productivity",
    description:
      "Check today's priorities, organise personal projects, and capture new action items.",
    docsUrl: "https://developer.todoist.com/",
    endpointUrl: "https://ai.todoist.net/mcp",
    healthCheckUrl: "https://ai.todoist.net/mcp",
    id: "todoist",
    kind: "mcp_remote_oauth",
    logoKey: "todoist",
    name: "Todoist",
    oneClickSupported: true,
    popular: false,
    tagline: "Personal tasks & projects",
    verifiedByTeyrin: true,
  },
  {
    authAvailability: "ready",
    authHint: "1-click browser sign-in via Intercom's hosted MCP OAuth 2.1.",
    category: "finance_crm",
    description:
      "Read support inbox threads, summarise customer issues, and draft replies before sending.",
    docsUrl: "https://developers.intercom.com/",
    endpointUrl: "https://mcp.intercom.com/mcp",
    healthCheckUrl: "https://mcp.intercom.com/mcp",
    id: "intercom",
    kind: "mcp_remote_oauth",
    logoKey: "intercom",
    name: "Intercom",
    oneClickSupported: true,
    popular: false,
    tagline: "Support inbox & conversations",
    verifiedByTeyrin: true,
  },
  {
    args: ["mcp-discord@1.5.3"],
    authAvailability: "manual_setup",
    authHint:
      "Runs locally using the pinned mcp-discord@1.5.3 package (never unpinned npx -y). Supply your Discord bot token in DISCORD_TOKEN.",
    category: "productivity",
    command: "npx",
    description:
      "Read community server channels, inspect threads, and draft messages with approval.",
    docsUrl: "https://discord.com/developers/docs/intro",
    id: "discord",
    kind: "mcp_stdio",
    logoKey: "discord",
    name: "Discord",
    oneClickSupported: false,
    popular: false,
    tagline: "Servers & channels",
    verifiedByTeyrin: false,
  },
  {
    authAvailability: "ready",
    authHint: "1-click browser sign-in via Cloudflare's hosted MCP OAuth 2.1.",
    category: "developer",
    description:
      "Inspect Workers, Pages, DNS zones, R2 buckets, and D1 databases across your Cloudflare account.",
    docsUrl: "https://developers.cloudflare.com/agents/model-context-protocol/",
    endpointUrl: "https://mcp.cloudflare.com/mcp",
    healthCheckUrl: "https://mcp.cloudflare.com/mcp",
    id: "cloudflare",
    kind: "mcp_remote_oauth",
    logoKey: "cloudflare",
    name: "Cloudflare",
    oneClickSupported: true,
    popular: true,
    tagline: "Workers, DNS, R2 & D1",
    verifiedByTeyrin: true,
  },
  {
    authAvailability: "ready",
    authHint: "1-click browser sign-in via Supabase's hosted MCP OAuth 2.1.",
    category: "developer",
    description:
      "Explore Postgres schemas, Auth configuration, migrations, logs, and Edge Functions.",
    docsUrl: "https://supabase.com/docs/guides/getting-started/mcp",
    endpointUrl: "https://mcp.supabase.com/mcp",
    healthCheckUrl: "https://mcp.supabase.com/mcp",
    id: "supabase",
    kind: "mcp_remote_oauth",
    logoKey: "supabase",
    name: "Supabase",
    oneClickSupported: true,
    popular: true,
    tagline: "Postgres, Auth & Edge Functions",
    verifiedByTeyrin: true,
  },
  {
    authAvailability: "ready",
    authHint:
      "Sign in to Vercel in your browser for hosted tools. Direct deployments use a separate token.",
    category: "developer",
    description:
      "Check deployment statuses, inspect build and runtime logs, and review custom domains.",
    docsUrl: "https://vercel.com/docs/agent-resources/vercel-mcp",
    endpointUrl: "https://mcp.vercel.com",
    healthCheckUrl: "https://mcp.vercel.com",
    id: "vercel",
    kind: "mcp_remote_oauth",
    logoKey: "vercel",
    name: "Vercel",
    oneClickSupported: true,
    popular: false,
    tagline: "Deployments, logs & domains",
    verifiedByTeyrin: true,
  },
  {
    authAvailability: "ready",
    authHint:
      "Sign in to Netlify in your browser for hosted tools. Direct deployments use a separate token.",
    category: "developer",
    description:
      "Review sites, build logs, serverless functions, and environment status on Netlify.",
    docsUrl:
      "https://docs.netlify.com/build/build-with-ai/agent-setup-guides/agent-setup-overview/",
    endpointUrl: "https://mcp.netlify.com/mcp",
    healthCheckUrl: "https://mcp.netlify.com/mcp",
    id: "netlify",
    kind: "mcp_remote_oauth",
    logoKey: "netlify",
    name: "Netlify",
    oneClickSupported: true,
    popular: false,
    tagline: "Sites, builds & functions",
    verifiedByTeyrin: true,
  },
  {
    args: ["@bytebase/dbhub@2.1.0", "--readonly"],
    authAvailability: "manual_setup",
    authHint:
      "Runs locally using pinned @bytebase/dbhub@2.1.0 in read-only mode. Enter your PostgreSQL connection URI in Teyrin's secure DSN key field (never in command arguments).",
    category: "design_data",
    command: "npx",
    description:
      "Inspect database schemas and run direct read-only SQL queries against a PostgreSQL instance.",
    docsUrl: "https://dbhub.ai/",
    id: "postgres",
    kind: "mcp_stdio",
    logoKey: "postgres",
    name: "PostgreSQL",
    oneClickSupported: false,
    popular: true,
    secretEnvNames: ["DSN"],
    tagline: "Direct read-only SQL queries",
    verifiedByTeyrin: true,
  },
  {
    authAvailability: "ready",
    authHint:
      "Sign in to Context7 in your browser. You can also use the public endpoint without signing in.",
    category: "knowledge",
    description:
      "Fetch live, version-accurate documentation and code examples for libraries and frameworks.",
    docsUrl: "https://context7.com/docs/howto/oauth",
    endpointUrl: "https://mcp.context7.com/mcp/oauth",
    healthCheckUrl: "https://mcp.context7.com/mcp/oauth",
    id: "context7",
    kind: "mcp_remote_oauth",
    logoKey: "context7",
    name: "Context7",
    oneClickSupported: true,
    popular: true,
    tagline: "Live up-to-date library docs",
    verifiedByTeyrin: true,
  },
  {
    authAvailability: "ready",
    authHint: "1-click browser sign-in via PayPal's hosted MCP OAuth 2.1.",
    category: "finance_crm",
    description:
      "Review invoices, orders, disputes, and payment summaries with explicit approval for changes.",
    docsUrl: "https://developer.paypal.com/",
    endpointUrl: "https://mcp.paypal.com/mcp",
    healthCheckUrl: "https://mcp.paypal.com/mcp",
    id: "paypal",
    kind: "mcp_remote_oauth",
    logoKey: "paypal",
    name: "PayPal",
    oneClickSupported: true,
    popular: false,
    tagline: "Invoices & orders",
    verifiedByTeyrin: true,
  },
  // ── Added 8 December 2026: official hosted servers whose OAuth metadata
  // and dynamic client registration were checked with
  // discoverMcpOAuthMetadata (one-click sign-in, no registered app needed).
  {
    authAvailability: "ready",
    authHint: "1-click browser sign-in via Zapier's hosted MCP OAuth 2.1.",
    category: "productivity",
    description:
      "Reach Gmail, Sheets, HubSpot, Shopify and thousands of other apps through the actions you enable in Zapier, each still approved in Teyrin before it runs.",
    docsUrl: "https://zapier.com/mcp",
    endpointUrl: "https://mcp.zapier.com/api/mcp/mcp",
    healthCheckUrl: "https://mcp.zapier.com/api/mcp/mcp",
    id: "zapier",
    kind: "mcp_remote_oauth",
    logoKey: "zapier",
    name: "Zapier",
    oneClickSupported: true,
    popular: true,
    tagline: "Thousands of apps in one connection",
    verifiedByTeyrin: true,
  },
  {
    authAvailability: "ready",
    authHint: "1-click browser sign-in via Ahrefs's hosted MCP OAuth 2.1.",
    category: "design_data",
    description:
      "Research keywords, search volumes, competitors' rankings and backlinks for content and paid search planning.",
    docsUrl: "https://docs.ahrefs.com/docs/mcp/introduction",
    endpointUrl: "https://api.ahrefs.com/mcp/mcp",
    healthCheckUrl: "https://api.ahrefs.com/mcp/mcp",
    id: "ahrefs",
    kind: "mcp_remote_oauth",
    logoKey: "ahrefs",
    name: "Ahrefs",
    oneClickSupported: true,
    popular: true,
    tagline: "SEO, keywords & backlinks",
    verifiedByTeyrin: true,
  },
  {
    authAvailability: "requires_registered_app",
    authHint:
      "Waiting for Canva MCP app approval. Connect with a registered Canva app Client ID in Advanced setup.",
    category: "design_data",
    description:
      "Find and summarise your designs, create new designs from a brief and export them, with approval before anything is changed.",
    docsUrl: "https://www.canva.dev/docs/connect/canva-mcp-server-setup/",
    endpointUrl: "https://mcp.canva.com/mcp",
    healthCheckUrl: "https://mcp.canva.com/mcp",
    id: "canva",
    kind: "mcp_remote_oauth",
    logoKey: "canva",
    name: "Canva",
    oneClickSupported: false,
    popular: true,
    tagline: "Designs & brand assets",
    verifiedByTeyrin: false,
  },
  {
    authAvailability: "ready",
    authHint: "1-click browser sign-in via Miro's hosted MCP OAuth 2.1.",
    category: "design_data",
    description:
      "Read boards, turn workshop stickies into summaries and action lists, and draft diagrams on a board you choose.",
    docsUrl: "https://developers.miro.com/docs/miro-mcp",
    endpointUrl: "https://mcp.miro.com/",
    healthCheckUrl: "https://mcp.miro.com/",
    id: "miro",
    kind: "mcp_remote_oauth",
    logoKey: "miro",
    name: "Miro",
    oneClickSupported: true,
    popular: false,
    tagline: "Boards, diagrams & stickies",
    verifiedByTeyrin: true,
  },
  {
    authAvailability: "ready",
    authHint: "1-click browser sign-in via monday.com's hosted MCP OAuth 2.1.",
    category: "productivity",
    description:
      "Check board status, find overdue items, summarise updates and create follow-up items with approval.",
    docsUrl: "https://developer.monday.com/apps/docs/mondaycom-mcp-integration",
    endpointUrl: "https://mcp.monday.com/mcp",
    healthCheckUrl: "https://mcp.monday.com/mcp",
    id: "monday",
    kind: "mcp_remote_oauth",
    logoKey: "monday",
    name: "monday.com",
    oneClickSupported: true,
    popular: false,
    tagline: "Boards, items & updates",
    verifiedByTeyrin: true,
  },
  {
    authAvailability: "ready",
    authHint: "1-click browser sign-in via ClickUp's hosted MCP OAuth 2.1.",
    category: "productivity",
    description:
      "Search tasks and docs, review what is due, and create or update tasks with approval.",
    docsUrl: "https://developer.clickup.com/",
    endpointUrl: "https://mcp.clickup.com/mcp",
    healthCheckUrl: "https://mcp.clickup.com/mcp",
    id: "clickup",
    kind: "mcp_remote_oauth",
    logoKey: "clickup",
    name: "ClickUp",
    oneClickSupported: true,
    popular: false,
    tagline: "Tasks, docs & time",
    verifiedByTeyrin: true,
  },
  {
    authAvailability: "ready",
    authHint: "1-click browser sign-in via Dropbox's hosted MCP OAuth 2.1.",
    category: "knowledge",
    description:
      "Search and read files in your Dropbox to answer questions and draft documents from them.",
    docsUrl: "https://www.dropbox.com/developers",
    endpointUrl: "https://mcp.dropbox.com/mcp",
    healthCheckUrl: "https://mcp.dropbox.com/mcp",
    id: "dropbox",
    kind: "mcp_remote_oauth",
    logoKey: "dropbox",
    name: "Dropbox",
    oneClickSupported: true,
    popular: true,
    tagline: "Files & folders",
    verifiedByTeyrin: true,
  },
  {
    authAvailability: "ready",
    authHint: "1-click browser sign-in via Granola's hosted MCP OAuth 2.1.",
    category: "knowledge",
    description:
      "Search your meeting notes and transcripts, pull out decisions and action items, and prepare for follow-ups.",
    docsUrl: "https://docs.granola.ai/help-center/sharing/integrations/mcp",
    endpointUrl: "https://mcp.granola.ai/mcp",
    healthCheckUrl: "https://mcp.granola.ai/mcp",
    id: "granola",
    kind: "mcp_remote_oauth",
    logoKey: "granola",
    name: "Granola",
    oneClickSupported: true,
    popular: false,
    tagline: "Meeting notes",
    verifiedByTeyrin: true,
  },
  {
    authAvailability: "ready",
    authHint: "1-click browser sign-in via Fireflies's hosted MCP OAuth 2.1.",
    category: "knowledge",
    description:
      "Search recorded meetings, summarise calls and list who promised what.",
    docsUrl: "https://docs.fireflies.ai/getting-started/mcp-configuration",
    endpointUrl: "https://api.fireflies.ai/mcp",
    healthCheckUrl: "https://api.fireflies.ai/mcp",
    id: "fireflies",
    kind: "mcp_remote_oauth",
    logoKey: "fireflies",
    name: "Fireflies",
    oneClickSupported: true,
    popular: false,
    tagline: "Meeting transcripts",
    verifiedByTeyrin: true,
  },
  {
    authAvailability: "ready",
    authHint: "1-click browser sign-in via Gamma's hosted MCP OAuth 2.1.",
    category: "design_data",
    description:
      "Turn notes or a document into a Gamma presentation or web page.",
    docsUrl: "https://developers.gamma.app/docs/mcp",
    endpointUrl: "https://mcp.gamma.app/mcp",
    healthCheckUrl: "https://mcp.gamma.app/mcp",
    id: "gamma",
    kind: "mcp_remote_oauth",
    logoKey: "gamma",
    name: "Gamma",
    oneClickSupported: true,
    popular: false,
    tagline: "Presentations & pages",
    verifiedByTeyrin: true,
  },
  {
    authAvailability: "ready",
    authHint: "1-click browser sign-in via Webflow's hosted MCP OAuth 2.1.",
    category: "design_data",
    description:
      "Review site pages and CMS collections, and draft content updates that you approve before publishing.",
    docsUrl: "https://developers.webflow.com/mcp/reference/overview",
    endpointUrl: "https://mcp.webflow.com/mcp",
    healthCheckUrl: "https://mcp.webflow.com/mcp",
    id: "webflow",
    kind: "mcp_remote_oauth",
    logoKey: "webflow",
    name: "Webflow",
    oneClickSupported: true,
    popular: false,
    tagline: "Sites, pages & CMS",
    verifiedByTeyrin: true,
  },
  {
    authAvailability: "ready",
    authHint: "1-click browser sign-in via Wix's hosted MCP OAuth 2.1.",
    category: "design_data",
    description:
      "Check your Wix site, store products, orders and bookings, and draft changes for approval.",
    docsUrl:
      "https://dev.wix.com/docs/sdk/articles/use-the-wix-mcp/about-the-wix-mcp",
    endpointUrl: "https://mcp.wix.com/mcp",
    healthCheckUrl: "https://mcp.wix.com/mcp",
    id: "wix",
    kind: "mcp_remote_oauth",
    logoKey: "wix",
    name: "Wix",
    oneClickSupported: true,
    popular: false,
    tagline: "Sites, store & bookings",
    verifiedByTeyrin: true,
  },
  {
    authAvailability: "ready",
    authHint: "1-click browser sign-in via PostHog's hosted MCP OAuth 2.1.",
    category: "design_data",
    description:
      "Ask questions about product analytics, funnels, errors and feature flags.",
    docsUrl: "https://posthog.com/docs/model-context-protocol",
    endpointUrl: "https://mcp.posthog.com/mcp",
    healthCheckUrl: "https://mcp.posthog.com/mcp",
    id: "posthog",
    kind: "mcp_remote_oauth",
    logoKey: "posthog",
    name: "PostHog",
    oneClickSupported: true,
    popular: false,
    tagline: "Product analytics & flags",
    verifiedByTeyrin: true,
  },
  {
    authAvailability: "ready",
    authHint: "1-click browser sign-in via Mixpanel's hosted MCP OAuth 2.1.",
    category: "design_data",
    description: "Query events, funnels and retention in plain language.",
    docsUrl: "https://docs.mixpanel.com/docs/features/mcp",
    endpointUrl: "https://mcp.mixpanel.com/mcp",
    healthCheckUrl: "https://mcp.mixpanel.com/mcp",
    id: "mixpanel",
    kind: "mcp_remote_oauth",
    logoKey: "mixpanel",
    name: "Mixpanel",
    oneClickSupported: true,
    popular: false,
    tagline: "Product analytics",
    verifiedByTeyrin: true,
  },
  {
    authAvailability: "ready",
    authHint: "1-click browser sign-in via Amplitude's hosted MCP OAuth 2.1.",
    category: "design_data",
    description:
      "Explore charts, cohorts and experiment results in plain language.",
    docsUrl: "https://amplitude.com/docs/amplitude-ai/amplitude-mcp",
    endpointUrl: "https://mcp.amplitude.com/mcp",
    healthCheckUrl: "https://mcp.amplitude.com/mcp",
    id: "amplitude",
    kind: "mcp_remote_oauth",
    logoKey: "amplitude",
    name: "Amplitude",
    oneClickSupported: true,
    popular: false,
    tagline: "Analytics & experiments",
    verifiedByTeyrin: true,
  },
  {
    authAvailability: "ready",
    authHint:
      "1-click browser sign-in via Hugging Face's hosted MCP OAuth 2.1.",
    category: "developer",
    description:
      "Search models, datasets, papers and Spaces, and read model cards.",
    docsUrl: "https://huggingface.co/docs/hub/agents-mcp",
    endpointUrl: "https://huggingface.co/mcp",
    healthCheckUrl: "https://huggingface.co/mcp",
    id: "huggingface",
    kind: "mcp_remote_oauth",
    logoKey: "huggingface",
    name: "Hugging Face",
    oneClickSupported: true,
    popular: false,
    tagline: "Models, datasets & Spaces",
    verifiedByTeyrin: true,
  },
  {
    authAvailability: "ready",
    authHint: "1-click browser sign-in via Neon's hosted MCP OAuth 2.1.",
    category: "developer",
    description:
      "Inspect Neon projects, branches and schemas, and run queries with approval before any change.",
    docsUrl: "https://neon.com/docs/ai/neon-mcp-server",
    endpointUrl: "https://mcp.neon.tech/mcp",
    healthCheckUrl: "https://mcp.neon.tech/mcp",
    id: "neon",
    kind: "mcp_remote_oauth",
    logoKey: "neon",
    name: "Neon",
    oneClickSupported: true,
    popular: false,
    tagline: "Serverless Postgres",
    verifiedByTeyrin: true,
  },
  {
    authAvailability: "ready",
    authHint:
      "1-click browser sign-in via Prisma Postgres's hosted MCP OAuth 2.1.",
    category: "developer",
    description:
      "Manage Prisma Postgres databases, inspect schemas and plan migrations with approval.",
    docsUrl: "https://www.prisma.io/docs/postgres/integrations/mcp-server",
    endpointUrl: "https://mcp.prisma.io/mcp",
    healthCheckUrl: "https://mcp.prisma.io/mcp",
    id: "prisma",
    kind: "mcp_remote_oauth",
    logoKey: "prisma",
    name: "Prisma Postgres",
    oneClickSupported: true,
    popular: false,
    tagline: "Databases & migrations",
    verifiedByTeyrin: true,
  },
  {
    authAvailability: "ready",
    authHint: "1-click browser sign-in via Apify's hosted MCP OAuth 2.1.",
    category: "developer",
    description:
      "Run ready-made scrapers (Actors) for sites, maps and social media and bring the results into your work.",
    docsUrl: "https://docs.apify.com/platform/integrations/mcp",
    endpointUrl: "https://mcp.apify.com",
    healthCheckUrl: "https://mcp.apify.com",
    id: "apify",
    kind: "mcp_remote_oauth",
    logoKey: "apify",
    name: "Apify",
    oneClickSupported: true,
    popular: false,
    tagline: "Web scrapers & automation",
    verifiedByTeyrin: true,
  },
  {
    authAvailability: "ready",
    authHint: "1-click browser sign-in via Attio's hosted MCP OAuth 2.1.",
    category: "finance_crm",
    description:
      "Look up companies, people and deals, summarise relationship history and draft record updates for approval.",
    docsUrl: "https://docs.attio.com/mcp/overview",
    endpointUrl: "https://mcp.attio.com/mcp",
    healthCheckUrl: "https://mcp.attio.com/mcp",
    id: "attio",
    kind: "mcp_remote_oauth",
    logoKey: "attio",
    name: "Attio",
    oneClickSupported: true,
    popular: false,
    tagline: "CRM records & lists",
    verifiedByTeyrin: true,
  },
  {
    authAvailability: "ready",
    authHint: "1-click browser sign-in via Close's hosted MCP OAuth 2.1.",
    category: "finance_crm",
    description:
      "Review leads, opportunities and call notes, and draft follow-ups for approval.",
    docsUrl: "https://help.close.com/docs/mcp-server",
    endpointUrl: "https://mcp.close.com/mcp",
    healthCheckUrl: "https://mcp.close.com/mcp",
    id: "close",
    kind: "mcp_remote_oauth",
    logoKey: "close",
    name: "Close",
    oneClickSupported: true,
    popular: false,
    tagline: "Sales CRM",
    verifiedByTeyrin: true,
  },
  {
    authAvailability: "ready",
    authHint: "1-click browser sign-in via Mailchimp's hosted MCP OAuth 2.1.",
    category: "finance_crm",
    description:
      "Review audiences, campaign performance and segments, and draft email campaigns for approval.",
    docsUrl: "https://mailchimp.com/developer/marketing/guides/mcp-server/",
    endpointUrl: "https://mcp.mailchimp.com/mcp",
    healthCheckUrl: "https://mcp.mailchimp.com/mcp",
    id: "mailchimp",
    kind: "mcp_remote_oauth",
    logoKey: "mailchimp",
    name: "Mailchimp",
    oneClickSupported: true,
    popular: true,
    tagline: "Email marketing & audiences",
    verifiedByTeyrin: true,
  },
  {
    authAvailability: "requires_registered_app",
    authHint:
      "Connect using your Xero OAuth 2.0 app credentials against Xero's official MCP server.",
    category: "finance_crm",
    description:
      "Review invoices, aged debtors, expenses, bank feeds and profit-and-loss summaries, and draft invoices for approval.",
    docsUrl:
      "https://developer.xero.com/documentation/guides/how-to-guides/mcp-server",
    endpointUrl: "https://api.xero.com/mcp/v1",
    healthCheckUrl: "https://api.xero.com/mcp/v1",
    id: "xero",
    kind: "mcp_remote_oauth",
    logoKey: "xero",
    name: "Xero",
    oneClickSupported: false,
    popular: true,
    tagline: "Small-business accounting",
    verifiedByTeyrin: true,
  },
];

const VALID_CATEGORIES = new Set<string>(CONNECTOR_DIRECTORY_CATEGORIES_V1);
const VALID_KINDS = new Set<string>(CONNECTOR_DIRECTORY_KINDS_V1);
const VALID_AUTH_AVAILABILITIES = new Set<string>(
  CONNECTOR_AUTH_AVAILABILITIES_V1,
);
const PINNED_NPM_PACKAGE_PATTERN =
  /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*@\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u;

export function assertConnectorDirectoryEntryV1(
  value: unknown,
): asserts value is ConnectorDirectoryEntryV1 {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError("Connector directory entry must be an object.");
  }
  const entry = value as Record<string, unknown>;
  assertNonEmptyText(entry["id"], "id", 64, /^[a-z0-9][a-z0-9_-]{0,63}$/u);
  assertNonEmptyText(entry["name"], "name", 80);
  assertNonEmptyText(entry["tagline"], "tagline", 140);
  assertNonEmptyText(entry["description"], "description", 600);
  assertNonEmptyText(
    entry["logoKey"],
    "logoKey",
    64,
    /^[a-z0-9][a-z0-9_-]{0,63}$/u,
  );
  assertNonEmptyText(entry["authHint"], "authHint", 300);
  if (
    typeof entry["category"] !== "string" ||
    !VALID_CATEGORIES.has(entry["category"])
  ) {
    throw new TypeError("Connector directory entry category is invalid.");
  }
  if (typeof entry["kind"] !== "string" || !VALID_KINDS.has(entry["kind"])) {
    throw new TypeError("Connector directory entry kind is invalid.");
  }
  if (typeof entry["popular"] !== "boolean") {
    throw new TypeError("Connector directory entry popular flag is invalid.");
  }
  if (
    entry["authAvailability"] !== undefined &&
    (typeof entry["authAvailability"] !== "string" ||
      !VALID_AUTH_AVAILABILITIES.has(entry["authAvailability"]))
  ) {
    throw new TypeError(
      "Connector directory entry authAvailability is invalid.",
    );
  }
  for (const flag of [
    "oneClickSupported",
    "hiddenByDefault",
    "verifiedByTeyrin",
  ] as const) {
    if (entry[flag] !== undefined && typeof entry[flag] !== "boolean") {
      throw new TypeError(`Connector directory entry ${flag} flag is invalid.`);
    }
  }
  assertHttpsUrl(entry["docsUrl"], "docsUrl");
  if (entry["endpointUrl"] !== undefined) {
    assertHttpsUrl(entry["endpointUrl"], "endpointUrl");
  }
  if (entry["healthCheckUrl"] !== undefined) {
    assertHttpsUrl(entry["healthCheckUrl"], "healthCheckUrl");
  }
  if (entry["kind"] === "mcp_remote_oauth" && !entry["endpointUrl"]) {
    throw new TypeError(
      `Connector "${String(entry["id"])}" requires an HTTPS endpointUrl.`,
    );
  }
  if (entry["kind"] === "mcp_stdio") {
    assertNonEmptyText(entry["command"], "command", 128);
    if (entry["args"] !== undefined) {
      if (
        !Array.isArray(entry["args"]) ||
        entry["args"].some(
          (arg) =>
            typeof arg !== "string" ||
            arg.length === 0 ||
            arg.length > 256 ||
            /[\r\n\0]/u.test(arg),
        )
      ) {
        throw new TypeError("Connector directory stdio args are invalid.");
      }
      const args = entry["args"] as readonly string[];
      const commandLower = String(entry["command"]).trim().toLowerCase();
      if (commandLower === "npx" || commandLower === "npx.cmd") {
        if (args.some((arg) => arg === "-y" || arg === "--yes")) {
          throw new TypeError(
            "Connector directory stdio entries must not use unpinned npx -y / --yes.",
          );
        }
        const packageArg = args.find((arg) => !arg.startsWith("-"));
        if (!packageArg || !PINNED_NPM_PACKAGE_PATTERN.test(packageArg)) {
          throw new TypeError(
            "Connector directory npx stdio entries must pin an exact package version (package@X.Y.Z).",
          );
        }
      }
    }
  }
}

export const CONNECTOR_DIRECTORY_V1: readonly ConnectorDirectoryEntryV1[] =
  freezeDirectory(RAW_CONNECTOR_DIRECTORY_V1);

export interface ConnectorDirectoryFilterV1 {
  readonly category?: ConnectorDirectoryCategoryV1;
  readonly includeHidden?: boolean;
  readonly kind?: ConnectorDirectoryKindV1;
  readonly oneClickOnly?: boolean;
  readonly popularOnly?: boolean;
  readonly query?: string;
}

export function getConnectorDirectory(
  filter?: ConnectorDirectoryFilterV1,
): readonly ConnectorDirectoryEntryV1[] {
  if (!filter) return CONNECTOR_DIRECTORY_V1;
  const query = filter.query?.trim().toLowerCase() ?? "";
  return CONNECTOR_DIRECTORY_V1.filter((entry) => {
    if (filter.includeHidden === false && entry.hiddenByDefault === true) {
      return false;
    }
    if (filter.oneClickOnly && entry.oneClickSupported === false) {
      return false;
    }
    if (filter.category && entry.category !== filter.category) return false;
    if (filter.kind && entry.kind !== filter.kind) return false;
    if (filter.popularOnly && !entry.popular) return false;
    if (query) {
      const haystack =
        `${entry.id} ${entry.name} ${entry.tagline} ${entry.description} ${entry.category}`.toLowerCase();
      if (!haystack.includes(query)) return false;
    }
    return true;
  });
}

export function findConnectorDirectoryEntry(
  id: string,
): ConnectorDirectoryEntryV1 | undefined {
  const normalized = id.trim().toLowerCase();
  if (!normalized) return undefined;
  return CONNECTOR_DIRECTORY_V1.find((entry) => entry.id === normalized);
}

function freezeDirectory(
  entries: readonly ConnectorDirectoryEntryV1[],
): readonly ConnectorDirectoryEntryV1[] {
  const seen = new Set<string>();
  const frozen = entries.map((entry) => {
    assertConnectorDirectoryEntryV1(entry);
    if (seen.has(entry.id)) {
      throw new TypeError(`Duplicate connector directory id "${entry.id}".`);
    }
    seen.add(entry.id);
    return Object.freeze({
      ...entry,
      ...(entry.args ? { args: Object.freeze([...entry.args]) } : {}),
    });
  });
  return Object.freeze(frozen);
}

function assertNonEmptyText(
  value: unknown,
  field: string,
  maxLength: number,
  pattern?: RegExp,
): void {
  if (typeof value !== "string") {
    throw new TypeError(`Connector directory "${field}" must be a string.`);
  }
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLength || /\p{C}/u.test(trimmed)) {
    throw new TypeError(`Connector directory "${field}" is invalid.`);
  }
  if (pattern && !pattern.test(trimmed)) {
    throw new TypeError(
      `Connector directory "${field}" does not match its required format.`,
    );
  }
}

function assertHttpsUrl(value: unknown, field: string): void {
  if (typeof value !== "string") {
    throw new TypeError(`Connector directory "${field}" must be a URL string.`);
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new TypeError(`Connector directory "${field}" is not a valid URL.`);
  }
  if (parsed.protocol !== "https:" || parsed.username || parsed.password) {
    throw new TypeError(
      `Connector directory "${field}" must be a clean HTTPS URL.`,
    );
  }
}
