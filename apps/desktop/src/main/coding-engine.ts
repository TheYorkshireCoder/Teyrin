import { existsSync } from "node:fs";

import type { DataClassification } from "@teyrin/contracts" with {
  "resolution-mode": "import",
};

import {
  defaultExternalEngineAccounting,
  type ExternalCodingEngineAccountingV1,
} from "./external-engine-accounting.js";

/**
 * Governed coding-execution engines (Phase E).
 *
 * An engine is *how* an assignment runs, not *which* model answers. `native`
 * is Teyrin's own policy-governed worker loop. The CLI engines hand the turn to
 * an official, already-signed-in runtime (`claude`, `codex`, `agy`, `gemini`,
 * `opencode`) whose own session drives the workspace. Teyrin stays responsible
 * for classification, unattended policy, budgets, approvals and verification.
 *
 * Nothing here grants authority: a resolution only succeeds when the provider
 * is configured, permits the data classification, and the engine is allowed to
 * run in the requested mode. Every failure is a typed error with a plain
 * explanation so the owner can fix the setting instead of silently falling
 * back to a different engine.
 */

export const CODING_ENGINE_IDS = [
  "native",
  "opencode",
  "claude-cli",
  "codex-cli",
  "gemini-cli",
  "antigravity-cli",
] as const;

export type CodingEngineIdV1 = (typeof CODING_ENGINE_IDS)[number];

export type CodingEngineProviderIdV1 =
  | "antigravity-cli"
  | "claude-cli"
  | "codex-cli"
  | "gemini-cli"
  | "opencode-cli";

export interface CodingEngineDescriptorV1 {
  readonly id: CodingEngineIdV1;
  /** Engine provider, when the engine is an official CLI runtime. */
  readonly providerId?: CodingEngineProviderIdV1;
  readonly label: string;
  /** Consumer subscription runtimes are strict interactive-only. */
  readonly interactiveOnly: boolean;
  /**
   * Non-interactive engines may run unattended, but only when the owner has
   * explicitly opted in. Consumer subscription CLI providers never may.
   */
  readonly requiresUnattendedOptIn: boolean;
  /** Optional financial accounting contract for external CLI engines. */
  readonly accounting?: ExternalCodingEngineAccountingV1;
}

const DESCRIPTORS: Readonly<
  Record<CodingEngineIdV1, CodingEngineDescriptorV1>
> = {
  native: {
    id: "native",
    label: "Native (Teyrin)",
    interactiveOnly: false,
    requiresUnattendedOptIn: false,
  },
  opencode: {
    id: "opencode",
    label: "OpenCode",
    providerId: "opencode-cli",
    interactiveOnly: false,
    requiresUnattendedOptIn: true,
    accounting: defaultExternalEngineAccounting("opencode-cli"),
  },
  "claude-cli": {
    id: "claude-cli",
    label: "Claude Code",
    providerId: "claude-cli",
    interactiveOnly: true,
    requiresUnattendedOptIn: false,
    accounting: defaultExternalEngineAccounting("claude-cli"),
  },
  "codex-cli": {
    id: "codex-cli",
    label: "Codex",
    providerId: "codex-cli",
    interactiveOnly: true,
    requiresUnattendedOptIn: false,
    accounting: defaultExternalEngineAccounting("codex-cli"),
  },
  "gemini-cli": {
    id: "gemini-cli",
    label: "Gemini",
    providerId: "gemini-cli",
    interactiveOnly: true,
    requiresUnattendedOptIn: false,
    accounting: defaultExternalEngineAccounting("gemini-cli"),
  },
  "antigravity-cli": {
    id: "antigravity-cli",
    label: "Antigravity",
    providerId: "antigravity-cli",
    interactiveOnly: true,
    requiresUnattendedOptIn: false,
    accounting: defaultExternalEngineAccounting("antigravity-cli"),
  },
};

export type CodingEnginePolicyErrorCodeV1 =
  | "unknown_engine"
  | "containment_unavailable"
  | "engine_unavailable"
  | "engine_route_mismatch"
  | "engine_model_not_permitted"
  | "classification_not_allowed"
  | "unattended_disallowed"
  | "unattended_opt_in_required"
  | "guest_disallowed";

export class CodingEnginePolicyError extends Error {
  readonly code: CodingEnginePolicyErrorCodeV1;

  constructor(code: CodingEnginePolicyErrorCodeV1, message: string) {
    super(message);
    this.name = "CodingEnginePolicyError";
    this.code = code;
  }
}

