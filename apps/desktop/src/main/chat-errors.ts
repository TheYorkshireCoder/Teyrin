const DEFAULT_CHAT_ERROR =
  "Teyrin could not complete this request. Check the selected route and try again.";

/** Nothing is connected at all, so nothing was refused for privacy. */
export const NO_AI_CONNECTED_MESSAGE =
  "No AI is connected yet. Connect one to start chatting.";

const MALFORMED_TOOL_DATA_ERROR =
  "The model returned malformed tool data. Try again or switch to a different model in Models.";

const MALFORMED_STREAM_ERROR =
  "The provider sent an unexpected or incomplete response stream. Try again or switch to a different model.";

const CONVERSATION_CHANGED_ERROR =
  "This conversation changed while the request was running. Try sending your message again.";

const RECOVERY_UNAVAILABLE_ERROR =
  "The previous request could not be resumed safely. Start a new message to try again.";

const LOOP_CODE_MESSAGES = new Map<string, string>([
  [
    "companion_project_forbidden",
    "This paired companion device does not have permission for that project. Switch to an allowed project or update device permissions in Settings.",
  ],
  [
    "build_plan_changed",
    "The build plan or project files changed after approval. Review and approve the updated build plan before starting.",
  ],
  [
    "cloud_build_budget_exceeded",
    "This cloud build would exceed your configured build spending limit. Adjust your build budget in Settings or choose a local build.",
  ],
  [
    "cost_budget_exceeded",
    "This request reached your per-request spending limit. You can raise the spending limit in Settings and try again.",
  ],
  [
    "budget_exceeded",
    "This request reached its usage budget before finishing. Try a shorter request, or adjust your limits in Settings.",
  ],
  [
    "provider_budget_exceeded",
    "The model's response exceeded the allowed size or usage limit for this request. Try asking for a shorter response.",
  ],
  [
    "token_budget_exceeded",
    "This conversation or request reached the token limit for a single run. Start a shorter follow-up or a new chat.",
  ],
  [
    "model_round_limit",
    "Teyrin reached the maximum number of thinking rounds for one request. Try breaking the task into smaller steps.",
  ],
  [
    "tool_total_limit",
    "Teyrin reached the maximum number of tool calls allowed for one request. Try narrowing your request or breaking it into smaller steps.",
  ],
  [
    "tool_round_limit",
    "The model requested too many tool actions at once. Try narrowing your request or switching to a different model.",
  ],
  [
    "tool_result_budget",
    "The tools returned too much data for one request. Try narrowing your search or asking about fewer items at a time.",
  ],
  [
    "tool_result_missing",
    "A tool finished without returning a result. Try your request again.",
  ],
  [
    "wall_clock_limit",
    "This request timed out before finishing. Try a simpler request or try again shortly.",
  ],
  [
    "session_expired",
    "Your desktop session expired. Try sending your message again, or restart Teyrin if the problem persists.",
  ],
  [
    "prior_loop_pending",
    "A previous request in this chat is still finishing. Wait a moment or start a new chat.",
  ],
  [
    "route_continuity_denied",
    "The selected model or provider changed while this request was running, so Teyrin stopped it for safety. Send your message again to use the new route.",
  ],
  [
    "route_invalid",
    "The selected model route is no longer valid. Check your model selection in Models and try again.",
  ],
  [
    "classification_route_ineligible",
    "This message looks private, and the chosen model may not see private files. Allow it in Models & Keys, or switch to a local model.",
  ],
  [
    "provider_incomplete",
    "The model's connection ended before it finished answering. Try sending your message again.",
  ],
  [
    "provider_empty_final",
    "The model finished without returning an answer. Try sending your message again or switch models.",
  ],
  [
    "provider_finish_mismatch",
    "The model returned a malformed response while using tools. Try again or switch to a different model.",
  ],
  [
    "provider_finish_invalid",
    "The model returned an unusable response. Try again or switch to a different model.",
  ],
  ["provider_tool_stream_invalid", MALFORMED_TOOL_DATA_ERROR],
  ["provider_duplicate_tool_call", MALFORMED_TOOL_DATA_ERROR],
  [
    "provider_delta_invalid",
    "The model sent a corrupted stream response. Try again or switch to a different model.",
  ],
  [
    "provider_delta_mismatch",
    "The model's streamed response did not match its final message. Try sending your message again.",
  ],
  [
    "provider_request_mismatch",
    "The provider returned a mismatched response stream. Try sending your message again.",
  ],
  [
    "provider_event_after_final",
    "The provider sent unexpected data after finishing its response. Try sending your message again.",
  ],
  [
    "provider_model_mismatch",
    "The provider responded with a different model than requested, so Teyrin blocked it. Check Models and try again.",
  ],
  [
    "provider_request_mutated",
    "The request could not be verified after sending it to the provider. Try again or switch models.",
  ],
  [
    "cost_estimate_invalid",
    "Teyrin could not verify the usage cost reported by the provider. Try again or switch models.",
  ],
  [
    "citation_permission_invalid",
    "A source used for this answer is no longer accessible. Reconnect the source or try again.",
  ],
  ["conversation_anchor_missing", CONVERSATION_CHANGED_ERROR],
  ["conversation_anchor_invalid", CONVERSATION_CHANGED_ERROR],
  ["recovery_missing_run", RECOVERY_UNAVAILABLE_ERROR],
  ["recovery_terminal_run", RECOVERY_UNAVAILABLE_ERROR],
  ["recovery_incomplete_boundary", RECOVERY_UNAVAILABLE_ERROR],
  ["recovery_anchor_invalid", RECOVERY_UNAVAILABLE_ERROR],
  ["parent_run_mismatch", RECOVERY_UNAVAILABLE_ERROR],
]);

