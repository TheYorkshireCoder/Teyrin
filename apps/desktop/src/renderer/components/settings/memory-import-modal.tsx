import { useRef, useState } from "react";
import type { ChangeEvent } from "react";

import { Dialog, Icon } from "../../components";
import { errorMessage } from "../../types/app";
import {
  buildMigrationExportPrompt,
  CLASSIFICATION_LABELS,
  CORE_CATEGORIES,
  EXTERNAL_SOURCE_LABELS,
  EXTERNAL_SOURCE_PILLS,
  IMPORT_MAX_FILE_BYTES,
  type ActiveProjectSummary,
  type ExternalMemoryApiExtension,
  type ExternalMemoryPreviewItem,
  type ExternalMemoryPreviewResult,
  type ExternalMemorySourceOption,
  type MemoryCategoryValue,
  type MemoryScopeValue,
} from "./memory-types";

export interface MemoryImportModalProps {
  readonly activeProject: ActiveProjectSummary | null;
  readonly api:
    NonNullable<NonNullable<Window["teyrin"]>["memory"]> | undefined;
  readonly busy: boolean;
  readonly onBusyChange: (busy: boolean) => void;
  readonly onClose: () => void;
  readonly onImported: (
    refreshedState: FounderMemoryStateView,
    statusMessage: string,
  ) => void;
}

