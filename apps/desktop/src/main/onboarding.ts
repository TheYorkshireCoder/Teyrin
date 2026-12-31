import type * as FounderStateModule from "@teyrin/founder-state" with {
  "resolution-mode": "import",
};
import type * as ModelFabricModule from "@teyrin/model-fabric" with {
  "resolution-mode": "import",
};

import { isRecord } from "./founder-runtime-helpers.js";
import {
  discoverLocalModels,
  listLocalClis,
  rtHasProviderCredential,
} from "./founder-runtime-providers.js";
import type { FounderRuntimeContext } from "./founder-runtime-types.js";
import { isLocalCliProviderId } from "./local-cli-providers.js";
import { CREDENTIALLED_PROVIDER_IDS } from "./provider-profiles.js";
import { providerSetup } from "./provider-sign-in.js";

export type OnboardingProviderAuthStatusV1 = ModelFabricModule.CliAuthStatusV1;

export interface OnboardingProviderCardV1 {
  readonly approved: boolean;
  readonly authStatus: OnboardingProviderAuthStatusV1;
  readonly authSummary: string;
  /** Teyrin can open this account's own sign-in for the owner. */
  readonly canSignIn: boolean;
  readonly command: string;
  readonly confidentialAllowed: boolean;
  readonly defaultModel: string;
  readonly displayName: string;
  /** Where to get it, for someone who does not have it yet. */
  readonly getUrl?: string;
  readonly id: string;
  readonly installHint: string;
  readonly installed: boolean;
  readonly kind: "external_harness" | "local" | "subscription";
  readonly loginHint: string;
  readonly modelCount: number;
  readonly resolvedSource?: string;
  readonly statusLabel: string;
  readonly subscriptionRestricted: boolean;
}

export interface OnboardingStateViewV1 {
  readonly apiKeysOptional: true;
  readonly approvedProviders: readonly string[];
  readonly billingAvailable?: boolean;
  readonly completed: boolean;
  readonly configuredApiKeyProviders: readonly string[];
  readonly dismissed: boolean;
  readonly hasTeyrinPlan?: boolean;
  readonly localModelsCount: number;
  readonly providers: readonly OnboardingProviderCardV1[];
  readonly shouldPrompt: boolean;
  readonly teyrinFreeModelsEnabled?: boolean;
  readonly unattendedSubscriptionAllowed: boolean;
}

const VALID_ONBOARDING_PROVIDER_IDS = new Set<string>([
  "claude-cli",
  "codex-cli",
  "antigravity-cli",
  "gemini-cli",
  "opencode-cli",
  "ollama",
]);

function statusLabelFor(status: OnboardingProviderAuthStatusV1): string {
  switch (status) {
    case "authenticated":
      return "Ready";
    case "unauthenticated":
      return "Sign in needed";
    case "expired":
      return "Session expired";
    case "quota_exhausted":
      return "Quota exhausted";
    case "unavailable":
      return "Not installed";
    case "unknown":
      return "Checking status";
  }
}

function isEligibleAuthenticatedCli(
  cli: ModelFabricModule.LocalCliDetectionV1,
): boolean {
  return cli.installed && cli.authStatus === "authenticated";
}

function preferredCliModelFor(cli: ModelFabricModule.LocalCliDetectionV1): {
  readonly model: string;
  readonly engineId: FounderStateModule.ExecutionEngineIdV1;
} {
  const engineId: FounderStateModule.ExecutionEngineIdV1 =
    cli.id === "opencode-cli" ? "opencode" : cli.id;
  if (cli.id === "claude-cli") {
    const sonnet = cli.models?.find((m) => m.id === "sonnet")?.id;
    return {
      engineId,
      model:
        cli.configuredDefaultModel ??
        sonnet ??
        cli.defaultModel ??
        "claude-cli-default",
    };
  }
  if (cli.id === "codex-cli") {
    const named = cli.models?.find((m) => !m.id.endsWith("-cli-default"))?.id;
    return {
      engineId,
      model:
        cli.configuredDefaultModel ??
        named ??
        cli.defaultModel ??
        "codex-cli-default",
    };
  }
  const named = cli.models?.find((m) => !m.id.endsWith("-cli-default"))?.id;
  return {
    engineId,
    model:
      cli.configuredDefaultModel ??
      named ??
      cli.defaultModel ??
      `${cli.id}-default`,
  };
}

