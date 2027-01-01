import { useEffect, useState } from "react";

import { Icon } from "../../components";
import { errorMessage } from "../../types/app";

/**
 * Says up front when automations cannot run because the only models set up are
 * the owner's own plans, and lets the owner allow them here. A Claude plan is
 * never used in automations, so with only that there is nothing to allow.
 */
export function PlanForAutomations() {
  const [blockedBy, setBlockedBy] = useState<
    "claude_only" | "plan_not_allowed" | undefined
  >();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let current = true;
    void window.teyrin?.toolApprovals?.subscriptionGuardrail
      ?.get()
      .then((state) => {
        if (current) setBlockedBy(state.automationsBlockedBy);
      })
      .catch(() => undefined);
    return () => {
      current = false;
    };
  }, []);

  if (!blockedBy) return null;

  async function allow() {
    const set = window.teyrin?.toolApprovals?.subscriptionGuardrail?.set;
    if (!set) return;
    setBusy(true);
    setError(null);
    try {
      const next = await set(false);
      if (!next.blockUnattended) setBlockedBy(undefined);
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
          (blockedBy === "claude_only"
            ? "Automations cannot run yet. Claude plans are never used in automations. Add an API key, a Teyrin plan or a model on this computer in Models & Keys."
            : "Automations cannot run yet. They would use your own AI plan while you are away, so it is your choice. Some plans limit automatic use.")}
      </span>
      {blockedBy === "plan_not_allowed" && (
        <button
          className="text-button"
          disabled={busy}
          onClick={() => void allow()}
          type="button"
        >
          Allow my plan
        </button>
      )}
    </div>
  );
}
