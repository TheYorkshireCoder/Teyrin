import * as electronRuntime from "electron";
import type { BrowserWindowConstructorOptions } from "electron";

import type {
  ControlStopPillEventsV1,
  ControlStopPillV1,
} from "./control-stop-pill.js";

/**
 * Shared Capture-Excluded Always-On-Top Stop Overlay (M9 + M10).
 *
 * Security invariants (AGENTS.md Rules 5 & 6):
 * - Always-on-top (`level: "screen-saver"`), frameless, non-focusable pill so
 *   the owner always has a visible red Stop button and global hotkey reminder.
 * - Calls `window.setContentProtection(true)` (`WDA_EXCLUDEFROMCAPTURE` on
 *   Windows) so screenshots taken by Teyrin NEVER capture the Stop overlay.
 * - Strict Electron hardening: `contextIsolation: true`, `sandbox: true`,
 *   `nodeIntegration: false`, `webSecurity: true`, zero script execution in
 *   the overlay CSP, all popups denied (`action: "deny"`), and all navigations
 *   cancelled (`will-navigate`). Clicking the Stop button triggers a safe,
 *   intercepted `teyrin-control-stop://trigger` signal handled directly in main.
 */

export type ControlOverlayControllerKindV1 = "browser" | "computer";

export const CONTROL_STOP_OVERLAY_WIDTH = 396;
export const CONTROL_STOP_OVERLAY_FALLBACK_WIDTH = 560;
export const CONTROL_STOP_OVERLAY_HEIGHT = 48;
export const CONTROL_STOP_TRIGGER_URL = "teyrin-control-stop://trigger";
export const CONTROL_STOP_FALLBACK_GUIDANCE =
  "Global shortcut unavailable — click Stop here or press Esc in Teyrin";

export interface ControlOverlayWorkAreaV1 {
  readonly height: number;
  readonly width: number;
  readonly x: number;
  readonly y: number;
}

export interface ControlStopOverlayWindowLikeV1 {
  destroy(): void;
  hide(): void;
  isDestroyed(): boolean;
  isVisible(): boolean;
  loadURL(url: string): Promise<void> | void;
  on(event: "closed", listener: () => void): unknown;
  setAlwaysOnTop(flag: boolean, level?: string): void;
  setBounds?(bounds: {
    readonly height: number;
    readonly width: number;
    readonly x: number;
    readonly y: number;
  }): void;
  setContentProtection(enable: boolean): void;
  setPosition(x: number, y: number): void;
  setSize?(width: number, height: number): void;
  setVisibleOnAllWorkspaces?(visible: boolean): void;
  show(): void;
  showInactive?(): void;
  readonly webContents: {
    on(
      event: "will-navigate",
      listener: (event: { preventDefault(): void }, url: string) => void,
    ): unknown;
    setWindowOpenHandler(handler: () => { readonly action: "deny" }): unknown;
  };
}

export interface ControlStopOverlayStateV1 {
  readonly activeControllers: readonly ControlOverlayControllerKindV1[];
  readonly alwaysOnTopLevel: "screen-saver";
  readonly contentProtectionEnabled: boolean;
  readonly hotkeyLabel: string;
  readonly label: string;
  readonly shortcutGuidance: string;
  readonly shortcutRegistered: boolean;
  readonly visible: boolean;
}

export interface ControlStopOverlayOptionsV1 {
  /** Used in place of the window where a window cannot stay on top. */
  readonly createPill?: (events: ControlStopPillEventsV1) => ControlStopPillV1;
  readonly getWorkArea?: () => ControlOverlayWorkAreaV1;
  readonly hotkeyLabel?: string;
  readonly onStop: (reason: string) => Promise<void> | void;
  readonly platform?: NodeJS.Platform;
  readonly registerGlobalShortcut?: (
    accelerator: string,
    callback: () => void,
  ) => boolean;
  readonly shortcutRegistered?: boolean;
  readonly unregisterGlobalShortcut?: (accelerator: string) => void;
  readonly windowFactory?: (
    options: BrowserWindowConstructorOptions,
  ) => ControlStopOverlayWindowLikeV1;
}

/* ---------------------------------------------------------------------- */
/* Pure Helpers                                                            */
/* ---------------------------------------------------------------------- */

export function defaultControlStopHotkeyLabel(
  platform: NodeJS.Platform = process.platform,
): string {
  return platform === "darwin" ? "Cmd+Shift+Esc" : "Ctrl+Shift+Esc";
}

export function defaultControlStopAccelerator(): string {
  return "CommandOrControl+Shift+Escape";
}

