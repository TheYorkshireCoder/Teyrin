import { existsSync } from "node:fs";
import { arch, platform, totalmem } from "node:os";
import { join } from "node:path";

/*
 * Decides how large a local model Auto may pick for interactive chat on this
 * machine. A 17 GB model running on a CPU-only Windows PC takes minutes to
 * answer, which shows up as "Response stopped before finishing". Apple
 * Silicon shares memory with its GPU, and an NVIDIA GPU offloads layers, so
 * those machines get a larger budget. Models the owner picks by hand are never
 * limited by this.
 */

const GIB = 1024 ** 3;

export interface LocalHardwareProfileV1 {
  readonly arch: string;
  readonly competingHeavyProcessCount?: number;
  readonly freeMemoryBytes?: number;
  readonly gpuVendor?: "amd" | "apple" | "intel" | "none" | "nvidia";
  readonly hasDiscreteGpu: boolean;
  readonly platform: NodeJS.Platform;
  readonly totalMemoryBytes: number;
}

function detectNvidiaGpu(): boolean {
  const candidates =
    platform() === "win32"
      ? [
          join(
            process.env["SystemRoot"] ?? "C:\\Windows",
            "System32",
            "nvidia-smi.exe",
          ),
          "C:\\Program Files\\NVIDIA Corporation\\NVSMI\\nvidia-smi.exe",
        ]
      : ["/usr/bin/nvidia-smi", "/usr/local/bin/nvidia-smi"];
  return candidates.some((candidate) => {
    try {
      return existsSync(candidate);
    } catch {
      return false;
    }
  });
}

let cachedProfile: LocalHardwareProfileV1 | undefined;

export function detectLocalHardwareProfile(): LocalHardwareProfileV1 {
  cachedProfile ??= {
    platform: platform(),
    arch: arch(),
    totalMemoryBytes: totalmem(),
    hasDiscreteGpu: detectNvidiaGpu(),
  };
  return cachedProfile;
}

/**
 * Largest local model file (bytes) Auto may choose for interactive chat.
 */
export function localChatModelBudgetBytes(
  profile: LocalHardwareProfileV1 = detectLocalHardwareProfile(),
): number {
  const appleSilicon =
    profile.platform === "darwin" && profile.arch === "arm64";
  if (appleSilicon || profile.hasDiscreteGpu) {
    return Math.max(6 * GIB, Math.floor(profile.totalMemoryBytes * 0.5));
  }
  // CPU-only: small models (about 8B parameters at 4-bit) stay usable.
  return Math.min(6 * GIB, Math.floor(profile.totalMemoryBytes * 0.25));
}

/**
 * Removes local Ollama models that are too large for this machine from an
 * Auto candidate list. A route the owner pinned is kept, and if nothing else
 * (or no classification-eligible route, when `isEligible` is supplied) is left
 * the original list is returned so chat still has a model.
 */
export function dropOversizedLocalCandidates<
  T extends { readonly providerId: string; readonly model: string },
>(
  candidates: readonly T[],
  sizes: ReadonlyMap<string, number> | undefined,
  options: {
    readonly budgetBytes?: number;
    readonly isEligible?: (candidate: T) => boolean;
    readonly pinned?: { readonly providerId: string; readonly model: string };
  } = {},
): readonly T[] {
  if (!sizes || sizes.size === 0) return candidates;
  const budget = options.budgetBytes ?? localChatModelBudgetBytes();
  const kept = candidates.filter((candidate) => {
    if (candidate.providerId !== "ollama") return true;
    if (
      options.pinned &&
      options.pinned.providerId === candidate.providerId &&
      options.pinned.model === candidate.model
    ) {
      return true;
    }
    return !isLocalModelTooLargeForAuto(sizes.get(candidate.model), budget);
  });
  if (kept.length === 0) return candidates;
  if (
    options.isEligible &&
    !kept.some((candidate) => options.isEligible!(candidate)) &&
    candidates.some((candidate) => options.isEligible!(candidate))
  ) {
    return candidates;
  }
  return kept;
}

/**
 * True when a local model is too large for Auto to use for chat here.
 * Unknown sizes are allowed.
 */
export function isLocalModelTooLargeForAuto(
  sizeBytes: number | undefined,
  budgetBytes: number = localChatModelBudgetBytes(),
): boolean {
  return (
    typeof sizeBytes === "number" &&
    Number.isFinite(sizeBytes) &&
    sizeBytes > budgetBytes
  );
}

/**
 * Estimates a safe interactive context token ceiling for a local model based
 * on the memory left beside its weights, and competing heavy processes. Live
 * shortages are handled by the resource manager's pressure level.
 */
export function estimateLocalContextBudgetV1(input: {
  readonly modelSizeBytes?: number;
  readonly parameterBillions?: number;
  readonly profile?: LocalHardwareProfileV1;
}): number {
  const profile = input.profile ?? detectLocalHardwareProfile();
  const weightBytes =
    input.modelSizeBytes ??
    (input.parameterBillions !== undefined
      ? Math.round(input.parameterBillions * 0.65 * GIB)
      : 4 * GIB);
  // What the weights and the conversation can take together. Apple lets the GPU
  // use about 70% of memory; elsewhere what the GPU can't hold spills to RAM.
  // This is not `localChatModelBudgetBytes`, which limits the weights alone.
  const capacityBytes = Math.floor(
    profile.totalMemoryBytes *
      (profile.platform === "darwin" && profile.arch === "arm64" ? 0.7 : 0.6),
  );
  // The free figure is left out: before a model loads it counts file cache the
  // system will give up, and afterwards the conversation's room is already taken.
  const kvHeadroomBytes = Math.max(0, capacityBytes - weightBytes);
  const pressurePenalty =
    (profile.competingHeavyProcessCount ?? 0) >= 2 ? 0.5 : 1;
  // Conservative ~128 MiB KV-cache allowance per 1k tokens for typical 14B-32B local weights.
  const tokens = Math.floor(
    (kvHeadroomBytes / (128 * 1024 * 1024)) * 1_024 * pressurePenalty,
  );
  return Math.max(4_096, Math.min(128_000, Math.round(tokens / 1_024) * 1_024));
}

/**
 * Prevents Auto from falling back complex coding/orchestration roles onto
 * small (<14B) or non-tool-calling local models when cloud/CLI options exist.
 */
export function isLocalModelEligibleForComplexCodingV1(input: {
  readonly parameterBillions?: number;
  readonly supportsTools?: boolean;
}): boolean {
  if (input.supportsTools === false) return false;
  if (
    input.parameterBillions !== undefined &&
    Number.isFinite(input.parameterBillions) &&
    input.parameterBillions < 14
  ) {
    return false;
  }
  return true;
}
