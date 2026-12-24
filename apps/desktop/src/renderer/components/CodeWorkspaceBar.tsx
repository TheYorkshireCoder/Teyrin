import { useState } from "react";
import type { FormEvent } from "react";

import { Icon } from "../components";
import { CodeRemoteStatusPill } from "./CodeRemoteStatusPill";
import type { ChatMode } from "./Composer";
import { Menu, type MenuItem } from "./Menu";

export type CodeTabId = "changes" | "git" | "terminal";

export interface CodeWorkspaceBarProps {
  readonly active: CodeWorkspaceView;
  readonly activeMode: "direct" | "sandbox" | "worktree";
  readonly activeTab: CodeTabId;
  readonly busy: boolean;
  readonly changedFilesCount: number;
  readonly currentBranch?: string;
  readonly remoteChecking: boolean;
  readonly remoteStatus: CodeRemoteStatusView | null;
  readonly showToolchains: boolean;
  readonly canExportToHost: boolean;
  readonly canInspectToolchains: boolean;
  readonly canRunDiagnostics: boolean;
  readonly canPullLatest: boolean;
  readonly onAskAboutWorkspace?: (prompt: string, mode: ChatMode) => void;
  readonly onOpenConnections?: () => void;
  readonly onOpenExportPreview: () => void;
  readonly onPullLatest?: () => void;
  readonly onRefreshRemoteStatus?: () => void;
  readonly onRunDiagnostics: () => void;
  readonly onSelectTab: (tab: CodeTabId) => void;
  /** Present for folders opened in place, which can run on this computer. */
  readonly onSetExecution?: (target: "sandbox" | "host") => void;
  readonly onToggleToolchains: () => void;
}

interface CodeStarterChip {
  readonly label: string;
  /** Reviews stay read-only; anything that changes the code runs in Build. */
  readonly mode: ChatMode;
  readonly prompt: (workspaceName: string) => string;
}

const CODE_ASK_STARTERS: readonly CodeStarterChip[] = [
  {
    label: "Explain this folder",
    mode: "ask",
    prompt: (name) =>
      `Explain how ${name} is put together, what the main parts do, and what you would improve first.`,
  },
  {
    label: "Review my changes",
    mode: "ask",
    prompt: (name) =>
      `Review my current local changes in ${name} for bugs, edge cases, and missing tests.`,
  },
  {
    label: "Look for bugs",
    mode: "ask",
    prompt: (name) =>
      `Inspect ${name} for bugs, security risks, race conditions, and unhandled error paths.`,
  },
  {
    label: "Run tests and fix errors",
    mode: "build",
    prompt: (name) =>
      `Run the test suite and diagnostics in ${name}, and fix any failing tests or type errors.`,
  },
];

