/**
 * Plain-English text for a chat reply that ended without finishing. Kept free
 * of renderer globals so it can be unit-tested.
 */
export function formatPersistedRunError(
  safeErrorCode: string | undefined,
  hasPartialText: boolean,
  explicitErrorMessage?: string,
  modelLabel?: string,
): string {
  const trimmed = explicitErrorMessage?.trim();
  if (trimmed) {
    return trimmed;
  }
  const model = modelLabel?.trim() ? modelLabel.trim() : "The model";
  let reason: string;
  switch (safeErrorCode) {
    case "classification_route_ineligible":
      reason =
        "This step needed something private that the current model may not see. Allow it in Settings, or switch models, then try again.";
      break;
    case "orchestrate_prerequisite_missing":
    case "git_workspace_required":
      reason =
        "Orchestrate requires an open Git repository so local edits can run in an isolated worktree. Open a repository in Code, then try again.";
      break;
    case "restart_interrupted":
      reason =
        "Teyrin restarted before finishing this reply. Retry to continue.";
      break;
    case "cancelled":
      reason =
        "This reply was stopped before finishing. Retry to run it again.";
      break;
    case "provider_failed":
      reason =
        "The selected model could not finish this reply. Retry to try the next available model.";
      break;
    case "wall_clock_limit":
      reason = `${model} took too long and was stopped. Retry to use a faster model.`;
      break;
    case "provider_incomplete":
    case "provider_empty_final":
    case "provider_finish_invalid":
    case "provider_finish_mismatch":
    case "provider_delta_invalid":
    case "provider_tool_stream_invalid":
      reason = `${model} stopped sending its reply part-way. Retry or switch to another model.`;
      break;
    case "model_round_limit":
    case "tool_round_limit":
    case "tool_total_limit":
    case "tool_result_budget":
      reason =
        "This reply used too many steps and was stopped. Try asking for a smaller piece of the task.";
      break;
    case "budget_exceeded":
    case "cost_budget_exceeded":
    case "provider_budget_exceeded":
    case "token_budget_exceeded":
      reason =
        "This reply hit its spending or length limit. Raise the limit in Settings → Safety & Spending, or ask for less.";
      break;
    case "session_expired":
      reason =
        "Your session expired before the reply finished. Retry to continue.";
      break;
    case "chat_start_failed":
    case "chat_runtime_failed":
      reason = `${model} could not finish this reply. Retry or switch to another model.`;
      break;
    default:
      reason = `${model} stopped before finishing this reply. Retry to try again.`;
      break;
  }
  return hasPartialText
    ? `Response interrupted: ${reason} Saved partial output is shown above.`
    : reason;
}