const KNOWN_EXACT_MESSAGES = new Map<string, string>([
  // Confirmation, cancellation, and timeouts
  ["Confirmation was cancelled.", "Confirmation was cancelled."],
  ["The bounded chat loop was cancelled.", "The request was cancelled."],
  ["Provider stream was cancelled.", "The request was cancelled."],
  ["Research was cancelled.", "The chat request was cancelled."],
  ["Research timed out.", "The chat request timed out. Try again shortly."],
  [
    "Provider request timed out.",
    "The model took too long to respond and timed out. Try again shortly or switch to a faster model.",
  ],

  // Provider / route / configuration / classification checks
  [
    "The selected provider is not eligible for the scoped request data.",
    "The selected provider is not eligible for the scoped request data.",
  ],
  [NO_AI_CONNECTED_MESSAGE, NO_AI_CONNECTED_MESSAGE],
  [
    "No approved provider route is configured.",
    "No approved provider route is configured.",
  ],
  [
    "The selected provider is not configured. Add its API key in Models before starting a chat.",
    "The selected provider is not configured. Add its API key in Models before starting a chat.",
  ],
  [
    "A request-scoped provider credential is required.",
    "The selected provider is not configured. Add its API key in Models before starting a chat.",
  ],
  [
    "The selected model is no longer enabled.",
    "The selected model is no longer enabled. Choose an enabled model in Models and try again.",
  ],
  [
    "Model is not approved by the endpoint profile.",
    "The selected model is not enabled on this provider. Check Models and pick an available model.",
  ],
  [
    "Endpoint profile model is invalid.",
    "One of the enabled model identifiers on this provider is invalid. Review your enabled models in Models and try again.",
  ],
  [
    "A model choice requires an explicit provider route.",
    "The selected model needs a provider route. Choose a model in Models and try again.",
  ],
  [
    "Provider routing did not complete before dispatch.",
    "Teyrin could not pick a model route for this request. Check Models and try again.",
  ],
  [
    "Provider endpoint must use HTTPS unless it is loopback.",
    "The configured provider endpoint must use HTTPS (or a private address on this computer). Check your provider settings in Models.",
  ],
  [
    "The model failed and no other eligible model is configured.",
    "The selected model failed and no other eligible model is configured. Check Models or try again shortly.",
  ],
  [
    "The model route failed and no other route is available.",
    "The selected model failed and no backup model is available. Check Models or try again shortly.",
  ],
  [
    "All your models have reached their limits for now. Add another model in Models & Keys, or try again after your limit resets.",
    "All your models have reached their limits for now. Add another model in Models & Keys, or try again after your limit resets.",
  ],
  [
    "Provider endpoint is not eligible for restricted data.",
    "This request contains restricted data, which can only be sent to a local model. Switch to a local model in Models and try again.",
  ],
  [
    "Your ChatGPT or Gemini plan is not used while you are away unless you allow it. Allow it on the Automations screen, or add an API key or a model on this computer.",
    "Your ChatGPT or Gemini plan is not used while you are away unless you allow it. Allow it on the Automations screen, or add an API key or a model on this computer.",
  ],
  [
    "Claude plans are never used in automations. Choose another model, or add an API key, a Teyrin plan or a model on this computer.",
    "Claude plans are never used in automations. Choose another model, or add an API key, a Teyrin plan or a model on this computer.",
  ],
  [
    "Provider endpoint is not eligible for confidential data.",
    "This request contains confidential data, which is not allowed on the selected cloud route. Switch to a zero-retention or local model in Models and try again.",
  ],
  [
    "Provider endpoint is not eligible for internal data.",
    "The selected provider is not eligible for the sensitivity level of this request. Choose an eligible model in Models and try again.",
  ],
  [
    "Provider endpoint is not eligible for public data.",
    "The selected provider is not eligible for the sensitivity level of this request. Choose an eligible model in Models and try again.",
  ],
  [
    "Provider endpoint does not satisfy requested zero retention.",
    "The selected provider does not support zero data retention for this sensitive request. Choose a zero-retention or local model in Models and try again.",
  ],
  [
    "Your picture was added, but no model that can see pictures may see private files yet. Allow one in Settings → Models & Keys, or switch to a local model that can see pictures.",
    "Your picture was added, but no model that can see pictures may see private files yet. Allow one in Settings → Models & Keys, or switch to a local model that can see pictures.",
  ],
  [
    "Your image uploaded, but the selected model does not support viewing images. Switch to Auto or pick a vision-capable model.",
    "Your image uploaded, but the selected model does not support viewing images. Switch to Auto or pick a vision-capable model.",
  ],
  [
    "Your picture was added, but none of your models can see pictures. Add one that can in Settings → Models & Keys.",
    "Your picture was added, but none of your models can see pictures. Add one that can in Settings → Models & Keys.",
  ],

  // Web research configuration & eligibility
  [
    "Web search is unavailable. Connect OpenRouter or add an optional research-provider key in Models.",
    "Web search is unavailable. Connect OpenRouter or add an optional research-provider key in Models.",
  ],
  [
    "The selected research provider is not configured. Add its key in Models before starting research.",
    "The selected research provider is not configured. Add its key in Models before starting research.",
  ],
  [
    "Enable at least one OpenRouter model before using web search.",
    "Enable at least one OpenRouter model before using web search.",
  ],
  [
    "Web research is not eligible for the classified query.",
    "Web search is not allowed for sensitive data in this request. Remove sensitive details or turn off web search and try again.",
  ],

  // Prompt, token, and stream limits from model-fabric / founder-runtime
  [
    "Provider prompt exceeds approved token limit.",
    "Your message and conversation history are too long for this model's context limit. Start a new chat or shorten your message.",
  ],
  [
    "Provider completion exceeds approved token limit.",
    "The model's response exceeded the maximum length allowed for one reply. Ask for a shorter response or break it into parts.",
  ],
  ["Chat prompt is required.", "Enter a message before sending."],
  [
    "Chat prompt exceeds the local safety limit.",
    "Your message is too long for a single prompt. Shorten it and try again.",
  ],
  [
    "This conversation already has an active run.",
    "This conversation already has a response in progress. Wait for it to finish or cancel it first.",
  ],
  [
    "Chat retry limit has been reached.",
    "This message has reached the maximum number of automatic retries. Try sending a new message.",
  ],
  [
    "Authenticated desktop session is unavailable or expired.",
    "Your desktop session is unavailable or expired. Restart Teyrin and try again.",
  ],
  [
    "The active workspace changed before work could start.",
    "The active workspace changed before this request could start. Send your message again.",
  ],

  // Provider stream & protocol errors from openai-compatible.ts
  [
    "Provider returned an empty streaming response.",
    "The model returned an empty response. Try sending your message again.",
  ],
  [
    "Provider emitted an in-stream error.",
    "The provider reported an error while generating the response. Try again shortly or switch models.",
  ],
  [
    "Provider filtered the response stream.",
    "The selected provider's safety filter blocked or cut off this response. Try rephrasing or switch to a different model.",
  ],
  [
    "Provider model unsupported.",
    "That model isn't supported by your current subscription plan. Pick another model or switch to Auto.",
  ],
  [
    "Provider CLI authentication required.",
    "This signed-in subscription tool isn't signed in yet. Open a terminal, sign in, and try again.",
  ],
  [
    "Provider authentication required.",
    "This signed-in subscription tool isn't signed in yet. Open a terminal, sign in, and try again.",
  ],
  [
    "Provider rate limit reached.",
    "Your subscription hit a temporary rate or usage limit. Try again shortly or switch to another model.",
  ],
  [
    "Provider is temporarily overloaded.",
    "The AI service is temporarily overloaded. Try again in a moment or switch models.",
  ],
  [
    "Prompt exceeded provider context limit.",
    "This conversation grew too large for the selected model. Start a fresh chat or switch to a larger-context model.",
  ],
  [
    "Provider stream exceeds approved limits.",
    "The provider's response exceeded Teyrin's safety size limit. Ask for a shorter response or try again.",
  ],
  [
    "Provider stream exceeds approved limits (bytes).",
    "The provider's response exceeded Teyrin's safety size limit. Ask for a shorter response or try again.",
  ],
  [
    "Provider stream exceeds approved limits (line).",
    "The provider's response exceeded Teyrin's safety size limit. Ask for a shorter response or try again.",
  ],
  [
    "Provider stream exceeds approved limits (event).",
    "The provider's response exceeded Teyrin's safety size limit. Ask for a shorter response or try again.",
  ],
  [
    "Direct DeepSeek thinking-mode reasoning output is unsupported for tool requests.",
    "Direct DeepSeek thinking mode is not supported for tool requests. Switch to a non-thinking model or route and try again.",
  ],
  ["Provider emitted an invalid streaming event.", MALFORMED_STREAM_ERROR],
  ["Provider stream ended without a terminal event.", MALFORMED_STREAM_ERROR],
  [
    "Provider emitted multiple stream terminal markers.",
    MALFORMED_STREAM_ERROR,
  ],
  [
    "Provider emitted output after a stream terminal marker.",
    MALFORMED_STREAM_ERROR,
  ],
  ["Provider emitted multiple completion choices.", MALFORMED_STREAM_ERROR],
  [
    "Provider emitted an unsupported completion choice.",
    MALFORMED_STREAM_ERROR,
  ],
  ["Provider emitted output after a terminal event.", MALFORMED_STREAM_ERROR],
  ["Provider emitted multiple terminal events.", MALFORMED_STREAM_ERROR],
  ["Provider declared tool calls without a call.", MALFORMED_TOOL_DATA_ERROR],
  [
    "Provider tool calls do not match the finish reason.",
    MALFORMED_TOOL_DATA_ERROR,
  ],
  ["Provider requested an unavailable tool.", MALFORMED_TOOL_DATA_ERROR],
  [
    "Provider emitted a tool call when tool choice is none.",
    MALFORMED_TOOL_DATA_ERROR,
  ],
  [
    "Provider emitted a tool call outside the selected tool.",
    MALFORMED_TOOL_DATA_ERROR,
  ],
  [
    "Provider emitted parallel tool calls when disabled.",
    MALFORMED_TOOL_DATA_ERROR,
  ],
  [
    "Provider did not satisfy the required tool choice.",
    MALFORMED_TOOL_DATA_ERROR,
  ],
  [
    "Provider emitted a tool call without an offered manifest.",
    MALFORMED_TOOL_DATA_ERROR,
  ],
  ["Provider emitted an invalid tool-call index.", MALFORMED_TOOL_DATA_ERROR],
  [
    "Provider emitted an incomplete tool-call start.",
    MALFORMED_TOOL_DATA_ERROR,
  ],
  ["Provider emitted a duplicate tool-call ID.", MALFORMED_TOOL_DATA_ERROR],
  [
    "Provider changed a streamed tool-call identity.",
    MALFORMED_TOOL_DATA_ERROR,
  ],
  [
    "Provider tool-call arguments exceed approved limits.",
    MALFORMED_TOOL_DATA_ERROR,
  ],

  // Provider failed event codes from chat-loop.ts
  [
    "Provider request failed: rate_limited.",
    "The selected provider is rate-limiting requests right now. Wait a moment and try again.",
  ],
  [
    "Provider request failed: unavailable.",
    "The selected provider is temporarily unavailable. Try again shortly.",
  ],
  [
    "Provider request failed: network.",
    "A network error interrupted the request to the selected provider. Check your connection and try again.",
  ],
  [
    "Provider request failed: provider.",
    "The selected provider rejected this request. Check Models and try again.",
  ],

  // Exact messages from ChatLoopFailureError (in case an Error is constructed
  // without the ChatLoopFailureError name/code properties)
  [
    "The chat loop reached its cost budget.",
    LOOP_CODE_MESSAGES.get("cost_budget_exceeded")!,
  ],
  [
    "The chat loop reached its provider budget.",
    LOOP_CODE_MESSAGES.get("budget_exceeded")!,
  ],
  [
    "Provider response exceeded the issued provider budget.",
    LOOP_CODE_MESSAGES.get("provider_budget_exceeded")!,
  ],
  [
    "The chat loop reached its token budget.",
    LOOP_CODE_MESSAGES.get("token_budget_exceeded")!,
  ],
  [
    "The chat loop reached its model-round limit.",
    LOOP_CODE_MESSAGES.get("model_round_limit")!,
  ],
  [
    "The chat loop reached its tool-call limit.",
    LOOP_CODE_MESSAGES.get("tool_total_limit")!,
  ],
  [
    "The model proposed too many tool calls in one round.",
    LOOP_CODE_MESSAGES.get("tool_round_limit")!,
  ],
  [
    "The chat loop reached its tool-result budget.",
    LOOP_CODE_MESSAGES.get("tool_result_budget")!,
  ],
  [
    "Tool execution ended without a result.",
    LOOP_CODE_MESSAGES.get("tool_result_missing")!,
  ],
  [
    "The chat loop reached its wall-clock limit.",
    LOOP_CODE_MESSAGES.get("wall_clock_limit")!,
  ],
  [
    "Desktop chat session has expired.",
    LOOP_CODE_MESSAGES.get("session_expired")!,
  ],
  [
    "Authenticated control-plane session has expired.",
    LOOP_CODE_MESSAGES.get("session_expired")!,
  ],
  [
    "A prior chat loop must be recovered or closed before another can begin.",
    LOOP_CODE_MESSAGES.get("prior_loop_pending")!,
  ],
  [
    "The approved model route changed during this chat loop.",
    LOOP_CODE_MESSAGES.get("route_continuity_denied")!,
  ],
  [
    "The main-owned model route is invalid.",
    LOOP_CODE_MESSAGES.get("route_invalid")!,
  ],
  [
    "The main-owned model route identity is invalid.",
    LOOP_CODE_MESSAGES.get("route_invalid")!,
  ],
  [
    "Provider stream ended before a final response.",
    LOOP_CODE_MESSAGES.get("provider_incomplete")!,
  ],
  [
    "Provider completed without a final response.",
    LOOP_CODE_MESSAGES.get("provider_empty_final")!,
  ],
  [
    "Provider returned tool calls with a final response.",
    LOOP_CODE_MESSAGES.get("provider_finish_mismatch")!,
  ],
  [
    "Provider did not produce a usable bounded-loop response.",
    LOOP_CODE_MESSAGES.get("provider_finish_invalid")!,
  ],
  [
    "Provider sent tool arguments before the tool call.",
    MALFORMED_TOOL_DATA_ERROR,
  ],
  ["Provider changed a streamed tool call.", MALFORMED_TOOL_DATA_ERROR],
  [
    "Provider left an incomplete tool call in its stream.",
    MALFORMED_TOOL_DATA_ERROR,
  ],
  ["Provider changed a completed tool call.", MALFORMED_TOOL_DATA_ERROR],
  ["Provider repeated a tool call identifier.", MALFORMED_TOOL_DATA_ERROR],
  ["Provider completed a tool call twice.", MALFORMED_TOOL_DATA_ERROR],
  [
    "Provider reused a historical tool call identifier.",
    MALFORMED_TOOL_DATA_ERROR,
  ],
  [
    "Provider emitted an invalid text delta.",
    LOOP_CODE_MESSAGES.get("provider_delta_invalid")!,
  ],
  [
    "Provider text deltas did not match its final response.",
    LOOP_CODE_MESSAGES.get("provider_delta_mismatch")!,
  ],
  [
    "Provider emitted an event for a different request.",
    LOOP_CODE_MESSAGES.get("provider_request_mismatch")!,
  ],
  [
    "Provider emitted an event after its final response.",
    LOOP_CODE_MESSAGES.get("provider_event_after_final")!,
  ],
  [
    "Provider completed with a different model.",
    LOOP_CODE_MESSAGES.get("provider_model_mismatch")!,
  ],
  [
    "Provider mutated the canonical model request.",
    LOOP_CODE_MESSAGES.get("provider_request_mutated")!,
  ],
  [
    "The model usage or cost estimate is invalid.",
    LOOP_CODE_MESSAGES.get("cost_estimate_invalid")!,
  ],
  [
    "The model cost estimate is invalid.",
    LOOP_CODE_MESSAGES.get("cost_estimate_invalid")!,
  ],
  [
    "A citation lost its active permission before completion.",
    LOOP_CODE_MESSAGES.get("citation_permission_invalid")!,
  ],
  ["The canonical user message is unavailable.", CONVERSATION_CHANGED_ERROR],
  [
    "The new conversation message could not be projected.",
    CONVERSATION_CHANGED_ERROR,
  ],
  [
    "The final conversation message could not be projected.",
    CONVERSATION_CHANGED_ERROR,
  ],
  [
    "The bounded chat loop no longer has an active conversation anchor.",
    CONVERSATION_CHANGED_ERROR,
  ],
  ["Chat loop recovery record is unavailable.", RECOVERY_UNAVAILABLE_ERROR],
  ["A terminal chat loop cannot be replayed.", RECOVERY_UNAVAILABLE_ERROR],
  [
    "Chat loop recovery fails closed at an incomplete provider or tool boundary.",
    RECOVERY_UNAVAILABLE_ERROR,
  ],
  [
    "Chat loop recovery cannot verify the active conversation anchor.",
    RECOVERY_UNAVAILABLE_ERROR,
  ],
  ["The parent chat attempt is unavailable.", RECOVERY_UNAVAILABLE_ERROR],
]);

