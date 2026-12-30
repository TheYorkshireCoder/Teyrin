import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import "../styles/collab-share.css";
import "../styles/workspace-views-polish.css";

import { Dialog, Icon } from "../components";
import { errorMessage } from "../types/app";
import { THIS_COMPUTER } from "../utils/platform-copy";
import { formatRegionalDateTime } from "../utils/regional";

/**
 * Share Project modal (Phase 5.5, Stages C1/C3/C5).
 *
 * Talks directly to the typed main-process collaboration bridge
 * (`window.teyrin?.collab`), mirroring `CollabHostService` one to one.
 */

type HostingMode = CollabHostingModeGlobalView;
type Role = CollabRoleGlobalView;
type Grants = CollabProjectResourceGrantsGlobalView;
type ShareView = CollabShareGlobalView;
type HostState = CollabHostStateGlobalView;

export interface ShareProjectModalProps {
  readonly open: boolean;
  readonly projectId: string;
  readonly projectName: string;
  readonly activeWorkspaceRoot?: string;
  readonly onClose: () => void;
}

const MODES: readonly {
  readonly id: HostingMode;
  readonly label: string;
  readonly hint: string;
}[] = [
  {
    id: "cloud",
    label: "Cloud Sync",
    hint: `Chats and files stay available 24/7, even when ${THIS_COMPUTER} is off.`,
  },
  {
    id: "pc_live",
    label: "Hosted live from this computer",
    hint: `Co-build in this project's sandbox while Teyrin runs on ${THIS_COMPUTER}.`,
  },
  {
    id: "hybrid",
    label: "Hybrid",
    hint: `Cloud Sync always on, live sandbox lights up when ${THIS_COMPUTER} is online.`,
  },
];

const ROLES: readonly {
  readonly id: Role;
  readonly label: string;
  readonly hint: string;
}[] = [
  {
    id: "viewer",
    label: "Viewer",
    hint: "Read-only: chats, files and live diffs.",
  },
  {
    id: "editor",
    label: "Editor",
    hint: "Edit and test in the sandbox; pushes, deploys and SQL wait for your approval.",
  },
  {
    id: "trusted_collaborator",
    label: "Trusted Collaborator",
    hint: "Also auto-approved for feature branches, preview deploys and safe dev-database changes.",
  },
];

const EXPIRIES: readonly { readonly hours: number; readonly label: string }[] =
  [
    { hours: 1, label: "1 hour" },
    { hours: 24, label: "1 day" },
    { hours: 24 * 7, label: "7 days" },
    { hours: 24 * 30, label: "30 days" },
  ];

const DEFAULT_BRANCH_GLOB = "collab/*";
const REPOSITORY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]*\/[A-Za-z0-9_.-]+$/;