/**
 * Configures an eligible 8-role model workforce using owner-approved
 * authenticated subscription CLIs and detected local runtimes without
 * requiring any OpenRouter or cloud API key. Locked owner routes are preserved.
 */
export function buildOnboardingWorkforceRoutes(input: {
  readonly approvedProviders: readonly string[];
  readonly clis: readonly ModelFabricModule.LocalCliDetectionV1[];
  readonly currentRoutes: FounderStateModule.PersistedOrchestrationRoutesV1;
  readonly localDiscovery: ModelFabricModule.LocalModelsDiscoveryResultV1;
}): {
  readonly configuredRoles: readonly (keyof FounderStateModule.PersistedOrchestrationRoutesV1)[];
  readonly routes: FounderStateModule.PersistedOrchestrationRoutesV1;
} {
  const approvedSet = new Set(input.approvedProviders);
  // Exclude external unknown-metered harnesses (`opencode-cli`) from automatic
  // workforce setup; keep them manual/explicit only.
  const authenticatedClis = input.clis.filter(
    (cli) =>
      cli.id !== "opencode-cli" &&
      approvedSet.has(cli.id) &&
      isEligibleAuthenticatedCli(cli),
  );
  const priorityOrder = [
    "claude-cli",
    "codex-cli",
    "antigravity-cli",
    "gemini-cli",
  ];
  const sortedClis = [...authenticatedClis].sort((left, right) => {
    const li = priorityOrder.indexOf(left.id);
    const ri = priorityOrder.indexOf(right.id);
    return (li === -1 ? 99 : li) - (ri === -1 ? 99 : ri);
  });

  const primaryCli = sortedClis[0];
  const secondaryCli = sortedClis[1] ?? sortedClis[0];
  const tertiaryCli = sortedClis[2];
  const primaryChoice = primaryCli
    ? preferredCliModelFor(primaryCli)
    : undefined;
  const secondaryChoice = secondaryCli
    ? preferredCliModelFor(secondaryCli)
    : undefined;
  const tertiaryChoice = tertiaryCli
    ? preferredCliModelFor(tertiaryCli)
    : undefined;

  const localApproved = approvedSet.has("ollama");
  const firstLocal = localApproved
    ? (input.localDiscovery.models.find((entry) => entry.running) ??
      input.localDiscovery.models[0])
    : undefined;
  const localChoice:
    FounderStateModule.PersistedOrchestrationRouteChoiceV1 | undefined =
    firstLocal
      ? {
          engineId: "native",
          model: firstLocal.id,
          providerId: "ollama",
        }
      : undefined;

  const architectRoute:
    FounderStateModule.PersistedOrchestrationRouteChoiceV1 | undefined =
    primaryCli && primaryChoice
      ? {
          engineId: primaryChoice.engineId,
          model: primaryChoice.model,
          providerId: primaryCli.id,
        }
      : localChoice;

  const workerRoute:
    FounderStateModule.PersistedOrchestrationRouteChoiceV1 | undefined =
    localChoice ??
    (primaryCli && primaryChoice
      ? {
          engineId: primaryChoice.engineId,
          model: primaryChoice.model,
          providerId: primaryCli.id,
        }
      : undefined);

  // Maintain reviewer independence from both architect and implementation worker.
  const reviewerRoute:
    FounderStateModule.PersistedOrchestrationRouteChoiceV1 | undefined =
    sortedClis.length >= 2 &&
    secondaryCli &&
    secondaryChoice &&
    secondaryCli.id !== architectRoute?.providerId &&
    secondaryCli.id !== workerRoute?.providerId
      ? {
          engineId: secondaryChoice.engineId,
          model: secondaryChoice.model,
          providerId: secondaryCli.id,
        }
      : tertiaryCli &&
          tertiaryChoice &&
          tertiaryCli.id !== architectRoute?.providerId &&
          tertiaryCli.id !== workerRoute?.providerId
        ? {
            engineId: tertiaryChoice.engineId,
            model: tertiaryChoice.model,
            providerId: tertiaryCli.id,
          }
        : sortedClis.length >= 2 && secondaryCli && secondaryChoice
          ? {
              engineId: secondaryChoice.engineId,
              model: secondaryChoice.model,
              providerId: secondaryCli.id,
            }
          : localChoice && localChoice.providerId !== architectRoute?.providerId
            ? localChoice
            : undefined;

  const desired: Partial<
    Record<
      keyof FounderStateModule.PersistedOrchestrationRoutesV1,
      FounderStateModule.PersistedOrchestrationRouteChoiceV1 | undefined
    >
  > = {
    architect: architectRoute,
    // Subscription CLIs must never be assigned to unattended background tasks.
    background: localChoice,
    cloudEscalation:
      primaryCli && primaryChoice
        ? {
            engineId: primaryChoice.engineId,
            model: primaryChoice.model,
            providerId: primaryCli.id,
          }
        : undefined,
    localWorker: workerRoute,
    repair: workerRoute ?? localChoice,
    research:
      primaryCli && primaryChoice
        ? {
            engineId: primaryChoice.engineId,
            model: primaryChoice.model,
            providerId: primaryCli.id,
          }
        : localChoice,
    reviewer: reviewerRoute,
    specialist:
      primaryCli && primaryChoice
        ? {
            engineId: primaryChoice.engineId,
            model: primaryChoice.model,
            providerId: primaryCli.id,
          }
        : localChoice,
  };

  const next: Partial<
    Record<
      keyof FounderStateModule.PersistedOrchestrationRoutesV1,
      FounderStateModule.PersistedOrchestrationRouteChoiceV1
    >
  > = {};
  const configuredRoles: (keyof FounderStateModule.PersistedOrchestrationRoutesV1)[] =
    [];
  for (const [role, target] of Object.entries(desired) as [
    keyof FounderStateModule.PersistedOrchestrationRoutesV1,
    FounderStateModule.PersistedOrchestrationRouteChoiceV1 | undefined,
  ][]) {
    const existing = input.currentRoutes[role];
    if (existing?.locked === true) {
      next[role] = existing;
      continue;
    }
    if (target) {
      next[role] = target;
      configuredRoles.push(role);
    } else if (existing) {
      next[role] = existing;
    }
  }
  return { configuredRoles, routes: next };
}