function chatLoopFailureInfo(
  error: unknown,
): { readonly code: string; readonly retryable: boolean } | undefined {
  if (!(error instanceof Error) || error.name !== "ChatLoopFailureError") {
    return undefined;
  }
  if (!("code" in error)) return undefined;
  const candidate = error as { code: unknown; retryable?: unknown };
  if (typeof candidate.code !== "string") return undefined;
  return {
    code: candidate.code,
    retryable: candidate.retryable === true,
  };
}

function isAbortError(error: unknown): boolean {
  if (!error || typeof error !== "object" || !("name" in error)) return false;
  const { name } = error as { name: unknown };
  return name === "AbortError" || name === "ChatLoopCancelledError";
}

function networkCauseCode(error: unknown): string | undefined {
  if (!(error instanceof Error) || !("cause" in error)) return undefined;
  const { cause } = error as { cause: unknown };
  if (!cause || typeof cause !== "object" || !("code" in cause)) {
    return undefined;
  }
  const { code } = cause as { code: unknown };
  return typeof code === "string" ? code : undefined;
}

function safeFetchError(error: Error): string | undefined {
  if (error.message !== "fetch failed") return undefined;
  const code = networkCauseCode(error);
  if (code === "ECONNREFUSED") {
    return "Could not connect to the selected provider. If you are using a local model such as Ollama, make sure it is running and try again.";
  }
  if (code === "ENOTFOUND" || code === "EAI_AGAIN") {
    return "Could not reach the selected provider over the network. Check your internet connection and try again.";
  }
  if (
    code === "ETIMEDOUT" ||
    code === "UND_ERR_CONNECT_TIMEOUT" ||
    code === "UND_ERR_HEADERS_TIMEOUT" ||
    code === "UND_ERR_BODY_TIMEOUT"
  ) {
    return "The connection to the selected provider timed out. Check your connection or try again shortly.";
  }
  return "A network error interrupted the request to the selected provider. Check your connection and try again.";
}

