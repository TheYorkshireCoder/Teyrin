import type {
  ConnectorDefinitionV1,
  DeveloperConnectionProviderV1,
} from "@teyrin/contracts" with { "resolution-mode": "import" };

const VERSION = "2026-08-15" as const;

/**
 * The one Connector Store catalogue.
 *
 * These records are presentation only. Permitted methods live in each
 * provider's compiled capability manifest, and
 * `assertConnectorDefinitionMatchesManifestV1` reconciles the two at test time
 * so a friendly description can never widen what a connector may do.
 *
 * `available: false` states truthfully that Teyrin cannot connect a provider
 * yet, rather than offering a button that fails.
 */
export const CONNECTOR_CATALOGUE_V1: readonly ConnectorDefinitionV1[] = [
  {
    available: true,
    canRead: [
      "Outlook mail in folders you select",
      "OneDrive and SharePoint files in the roots you select",
      "Your Microsoft profile name and address",
    ],
    cannotDo: [
      "Send, reply to or delete mail",
      "Upload, edit or delete files",
      "Change sharing or permissions",
      "Act on your behalf in Teams or Calendar",
    ],
    category: "productivity",
    contractVersion: VERSION,
    description: "Mail, files and documents from the accounts you choose.",
    displayName: "Microsoft 365",
    manifestId: "manifest_microsoft_read_v1",
    provider: "microsoft",
    setupMethod: "oauth_browser",
  },
  {
    available: true,
    canRead: [
      "Repository files, commits and trees at a chosen ref",
      "Pull requests, reviews and comments",
      "Checks and workflow run status",
    ],
    cannotDo: [
      "Push, branch or merge",
      "Comment or submit reviews",
      "Dispatch workflows",
      "Read repository or organisation secrets",
    ],
    category: "development",
    contractVersion: VERSION,
    description: "Code, pull requests and continuous integration results.",
    displayName: "GitHub",
    manifestId: "manifest_github_read_v1",
    provider: "github",
    setupMethod: "oauth_device",
  },
  {
    available: true,
    canRead: [
      "Schema, tables and views",
      "Row level security policies and migrations",
      "Edge function metadata",
    ],
    cannotDo: [
      "Run arbitrary SQL",
      "Read table rows",
      "Change policies, migrations or functions",
      "Read project secrets or service keys",
    ],
    category: "data",
    contractVersion: VERSION,
    description: "Database structure and access policy, never your row data.",
    displayName: "Supabase",
    manifestId: "manifest_supabase_read_v1",
    provider: "supabase",
    setupMethod: "personal_token",
  },
  {
    available: true,
    canRead: [
      "Workers and Pages projects you grant",
      "Deployment and configuration metadata",
      "Binding names and types",
    ],
    cannotDo: [
      "Deploy or roll back",
      "Change DNS or routes",
      "Read or write KV, R2 or D1 contents",
      "Read secret or binding values",
    ],
    category: "cloud",
    contractVersion: VERSION,
    description: "What is deployed, where, and how it is configured.",
    displayName: "Cloudflare",
    manifestId: "manifest_cloudflare_read_v1",
    provider: "cloudflare",
    setupMethod: "api_token",
  },
  {
    available: true,
    canRead: [
      "Issues, releases and their linked commits",
      "Trace and span summaries",
      "Bounded, redacted event samples",
    ],
    cannotDo: [
      "Run autofix",
      "Change or resolve issues",
      "Open pull requests",
      "Retain request bodies, headers or user data",
    ],
    category: "monitoring",
    contractVersion: VERSION,
    description: "What is actually failing in your running software.",
    displayName: "Sentry",
    manifestId: "manifest_sentry_read_v1",
    provider: "sentry",
    setupMethod: "oauth_browser",
  },
  {
    // Reached over Notion's hosted MCP behind a fixed read allow-list.
    available: true,
    canRead: [
      "Pages and databases in the roots you select",
      "Page structure and properties",
      "Comments where you allow them",
    ],
    cannotDo: [
      "Create, update, move or duplicate pages",
      "Write comments",
      "Change databases, data sources or views",
      "Expose the provider's own tool list to a model",
    ],
    category: "planning",
    contractVersion: VERSION,
    description: "Requirements, specs and decisions from your workspace.",
    displayName: "Notion",
    manifestId: "manifest_notion_read_v1",
    provider: "notion",
    setupMethod: "oauth_browser",
  },
  {
    available: true,
    canRead: [
      "Files in the Drive roots you select",
      "Messages under the Gmail labels you select",
      "Events from the calendars you select",
    ],
    cannotDo: [
      "Create, edit, upload or delete files",
      "Send, reply to or delete mail",
      "Create, update or delete calendar events",
      "Read contacts or account secrets",
    ],
    category: "productivity",
    contractVersion: VERSION,
    description:
      "Drive, Gmail and Calendar through exact read-only workspace grants.",
    displayName: "Google Workspace",
    manifestId: "manifest_google_read_v2",
    provider: "google",
    setupMethod: "oauth_browser",
  },
];

export function connectorDefinitionFor(
  provider: DeveloperConnectionProviderV1 | "google",
): ConnectorDefinitionV1 | undefined {
  return CONNECTOR_CATALOGUE_V1.find(
    (definition) => definition.provider === provider,
  );
}
