import { useState } from "react";

/** What a plan starts by itself. Said wherever someone subscribes or agrees. */
export const PLAN_COVERS =
  "Your chats, projects, memories and AI model keys sync to your other devices, locked with a key that only your devices hold. Apps you connect also work on your other computers, and on your phone while this computer is off, so Teyrin Cloud keeps an encrypted copy of those sign-ins to use for you. Sending, changing, deleting and paying still ask you first.";

export const STAYS_HERE =
  "Private and Incognito chats, Local-only chats, your files and Google stay on this computer.";

interface PlanExtrasBridge {
  readonly acceptPlanExtras?: (accepted: boolean) => Promise<unknown>;
}

/**
 * For people who subscribed before a plan covered all of this. New subscribers
 * read the same words beside the Subscribe button and are never asked.
 */
export function PlanExtrasNotice({
  onAnswered,
}: {
  readonly onAnswered: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const accept = (window.teyrin as { cloudSync?: PlanExtrasBridge } | undefined)
    ?.cloudSync?.acceptPlanExtras;
  if (!accept) return null;
  const answer = (accepted: boolean) => {
    setBusy(true);
    setError(null);
    accept(accepted)
      .then(onAnswered)
      .catch(() =>
        setError("That did not work. Check your connection and try again."),
      )
      .finally(() => setBusy(false));
  };
  return (
    <div
      aria-label="New in your plan"
      className="backup-confirm-bar plan-extras"
      data-testid="plan-extras-notice"
      role="region"
    >
      <strong>Your plan can now look after all of this for you</strong>
      <span className="muted">
        {PLAN_COVERS} {STAYS_HERE} You can turn any of it off later.
      </span>
      {error && <span role="alert">{error}</span>}
      <div className="backup-actions-row">
        <button
          className="primary-button"
          disabled={busy}
          onClick={() => answer(true)}
          type="button"
        >
          {busy ? "Turning on…" : "Turn it all on"}
        </button>
        <button
          className="text-button"
          disabled={busy}
          onClick={() => answer(false)}
          type="button"
        >
          Leave things as they are
        </button>
      </div>
    </div>
  );
}
