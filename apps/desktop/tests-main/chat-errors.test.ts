import assert from "node:assert/strict";
import test from "node:test";

import { safeChatError } from "../src/main/chat-errors.js";

function loopError(
  code: string,
  message: string,
  retryable = false,
): Error & { code: string; retryable: boolean } {
  const error = new Error(message) as Error & {
    code: string;
    retryable: boolean;
  };
  error.name = "ChatLoopFailureError";
  error.code = code;
  error.retryable = retryable;
  return error;
}

test("safeChatError maps companion and cloud build loop codes to plain-English messages", () => {
  const canary = "raw-message-canary-should-not-leak";
  const stackTrace =
    "ChatLoopFailureError: boom\n    at somewhere (file.ts:1:1)";
  const cases: Array<{ code: string; expected: string }> = [
    {
      code: "companion_project_forbidden",
      expected:
        "This paired companion device does not have permission for that project. Switch to an allowed project or update device permissions in Settings.",
    },
    {
      code: "build_plan_changed",
      expected:
        "The build plan or project files changed after approval. Review and approve the updated build plan before starting.",
    },
    {
      code: "cloud_build_budget_exceeded",
      expected:
        "This cloud build would exceed your configured build spending limit. Adjust your build budget in Settings or choose a local build.",
    },
  ];
  for (const { code, expected } of cases) {
    const error = loopError(code, `raw ${canary}`);
    error.stack = stackTrace;
    const rendered = safeChatError(error);
    assert.equal(rendered, expected);
    assert.equal(rendered.includes(canary), false);
    assert.equal(rendered.includes("ChatLoopFailureError"), false);
    assert.equal(rendered.includes("at somewhere"), false);
  }
});

test("safeChatError returns only exact known safe messages", () => {
  assert.equal(
    safeChatError(new Error("No approved provider route is configured.")),
    "No approved provider route is configured.",
  );
  const opaqueCredential = "opaque-test-credential-123";
  const rendered = safeChatError(
    new Error(`Provider rejected ${opaqueCredential}`),
  );
  assert.equal(
    rendered,
    "Teyrin could not complete this request. Check the selected route and try again.",
  );
  assert.equal(rendered.includes(opaqueCredential), false);
});

test("safeChatError surfaces structured provider stream error identifiers", () => {
  const rendered = safeChatError(
    new Error(
      "Provider emitted an in-stream error. (code: insufficient_quota; type: invalid_request_error; status: 402)",
    ),
  );
  assert.match(rendered, /returned an error while generating/i);
  assert.match(rendered, /code: insufficient_quota/);
  assert.match(rendered, /status: 402/);
  assert.doesNotMatch(rendered, /sk-/);

  // A diagnostic-shaped suffix with prose or newlines must fall back safely.
  const raw = safeChatError(
    new Error(
      "Provider emitted an in-stream error. (code: x\nstack trace sk-live-secret-123)",
    ),
  );
  assert.equal(
    raw,
    "Teyrin could not complete this request. Check the selected route and try again.",
  );
});

test("safeChatError names provider stream protocol failures instead of the generic message", () => {
  assert.match(
    safeChatError(new Error("Provider stream ended without a terminal event.")),
    /unexpected or incomplete response stream/i,
  );
  assert.match(
    safeChatError(new Error("Provider emitted an invalid streaming event.")),
    /unexpected or incomplete response stream/i,
  );
  assert.match(
    safeChatError(new Error("Provider emitted multiple completion choices.")),
    /unexpected or incomplete response stream/i,
  );
});

