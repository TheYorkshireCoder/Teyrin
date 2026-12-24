export function isMacPlatform(): boolean {
  if (typeof navigator === "undefined") return false;
  const platform =
    (navigator as { readonly userAgentData?: { readonly platform?: string } })
      .userAgentData?.platform ??
    navigator.platform ??
    navigator.userAgent ??
    "";
  return /mac/iu.test(platform);
}

export function isLinuxPlatform(): boolean {
  if (typeof navigator === "undefined") return false;
  return /linux/iu.test(navigator.platform ?? navigator.userAgent ?? "");
}

export function primaryModLabel(): string {
  return isMacPlatform() ? "Cmd" : "Ctrl";
}

export function defaultQuickCaptureLabel(): string {
  return isMacPlatform() ? "Option+Space" : "Alt+Space";
}

export function defaultBrowserStopLabel(): string {
  return isMacPlatform() ? "Cmd+Shift+Esc" : "Ctrl+Shift+Esc";
}
