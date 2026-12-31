import { Fragment, useMemo, useState } from "react";

import { Icon } from "../components";
import { tokenizeCode } from "../markdown/syntax-highlight";

export interface CodeDiffViewerProps {
  readonly baseBranch?: string;
  readonly baseCommit?: string;
  readonly busy: boolean;
  readonly files: readonly ParsedDiffFileView[];
  readonly onAddReviewNote?: (location: string, note: string) => void;
  readonly onRevertFile: (filePath: string) => void;
  readonly onRevertHunk: (filePath: string, hunkIndex: number) => void;
  readonly workspaceMode?: "direct" | "sandbox" | "worktree";
}

const STATUS_LABELS: Readonly<Record<ParsedDiffFileView["status"], string>> = {
  added: "Added",
  binary: "Binary",
  deleted: "Deleted",
  modified: "Modified",
  renamed: "Renamed",
};

function inferLanguage(filePath: string): string {
  const ext = filePath.split(".").pop()?.toLowerCase() ?? "";
  switch (ext) {
    case "ts":
    case "tsx":
    case "mts":
    case "cts":
      return "typescript";
    case "js":
    case "jsx":
    case "mjs":
    case "cjs":
      return "javascript";
    case "py":
      return "python";
    case "json":
      return "json";
    case "css":
      return "css";
    case "html":
    case "xml":
    case "svg":
      return "html";
    case "sh":
    case "bash":
      return "bash";
    case "rs":
      return "rust";
    case "go":
      return "go";
    case "md":
      return "markdown";
    case "yml":
    case "yaml":
      return "yaml";
    default:
      return "";
  }
}

function hashContent(text: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ code, 0x01000193);
    h2 = Math.imul(h2 ^ (code + i), 0x85ebca6b);
  }
  return `${(h1 >>> 0).toString(16).padStart(8, "0")}${(h2 >>> 0).toString(16).padStart(8, "0")}`;
}

function hunkContentKey(
  file: ParsedDiffFileView,
  hunk: ParsedDiffHunkView,
): string {
  const body = hunk.lines.map((line) => line.raw).join("\n");
  return `${file.displayPath}:${hashContent(body)}`;
}

function HighlightedLine({
  language,
  text,
}: {
  readonly language: string;
  readonly text: string;
}) {
  const tokens = useMemo(
    () => (text && language ? tokenizeCode(text, language) : null),
    [text, language],
  );
  if (!tokens) return <>{text || " "}</>;
  return (
    <>
      {tokens.map((tok, index) => (
        <span className={`syn-${tok.type}`} key={index}>
          {tok.value}
        </span>
      ))}
    </>
  );
}

