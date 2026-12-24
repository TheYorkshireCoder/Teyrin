export function CodeExportPreviewCard({
  busy,
  onCancel,
  onConfirm,
  preview,
}: {
  readonly busy: boolean;
  readonly onCancel: () => void;
  readonly onConfirm: () => void;
  readonly preview: CodeExportPreviewView;
}) {
  return (
    <section
      aria-label="Copy changes to my folder"
      className="panel-card code-inline-card"
    >
      <div className="panel-card__head">
        <div>
          <h3>Copy these to your folder?</h3>
          <p className="muted code-meta-small">
            <code>{preview.targetPath}</code> · {preview.summary}
          </p>
        </div>
        <div className="code-toolbar-actions">
          <button
            className="primary-button"
            disabled={busy || preview.files.length === 0}
            onClick={onConfirm}
            type="button"
          >
            Copy them
          </button>
          <button className="secondary-button" onClick={onCancel} type="button">
            Cancel
          </button>
        </div>
      </div>
      {preview.files.length > 0 && (
        <ul className="code-file-preview-list">
          {preview.files.map((file) => (
            <li key={file.path}>
              <span
                className={`code-status-pill code-status-pill--${file.status}`}
              >
                {file.status}
              </span>
              <code>{file.path}</code>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

export function CodeToolchainsCard({
  busy,
  onProvision,
  report,
}: {
  readonly busy: boolean;
  readonly onProvision?: () => void;
  readonly report: CodeToolchainReportView;
}) {
  return (
    <section
      aria-label="Developer tools"
      className="panel-card code-inline-card"
    >
      <div className="panel-card__head">
        <div>
          <h3>Developer tools</h3>
          <p className="muted code-meta-small">
            {report.missingRecommended.length === 0
              ? "Everything Teyrin needs to build and test is ready."
              : `Worth adding: ${report.missingRecommended.join(", ")}`}
          </p>
        </div>
        {onProvision && (
          <button
            className="primary-button"
            disabled={busy}
            onClick={onProvision}
            type="button"
          >
            Install what is missing
          </button>
        )}
      </div>
      <div className="code-toolchain-grid">
        {report.tools.map((tool) => (
          <div className="code-toolchain-item" key={tool.id}>
            <span
              className={`code-status-pill ${tool.available ? "code-status-pill--added" : "code-status-pill--neutral"}`}
            >
              {tool.available ? "Installed" : "Missing"}
            </span>
            <strong>{tool.name}</strong>
            {tool.version && (
              <span className="muted code-meta-small">{tool.version}</span>
            )}
          </div>
        ))}
      </div>
      {report.devcontainer && (
        <div className="code-devcontainer-note">
          <strong>This folder has its own setup:</strong>{" "}
          <code>{report.devcontainer.path}</code>
          {report.devcontainer.image && <> ({report.devcontainer.image})</>}
        </div>
      )}
    </section>
  );
}

export function CodeDiagnosticsCard({
  diagnostics,
  onDismiss,
}: {
  readonly diagnostics: CodeDiagnosticsResultView;
  readonly onDismiss: () => void;
}) {
  return (
    <section aria-label="Code check" className="panel-card code-inline-card">
      <div className="panel-card__head">
        <div>
          <h3>Code check</h3>
          <p className="muted code-meta-small">{diagnostics.summary}</p>
        </div>
        <button className="secondary-button" onClick={onDismiss} type="button">
          Close
        </button>
      </div>
      {(diagnostics.errors.length > 0 || diagnostics.warnings.length > 0) && (
        <ul className="code-diag-list">
          {[...diagnostics.errors, ...diagnostics.warnings].map((item, idx) => (
            <li key={idx}>
              <span
                className={`code-status-pill ${item.severity === "error" ? "code-status-pill--deleted" : "code-status-pill--modified"}`}
              >
                {item.severity}
              </span>
              <code>
                {item.file}
                {item.line !== undefined ? `:${item.line}` : ""}
              </code>
              <span>{item.message}</span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