const PROVIDER_BAD_REQUEST_REASON_MESSAGES = new Map<string, string>([
  [
    "invalid_model",
    "The selected provider does not recognise this model ID. Open Models to pick an available model and try again.",
  ],
  [
    "context_length",
    "This conversation or message is too long for the selected model's context limit. Start a new chat or shorten your message.",
  ],
  [
    "invalid_max_tokens",
    "The requested reply length limit is outside what the selected model allows. Try again or switch to a different model in Models.",
  ],
  [
    "invalid_tool_schema",
    "The selected model rejected the tool instructions for this request. Try again or switch to a different model in Models.",
  ],
  [
    "unsupported_parameter",
    "The selected model does not support one of the request settings used here. Try switching models in Models.",
  ],
  [
    "bad_request",
    "The selected provider rejected this request. Check Models and try again.",
  ],
]);

function safeProviderStatusError(status: number, reason?: string): string {
  if (status === 400 || status === 422) {
    if (reason) {
      const mapped = PROVIDER_BAD_REQUEST_REASON_MESSAGES.get(reason);
      if (mapped) return mapped;
    }
    return "The selected provider rejected this request. Check Models and try again.";
  }
  if (status === 401) {
    return "The selected provider rejected its saved API key. Re-add it in Models and try again.";
  }
  if (status === 403) {
    return "The selected provider blocked this request. Check your API credits, spending limit, or model access in Models and try again.";
  }
  if (status === 402) {
    return "The selected provider has no API credit or plan allowance left. Top it up, or choose another model.";
  }
  if (status === 404) {
    return "The selected provider does not offer the configured model. Check Models and try again.";
  }
  if (status === 408) {
    return "The selected provider timed out waiting for the request. Try again shortly.";
  }
  if (status === 413) {
    return "The request was too large for the selected provider. Shorten your message or start a new chat.";
  }
  if (status === 429) {
    return "The selected provider is rate-limiting requests right now. Wait a moment and try again.";
  }
  if (status >= 500) {
    return "The selected provider is temporarily unavailable. Try again shortly.";
  }
  return "The selected provider rejected this request. Check Models and try again.";
}