/** The minimum provider shape the resolver needs, so tests stay honest. */
export interface CodingEngineProviderV1 {
  readonly id: string;
  readonly displayName: string;
  readonly allowedClassifications: readonly DataClassification[];
  readonly permittedModels: readonly string[];
}

export interface CodingEngineRouteInputV1 {
  readonly providerId: string;
  readonly modelId: string;
}

export interface CodingEngineAssignmentInputV1 {
  /** Whether bubblewrap is there; looked for unless given. */
  readonly linuxSandbox?: boolean;
  /** Raw engine id from settings or a planned step. Empty means native. */
  readonly engine?: string | null;
  readonly route?: CodingEngineRouteInputV1 | undefined;
  readonly providers: readonly CodingEngineProviderV1[];
  readonly classification?: DataClassification;
  readonly scheduled?: boolean;
  readonly unattended?: boolean;
  readonly guestSession?: boolean;
  readonly allowUnattended?: boolean;
  readonly platform?: NodeJS.Platform;
}

export interface CodingEngineAssignmentV1 {
  readonly engine: CodingEngineIdV1;
  readonly label: string;
  readonly providerId?: string;
  readonly modelId?: string;
  /** Plain-English explanation of why this engine was chosen. */
  readonly reason: string;
}

export function isCodingEngineId(value: unknown): value is CodingEngineIdV1 {
  return (
    typeof value === "string" &&
    (CODING_ENGINE_IDS as readonly string[]).includes(value)
  );
}

/**
 * Normalises a stored engine value. `undefined`/empty means "native"; an
 * unknown non-empty value is rejected rather than guessed.
 */
export function parseCodingEngineId(
  value: unknown,
): CodingEngineIdV1 | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") return undefined;
  const key = value.trim().toLowerCase();
  if (!key) return undefined;
  return isCodingEngineId(key) ? key : undefined;
}

export function codingEngineDescriptor(
  engine: CodingEngineIdV1,
): CodingEngineDescriptorV1 {
  return DESCRIPTORS[engine];
}

const EXTERNAL_CLI_PROVIDER_IDS = new Set<string>(
  Object.values(DESCRIPTORS).flatMap((descriptor) =>
    descriptor.providerId ? [descriptor.providerId] : [],
  ),
);

function isExternalCliProviderId(value: unknown): boolean {
  return (
    typeof value === "string" &&
    EXTERNAL_CLI_PROVIDER_IDS.has(value.trim().toLowerCase())
  );
}

/**
 * Reports whether an execution engine is permitted on the given OS platform.
 * Native (Teyrin) is supported everywhere, including fresh Windows installs
 * without WSL or developer tools; external host CLI engines run only where
 * Teyrin can contain them, which today is macOS, and Linux with bubblewrap.
 */
export function isCodingEngineSupportedOnPlatform(
  engine: CodingEngineIdV1,
  platform: NodeJS.Platform = process.platform,
  linuxSandbox?: boolean,
): boolean {
  if (!DESCRIPTORS[engine].providerId) return true;
  return canContainExternalEngines(platform, linuxSandbox);
}

/** Seatbelt comes with every Mac; Linux needs bubblewrap installed. */
function canContainExternalEngines(
  platform: NodeJS.Platform,
  linuxSandbox = platform === "linux" && existsSync("/usr/bin/bwrap"),
): boolean {
  return platform === "darwin" || (platform === "linux" && linuxSandbox);
}

function platformLabel(platform: NodeJS.Platform): string {
  if (platform === "win32") return "Windows";
  return platform === "linux" ? "Linux" : platform;
}

export function codingEngineProviderId(
  engine: CodingEngineIdV1,
): CodingEngineProviderIdV1 | undefined {
  return DESCRIPTORS[engine].providerId;
}

