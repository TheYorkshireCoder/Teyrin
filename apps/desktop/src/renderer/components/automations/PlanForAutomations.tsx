import { useEffect, useState } from "react";

import { Icon } from "../../components";
import { errorMessage } from "../../types/app";

/**
 * Says up front when automations cannot run because the only models set up are
 * the owner's own plans, and lets the owner allow them here.
 */
export function PlanForAutomations() {
  const [blocked, setBlocked] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let current = true;
    void window.teyrin?.toolApprovals?.subscriptionGuardrail
      ?.get()
      .then((state) => {
        if (current) setBlocked(state.automationsBlocked === true);
      })
      .catch(() => undefined);
    return () => {
      current = false;
    };
  }, []);

  if (!blocked) return null;

  async function allow() {
    const set = window.teyrin?.toolApprovals?.subscriptionGuardrail?.set;
    if (!set) return;
    setBusy(true);
    setError(null);
    try {
      const next = await set(false);
      setBlocked(next.blockUnattended);
    } catch (cause) {
      setError(errorMessage(cause, "That could not be changed."));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="notice" data-tone="warning" role="status">
      <Icon name="warning" />
      <span>
        {error ??
          "Automations cannot run yet. They would use your own AI plan while you are away, so it is your choice. Some plans limit automatic use."}
      </span>
      <button
        className="text-button"
        disabled={busy}
        onClick={() => void allow()}
        type="button"
      >
        Allow my plan
      </button>
    </div>
  );
}
