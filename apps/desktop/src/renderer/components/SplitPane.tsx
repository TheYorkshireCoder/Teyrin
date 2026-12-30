import { useEffect, useId, useRef, useState } from "react";
import type { FormEvent } from "react";

import "../styles/wave-c-features.css";

import { Icon } from "../components";
import { BrowserPane } from "./BrowserPane";
import { isInteractiveArtifactPayload } from "../markdown/artifact-extract";
import { tokenizeCode } from "../markdown/syntax-highlight";
import type {
  RichArtifactRef,
  RichCitation,
  RichChatMessage,
  SplitPaneDrawerState,
} from "../store/chat-store";
import {
  citationTitleLabel,
  errorMessage,
  formatBytes,
  stripAnsi,
} from "../types/app";
import { formatRegionalDateTime } from "../utils/regional";
import { formatArtifactDisplayFilename } from "../utils/artifact-filename";
import { ArtifactPreviewPane } from "./ArtifactPreviewPane";
import { CodeDiffViewer } from "./CodeDiffViewer";
import { SplitPaneCodeFooter } from "./SplitPaneCodeFooter";
import { WorkStudioPanel } from "./WorkStudioPanel";

const CODE_TABS = [
  { id: "diff", label: "Changes" },
  { id: "tests", label: "Tests" },
  { id: "terminal", label: "Terminal" },
  { id: "browser", label: "Browser" },
] as const;

const WORKSPACE_WIDTH_KEY = "teyrin:workspace-panel-width";
const MIN_WORKSPACE_WIDTH = 320;
const MAX_WORKSPACE_WIDTH = 920;
const DEFAULT_WORKSPACE_WIDTH = 560;

function clampWorkspaceWidth(width: number): number {
  return Math.min(MAX_WORKSPACE_WIDTH, Math.max(MIN_WORKSPACE_WIDTH, width));
}

export interface SplitPaneProps {
  readonly codeMessages?: readonly RichChatMessage[];
  readonly onAddReviewNote?: (location: string, note: string) => void;
  readonly viewId?: string;
  readonly drawer: SplitPaneDrawerState;
  readonly citations: readonly RichCitation[];
  readonly decisions: readonly ProjectDecisionRecordView[];
  readonly activeCodeWorkspace?: CodeWorkspaceView | null;
  readonly codeBranch?: string;
  readonly codeDiff?: string;
  readonly codeParsedDiff?: readonly ParsedDiffFileView[];
  readonly codeTerminalTail?: string;
  readonly codeShellRunning?: boolean;
  readonly codeAdditions?: number;
  readonly codeDeletions?: number;
  readonly codeHasRemote?: boolean;
  readonly codeActionMessage?: string | null;
  readonly codeBusy?: boolean;
  readonly onRevertCodeFile?: (filePath: string) => void;
  readonly onRevertCodeHunk?: (filePath: string, hunkIndex: number) => void;
  readonly onCodeExportPreview?: () => Promise<CodeExportPreviewView | null>;
  readonly onCodeExportApply?: () => Promise<CodeExportResultView | null>;
  readonly onCodeCommit?: (message: string) => Promise<string | undefined>;
  readonly onCodePush?: (branch?: string) => Promise<string | undefined>;
  readonly onOpenInCode?: () => void;
  readonly onOpenFileLocator?: (locator: string) => void;
  readonly onOpenWorkStudio?: (artifact: RichArtifactRef) => void;
  readonly projectFiles?: readonly (WorkspaceFileSummaryView & {
    readonly checksum?: string;
    readonly revision?: number;
  })[];
  readonly onShellRunningChange?: (
    workspaceId: string,
    running: boolean,
  ) => void;
  readonly onClose: () => void;
  readonly onOpenLink?: (url: string) => void;
  readonly onCopyArtifactCode?: (code: string) => void;
  readonly onArtifactAction?: (
    action: "open" | "save",
    artifact: RichArtifactRef,
  ) => void;
  readonly onReviseArtifact?: (artifact: RichArtifactRef) => void;
  readonly onSaveDecision?: (input: {
    readonly title: string;
    readonly decision: string;
    readonly rationale: string;
  }) => Promise<void> | void;
  readonly onUpdateDecision?: (input: {
    readonly id: string;
    readonly projectId: string;
    readonly status: "active" | "superseded";
    readonly title: string;
    readonly decision: string;
    readonly rationale: string;
  }) => Promise<void> | void;
  readonly onDeleteDecision?: (id: string) => Promise<void> | void;
}

