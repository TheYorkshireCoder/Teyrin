import {
  formatRegionalDateTime,
  formatRegionalTime,
  useRegionalPreferences,
} from "../utils/regional";
import { useEffect, useState } from "react";
import type { FormEvent } from "react";

export interface CodeGitPanelProps {
  readonly branches: CodeBranchesView | null;
  readonly busy: boolean;
  readonly commits: readonly CodeCommitLogEntryView[];
  readonly gitAuthor: CodeGitAuthorView | null;
  readonly onCheckout: (branch: string, create?: boolean) => void;
  readonly onCommit: (message: string, branch?: string) => void;
  readonly onFetch: () => void;
  readonly onPull: () => void;
  readonly onPush: (branch: string) => void;
  readonly onSaveGitAuthor: (name: string, email: string) => void;
  readonly onUndoCheckpoint: (commit: string) => void;
  readonly workspace: CodeWorkspaceView;
}

const ACTOR_LABELS: Readonly<Record<CodeCheckpointActorView["kind"], string>> =
  {
    agent: "Agent",
    collaborator: "Collaborator",
    owner: "Owner",
  };

export function CodeGitPanel({
  branches,
  busy,
  commits,
  gitAuthor,
  onCheckout,
  onCommit,
  onFetch,
  onPull,
  onPush,
  onSaveGitAuthor,
  onUndoCheckpoint,
  workspace,
}: CodeGitPanelProps) {
  useRegionalPreferences();
  const [newBranch, setNewBranch] = useState("");
  const [commitMessage, setCommitMessage] = useState("");
  const [commitBranch, setCommitBranch] = useState("");
  const [authorName, setAuthorName] = useState(gitAuthor?.name ?? "");
  const [authorEmail, setAuthorEmail] = useState(gitAuthor?.email ?? "");

  useEffect(() => {
    if (gitAuthor) {
      setAuthorName(gitAuthor.name);
      setAuthorEmail(gitAuthor.email);
    }
  }, [gitAuthor]);

  const currentBranch = branches?.current || workspace.baseBranch || "main";
  const checkpoints = [...workspace.checkpoints].reverse();

  function handleCreateBranch(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const target = newBranch.trim();
    if (!target) return;
    onCheckout(target, true);
    setNewBranch("");
  }

  function handleCommit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const msg = commitMessage.trim();
    if (!msg) return;
    onCommit(msg, commitBranch.trim() || undefined);
    setCommitMessage("");
    setCommitBranch("");
  }

  function handleSaveAuthor(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!authorName.trim() || !authorEmail.trim()) return;
    onSaveGitAuthor(authorName.trim(), authorEmail.trim());
  }

  return (
    <div className="settings-stack">
      <section aria-labelledby="code-git-branch-heading" className="panel-card">
        <div className="panel-card__head">
          <h2 id="code-git-branch-heading">Branches &amp; Remote</h2>
          <div className="code-toolbar-actions">
            <button
              className="secondary-button"
              disabled={busy}
              onClick={onFetch}
              type="button"
            >
              Fetch
            </button>
            <button
              className="secondary-button"
              disabled={busy}
              onClick={onPull}
              type="button"
            >
              Pull
            </button>
            <button
              className="primary-button"
              disabled={busy || !currentBranch}
              onClick={() => onPush(currentBranch)}
              type="button"
            >
              Push {currentBranch}
            </button>
          </div>
        </div>

        <div className="field-row">
          <label className="field">
            <span>Current branch</span>
            <select
              aria-label="Select branch"
              disabled={busy || !branches || branches.local.length === 0}
              onChange={(event) => {
                if (
                  event.target.value &&
                  event.target.value !== currentBranch
                ) {
                  onCheckout(event.target.value, false);
                }
              }}
              value={currentBranch}
            >
              {(branches?.local.length ? branches.local : [currentBranch]).map(
                (branch) => (
                  <option key={branch} value={branch}>
                    {branch}
                  </option>
                ),
              )}
            </select>
          </label>

          <form className="code-inline-form" onSubmit={handleCreateBranch}>
            <label className="field">
              <span>New branch</span>
              <input
                aria-label="New branch name"
                disabled={busy}
                onChange={(event) => setNewBranch(event.target.value)}
                placeholder="feat/my-branch"
                type="text"
                value={newBranch}
              />
            </label>
            <button
              className="secondary-button"
              disabled={busy || !newBranch.trim()}
              type="submit"
            >
              Create &amp; switch
            </button>
          </form>
        </div>
      </section>

      <section aria-labelledby="code-git-commit-heading" className="panel-card">
        <h2 id="code-git-commit-heading">Commit changes</h2>
        <form className="field-row" onSubmit={handleCommit}>
          <label className="field">
            <span>Commit message</span>
            <input
              aria-label="Commit message"
              disabled={busy}
              onChange={(event) => setCommitMessage(event.target.value)}
              placeholder="Describe what changed…"
              type="text"
              value={commitMessage}
            />
          </label>
          <label className="field code-field-narrow">
            <span>Branch (optional)</span>
            <input
              aria-label="Commit branch"
              disabled={busy}
              onChange={(event) => setCommitBranch(event.target.value)}
              placeholder={currentBranch}
              type="text"
              value={commitBranch}
            />
          </label>
          <button
            className="primary-button"
            disabled={busy || !commitMessage.trim()}
            type="submit"
          >
            Commit
          </button>
        </form>
      </section>

      <section aria-labelledby="code-git-author-heading" className="panel-card">
        <div className="panel-card__head">
          <h2 id="code-git-author-heading">Git Author</h2>
          {gitAuthor && (
            <span className="code-status-pill code-status-pill--neutral">
              {gitAuthor.source === "saved"
                ? "Saved"
                : gitAuthor.source === "host"
                  ? "From host git"
                  : "Not set"}
            </span>
          )}
        </div>
        <form className="field-row" onSubmit={handleSaveAuthor}>
          <label className="field">
            <span>Name</span>
            <input
              aria-label="Git author name"
              disabled={busy}
              onChange={(event) => setAuthorName(event.target.value)}
              placeholder="Jane Developer"
              type="text"
              value={authorName}
            />
          </label>
          <label className="field">
            <span>Email</span>
            <input
              aria-label="Git author email"
              disabled={busy}
              onChange={(event) => setAuthorEmail(event.target.value)}
              placeholder="jane@example.com"
              type="email"
              value={authorEmail}
            />
          </label>
          <button
            className="secondary-button"
            disabled={busy || !authorName.trim() || !authorEmail.trim()}
            type="submit"
          >
            Save author
          </button>
        </form>
      </section>

      <section aria-labelledby="code-commits-heading" className="panel-card">
        <h2 id="code-commits-heading">Recent Commits</h2>
        {commits.length === 0 ? (
          <p className="muted">No commits found yet.</p>
        ) : (
          <ul className="item-list">
            {commits.map((entry) => (
              <li className="item-row" key={entry.hash}>
                <div className="item-row__main">
                  <div className="code-inline-meta">
                    <code className="code-commit-sha">
                      {entry.hash.slice(0, 8)}
                    </code>
                    <strong>{entry.subject}</strong>
                  </div>
                  <span className="muted code-meta-small">
                    {entry.author} ·{" "}
                    {formatRegionalDateTime(new Date(entry.date))}
                  </span>
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section
        aria-labelledby="code-checkpoints-heading"
        className="panel-card"
      >
        <h2 id="code-checkpoints-heading">Checkpoints</h2>
        {checkpoints.length === 0 ? (
          <p className="muted">No checkpoints recorded yet.</p>
        ) : (
          <ol className="code-checkpoints-list" reversed>
            {checkpoints.map((cp, index) => {
              const before =
                checkpoints[index + 1]?.commit ?? workspace.baseCommit;
              const actorKind = cp.actor?.kind;
              return (
                <li className="item-row" key={cp.commit}>
                  <div className="item-row__main">
                    <div className="code-inline-meta">
                      <strong>{cp.label}</strong>
                      {actorKind && (
                        <span
                          className={`code-actor-pill code-actor-pill--${actorKind}`}
                        >
                          {cp.actor?.label || ACTOR_LABELS[actorKind]}
                        </span>
                      )}
                    </div>
                    <time className="muted code-meta-small" dateTime={cp.at}>
                      {formatRegionalTime(new Date(cp.at))}
                    </time>
                  </div>
                  <button
                    className="secondary-button"
                    disabled={busy}
                    onClick={() => onUndoCheckpoint(before)}
                    type="button"
                  >
                    Undo
                  </button>
                </li>
              );
            })}
          </ol>
        )}
      </section>
    </div>
  );
}
