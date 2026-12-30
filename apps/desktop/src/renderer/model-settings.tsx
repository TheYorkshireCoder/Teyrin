import { useEffect, useState } from "react";

import { SettingRow } from "./components/settings/SettingRow";
import { Switch } from "./components/Switch";
import {
  currencySymbolFor,
  resolveActiveDisplayCurrency,
} from "./utils/regional";

/* Money, as shown across Teyrin, and which cloud models may see private files. */

/** "$0.0123", "<$0.0001", or "unknown" when a model's price is not known. */
export function formatUsd(cost: number | undefined): string {
  if (cost === undefined) return "cost unknown";
  const symbol = currencySymbolFor(resolveActiveDisplayCurrency());
  if (cost === 0) return `${symbol}0`;
  if (cost < 0.0001) return `<${symbol}0.0001`;
  return cost < 0.1
    ? `${symbol}${cost.toFixed(4)}`
    : `${symbol}${cost.toFixed(2)}`;
}

export function ConfidentialCloudAccessSettings({
  refreshKey,
}: {
  readonly refreshKey?: string;
}) {
  const [state, setState] = useState<ConfidentialCloudAccessStateView | null>(
    null,
  );
  const [savingId, setSavingId] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    const bridge = window.teyrin?.models?.confidentialAccess;
    if (!bridge) return;
    void bridge
      .get()
      .then((next) => {
        if (active) setState(next);
      })
      .catch(() => {
        if (active) setStatus("This choice is unavailable just now.");
      });
    return () => {
      active = false;
    };
  }, [refreshKey]);

  if (!state) return status ? <p className="route-copy">{status}</p> : null;

  const configured = state.providers.filter((provider) => provider.configured);

  async function toggle(providerId: string, allowed: boolean) {
    const bridge = window.teyrin?.models?.confidentialAccess;
    if (!bridge) return;
    setSavingId(providerId);
    setStatus(null);
    try {
      setState(await bridge.set({ allowed, providerId }));
      setStatus(
        allowed
          ? "Saved. It can see your files, email, code and pasted notes."
          : "Saved. Your files, email, code and pasted notes are no longer sent to it.",
      );
    } catch {
      setStatus("That could not be saved.");
    } finally {
      setSavingId(null);
    }
  }

  return (
    <section
      aria-labelledby="confidential-cloud-heading"
      className="state-card"
    >
      <SettingRow
        detail={
          configured.length === 0
            ? "Once you connect a cloud model you can choose here whether it may see them."
            : "Which cloud models may see your files, email, code and pasted notes. Passwords and private keys are never sent to any of them."
        }
        heading
        id="confidential-cloud-heading"
        title="Private files and notes"
      />
      {configured.map((provider) => (
        <SettingRow key={provider.id} title={provider.provider}>
          <Switch
            checked={provider.allowed}
            disabled={savingId !== null}
            label={`Let ${provider.provider} see private files and notes`}
            onChange={(allowed) => void toggle(provider.id, allowed)}
          />
        </SettingRow>
      ))}
      {status && (
        <p className="memory-feedback" role="status">
          {status}
        </p>
      )}
    </section>
  );
}
