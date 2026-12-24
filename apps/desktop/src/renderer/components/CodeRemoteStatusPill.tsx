import { Icon } from "../components";

export interface CodeRemoteStatusPillProps {
  readonly remoteStatus: CodeRemoteStatusView | null;
  readonly checking?: boolean;
  readonly busy?: boolean;
  readonly compact?: boolean;
  readonly onOpenConnections?: () => void;
  readonly onPullLatest?: () => void;
  readonly onRefresh?: () => void;
}

function remoteHostLabel(remoteUrl: string | undefined): string {
  if (!remoteUrl) return "GitHub";
  return /github\.com/iu.test(remoteUrl) ? "GitHub" : "remote";
}

function formatPillPresentation(status: CodeRemoteStatusView): {
  readonly className: string;
  readonly text: string;
  readonly secondaryText?: string;
  readonly showPull: boolean;
  readonly isAuthRequired?: boolean;
} {
  const host = remoteHostLabel(status.remoteUrl);
  const branch = status.currentBranch || status.defaultBranch || "main";
  const behind = status.behindCount ?? 0;
  const ahead = status.aheadCount ?? 0;
  const defaultBehind = status.defaultBehindCount ?? 0;
  const defaultBranch = status.defaultBranch || "main";

  switch (status.status) {
    case "up_to_date":
      return {
        className: "pill pill--success",
        text: `Up to date with ${host}`,
        showPull: false,
      };
    case "behind":
      return {
        className: "pill pill--warning",
        text: `Behind origin/${branch} by ${behind || 1}`,
        showPull: true,
      };
    case "diverged":
      return {
        className: "pill pill--warning",
        text:
          ahead > 0
            ? `Behind origin/${branch} by ${behind || 1} · ahead ${ahead}`
            : `Behind origin/${branch} by ${behind || 1}`,
        showPull: true,
      };
    case "ahead":
      return {
        className: "pill pill--accent",
        text:
          ahead > 0
            ? `Ahead of origin/${branch} by ${ahead}`
            : `Ahead of origin/${branch}`,
        showPull: false,
      };
    case "local_only":
      return {
        className: "pill",
        text: "Local branch",
        ...(defaultBehind > 0
          ? { secondaryText: `${defaultBranch} behind by ${defaultBehind}` }
          : {}),
        showPull: false,
      };
    case "no_remote":
      return {
        className: "pill",
        text: "No remote",
        showPull: false,
      };
    case "auth_required":
      return {
        className: "pill",
        text: "Connect GitHub to check sync",
        showPull: false,
        isAuthRequired: true,
      };
    case "unreachable":
      return {
        className: "pill",
        text: "Remote unreachable",
        showPull: false,
      };
  }
}

export function CodeRemoteStatusPill({
  remoteStatus,
  checking = false,
  busy = false,
  compact = false,
  onOpenConnections,
  onPullLatest,
  onRefresh,
}: CodeRemoteStatusPillProps) {
  if (!remoteStatus && !checking) return null;

  const presentation = remoteStatus
    ? formatPillPresentation(remoteStatus)
    : null;

  return (
    <span
      className={
        compact
          ? "code-remote-status code-remote-status--compact"
          : "code-remote-status"
      }
    >
      {presentation ? (
        <>
          {presentation.isAuthRequired && onOpenConnections ? (
            <button
              className="pill code-auth-pill-btn"
              onClick={onOpenConnections}
              title={remoteStatus?.summary || presentation.text}
              type="button"
            >
              {presentation.text}
            </button>
          ) : (
            <span
              className={presentation.className}
              title={remoteStatus?.summary || presentation.text}
            >
              {presentation.text}
            </span>
          )}
          {presentation.secondaryText && (
            <span className="pill pill--warning">
              {presentation.secondaryText}
            </span>
          )}
          {presentation.showPull && onPullLatest && (
            <button
              className="code-pull-btn"
              disabled={busy || checking}
              onClick={onPullLatest}
              type="button"
            >
              Pull latest
            </button>
          )}
        </>
      ) : (
        <span className="pill">Checking remote…</span>
      )}
      {onRefresh && (
        <button
          aria-label="Refresh remote status"
          className="icon-button icon-button--sm"
          disabled={busy || checking}
          onClick={onRefresh}
          title="Re-check remote status"
          type="button"
        >
          <Icon name="refresh" />
        </button>
      )}
    </span>
  );
}
