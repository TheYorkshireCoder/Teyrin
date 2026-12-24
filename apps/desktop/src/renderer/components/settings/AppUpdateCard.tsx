import { useCallback, useEffect, useState } from "react";

import { DATE_LOCALE, errorMessage } from "../../types/app";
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
  readonly source?: "release";
}

interface AppUpdateBridge {
  readonly chooseFolder: () => Promise<
    AppUpdateStatusView | { readonly cancelled: true }
  >;
  readonly install: () => Promise<{ readonly installing: true }>;
  readonly ready?: () => Promise<{ readonly version: string } | null>;
  readonly status: () => Promise<AppUpdateStatusView>;
}

function getAppUpdateBridge(): AppUpdateBridge | undefined {
  const teyrin = window.teyrin as
    { readonly appUpdate?: AppUpdateBridge } | undefined;
  return teyrin?.appUpdate;
}

const UPDATE_CHECK_MS = 24 * 60 * 60 * 1_000;

/** The newer released version waiting, if any. Looks on opening, then daily. */
export function useUpdateReady(): string | null {
  const [version, setVersion] = useState<string | null>(null);
  useEffect(() => {
    const look = () =>
      void getAppUpdateBridge()
        ?.ready?.()
        .then((next) => setVersion(next?.version ?? null))
        .catch(() => undefined);
    look();
    const timer = window.setInterval(look, UPDATE_CHECK_MS);
    return () => window.clearInterval(timer);
  }, []);
  return version;
}

export function describeBuild(build: AppUpdateBuildView | undefined): string {
  if (!build?.commit) return "Not recorded (installed before update support)";
  if (build.version) {
    const date = build.builtAt
      ? new Date(build.builtAt).toLocaleDateString(DATE_LOCALE, {
          dateStyle: "medium",
        })
      : "";
    return `${build.version}${date ? ` · ${date}` : ""}`;
  }
  const when = build.builtAt
    ? new Date(build.builtAt).toLocaleString(DATE_LOCALE, {
        dateStyle: "medium",
        timeStyle: "short",
      })
    : "unknown time";
  return `${build.commit.slice(0, 7)}${build.branch ? ` · ${build.branch}` : ""} · ${when}${build.dirty ? " · uncommitted changes" : ""}`;
}

export function AppUpdateCard() {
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
      await bridge.install();
      setInstalling(true);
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

  return (
    <section aria-labelledby="app-update-heading" className="state-card">
      <div className="state-card__head">
        <div>
          <h2 id="app-update-heading">Updates</h2>
          <p className="route-copy">
            {released
              ? "Teyrin looks for a new version once a day, and installs one only when you say so."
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
            {busy === "install" ? "Installing…" : "Install update & restart"}
          </button>
        ) : null}
        <button
          className="secondary-button"
          disabled={busy !== null || installing}
          onClick={() => void check()}
          type="button"
        >
          {busy === "check" ? "Checking…" : "Check for updates"}
        </button>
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