function formatWhen(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return formatRegionalDateTime(date, undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

interface ShareFieldErrors {
  readonly githubRepo?: string;
  readonly hostUrl?: string;
  readonly relayUrl?: string;
}

function omitFieldError(
  prev: ShareFieldErrors,
  field: keyof ShareFieldErrors,
): ShareFieldErrors {
  const next: {
    githubRepo?: string;
    hostUrl?: string;
    relayUrl?: string;
  } = { ...prev };
  delete next[field];
  return next;
}

function validateEndpointUrl(raw: string, label: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) {
    return `Enter a ${label} before creating an invite.`;
  }
  try {
    const parsed = new URL(trimmed);
    if (
      (parsed.protocol !== "https:" && parsed.protocol !== "http:") ||
      !parsed.hostname
    ) {
      return `Enter a valid ${label} starting with https:// or http://.`;
    }
    return null;
  } catch {
    return `Enter a valid ${label} starting with https:// or http://.`;
  }
}

function workspaceIdFor(projectId: string): string {
  const cleaned = projectId
    .replace(/[^A-Za-z0-9_.-]/g, "-")
    .replace(/^[^A-Za-z0-9]+/, "");
  return (cleaned || "workspace").slice(0, 120);
}

export function ShareProjectModal({
  open,
  projectId,
  projectName,
  activeWorkspaceRoot,
  onClose,
}: ShareProjectModalProps) {
  const bridge = window.teyrin?.collab;
  const [state, setState] = useState<HostState | null>(null);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [mode, setMode] = useState<HostingMode>("pc_live");
  const [relayUrl, setRelayUrl] = useState("");
  const [hostUrl, setHostUrl] = useState("");
  const [githubRepo, setGithubRepo] = useState("");
  const [branchGlob, setBranchGlob] = useState(DEFAULT_BRANCH_GLOB);
  const [cloudflareProject, setCloudflareProject] = useState("");
  const [allowPreview, setAllowPreview] = useState(false);
  const [supabaseRef, setSupabaseRef] = useState("");
  const [allowDevBranch, setAllowDevBranch] = useState(false);
  const [shareWorkspace, setShareWorkspace] = useState(false);
  const [workspaceReadOnly, setWorkspaceReadOnly] = useState(false);

  const [role, setRole] = useState<Role>("editor");
  const [expiryHours, setExpiryHours] = useState(24 * 7);
  const [inviteLabel, setInviteLabel] = useState("");
  const [createdLink, setCreatedLink] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [fieldErrors, setFieldErrors] = useState<ShareFieldErrors>({});

  const relayInputRef = useRef<HTMLInputElement | null>(null);
  const hostInputRef = useRef<HTMLInputElement | null>(null);
  const githubInputRef = useRef<HTMLInputElement | null>(null);

  const applyShare = useCallback((share: ShareView) => {
    setMode(share.hostingMode);
    setRelayUrl(share.relayUrl ?? "");
    setHostUrl(share.hostUrl ?? "");
    setGithubRepo(share.grants?.github?.repository ?? "");
    setBranchGlob(
      share.grants?.github?.allowedBranchGlobs[0] ?? DEFAULT_BRANCH_GLOB,
    );
    setCloudflareProject(share.grants?.cloudflare?.projectName ?? "");
    setAllowPreview(share.grants?.cloudflare?.allowPreviewDeploy ?? false);
    setSupabaseRef(share.grants?.supabase?.projectRef ?? "");
    setAllowDevBranch(share.grants?.supabase?.allowDevBranch ?? false);
    setShareWorkspace(share.grants?.codingSandbox !== undefined);
    setWorkspaceReadOnly(share.grants?.codingSandbox?.readOnly ?? false);
  }, []);

  const refresh = useCallback(
    async (initial: boolean) => {
      if (!bridge) return;
      try {
        const next = await bridge.getState(projectId);
        setState(next);
        if (initial && next) applyShare(next.share);
      } catch (cause) {
        setError(errorMessage(cause, "Could not load sharing state."));
      }
    },
    [applyShare, bridge, projectId],
  );

  useEffect(() => {
    if (!open) return undefined;
    setError(null);
    setNotice(null);
    setFieldErrors({});
    setCreatedLink(null);
    setAdvancedOpen(false);
    setLoading(true);
    void refresh(true).finally(() => setLoading(false));
    const timer = window.setInterval(() => void refresh(false), 3_000);
    return () => window.clearInterval(timer);
  }, [open, refresh]);

  const run = useCallback(
    async (work: () => Promise<void>) => {
      setBusy(true);
      setError(null);
      setNotice(null);
      try {
        await work();
        await refresh(false);
      } catch (cause) {
        setError(errorMessage(cause, "That did not work."));
      } finally {
        setBusy(false);
      }
    },
    [refresh],
  );

  const usesRelay = mode === "cloud" || mode === "hybrid";
  const usesLive = mode === "pc_live" || mode === "hybrid";
  const share = state?.share;
  const hostStatus = share?.hostStatus ?? "offline";

  const grants = useMemo((): Grants => {
    const repo = githubRepo.trim();
    const glob = branchGlob.trim() || DEFAULT_BRANCH_GLOB;
    return {
      ...(repo
        ? {
            github: {
              repository: repo,
              allowedBranchGlobs: [glob],
              protectDefaultBranch: true as const,
            },
          }
        : {}),
      ...(cloudflareProject.trim()
        ? {
            cloudflare: {
              projectName: cloudflareProject.trim(),
              allowPreviewDeploy: allowPreview,
              allowProductionDeploy: false as const,
            },
          }
        : {}),
      ...(supabaseRef.trim()
        ? {
            supabase: {
              projectRef: supabaseRef.trim(),
              allowDevBranch,
              allowProductionWrite: false as const,
            },
          }
        : {}),
      ...(shareWorkspace && activeWorkspaceRoot
        ? {
            codingSandbox: {
              workspaceId: workspaceIdFor(projectId),
              readOnly: workspaceReadOnly,
            },
          }
        : {}),
      personalConnectorsAllowed: false as const,
    };
  }, [
    activeWorkspaceRoot,
    allowDevBranch,
    allowPreview,
    branchGlob,
    cloudflareProject,
    githubRepo,
    projectId,
    shareWorkspace,
    supabaseRef,
    workspaceReadOnly,
  ]);

  const focusInvalidField = useCallback((field: keyof ShareFieldErrors) => {
    if (field === "githubRepo") {
      setAdvancedOpen(true);
      window.requestAnimationFrame(() => {
        githubInputRef.current?.scrollIntoView({ block: "center" });
        githubInputRef.current?.focus();
      });
      return;
    }
    const target =
      field === "relayUrl" ? relayInputRef.current : hostInputRef.current;
    target?.scrollIntoView({ block: "center" });
    target?.focus();
  }, []);

  const validateShareFields = useCallback(
    (requireAddress: boolean): boolean => {
      const nextErrors: {
        githubRepo?: string;
        hostUrl?: string;
        relayUrl?: string;
      } = {};
      if (usesRelay && (requireAddress || relayUrl.trim().length > 0)) {
        const msg = validateEndpointUrl(relayUrl, "Cloud Relay URL");
        if (msg) nextErrors.relayUrl = msg;
      }
      if (usesLive && (requireAddress || hostUrl.trim().length > 0)) {
        const msg = validateEndpointUrl(hostUrl, "Live Tunnel URL");
        if (msg) nextErrors.hostUrl = msg;
      }
      const repo = githubRepo.trim();
      if (repo && !REPOSITORY_PATTERN.test(repo)) {
        nextErrors.githubRepo = "GitHub repository must look like owner/name.";
      }
      setFieldErrors(nextErrors);
      if (nextErrors.relayUrl) {
        focusInvalidField("relayUrl");
        return false;
      }
      if (nextErrors.hostUrl) {
        focusInvalidField("hostUrl");
        return false;
      }
      if (nextErrors.githubRepo) {
        focusInvalidField("githubRepo");
        return false;
      }
      return true;
    },
    [focusInvalidField, githubRepo, hostUrl, relayUrl, usesLive, usesRelay],
  );

  const saveShare = useCallback(async () => {
    if (!bridge) return;
    if (!validateShareFields(false)) return;
    await bridge.createOrUpdateShare({
      projectId,
      projectName,
      hostingMode: mode,
      ...(usesRelay && relayUrl.trim() ? { relayUrl: relayUrl.trim() } : {}),
      ...(usesLive && hostUrl.trim() ? { hostUrl: hostUrl.trim() } : {}),
      grants,
      ...(shareWorkspace && activeWorkspaceRoot
        ? { workspaceRoot: activeWorkspaceRoot }
        : {}),
    });
    if (usesLive && bridge.startServer && !state?.server)
      await bridge.startServer();
    setNotice("Sharing settings saved.");
  }, [
    activeWorkspaceRoot,
    bridge,
    grants,
    hostUrl,
    mode,
    projectId,
    projectName,
    relayUrl,
    shareWorkspace,
    state?.server,
    usesLive,
    usesRelay,
    validateShareFields,
  ]);

  const createInvite = useCallback(async () => {
    if (!bridge) return;
    if (!validateShareFields(true)) return;
    await saveShare();
    const created = await bridge.createInvite({
      projectId,
      role,
      expiresInHours: expiryHours,
      ...(inviteLabel.trim() ? { label: inviteLabel.trim() } : {}),
    });
    setCreatedLink(created.link);
    setCopied(false);
    setInviteLabel("");
    setNotice("Invite created. Copy the link now: it is shown only once.");
  }, [
    bridge,
    expiryHours,
    inviteLabel,
    projectId,
    role,
    saveShare,
    validateShareFields,
  ]);

  const copyLink = useCallback(async () => {
    if (!createdLink) return;
    try {
      await navigator.clipboard.writeText(createdLink);
      setCopied(true);
    } catch {
      setError(
        "Could not copy automatically. Select the link and copy it by hand.",
      );
    }
  }, [createdLink]);

  if (!open) return null;

  const pending = state?.pendingProposals ?? [];
  const invites = share?.invites ?? [];
  const members = (share?.members ?? []).filter((member) => !member.removed);
  const audit = (state?.audit ?? []).slice(0, 30);

  const missingRelay = usesRelay && !relayUrl.trim();
  const missingLive = usesLive && !hostUrl.trim();
  const missingPrerequisiteHint =
    missingRelay && missingLive
      ? "Enter a Cloud Relay URL and Live Tunnel URL above before creating an invite."
      : missingRelay
        ? "Enter a Cloud Relay URL above before creating an invite."
        : missingLive
          ? "Enter a Live Tunnel URL above before creating an invite."
          : null;

  const configuredGrantCount = [
    Boolean(githubRepo.trim()),
    Boolean(cloudflareProject.trim()),
    Boolean(supabaseRef.trim()),
    Boolean(shareWorkspace && activeWorkspaceRoot),
  ].filter(Boolean).length;

  return (
    <Dialog
      ariaLabel={`Share ${projectName}`}
      className="collab-share"
      onClose={onClose}
    >
      <header className="collab-share__header">
        <div>
          <h2 className="collab-share__title">Share “{projectName}”</h2>
          <p className="collab-share__subtitle">
            Invite people to work on this project. Everyone brings their own AI
            model and keys.
          </p>
        </div>
        <button
          aria-label="Close"
          className="icon-button"
          onClick={onClose}
          type="button"
        >
          <Icon name="close" />
        </button>
      </header>

      <div className="collab-share__body">
        {!bridge ? (
          <p
            className="collab-share__banner collab-share__banner--warning"
            role="status"
          >
            Sharing is not available in this build yet.
          </p>
        ) : null}
        {error ? (
          <p
            className="collab-share__banner collab-share__banner--danger"
            role="alert"
          >
            {error}
          </p>
        ) : null}
        {notice ? (
          <p
            className="collab-share__banner collab-share__banner--success"
            role="status"
          >
            {notice}
          </p>
        ) : null}

        {/* Primary top section: Invitation + Required hosting choice & tunnel/relay address together (U4/W7) */}
        <section
          aria-labelledby="collab-invites-title"
          className="collab-share__section"
        >
          <div className="collab-share__section-head">
            <h3 id="collab-invites-title">Invite collaborators</h3>
            {usesLive ? (
              <span className="collab-share__pill" data-status={hostStatus}>
                {hostStatus === "online"
                  ? "Live host online"
                  : hostStatus === "paused"
                    ? "Live host paused"
                    : "Live host offline"}
              </span>
            ) : null}
          </div>

          <div className="collab-share__grid">
            <label className="collab-share__field">
              <span>Role</span>
              <select
                onChange={(event) => setRole(event.target.value as Role)}
                value={role}
              >
                {ROLES.map((entry) => (
                  <option key={entry.id} value={entry.id}>
                    {entry.label}
                  </option>
                ))}
              </select>
              <small>{ROLES.find((entry) => entry.id === role)?.hint}</small>
            </label>
            <label className="collab-share__field">
              <span>Expires after</span>
              <select
                onChange={(event) => setExpiryHours(Number(event.target.value))}
                value={expiryHours}
              >
                {EXPIRIES.map((entry) => (
                  <option key={entry.hours} value={entry.hours}>
                    {entry.label}
                  </option>
                ))}
              </select>
            </label>
            <label className="collab-share__field collab-share__field--wide">
              <span>Label (optional)</span>
              <input
                maxLength={80}
                onChange={(event) => setInviteLabel(event.target.value)}
                placeholder="For example: Sam's laptop"
                value={inviteLabel}
              />
            </label>
          </div>

          <div className="collab-share__subhead">
            <span
              className="collab-share__subhead-title"
              id="collab-mode-title"
            >
              Required hosting &amp; connection address
            </span>
          </div>

          <div
            aria-label="Hosting mode"
            className="collab-share__tabs"
            role="tablist"
          >
            {MODES.map((entry) => (
              <button
                aria-selected={mode === entry.id}
                className="collab-share__tab"
                data-active={mode === entry.id ? "true" : "false"}
                key={entry.id}
                onClick={() => {
                  setMode(entry.id);
                  setFieldErrors((prev) => ({
                    ...(prev.githubRepo ? { githubRepo: prev.githubRepo } : {}),
                  }));
                }}
                role="tab"
                type="button"
              >
                {entry.label}
              </button>
            ))}
          </div>
          <p className="collab-share__hint">
            {MODES.find((entry) => entry.id === mode)?.hint}
          </p>

          <div className="collab-share__grid">
            {usesRelay ? (
              <label
                className={
                  usesLive
                    ? "collab-share__field"
                    : "collab-share__field collab-share__field--wide"
                }
              >
                <span>Cloud Relay URL (required)</span>
                <input
                  aria-describedby={
                    fieldErrors.relayUrl ? "collab-relay-url-error" : undefined
                  }
                  aria-invalid={fieldErrors.relayUrl ? "true" : undefined}
                  className={
                    fieldErrors.relayUrl
                      ? "collab-share__input--invalid"
                      : undefined
                  }
                  onChange={(event) => {
                    setRelayUrl(event.target.value);
                    if (fieldErrors.relayUrl) {
                      setFieldErrors((prev) =>
                        omitFieldError(prev, "relayUrl"),
                      );
                    }
                  }}
                  placeholder="https://relay.example.com"
                  ref={relayInputRef}
                  spellCheck={false}
                  type="url"
                  value={relayUrl}
                />
                {fieldErrors.relayUrl ? (
                  <p
                    className="collab-share__field-error"
                    id="collab-relay-url-error"
                    role="alert"
                  >
                    {fieldErrors.relayUrl}
                  </p>
                ) : null}
              </label>
            ) : null}
            {usesLive ? (
              <label
                className={
                  usesRelay
                    ? "collab-share__field"
                    : "collab-share__field collab-share__field--wide"
                }
              >
                <span>Live Tunnel URL (required)</span>
                <input
                  aria-describedby={
                    fieldErrors.hostUrl
                      ? "collab-host-url-error"
                      : "collab-host-url-hint"
                  }
                  aria-invalid={fieldErrors.hostUrl ? "true" : undefined}
                  className={
                    fieldErrors.hostUrl
                      ? "collab-share__input--invalid"
                      : undefined
                  }
                  onChange={(event) => {
                    setHostUrl(event.target.value);
                    if (fieldErrors.hostUrl) {
                      setFieldErrors((prev) => omitFieldError(prev, "hostUrl"));
                    }
                  }}
                  placeholder="https://my-pc.tailnet.ts.net"
                  ref={hostInputRef}
                  spellCheck={false}
                  type="url"
                  value={hostUrl}
                />
                {fieldErrors.hostUrl ? (
                  <p
                    className="collab-share__field-error"
                    id="collab-host-url-error"
                    role="alert"
                  >
                    {fieldErrors.hostUrl}
                  </p>
                ) : (
                  <small id="collab-host-url-hint">
                    Tailscale Funnel or Cloudflare Tunnel pointing at{" "}
                    {THIS_COMPUTER}.
                  </small>
                )}
              </label>
            ) : null}
          </div>

          <div className="collab-share__row">
            <button
              className="primary-button"
              disabled={busy || !bridge}
              onClick={() => void run(createInvite)}
              type="button"
            >
              <Icon name="plus" />
              <span>Create Invite Link</span>
            </button>
            {missingPrerequisiteHint ? (
              <p className="collab-share__prereq-hint" role="status">
                {missingPrerequisiteHint}
              </p>
            ) : null}
          </div>

          {usesLive && share ? (
            <div className="collab-share__row">
              <button
                className="secondary-button"
                disabled={busy || !bridge}
                onClick={() =>
                  void run(
                    async () =>
                      void (await bridge?.pauseLiveHost(
                        projectId,
                        !share.paused,
                      )),
                  )
                }
                type="button"
              >
                <Icon name={share.paused ? "play" : "clock"} />
                <span>
                  {share.paused ? "Resume Live Host" : "Pause Live Host"}
                </span>
              </button>
              <button
                className="danger-button"
                disabled={busy || !bridge}
                onClick={() =>
                  void run(
                    async () => void (await bridge?.stopActiveRun(projectId)),
                  )
                }
                type="button"
              >
                <Icon name="stop" />
                <span>
                  Stop Active Run
                  {state && state.activeRuns.length > 0
                    ? ` (${state.activeRuns.length})`
                    : ""}
                </span>
              </button>
            </div>
          ) : null}

          {createdLink ? (
            <div
              className="collab-share__link"
              role="group"
              aria-label="New invite link"
            >
              <input
                aria-label="Invite link"
                onFocus={(event) => event.currentTarget.select()}
                readOnly
                value={createdLink}
              />
              <button
                className="secondary-button"
                onClick={() => void copyLink()}
                type="button"
              >
                <Icon name={copied ? "check" : "copy"} />
                <span>{copied ? "Copied" : "Copy"}</span>
              </button>
            </div>
          ) : null}

          {invites.length === 0 && members.length === 0 ? (
            <p className="collab-share__empty">No invites yet.</p>
          ) : null}
          <ul className="collab-share__list">
            {invites.map((invite) => (
              <li
                className="collab-share__item"
                data-inactive={invite.active ? "false" : "true"}
                key={invite.id}
              >
                <div className="collab-share__item-main">
                  <strong>{invite.label || "Invite link"}</strong>
                  <span>
                    {ROLES.find((entry) => entry.id === invite.role)?.label} ·{" "}
                    {invite.revoked
                      ? "Revoked"
                      : invite.expired
                        ? "Expired"
                        : `Expires ${formatWhen(invite.expiresAt)}`}{" "}
                    · {invite.memberCount} joined
                  </span>
                </div>
                {invite.active ? (
                  <button
                    className="danger-button"
                    disabled={busy}
                    onClick={() =>
                      void run(
                        async () =>
                          void (await bridge?.revokeInvite(
                            projectId,
                            invite.id,
                          )),
                      )
                    }
                    type="button"
                  >
                    <Icon name="trash" />
                    <span>Revoke</span>
                  </button>
                ) : null}
              </li>
            ))}
          </ul>
          {members.length > 0 ? (
            <ul aria-label="Collaborators" className="collab-share__list">
              {members.map((member) => (
                <li className="collab-share__item" key={member.id}>
                  <div className="collab-share__item-main">
                    <strong>{member.displayName}</strong>
                    <span>
                      {ROLES.find((entry) => entry.id === member.role)?.label}
                    </span>
                  </div>
                  <span
                    className="collab-share__pill"
                    data-status={member.connected ? "online" : "offline"}
                  >
                    {member.connected ? "Connected" : "Away"}
                  </span>
                </li>
              ))}
            </ul>
          ) : null}
        </section>

        {/* Collapsible Advanced resource grants (U4/W7) */}
        <details
          className="collab-share__details"
          onToggle={(event) => setAdvancedOpen(event.currentTarget.open)}
          open={advancedOpen}
        >
          <summary className="collab-share__summary">
            <span>Advanced resource grants</span>
            <span className="collab-share__summary-meta">
              {configuredGrantCount > 0
                ? `${configuredGrantCount} configured · GitHub, deploy & database`
                : "Optional · GitHub, deploy & database"}
            </span>
          </summary>
          <div className="collab-share__details-body">
            <p className="collab-share__callout">
              <Icon name="shield" />
              <span>
                Personal email, calendar, Drive, Private Vault, and other
                projects stay completely unreachable.
              </span>
            </p>
            <div className="collab-share__grid">
              <label className="collab-share__field">
                <span>GitHub repository</span>
                <input
                  aria-describedby={
                    fieldErrors.githubRepo
                      ? "collab-github-repo-error"
                      : undefined
                  }
                  aria-invalid={fieldErrors.githubRepo ? "true" : undefined}
                  className={
                    fieldErrors.githubRepo
                      ? "collab-share__input--invalid"
                      : undefined
                  }
                  onChange={(event) => {
                    setGithubRepo(event.target.value);
                    if (fieldErrors.githubRepo) {
                      setFieldErrors((prev) =>
                        omitFieldError(prev, "githubRepo"),
                      );
                    }
                  }}
                  placeholder="owner/name"
                  ref={githubInputRef}
                  spellCheck={false}
                  value={githubRepo}
                />
                {fieldErrors.githubRepo ? (
                  <p
                    className="collab-share__field-error"
                    id="collab-github-repo-error"
                    role="alert"
                  >
                    {fieldErrors.githubRepo}
                  </p>
                ) : null}
              </label>
              <label className="collab-share__field">
                <span>Allowed branches</span>
                <input
                  disabled={!githubRepo.trim()}
                  onChange={(event) => setBranchGlob(event.target.value)}
                  spellCheck={false}
                  value={branchGlob}
                />
                <small>
                  Pushes to main or master always need your approval.
                </small>
              </label>
              <label className="collab-share__field">
                <span>Cloudflare project</span>
                <input
                  onChange={(event) => setCloudflareProject(event.target.value)}
                  placeholder="project-name"
                  spellCheck={false}
                  value={cloudflareProject}
                />
              </label>
              <label className="collab-share__toggle">
                <input
                  checked={allowPreview}
                  disabled={!cloudflareProject.trim()}
                  onChange={(event) => setAllowPreview(event.target.checked)}
                  type="checkbox"
                />
                <span>
                  Trusted collaborators may deploy previews without asking.
                  Production always asks.
                </span>
              </label>
              <label className="collab-share__field">
                <span>Supabase project ref</span>
                <input
                  onChange={(event) => setSupabaseRef(event.target.value)}
                  placeholder="abcdefghijklmnop"
                  spellCheck={false}
                  value={supabaseRef}
                />
              </label>
              <label className="collab-share__toggle">
                <input
                  checked={allowDevBranch}
                  disabled={!supabaseRef.trim()}
                  onChange={(event) => setAllowDevBranch(event.target.checked)}
                  type="checkbox"
                />
                <span>
                  Trusted collaborators may run safe dev-branch migrations.
                  Destructive SQL and production always ask.
                </span>
              </label>
              <label className="collab-share__toggle">
                <input
                  checked={shareWorkspace}
                  disabled={!activeWorkspaceRoot}
                  onChange={(event) => setShareWorkspace(event.target.checked)}
                  type="checkbox"
                />
                <span>
                  {activeWorkspaceRoot
                    ? "Share this project's coding workspace"
                    : "Open a coding workspace to share it"}
                </span>
              </label>
              <label className="collab-share__toggle">
                <input
                  checked={workspaceReadOnly}
                  disabled={!shareWorkspace}
                  onChange={(event) =>
                    setWorkspaceReadOnly(event.target.checked)
                  }
                  type="checkbox"
                />
                <span>
                  Read-only: collaborators can look but not edit or run
                </span>
              </label>
            </div>
            <div className="collab-share__row">
              <button
                className="secondary-button"
                disabled={busy || !bridge}
                onClick={() => void run(saveShare)}
                type="button"
              >
                <Icon name="check" />
                <span>Save sharing settings</span>
              </button>
            </div>
          </div>
        </details>

        <section
          aria-labelledby="collab-proposals-title"
          className="collab-share__section"
        >
          <div className="collab-share__section-head">
            <h3 id="collab-proposals-title">Waiting for your approval</h3>
            {pending.length > 0 ? (
              <span className="collab-share__count">{pending.length}</span>
            ) : null}
          </div>
          {loading ? <p className="collab-share__empty">Loading…</p> : null}
          {!loading && pending.length === 0 ? (
            <p className="collab-share__empty">Nothing is waiting.</p>
          ) : null}
          <ul className="collab-share__list">
            {pending.map((proposal) => (
              <li className="collab-share__proposal" key={proposal.id}>
                <div className="collab-share__item-main">
                  <strong>
                    {proposal.actor.displayName} wants to{" "}
                    {proposal.actionKind.replace(/[._]/g, " ")}
                  </strong>
                  <span>{proposal.target}</span>
                  <span className="collab-share__reason">
                    {proposal.reason}
                  </span>
                </div>
                <pre className="collab-share__preview" tabIndex={0}>
                  {proposal.preview.text}
                </pre>
                {proposal.executionError ? (
                  <p className="collab-share__banner collab-share__banner--danger">
                    {proposal.executionError}
                  </p>
                ) : null}
                <div className="collab-share__row">
                  <button
                    className="primary-button"
                    disabled={busy}
                    onClick={() =>
                      void run(
                        async () =>
                          void (await bridge?.approveProposal(
                            projectId,
                            proposal.id,
                          )),
                      )
                    }
                    type="button"
                  >
                    <Icon name="check" />
                    <span>{proposal.executionError ? "Retry" : "Approve"}</span>
                  </button>
                  <button
                    className="secondary-button"
                    disabled={busy}
                    onClick={() =>
                      void run(
                        async () =>
                          void (await bridge?.denyProposal(
                            projectId,
                            proposal.id,
                          )),
                      )
                    }
                    type="button"
                  >
                    <Icon name="close" />
                    <span>Deny</span>
                  </button>
                </div>
              </li>
            ))}
          </ul>
        </section>

        <section
          aria-labelledby="collab-audit-title"
          className="collab-share__section"
        >
          <div className="collab-share__section-head">
            <h3 id="collab-audit-title">Action audit log</h3>
          </div>
          {audit.length === 0 ? (
            <p className="collab-share__empty">No activity yet.</p>
          ) : null}
          <ul className="collab-share__list collab-share__audit">
            {audit.map((entry) => (
              <li className="collab-share__audit-row" key={entry.id}>
                <time dateTime={entry.at}>{formatWhen(entry.at)}</time>
                <span className="collab-share__audit-text">
                  <strong>{entry.actorName}</strong> · {entry.action}
                  {entry.target ? ` · ${entry.target}` : ""}
                </span>
                <span
                  className="collab-share__pill"
                  data-outcome={entry.outcome}
                >
                  {entry.outcome}
                </span>
              </li>
            ))}
          </ul>
        </section>
      </div>
    </Dialog>
  );
}