export function formatControlOverlayLabel(
  activeControllers: readonly ControlOverlayControllerKindV1[],
): string {
  const hasBrowser = activeControllers.includes("browser");
  const hasComputer = activeControllers.includes("computer");
  if (hasBrowser && hasComputer) {
    return "Browser & computer control active";
  }
  if (hasComputer) {
    return "Computer control active";
  }
  if (hasBrowser) {
    return "Browser control active";
  }
  return "Control inactive";
}

export function computeControlStopOverlayBounds(
  workArea: ControlOverlayWorkAreaV1,
  shortcutRegistered = true,
): {
  readonly height: number;
  readonly width: number;
  readonly x: number;
  readonly y: number;
} {
  const targetWidth = shortcutRegistered
    ? CONTROL_STOP_OVERLAY_WIDTH
    : CONTROL_STOP_OVERLAY_FALLBACK_WIDTH;
  const width = Math.min(targetWidth, Math.max(280, workArea.width - 24));
  const x = workArea.x + Math.round((workArea.width - width) / 2);
  const y = workArea.y + 12;
  return {
    height: CONTROL_STOP_OVERLAY_HEIGHT,
    width,
    x,
    y,
  };
}

export function createControlStopOverlayWindowOptions(bounds: {
  readonly height: number;
  readonly width: number;
  readonly x: number;
  readonly y: number;
}): BrowserWindowConstructorOptions {
  return {
    alwaysOnTop: true,
    focusable: false,
    frame: false,
    fullscreenable: false,
    hasShadow: true,
    height: bounds.height,
    maximizable: false,
    minimizable: false,
    movable: false,
    resizable: false,
    show: false,
    skipTaskbar: true,
    title: "Teyrin Control Stop",
    transparent: false,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
    },
    width: bounds.width,
    x: bounds.x,
    y: bounds.y,
  };
}