function isSafeConfidentialRouteMessage(message: string): boolean {
  return (
    /^This message looks private \([A-Za-z0-9 +(),._-]{1,80}\)(?:, and (?:no (?:other )?cloud model may see private files yet\. Allow one in Models & Keys, or switch to a local model|[A-Za-z0-9 /()&._-]{1,64} may not see private files yet\. Allow [A-Za-z0-9 /()&._-]{1,64} in Models & Keys, or switch models)|\. The approved cloud model hit its usage limit, and no other cloud model may see private files yet\. Allow one in Models & Keys, or switch to a local model)\.$/u.test(
      message,
    ) ||
    message ===
      "The selected provider could not complete this request. Check Models & Keys or switch models."
  );
}

const SAFE_PROVIDER_STREAM_ERROR_TOKENS = new Set<string>([
  "aborted",
  "api_error",
  "authentication_error",
  "bad_gateway",
  "bad_request",
  "billing_not_active",
  "capacity_exceeded",
  "connection_error",
  "content_filter",
  "content_filter_error",
  "context_length_exceeded",
  "deadline_exceeded",
  "empty_stream",
  "failed_precondition",
  "forbidden",
  "gateway_timeout",
  "insufficient_quota",
  "internal_error",
  "invalid_api_key",
  "invalid_argument",
  "invalid_json",
  "invalid_max_tokens",
  "invalid_model",
  "invalid_request_error",
  "invalid_tool_schema",
  "model_not_found",
  "model_overloaded",
  "moderation_blocked",
  "network_error",
  "no_endpoints_found",
  "not_found",
  "overloaded_error",
  "payment_required",
  "permission_denied",
  "permission_error",
  "provider_error",
  "quota_exceeded",
  "rate_limit",
  "rate_limit_exceeded",
  "request_timeout",
  "resource_exhausted",
  "server_error",
  "service_unavailable",
  "stream_error",
  "timeout",
  "tokens_exceeded",
  "too_many_requests",
  "unauthenticated",
  "unauthorized",
  "unavailable",
  "unsupported_parameter",
  "upstream_error",
]);

