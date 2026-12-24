import { useState } from "react";
import type { FormEvent } from "react";

import { Icon } from "../components";

export interface SplitPaneCodeFooterProps {
  readonly activeWorkspace?: CodeWorkspaceView | null;
  readonly branch?: string;
  readonly changedFilesCount: number;
  readonly additions: number;
  readonly deletions: number;
  readonly busy: boolean;
  readonly hasRemote: boolean;
  readonly actionMessage?: string | null;
  readonly onExportPreview?: () => Promise<CodeExportPreviewView | null>;
  readonly onExportApply?: () => Promise<CodeExportResultView | null>;
  readonly onCommit?: (message: string) => Promise<string | undefined>;
  readonly onPush?: (branch?: string) => Promise<string | undefined>;
  readonly onOpenInCode?: () => void;
}

export function SplitPaneCodeFooter({
  activeWorkspace,
  branch,
  changedFilesCount,
  additions,
  deletions,
  busy,
  hasRemote,
  actionMessage,
  onExportPreview,
  onExportApply,
  onCommit,
  onPush,
  onOpenInCode,
}: SplitPaneCodeFooterProps) {
  const [exportPreview, setExportPreview] =
    useState<CodeExportPreviewView | null>(null);
  const [commitOpen, setCommitOpen] = useState(false);
  const [commitMessage, setCommitMessage] = useState("");

  if (!activeWorkspace) return null;

  const canExport =
    Boolean(onExportPreview) &&
    Boolean(onExportApply) &&
    activeWorkspace.source.kind !== "clone" &&
    activeWorkspace.mode !== "direct";

  async function handleStartExport() {
    if (!onExportPreview) return;
    setCommitOpen(false);
    const preview = await onExportPreview();
    if (preview) {
      setExportPreview(preview);
    }
  }

  async function handleConfirmExport() {
    if (!onExportApply) return;
    await onExportApply();
    setExportPreview(null);
  }

  async function handleSubmitCommit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const trimmed = commitMessage.trim();
    if (!trimmed || !onCommit) return;
    const res = await onCommit(trimmed);
    if (res !== undefined) {
      setCommitMessage("");
      setCommitOpen(false);
    }
  }

  return (
    <footer
      aria-label="Code landing actions"
      className="split-pane__footer"
      role="region"
    >
      {exportPreview && (
        <section
          aria-label="Copy changes to my folder"
          className="split-pane__inline-confirm"
        >
          <div className="split-pane__inline-head">
            <strong>Copy these to your folder?</strong>
            <span className="muted code-meta-small">
              {exportPreview.summary}
            </span>
          </div>
          {exportPreview.files.length > 0 ? (
            <ul className="split-pane__preview-files">
              {exportPreview.files.slice(0, 6).map((file) => (
                <li key={file.path}>
                  <span
                    className={`code-status-pill code-status-pill--${file.status}`}
                  >
                    {file.status}
                  </span>
                  <code>{file.path}</code>
                </li>
              ))}
              {exportPreview.files.length > 6 && (
                <li className="muted code-meta-small">
                  and {exportPreview.files.length - 6} more
                </li>
              )}
            </ul>
          ) : (
            <p className="muted code-meta-small">
              There is nothing to copy yet.
            </p>
          )}
          <div className="split-pane__inline-actions">
            <button
              className="primary-button"
              disabled={busy || exportPreview.files.length === 0}
              onClick={() => void handleConfirmExport()}
              type="button"
            >
              Copy them
            </button>
            <button
              className="secondary-button"
              disabled={busy}
              onClick={() => setExportPreview(null)}
              type="button"
            >
              Cancel
            </button>
          </div>
        </section>
      )}

      {commitOpen && (
        <form
          className="split-pane__commit-form"
          onSubmit={(event) => void handleSubmitCommit(event)}
        >
          <label className="sr-only" htmlFor="split-pane-commit-msg">
            Commit message
          </label>
          <input
            aria-label="Commit message"
            autoFocus
            className="split-pane__commit-input"
            disabled={busy}
            id="split-pane-commit-msg"
            onChange={(event) => setCommitMessage(event.target.value)}
            placeholder="Commit message…"
            type="text"
            value={commitMessage}
          />
          <button
            className="primary-button"
            disabled={busy || !commitMessage.trim()}
            type="submit"
          >
            Confirm
          </button>
          <button
            className="secondary-button"
            disabled={busy}
            onClick={() => {
              setCommitOpen(false);
              setCommitMessage("");
            }}
            type="button"
          >
            Cancel
          </button>
        </form>
      )}

      {(changedFilesCount > 0 || actionMessage) && (
        <div className="split-pane__footer-meta">
          {changedFilesCount > 0 && (
            <span className="split-pane__diff-counts">
              <span>
                {changedFilesCount} file{changedFilesCount === 1 ? "" : "s"}
              </span>
              <span className="code-diff-stat code-diff-stat--add">
                +{additions}
              </span>
              <span className="code-diff-stat code-diff-stat--del">
                -{deletions}
              </span>
            </span>
          )}
          {actionMessage && (
            <span className="split-pane__action-status" role="status">
              {actionMessage}
            </span>
          )}
        </div>
      )}

      <div className="split-pane__footer-actions">
        {canExport && (
          <button
            className="primary-button"
            disabled={busy}
            onClick={() => void handleStartExport()}
            type="button"
          >
            Copy to my folder
          </button>
        )}
        {onCommit && (
          <button
            aria-expanded={commitOpen}
            className="secondary-button"
            disabled={busy}
            onClick={() => {
              setExportPreview(null);
              setCommitOpen((prev) => !prev);
            }}
            type="button"
          >
            Commit
          </button>
        )}
        {hasRemote && onPush && (
          <button
            className="secondary-button"
            disabled={busy || !branch}
            onClick={() => void onPush(branch)}
            type="button"
          >
            Push
          </button>
        )}
        {onOpenInCode && (
          <button className="text-button" onClick={onOpenInCode} type="button">
            <Icon name="code" />
            <span>Open folder</span>
          </button>
        )}
      </div>
    </footer>
  );
}
