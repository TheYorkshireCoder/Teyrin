import { useSyncExternalStore } from "react";

const STORAGE_KEY = "teyrin.favouriteModels.v1";
const MAX_FAVOURITES = 64;
const listeners = new Set<() => void>();

let cachedRaw: string | null = null;
let cachedList: readonly string[] = [];

function readSnapshot(): readonly string[] {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (raw === cachedRaw) return cachedList;
    cachedRaw = raw;
    if (!raw) {
      cachedList = [];
      return cachedList;
    }
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      cachedList = [];
      return cachedList;
    }
    const clean = [
      ...new Set(
        parsed.filter(
          (entry): entry is string =>
            typeof entry === "string" && entry.trim().length > 0,
        ),
      ),
    ].slice(0, MAX_FAVOURITES);
    cachedList = clean;
    return cachedList;
  } catch {
    return [];
  }
}

function writeSnapshot(next: readonly string[]): void {
  const unique = [
    ...new Set(next.filter((entry) => entry.trim().length > 0)),
  ].slice(0, MAX_FAVOURITES);
  const raw = unique.length > 0 ? JSON.stringify(unique) : null;
  cachedRaw = raw;
  cachedList = unique;
  try {
    if (raw === null) window.localStorage.removeItem(STORAGE_KEY);
    else window.localStorage.setItem(STORAGE_KEY, raw);
  } catch {
    // Without storage, keep in-memory state for the session.
  }
  for (const listener of listeners) listener();
}

export function favouriteModelKey(providerId: string, modelId: string): string {
  return `${providerId}|${modelId}`;
}

export function getFavouriteModels(): readonly string[] {
  return readSnapshot();
}

export function toggleFavouriteModel(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return false;
  const current = readSnapshot();
  if (current.includes(trimmed)) {
    writeSnapshot(current.filter((entry) => entry !== trimmed));
    return false;
  }
  writeSnapshot([trimmed, ...current]);
  return true;
}

export function useFavouriteModels(): ReadonlySet<string> {
  const list = useSyncExternalStore((listener) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  }, readSnapshot);
  return new Set(list);
}