export function SplitPane({
  drawer,
  viewId,
  citations,
  decisions,
  activeCodeWorkspace,
  codeBranch,
  codeMessages = [],
  onAddReviewNote,
  codeDiff,
  codeParsedDiff,
  codeTerminalTail,
  codeShellRunning = false,
  codeAdditions = 0,
  codeDeletions = 0,
  codeHasRemote = false,
  codeActionMessage,
  codeBusy = false,
  onRevertCodeFile,
  onRevertCodeHunk,
  onCodeExportPreview,
  onCodeExportApply,
  onCodeCommit,
  onCodePush,
  onOpenInCode,
  onOpenFileLocator,
  onOpenWorkStudio,
  projectFiles = [],
  onShellRunningChange,
  onClose,
  onOpenLink,
  onCopyArtifactCode,
  onArtifactAction,
  onReviseArtifact,
  onSaveDecision,
  onUpdateDecision,
  onDeleteDecision,
}: SplitPaneProps) {
  const layoutKey = viewId ? `${WORKSPACE_WIDTH_KEY}:${viewId}` : undefined;
  const [codeTab, setCodeTab] = useState<(typeof CODE_TABS)[number]["id"]>(
    () => {
      const stored =
        layoutKey && window.sessionStorage.getItem(`${layoutKey}:tab`);
      return CODE_TABS.find(({ id }) => id === stored)?.id ?? "diff";
    },
  );
  const [workspaceWidth, setWorkspaceWidth] = useState(() => {
    const stored = Number(
      layoutKey && window.sessionStorage.getItem(layoutKey),
    );
    return stored > 0 ? clampWorkspaceWidth(stored) : DEFAULT_WORKSPACE_WIDTH;
  });
  function selectCodeTab(id: (typeof CODE_TABS)[number]["id"]) {
    setCodeTab(id);
    if (layoutKey) window.sessionStorage.setItem(`${layoutKey}:tab`, id);
  }
  const resize = useRef<{ x: number; width: number } | null>(null);
  const codeTabGroup = useId();
  // When Teyrin starts using the browser, bring it forward to be watched.
  const drawerKind = drawer.kind;
  const driven = useRef(false);
  useEffect(
    () =>
      window.teyrin?.browserPane?.onChanged((next) => {
        const started = next.controlled && !driven.current;
        driven.current = next.controlled;
        if (started && drawerKind === "code") setCodeTab("browser");
      }),
    [drawerKind],
  );
  const worktreeReview =
    drawer.kind === "code" && drawer.selectedId === "orchestration-review";
  useEffect(() => {
    if (worktreeReview) setCodeTab("diff");
  }, [worktreeReview]);
  const [title, setTitle] = useState("");
  const [decision, setDecision] = useState("");
  const [rationale, setRationale] = useState("");
  const [editingDecisionId, setEditingDecisionId] = useState<string | null>(
    null,
  );
  const [editTitle, setEditTitle] = useState("");
  const [editDecision, setEditDecision] = useState("");
  const [editRationale, setEditRationale] = useState("");
  const [savingEdit, setSavingEdit] = useState(false);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const wasSourcesOpenRef = useRef(false);

  useEffect(() => {
    const isSourcesOpen = drawer.kind === "sources";
    if (isSourcesOpen && !wasSourcesOpenRef.current) {
      previousFocusRef.current =
        document.activeElement instanceof HTMLElement
          ? document.activeElement
          : null;
    } else if (!isSourcesOpen && wasSourcesOpenRef.current) {
      const target = previousFocusRef.current;
      previousFocusRef.current = null;
      if (target && target.isConnected) {
        window.requestAnimationFrame(() => target.focus());
      }
    }
    wasSourcesOpenRef.current = isSourcesOpen;
  }, [drawer.kind]);

  useEffect(() => {
    if (drawer.kind !== "sources") return undefined;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      onClose();
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [drawer.kind, onClose]);

  if (drawer.kind === "none") return null;

  const resizable = drawer.kind === "code" || drawer.kind === "browser";
  const interactiveArtifact =
    drawer.kind === "artifact" && isInteractiveArtifactPayload(drawer.payload)
      ? drawer.payload
      : null;

  const heading =
    drawer.title ??
    (interactiveArtifact
      ? interactiveArtifact.title
      : drawer.kind === "artifact"
        ? "File preview"
        : drawer.kind === "sources"
          ? "Sources"
          : drawer.kind === "code"
            ? "Changes"
            : drawer.kind === "browser"
              ? "Browser"
              : drawer.kind === "work_studio"
                ? "Work Studio"
                : "Project decisions");

  if (interactiveArtifact) {
    return (
      <aside
        aria-label={heading}
        className="split-pane split-pane--interactive-artifact"
        data-artifact-mode="interactive"
        data-kind={drawer.kind}
      >
        <ArtifactPreviewPane
          artifact={interactiveArtifact}
          onClose={onClose}
          onCopyCode={onCopyArtifactCode}
        />
      </aside>
    );
  }

  async function submitDecision(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!title.trim() || !decision.trim() || !onSaveDecision) return;
    await onSaveDecision({
      title: title.trim(),
      decision: decision.trim(),
      rationale: rationale.trim(),
    });
    setTitle("");
    setDecision("");
    setRationale("");
  }

  return (
    <aside
      aria-label={heading}
      className="split-pane"
      data-kind={drawer.kind}
      style={resizable ? { width: workspaceWidth } : undefined}
    >
      {resizable && (
        <div
          aria-label="Resize workspace panel"
          aria-orientation="vertical"
          aria-valuemax={MAX_WORKSPACE_WIDTH}
          aria-valuemin={MIN_WORKSPACE_WIDTH}
          aria-valuenow={workspaceWidth}
          className="workspace-panel-resizer"
          onKeyDown={(event) => {
            if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
            event.preventDefault();
            const next = clampWorkspaceWidth(
              workspaceWidth + (event.key === "ArrowLeft" ? 24 : -24),
            );
            setWorkspaceWidth(next);
            if (layoutKey)
              window.sessionStorage.setItem(layoutKey, String(next));
          }}
          onPointerDown={(event) => {
            if (event.button !== 0) return;
            const panelWidth =
              event.currentTarget.parentElement?.getBoundingClientRect().width;
            if (panelWidth === undefined) return;
            resize.current = { x: event.clientX, width: panelWidth };
            event.currentTarget.setPointerCapture(event.pointerId);
          }}
          onPointerMove={(event) => {
            if (resize.current)
              setWorkspaceWidth(
                clampWorkspaceWidth(
                  resize.current.width + resize.current.x - event.clientX,
                ),
              );
          }}
          onLostPointerCapture={() => {
            if (!resize.current) return;
            resize.current = null;
            if (layoutKey)
              window.sessionStorage.setItem(layoutKey, String(workspaceWidth));
          }}
          role="separator"
          tabIndex={0}
        />
      )}
      <header className="split-pane__header">
        <h2 className="split-pane__title">{heading}</h2>
        <button
          aria-label="Close side panel"
          className="icon-button"
          onClick={onClose}
          type="button"
        >
          <Icon name="close" />
        </button>
      </header>

      {drawer.kind === "code" && (
        <div
          aria-label="Code workspace"
          className="workspace-panel-tabs"
          role="tablist"
        >
          {CODE_TABS.map(({ id, label }, index) => (
            <button
              aria-controls={`${codeTabGroup}-${id}-panel`}
              aria-selected={id === codeTab}
              id={`${codeTabGroup}-${id}-tab`}
              key={id}
              onClick={() => selectCodeTab(id)}
              onKeyDown={(event) => {
                const nextIndex =
                  event.key === "ArrowLeft"
                    ? (index + CODE_TABS.length - 1) % CODE_TABS.length
                    : event.key === "ArrowRight"
                      ? (index + 1) % CODE_TABS.length
                      : event.key === "Home"
                        ? 0
                        : event.key === "End"
                          ? CODE_TABS.length - 1
                          : undefined;
                if (nextIndex === undefined) return;
                event.preventDefault();
                const next = CODE_TABS[nextIndex]!.id;
                selectCodeTab(next);
                document.getElementById(`${codeTabGroup}-${next}-tab`)?.focus();
              }}
              role="tab"
              tabIndex={id === codeTab ? 0 : -1}
              type="button"
            >
              {label}
              {id === "diff" && codeParsedDiff?.length
                ? ` (${codeParsedDiff.length})`
                : ""}
            </button>
          ))}
        </div>
      )}
      <div
        className="split-pane__body"
        data-browser={
          drawer.kind === "browser" ||
          (drawer.kind === "code" && codeTab === "browser")
        }
      >
        {drawer.kind === "browser" && (
          <BrowserPane onAddReference={onAddReviewNote} />
        )}
        {drawer.kind === "work_studio" &&
          (() => {
            const payload = (drawer.payload ?? {}) as {
              readonly projectId?: string;
              readonly projectName?: string;
              readonly sourceFileId?: string;
            };
            return (
              <WorkStudioPanel
                {...(payload.sourceFileId
                  ? { initialSourceFileId: payload.sourceFileId }
                  : {})}
                projectId={payload.projectId ?? "general"}
                projectName={payload.projectName ?? "Project"}
              />
            );
          })()}
        {drawer.kind === "artifact" &&
          (() => {
            const artifact = drawer.payload as RichArtifactRef | undefined;
            if (!artifact) {
              return (
                <p className="muted">Select a created file to preview it.</p>
              );
            }
            const displayName = formatArtifactDisplayFilename(
              artifact.title,
              artifact.format,
            );
            return (
              <>
                {artifact.previewDataUrl ? (
                  <img
                    alt={displayName}
                    className="split-pane__preview-img"
                    src={artifact.previewDataUrl}
                  />
                ) : (
                  <div className="empty-state">
                    <Icon name="file" />
                    <p>
                      {artifact.format.toUpperCase()} document ready to save or
                      open.
                    </p>
                  </div>
                )}
                <div>
                  <strong>{displayName}</strong>
                  <p className="muted" style={{ margin: "4px 0 0" }}>
                    {artifact.format.toUpperCase()}
                    {artifact.sizeBytes !== undefined
                      ? ` · ${formatBytes(artifact.sizeBytes)}`
                      : ""}
                  </p>
                </div>
                <div className="artifact-card__actions">
                  {onArtifactAction && (
                    <>
                      <button
                        className="primary-button"
                        onClick={() => onArtifactAction("open", artifact)}
                        type="button"
                      >
                        Save &amp; open
                      </button>
                      <button
                        className="secondary-button"
                        onClick={() => onArtifactAction("save", artifact)}
                        type="button"
                      >
                        Save as
                      </button>
                    </>
                  )}
                  {onOpenWorkStudio &&
                    ["xlsx", "xls", "csv", "tsv"].includes(
                      artifact.format.toLowerCase(),
                    ) && (
                      <button
                        className="secondary-button"
                        data-testid="artifact-open-work-studio"
                        onClick={() => onOpenWorkStudio(artifact)}
                        type="button"
                      >
                        Open in Work Studio
                      </button>
                    )}
                  {onReviseArtifact && (
                    <button
                      className="secondary-button"
                      onClick={() => onReviseArtifact(artifact)}
                      type="button"
                    >
                      Revise in chat
                    </button>
                  )}
                </div>
              </>
            );
          })()}

        {drawer.kind === "sources" &&
          (() => {
            const payload = drawer.payload as
              { readonly citations?: readonly RichCitation[] } | undefined;
            const scopedCitations = Array.isArray(payload?.citations)
              ? payload.citations
              : citations;
            if (scopedCitations.length === 0) {
              return (
                <div className="empty-state">
                  <Icon name="book" />
                  <p>No sources cited in this conversation yet.</p>
                </div>
              );
            }
            const fileById = new Map(projectFiles.map((f) => [f.fileId, f]));
            return scopedCitations.map((cite, idx) => {
              const cid = cite.id ?? `cite-${idx + 1}`;
              const selected =
                drawer.selectedId === cid ||
                drawer.selectedId === String(idx + 1) ||
                drawer.selectedId === `cite-${idx + 1}`;
              const isWeb = /^https?:\/\//iu.test(cite.locator);
              const fileMatch = /^workspace-file:\/\/([^#?/]+)/iu.exec(
                cite.locator,
              );
              const workspaceFileId = fileMatch?.[1];
              const currentFile = workspaceFileId
                ? fileById.get(workspaceFileId)
                : undefined;
              const revMatch = /\.r([1-9][0-9]*)$/u.exec(cite.versionId ?? "");
              const citedRevision = revMatch ? Number(revMatch[1]) : undefined;
              const isStale = Boolean(
                currentFile &&
                (currentFile.status === "deleted" ||
                  (cite.checksum &&
                    currentFile.checksum &&
                    cite.checksum !== currentFile.checksum) ||
                  (citedRevision !== undefined &&
                    currentFile.revision !== undefined &&
                    citedRevision !== currentFile.revision)),
              );
              return (
                <article
                  className={
                    selected
                      ? "source-item source-item--selected"
                      : "source-item"
                  }
                  data-selected={selected ? "true" : "false"}
                  key={`${cid}-${idx}`}
                >
                  <div
                    style={{
                      display: "flex",
                      justifyContent: "space-between",
                      gap: "8px",
                    }}
                  >
                    <span className="source-item__title">
                      [{idx + 1}] {citationTitleLabel(cite)}
                    </span>
                    <span className="pill">{cite.classification}</span>
                  </div>
                  {isStale && (
                    <span
                      className="pill pill--warning"
                      data-testid="source-stale-badge"
                    >
                      File updated since cited
                    </span>
                  )}
                  <span className="source-item__locator">{cite.locator}</span>
                  {cite.snippet && <p className="muted">{cite.snippet}</p>}
                  {isWeb && onOpenLink && (
                    <div>
                      <button
                        className="text-button"
                        onClick={() => onOpenLink(cite.locator)}
                        type="button"
                      >
                        Open link
                      </button>
                    </div>
                  )}
                  {workspaceFileId && onOpenFileLocator && (
                    <div>
                      <button
                        className="text-button"
                        data-testid="source-open-file"
                        onClick={() => onOpenFileLocator(cite.locator)}
                        type="button"
                      >
                        Open source
                      </button>
                    </div>
                  )}
                </article>
              );
            });
          })()}

        {drawer.kind === "code" &&
          (() => {
            const hasParsed = Boolean(
              !worktreeReview && codeParsedDiff && codeParsedDiff.length > 0,
            );
            const text = (
              typeof drawer.payload === "string"
                ? drawer.payload
                : (codeDiff ?? "")
            ).trim();
            const diffSection = hasParsed ? (
              <CodeDiffViewer
                busy={codeBusy}
                files={codeParsedDiff!}
                onAddReviewNote={onAddReviewNote}
                onRevertFile={(filePath) => onRevertCodeFile?.(filePath)}
                onRevertHunk={(filePath, hunkIndex) =>
                  onRevertCodeHunk?.(filePath, hunkIndex)
                }
              />
            ) : text ? (
              <pre aria-label="Changes preview" className="code-diff-pre">
                <code>
                  {tokenizeCode(text, "diff").map((tok, idx) => (
                    <span className={`syn-${tok.type}`} key={idx}>
                      {tok.value}
                    </span>
                  ))}
                </code>
              </pre>
            ) : (
              <div className="empty-state">
                <Icon name="code" />
                <p>No code changes to preview.</p>
              </div>
            );
            return (
              <div className="split-pane__code">
                {CODE_TABS.map(({ id }) => (
                  <div
                    aria-labelledby={`${codeTabGroup}-${id}-tab`}
                    hidden={codeTab !== id}
                    id={`${codeTabGroup}-${id}-panel`}
                    key={id}
                    role="tabpanel"
                    tabIndex={0}
                  >
                    {id === "diff" && diffSection}
                    {id === "tests" && (
                      <WorkspaceChecks messages={codeMessages} />
                    )}
                    {id === "browser" && codeTab === id && (
                      <BrowserPane onAddReference={onAddReviewNote} />
                    )}
                    {id === "terminal" && (
                      <WorkspaceTerminal
                        visible={codeTab === id}
                        key={activeCodeWorkspace?.id ?? "no-workspace"}
                        workspace={activeCodeWorkspace}
                        running={codeShellRunning}
                        output={codeTerminalTail ?? ""}
                        onRunningChange={onShellRunningChange}
                      />
                    )}
                  </div>
                ))}
              </div>
            );
          })()}

        {drawer.kind === "decisions" && (
          <>
            {onSaveDecision && (
              <form
                className="limits-form"
                onSubmit={(e) => void submitDecision(e)}
              >
                <label>
                  Title
                  <input
                    onChange={(event) => setTitle(event.target.value)}
                    placeholder="e.g. Use Postgres for reporting"
                    required
                    value={title}
                  />
                </label>
                <label>
                  Decision
                  <input
                    onChange={(event) => setDecision(event.target.value)}
                    placeholder="What was decided"
                    required
                    value={decision}
                  />
                </label>
                <label>
                  Why (optional)
                  <textarea
                    onChange={(event) => setRationale(event.target.value)}
                    rows={2}
                    value={rationale}
                  />
                </label>
                <button
                  className="primary-button"
                  disabled={!title.trim() || !decision.trim()}
                  type="submit"
                >
                  Save decision
                </button>
              </form>
            )}
            {decisions.length === 0 ? (
              <p className="muted">
                No decisions recorded for this project yet.
              </p>
            ) : (
              <ul className="item-list">
                {decisions.map((item) => {
                  const isEditing = editingDecisionId === item.id;
                  return (
                    <li className="item-row" key={item.id}>
                      {isEditing ? (
                        <form
                          className="limits-form decision-edit-form"
                          onSubmit={(event) => {
                            event.preventDefault();
                            if (
                              !onUpdateDecision ||
                              !editTitle.trim() ||
                              !editDecision.trim()
                            ) {
                              return;
                            }
                            setSavingEdit(true);
                            void Promise.resolve(
                              onUpdateDecision({
                                id: item.id,
                                projectId: item.projectId,
                                status: item.status,
                                title: editTitle.trim(),
                                decision: editDecision.trim(),
                                rationale: editRationale.trim(),
                              }),
                            )
                              .then(() => setEditingDecisionId(null))
                              .finally(() => setSavingEdit(false));
                          }}
                        >
                          <label>
                            Title
                            <input
                              aria-label="Edit decision title"
                              onChange={(event) =>
                                setEditTitle(event.target.value)
                              }
                              required
                              value={editTitle}
                            />
                          </label>
                          <label>
                            Decision
                            <input
                              aria-label="Edit decision summary"
                              onChange={(event) =>
                                setEditDecision(event.target.value)
                              }
                              required
                              value={editDecision}
                            />
                          </label>
                          <label>
                            Why (optional)
                            <textarea
                              aria-label="Edit decision rationale"
                              onChange={(event) =>
                                setEditRationale(event.target.value)
                              }
                              rows={2}
                              value={editRationale}
                            />
                          </label>
                          <div className="decision-edit-form__actions">
                            <button
                              className="primary-button"
                              disabled={
                                savingEdit ||
                                !editTitle.trim() ||
                                !editDecision.trim()
                              }
                              type="submit"
                            >
                              {savingEdit ? "Saving…" : "Save"}
                            </button>
                            <button
                              className="text-button"
                              disabled={savingEdit}
                              onClick={() => setEditingDecisionId(null)}
                              type="button"
                            >
                              Cancel
                            </button>
                          </div>
                        </form>
                      ) : (
                        <>
                          <div className="item-row__main">
                            <strong>{item.title}</strong>
                            <span>{item.decision}</span>
                            {item.rationale && (
                              <span className="muted">{item.rationale}</span>
                            )}
                          </div>
                          <div className="item-row__actions">
                            {onUpdateDecision && (
                              <button
                                aria-label={`Edit ${item.title}`}
                                className="text-button"
                                onClick={() => {
                                  setEditingDecisionId(item.id);
                                  setEditTitle(item.title);
                                  setEditDecision(item.decision);
                                  setEditRationale(item.rationale);
                                }}
                                type="button"
                              >
                                Edit
                              </button>
                            )}
                            {onDeleteDecision && (
                              <button
                                aria-label={`Delete ${item.title}`}
                                className="icon-button icon-button--sm danger-button"
                                onClick={() => void onDeleteDecision(item.id)}
                                type="button"
                              >
                                <Icon name="trash" />
                              </button>
                            )}
                          </div>
                        </>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
          </>
        )}
      </div>

      {drawer.kind === "code" && !worktreeReview && (
        <SplitPaneCodeFooter
          actionMessage={codeActionMessage}
          activeWorkspace={activeCodeWorkspace}
          additions={codeAdditions}
          branch={codeBranch}
          busy={codeBusy}
          changedFilesCount={codeParsedDiff?.length ?? 0}
          deletions={codeDeletions}
          hasRemote={codeHasRemote}
          onCommit={onCodeCommit}
          onExportApply={onCodeExportApply}
          onExportPreview={onCodeExportPreview}
          onOpenInCode={onOpenInCode}
          onPush={onCodePush}
        />
      )}
    </aside>
  );
}

function WorkspaceTerminal({
  visible,
  workspace,
  running,
  output,
  onRunningChange,
}: {
  readonly visible: boolean;
  readonly workspace?: CodeWorkspaceView | null;
  readonly running: boolean;
  readonly output: string;
  readonly onRunningChange?: (workspaceId: string, running: boolean) => void;
}) {
  const [command, setCommand] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const outputRef = useRef<HTMLPreElement>(null);
  const code = window.teyrin?.code;
  const workspaceId = workspace?.id;
  const start = code?.terminalStart;
  const stop = code?.terminalStop;
  const write = code?.terminalWrite;

  useEffect(() => {
    if (visible && outputRef.current) {
      outputRef.current.scrollTop = outputRef.current.scrollHeight;
    }
  }, [output, visible]);

  async function run(action: () => Promise<unknown>) {
    setBusy(true);
    setError("");
    try {
      await action();
    } catch (failure) {
      setError(errorMessage(failure, "Terminal action failed."));
    } finally {
      setBusy(false);
    }
  }

  const runsOnHost =
    Boolean(workspace) &&
    workspace!.mode !== "sandbox" &&
    workspace!.execution !== "sandbox";

  return (
    <section aria-label="Workspace terminal" className="split-pane__terminal">
      {!workspaceId && (
        <p className="muted">Link a folder in chat to use the terminal.</p>
      )}
      {workspace && workspace.mode !== "sandbox" && code?.setExecution && (
        <div className="field-row">
          <span className="muted">
            Agent commands use {runsOnHost ? "this computer" : "the sandbox"}.
          </span>
          <button
            className="text-button"
            disabled={busy}
            type="button"
            onClick={() =>
              void run(() =>
                code.setExecution!(
                  workspace.id,
                  runsOnHost ? "sandbox" : "host",
                ),
              )
            }
          >
            {runsOnHost ? "Use sandbox" : "Run on this computer"}
          </button>
        </div>
      )}
      <pre
        aria-label="Terminal output"
        className="code-terminal-output split-pane__terminal-pre"
        ref={outputRef}
      >
        <code>
          {output ||
            "Terminal output will appear here when commands run in this folder."}
        </code>
      </pre>
      {workspaceId && start && stop && write && (
        <>
          <div className="field-row">
            {running ? (
              <>
                <button
                  className="secondary-button"
                  disabled={busy}
                  onClick={() => void run(() => write(workspaceId, "\x03"))}
                  type="button"
                >
                  Ctrl+C
                </button>
                <button
                  className="secondary-button"
                  disabled={busy}
                  onClick={() =>
                    void run(async () => {
                      await stop(workspaceId);
                      onRunningChange?.(workspaceId, false);
                    })
                  }
                  type="button"
                >
                  Stop shell
                </button>
              </>
            ) : (
              <button
                className="secondary-button"
                disabled={busy}
                onClick={() =>
                  void run(async () => {
                    const shell = await start(workspaceId);
                    onRunningChange?.(workspaceId, shell.running);
                  })
                }
                type="button"
              >
                Start sandbox shell
              </button>
            )}
          </div>
          {running && (
            <form
              className="code-terminal-input-row"
              onSubmit={(event) => {
                event.preventDefault();
                if (busy) return;
                void run(async () => {
                  await write(workspaceId, `${command}\n`);
                  setCommand("");
                });
              }}
            >
              <input
                aria-label="Terminal command"
                className="code-terminal-input"
                disabled={busy}
                onChange={(event) => setCommand(event.target.value)}
                placeholder="Type a command…"
                value={command}
              />
              <button className="primary-button" disabled={busy} type="submit">
                Run command
              </button>
            </form>
          )}
        </>
      )}
      {error && (
        <p className="status-banner" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}

function WorkspaceChecks({
  messages,
}: {
  readonly messages: readonly RichChatMessage[];
}) {
  const runs = messages
    .flatMap((message) => {
      const checks = message.orchestration?.checks ?? [];
      const tests = (message.toolSteps ?? []).filter(
        (step) => step.name === "code.test",
      );
      return checks.length || tests.length || message.verificationReason
        ? [{ message, checks, tests }]
        : [];
    })
    .slice(-10)
    .reverse();

  if (!runs.length) {
    return (
      <div className="empty-state">
        <Icon name="check" />
        <p>
          Test and verifier results will appear here as they run in this chat.
        </p>
      </div>
    );
  }

  return (
    <div className="workspace-checks">
      {runs.map(({ message, checks, tests }, index) => (
        <section className="workspace-checks__run" key={message.id}>
          <h3>
            {index === 0
              ? "Latest checks"
              : formatRegionalDateTime(new Date(message.createdAt))}
          </h3>
          {message.verificationReason && (
            <p className="muted">{message.verificationReason}</p>
          )}
          <ul>
            {checks.map((check, checkIndex) => (
              <li key={`${check.name}-${checkIndex}`}>
                <div>
                  <strong>{check.name}</strong>
                  <span data-state={check.passed ? "pass" : "fail"}>
                    {check.passed ? "Passed" : "Failed"}
                  </span>
                </div>
                {check.summary && <p>{check.summary}</p>}
              </li>
            ))}
            {tests.map((test) => {
              const output = stripAnsi(test.outputPreview ?? "");
              const failed =
                test.status === "failed" ||
                /^(?:The tests failed|The tests were stopped|No test command was found)/im.test(
                  output,
                );
              const passed =
                test.status === "completed" &&
                !failed &&
                /^The tests passed\b/im.test(output);
              const status = failed
                ? "Failed"
                : passed
                  ? "Passed"
                  : test.status === "denied"
                    ? "Declined"
                    : test.status === "completed"
                      ? "Completed"
                      : "Running";
              return (
                <li key={test.id}>
                  <div>
                    <strong>
                      {typeof test.args?.["command"] === "string"
                        ? test.args["command"]
                        : test.label}
                    </strong>
                    <span
                      data-state={failed ? "fail" : passed ? "pass" : "pending"}
                    >
                      {status}
                    </span>
                  </div>
                  {output && <pre>{output}</pre>}
                </li>
              );
            })}
          </ul>
        </section>
      ))}
    </div>
  );
}
