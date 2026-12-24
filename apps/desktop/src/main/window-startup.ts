export interface PrimaryWindowPresentation {
  focus(): void;
  isDestroyed(): boolean;
  isMaximized(): boolean;
  isMinimized(): boolean;
  maximize(): void;
  restore(): void;
  show(): void;
}

/**
 * Presents the one primary desktop window in the product's supported startup
 * state. Windows can ignore a maximise request while a window is hidden, so
 * the state is checked again after show rather than trusting the first call.
 */
export function presentPrimaryWindowMaximized(
  window: PrimaryWindowPresentation | undefined,
): void {
  if (!window || window.isDestroyed()) return;
  if (window.isMinimized()) window.restore();
  if (!window.isMaximized()) window.maximize();
  window.show();
  if (!window.isMaximized()) window.maximize();
  window.focus();
}

export interface FirstPaintWindow {
  once(event: "ready-to-show", listener: () => void): unknown;
  readonly webContents: {
    once(event: "did-finish-load", listener: () => void): unknown;
  };
}

/**
 * Runs `present` once, when a hidden window has something to show. On Linux
 * with Wayland a hidden window is never painted, so "ready-to-show" may never
 * come and the window would stay hidden: there, the loaded page is enough.
 */
export function whenReadyToPresent(
  window: FirstPaintWindow,
  present: () => void,
  platform: NodeJS.Platform = process.platform,
): void {
  let presented = false;
  const once = () => {
    if (presented) return;
    presented = true;
    present();
  };
  window.once("ready-to-show", once);
  if (platform === "linux") window.webContents.once("did-finish-load", once);
}
