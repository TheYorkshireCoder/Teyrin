import { useEffect, useState, type FormEvent } from "react";

import { SettingRow } from "./SettingRow";
import { errorMessage } from "../../types/app";

/**
 * Settings → Safety → Private details. What is typed here goes straight to
 * the main process; this screen only ever gets the names and a hint back.
 */
export function PrivateDetailsCard() {
  const bridge = window.teyrin?.privateDetails;
  const [details, setDetails] = useState<readonly PrivateDetailView[]>([]);
  const [label, setLabel] = useState("");
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void bridge
      ?.list()
      .then((loaded) => {
        if (!cancelled) setDetails(loaded);
      })
      .catch((error: unknown) => {
        if (!cancelled)
          setStatus(`Could not load: ${errorMessage(error, "unknown error")}`);
      });
    return () => {
      cancelled = true;
    };
  }, [bridge]);

  async function change(
    run: () => Promise<readonly PrivateDetailView[]>,
    message: string,
  ) {
    setBusy(true);
    try {
      setDetails(await run());
      setStatus(message);
      return true;
    } catch (error: unknown) {
      setStatus(errorMessage(error, "That could not be saved."));
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function save(event: FormEvent) {
    event.preventDefault();
    if (!bridge) return;
    const saved = await change(
      () => bridge.save({ label, value }),
      `Saved ${label.trim()}.`,
    );
    if (saved) {
      setLabel("");
      setValue("");
    }
  }

  const unavailable = busy || !bridge;

  return (
    <section
      aria-labelledby="private-details-heading"
      className="state-card"
      data-testid="private-details-settings"
    >
      <SettingRow
        detail="Save something forms often ask for, such as a passport number. The AI only ever sees its name; Teyrin fills in the rest after asking you. Encrypted on this computer."
        heading
        id="private-details-heading"
        title="Private details for forms"
      />
      {details.length > 0 && (
        <ul className="setting-items">
          {details.map((detail) => (
            <li key={detail.label}>
              <span>
                {detail.label}{" "}
                <small aria-label="Hidden value">{detail.hint}</small>
              </span>
              <button
                aria-label={`Remove ${detail.label}`}
                className="text-button"
                disabled={unavailable}
                onClick={() =>
                  void change(
                    () => bridge!.remove(detail.label),
                    `Removed ${detail.label}.`,
                  )
                }
                type="button"
              >
                Remove
              </button>
            </li>
          ))}
        </ul>
      )}
      <form className="inline-form" onSubmit={(event) => void save(event)}>
        <input
          aria-label="Name"
          autoComplete="off"
          disabled={unavailable}
          maxLength={60}
          onChange={(event) => setLabel(event.target.value)}
          placeholder="Name, such as Passport number"
          value={label}
        />
        <input
          aria-label="Detail"
          autoComplete="off"
          disabled={unavailable}
          maxLength={500}
          onChange={(event) => setValue(event.target.value)}
          placeholder="The detail itself"
          spellCheck={false}
          type="password"
          value={value}
        />
        <button
          className="secondary-button"
          disabled={unavailable || !label.trim() || !value.trim()}
          type="submit"
        >
          Save
        </button>
      </form>
      {status && (
        <p className="memory-feedback" role="status">
          {status}
        </p>
      )}
    </section>
  );
}