export async function getOnboardingState(
  ctx: FounderRuntimeContext,
  refresh = false,
): Promise<OnboardingStateViewV1> {
  const [clis, localDiscovery] = await Promise.all([
    listLocalClis(ctx, refresh),
    discoverLocalModels(ctx, refresh),
  ]);
  const onboarding = ctx.state.founderState.loadOnboardingState();
  const approvedSet = new Set(onboarding.approvedProviders);
  const confidentialSet = new Set<string>(
    ctx.runtime.getConfidentialCloudProviders(),
  );
  const configuredApiKeyProviders = CREDENTIALLED_PROVIDER_IDS.filter((id) =>
    rtHasProviderCredential(ctx, id),
  );

  const providers: OnboardingProviderCardV1[] = clis.map((cli) => {
    const authStatus: OnboardingProviderAuthStatusV1 =
      cli.authStatus ?? (cli.installed ? "unauthenticated" : "unavailable");
    const isExternalHarness = cli.id === "opencode-cli";
    const defaultApproved = onboarding.completed
      ? approvedSet.has(cli.id)
      : !isExternalHarness && cli.installed && authStatus === "authenticated";
    return {
      ...providerSetup(cli.id, cli.installed),
      approved: defaultApproved,
      authStatus,
      authSummary:
        cli.authSummary ??
        (cli.installed
          ? "Installed on this computer; sign-in status unverified."
          : "Not installed on this computer."),
      command: cli.command,
      confidentialAllowed: onboarding.completed
        ? confidentialSet.has(cli.id)
        : false,
      defaultModel:
        cli.configuredDefaultModel ?? cli.defaultModel ?? `${cli.id}-default`,
      displayName: cli.displayName,
      id: cli.id,
      installHint: cli.installHint,
      installed: cli.installed,
      kind: isExternalHarness ? "external_harness" : "subscription",
      loginHint: cli.loginHint,
      modelCount: cli.models?.length ?? 0,
      ...(cli.resolvedSource ? { resolvedSource: cli.resolvedSource } : {}),
      statusLabel: statusLabelFor(authStatus),
      subscriptionRestricted:
        isLocalCliProviderId(cli.id) && cli.id !== "opencode-cli",
    };
  });

  const localModelsCount = localDiscovery.models.length;
  const runningLocalServer = localDiscovery.servers.some((s) => s.running);
  const discoveredServerNames = Array.from(
    new Set(
      localDiscovery.models
        .map(
          (model) =>
            (model as { readonly server?: string; readonly runtime?: string })
              .runtime ??
            (model as { readonly server?: string; readonly runtime?: string })
              .server ??
            "",
        )
        .filter(Boolean),
    ),
  );
  const serverLabel =
    discoveredServerNames.length > 0
      ? ` (${discoveredServerNames.join(", ")})`
      : "";
  const localAuthStatus: OnboardingProviderAuthStatusV1 =
    localModelsCount > 0 ? "authenticated" : "unavailable";
  providers.push({
    ...providerSetup("ollama", localModelsCount > 0),
    approved: onboarding.completed
      ? approvedSet.has("ollama")
      : localModelsCount > 0,
    authStatus: localAuthStatus,
    authSummary:
      localModelsCount > 0
        ? `${localModelsCount} ${localModelsCount === 1 ? "model" : "models"} on this computer${serverLabel}. Free and private.`
        : "No models on this computer yet.",
    command: "ollama",
    confidentialAllowed: true,
    defaultModel: localDiscovery.models[0]?.id ?? "qwen3:8b",
    displayName:
      process.platform === "darwin"
        ? "Local Models (Ollama & MLX)"
        : "Local Models (Ollama)",
    id: "ollama",
    installHint: "Install Ollama from ollama.com for offline local inference.",
    installed: localModelsCount > 0 || runningLocalServer,
    kind: "local",
    loginHint: "Runs 100% locally with no account required.",
    modelCount: localModelsCount,
    statusLabel: localModelsCount > 0 ? "Ready" : "Not running",
    subscriptionRestricted: false,
  });

  const planModels = ctx.state.planModels?.current();
  const billingAvailable = Boolean(
    (ctx.state.planModels as { readonly available?: boolean } | undefined)
      ?.available ?? planModels !== undefined,
  );
  const teyrinFreeModelsEnabled =
    planModels !== undefined &&
    planModels.models.every((model) => model.endsWith("-free"));
  const hasTeyrinPlan = planModels !== undefined && !teyrinFreeModelsEnabled;
  const shouldPrompt =
    !onboarding.completed &&
    !onboarding.dismissed &&
    configuredApiKeyProviders.length === 0 &&
    !hasTeyrinPlan &&
    !teyrinFreeModelsEnabled;

  return {
    apiKeysOptional: true,
    approvedProviders: onboarding.approvedProviders,
    billingAvailable,
    completed: onboarding.completed,
    configuredApiKeyProviders,
    dismissed: onboarding.dismissed,
    hasTeyrinPlan,
    localModelsCount,
    providers,
    shouldPrompt,
    teyrinFreeModelsEnabled,
    unattendedSubscriptionAllowed:
      ctx.state.founderState.loadAllowSubscriptionCliUnattended(),
  };
}