export function CodeDiffViewer({
  baseBranch,
  baseCommit,
  busy,
  files,
  onAddReviewNote,
  onRevertFile,
  onRevertHunk,
  workspaceMode,
}: CodeDiffViewerProps) {
  const [collapsedFiles, setCollapsedFiles] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [acceptedFiles, setAcceptedFiles] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [acceptedHunks, setAcceptedHunks] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [reviewLine, setReviewLine] = useState<string | null>(null);
  const [reviewNote, setReviewNote] = useState("");
  const [confirmRejectFile, setConfirmRejectFile] = useState<string | null>(
    null,
  );
  const [confirmRejectHunk, setConfirmRejectHunk] = useState<string | null>(
    null,
  );

  const baselineLabel = useMemo(() => {
    const refHint = baseBranch
      ? baseBranch
      : baseCommit
        ? baseCommit.slice(0, 7)
        : undefined;
    const since =
      workspaceMode === "worktree"
        ? "Changes since this copy was made"
        : "Changes since the last commit";
    return refHint ? `${since} (${refHint})` : since;
  }, [baseBranch, baseCommit, workspaceMode]);

  function toggleCollapse(fileId: string) {
    setCollapsedFiles((prev) => {
      const next = new Set(prev);
      if (next.has(fileId)) next.delete(fileId);
      else next.add(fileId);
      return next;
    });
  }

  function toggleAcceptFile(fileId: string) {
    setAcceptedFiles((prev) => {
      const next = new Set(prev);
      if (next.has(fileId)) {
        next.delete(fileId);
      } else {
        next.add(fileId);
        setCollapsedFiles((cols) => new Set(cols).add(fileId));
      }
      return next;
    });
  }

  function toggleAcceptHunk(key: string) {
    setAcceptedHunks((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }

  const totals = useMemo(
    () =>
      files.reduce(
        (acc, file) => ({
          additions: acc.additions + file.additions,
          deletions: acc.deletions + file.deletions,
        }),
        { additions: 0, deletions: 0 },
      ),
    [files],
  );

  if (files.length === 0) {
    return (
      <section className="panel-card" aria-label="Changed files">
        <p className="muted">No changes since this workspace was opened.</p>
      </section>
    );
  }

  return (
    <section className="code-diff-stack" aria-label="Changed files">
      <div className="code-diff-summary" data-testid="code-diff-baseline">
        <span className="code-diff-baseline-label">{baselineLabel}</span>
        {workspaceMode === "direct" && (
          <span
            className="code-diff-direct-badge"
            data-testid="code-diff-direct-badge"
          >
            Your own files
          </span>
        )}
        <span className="code-diff-summary__counts">
          <span>
            {files.length} changed file{files.length === 1 ? "" : "s"}
          </span>
          <span className="code-diff-stat code-diff-stat--add">
            +{totals.additions}
          </span>
          <span className="code-diff-stat code-diff-stat--del">
            -{totals.deletions}
          </span>
        </span>
      </div>

      {files.map((file) => {
        const isCollapsed = collapsedFiles.has(file.id);
        const isAccepted = acceptedFiles.has(file.id);
        const isConfirmingFile = confirmRejectFile === file.displayPath;
        const language = inferLanguage(file.displayPath);
        return (
          <article
            className={`code-diff-file${isAccepted ? " code-diff-file--accepted" : ""}`}
            key={file.id}
          >
            <header className="code-diff-file__head">
              <button
                aria-expanded={!isCollapsed}
                className="code-diff-file__toggle"
                onClick={() => toggleCollapse(file.id)}
                type="button"
              >
                <Icon
                  className={`code-diff-chevron${isCollapsed ? " code-diff-chevron--collapsed" : ""}`}
                  name="chevron"
                />
                <span
                  className={`code-status-pill code-status-pill--${file.status}`}
                >
                  {STATUS_LABELS[file.status]}
                </span>
                <code className="code-diff-file__path">
                  {file.status === "renamed"
                    ? `${file.oldPath} → ${file.newPath}`
                    : file.displayPath}
                </code>
                <span className="code-diff-stat code-diff-stat--add">
                  +{file.additions}
                </span>
                <span className="code-diff-stat code-diff-stat--del">
                  -{file.deletions}
                </span>
              </button>

              <div className="code-diff-file__actions">
                <button
                  aria-label={`Mark ${file.displayPath} reviewed`}
                  aria-pressed={isAccepted}
                  className={
                    isAccepted
                      ? "secondary-button code-btn--accepted"
                      : "secondary-button"
                  }
                  disabled={busy}
                  onClick={() => toggleAcceptFile(file.id)}
                  type="button"
                >
                  <Icon name="check" />
                  <span>Reviewed</span>
                </button>
                {isConfirmingFile ? (
                  <div
                    className="code-diff-confirm"
                    data-testid="confirm-reject-file"
                    role="group"
                    aria-label={`Discard all changes in ${file.displayPath}?`}
                  >
                    <span className="code-diff-confirm__label">
                      Discard all changes in {file.displayPath}?
                      {workspaceMode === "direct"
                        ? " This is your own file."
                        : ""}
                    </span>
                    <button
                      className="secondary-button"
                      disabled={busy}
                      onClick={() => setConfirmRejectFile(null)}
                      type="button"
                    >
                      Cancel
                    </button>
                    <button
                      aria-label={`Discard all changes in ${file.displayPath}`}
                      className="secondary-button danger-button"
                      disabled={busy}
                      onClick={() => {
                        setConfirmRejectFile(null);
                        onRevertFile(file.displayPath);
                      }}
                      type="button"
                    >
                      Discard all
                    </button>
                  </div>
                ) : (
                  <button
                    className="secondary-button danger-button"
                    disabled={busy}
                    onClick={() => setConfirmRejectFile(file.displayPath)}
                    type="button"
                  >
                    Discard file
                  </button>
                )}
              </div>
            </header>

            {!isCollapsed && (
              <div className="code-diff-file__body">
                {file.status === "binary" ? (
                  <p className="muted code-diff-empty">
                    Binary file changed (preview unavailable).
                  </p>
                ) : file.hunks.length === 0 ? (
                  <p className="muted code-diff-empty">
                    File metadata changed (no line hunks).
                  </p>
                ) : (
                  file.hunks.map((hunk) => {
                    const hunkKey = hunkContentKey(file, hunk);
                    const hunkAccepted = acceptedHunks.has(hunkKey);
                    const isConfirmingHunk = confirmRejectHunk === hunkKey;
                    return (
                      <div
                        className={`code-diff-hunk${hunkAccepted ? " code-diff-hunk--accepted" : ""}`}
                        key={hunkKey}
                      >
                        <div className="code-diff-hunk__head">
                          <code className="code-diff-hunk__header">
                            {hunk.header}
                          </code>
                          <div className="code-diff-hunk__actions">
                            <button
                              aria-pressed={hunkAccepted}
                              className={
                                hunkAccepted
                                  ? "code-mini-btn code-btn--accepted"
                                  : "code-mini-btn"
                              }
                              disabled={busy}
                              onClick={() => toggleAcceptHunk(hunkKey)}
                              type="button"
                            >
                              {hunkAccepted && <Icon name="check" />}
                              <span>Reviewed</span>
                            </button>
                            {isConfirmingHunk ? (
                              <div
                                className="code-diff-confirm"
                                data-testid="confirm-reject-hunk"
                                role="group"
                                aria-label="Discard this section?"
                              >
                                <button
                                  className="code-mini-btn"
                                  disabled={busy}
                                  onClick={() => setConfirmRejectHunk(null)}
                                  type="button"
                                >
                                  Cancel
                                </button>
                                <button
                                  className="code-mini-btn code-mini-btn--danger"
                                  disabled={busy}
                                  onClick={() => {
                                    setConfirmRejectHunk(null);
                                    onRevertHunk(file.displayPath, hunk.index);
                                  }}
                                  type="button"
                                >
                                  Discard this section
                                </button>
                              </div>
                            ) : (
                              <button
                                className="code-mini-btn code-mini-btn--danger"
                                disabled={busy}
                                onClick={() => setConfirmRejectHunk(hunkKey)}
                                type="button"
                              >
                                Discard section
                              </button>
                            )}
                          </div>
                        </div>

                        <div
                          className="code-diff-table"
                          role="region"
                          aria-label={`Hunk ${hunk.index + 1} of ${file.displayPath}`}
                        >
                          {hunk.lines.map((line, lineIdx) => {
                            const lineNumber = line.newLine ?? line.oldLine;
                            const location = `${file.displayPath}:${lineNumber}${line.newLine == null ? " (base)" : ""}`;
                            const lineKey = `${hunkKey}:${lineIdx}`;
                            return (
                              <Fragment key={lineKey}>
                                <div
                                  className={`code-diff-line code-diff-line--${line.type}`}
                                >
                                  <span className="code-diff-gutter">
                                    {line.oldLine ?? ""}
                                  </span>
                                  <span className="code-diff-gutter">
                                    {line.newLine ?? ""}
                                  </span>
                                  <span
                                    className="code-diff-marker"
                                    aria-hidden="true"
                                  >
                                    {line.type === "add"
                                      ? "+"
                                      : line.type === "del"
                                        ? "-"
                                        : line.type === "meta"
                                          ? "\\"
                                          : " "}
                                  </span>
                                  <span className="code-diff-code">
                                    <HighlightedLine
                                      language={language}
                                      text={line.text}
                                    />
                                  </span>
                                  {onAddReviewNote && lineNumber != null && (
                                    <button
                                      aria-label={`Comment on ${location}`}
                                      className="code-diff-comment-button"
                                      onClick={() => {
                                        setReviewLine(lineKey);
                                        setReviewNote("");
                                      }}
                                      type="button"
                                    >
                                      <Icon name="plus" />
                                    </button>
                                  )}
                                </div>
                                {reviewLine === lineKey && onAddReviewNote && (
                                  <form
                                    aria-label={`Review note for ${location}`}
                                    className="code-diff-review-note"
                                    onSubmit={(event) => {
                                      event.preventDefault();
                                      if (!reviewNote.trim()) return;
                                      onAddReviewNote(
                                        location,
                                        reviewNote.trim(),
                                      );
                                      setReviewLine(null);
                                      setReviewNote("");
                                    }}
                                  >
                                    <input
                                      aria-label="Review note"
                                      autoFocus
                                      onChange={(event) =>
                                        setReviewNote(event.target.value)
                                      }
                                      placeholder="What should Teyrin check?"
                                      value={reviewNote}
                                    />
                                    <button
                                      className="secondary-button"
                                      disabled={!reviewNote.trim()}
                                      type="submit"
                                    >
                                      Add to chat draft
                                    </button>
                                    <button
                                      className="text-button"
                                      onClick={() => setReviewLine(null)}
                                      type="button"
                                    >
                                      Cancel
                                    </button>
                                  </form>
                                )}
                              </Fragment>
                            );
                          })}
                        </div>
                      </div>
                    );
                  })
                )}
              </div>
            )}
          </article>
        );
      })}
    </section>
  );
}
