import { useEffect, useState } from "react";

import { QuickCaptureOverlay } from "./QuickCaptureOverlay";
import { useThemeSync } from "../services/use-chat-helpers";
import type { AppearancePreference } from "../types/app";
import { defaultQuickCaptureLabel } from "../utils/platform-shortcuts";

export function QuickCaptureRoot() {
  const [themePreference, setThemePreference] =
    useState<AppearancePreference>("system");
  const [shortcutLabel, setShortcutLabel] = useState(defaultQuickCaptureLabel);

  useThemeSync(themePreference);

  useEffect(() => {
    void window.teyrin?.appearance
      ?.get()
      .then((res) => setThemePreference(res.preference))
      .catch(() => undefined);
    void window.teyrin?.quickCapture
      ?.getStatus()
      .then((status) => setShortcutLabel(status.shortcut))
      .catch(() => undefined);
  }, []);

  return (
    <QuickCaptureOverlay
      onClose={() => {
        void window.teyrin?.quickCapture?.hide().catch(() => undefined);
      }}
      onResizeHeight={(height) => {
        void window.teyrin?.quickCapture?.resize(height).catch(() => undefined);
      }}
      onSubmit={async (payload) => {
        if (!window.teyrin?.quickCapture) {
          throw new Error("Quick Capture bridge is unavailable.");
        }
        await window.teyrin.quickCapture.submit(payload);
      }}
      shortcutLabel={shortcutLabel}
    />
  );
}
