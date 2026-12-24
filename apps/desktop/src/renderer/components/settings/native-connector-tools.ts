/*
 * What each built-in connection can do, for the "Connected tools" list. Names
 * must be the real tool names: "Always ask" is looked up and changed by name.
 */
export interface NativeConnectorTool {
  readonly description: string;
  readonly mode: "read" | "write";
  readonly name: string;
}

const PERSONAL_MAIL: readonly NativeConnectorTool[] = [
  {
    description: "Search your personal inbox.",
    mode: "read",
    name: "mail.search",
  },
  {
    description: "Read an email you ask about.",
    mode: "read",
    name: "mail.read",
  },
  {
    description: "Send an email from your personal account.",
    mode: "write",
    name: "mail.send",
  },
];

export const nativeConnectorTools: Readonly<
  Record<string, readonly NativeConnectorTool[]>
> = {
  gmail: [
    {
      description: "Search inbox threads by sender, subject, or keywords.",
      mode: "read",
      name: "gmail.search",
    },
    {
      description: "Read email messages and attachments you ask about.",
      mode: "read",
      name: "gmail.read",
    },
    {
      description: "Save a draft in your Gmail account.",
      mode: "write",
      name: "gmail.create_draft",
    },
    {
      description: "Send an email from your Gmail account.",
      mode: "write",
      name: "gmail.send",
    },
  ],
  google_calendar: [
    {
      description: "Read upcoming events and find open time slots.",
      mode: "read",
      name: "calendar.list_events",
    },
    {
      description: "Add an event to your calendar.",
      mode: "write",
      name: "calendar.create_event",
    },
  ],
  google_drive: [
    {
      description: "Search your Drive folders, Docs, and Sheets.",
      mode: "read",
      name: "drive.search",
    },
    {
      description: "Read a Drive document you ask about.",
      mode: "read",
      name: "drive.read",
    },
  ],
  outlook_personal: PERSONAL_MAIL,
  personal_email: PERSONAL_MAIL,
  personal_calendars: [
    {
      description: "Read upcoming events from your CalDAV and ICS feeds.",
      mode: "read",
      name: "calendar.list_all_events",
    },
  ],
  microsoft: [
    {
      description: "Search your work Outlook mail.",
      mode: "read",
      name: "outlook.search",
    },
    {
      description: "Read a work email you ask about.",
      mode: "read",
      name: "outlook.read",
    },
    {
      description: "Read your work calendar.",
      mode: "read",
      name: "outlook.calendar_list",
    },
    {
      description: "Search approved OneDrive and SharePoint files.",
      mode: "read",
      name: "sharepoint.search",
    },
    {
      description: "Read an approved OneDrive or SharePoint file.",
      mode: "read",
      name: "sharepoint.read",
    },
    {
      description: "Save a draft in your work Outlook.",
      mode: "write",
      name: "outlook.create_draft",
    },
    {
      description: "Send an email from your work Outlook.",
      mode: "write",
      name: "outlook.send_mail",
    },
    {
      description: "Add an event to your work calendar.",
      mode: "write",
      name: "outlook.create_event",
    },
  ],
  github: [
    {
      description: "Find repositories you can reach.",
      mode: "read",
      name: "github.find_repositories",
    },
    {
      description: "Search code in your repositories.",
      mode: "read",
      name: "github.search_code",
    },
    {
      description: "Read a file in a repository.",
      mode: "read",
      name: "github.read_file",
    },
    {
      description: "List pull requests.",
      mode: "read",
      name: "github.list_prs",
    },
    {
      description: "See whether a pull request’s checks passed.",
      mode: "read",
      name: "github.get_pr_checks",
    },
    {
      description: "List recent workflow runs.",
      mode: "read",
      name: "github.list_workflow_runs",
    },
    {
      description: "Open an issue.",
      mode: "write",
      name: "github.create_issue",
    },
    {
      description: "Comment on an issue or pull request.",
      mode: "write",
      name: "github.comment",
    },
    {
      description: "Open a pull request.",
      mode: "write",
      name: "github.create_pull_request",
    },
    {
      description: "Merge a pull request.",
      mode: "write",
      name: "github.merge_pull_request",
    },
    {
      description: "Publish a release.",
      mode: "write",
      name: "github.create_release",
    },
    {
      description: "Start a workflow.",
      mode: "write",
      name: "github.trigger_workflow",
    },
  ],
  notion: [
    {
      description: "Search your Notion pages and databases.",
      mode: "read",
      name: "notion.search",
    },
    {
      description: "Read a Notion page you ask about.",
      mode: "read",
      name: "notion.read",
    },
    {
      description: "Create a Notion page.",
      mode: "write",
      name: "notion.create_page",
    },
  ],
  sentry: [
    {
      description: "Read live error issues.",
      mode: "read",
      name: "sentry.list_issues",
    },
  ],
  vercel: [
    {
      description: "Deploy sites or apps to Vercel.",
      mode: "write",
      name: "deploy.vercel",
    },
  ],
  netlify: [
    {
      description: "Publish sites to Netlify.",
      mode: "write",
      name: "deploy.netlify",
    },
  ],
};
