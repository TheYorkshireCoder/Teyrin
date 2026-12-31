import { useEffect, useState } from "react";

import { formatRegionalDate } from "../../utils/regional";
import { SettingRow } from "./SettingRow";

export interface PasskeyView {
  readonly addedAt: number;
  readonly id: string;
  readonly lastUsedAt?: number;
  readonly madeOn: "android" | "ios" | "linux" | "mac" | "windows";
}

export interface PasskeyBridge {
  readonly passkeyAdd?: () => Promise<readonly PasskeyView[]>;
  readonly passkeyCancel?: () => Promise<unknown>;
  readonly passkeyList?: () => Promise<readonly PasskeyView[]>;
  readonly passkeyRemove?: (id: string) => Promise<readonly PasskeyView[]>;
}

const MADE_ON: Readonly<Record<PasskeyView["madeOn"], string>> = {
  android: "an Android phone",
  ios: "an iPhone",
  linux: "a Linux computer",
  mac: "a Mac",
  windows: "a Windows computer",
};

const date = (when: number) =>
  formatRegionalDate(new Date(when), undefined, { dateStyle: "medium" });

/** The passkeys that sign this person in to their plan on a new device. */
export function PasskeyRows({
  bridge,
  busy,
  onRun,
  waiting,
}: {
  readonly bridge: PasskeyBridge;
  readonly busy: boolean;
  /** Runs one action at a time and shows what went wrong. */
  readonly onRun: (work: () => Promise<string>, inBrowser?: boolean) => void;
  readonly waiting: boolean;
}) {
  const [passkeys, setPasskeys] = useState<readonly PasskeyView[]>([]);
  useEffect(() => {
    void bridge
      .passkeyList?.()
      .then(setPasskeys)
      .catch(() => undefined);
  }, [bridge]);
  const { passkeyAdd, passkeyRemove } = bridge;
  if (!passkeyAdd || !passkeyRemove) return null;
  return (
    <>
      <SettingRow
        detail={
          passkeys.length > 0
            ? "On a new device, choose Sign in with a passkey. Your plan and chats arrive without a code."
            : "Sign in on your other devices with your fingerprint, face or PIN, with no code to copy. It also unlocks your chats there, and Teyrin can't open them."
        }
        title="Passkeys"
      >
        <button
          className="secondary-button"
          disabled={busy}
          onClick={() =>
            onRun(async () => {
              setPasskeys(await passkeyAdd());
              return "Passkey added. On your other devices, choose Sign in with a passkey.";
            }, true)
          }
          type="button"
        >
          {passkeys.length > 0 ? "Add another" : "Add a passkey"}
        </button>
      </SettingRow>
      {waiting && <BrowserWait bridge={bridge} />}
      {passkeys.map((passkey) => (
        <SettingRow
          detail={
            passkey.lastUsedAt
              ? `Last used ${date(passkey.lastUsedAt)}.`
              : "Not used to sign in yet."
          }
          key={passkey.id}
          title={`Added ${date(passkey.addedAt)} on ${MADE_ON[passkey.madeOn]}`}
        >
          <button
            aria-label={`Remove the passkey added ${date(passkey.addedAt)} on ${MADE_ON[passkey.madeOn]}`}
            className="secondary-button"
            disabled={busy}
            onClick={() =>
              onRun(async () => {
                setPasskeys(await passkeyRemove(passkey.id));
                return "Passkey removed.";
              })
            }
            type="button"
          >
            Remove
          </button>
        </SettingRow>
      ))}
    </>
  );
}

/** The browser may have been closed, so there is always a way out. */
export function BrowserWait({ bridge }: { readonly bridge: PasskeyBridge }) {
  return (
    <SettingRow
      detail="Teyrin carries on by itself when you're done."
      title="Finish in your browser"
    >
      <button
        className="secondary-button"
        onClick={() => void bridge.passkeyCancel?.()}
        type="button"
      >
        Cancel
      </button>
    </SettingRow>
  );
}
