import { useCallback, useEffect, useState } from "react";

import { errorMessage } from "../../types/app";
import {
  formatRegionalDate,
  formatRegionalDateTime,
  useRegionalPreferences,
} from "../../utils/regional";
import { Icon } from "../../components";
import { isMacPlatform } from "../../utils/platform-shortcuts";

export interface AppUpdateBuildView {
  readonly builtAt?: string;
  readonly commit?: string;
  readonly branch?: string;
  readonly dirty?: boolean;
  readonly version?: string;
}

export interface AppUpdateStatusView {
  readonly schemaVersion: 1;
  readonly state:
    | "unsupported"
    | "blocked"
    | "no_folder"
    | "no_build"
    | "up_to_date"
    | "available";
  readonly message: string;
  readonly current?: AppUpdateBuildView;
  readonly candidate?: AppUpdateBuildView;
  readonly folder?: string;
  readonly folderChosen: boolean;
  /** Teyrin opens the download page; the owner installs it. */
  readonly byHand?: true;
  readonly source?: "release" | "store";
}

export interface UpdateReadyView {
  readonly byHand?: true;
  readonly version: string;
}

interface AppUpdateBridge {
  readonly chooseFolder: () => Promise<
    AppUpdateStatusView | { readonly cancelled: true }
  >;
  readonly install: () => Promise<
    { readonly installing: true } | { readonly opened: true }
  >;
  readonly ready?: () => Promise<UpdateReadyView | null>;
  readonly status: () => Promise<AppUpdateStatusView>;
}

function getAppUpdateBridge(): AppUpdateBridge | undefined {
  const teyrin = window.teyrin as
    { readonly appUpdate?: AppUpdateBridge } | undefined;
  return teyrin?.appUpdate;
}

const UPDATE_CHECK_MS = 60 * 60 * 1_000;

/**
 * The newer released version waiting, if any. Teyrin is often left open for
 * days, so it looks every hour and when the window is used again after one.
 * A look that finds nothing, or no internet, leaves a known version showing.
 */
export function useUpdateReady(): UpdateReadyView | null {
  const [ready, setReady] = useState<UpdateReadyView | null>(null);
  useEffect(() => {
    let lookedAt = 0;
    const look = () => {
      lookedAt = Date.now();
      void getAppUpdateBridge()
        ?.ready?.()
        .then((next) => {
          if (next?.version) setReady(next);
        })
        .catch(() => undefined);
    };
    const lookAgain = () => {
      if (Date.now() - lookedAt >= UPDATE_CHECK_MS) look();
    };
    look();
    const timer = window.setInterval(look, UPDATE_CHECK_MS);
    // Timers stand still while the computer sleeps.
    window.addEventListener("focus", lookAgain);
    window.addEventListener("online", look);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", lookAgain);
      window.removeEventListener("online", look);
    };
  }, []);
  return ready;
}

/** Says a new version is waiting, in the sidebar, with one button to take it. */
export function UpdateNotice({
  byHand = false,
  collapsed,
  onOpenSettings,
  version,
}: {
  readonly byHand?: boolean;
  readonly collapsed: boolean;
  readonly onOpenSettings: () => void;
  readonly version: string;
}) {
  const [later, setLater] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function install() {
    setBusy(true);
    setError(null);
    try {
      const done = await getAppUpdateBridge()?.install();
      if (done && "opened" in done) setBusy(false);
    } catch (cause) {
      const message = errorMessage(cause, "The update couldn't be installed.");
      if (!/cancelled/i.test(message)) setError(message);
      setBusy(false);
    }
  }

  if (collapsed || later === version)
    return (
      <button
        aria-label={`Update to Teyrin ${version}`}
        className="sidebar__nav-item sidebar__update"
        onClick={onOpenSettings}
        title={collapsed ? "Update ready" : undefined}
        type="button"
      >
        <Icon name="arrow-down" />
        {!collapsed && <span>Update ready</span>}
      </button>
    );
  return (
    <section
      aria-label="Update ready"
      className="sidebar__update-card"
      role="status"
    >
      <strong>Teyrin {version} is ready</strong>
      <p>{error ?? "Your chats and settings are kept."}</p>
      <div>
        <button
          className="primary-button"
          disabled={busy}
          onClick={() => void install()}
          type="button"
        >
          {byHand ? "Download" : busy ? "Updating…" : "Update now"}
        </button>
        <button
          className="text-button"
          disabled={busy}
          onClick={() => setLater(version)}
          type="button"
        >
          Later
        </button>
      </div>
    </section>
  );
}

export function describeBuild(build: AppUpdateBuildView | undefined): string {
  if (!build?.commit) return "Not recorded (installed before update support)";
  if (build.version) {
    const date = build.builtAt
      ? formatRegionalDate(new Date(build.builtAt), undefined, {
          dateStyle: "medium",
        })
      : "";
    return `${build.version}${date ? ` · ${date}` : ""}`;
  }
  const when = build.builtAt
    ? formatRegionalDateTime(new Date(build.builtAt), undefined, {
        dateStyle: "medium",
        timeStyle: "short",
      })
    : "unknown time";
  return `${build.commit.slice(0, 7)}${build.branch ? ` · ${build.branch}` : ""} · ${when}${build.dirty ? " · uncommitted changes" : ""}`;
}