export function MemoryImportModal({
  activeProject,
  api,
  busy,
  onBusyChange,
  onClose,
  onImported,
}: MemoryImportModalProps) {
  const [importMarkdownDraft, setImportMarkdownDraft] = useState("");
  const [importSource, setImportSource] =
    useState<ExternalMemorySourceOption>("auto");
  const [importScope, setImportScope] =
    useState<MemoryScopeValue>("user_private");
  const [copiedMigrationPrompt, setCopiedMigrationPrompt] = useState(false);
  const [importError, setImportError] = useState<string | null>(null);
  const [importPreview, setImportPreview] =
    useState<ExternalMemoryPreviewResult | null>(null);
  const [previewItems, setPreviewItems] = useState<
    readonly ExternalMemoryPreviewItem[]
  >([]);
  const [selectedPreviewIds, setSelectedPreviewIds] = useState<
    Readonly<Record<string, boolean>>
  >({});
  const fileInputRef = useRef<HTMLInputElement>(null);

  function handleCopyMigrationPrompt() {
    if (typeof navigator !== "undefined" && navigator.clipboard) {
      void navigator.clipboard.writeText(
        buildMigrationExportPrompt(importSource),
      );
      setCopiedMigrationPrompt(true);
      globalThis.setTimeout(() => setCopiedMigrationPrompt(false), 1800);
    }
  }

  function handleImportFileSelected(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    if (!file) return;
    if (file.size > IMPORT_MAX_FILE_BYTES) {
      setImportError(
        "File is larger than 5 MB. Please upload a smaller export file or paste a portion of it.",
      );
      event.target.value = "";
      return;
    }
    setImportError(null);
    void file
      .text()
      .then((content) => {
        setImportMarkdownDraft(content);
      })
      .catch(() => setImportError("Could not read selected file."));
    event.target.value = "";
  }

  async function handlePreviewImport() {
    const rawText = importMarkdownDraft.trim();
    if (!rawText || !api) return;
    const externalApi = api as unknown as ExternalMemoryApiExtension;
    onBusyChange(true);
    setImportError(null);
    try {
      if (typeof externalApi.previewExternalImport === "function") {
        const preview = await externalApi.previewExternalImport({
          rawText,
          source: importSource,
          defaultScope: importScope,
        });
        setImportPreview(preview);
        setPreviewItems(preview.items);
        const nextSelected: Record<string, boolean> = {};
        for (const item of preview.items) {
          nextSelected[item.id] = true;
        }
        setSelectedPreviewIds(nextSelected);
        if (preview.items.length === 0) {
          setImportError(
            preview.skippedSuspicious > 0
              ? `No safe memories found (${preview.skippedSuspicious} suspicious ${preview.skippedSuspicious === 1 ? "item was" : "items were"} filtered out).`
              : "No memories could be extracted from that text. Try pasting bullet points or uploading an export file.",
          );
        }
      } else {
        // Graceful fallback when the external import IPC is not wired yet.
        const result = await api.importMarkdown({ markdown: rawText });
        const refreshed = await api.getState();
        const skippedSuffix =
          result.skipped > 0 ? `, skipped ${result.skipped}` : "";
        onImported(
          refreshed,
          `Imported ${result.imported}, updated ${result.updated}${skippedSuffix}.`,
        );
      }
    } catch (error) {
      setImportError(
        errorMessage(error, "Could not preview memories from this input."),
      );
    } finally {
      onBusyChange(false);
    }
  }

  async function handleCommitExternalImport() {
    if (!api) return;
    const externalApi = api as unknown as ExternalMemoryApiExtension;
    const chosen = previewItems.filter((item) => selectedPreviewIds[item.id]);
    if (chosen.length === 0) return;
    onBusyChange(true);
    setImportError(null);
    try {
      if (typeof externalApi.commitExternalImport === "function") {
        const result = await externalApi.commitExternalImport({
          items: chosen,
          ...(importScope === "workspace_private" && activeProject
            ? { projectId: activeProject.id }
            : {}),
        });
        const refreshed = await api.getState();
        const skippedSuffix =
          result.skipped > 0 ? `, skipped ${result.skipped}` : "";
        onImported(
          refreshed,
          `Imported ${result.imported}, updated ${result.updated}${skippedSuffix}.`,
        );
      } else {
        const fallbackMarkdown = chosen
          .map((item) => {
            const pinPrefix = item.pinned ? "[pinned] " : "";
            return `- ${pinPrefix}(${item.category}) ${item.text}`;
          })
          .join("\n");
        const result = await api.importMarkdown({ markdown: fallbackMarkdown });
        const refreshed = await api.getState();
        const skippedSuffix =
          result.skipped > 0 ? `, skipped ${result.skipped}` : "";
        onImported(
          refreshed,
          `Imported ${result.imported}, updated ${result.updated}${skippedSuffix}.`,
        );
      }
    } catch (error) {
      setImportError(
        errorMessage(error, "Could not import selected memories."),
      );
    } finally {
      onBusyChange(false);
    }
  }

  function handleUpdatePreviewCategory(
    id: string,
    category: MemoryCategoryValue,
  ) {
    setPreviewItems((prev) =>
      prev.map((item) => (item.id === id ? { ...item, category } : item)),
    );
  }

  function handleToggleSelectAllPreview(selectAll: boolean) {
    const next: Record<string, boolean> = {};
    for (const item of previewItems) {
      next[item.id] = selectAll;
    }
    setSelectedPreviewIds(next);
  }

  const selectedCount = previewItems.filter(
    (item) => selectedPreviewIds[item.id],
  ).length;
  const allSelected =
    previewItems.length > 0 && selectedCount === previewItems.length;

  return (
    <Dialog
      ariaLabel="Import memories from other AIs"
      className="memory-modal"
      onClose={onClose}
    >
      <div className="memory-modal__head">
        <div>
          <h2>Import memories &amp; preferences from another AI</h2>
          <p className="route-copy">
            {importPreview
              ? "Review extracted memories and preferences before saving them to Teyrin."
              : "Bring over your saved memories and preferences from ChatGPT, Claude, Gemini, Perplexity, or local Markdown and JSON files."}
          </p>
        </div>
        <button
          aria-label="Close import dialog"
          className="icon-button"
          onClick={onClose}
          type="button"
        >
          <Icon name="close" />
        </button>
      </div>

      {!importPreview ? (
        <>
          <div className="memory-modal__body">
            {/* Source selector pills */}
            <div
              aria-label="Memory source"
              role="group"
              style={{
                display: "flex",
                flexWrap: "wrap",
                gap: "6px",
              }}
            >
              {EXTERNAL_SOURCE_PILLS.map((pill) => {
                const active = importSource === pill.value;
                return (
                  <button
                    aria-pressed={active}
                    className={
                      active
                        ? "secondary-button memory-compact-btn"
                        : "text-button memory-compact-btn"
                    }
                    key={pill.value}
                    onClick={() => setImportSource(pill.value)}
                    style={{
                      borderRadius: "var(--teyrin-radius-pill)",
                      border: active
                        ? "var(--teyrin-border-width) solid var(--teyrin-accent-border)"
                        : "var(--teyrin-border-width) solid var(--teyrin-border)",
                      background: active
                        ? "var(--teyrin-accent-soft)"
                        : "var(--teyrin-surface)",
                      color: active
                        ? "var(--teyrin-accent)"
                        : "var(--teyrin-ink)",
                    }}
                    type="button"
                  >
                    {pill.label}
                  </button>
                );
              })}
            </div>

            {/* 1-click Copy export prompt helper */}
            <div
              style={{
                display: "flex",
                flexWrap: "wrap",
                alignItems: "center",
                justifyContent: "space-between",
                gap: "8px",
                padding: "10px 12px",
                borderRadius: "var(--teyrin-radius-sm)",
                border: "var(--teyrin-border-width) solid var(--teyrin-border)",
                background: "var(--teyrin-surface-sunken)",
              }}
            >
              <span
                className="muted memory-modal__hint"
                style={{ flex: "1 1 260px" }}
              >
                Paste this prompt into ChatGPT/Claude/Gemini, then paste its
                reply below — or upload an exported <code>.json</code>,{" "}
                <code>.md</code>, or <code>.txt</code> file.
              </span>
              <button
                className="secondary-button memory-compact-btn"
                onClick={handleCopyMigrationPrompt}
                type="button"
              >
                <Icon
                  className="memory-inline-icon"
                  name={copiedMigrationPrompt ? "check" : "copy"}
                />
                <span>
                  {copiedMigrationPrompt
                    ? "Copied export prompt"
                    : "Copy export prompt"}
                </span>
              </button>
            </div>

            {/* File upload + scope selector row */}
            <div
              className="memory-modal__upload-row"
              style={{ justifyContent: "space-between" }}
            >
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: "8px",
                  flexWrap: "wrap",
                }}
              >
                <input
                  accept=".json,.md,.markdown,.txt,application/json,text/markdown,text/plain"
                  className="sr-only"
                  onChange={handleImportFileSelected}
                  ref={fileInputRef}
                  type="file"
                />
                <button
                  className="secondary-button memory-compact-btn"
                  onClick={() => fileInputRef.current?.click()}
                  type="button"
                >
                  <Icon className="memory-inline-icon" name="file" />
                  <span>Upload .json / .md / .txt</span>
                </button>
              </div>

              <label
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: "6px",
                  fontSize: "var(--teyrin-text-xs)",
                  color: "var(--teyrin-muted)",
                }}
              >
                <span>Save to</span>
                <select
                  aria-label="Import memory scope"
                  className="memory-select"
                  onChange={(event) =>
                    setImportScope(event.target.value as MemoryScopeValue)
                  }
                  value={importScope}
                >
                  <option value="user_private">Global memory</option>
                  {activeProject && (
                    <option value="workspace_private">
                      Project memory ({activeProject.name})
                    </option>
                  )}
                </select>
              </label>
            </div>

            <textarea
              aria-label="Memories to import"
              className="memory-modal__textarea"
              data-autofocus="true"
              onChange={(event) => {
                setImportMarkdownDraft(event.target.value);
                if (importError) setImportError(null);
              }}
              placeholder={
                "Paste ChatGPT Manage Memory text, Claude memories.json, Gemini Saved Info, CLAUDE.md, or Markdown bullet points..."
              }
              value={importMarkdownDraft}
            />

            {importError && (
              <p
                role="alert"
                style={{
                  margin: 0,
                  fontSize: "var(--teyrin-text-xs)",
                  color: "var(--teyrin-danger)",
                }}
              >
                {importError}
              </p>
            )}
          </div>
          <div className="memory-modal__foot">
            <button
              className="primary-button"
              disabled={busy || !importMarkdownDraft.trim()}
              onClick={() => void handlePreviewImport()}
              type="button"
            >
              {busy ? "Analysing…" : "Preview memories"}
            </button>
            <button
              className="text-button"
              disabled={busy}
              onClick={onClose}
              type="button"
            >
              Cancel
            </button>
          </div>
        </>
      ) : (
        <>
          <div className="memory-modal__body">
            <div
              style={{
                display: "flex",
                flexWrap: "wrap",
                alignItems: "center",
                justifyContent: "space-between",
                gap: "8px",
              }}
            >
              <div
                style={{
                  display: "flex",
                  flexWrap: "wrap",
                  alignItems: "center",
                  gap: "6px",
                }}
              >
                <span className="pill pill--accent">
                  Detected:{" "}
                  {EXTERNAL_SOURCE_LABELS[importPreview.detectedSource]}
                </span>
                <span className="pill">
                  {previewItems.length}{" "}
                  {previewItems.length === 1 ? "memory" : "memories"}
                </span>
                {importPreview.skippedDuplicates > 0 && (
                  <span className="pill">
                    {importPreview.skippedDuplicates}{" "}
                    {importPreview.skippedDuplicates === 1
                      ? "duplicate"
                      : "duplicates"}{" "}
                    skipped
                  </span>
                )}
                {importPreview.skippedSuspicious > 0 && (
                  <span className="pill pill--warning">
                    {importPreview.skippedSuspicious} suspicious filtered
                  </span>
                )}
              </div>
              {previewItems.length > 0 && (
                <button
                  className="text-button memory-compact-btn"
                  onClick={() => handleToggleSelectAllPreview(!allSelected)}
                  type="button"
                >
                  {allSelected ? "Deselect all" : "Select all"}
                </button>
              )}
            </div>

            {previewItems.length > 0 ? (
              <ul
                style={{
                  listStyle: "none",
                  margin: 0,
                  padding: 0,
                  display: "flex",
                  flexDirection: "column",
                  gap: "8px",
                  maxHeight: "44vh",
                  overflowY: "auto",
                }}
              >
                {previewItems.map((item) => {
                  const checked = Boolean(selectedPreviewIds[item.id]);
                  const privacyPillClass =
                    item.classification === "restricted"
                      ? "pill pill--danger"
                      : item.classification === "confidential"
                        ? "pill pill--warning"
                        : "pill";
                  return (
                    <li
                      key={item.id}
                      style={{
                        display: "flex",
                        alignItems: "flex-start",
                        gap: "10px",
                        padding: "10px 12px",
                        borderRadius: "var(--teyrin-radius-sm)",
                        border:
                          "var(--teyrin-border-width) solid var(--teyrin-border)",
                        background: checked
                          ? "var(--teyrin-surface)"
                          : "var(--teyrin-surface-sunken)",
                      }}
                    >
                      <input
                        aria-label={`Select memory: ${item.text.slice(0, 40)}`}
                        checked={checked}
                        onChange={(event) =>
                          setSelectedPreviewIds((prev) => ({
                            ...prev,
                            [item.id]: event.target.checked,
                          }))
                        }
                        style={{ marginTop: "3px" }}
                        type="checkbox"
                      />
                      <div
                        style={{
                          flex: 1,
                          minWidth: 0,
                          display: "flex",
                          flexDirection: "column",
                          gap: "6px",
                        }}
                      >
                        <span
                          style={{
                            fontSize: "var(--teyrin-text-sm)",
                            color: "var(--teyrin-ink)",
                            lineHeight: "var(--teyrin-leading-snug)",
                            wordBreak: "break-word",
                          }}
                        >
                          {item.text}
                        </span>
                        <div
                          style={{
                            display: "flex",
                            flexWrap: "wrap",
                            alignItems: "center",
                            gap: "8px",
                          }}
                        >
                          <select
                            aria-label="Memory category"
                            className="memory-select"
                            onChange={(event) =>
                              handleUpdatePreviewCategory(
                                item.id,
                                event.target.value as MemoryCategoryValue,
                              )
                            }
                            value={item.category}
                          >
                            {CORE_CATEGORIES.map((cat) => (
                              <option key={cat.value} value={cat.value}>
                                {cat.label}
                              </option>
                            ))}
                          </select>
                          <span className={privacyPillClass}>
                            {CLASSIFICATION_LABELS[item.classification]}
                          </span>
                          {item.pinned && (
                            <span className="pill pill--accent">Pinned</span>
                          )}
                        </div>
                      </div>
                    </li>
                  );
                })}
              </ul>
            ) : null}

            {importError && (
              <p
                role="alert"
                style={{
                  margin: 0,
                  fontSize: "var(--teyrin-text-xs)",
                  color: "var(--teyrin-danger)",
                }}
              >
                {importError}
              </p>
            )}
          </div>
          <div className="memory-modal__foot">
            <button
              className="primary-button"
              disabled={busy || selectedCount === 0}
              onClick={() => void handleCommitExternalImport()}
              type="button"
            >
              {busy
                ? "Importing…"
                : `Import ${selectedCount} ${selectedCount === 1 ? "memory" : "memories"}`}
            </button>
            <button
              className="secondary-button"
              disabled={busy}
              onClick={() => {
                setImportPreview(null);
                setImportError(null);
              }}
              type="button"
            >
              Back
            </button>
            <button
              className="text-button"
              disabled={busy}
              onClick={onClose}
              type="button"
            >
              Cancel
            </button>
          </div>
        </>
      )}
    </Dialog>
  );
}