/**
 * Adds one account to the ones Teyrin may use, after setup has finished.
 * Before that nothing is refused, so there is nothing to change.
 */
export function approveProvider(
  ctx: FounderRuntimeContext,
  providerId: unknown,
): void {
  const onboarding = ctx.state.founderState.loadOnboardingState();
  if (
    typeof providerId !== "string" ||
    !VALID_ONBOARDING_PROVIDER_IDS.has(providerId) ||
    !onboarding.completed ||
    onboarding.approvedProviders.includes(providerId)
  ) {
    return;
  }
  ctx.state.founderState.saveOnboardingState({
    ...onboarding,
    approvedProviders: [...onboarding.approvedProviders, providerId],
  });
}

export async function completeOnboarding(
  ctx: FounderRuntimeContext,
  input: unknown,
): Promise<OnboardingStateViewV1> {
  const record = isRecord(input) ? input : {};
  const dismiss = record["dismiss"] === true;
  if (dismiss) {
    ctx.state.founderState.saveOnboardingState({
      approvedProviders: [],
      completed: false,
      dismissed: true,
      version: 1,
    });
    return getOnboardingState(ctx, false);
  }

  const rawApproved = record["approvedProviders"];
  if (
    !Array.isArray(rawApproved) ||
    rawApproved.some((entry) => typeof entry !== "string")
  ) {
    throw new TypeError("Approved onboarding providers must be a list of IDs.");
  }
  const approvedProviders = [
    ...new Set(
      rawApproved
        .map((id) => id.trim())
        .filter((id) => VALID_ONBOARDING_PROVIDER_IDS.has(id)),
    ),
  ].sort();

  const rawConfidential = record["confidentialCloudProviders"];
  const requestedConfidentialSet = new Set(
    Array.isArray(rawConfidential)
      ? rawConfidential
          .filter((entry): entry is string => typeof entry === "string")
          .map((id) => id.trim())
          .filter(
            (id) => VALID_ONBOARDING_PROVIDER_IDS.has(id) && id !== "ollama",
          )
      : [],
  );

  // Persist both opt-ins AND opt-outs, so unchecking confidential cloud access
  // during onboarding actually blocks it. Only for the accounts chosen here:
  // one that was never offered has not been refused.
  if (rawConfidential !== undefined) {
    for (const providerId of approvedProviders) {
      if (providerId === "ollama") continue;
      await ctx.runtime.setConfidentialCloudAccess({
        allowed: requestedConfidentialSet.has(providerId),
        providerId,
      });
    }
  }

  const [clis, localDiscovery] = await Promise.all([
    listLocalClis(ctx, false),
    discoverLocalModels(ctx, false),
  ]);
  // Local models that were offered and left out are switched off, like a plan
  // is. With none installed there was nothing to refuse.
  const usesLocal = approvedProviders.includes("ollama");
  if (usesLocal || localDiscovery.models.length > 0) {
    await ctx.runtime.setProviderDisabled("ollama", !usesLocal);
  }
  const { routes } = buildOnboardingWorkforceRoutes({
    approvedProviders,
    clis,
    currentRoutes: ctx.state.founderState.loadOrchestrationRoutes(),
    localDiscovery,
  });
  ctx.state.founderState.saveOrchestrationRoutes(routes);

  const hasApiKeys = CREDENTIALLED_PROVIDER_IDS.some((id) =>
    rtHasProviderCredential(ctx, id),
  );
  const hasAuthenticatedSubscriptionCli = clis.some(
    (cli) =>
      cli.id !== "opencode-cli" &&
      approvedProviders.includes(cli.id) &&
      isEligibleAuthenticatedCli(cli),
  );
  if (!hasApiKeys && hasAuthenticatedSubscriptionCli) {
    ctx.state.founderState.saveRoutingPreset("subscription_first");
  }

  ctx.state.founderState.saveOnboardingState({
    approvedProviders,
    completed: true,
    completedAt: new Date(ctx.state.now()).toISOString(),
    dismissed: false,
    version: 1,
  });
  return getOnboardingState(ctx, false);
}
