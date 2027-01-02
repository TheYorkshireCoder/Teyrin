import { useState } from "react";

import { Dialog, Icon } from "../../components";

export interface MemoryExportPayload {
  readonly count: number;
  readonly markdown: string;
}

export interface MemoryExportModalProps {
  readonly exportDialog: MemoryExportPayload;
  readonly onClose: () => void;
  readonly onDownloaded: (message: string) => void;
}

export function MemoryExportModal({
  exportDialog,
  onClose,
  onDownloaded,
}: MemoryExportModalProps) {
  const [copiedExport, setCopiedExport] = useState(false);
  const [downloadingBundle, setDownloadingBundle] = useState(false);

  function handleDownloadMarkdown() {
    const blob = new Blob([exportDialog.markdown], {
      type: "text/markdown;charset=utf-8",
    });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = "MEMORY.md";
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
    onDownloaded("Downloaded MEMORY.md.");
  }

  async function handleDownloadPortableBundle() {
    const api = window.teyrin?.memory?.exportPortableBundle;
    if (!api) return;
    setDownloadingBundle(true);
    try {
      const bundle = await api();
      const blob = new Blob([JSON.stringify(bundle, null, 2)], {
        type: "application/json;charset=utf-8",
      });
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = "teyrin-portable-backup.json";
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
      onDownloaded(
        "Downloaded full portable backup (memories, playbooks, follow-ups, and standing rules).",
      );
    } finally {
      setDownloadingBundle(false);
    }
  }

  function handleCopyExport() {
    if (typeof navigator !== "undefined" && navigator.clipboard) {
      void navigator.clipboard.writeText(exportDialog.markdown);
      setCopiedExport(true);
      globalThis.setTimeout(() => setCopiedExport(false), 1800);
    }
  }

  return (
    <Dialog
      ariaLabel="Export memories as Markdown"
      className="memory-modal"
      onClose={onClose}
    >
      <div className="memory-modal__head">
        <div>
          <h2>Export MEMORY.md</h2>
          <p className="route-copy">
            {exportDialog.count}{" "}
            {exportDialog.count === 1 ? "memory" : "memories"} formatted as
            portable Markdown.
          </p>
        </div>
        <button
          aria-label="Close export preview"
          className="icon-button"
          onClick={onClose}
          type="button"
        >
          <Icon name="close" />
        </button>
      </div>
      <div className="memory-modal__body">
        <textarea
          aria-label="Exported MEMORY.md preview"
          className="memory-modal__textarea"
          readOnly
          value={exportDialog.markdown}
        />
      </div>
      <div className="memory-modal__foot">
        <button
          className="primary-button"
          onClick={handleDownloadMarkdown}
          type="button"
        >
          Download MEMORY.md
        </button>
        {window.teyrin?.memory?.exportPortableBundle && (
          <button
            className="secondary-button"
            disabled={downloadingBundle}
            onClick={() => void handleDownloadPortableBundle()}
            type="button"
          >
            {downloadingBundle ? "Preparing…" : "Full backup (.json)"}
          </button>
        )}
        <button
          className="secondary-button"
          onClick={handleCopyExport}
          type="button"
        >
          <Icon name={copiedExport ? "check" : "copy"} />
          <span>{copiedExport ? "Copied" : "Copy Markdown"}</span>
        </button>
        <button className="text-button" onClick={onClose} type="button">
          Close
        </button>
      </div>
    </Dialog>
  );
}