test("safeChatError maps provider status without exposing provider diagnostics", () => {
  const opaqueDiagnostic = "provider-diagnostic-value";
  const rendered = safeChatError(
    new Error("Provider request failed with status 401."),
  );
  assert.equal(
    rendered,
    "The selected provider rejected its saved API key. Re-add it in Models and try again.",
  );
  assert.equal(rendered.includes(opaqueDiagnostic), false);
  assert.equal(
    safeChatError(
      new Error(`Provider request failed with status 401. ${opaqueDiagnostic}`),
    ),
    "Teyrin could not complete this request. Check the selected route and try again.",
  );

  assert.match(
    safeChatError(new Error("Provider request failed with status 402.")),
    /API credit/,
  );
  assert.match(
    safeChatError(new Error("Provider request failed with status 403.")),
    /blocked this request/i,
  );
  assert.match(
    safeChatError(new Error("Provider request failed with status 404.")),
    /does not offer the configured model/,
  );
  assert.match(
    safeChatError(new Error("Provider request failed with status 408.")),
    /timed out/,
  );
  assert.match(
    safeChatError(new Error("Provider request failed with status 413.")),
    /too large/,
  );
  assert.match(
    safeChatError(new Error("Provider request failed with status 429.")),
    /rate-limiting/,
  );
  assert.match(
    safeChatError(new Error("Provider request failed with status 503.")),
    /temporarily unavailable/,
  );
  assert.match(
    safeChatError(new Error("Provider request failed with status 400.")),
    /rejected this request/,
  );
  assert.match(
    safeChatError(
      new Error("Provider request failed with status 400 (invalid_model)."),
    ),
    /does not recognise this model ID/i,
  );
  assert.match(
    safeChatError(
      new Error("Provider request failed with status 400 (context_length)."),
    ),
    /context limit/i,
  );
  assert.match(
    safeChatError(
      new Error(
        "Provider request failed with status 400 (invalid_max_tokens).",
      ),
    ),
    /reply length limit/i,
  );
  assert.match(
    safeChatError(
      new Error(
        "Provider request failed with status 400 (invalid_tool_schema).",
      ),
    ),
    /rejected the tool instructions/i,
  );
  assert.match(
    safeChatError(
      new Error(
        "Provider request failed with status 422 (unsupported_parameter).",
      ),
    ),
    /does not support one of the request settings/i,
  );
  assert.match(
    safeChatError(
      new Error("Provider request failed with status 400 (bad_request)."),
    ),
    /rejected this request/i,
  );
  // Unknown parenthetical text or secrets must never pass through.
  assert.equal(
    safeChatError(
      new Error(
        `Provider request failed with status 400 (${opaqueDiagnostic}).`,
      ),
    ),
    "Teyrin could not complete this request. Check the selected route and try again.",
  );
});

test("a provider failure is still mapped rather than passed through", () => {
  assert.match(
    safeChatError(new Error("Provider request failed with status 401.")),
    /rejected its saved API key/,
  );
});