function matchSafeProviderStreamErrorDetail(
  message: string,
): string | undefined {
  const prefix = "Provider emitted an in-stream error. (";
  if (!message.startsWith(prefix) || !message.endsWith(")")) {
    return undefined;
  }
  const detail = message.slice(prefix.length, -1);
  if (detail.length === 0 || detail.length > 160) return undefined;
  const segments = detail.split("; ");
  if (segments.length < 1 || segments.length > 3) return undefined;
  for (const segment of segments) {
    const match = /^(code|type|status): ([a-z0-9_]{1,48})$/u.exec(segment);
    if (!match) return undefined;
    const field = match[1]!;
    const token = match[2]!;
    const isHttpStatus = field !== "type" && /^[1-5]\d{2}$/u.test(token);
    if (!isHttpStatus && !SAFE_PROVIDER_STREAM_ERROR_TOKENS.has(token)) {
      return undefined;
    }
  }
  return detail;
}

/** Maps only known user-safe failures. Provider diagnostics can contain secrets. */
/** What went wrong with the plan itself, for someone who never had a key. */
const TEYRIN_PLAN_STATUS_MESSAGES = new Map<string, string>([
  [
    "401",
    "Teyrin could not confirm your plan. Check it in Settings → Plans & Usage, or choose another model.",
  ],
  [
    "402",
    "You have used the AI included in your Teyrin plan for now. See when it resets in Settings → Plans & Usage, or choose another model.",
  ],
]);

