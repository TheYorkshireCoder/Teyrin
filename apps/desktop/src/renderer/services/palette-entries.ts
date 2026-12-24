import type { PaletteEntry } from "../components/CommandPalette";
import { primaryModLabel } from "../utils/platform-shortcuts";
import type {
  ConversationSummary,
  ModelOption,
  NavDestination,
  SettingsTabId,
} from "../types/app";

export interface BuildPaletteEntriesInput {
  readonly conversations: readonly ConversationSummary[];
  readonly customTitles: Readonly<Record<string, string>>;
  readonly projectCatalogue: ProjectCatalogueView | null;
  readonly files?: readonly WorkspaceFileSummaryView[];
  readonly artifacts?: readonly DesktopArtifactView[];
  readonly modelOptions: readonly ModelOption[];
  readonly sidebarCollapsed: boolean;
  readonly onNewChat: () => void;
  readonly onCycleTheme: () => void;
  readonly onToggleSidebar: () => void;
  readonly onNavigate: (destination: NavDestination) => void;
  readonly onOpenSettingsTab: (tab: SettingsTabId) => void;
  readonly onOpenConversation: (conversationId: string) => void;
  readonly onSelectProject: (projectId: string) => void;
  readonly onOpenFile?: (file: WorkspaceFileSummaryView) => void;
  readonly onOpenArtifact?: (artifact: DesktopArtifactView) => void;
  readonly onSelectModel: (value: string) => void;
}

export function buildPaletteEntries({
  conversations,
  customTitles,
  projectCatalogue,
  files = [],
  artifacts = [],
  modelOptions,
  sidebarCollapsed,
  onNewChat,
  onCycleTheme,
  onToggleSidebar,
  onNavigate,
  onOpenSettingsTab,
  onOpenConversation,
  onSelectProject,
  onOpenFile,
  onOpenArtifact,
  onSelectModel,
}: BuildPaletteEntriesInput): readonly PaletteEntry[] {
  const mod = primaryModLabel();
  const entries: PaletteEntry[] = [
    {
      id: "act-new-chat",
      group: "Actions",
      label: "New chat",
      meta: `${mod}+N`,
      icon: "plus",
      run: onNewChat,
    },
    {
      id: "act-theme",
      group: "Actions",
      label: "Switch theme (Light / Dark / System)",
      icon: "theme",
      run: onCycleTheme,
    },
    {
      id: "act-sidebar",
      group: "Actions",
      label: sidebarCollapsed ? "Expand sidebar" : "Collapse sidebar",
      meta: `${mod}+B`,
      icon: "sidebar",
      run: onToggleSidebar,
    },
    {
      id: "nav-chats",
      group: "Navigation",
      label: "Chats",
      icon: "message",
      run: () => onNavigate("chats"),
    },
    {
      id: "nav-projects",
      group: "Navigation",
      label: "Projects",
      icon: "folder",
      run: () => onNavigate("projects"),
    },
    {
      id: "nav-skills",
      group: "Navigation",
      label: "Skills",
      icon: "spark",
      run: () => onNavigate("skills"),
    },
    {
      id: "nav-automations",
      group: "Navigation",
      label: "Automations",
      icon: "clock",
      run: () => onNavigate("automations"),
    },
    {
      id: "nav-mission-control",
      group: "Navigation",
      label: "Team runs",
      keywords: "mission control agents",
      icon: "command",
      run: () => onNavigate("mission-control"),
    },
    {
      id: "nav-settings-models",
      group: "Settings",
      label: "Settings · Models & Keys",
      icon: "spark",
      run: () => onOpenSettingsTab("models"),
    },
    {
      id: "nav-settings-connections",
      group: "Settings",
      label: "Settings · Connections",
      icon: "plug",
      run: () => onOpenSettingsTab("connections"),
    },
    {
      id: "nav-settings-plugins",
      group: "Settings",
      label: "Settings · Custom connectors (MCP)",
      icon: "code",
      run: () => onOpenSettingsTab("plugins"),
    },
    {
      id: "nav-settings-memory",
      group: "Settings",
      label: "Settings · Memory",
      icon: "memory",
      run: () => onOpenSettingsTab("memory"),
    },
    {
      id: "nav-settings-safety",
      group: "Settings",
      label: "Settings · Safety & Spending",
      icon: "shield",
      run: () => onOpenSettingsTab("safety"),
    },
  ];

  // Every chat, so the palette is the one place to search them all.
  for (const conv of conversations) {
    entries.push({
      id: `chat-${conv.id}`,
      group: "Chats",
      label: customTitles[conv.id] ?? conv.title,
      meta:
        projectCatalogue?.projects.find(({ id }) => id === conv.projectId)
          ?.name ?? "Chat",
      icon: "message",
      run: () => onOpenConversation(conv.id),
    });
  }

  for (const proj of projectCatalogue?.projects ?? []) {
    if (proj.status !== "active") continue;
    entries.push({
      id: `proj-${proj.id}`,
      group: "Projects",
      label: proj.name,
      meta: "Project",
      icon: "folder",
      run: () => onSelectProject(proj.id),
    });
  }

  for (const file of files.slice(0, 20)) {
    if (file.status !== "ready") continue;
    entries.push({
      id: `file-${file.fileId}`,
      group: "Files",
      label: file.displayName,
      meta: file.extractionSummary ?? "Project file",
      keywords: `${file.mediaType} ${file.destination}`,
      icon: "file",
      run: () => (onOpenFile ? onOpenFile(file) : onNavigate("projects")),
    });
  }

  for (const art of artifacts.slice(0, 20)) {
    entries.push({
      id: `artifact-${art.artifactId}`,
      group: "Files",
      label: art.title,
      meta: `${art.format.toUpperCase()} deliverable`,
      keywords: `deliverable artifact ${art.format}`,
      icon: "file",
      run: () =>
        onOpenArtifact ? onOpenArtifact(art) : onNavigate("projects"),
    });
  }

  for (const opt of modelOptions) {
    entries.push({
      id: `model-${opt.value}`,
      group: "Models",
      label: `Use model: ${opt.label}`,
      meta: opt.provider,
      icon: "spark",
      run: () => onSelectModel(opt.value),
    });
  }

  return entries;
}
