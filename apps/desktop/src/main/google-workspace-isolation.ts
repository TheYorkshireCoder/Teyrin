import type { RuntimeProviderDefinition } from "./local-cli-providers.js";

/**
 * Tool names that read from or write to a connected Google Workspace account
 * (Gmail, Google Calendar, or Google Drive).
 */
export const GOOGLE_WORKSPACE_TOOL_NAMES: ReadonlySet<string> = new Set([
  "gmail.search",
  "gmail.read",
  "gmail.create_draft",
  "gmail.send",
  "calendar.list_events",
  "calendar.create_event",
  "drive.search",
  "drive.read",
]);

export const GOOGLE_WORKSPACE_COMPLIANT_PROVIDER_IDS = [
  "ollama",
  "teyrin",
  "openrouter",
  "anthropic",
  "openai",
] as const;

export type GoogleWorkspaceCompliantProviderId =
  (typeof GOOGLE_WORKSPACE_COMPLIANT_PROVIDER_IDS)[number];

const COMPLIANT_PROVIDER_SET: ReadonlySet<string> = new Set(
  GOOGLE_WORKSPACE_COMPLIANT_PROVIDER_IDS,
);

/**
 * Explicit reason why each non-compliant provider/route is isolated from
 * Google Workspace user data under Google's Limited Use AI/ML policy.
 */
export const GOOGLE_WORKSPACE_BLOCKED_PROVIDER_REASONS: Readonly<
  Record<string, string>
> = {
  deepseek:
    "DeepSeek's direct API terms permit model training on API data by default.",
  google:
    "Direct Gemini BYOK API keys cannot be distinguished between Free (training-eligible) and Paid tiers by Teyrin, so this route fails closed.",
  mistral:
    "Direct Mistral BYOK API keys cannot be distinguished between Free Experiment (training-eligible) and Paid tiers by Teyrin, so this route fails closed.",
  alibaba:
    "Alibaba Cloud direct endpoints do not provide verifiable contractual zero-training guarantees across all BYOK tiers.",
  minimax:
    "MiniMax direct endpoints do not provide verifiable contractual zero-training guarantees across all BYOK tiers.",
  nvidia:
    "NVIDIA direct endpoints do not provide verifiable contractual zero-training guarantees across all BYOK tiers.",
  allmodels:
    "AllModels is a third-party multi-model gateway without enforced Zero Data Retention payload guarantees.",
  generic:
    "Custom user-configured endpoints cannot have their training policy verified by Teyrin.",
  "claude-cli":
    "Consumer subscription CLI accounts have training settings outside Teyrin's control.",
  "codex-cli":
    "Consumer subscription CLI accounts have training settings outside Teyrin's control.",
  "gemini-cli":
    "Consumer subscription CLI accounts have training settings outside Teyrin's control.",
  "antigravity-cli":
    "Consumer subscription CLI accounts have training settings outside Teyrin's control.",
  "opencode-cli":
    "External CLI harnesses manage their own upstream model routing and training settings outside Teyrin's control.",
};

export const GOOGLE_WORKSPACE_NO_ELIGIBLE_PROVIDER_MESSAGE =
  "Google Workspace data protection requires a verified non-training or local model (Ollama, OpenRouter with Zero Data Retention, Anthropic API, OpenAI API, or a Teyrin plan). None is currently eligible in Settings -> Models & Keys.";

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

const EXPLICIT_GOOGLE_WORKSPACE_PROMPT_RE =
  /\b(?:gmail|google\s+drive|google\s+calendar|google\s+workspace|google\s+docs?|google\s+sheets?|google\s+slides?)\b/iu;

const IMPLICIT_MAIL_OR_CALENDAR_PROMPT_RE =
  /\b(?:e-?mails?|inbox|calendar|meetings?|schedule|drive)\b/iu;

export function isGoogleWorkspaceToolName(toolName: string): boolean {
  return GOOGLE_WORKSPACE_TOOL_NAMES.has(toolName.trim().toLowerCase());
}

export function isOpenRouterFreeModelSlug(
  modelId: string | undefined,
): boolean {
  if (!modelId) return false;
  return modelId.trim().toLowerCase().includes(":free");
}

export function requiresOpenRouterZeroRetentionPayload(
  providerId: string,
): boolean {
  return providerId.trim().toLowerCase() === "openrouter";
}

function isLoopbackHttpEndpoint(endpoint: string): boolean {
  try {
    const url = new URL(endpoint);
    return (
      url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname.toLowerCase())
    );
  } catch {
    return false;
  }
}

function isHttpsHostname(endpoint: string, expectedHost: string): boolean {
  try {
    const url = new URL(endpoint);
    return (
      url.protocol === "https:" &&
      url.hostname.toLowerCase() === expectedHost.toLowerCase()
    );
  } catch {
    return false;
  }
}

/**
 * Fail-closed compliance check for Google Workspace Limited Use AI/ML
 * isolation. Only explicitly verified local/offline or non-training/ZDR
 * routes return `true`.
 */
