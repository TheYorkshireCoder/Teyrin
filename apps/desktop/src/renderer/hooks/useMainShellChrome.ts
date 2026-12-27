import { useCallback, useEffect, useState } from "react";
import type { Dispatch, SetStateAction } from "react";

import type {
  AppearancePreference,
  NavDestination,
  SettingsTabId,
} from "../types/app";
import {
  nextAppearancePreference,
  readStoredModelSelection,
  resolveRoutingPresetFromRoutes,
  writeStoredModelSelection,
} from "./main-shell-chrome-helpers";

export interface FocusConnectionRequestV1 {
  readonly connectionId: string;
  readonly nonce: number;
}

export interface UseMainShellChromeInput {
  readonly providerState: FounderProviderStateView | null;
  readonly setDestination: Dispatch<SetStateAction<NavDestination>>;
  readonly setSettingsTab: Dispatch<SetStateAction<SettingsTabId>>;
  readonly setThemePreference: Dispatch<SetStateAction<AppearancePreference>>;
  readonly themePreference: AppearancePreference;
}

export function useMainShellChrome({
  providerState,
  setDestination,
  setSettingsTab,
  setThemePreference,
  themePreference,
}: UseMainShellChromeInput) {
  const [focusScheduleId, setFocusScheduleId] = useState<string | null>(null);
  const [focusConnectionRequest, setFocusConnectionRequest] =
    useState<FocusConnectionRequestV1 | null>(null);
  const [selectedModelValue, setSelectedModelValueState] = useState(() =>
    readStoredModelSelection(
      typeof window !== "undefined" ? window.localStorage : undefined,
    ),
  );
  const [defaultRoutingPreset, setDefaultRoutingPreset] = useState<
    string | undefined
  >(undefined);
  const [isCompactViewport, setIsCompactViewport] = useState(() =>
    typeof window !== "undefined" ? window.innerWidth <= 1040 : false,
  );

  useEffect(
    () =>
      window.teyrin?.schedule?.onOpen?.(({ scheduleId }) => {
        setFocusScheduleId(scheduleId);
        setDestination("automations");
      }),
    [setDestination],
  );

  useEffect(
    () =>
      window.teyrin?.connectors?.onOpen?.(({ connectionId }) => {
        setFocusConnectionRequest((prev) => ({
          connectionId,
          nonce: (prev?.nonce ?? 0) + 1,
        }));
        setSettingsTab("connections");
        setDestination("settings");
      }),
    [setDestination, setSettingsTab],
  );

  useEffect(() => {
    if (typeof window === "undefined" || !window.matchMedia) return;
    const mql = window.matchMedia("(max-width: 1040px)");
    const sync = () => setIsCompactViewport(mql.matches);
    sync();
    mql.addEventListener("change", sync);
    return () => mql.removeEventListener("change", sync);
  }, []);

  useEffect(() => {
    let active = true;
    const loadRoutes = window.teyrin?.routes?.get;
    if (!loadRoutes) return;
    void loadRoutes()
      .then((routes) => {
        if (!active) return;
        const preset = resolveRoutingPresetFromRoutes(routes);
        if (preset) setDefaultRoutingPreset(preset);
      })
      .catch(() => {
        // Keep balanced fallback if routes cannot be loaded yet.
      });
    return () => {
      active = false;
    };
  }, [providerState]);

  const setSelectedModelValue = useCallback((next: string) => {
    setSelectedModelValueState(next);
    writeStoredModelSelection(
      next,
      typeof window !== "undefined" ? window.localStorage : undefined,
    );
  }, []);

  const cycleTheme = useCallback(() => {
    const next = nextAppearancePreference(themePreference);
    setThemePreference(next);
    void window.teyrin?.appearance?.set(next).catch(() => undefined);
  }, [setThemePreference, themePreference]);

  const setTheme = useCallback(
    (next: AppearancePreference) => {
      setThemePreference(next);
      void window.teyrin?.appearance?.set(next).catch(() => undefined);
    },
    [setThemePreference],
  );

  return {
    cycleTheme,
    defaultRoutingPreset,
    focusConnectionRequest,
    focusScheduleId,
    isCompactViewport,
    selectedModelValue,
    setSelectedModelValue,
    setTheme,
  };
}