export function safeChatError(error: unknown, providerId?: string): string {
  if (providerId === "teyrin" && error instanceof Error) {
    const status = /^Provider request failed with status (\d{3})\b/u.exec(
      error.message,
    )?.[1];
    const planMessage = status && TEYRIN_PLAN_STATUS_MESSAGES.get(status);
    if (planMessage) return planMessage;
  }

  if (isAbortError(error)) {
    return "The request was cancelled.";
  }

  const message = error instanceof Error ? error.message : "";

  if (
    error instanceof Error &&
    (error.name === "RollingSpendCapExceededError" ||
      error.name === "GoogleWorkspaceRouteBlockedError") &&
    error.message.trim().length > 0
  ) {
    return error.message;
  }

  // Typed Google Workspace isolation errors stay human-readable even if wrapped.
  if (
    message.startsWith("Google Workspace data protection ") &&
    message.length <= 500 &&
    !/sk-|AIza|ghp_|Bearer\s/iu.test(message)
  ) {
    return message;
  }

  const loopFailure = chatLoopFailureInfo(error);
  if (loopFailure) {
    const mappedByCode = LOOP_CODE_MESSAGES.get(loopFailure.code);
    if (mappedByCode) return mappedByCode;
    const exactLoopMessage = KNOWN_EXACT_MESSAGES.get(message);
    if (exactLoopMessage) return exactLoopMessage;
    if (isSafeConfidentialRouteMessage(message)) return message;
    if (loopFailure.code === "provider_failed") {
      return loopFailure.retryable
        ? "The selected provider is temporarily unavailable. Try again shortly."
        : "The selected provider could not complete this request. Check Models or try again shortly.";
    }
  }

  const exact = KNOWN_EXACT_MESSAGES.get(message);
  if (exact) return exact;

  if (isSafeConfidentialRouteMessage(message)) {
    return message;
  }

  if (error instanceof Error) {
    const fetchMessage = safeFetchError(error);
    if (fetchMessage) return fetchMessage;
  }

  // A provider stream error may carry only closed identifiers (code/type/
  // status). Surface them instead of collapsing the failure to a generic
  // message; the payload is built from allowlisted tokens/statuses only.
  const providerStreamDetail = matchSafeProviderStreamErrorDetail(message);
  if (providerStreamDetail !== undefined) {
    return `The provider returned an error while generating its response (${providerStreamDetail}). Try again; if it repeats, switch models or check the provider's status.`;
  }

  const providerStatusMatch =
    /^Provider request failed with status (\d{3})(?: \((invalid_model|context_length|invalid_max_tokens|invalid_tool_schema|unsupported_parameter|bad_request)\))?\.$/.exec(
      message,
    );
  if (providerStatusMatch?.[1]) {
    return safeProviderStatusError(
      Number(providerStatusMatch[1]),
      providerStatusMatch[2],
    );
  }

  return DEFAULT_CHAT_ERROR;
}
