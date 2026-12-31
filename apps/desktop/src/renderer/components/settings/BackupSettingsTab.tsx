import { useRef, useState } from "react";
import type { ChangeEvent, FormEvent } from "react";

import { CloudSyncCard } from "./CloudSyncCard";
import { SettingRow } from "./SettingRow";
import { Icon } from "../../components";
import { errorMessage, formatBytes } from "../../types/app";
import { readChatExportV1 } from "../../utils/chat-export-file";
import { SECURE_STORAGE } from "../../utils/platform-copy";
import {
  formatRegionalDate,
  useRegionalPreferences,
} from "../../utils/regional";

export interface ChatHistoryPreviewResult {
  readonly conversationCount: number;
  readonly dateRange?:
    | string
    | {
        readonly earliest?: string;
        readonly latest?: string;
      };
  readonly earliestDate?: string;
  readonly latestDate?: string;
  readonly messageCount: number;
  readonly sampleTitles?: readonly string[];
  readonly source?: string;
}

export interface ChatHistoryCommitResult {
  readonly conversationsImported?: number;
  readonly importedConversations?: number;
  readonly importedMessages?: number;
  readonly memoriesExtracted?: number;
  readonly messagesImported?: number;
  readonly skipped?: number;
}

export interface ChatHistoryBridge {
  readonly commit: (input: {
    readonly extractMemories: boolean;
    readonly fileName?: string;
    readonly rawJson: string;
  }) => Promise<ChatHistoryCommitResult>;
  readonly preview: (input: {
    readonly fileName?: string;
    readonly rawJson: string;
  }) => Promise<ChatHistoryPreviewResult>;
}

export interface VaultBackupInspectResult {
  readonly conversationCount?: number;
  readonly createdAt?: string;
  readonly memoryCount?: number;
  readonly projectCount?: number;
  /** Single-use, short-lived; lets Restore reuse the unlocked passphrase. */
  readonly restoreTicket?: string;
  readonly schemaVersion?: number | string;
  readonly sizeBytes?: number;
  readonly summary?: string;
}

export interface VaultBackupExportResult {
  readonly cancelled?: boolean;
  readonly dataBase64?: string;
  readonly fileName?: string;
  readonly filePath?: string;
  readonly sizeBytes?: number;
  readonly summary?: string;
}

export interface VaultBackupRestoreResult {
  readonly conversationsRestored?: number;
  readonly memoriesRestored?: number;
  readonly projectsRestored?: number;
  readonly summary?: string;
}

export interface VaultBackupBridge {
  // Passphrases are typed in Teyrin's secure key window, never here.
  readonly export: () => Promise<VaultBackupExportResult>;
  readonly inspect: (input: {
    readonly fileName?: string;
    readonly rawBase64?: string;
  }) => Promise<VaultBackupInspectResult>;
  readonly restore: (input: {
    readonly fileName?: string;
    readonly rawBase64?: string;
    readonly restoreTicket: string;
  }) => Promise<VaultBackupRestoreResult>;
}

function getChatHistoryBridge(): ChatHistoryBridge | undefined {
  const teyrin = window.teyrin as
    { readonly chatHistory?: ChatHistoryBridge } | undefined;
  return teyrin?.chatHistory;
}

function getVaultBackupBridge(): VaultBackupBridge | undefined {
  const teyrin = window.teyrin as
    { readonly vaultBackup?: VaultBackupBridge } | undefined;
  return teyrin?.vaultBackup;
}

function formatDateRange(preview: ChatHistoryPreviewResult): string | null {
  if (typeof preview.dateRange === "string" && preview.dateRange.trim()) {
    return preview.dateRange.trim();
  }
  const earliest =
    (typeof preview.dateRange === "object"
      ? preview.dateRange?.earliest
      : undefined) ?? preview.earliestDate;
  const latest =
    (typeof preview.dateRange === "object"
      ? preview.dateRange?.latest
      : undefined) ?? preview.latestDate;
  if (!earliest && !latest) return null;
  const fmt = (value?: string) => {
    if (!value) return "";
    const parsed = new Date(value);
    if (Number.isNaN(parsed.getTime())) return value;
    return formatRegionalDate(parsed, undefined, {
      day: "numeric",
      month: "short",
      year: "numeric",
    });
  };
  const start = fmt(earliest);
  const end = fmt(latest);
  if (start && end) return `${start} – ${end}`;
  return start || end || null;
}

function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  const chunkSize = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

const EXPORT_SOURCE_NAMES: Readonly<Record<string, string>> = {
  chatgpt: "ChatGPT",
  claude: "Claude",
};