test("safeChatError maps every ChatLoopFailureError code and exact message clearly", () => {
  const cases: readonly (readonly [string, string, RegExp])[] = [
    [
      "cost_budget_exceeded",
      "The chat loop reached its cost budget.",
      /spending limit.*Settings/i,
    ],
    [
      "budget_exceeded",
      "The chat loop reached its provider budget.",
      /usage budget.*Settings/i,
    ],
    [
      "provider_budget_exceeded",
      "Provider response exceeded the issued provider budget.",
      /exceeded the allowed size or usage limit/i,
    ],
    [
      "token_budget_exceeded",
      "The chat loop reached its token budget.",
      /token limit/i,
    ],
    [
      "model_round_limit",
      "The chat loop reached its model-round limit.",
      /maximum number of thinking rounds/i,
    ],
    [
      "tool_total_limit",
      "The chat loop reached its tool-call limit.",
      /maximum number of tool calls/i,
    ],
    [
      "tool_round_limit",
      "The model proposed too many tool calls in one round.",
      /too many tool actions at once/i,
    ],
    [
      "tool_result_budget",
      "The chat loop reached its tool-result budget.",
      /tools returned too much data/i,
    ],
    [
      "tool_result_missing",
      "Tool execution ended without a result.",
      /finished without returning a result/i,
    ],
    [
      "wall_clock_limit",
      "The chat loop reached its wall-clock limit.",
      /timed out/i,
    ],
    [
      "session_expired",
      "Desktop chat session has expired.",
      /desktop session expired/i,
    ],
    [
      "prior_loop_pending",
      "A prior chat loop must be recovered or closed before another can begin.",
      /previous request.*still finishing/i,
    ],
    [
      "route_continuity_denied",
      "The approved model route changed during this chat loop.",
      /changed while this request was running/i,
    ],
    [
      "route_invalid",
      "The main-owned model route is invalid.",
      /route is no longer valid/i,
    ],
    [
      "provider_incomplete",
      "Provider stream ended before a final response.",
      /connection ended before it finished/i,
    ],
    [
      "provider_empty_final",
      "Provider completed without a final response.",
      /finished without returning an answer/i,
    ],
    [
      "provider_finish_mismatch",
      "Provider returned tool calls with a final response.",
      /malformed response while using tools/i,
    ],
    [
      "provider_finish_invalid",
      "Provider did not produce a usable bounded-loop response.",
      /unusable response/i,
    ],
    [
      "provider_tool_stream_invalid",
      "Provider sent tool arguments before the tool call.",
      /malformed tool data/i,
    ],
    [
      "provider_duplicate_tool_call",
      "Provider repeated a tool call identifier.",
      /malformed tool data/i,
    ],
    [
      "provider_delta_invalid",
      "Provider emitted an invalid text delta.",
      /corrupted stream response/i,
    ],
    [
      "provider_delta_mismatch",
      "Provider text deltas did not match its final response.",
      /did not match its final message/i,
    ],
    [
      "provider_request_mismatch",
      "Provider emitted an event for a different request.",
      /mismatched response stream/i,
    ],
    [
      "provider_event_after_final",
      "Provider emitted an event after its final response.",
      /unexpected data after finishing/i,
    ],
    [
      "provider_model_mismatch",
      "Provider completed with a different model.",
      /different model than requested/i,
    ],
    [
      "provider_request_mutated",
      "Provider mutated the canonical model request.",
      /could not be verified/i,
    ],
    [
      "cost_estimate_invalid",
      "The model usage or cost estimate is invalid.",
      /verify the usage cost/i,
    ],
    [
      "citation_permission_invalid",
      "A citation lost its active permission before completion.",
      /source.*no longer accessible/i,
    ],
    [
      "conversation_anchor_missing",
      "The canonical user message is unavailable.",
      /conversation changed/i,
    ],
    [
      "conversation_anchor_invalid",
      "The bounded chat loop no longer has an active conversation anchor.",
      /conversation changed/i,
    ],
    [
      "recovery_missing_run",
      "Chat loop recovery record is unavailable.",
      /could not be resumed safely/i,
    ],
    [
      "recovery_terminal_run",
      "A terminal chat loop cannot be replayed.",
      /could not be resumed safely/i,
    ],
    [
      "recovery_incomplete_boundary",
      "Chat loop recovery fails closed at an incomplete provider or tool boundary.",
      /could not be resumed safely/i,
    ],
    [
      "recovery_anchor_invalid",
      "Chat loop recovery cannot verify the active conversation anchor.",
      /could not be resumed safely/i,
    ],
    [
      "parent_run_mismatch",
      "The parent chat attempt is unavailable.",
      /could not be resumed safely/i,
    ],
  ];

  for (const [code, message, pattern] of cases) {
    assert.match(safeChatError(loopError(code, message)), pattern, code);
    assert.match(safeChatError(new Error(message)), pattern, message);
  }

  // provider_failed sub-cases
  assert.match(
    safeChatError(
      loopError(
        "provider_failed",
        "The model route failed and no other route is available.",
      ),
    ),
    /no backup model is available/i,
  );
  assert.match(
    safeChatError(
      loopError(
        "provider_failed",
        "Provider request failed: rate_limited.",
        true,
      ),
    ),
    /rate-limiting/i,
  );
  assert.match(
    safeChatError(
      loopError(
        "provider_failed",
        "Provider request failed: unavailable.",
        true,
      ),
    ),
    /temporarily unavailable/i,
  );
  assert.match(
    safeChatError(
      loopError("provider_failed", "Provider request failed: network.", true),
    ),
    /network error/i,
  );
  assert.match(
    safeChatError(
      loopError("provider_failed", "Provider request failed: provider.", false),
    ),
    /rejected this request/i,
  );
  // Unknown provider_failed detail must never leak raw secret content
  const canaryValue = ["sk", "live", "secret", "token", "999"].join("-");
  const providerFailedUnknown = safeChatError(
    loopError(
      "provider_failed",
      `Provider request failed: ${canaryValue}`,
      false,
    ),
  );
  assert.equal(providerFailedUnknown.includes(canaryValue), false);
  assert.match(providerFailedUnknown, /could not complete this request/i);
});