/** Resolves the execution engine for one assignment, or throws a clear error. */
export function resolveCodingEngineAssignmentV1(
  input: CodingEngineAssignmentInputV1,
): CodingEngineAssignmentV1 {
  const requested = input.engine?.trim().toLowerCase() ?? "";
  const engine = requested === "" ? "native" : requested;
  if (!isCodingEngineId(engine)) {
    throw new CodingEnginePolicyError(
      "unknown_engine",
      `Execution engine "${String(input.engine)}" is not supported. Choose Native or one of the configured CLI engines.`,
    );
  }

  const platform = input.platform ?? process.platform;
  const descriptor = DESCRIPTORS[engine];
  if (!descriptor.providerId) {
    if (
      platform === "win32" &&
      input.route &&
      isExternalCliProviderId(input.route.providerId)
    ) {
      throw new CodingEnginePolicyError(
        "containment_unavailable",
        `External CLI provider "${input.route.providerId}" cannot run on Windows because Windows external-engine containment is not yet enabled. Choose a Native API or local model route instead — Teyrin Native works on Windows without WSL or extra developer tools.`,
      );
    }
    return {
      engine,
      label: descriptor.label,
      ...(input.route
        ? {
            providerId: input.route.providerId,
            modelId: input.route.modelId,
          }
        : {}),
      reason: `${descriptor.label} runs the assignment in Teyrin's own policy-governed worker loop.`,
    };
  }

  if (!canContainExternalEngines(platform, input.linuxSandbox)) {
    throw new CodingEnginePolicyError(
      "containment_unavailable",
      `${descriptor.label} (${descriptor.providerId}) is disabled on ${platformLabel(platform)} because ${platform === "linux" ? "its sandbox, bubblewrap, is not installed (sudo apt install bubblewrap, or sudo dnf install bubblewrap)" : "Teyrin cannot contain it there yet"}. Choose the Native (Teyrin) engine instead — it works on ${platformLabel(platform)} without extra developer tools.`,
    );
  }

  const provider = input.providers.find(
    (entry) => entry.id === descriptor.providerId,
  );
  if (!provider) {
    throw new CodingEnginePolicyError(
      "engine_unavailable",
      `${descriptor.label} is not configured. Connect ${descriptor.label} in Settings, or choose the Native engine.`,
    );
  }

  if (descriptor.interactiveOnly && input.guestSession === true) {
    throw new CodingEnginePolicyError(
      "guest_disallowed",
      `${descriptor.label} is a signed-in personal runtime and cannot run in a shared or guest session.`,
    );
  }

  if (
    descriptor.interactiveOnly &&
    (input.unattended === true || input.scheduled === true)
  ) {
    throw new CodingEnginePolicyError(
      "unattended_disallowed",
      `${descriptor.label} is a consumer subscription runtime and cannot run unattended or on a schedule. Choose Native, or run this assignment interactively.`,
    );
  }

  if (
    !descriptor.interactiveOnly &&
    (input.unattended === true || input.scheduled === true) &&
    input.allowUnattended !== true
  ) {
    throw new CodingEnginePolicyError(
      "unattended_opt_in_required",
      `${descriptor.label} can run unattended only after you explicitly allow it in Settings. Choose Native, or enable unattended runs for ${descriptor.label}.`,
    );
  }

  if (
    input.classification !== undefined &&
    !provider.allowedClassifications.includes(input.classification)
  ) {
    throw new CodingEnginePolicyError(
      "classification_not_allowed",
      `${descriptor.label} is not approved for ${input.classification} data. Choose a permitted engine or lower the data classification.`,
    );
  }

  if (input.route) {
    if (input.route.providerId !== provider.id) {
      throw new CodingEnginePolicyError(
        "engine_route_mismatch",
        `${descriptor.label} needs a ${descriptor.label} model, but this role uses ${input.route.providerId}/${input.route.modelId}. Choose a ${descriptor.label} model or set the engine to Native/Auto.`,
      );
    }
    if (!provider.permittedModels.includes(input.route.modelId)) {
      throw new CodingEnginePolicyError(
        "engine_model_not_permitted",
        `${input.route.modelId} is not available to ${descriptor.label}. Choose another model or engine.`,
      );
    }
    return {
      engine,
      label: descriptor.label,
      providerId: provider.id,
      modelId: input.route.modelId,
      reason: `${descriptor.label} runs the assignment in its own session with your existing sign-in, subject to Teyrin's approvals, budget and verification.`,
    };
  }

  const modelId = provider.permittedModels[0];
  if (!modelId) {
    throw new CodingEnginePolicyError(
      "engine_unavailable",
      `${descriptor.label} has no permitted model configured. Choose a ${descriptor.label} model in Settings, or use the Native engine.`,
    );
  }
  return {
    engine,
    label: descriptor.label,
    providerId: provider.id,
    modelId,
    reason: `${descriptor.label} runs the assignment in its own session with your existing sign-in, subject to Teyrin's approvals, budget and verification.`,
  };
}

/**
 * Returns the engine configured for a worker role, if any. Kept separate from
 * route selection so a missing or misconfigured engine cannot silently change
 * which model was chosen.
 */
export function engineForWorkerRole<
  T extends { readonly engineId?: string | undefined },
>(choice: T | undefined): string | undefined {
  const engine = choice?.engineId?.trim();
  return engine ? engine : undefined;
}