export function createControlStopOverlayMarkup(input: {
  readonly hotkeyLabel: string;
  readonly label: string;
  readonly shortcutRegistered?: boolean;
}): string {
  const safeLabel = escapeHtml(input.label);
  const shortcutRegistered = input.shortcutRegistered !== false;
  const shortcutBadge = shortcutRegistered
    ? `<span class="hotkey" id="control-hotkey">${escapeHtml(input.hotkeyLabel)}</span>`
    : `<span class="hotkey hotkey--fallback" id="control-hotkey-fallback">${escapeHtml(CONTROL_STOP_FALLBACK_GUIDANCE)}</span>`;
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; connect-src 'none'; form-action 'none'; img-src 'none'" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Teyrin Stop Control</title>
    <style>
      * { box-sizing: border-box; }
      html, body {
        margin: 0;
        padding: 0;
        width: 100%;
        height: 100%;
        overflow: hidden;
        background: #111827;
        color: #f9fafb;
        font-family: "Segoe UI", Inter, ui-sans-serif, system-ui, sans-serif;
        user-select: none;
      }
      .bar {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 10px;
        width: 100%;
        height: 100%;
        padding: 0 12px;
        border: 1px solid #374151;
      }
      .status {
        display: flex;
        align-items: center;
        gap: 8px;
        min-width: 0;
      }
      .dot {
        width: 9px;
        height: 9px;
        border-radius: 999px;
        background: #ef4444;
        flex-shrink: 0;
      }
      .label {
        font-size: 13px;
        font-weight: 600;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
      }
      .hotkey {
        font-size: 11px;
        color: #d1d5db;
        background: #1f2937;
        border: 1px solid #4b5563;
        border-radius: 4px;
        padding: 2px 6px;
        white-space: nowrap;
        flex-shrink: 0;
      }
      .hotkey--fallback {
        color: #fde68a;
        border-color: #92400e;
        background: #292524;
      }
      .stop-btn {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        padding: 5px 12px;
        border-radius: 6px;
        background: #dc2626;
        color: #ffffff;
        font-size: 12px;
        font-weight: 700;
        text-decoration: none;
        white-space: nowrap;
        flex-shrink: 0;
      }
      .stop-btn:hover { background: #b91c1c; }
    </style>
  </head>
  <body>
    <div class="bar" role="region" aria-label="Active control banner">
      <div class="status">
        <span class="dot" aria-hidden="true"></span>
        <span class="label" id="control-label">${safeLabel}</span>
      </div>
      ${shortcutBadge}
      <a class="stop-btn" id="control-stop-button" href="${CONTROL_STOP_TRIGGER_URL}" role="button">Stop</a>
    </div>
  </body>
</html>`;
}

function toDataUrl(markup: string): string {
  return `data:text/html;charset=utf-8,${encodeURIComponent(markup)}`;
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>'"]/gu, (character) => {
    const escaped: Readonly<Record<string, string>> = {
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      "'": "&#39;",
      '"': "&quot;",
    };
    return escaped[character] ?? character;
  });
}

/* ---------------------------------------------------------------------- */
/* Default Electron Adapter                                                */
/* ---------------------------------------------------------------------- */

function createDefaultWindowFactory(): (
  options: BrowserWindowConstructorOptions,
) => ControlStopOverlayWindowLikeV1 {
  const runtime = electronRuntime as unknown as {
    readonly BrowserWindow?: new (
      options: BrowserWindowConstructorOptions,
    ) => ControlStopOverlayWindowLikeV1;
  };
  return (options) => {
    if (!runtime.BrowserWindow) {
      throw new Error("Electron BrowserWindow is unavailable.");
    }
    return new runtime.BrowserWindow(options);
  };
}

function createDefaultWorkAreaProvider(): () => ControlOverlayWorkAreaV1 {
  const runtime = electronRuntime as unknown as {
    readonly screen?: {
      getPrimaryDisplay(): { readonly workArea: ControlOverlayWorkAreaV1 };
    };
  };
  return () => {
    if (!runtime.screen) {
      return { height: 900, width: 1440, x: 0, y: 0 };
    }
    try {
      return runtime.screen.getPrimaryDisplay().workArea;
    } catch {
      return { height: 900, width: 1440, x: 0, y: 0 };
    }
  };
}

/* ---------------------------------------------------------------------- */
/* ControlStopOverlayV1                                                    */
/* ---------------------------------------------------------------------- */

export class ControlStopOverlayV1 {
  readonly #activeControllers = new Set<ControlOverlayControllerKindV1>();
  readonly #getWorkArea: () => ControlOverlayWorkAreaV1;
  readonly #hotkeyLabel: string;
  readonly #onStop: (reason: string) => Promise<void> | void;
  readonly #registerGlobalShortcut?: (
    accelerator: string,
    callback: () => void,
  ) => boolean;
  readonly #unregisterGlobalShortcut?: (accelerator: string) => void;
  readonly #windowFactory: (
    options: BrowserWindowConstructorOptions,
  ) => ControlStopOverlayWindowLikeV1;
  readonly #pill: ControlStopPillV1 | undefined;
  #externalShortcutRegistered: boolean;
  #registeredAccelerator: string | undefined;
  #visible = false;
  #window: ControlStopOverlayWindowLikeV1 | undefined;

  public constructor(options: ControlStopOverlayOptionsV1) {
    this.#onStop = options.onStop;
    this.#pill = options.createPill?.({
      onGone: () => {
        if (this.#visible) this.#renderAndShow();
      },
      onStop: () => {
        void this.triggerStop("Stop button clicked on control overlay");
      },
    });
    this.#windowFactory = options.windowFactory ?? createDefaultWindowFactory();
    this.#getWorkArea = options.getWorkArea ?? createDefaultWorkAreaProvider();
    this.#hotkeyLabel =
      options.hotkeyLabel ?? defaultControlStopHotkeyLabel(options.platform);
    this.#registerGlobalShortcut = options.registerGlobalShortcut;
    this.#unregisterGlobalShortcut = options.unregisterGlobalShortcut;
    this.#externalShortcutRegistered =
      options.shortcutRegistered ?? !options.registerGlobalShortcut;
  }

  public getState(): ControlStopOverlayStateV1 {
    const active = this.#orderedControllers();
    const shortcutRegistered = this.#isShortcutRegistered();
    return {
      activeControllers: active,
      alwaysOnTopLevel: "screen-saver",
      contentProtectionEnabled: true,
      hotkeyLabel: this.#hotkeyLabel,
      label: formatControlOverlayLabel(active),
      shortcutGuidance: shortcutRegistered
        ? this.#hotkeyLabel
        : CONTROL_STOP_FALLBACK_GUIDANCE,
      shortcutRegistered,
      visible: this.#visible,
    };
  }

  /**
   * Updates whether the OS-level emergency-stop global shortcut is currently
   * registered (e.g. startup registration result, re-registration, or teardown).
   * When the overlay is visible, its copy updates immediately.
   */
  public setShortcutRegistered(registered: boolean): void {
    const next = Boolean(registered);
    if (this.#externalShortcutRegistered === next) return;
    this.#externalShortcutRegistered = next;
    if (this.#visible && this.#activeControllers.size > 0) {
      this.#renderAndShow();
    }
  }

  /**
   * Marks a controller (`"browser"` or `"computer"`) active or inactive and
   * shows, updates, or hides the capture-excluded overlay accordingly.
   */
  public setControllerActive(
    controller: ControlOverlayControllerKindV1,
    active: boolean,
  ): void {
    if (active) {
      this.#activeControllers.add(controller);
      this.#renderAndShow();
    } else {
      this.#activeControllers.delete(controller);
      if (this.#activeControllers.size === 0) {
        this.hide();
      } else {
        this.#renderAndShow();
      }
    }
  }

  public show(controller: ControlOverlayControllerKindV1 = "computer"): void {
    this.setControllerActive(controller, true);
  }

  public hide(): void {
    this.#visible = false;
    this.#unregisterHotkey();
    this.#pill?.hide();
    if (this.#window && !this.#window.isDestroyed()) {
      this.#window.hide();
    }
  }

  public async triggerStop(
    reason = "Emergency Stop overlay clicked",
  ): Promise<void> {
    this.#activeControllers.clear();
    this.hide();
    await this.#onStop(reason);
  }

  public dispose(): void {
    this.#activeControllers.clear();
    this.#visible = false;
    this.#unregisterHotkey();
    this.#pill?.dispose();
    const win = this.#window;
    this.#window = undefined;
    if (win && !win.isDestroyed()) {
      win.destroy();
    }
  }

  #orderedControllers(): readonly ControlOverlayControllerKindV1[] {
    const ordered: ControlOverlayControllerKindV1[] = [];
    if (this.#activeControllers.has("browser")) ordered.push("browser");
    if (this.#activeControllers.has("computer")) ordered.push("computer");
    return ordered;
  }

  #isShortcutRegistered(): boolean {
    if (this.#registerGlobalShortcut) {
      return this.#registeredAccelerator !== undefined;
    }
    return this.#externalShortcutRegistered;
  }

  #ensureWindow(): ControlStopOverlayWindowLikeV1 {
    if (this.#window && !this.#window.isDestroyed()) {
      return this.#window;
    }
    const bounds = computeControlStopOverlayBounds(
      this.#getWorkArea(),
      this.#isShortcutRegistered(),
    );
    const options = createControlStopOverlayWindowOptions(bounds);
    const win = this.#windowFactory(options);

    // Exclude from screen capture (Windows WDA_EXCLUDEFROMCAPTURE) so Teyrin's
    // own screenshots never include the Stop overlay itself.
    win.setContentProtection(true);
    win.setAlwaysOnTop(true, "screen-saver");
    win.setVisibleOnAllWorkspaces?.(true);

    // Rule 5: deny all popups and block every navigation; only our explicit
    // synthetic Stop button trigger URL invokes `onStop()`.
    win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    win.webContents.on("will-navigate", (event, url) => {
      event.preventDefault();
      if (url === CONTROL_STOP_TRIGGER_URL) {
        void this.triggerStop("Stop button clicked on control overlay");
      }
    });
    win.on("closed", () => {
      if (this.#window === win) {
        this.#window = undefined;
        this.#visible = false;
      }
    });

    this.#window = win;
    return win;
  }

  #renderAndShow(): void {
    this.#registerHotkey();
    const shortcutRegistered = this.#isShortcutRegistered();
    const label = formatControlOverlayLabel(this.#orderedControllers());
    if (
      this.#pill?.show(
        label,
        shortcutRegistered ? this.#hotkeyLabel : "or press Esc in Teyrin",
      )
    ) {
      this.#visible = true;
      return;
    }
    const win = this.#ensureWindow();
    const bounds = computeControlStopOverlayBounds(
      this.#getWorkArea(),
      shortcutRegistered,
    );
    if (typeof win.setBounds === "function") {
      win.setBounds(bounds);
    } else {
      win.setSize?.(bounds.width, bounds.height);
      win.setPosition(bounds.x, bounds.y);
    }
    win.setContentProtection(true);
    win.setAlwaysOnTop(true, "screen-saver");

    const markup = createControlStopOverlayMarkup({
      hotkeyLabel: this.#hotkeyLabel,
      label,
      shortcutRegistered,
    });
    void win.loadURL(toDataUrl(markup));

    if (typeof win.showInactive === "function") {
      win.showInactive();
    } else {
      win.show();
    }
    this.#visible = true;
  }

  #registerHotkey(): void {
    if (!this.#registerGlobalShortcut || this.#registeredAccelerator) return;
    const accelerator = defaultControlStopAccelerator();
    try {
      const ok = this.#registerGlobalShortcut(accelerator, () => {
        void this.triggerStop(
          `Global emergency stop shortcut (${this.#hotkeyLabel}) pressed`,
        );
      });
      if (ok) {
        this.#registeredAccelerator = accelerator;
      }
    } catch {
      // Non-fatal if another app owns the hotkey; overlay Stop button remains visible.
    }
  }

  #unregisterHotkey(): void {
    if (!this.#registeredAccelerator) return;
    const prev = this.#registeredAccelerator;
    this.#registeredAccelerator = undefined;
    try {
      this.#unregisterGlobalShortcut?.(prev);
    } catch {
      // Ignore cleanup errors on shutdown.
    }
  }
}