export function CodeWorkspaceBar({
  active,
  activeMode,
  activeTab,
  busy,
  changedFilesCount,
  currentBranch,
  remoteChecking,
  remoteStatus,
  showToolchains,
  canExportToHost,
  canInspectToolchains,
  canRunDiagnostics,
  canPullLatest,
  onAskAboutWorkspace,
  onOpenConnections,
  onOpenExportPreview,
  onPullLatest,
  onRefreshRemoteStatus,
  onRunDiagnostics,
  onSelectTab,
  onSetExecution,
  onToggleToolchains,
}: CodeWorkspaceBarProps) {
  const [askDraft, setAskDraft] = useState("");

  function handleAskSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const prompt = askDraft.trim();
    if (!prompt || !onAskAboutWorkspace) return;
    setAskDraft("");
    // A task typed here is a coding request: run it where Teyrin can edit
    // files and run tests (each consequential step still asks first).
    onAskAboutWorkspace(prompt, "build");
  }

  const runsOnHost = activeMode !== "sandbox" && active.execution !== "sandbox";
  const nestedRepos = active.nestedGitRepos ?? [];
  const nestedSample = nestedRepos.slice(0, 3).join(", ");
  const items: MenuItem[] = [
    ...(canRunDiagnostics
      ? [
          {
            hint: "Looks for errors without changing anything",
            icon: "check" as const,
            label: "Check the code",
            onSelect: onRunDiagnostics,
          },
        ]
      : []),
    ...(canInspectToolchains
      ? [
          {
            icon: "code" as const,
            label: showToolchains
              ? "Hide installed developer tools"
              : "Show installed developer tools",
            onSelect: onToggleToolchains,
          },
        ]
      : []),
    ...(onSetExecution
      ? [
          {
            hint: runsOnHost
              ? "Commands cannot reach the rest of your computer"
              : "Uses your own installed tools, after your approval",
            icon: "shield" as const,
            label: runsOnHost
              ? "Run commands in a sandbox"
              : "Run commands on this computer",
            onSelect: () => onSetExecution(runsOnHost ? "sandbox" : "host"),
          },
        ]
      : []),
  ];

  return (
    <div className="folder-bar">
      <div className="folder-bar__row">
        <div aria-label="Folder sections" className="page-tabs" role="tablist">
          {(
            [
              ["changes", "Changes"],
              ["terminal", "Terminal"],
              ["git", "History"],
            ] as const
          ).map(([id, label]) => (
            <button
              aria-selected={activeTab === id}
              className="page-tab"
              key={id}
              onClick={() => onSelectTab(id)}
              role="tab"
              type="button"
            >
              {label}
              {id === "changes" && changedFilesCount > 0 && (
                <span className="page-tab__count">{changedFilesCount}</span>
              )}
            </button>
          ))}
        </div>
        <div className="folder-bar__meta">
          {!runsOnHost && <span className="tag">Sandbox</span>}
          {currentBranch && <span className="tag">{currentBranch}</span>}
          <CodeRemoteStatusPill
            busy={busy}
            checking={remoteChecking}
            onOpenConnections={onOpenConnections}
            onPullLatest={canPullLatest ? onPullLatest : undefined}
            onRefresh={onRefreshRemoteStatus}
            remoteStatus={remoteStatus}
          />
          {canExportToHost && activeMode !== "direct" && (
            <button
              className="secondary-button"
              disabled={busy}
              onClick={onOpenExportPreview}
              type="button"
            >
              Copy changes to my folder
            </button>
          )}
          {items.length > 0 && (
            <Menu
              disabled={busy}
              items={items}
              label={`More actions for ${active.name}`}
            />
          )}
        </div>
      </div>

      {nestedRepos.length > 0 && (
        <div className="code-nested-banner" role="note">
          <Icon name="warning" />
          <span>
            This folder contains Git repositories inside subfolders (e.g.{" "}
            <code>{nestedSample}</code>
            {nestedRepos.length > 3 ? "…" : ""}). Open a repository subfolder on
            its own to work with GitHub.
          </span>
        </div>
      )}

      {onAskAboutWorkspace && (
        <div className="code-ask-box">
          <form className="code-ask-form" onSubmit={handleAskSubmit}>
            <label className="sr-only" htmlFor="code-ask-input">
              Ask Teyrin about {active.name}
            </label>
            <input
              className="code-ask-input"
              id="code-ask-input"
              onChange={(event) => setAskDraft(event.target.value)}
              placeholder={`Tell Teyrin what to build, fix or explain in ${active.name}…`}
              type="text"
              value={askDraft}
            />
            <button
              className="primary-button"
              disabled={!askDraft.trim()}
              type="submit"
            >
              <Icon name="spark" />
              <span>Ask</span>
            </button>
          </form>
          <div
            aria-label={`Quick actions for ${active.name}`}
            className="code-ask-chips"
          >
            {CODE_ASK_STARTERS.map((starter) => (
              <button
                className="code-ask-chip"
                key={starter.label}
                onClick={() =>
                  onAskAboutWorkspace(starter.prompt(active.name), starter.mode)
                }
                type="button"
              >
                {starter.label}
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