export function isGoogleWorkspaceCompliantRoute(input: {
  readonly endpoint?: string;
  readonly isLocal?: boolean;
  readonly modelId?: string;
  readonly providerId: string;
}): boolean {
  const providerId = input.providerId.trim().toLowerCase();
  if (!COMPLIANT_PROVIDER_SET.has(providerId)) {
    return false;
  }

  if (providerId === "ollama") {
    if (input.isLocal === false) return false;
    if (input.endpoint !== undefined) {
      return isLoopbackHttpEndpoint(input.endpoint);
    }
    return true;
  }

  if (providerId === "teyrin") {
    return true;
  }

  if (providerId === "openrouter") {
    if (isOpenRouterFreeModelSlug(input.modelId)) {
      return false;
    }
    if (input.endpoint !== undefined) {
      return isHttpsHostname(input.endpoint, "openrouter.ai");
    }
    return true;
  }

  if (providerId === "anthropic") {
    if (input.endpoint !== undefined) {
      return isHttpsHostname(input.endpoint, "api.anthropic.com");
    }
    return true;
  }

  if (providerId === "openai") {
    if (input.endpoint !== undefined) {
      return isHttpsHostname(input.endpoint, "api.openai.com");
    }
    return true;
  }

  return false;
}

/**
 * Clones an OpenRouter provider definition so Model Fabric strictly requires
 * and attests Zero Data Retention (`data_collection: "deny"`, `zdr: true`) on
 * the wire, while stripping any `:free` model slugs.
 */
export function withOpenRouterGoogleWorkspaceZdrPolicy(
  definition: RuntimeProviderDefinition,
): RuntimeProviderDefinition {
  if (definition.id !== "openrouter") {
    return definition;
  }
  const permittedModels =
    definition.policy.endpointProfile.permittedModels.filter(
      (model) => !isOpenRouterFreeModelSlug(model),
    );
  if (permittedModels.length === 0) {
    throw new TypeError(
      formatGoogleWorkspaceBlockedMessage(
        definition.displayName,
        definition.id,
        definition.policy.endpointProfile.permittedModels[0],
      ),
    );
  }
  return {
    ...definition,
    policy: {
      ...definition.policy,
      dataPolicy: {
        ...definition.policy.dataPolicy,
        zeroRetentionRequired: true,
      },
      endpointProfile: {
        ...definition.policy.endpointProfile,
        dataHandling: {
          ...definition.policy.endpointProfile.dataHandling,
          zeroRetention: true,
        },
        permittedModels,
      },
    },
  };
}

/**
 * Filters a provider list down to routes verified compliant for Google
 * Workspace Limited Use, stripping `:free` models from OpenRouter and applying
 * forced ZDR policy to OpenRouter definitions.
 */
export function filterGoogleWorkspaceCompliantProviders(
  providers: readonly RuntimeProviderDefinition[],
): readonly RuntimeProviderDefinition[] {
  const result: RuntimeProviderDefinition[] = [];
  for (const provider of providers) {
    if (
      !isGoogleWorkspaceCompliantRoute({
        endpoint: provider.policy.endpointProfile.endpoint,
        isLocal: provider.policy.endpointProfile.dataHandling.local,
        providerId: provider.id,
      })
    ) {
      continue;
    }
    if (provider.id === "openrouter") {
      const nonFreeModels =
        provider.policy.endpointProfile.permittedModels.filter(
          (model) => !isOpenRouterFreeModelSlug(model),
        );
      if (nonFreeModels.length === 0) continue;
      result.push(withOpenRouterGoogleWorkspaceZdrPolicy(provider));
      continue;
    }
    result.push(provider);
  }
  return result;
}

/**
 * Detects whether a user prompt is targeting Google Workspace data. When no
 * other mail/calendar connector (such as Microsoft 365) is connected, general
 * email/calendar/drive wording also activates pre-flight Google Workspace
 * protection so a non-compliant model is stopped before seeing any tool call.
 */
export function promptTargetsGoogleWorkspace(
  prompt: string,
  options?: {
    readonly hasOtherCalendarConnected?: boolean;
    readonly hasOtherMailConnected?: boolean;
  },
): boolean {
  const text = prompt.trim();
  if (!text) return false;
  if (EXPLICIT_GOOGLE_WORKSPACE_PROMPT_RE.test(text)) {
    return true;
  }
  const otherConnected =
    options?.hasOtherMailConnected === true ||
    options?.hasOtherCalendarConnected === true;
  if (!otherConnected && IMPLICIT_MAIL_OR_CALENDAR_PROMPT_RE.test(text)) {
    return true;
  }
  return false;
}

export function formatGoogleWorkspaceBlockedMessage(
  providerLabel: string,
  providerId?: string,
  modelId?: string,
): string {
  const normalizedId = providerId?.trim().toLowerCase();
  if (normalizedId === "openrouter" && isOpenRouterFreeModelSlug(modelId)) {
    return `Google Workspace data protection blocked free OpenRouter endpoint (${modelId}) because free endpoints may allow data collection or model training. Switch to a non-free OpenRouter model (Zero Data Retention), Ollama (local), Anthropic API, OpenAI API, or a Teyrin plan model to work with Gmail, Google Drive, or Google Calendar.`;
  }
  return `Google Workspace data protection blocked ${providerLabel} because it is not verified for Google Workspace Limited Use (zero AI model training). Switch to Ollama (local), OpenRouter (Zero Data Retention), Anthropic API, OpenAI API, or a Teyrin plan model to work with Gmail, Google Drive, or Google Calendar.`;
}