export function AppUpdateCard() {
  useRegionalPreferences();
  const bridge = getAppUpdateBridge();
  const [status, setStatus] = useState<AppUpdateStatusView | null>(null);
  const [busy, setBusy] = useState<"check" | "folder" | "install" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [installing, setInstalling] = useState(false);

  const check = useCallback(async () => {
    if (!bridge) return;
    setBusy("check");
    setError(null);
    try {
      setStatus(await bridge.status());
    } catch (cause) {
      setError(errorMessage(cause, "Teyrin couldn't check for updates."));
    } finally {
      setBusy(null);
    }
  }, [bridge]);

  useEffect(() => {
    void check();
  }, [check]);

  async function chooseFolder() {
    if (!bridge) return;
    setBusy("folder");
    setError(null);
    try {
      const result = await bridge.chooseFolder();
      if (!("cancelled" in result)) setStatus(result);
    } catch (cause) {
      setError(errorMessage(cause, "Teyrin couldn't check for updates."));
    } finally {
      setBusy(null);
    }
  }

  async function install() {
    if (!bridge) return;
    setBusy("install");
    setError(null);
    try {
      const done = await bridge.install();
      setInstalling("installing" in done);
    } catch (cause) {
      const message = errorMessage(cause, "The update couldn't be installed.");
      if (!/cancelled/i.test(message)) setError(message);
    } finally {
      setBusy(null);
    }
  }

  if (!bridge) return null;
  const available = status?.state === "available";
  const released = status?.source === "release";
  const fromStore = status?.source === "store";

  async function openStore() {
    try {
      await bridge?.install();
    } catch (cause) {
      setError(errorMessage(cause, "The Microsoft Store couldn't be opened."));
    }
  }

  return (
    <section aria-labelledby="app-update-heading" className="state-card">
      <div className="state-card__head">
        <div>
          <h2 id="app-update-heading">Updates</h2>
          <p className="route-copy">
            {fromStore
              ? "This copy came from the Microsoft Store, which installs new versions for you."
              : released
                ? status.byHand
                  ? "Teyrin looks for a new version every hour and tells you when there is one."
                  : "Teyrin looks for a new version every hour, and installs one only when you say so."
                : !status?.folder
                  ? "How this copy of Teyrin gets new versions."
                  : isMacPlatform()
                    ? "Install a newer Teyrin build from your builds folder in one click. Teyrin only installs builds signed by you, so your Mac keeps its permissions for Teyrin."
                    : "Check this copy's version and install newer builds with the Teyrin installer."}
          </p>
        </div>
      </div>
      <dl className="app-update__facts">
        <dt>This copy</dt>
        <dd>{status ? describeBuild(status.current) : "Checking…"}</dd>
        {status?.candidate ? (
          <>
            <dt>
              {released
                ? "New version"
                : available
                  ? "New build"
                  : "Latest build"}
            </dt>
            <dd>{describeBuild(status.candidate)}</dd>
          </>
        ) : null}
        {status?.folder ? (
          <>
            <dt>Builds folder</dt>
            <dd className="app-update__path" title={status.folder}>
              {status.folder}
              {status.folderChosen ? "" : " (found automatically)"}
            </dd>
          </>
        ) : null}
      </dl>
      {installing ? (
        <p className="route-copy" role="status">
          Installing the update. Teyrin will reopen in a moment.
        </p>
      ) : status ? (
        <p
          className={available ? "route-copy app-update__ready" : "route-copy"}
          role="status"
        >
          {status.message}
        </p>
      ) : null}
      {error ? (
        <div className="conn-alert conn-alert--danger" role="alert">
          {error}
        </div>
      ) : null}
      <div className="action-row">
        {available ? (
          <button
            className="primary-button"
            disabled={busy !== null || installing}
            onClick={() => void install()}
            type="button"
          >
            {status.byHand
              ? "Download update"
              : busy === "install"
                ? "Installing…"
                : "Install update & restart"}
          </button>
        ) : null}
        {fromStore ? (
          <button
            className="secondary-button"
            onClick={() => void openStore()}
            type="button"
          >
            Open the Microsoft Store
          </button>
        ) : (
          <button
            className="secondary-button"
            disabled={busy !== null || installing}
            onClick={() => void check()}
            type="button"
          >
            {busy === "check" ? "Checking…" : "Check for updates"}
          </button>
        )}
        {status && !released && status.folder ? (
          <button
            className="secondary-button"
            disabled={busy !== null || installing}
            onClick={() => void chooseFolder()}
            type="button"
          >
            Change builds folder…
          </button>
        ) : null}
      </div>
      {status?.state === "no_folder" ? (
        <details className="more-options">
          <summary>I build Teyrin myself</summary>
          <div className="action-row">
            <button
              className="secondary-button"
              disabled={busy !== null || installing}
              onClick={() => void chooseFolder()}
              type="button"
            >
              Choose builds folder…
            </button>
          </div>
        </details>
      ) : null}
    </section>
  );
}
