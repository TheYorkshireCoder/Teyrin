import { useMemo, useSyncExternalStore } from "react";

const MAX_ENTRIES = 64;

/** A short list of names kept on this computer, shared by every open view. */
function savedNames(storageKey: string) {
  const listeners = new Set<() => void>();
  let cachedRaw: string | null = null;
  let cached: readonly string[] = [];

  const clean = (value: unknown): readonly string[] =>
    Array.isArray(value)
      ? [
          ...new Set(
            value.filter(
              (entry): entry is string =>
                typeof entry === "string" && entry.trim().length > 0,
            ),
          ),
        ].slice(0, MAX_ENTRIES)
      : [];

  const read = (): readonly string[] => {
    try {
      const raw = window.localStorage.getItem(storageKey);
      if (raw === cachedRaw) return cached;
      cachedRaw = raw;
      cached = raw ? clean(JSON.parse(raw)) : [];
      return cached;
    } catch {
      return cached;
    }
  };

  return {
    read,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    write: (next: readonly string[]): void => {
      cached = clean(next);
      cachedRaw = cached.length > 0 ? JSON.stringify(cached) : null;
      try {
        if (cachedRaw === null) window.localStorage.removeItem(storageKey);
        else window.localStorage.setItem(storageKey, cachedRaw);
      } catch {
        // Without storage, keep in-memory state for the session.
      }
      for (const listener of listeners) listener();
    },
  };
}

const favouriteModels = savedNames("teyrin.favouriteModels.v1");
const openGroups = savedNames("teyrin.openModelGroups.v1");

export function favouriteModelKey(providerId: string, modelId: string): string {
  return `${providerId}|${modelId}`;
}

export function getFavouriteModels(): readonly string[] {
  return favouriteModels.read();
}

export function toggleFavouriteModel(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return false;
  const current = favouriteModels.read();
  if (current.includes(trimmed)) {
    favouriteModels.write(current.filter((entry) => entry !== trimmed));
    return false;
  }
  favouriteModels.write([trimmed, ...current]);
  return true;
}

export function useFavouriteModels(): ReadonlySet<string> {
  const list = useSyncExternalStore(
    favouriteModels.subscribe,
    favouriteModels.read,
  );
  return useMemo(() => new Set(list), [list]);
}

/** The services whose models are showing in the picker. */
export function useOpenGroups(): ReadonlySet<string> {
  const list = useSyncExternalStore(openGroups.subscribe, openGroups.read);
  return useMemo(() => new Set(list), [list]);
}

export function setOpenGroups(names: readonly string[]): void {
  openGroups.write(names);
}
