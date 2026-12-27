export type ShellAppearancePreference = "dark" | "light" | "system";

const SELECTED_MODEL_STORAGE_KEY = "teyrin:selectedModel";

export function readStoredModelSelection(
  storage?: Pick<Storage, "getItem">,
): string {
  try {
    const saved = storage?.getItem(SELECTED_MODEL_STORAGE_KEY);
    return saved && saved.trim() ? saved : "auto";
  } catch {
    return "auto";
  }
}

export function writeStoredModelSelection(
  next: string,
  storage?: Pick<Storage, "setItem">,
): void {
  try {
    storage?.setItem(SELECTED_MODEL_STORAGE_KEY, next);
  } catch {
    // Ignore storage errors in sandboxed or private contexts.
  }
}

export function nextAppearancePreference(
  current: ShellAppearancePreference,
): ShellAppearancePreference {
  if (current === "system") return "light";
  if (current === "light") return "dark";
  return "system";
}

export function resolveRoutingPresetFromRoutes(
  routes:
    | {
        readonly autoRoutingMode?: string;
        readonly routingPreset?: string;
      }
    | null
    | undefined,
): string | undefined {
  if (!routes) return undefined;
  if (routes.routingPreset) return routes.routingPreset;
  if (routes.autoRoutingMode === "lowest_cost") return "economy";
  if (routes.autoRoutingMode === "best_quality") return "maximum_quality";
  return "balanced";
}
