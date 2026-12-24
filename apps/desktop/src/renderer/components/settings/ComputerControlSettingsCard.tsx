import { useEffect, useState } from "react";

import { errorMessage } from "../../types/app";
import { isMacPlatform } from "../../utils/platform-shortcuts";
import { Switch } from "../Switch";
import { SettingRow } from "./SettingRow";

/**
 * Settings → Safety → Computer control. The main process owns the rule for
 * what counts as routine; this card only switches the two settings.
 */
export function ComputerControlSettingsCard() {
  const bridge = window.teyrin?.computerControl;
  const [settings, setSettings] = useState<ComputerControlSettingsView | null>(
    null,
  );
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  const [permissions, setPermissions] =
    useState<ComputerPermissionsView | null>(null);

  useEffect(() => {
    let cancelled = false;
    void bridge
      ?.getSettings?.()
      .then((loaded) => {
        if (!cancelled) setSettings(loaded);
      })
      .catch((error: unknown) => {
        if (!cancelled)
          setStatus(`Could not load: ${errorMessage(error, "unknown error")}`);
      });
    const readPermissions = () => {
      void bridge
        ?.permissions?.()
        .then((loaded) => {
          if (!cancelled) setPermissions(loaded);
        })
        .catch(() => undefined);
    };
    readPermissions();
    // Coming back from System Settings shows the new state.
    window.addEventListener("focus", readPermissions);
    return () => {
      cancelled = true;
      window.removeEventListener("focus", readPermissions);
    };
  }, [bridge]);

  async function save(next: ComputerControlSettingsView, message: string) {
    if (!bridge?.setSettings) return;
    setBusy(true);
    try {
      setSettings(await bridge.setSettings(next));
      setStatus(message);
    } catch (error: unknown) {
      setStatus(`Could not save: ${errorMessage(error, "unknown error")}`);
    } finally {
      setBusy(false);
    }
  }

  const enabled = settings?.enabled ?? true;
  const autoApprove = settings?.autoApproveRoutine ?? false;
  const unavailable = busy || !settings || !bridge?.setSettings;

  return (
    <section
      className="state-card"
      aria-labelledby="computer-control-heading"
      data-testid="computer-control-settings"
    >
      <SettingRow
        detail="Teyrin can open apps, click and type for you when you ask. Stop, or the stop shortcut, ends it at once."
        heading
        id="computer-control-heading"
        title="Computer control"
      >
        <Switch
          checked={enabled}
          disabled={unavailable}
          label="Computer control"
          onChange={(on) =>
            void save(
              { autoApproveRoutine: autoApprove, enabled: on },
              on
                ? "Computer control is on."
                : "Computer control is off. Teyrin will not use your apps.",
            )
          }
        />
      </SettingRow>
      <SettingRow
        detail={
          isMacPlatform()
            ? "Clicking, typing and scrolling in apps such as Notes or Calculator run without asking. Mail, messages, browsers, passwords, Finder and System Settings still ask, and so does anything that sends, buys or deletes."
            : "Clicking, typing and scrolling in apps such as Notepad or Calculator run without asking. Mail, messages, browsers, passwords, File Explorer and Settings still ask, and so does anything that sends, buys or deletes."
        }
        title="Everyday apps without asking"
      >
        <Switch
          checked={autoApprove}
          disabled={unavailable || !enabled}
          label="Everyday apps without asking"
          onChange={(on) =>
            void save(
              { autoApproveRoutine: on, enabled },
              on
                ? "Everyday apps will run without asking."
                : "Every computer action will ask first.",
            )
          }
        />
      </SettingRow>
      {permissions && permissions.accessibility !== "not_applicable" && (
        <ul
          className="setting-items"
          data-testid="computer-control-permissions"
          aria-label="macOS permissions"
        >
          <PermissionRow
            label="Click and type in apps"
            onOpen={() =>
              void bridge?.openPermissionSettings?.("accessibility")
            }
            state={permissions.accessibility}
            testId="computer-permission-accessibility"
          />
          <PermissionRow
            label="See the screen"
            onOpen={() =>
              void bridge?.openPermissionSettings?.("screenRecording")
            }
            state={permissions.screenRecording}
            testId="computer-permission-screen"
          />
        </ul>
      )}
      {status && (
        <p className="memory-feedback" role="status">
          {status}
        </p>
      )}
    </section>
  );
}

function PermissionRow(props: {
  readonly label: string;
  readonly onOpen: () => void;
  readonly state: ComputerPermissionStateView;
  readonly testId: string;
}) {
  const text =
    props.state === "granted"
      ? "Allowed"
      : props.state === "denied"
        ? "Not allowed: switch on Teyrin in System Settings"
        : props.state === "not_determined"
          ? "macOS will ask the first time"
          : "Unknown";
  return (
    <li data-testid={props.testId} data-state={props.state}>
      <span>
        {props.label} <small>{text}</small>
      </span>
      {props.state !== "granted" && (
        <button
          className="secondary-button"
          onClick={props.onOpen}
          type="button"
        >
          Open System Settings
        </button>
      )}
    </li>
  );
}