test("safeChatError maps model-fabric, classification, cancellation, and network errors clearly", () => {
  assert.match(
    safeChatError(new Error("Provider prompt exceeds approved token limit.")),
    /context limit/i,
  );
  assert.match(
    safeChatError(
      new Error("Provider completion exceeds approved token limit."),
    ),
    /maximum length allowed/i,
  );
  assert.match(
    safeChatError(new Error("Provider request timed out.")),
    /timed out/i,
  );
  assert.match(
    safeChatError(new Error("Provider stream was cancelled.")),
    /cancelled/i,
  );
  assert.match(
    safeChatError(new Error("The bounded chat loop was cancelled.")),
    /cancelled/i,
  );
  const abortError = new Error("Aborted with secret sk-12345");
  abortError.name = "AbortError";
  assert.equal(safeChatError(abortError), "The request was cancelled.");

  assert.match(
    safeChatError(
      new TypeError("Provider endpoint is not eligible for confidential data."),
    ),
    /confidential data.*cloud route/i,
  );
  assert.match(
    safeChatError(
      new TypeError("Provider endpoint is not eligible for restricted data."),
    ),
    /restricted data.*local model/i,
  );
  assert.match(
    safeChatError(
      new TypeError(
        "Provider endpoint does not satisfy requested zero retention.",
      ),
    ),
    /zero data retention/i,
  );
  assert.match(
    safeChatError(
      new TypeError("Model is not approved by the endpoint profile."),
    ),
    /not enabled on this provider/i,
  );
  assert.match(
    safeChatError(new Error("Provider emitted an in-stream error.")),
    /reported an error while generating/i,
  );
  assert.match(
    safeChatError(new Error("Provider filtered the response stream.")),
    /safety filter blocked or cut off/i,
  );
  assert.equal(
    safeChatError(new Error("Provider model unsupported.")),
    "That model isn't supported by your current subscription plan. Pick another model or switch to Auto.",
  );
  assert.equal(
    safeChatError(new Error("Provider CLI authentication required.")),
    "This signed-in subscription tool isn't signed in yet. Open a terminal, sign in, and try again.",
  );
  assert.equal(
    safeChatError(new Error("Provider authentication required.")),
    "This signed-in subscription tool isn't signed in yet. Open a terminal, sign in, and try again.",
  );
  assert.match(
    safeChatError(
      new Error("Provider endpoint must use HTTPS unless it is loopback."),
    ),
    /private address on this computer/i,
  );
  assert.match(
    safeChatError(
      new Error(
        "Your Claude, ChatGPT or Gemini plan is not used while you are away unless you allow it. Allow it on the Automations screen, or add an API key or a model on this computer.",
      ),
    ),
    /not used while you are away/u,
  );
  assert.equal(
    safeChatError(new Error("Provider rate limit reached.")),
    "Your subscription hit a temporary rate or usage limit. Try again shortly or switch to another model.",
  );
  assert.equal(
    safeChatError(new Error("Provider is temporarily overloaded.")),
    "The AI service is temporarily overloaded. Try again in a moment or switch models.",
  );
  assert.equal(
    safeChatError(new Error("Prompt exceeded provider context limit.")),
    "This conversation grew too large for the selected model. Start a fresh chat or switch to a larger-context model.",
  );
  assert.match(
    safeChatError(
      new Error("Provider stream exceeds approved limits (bytes)."),
    ),
    /safety size limit/i,
  );
  assert.match(
    safeChatError(new Error("Provider requested an unavailable tool.")),
    /malformed tool data/i,
  );
  assert.match(
    safeChatError(
      new Error("Provider tool-call arguments exceed approved limits."),
    ),
    /malformed tool data/i,
  );
  assert.match(
    safeChatError(new Error("Provider emitted an invalid streaming event.")),
    /unexpected or incomplete response stream/i,
  );
  assert.match(
    safeChatError(
      new Error(
        "Direct DeepSeek thinking-mode reasoning output is unsupported for tool requests.",
      ),
    ),
    /Direct DeepSeek thinking mode/i,
  );
  assert.match(
    safeChatError(
      new TypeError(
        "The model failed and no other eligible model is configured.",
      ),
    ),
    /no other eligible model is configured/i,
  );

  // Network fetch failures map via safe error codes only
  const refused = new TypeError("fetch failed", {
    cause: Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:11434"), {
      code: "ECONNREFUSED",
    }),
  });
  assert.match(safeChatError(refused), /Ollama/i);
  assert.equal(safeChatError(refused).includes("11434"), false);

  const dnsError = new TypeError("fetch failed", {
    cause: Object.assign(
      new Error("getaddrinfo ENOTFOUND api.secret.internal?key=sk-abc"),
      { code: "ENOTFOUND" },
    ),
  });
  assert.match(safeChatError(dnsError), /internet connection/i);
  assert.equal(safeChatError(dnsError).includes("sk-abc"), false);

  const timeoutError = new TypeError("fetch failed", {
    cause: Object.assign(new Error("connect ETIMEDOUT"), {
      code: "ETIMEDOUT",
    }),
  });
  assert.match(safeChatError(timeoutError), /timed out/i);
});

test("safeChatError never leaks embedded secrets, tokens, URLs, or stack traces from unknown errors", () => {
  const leaks = [
    "sk-proj-superSecretApiKey1234567890",
    "Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig",
    "https://api.example.com/v1/chat?api_key=secret-query-param",
    ["ghp", "fakeGitHubToken000111222333"].join("_"),
    "at Object.stream (C:\\Users\\owner\\secret-path\\file.ts:42:9)",
  ];

  for (const secret of leaks) {
    const rawError = new Error(
      `Upstream provider body: {"error":"${secret}"}\n${secret}`,
    );
    const rendered = safeChatError(rawError);
    assert.equal(
      rendered,
      "Teyrin could not complete this request. Check the selected route and try again.",
    );
    assert.equal(rendered.includes(secret), false);
  }

  // Non-Error values also flatten safely
  assert.equal(
    safeChatError(`raw string with ${leaks[0]}`),
    "Teyrin could not complete this request. Check the selected route and try again.",
  );
  assert.equal(
    safeChatError(null),
    "Teyrin could not complete this request. Check the selected route and try again.",
  );
});