export function BackupSettingsTab({
  onChatsImported,
  onOpenPlansTab,
}: {
  readonly onChatsImported?: (() => void) | undefined;
  readonly onOpenPlansTab?: () => void;
} = {}) {
  useRegionalPreferences();
  // Chat history import state
  const historyInputRef = useRef<HTMLInputElement>(null);
  const [historyFileName, setHistoryFileName] = useState<string | null>(null);
  const [historyFileSize, setHistoryFileSize] = useState<number | null>(null);
  const [historyRawJson, setHistoryRawJson] = useState<string | null>(null);
  const [historyPreview, setHistoryPreview] =
    useState<ChatHistoryPreviewResult | null>(null);
  const [historyLeftOut, setHistoryLeftOut] = useState(0);
  const [extractMemories, setExtractMemories] = useState(true);
  const [historyBusy, setHistoryBusy] = useState(false);
  const [historyStatus, setHistoryStatus] = useState<string | null>(null);
  const [historyError, setHistoryError] = useState<string | null>(null);

  // Encrypted backup export state
  const [exportBusy, setExportBusy] = useState(false);
  const [exportStatus, setExportStatus] = useState<string | null>(null);
  const [exportError, setExportError] = useState<string | null>(null);

  // Encrypted backup restore state
  const restoreInputRef = useRef<HTMLInputElement>(null);
  const [restoreFileName, setRestoreFileName] = useState<string | null>(null);
  const [restoreFileSize, setRestoreFileSize] = useState<number | null>(null);
  const [restoreRawBase64, setRestoreRawBase64] = useState<string | null>(null);
  const [restoreInspect, setRestoreInspect] =
    useState<VaultBackupInspectResult | null>(null);
  const [restoreConfirmOpen, setRestoreConfirmOpen] = useState(false);
  const [restoreBusy, setRestoreBusy] = useState(false);
  const [restoreStatus, setRestoreStatus] = useState<string | null>(null);
  const [restoreError, setRestoreError] = useState<string | null>(null);

  async function handleHistoryFiles(files: readonly File[]) {
    if (files.length === 0) return;
    const bridge = getChatHistoryBridge();
    if (!bridge?.preview) {
      setHistoryError(
        "Chats cannot be brought in from this version of Teyrin.",
      );
      return;
    }
    const fileName =
      files.length === 1 ? files[0]!.name : `${files.length} files`;
    setHistoryBusy(true);
    setHistoryError(null);
    setHistoryStatus(null);
    setHistoryPreview(null);
    setHistoryRawJson(null);
    setHistoryLeftOut(0);
    setHistoryFileName(fileName);
    setHistoryFileSize(files.reduce((sum, file) => sum + file.size, 0));
    try {
      const { leftOut, rawJson } = await readChatExportV1(files);
      const preview = await bridge.preview({ fileName, rawJson });
      if (preview.conversationCount === 0) {
        throw new Error(
          "No chats were found. Choose the export ChatGPT or Claude sent you.",
        );
      }
      setHistoryRawJson(rawJson);
      setHistoryLeftOut(leftOut);
      setHistoryPreview(preview);
    } catch (error) {
      setHistoryError(errorMessage(error, "This file could not be read."));
    } finally {
      setHistoryBusy(false);
    }
  }

  async function handleCommitHistory() {
    if (!historyRawJson) return;
    const bridge = getChatHistoryBridge();
    if (!bridge?.commit) {
      setHistoryError(
        "Chats cannot be brought in from this version of Teyrin.",
      );
      return;
    }
    setHistoryBusy(true);
    setHistoryError(null);
    setHistoryStatus(null);
    try {
      const result = await bridge.commit({
        extractMemories,
        ...(historyFileName ? { fileName: historyFileName } : {}),
        rawJson: historyRawJson,
      });
      const convCount =
        result.conversationsImported ??
        result.importedConversations ??
        historyPreview?.conversationCount ??
        0;
      const msgCount =
        result.messagesImported ??
        result.importedMessages ??
        historyPreview?.messageCount ??
        0;
      const memPart =
        typeof result.memoriesExtracted === "number" &&
        result.memoriesExtracted > 0
          ? ` and remembered ${result.memoriesExtracted} ${result.memoriesExtracted === 1 ? "thing" : "things"} from them`
          : "";
      const already = result.skipped ?? 0;
      const alreadyPart =
        already > 0
          ? ` ${already.toLocaleString()} ${already === 1 ? "was" : "were"} already here.`
          : "";
      setHistoryStatus(
        `Brought in ${convCount.toLocaleString()} ${convCount === 1 ? "chat" : "chats"} (${msgCount.toLocaleString()} messages)${memPart}.${alreadyPart}`,
      );
      onChatsImported?.();
      setHistoryPreview(null);
      setHistoryRawJson(null);
      setHistoryFileName(null);
      setHistoryFileSize(null);
    } catch (error) {
      setHistoryError(
        errorMessage(error, "Could not import conversations from this file."),
      );
    } finally {
      setHistoryBusy(false);
    }
  }

  async function handleExportBackup(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const bridge = getVaultBackupBridge();
    if (!bridge?.export) {
      setExportError(
        "Encrypted backup export is not enabled in this desktop build yet.",
      );
      return;
    }
    setExportBusy(true);
    setExportError(null);
    setExportStatus(null);
    try {
      const result = await bridge.export();
      if (result.cancelled) {
        setExportStatus("Backup export cancelled.");
        return;
      }
      if (result.dataBase64 && !result.filePath) {
        const binary = atob(result.dataBase64);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i += 1) {
          bytes[i] = binary.charCodeAt(i);
        }
        const blob = new Blob([bytes], { type: "application/octet-stream" });
        const url = URL.createObjectURL(blob);
        const link = document.createElement("a");
        link.href = url;
        link.download =
          result.fileName ??
          `teyrin-backup-${new Date().toISOString().slice(0, 10)}.teyrin-backup`;
        document.body.appendChild(link);
        link.click();
        link.remove();
        URL.revokeObjectURL(url);
      }
      const sizePart =
        typeof result.sizeBytes === "number"
          ? ` (${formatBytes(result.sizeBytes)})`
          : "";
      setExportStatus(
        result.summary ??
          (result.filePath
            ? `Encrypted backup saved to ${result.filePath}${sizePart}.`
            : `Encrypted backup downloaded${sizePart}.`),
      );
    } catch (error) {
      setExportError(errorMessage(error, "Could not create encrypted backup."));
    } finally {
      setExportBusy(false);
    }
  }

  function handleRestoreFileChange(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    if (!file) return;
    setRestoreError(null);
    setRestoreStatus(null);
    setRestoreInspect(null);
    setRestoreConfirmOpen(false);
    setRestoreFileName(file.name);
    setRestoreFileSize(file.size);
    void file
      .arrayBuffer()
      .then((buffer) => {
        setRestoreRawBase64(arrayBufferToBase64(buffer));
      })
      .catch(() => {
        setRestoreError("Could not read the selected backup file.");
      });
    event.target.value = "";
  }

  async function handleInspectBackup() {
    const bridge = getVaultBackupBridge();
    if (!bridge?.inspect) {
      setRestoreError(
        "Encrypted backup restore is not enabled in this desktop build yet.",
      );
      return;
    }
    setRestoreBusy(true);
    setRestoreError(null);
    setRestoreStatus(null);
    try {
      const info = await bridge.inspect({
        ...(restoreFileName ? { fileName: restoreFileName } : {}),
        ...(restoreRawBase64 ? { rawBase64: restoreRawBase64 } : {}),
      });
      setRestoreInspect(info);
    } catch (error) {
      setRestoreError(
        errorMessage(
          error,
          "Could not decrypt backup. Check your passphrase and file.",
        ),
      );
    } finally {
      setRestoreBusy(false);
    }
  }

  async function handleRestoreBackup() {
    const restoreTicket = restoreInspect?.restoreTicket;
    if (!restoreTicket) {
      setRestoreError("Unlock the backup first.");
      return;
    }
    const bridge = getVaultBackupBridge();
    if (!bridge?.restore) {
      setRestoreError(
        "Encrypted backup restore is not enabled in this desktop build yet.",
      );
      return;
    }
    setRestoreBusy(true);
    setRestoreError(null);
    setRestoreStatus(null);
    try {
      const result = await bridge.restore({
        ...(restoreFileName ? { fileName: restoreFileName } : {}),
        ...(restoreRawBase64 ? { rawBase64: restoreRawBase64 } : {}),
        restoreTicket,
      });
      setRestoreStatus(
        result.summary ??
          "Backup restored cleanly. Your conversations, projects, and memories are ready.",
      );
      setRestoreConfirmOpen(false);
      setRestoreInspect(null);
      setRestoreFileName(null);
      setRestoreFileSize(null);
      setRestoreRawBase64(null);
    } catch (error) {
      setRestoreError(
        errorMessage(
          error,
          "Could not restore backup. Verify your passphrase and try again.",
        ),
      );
    } finally {
      setRestoreBusy(false);
    }
  }

  const dateRangeLabel = historyPreview
    ? formatDateRange(historyPreview)
    : null;

  return (
    <div className="settings-stack backup-settings">
      {/* End-to-End Encrypted Cloud Sync & Backups */}
      <CloudSyncCard {...(onOpenPlansTab ? { onOpenPlansTab } : {})} />

      {/* Import Chat History (ChatGPT & Claude) */}
      <section
        aria-labelledby="chat-history-import-heading"
        className="state-card"
      >
        <SettingRow
          detail="Ask ChatGPT or Claude to export your data, then choose the zip they send you. It is read on this computer."
          heading
          id="chat-history-import-heading"
          title="Bring in chats from ChatGPT or Claude"
        />

        <input
          accept=".zip,.json,application/zip,application/json"
          aria-label="Choose a ChatGPT or Claude export"
          className="sr-only"
          multiple
          onChange={(event) => {
            const files = [...(event.target.files ?? [])];
            event.target.value = "";
            void handleHistoryFiles(files);
          }}
          ref={historyInputRef}
          type="file"
        />

        <div className="backup-upload-row">
          <button
            className="secondary-button"
            disabled={historyBusy}
            onClick={() => historyInputRef.current?.click()}
            type="button"
          >
            <Icon name="file" />
            <span>
              {historyFileName ? "Choose another file" : "Choose file"}
            </span>
          </button>

          {historyFileName && (
            <span className="backup-file-chip">
              <strong>{historyFileName}</strong>
              {historyFileSize !== null && (
                <span className="muted">· {formatBytes(historyFileSize)}</span>
              )}
            </span>
          )}

          {historyBusy && !historyPreview && (
            <span className="muted" role="status">
              Reading…
            </span>
          )}
        </div>

        {historyPreview && (
          <div
            className="backup-preview-box"
            role="region"
            aria-label="Import preview"
          >
            <div className="backup-preview-stats">
              <div className="backup-stat">
                <span className="backup-stat__label">Conversations</span>
                <strong className="backup-stat__value">
                  {historyPreview.conversationCount.toLocaleString()}
                </strong>
              </div>
              <div className="backup-stat">
                <span className="backup-stat__label">Messages</span>
                <strong className="backup-stat__value">
                  {historyPreview.messageCount.toLocaleString()}
                </strong>
              </div>
              {dateRangeLabel && (
                <div className="backup-stat">
                  <span className="backup-stat__label">Date range</span>
                  <strong className="backup-stat__value">
                    {dateRangeLabel}
                  </strong>
                </div>
              )}
              {historyPreview.source && (
                <div className="backup-stat">
                  <span className="backup-stat__label">From</span>
                  <strong className="backup-stat__value">
                    {EXPORT_SOURCE_NAMES[historyPreview.source] ??
                      "Another app"}
                  </strong>
                </div>
              )}
            </div>

            {historyLeftOut > 0 && (
              <p className="muted">
                These are your newest chats. {historyLeftOut.toLocaleString()}{" "}
                older ones did not fit.
              </p>
            )}

            <label className="backup-checkbox">
              <input
                checked={extractMemories}
                disabled={historyBusy}
                onChange={(event) => setExtractMemories(event.target.checked)}
                type="checkbox"
              />
              <span>Also remember useful things from these chats</span>
            </label>

            <div className="backup-actions-row">
              <button
                className="primary-button"
                disabled={historyBusy}
                onClick={() => void handleCommitHistory()}
                type="button"
              >
                {historyBusy ? "Importing chats…" : "Import chats"}
              </button>
              <button
                className="text-button"
                disabled={historyBusy}
                onClick={() => setHistoryPreview(null)}
                type="button"
              >
                Cancel
              </button>
            </div>
          </div>
        )}

        {historyError && (
          <div className="conn-alert conn-alert--danger" role="alert">
            {historyError}
          </div>
        )}
        {historyStatus && (
          <p className="memory-feedback" role="status">
            {historyStatus}
          </p>
        )}
      </section>

      {/* Encrypted Full Backup */}
      <section
        aria-labelledby="encrypted-backup-heading"
        className="state-card"
      >
        <SettingRow
          detail={`Your chats, projects, memories, skills, automations and settings in one locked file. Keys and passwords stay in ${SECURE_STORAGE}, and your own folders and downloaded models are not included.`}
          heading
          id="encrypted-backup-heading"
          title="Back up"
        />
        <form
          className="backup-actions-row"
          onSubmit={(event) => void handleExportBackup(event)}
        >
          <button
            className="secondary-button"
            disabled={exportBusy}
            type="submit"
          >
            {exportBusy ? "Making the backup…" : "Make a backup"}
          </button>
          <p className="route-copy">
            You choose a password for it in a secure window.
          </p>
        </form>

        {exportError && (
          <div className="conn-alert conn-alert--danger" role="alert">
            {exportError}
          </div>
        )}
        {exportStatus && (
          <p className="memory-feedback" role="status">
            {exportStatus}
          </p>
        )}
      </section>

      {/* Restore from Encrypted Backup */}
      <section aria-labelledby="restore-backup-heading" className="state-card">
        <SettingRow
          detail="Choose a backup and unlock it to see what is inside. Nothing changes until you say so."
          heading
          id="restore-backup-heading"
          title="Restore"
        />

        <input
          accept=".teyrin-backup,.backup,application/octet-stream"
          className="sr-only"
          onChange={handleRestoreFileChange}
          ref={restoreInputRef}
          type="file"
        />

        <div className="backup-upload-row">
          <button
            className="secondary-button"
            disabled={restoreBusy}
            onClick={() => restoreInputRef.current?.click()}
            type="button"
          >
            <Icon name="file" />
            <span>
              {restoreFileName ? "Choose another backup" : "Choose backup"}
            </span>
          </button>
          {restoreFileName && (
            <span className="backup-file-chip">
              <strong>{restoreFileName}</strong>
              {restoreFileSize !== null && (
                <span className="muted">· {formatBytes(restoreFileSize)}</span>
              )}
            </span>
          )}
        </div>

        {restoreFileName && !restoreInspect && (
          <div className="backup-actions-row">
            <button
              className="primary-button"
              disabled={restoreBusy}
              onClick={() => void handleInspectBackup()}
              type="button"
            >
              {restoreBusy ? "Unlocking…" : "Unlock"}
            </button>
          </div>
        )}

        {restoreInspect && (
          <div
            className="backup-preview-box"
            role="region"
            aria-label="Backup contents"
          >
            <div className="backup-preview-stats">
              {typeof restoreInspect.conversationCount === "number" && (
                <div className="backup-stat">
                  <span className="backup-stat__label">Conversations</span>
                  <strong className="backup-stat__value">
                    {restoreInspect.conversationCount.toLocaleString()}
                  </strong>
                </div>
              )}
              {typeof restoreInspect.memoryCount === "number" && (
                <div className="backup-stat">
                  <span className="backup-stat__label">Memories</span>
                  <strong className="backup-stat__value">
                    {restoreInspect.memoryCount.toLocaleString()}
                  </strong>
                </div>
              )}
              {typeof restoreInspect.projectCount === "number" && (
                <div className="backup-stat">
                  <span className="backup-stat__label">Projects</span>
                  <strong className="backup-stat__value">
                    {restoreInspect.projectCount.toLocaleString()}
                  </strong>
                </div>
              )}
              {restoreInspect.createdAt && (
                <div className="backup-stat">
                  <span className="backup-stat__label">Created</span>
                  <strong className="backup-stat__value">
                    {formatRegionalDate(new Date(restoreInspect.createdAt))}
                  </strong>
                </div>
              )}
            </div>
            {restoreInspect.summary && (
              <p className="route-copy">{restoreInspect.summary}</p>
            )}
          </div>
        )}

        {restoreInspect?.restoreTicket && !restoreConfirmOpen && (
          <div className="backup-actions-row">
            <button
              className="primary-button"
              disabled={restoreBusy}
              onClick={() => setRestoreConfirmOpen(true)}
              type="button"
            >
              Restore this backup
            </button>
          </div>
        )}

        {restoreConfirmOpen && (
          <div className="backup-confirm-bar" role="alert">
            <span>
              Bring this back into Teyrin? Anything you still have is replaced
              by the copy in the backup.
            </span>
            <div className="backup-actions-row">
              <button
                className="primary-button"
                disabled={restoreBusy}
                onClick={() => void handleRestoreBackup()}
                type="button"
              >
                {restoreBusy ? "Restoring…" : "Yes, restore"}
              </button>
              <button
                className="text-button"
                disabled={restoreBusy}
                onClick={() => setRestoreConfirmOpen(false)}
                type="button"
              >
                Cancel
              </button>
            </div>
          </div>
        )}

        {restoreError && (
          <div className="conn-alert conn-alert--danger" role="alert">
            {restoreError}
          </div>
        )}
        {restoreStatus && (
          <p className="memory-feedback" role="status">
            {restoreStatus}
          </p>
        )}
      </section>
    </div>
  );
}
