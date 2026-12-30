import { useState } from "react";

import "../styles/chat-compact.css";

import { Icon } from "../components";
import type { PendingApprovalItem } from "../store/chat-store";

export interface ApprovalCardProps {
  readonly approval: PendingApprovalItem;
  readonly onDecide: (
    approval: PendingApprovalItem,
    decision: ApprovalDecisionKindView,
    commandPattern?: string,
  ) => Promise<void> | void;
}

const COMMAND_TOOL_RE =
  /^(?:code\.(?:run|test|network_run|network_process|process_start)|shell\.|terminal\.)/iu;
const COMMAND_FIELD_LABEL_RE =
  /^(?:(?:background\s+)?command|cmd|script|pattern)(?:\s*\([^)]*\))?$/iu;
const COMMAND_PAYLOAD_LINE_RE =
  /^(?:(?:background\s+)?command|cmd)(?:\s*\([^)]*\))?\s*:/iu;
const SHELL_METACHAR_RE = /&&|\|\||[;&|`><()#]|\$\(|\$\(\(|\$\{|\$'|<\(|>\(/u;
const HIGH_RISK_ALWAYS_ALLOW_TOOLS = new Set([
  "code.run",
  "code.process_start",
  "code.network_run",
  "code.network_process",
  "code.delete",
  "git.push",
  "github.merge_pull_request",
  "cloudflare.deploy_pages",
  "cloudflare.deploy_worker",
  "deploy.vercel",
  "deploy.netlify",
]);
const RUNNER_PREFIXES = new Set([
  "bun",
  "cargo",
  "corepack",
  "git",
  "go",
  "npm",
  "npx",
  "pip",
  "pnpm",
  "pytest",
  "python",
  "python3",
  "uv",
  "yarn",
]);

function normalizeSafePattern(raw: string): string | undefined {
  const firstLine = raw.split(/\r?\n/u)[0]?.trim() ?? "";
  if (!firstLine || firstLine.length > 200 || /^[\s*]+$/u.test(firstLine)) {
    return undefined;
  }
  const hasControl = [...firstLine].some((ch) => {
    const code = ch.codePointAt(0) ?? 0;
    return code < 0x20 || code === 0x7f;
  });
  if (hasControl || SHELL_METACHAR_RE.test(firstLine)) return undefined;
  const tokens = firstLine.split(/\s+/u).filter(Boolean);
  if (
    tokens.length >= 2 &&
    RUNNER_PREFIXES.has(tokens[0]!.toLowerCase()) &&
    !/^[./~-]/u.test(tokens[1]!)
  ) {
    return `${tokens[0]} ${tokens[1]}`;
  }
  return firstLine.slice(0, 160);
}

function deriveMatchablePattern(
  approval: PendingApprovalItem,
): string | undefined {
  const fieldMatch = approval.fields?.find(
    (field) =>
      COMMAND_FIELD_LABEL_RE.test(field.label.trim()) &&
      field.value.trim().length > 0,
  );
  if (fieldMatch) return normalizeSafePattern(fieldMatch.value);

  const payloadLine = approval.payloadText
    .split(/\r?\n/u)
    .find((line) => COMMAND_PAYLOAD_LINE_RE.test(line.trim()));
  if (payloadLine) {
    const value = payloadLine.slice(payloadLine.indexOf(":") + 1).trim();
    const pattern = normalizeSafePattern(value);
    if (pattern) return pattern;
  }

  if (
    COMMAND_TOOL_RE.test(approval.toolName) ||
    approval.effectClass === "network"
  ) {
    // Avoid treating a structured destination header ("Coding sandbox · ...")
    // as a command pattern when no command field was present.
    const lines = approval.payloadText
      .split(/\r?\n/u)
      .map((line) => line.trim())
      .filter(Boolean);
    if (lines.length === 1 && !lines[0]!.includes(" · ")) {
      return normalizeSafePattern(lines[0]!);
    }
  }
  return undefined;
}

interface ScopeBadgeItem {
  readonly label: string;
  readonly title?: string;
}

function formatScopeDetails(
  approval: PendingApprovalItem,
): readonly ScopeBadgeItem[] {
  const items: ScopeBadgeItem[] = [];
  const scope = approval.scope;
  if (scope?.worktreePath) {
    const folderName =
      scope.worktreePath.split(/[/\\]/u).filter(Boolean).at(-1) ??
      scope.worktreePath;
    items.push({
      label: `Folder: ${folderName}`,
      title: scope.worktreePath,
    });
  } else if (scope?.workspaceId) {
    items.push({
      label: `Workspace: ${scope.workspaceId}`,
      title: `Scoped to workspace ${scope.workspaceId}`,
    });
  }
  if (scope?.targetOrigin) {
    items.push({
      label: `Target: ${scope.targetOrigin}`,
      title: scope.targetOrigin,
    });
  }
  if (scope?.targetBranch) {
    items.push({
      label: `Branch: ${scope.targetBranch}`,
      title: `Target branch ${scope.targetBranch}`,
    });
  }
  if (scope?.permittedDomains && scope.permittedDomains.length > 0) {
    const shown = scope.permittedDomains.slice(0, 3).join(", ");
    const extra =
      scope.permittedDomains.length > 3
        ? ` +${scope.permittedDomains.length - 3}`
        : "";
    items.push({
      label: `Domains: ${shown}${extra}`,
      title: scope.permittedDomains.join(", "),
    });
  }
  if (approval.expectedHeadSha) {
    items.push({
      label: `Commit: ${approval.expectedHeadSha.slice(0, 8)}`,
      title: `Will verify HEAD stays at ${approval.expectedHeadSha}`,
    });
  }
  return items;
}

/**
 * The details as rows, but only when the rows say exactly what the payload
 * says. Anything else is shown as the payload itself, word for word.
 */
function payloadRows(
  approval: PendingApprovalItem,
): readonly { readonly label: string; readonly value: string }[] | undefined {
  const { destination, fields, payloadText } = approval;
  if (!fields?.length) return undefined;
  const text = [
    destination ?? approval.summary,
    "",
    ...fields.map(({ label, value }) =>
      value.includes("\n") ? `${label}:\n${value}` : `${label}: ${value}`,
    ),
  ].join("\n");
  return text.trim() === payloadText.trim() ? fields : undefined;
}

function effectBadgeLabel(effectClass: string): string {
  if (effectClass === "network") return "Network";
  if (effectClass === "external") return "External";
  return "Write";
}

export function ApprovalCard({ approval, onDecide }: ApprovalCardProps) {
  const [submitting, setSubmitting] = useState<string | null>(null);
  const matchPattern = deriveMatchablePattern(approval);
  // Computer actions are auto-approved only through Settings → Computer
  // control, which keeps mail, browsers and system settings asking; a
  // per-tool "Always allow" would cover every app.
  // GitHub writes arrive keyed per repository ("github.comment:owner/repo");
  // a card with no repository never offers a standing permission.
  const githubRepository = /^github\.[a-z_]+:(.+)$/u.exec(
    approval.toolName,
  )?.[1];
  // Commands on this computer arrive keyed per folder ("code.host_run:ws_…");
  // the standing permission covers that folder and the worktrees Teyrin
  // makes inside it.
  const hostFolderScoped = /^code\.host_run:ws_[a-z0-9]+$/u.test(
    approval.toolName,
  );
  const allowAlwaysPermitted =
    !approval.requiresOneTimeApproval &&
    !HIGH_RISK_ALWAYS_ALLOW_TOOLS.has(approval.toolName) &&
    githubRepository !== "unscoped" &&
    !approval.toolName.startsWith("browser.") &&
    !approval.toolName.startsWith("computer.");
  const scopeDetails = formatScopeDetails(approval);
  const rows = payloadRows(approval);

  async function choose(
    decision: ApprovalDecisionKindView,
    commandPattern?: string,
  ) {
    setSubmitting(decision);
    try {
      await onDecide(approval, decision, commandPattern);
    } finally {
      setSubmitting(null);
    }
  }

  return (
    <section
      aria-label={`Approval needed: ${approval.title}`}
      className="approval-card"
      data-approval-id={approval.approvalId}
    >
      <div className="approval-card__head">
        <div>
          <h3 className="approval-card__title">{approval.title}</h3>
          <p className="approval-card__summary">{approval.summary}</p>
        </div>
      </div>

      {scopeDetails.length > 0 && (
        <div
          aria-label="Approval scope"
          style={{
            display: "flex",
            flexWrap: "wrap",
            gap: "6px",
            marginBottom: "8px",
          }}
        >
          {scopeDetails.map((item) => (
            <span
              className="pill"
              key={item.label}
              title={item.title ?? item.label}
            >
              {item.label}
            </span>
          ))}
        </div>
      )}

      {rows ? (
        <dl
          aria-label="Action details"
          className="approval-card__payload approval-card__payload--rows"
          tabIndex={0}
        >
          {rows.map(({ label, value }, index) => (
            <div key={index}>
              <dt>{label}</dt>
              <dd
                className={
                  /^(?:code|git|shell|terminal|deploy|cloudflare)\./u.test(
                    approval.toolName,
                  )
                    ? "approval-card__code"
                    : undefined
                }
              >
                {value}
              </dd>
            </div>
          ))}
        </dl>
      ) : (
        <pre
          aria-label="Action details"
          className="approval-card__payload"
          tabIndex={0}
        >
          {approval.payloadText}
        </pre>
      )}

      <div className="approval-card__actions">
        <div className="approval-card__primary-group">
          <button
            className="primary-button"
            disabled={submitting !== null}
            onClick={() => void choose("allow_once")}
            type="button"
          >
            {submitting === "allow_once" ? "Allowing…" : "Allow once"}
          </button>
          {!approval.requiresOneTimeApproval && (
            <button
              className="secondary-button"
              disabled={submitting !== null}
              onClick={() => void choose("allow_session")}
              type="button"
            >
              Allow this session
            </button>
          )}
          {!approval.requiresOneTimeApproval && matchPattern && (
            <button
              className="secondary-button"
              disabled={submitting !== null}
              onClick={() => void choose("allow_pattern", matchPattern)}
              title={`Allow matching commands: ${matchPattern}`}
              type="button"
            >
              Allow matching command
            </button>
          )}
        </div>
        <div className="approval-card__secondary-group">
          {allowAlwaysPermitted && (
            <button
              className="text-button approval-card__always-allow"
              disabled={submitting !== null}
              onClick={() => void choose("always_allow")}
              title={
                githubRepository
                  ? `Allow this action on ${githubRepository} without asking again`
                  : hostFolderScoped
                    ? "Run commands in this folder and its Teyrin worktrees without asking again. Withdraw it in Settings → Safety."
                    : "Persistently allow this tool without asking again"
              }
              type="button"
            >
              {githubRepository
                ? `Always allow on ${githubRepository}`
                : hostFolderScoped
                  ? "Always allow in this folder"
                  : "Always allow"}
            </button>
          )}
          <button
            className="text-button danger-button"
            disabled={submitting !== null}
            onClick={() => void choose("deny")}
            type="button"
          >
            Deny
          </button>
        </div>
      </div>

      <details className="approval-card__technical">
        <summary>Technical details</summary>
        <span className="pill">{effectBadgeLabel(approval.effectClass)}</span>
        <span className="pill">{approval.toolName}</span>
        {approval.payloadHash && (
          <span
            className="pill"
            title={`SHA-256 ${approval.payloadHash.slice(0, 12)}…`}
          >
            Payload verified
          </span>
        )}
      </details>
    </section>
  );
}

export interface OtherChatApprovalBannerProps {
  readonly approvals: readonly PendingApprovalItem[];
  readonly onJumpToConversation: (conversationId: string) => void;
}

export function OtherChatApprovalBanner({
  approvals,
  onJumpToConversation,
}: OtherChatApprovalBannerProps) {
  if (approvals.length === 0) return null;
  const first = approvals[0]!;
  return (
    <div className="approval-banner" role="status">
      <div className="approval-banner__text">
        <Icon name="shield" />
        <span>
          {approvals.length === 1
            ? `Approval waiting in another chat: ${first.title}`
            : `${approvals.length} approvals waiting in other chats`}
        </span>
      </div>
      {first.conversationId && (
        <button
          className="secondary-button"
          onClick={() => onJumpToConversation(first.conversationId!)}
          type="button"
        >
          Open chat
        </button>
      )}
    </div>
  );
}