test("safeChatError preserves actionable post-failover Confidential and usage-limit messages", () => {
  const confidentialAfterLimit =
    "This message looks private (workspace files). The approved cloud model hit its usage limit, and no other cloud model may see private files yet. Allow one in Models & Keys, or switch to a local model.";
  assert.equal(
    safeChatError(new TypeError(confidentialAfterLimit)),
    confidentialAfterLimit,
  );
  assert.equal(
    safeChatError(loopError("provider_failed", confidentialAfterLimit)),
    confidentialAfterLimit,
  );

  const allRateLimited =
    "All your models have reached their limits for now. Switch to another model in Models & Keys, let another one see private files, or try again after your limit resets.";
  assert.equal(safeChatError(new TypeError(allRateLimited)), allRateLimited);
  assert.equal(
    safeChatError(loopError("provider_failed", allRateLimited)),
    allRateLimited,
  );

  const ineligible = safeChatError(
    loopError(
      "classification_route_ineligible",
      "The active model route is not eligible for confidential data.",
    ),
  );
  assert.match(ineligible, /looks private/i);
  assert.match(ineligible, /Allow it in Models & Keys/i);

  assert.equal(
    safeChatError(
      loopError(
        "unexpected_code",
        "The model failed and no other eligible model is configured.",
      ),
    ),
    "The selected model failed and no other eligible model is configured. Check Models or try again shortly.",
  );
  assert.match(
    safeChatError(
      new Error("Authenticated control-plane session has expired."),
    ),
    /desktop session expired/i,
  );
});

test("A1-03: safeChatError only surfaces allowlisted closed stream error tokens and bounded HTTP statuses", () => {
  const generic =
    "Teyrin could not complete this request. Check the selected route and try again.";

  // Valid closed format from OpenRouter numeric code / Gemini / Anthropic
  assert.match(
    safeChatError(
      new Error("Provider emitted an in-stream error. (code: 402)"),
    ),
    /code: 402/u,
  );
  assert.match(
    safeChatError(
      new Error(
        "Provider emitted an in-stream error. (code: 429; status: resource_exhausted)",
      ),
    ),
    /code: 429; status: resource_exhausted/u,
  );
  assert.match(
    safeChatError(
      new Error(
        "Provider emitted an in-stream error. (type: overloaded_error)",
      ),
    ),
    /type: overloaded_error/u,
  );

  // Reject arbitrary tokens, key shapes, uppercase, dashes, dots, bad spacing, out-of-range status
  for (const invalidDetail of [
    "code: arbitrary_underscore_prose",
    "code: ghp_secretToken123",
    "code: sk_live_secret123",
    "type: RATE_LIMIT",
    "code: rate-limit",
    "code: rate.limit",
    "code: 999",
    "status: 99",
    "type: 402",
    "code: timeout;  status: 429",
    "code: timeout;",
    "other: timeout",
  ]) {
    assert.equal(
      safeChatError(
        new Error(`Provider emitted an in-stream error. (${invalidDetail})`),
      ),
      generic,
      `Expected detail '${invalidDetail}' to be rejected`,
    );
  }
});

test("safeChatError maps invalid endpoint profile model error cleanly", () => {
  assert.equal(
    safeChatError(new TypeError("Endpoint profile model is invalid.")),
    "One of the enabled model identifiers on this provider is invalid. Review your enabled models in Models and try again.",
  );
});

test("safeChatError surfaces RollingSpendCapExceededError actionably instead of hiding behind generic route error", () => {
  const err = new Error(
    "Daily enforced Teyrin spend limit of $5.00 reached ($4.7427 estimated spent, $0.0000 in-flight).",
  );
  err.name = "RollingSpendCapExceededError";
  assert.equal(safeChatError(err), err.message);
});

test("a Teyrin plan's own problems never mention an API key", () => {
  for (const status of [401, 402]) {
    const error = new Error(`Provider request failed with status ${status}.`);
    assert.match(safeChatError(error, "teyrin"), /Plans & Usage/u);
    assert.doesNotMatch(safeChatError(error, "teyrin"), /API/u);
    assert.doesNotMatch(safeChatError(error, "deepseek"), /Plans & Usage/u);
  }
});
