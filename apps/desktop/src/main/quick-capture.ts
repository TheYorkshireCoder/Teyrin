import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import * as electronRuntime from "electron";
import type { BrowserWindowConstructorOptions } from "electron";

/**
 * Global Windows Quick-Capture Hotkey (`Alt+Space`) and sleek floating overlay
 * window manager.
 *
 * Security invariants (AGENTS.md Rule 5):
 * - Floating BrowserWindow enforces `contextIsolation: true`, `sandbox: true`,
 *   `nodeIntegration: false`, `webSecurity: true`.
 * - Denies all navigations (`will-navigate`) and popups (`setWindowOpenHandler`).
 * - Handles globalShortcut registration conflicts gracefully without crashing.
 */

export const DEFAULT_QUICK_CAPTURE_SHORTCUT = "Alt+Space";

export function defaultQuickCaptureShortcut(
  platform: NodeJS.Platform = process.platform,
): string {
  return platform === "darwin"
    ? "Option+Space"
    : DEFAULT_QUICK_CAPTURE_SHORTCUT;
}

/**
 * Other assistants also claim the usual shortcut. Tried in order when it is
 * taken and the owner has never chosen one, so nobody starts with a warning.
 */
export const QUICK_CAPTURE_FALLBACK_SHORTCUTS = [
  "Alt+Shift+Space",
  "Ctrl+Alt+Space",
] as const;

export function defaultBrowserStopHotkeyLabel(
  platform: NodeJS.Platform = process.platform,
): string {
  return platform === "darwin" ? "Cmd+Shift+Esc" : "Ctrl+Shift+Esc";
}

export const QUICK_CAPTURE_WIDTH = 640;
export const QUICK_CAPTURE_MIN_HEIGHT = 120;
export const QUICK_CAPTURE_MAX_HEIGHT = 240;

export type QuickCaptureModeV1 = "ask" | "memory";

export interface QuickCaptureConfigV1 {
  readonly enabled: boolean;
  readonly shortcut: string;
}

export interface QuickCaptureStatusV1 {
  readonly conflict: boolean;
  readonly enabled: boolean;
  readonly error?: string;
  readonly registered: boolean;
  readonly shortcut: string;
  readonly windowVisible: boolean;
}

export interface QuickCapturePayloadV1 {
  readonly mode: QuickCaptureModeV1;
  readonly text: string;
}

export interface QuickCaptureWindowLikeV1 {
  focus(): void;
  hide(): void;
  isDestroyed(): boolean;
  isVisible(): boolean;
  loadFile(
    filePath: string,
    options?: { readonly query?: Record<string, string> },
  ): Promise<void> | void;
  loadURL(url: string): Promise<void> | void;
  on(event: "blur" | "closed", listener: () => void): unknown;
  setPosition(x: number, y: number): void;
  setSize(width: number, height: number): void;
  show(): void;
  readonly webContents: {
    readonly id?: number;
    on(
      event: "will-navigate",
      listener: (event: { preventDefault(): void }) => void,
    ): unknown;
    send(channel: string, ...args: unknown[]): void;
    setWindowOpenHandler(handler: () => { readonly action: "deny" }): unknown;
  };
  destroy(): void;
}

export interface QuickCaptureElectronAdapterV1 {
  readonly createWindow: (
    options: BrowserWindowConstructorOptions,
  ) => QuickCaptureWindowLikeV1;
  readonly getCursorWorkArea: () => {
    readonly height: number;
    readonly width: number;
    readonly x: number;
    readonly y: number;
  };
  readonly registerShortcut: (
    accelerator: string,
    callback: () => void,
  ) => boolean;
  readonly unregisterShortcut: (accelerator: string) => void;
}

export interface QuickCaptureManagerOptionsV1 {
  /** Explicit config JSON path; defaults to `<userDataDir>/quick-capture.json`. */
  readonly configPath?: string;
  /** Optional Electron runtime override for deterministic unit tests. */
  readonly electron?: QuickCaptureElectronAdapterV1;
  /** Focuses the main desktop window after a quick-capture submission. */
  readonly focusMainWindow?: () => void;
  /** Callback invoked when the owner submits a prompt or quick memory note. */
  readonly onCapture: (payload: QuickCapturePayloadV1) => Promise<void> | void;
  /** Absolute path to the desktop preload script. */
  readonly preloadPath: string;
  /** Packaged HTML file path (used when `rendererUrl` is not provided). */
  readonly rendererFilePath?: string;
  /** Dev server base URL (e.g. `http://127.0.0.1:5173`). */
  readonly rendererUrl?: string;
  /** Base userData directory for persisting `quick-capture.json`. */
  readonly userDataDir?: string;
  /** Optional platform override for deterministic shortcut defaults. */
  readonly platform?: NodeJS.Platform;
}

const VALID_MODIFIERS = new Set([
  "alt",
  "altgr",
  "cmd",
  "cmdorctrl",
  "command",
  "commandorcontrol",
  "control",
  "ctrl",
  "meta",
  "option",
  "shift",
  "super",
]);

const VALID_NAMED_KEYS = new Set([
  "backspace",
  "delete",
  "down",
  "end",
  "enter",
  "escape",
  "home",
  "insert",
  "left",
  "pagedown",
  "pageup",
  "plus",
  "return",
  "right",
  "space",
  "tab",
  "up",
]);

const VALID_SINGLE_KEY_RE =
  /^(?:[A-Za-z0-9]|F(?:[1-9]|1[0-9]|2[0-4])|[`\-=[\]\\;',./])$/u;

export interface ShortcutValidationResultV1 {
  readonly normalized?: string;
  readonly reason?: string;
  readonly valid: boolean;
}

/**
 * Validates an Electron globalShortcut accelerator string.
 * Requires at least one modifier key plus one valid primary key so bare
 * typing keys can never hijack normal Windows input.
 */
export function validateQuickCaptureShortcut(
  raw: string,
): ShortcutValidationResultV1 {
  if (typeof raw !== "string") {
    return { reason: "Shortcut must be a string.", valid: false };
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 64 || /[\r\n\0]/u.test(trimmed)) {
    return { reason: "Shortcut is empty or too long.", valid: false };
  }

  const parts = trimmed
    .split("+")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  if (parts.length < 2 || parts.length > 4) {
    return {
      reason:
        "Shortcut must combine at least one modifier (e.g. Alt or Ctrl+Shift) with a key.",
      valid: false,
    };
  }

  const keyPart = parts[parts.length - 1]!;
  const modifierParts = parts.slice(0, -1);
  const seenModifiers = new Set<string>();
  const normalizedModifiers: string[] = [];

  for (const mod of modifierParts) {
    const lower = mod.toLowerCase();
    if (!VALID_MODIFIERS.has(lower)) {
      return {
        reason: `"${mod}" is not a supported shortcut modifier.`,
        valid: false,
      };
    }
    if (seenModifiers.has(lower)) {
      return {
        reason: `Duplicate modifier "${mod}" in shortcut.`,
        valid: false,
      };
    }
    seenModifiers.add(lower);
    normalizedModifiers.push(canonicalModifierName(lower));
  }

  const lowerKey = keyPart.toLowerCase();
  if (VALID_MODIFIERS.has(lowerKey)) {
    return {
      reason: "Shortcut must end with a non-modifier key (such as Space).",
      valid: false,
    };
  }
  if (!VALID_NAMED_KEYS.has(lowerKey) && !VALID_SINGLE_KEY_RE.test(keyPart)) {
    return {
      reason: `"${keyPart}" is not a supported shortcut key.`,
      valid: false,
    };
  }

  const normalizedKey = VALID_NAMED_KEYS.has(lowerKey)
    ? `${lowerKey[0]!.toUpperCase()}${lowerKey.slice(1)}`
    : keyPart.length === 1
      ? keyPart.toUpperCase()
      : keyPart.toUpperCase();

  return {
    normalized: [...normalizedModifiers, normalizedKey].join("+"),
    valid: true,
  };
}

function canonicalModifierName(lower: string): string {
  switch (lower) {
    case "alt":
      return "Alt";
    case "altgr":
      return "AltGr";
    case "cmd":
    case "command":
      return "Command";
    case "cmdorctrl":
    case "commandorcontrol":
      return "CommandOrControl";
    case "ctrl":
    case "control":
      return "Control";
    case "meta":
      return "Meta";
    case "option":
      return "Option";
    case "shift":
      return "Shift";
    case "super":
      return "Super";
    default:
      return lower;
  }
}

export function computeQuickCaptureBounds(workArea: {
  readonly height: number;
  readonly width: number;
  readonly x: number;
  readonly y: number;
}): {
  readonly height: number;
  readonly width: number;
  readonly x: number;
  readonly y: number;
} {
  const width = Math.min(
    QUICK_CAPTURE_WIDTH,
    Math.max(320, workArea.width - 32),
  );
  const x = workArea.x + Math.round((workArea.width - width) / 2);
  const y = workArea.y + Math.max(24, Math.round(workArea.height * 0.16));
  return {
    height: QUICK_CAPTURE_MIN_HEIGHT,
    width,
    x,
    y,
  };
}

export function buildQuickCaptureRendererUrl(baseUrl: string): string {
  const parsed = new URL(baseUrl);
  parsed.searchParams.set("view", "quick-capture");
  return parsed.toString();
}

export function createQuickCaptureWindowOptions(
  preloadPath: string,
  bounds: {
    readonly height: number;
    readonly width: number;
    readonly x: number;
    readonly y: number;
  },
): BrowserWindowConstructorOptions {
  return {
    alwaysOnTop: true,
    frame: false,
    fullscreenable: false,
    height: bounds.height,
    maximizable: false,
    minimizable: false,
    movable: true,
    resizable: false,
    show: false,
    skipTaskbar: true,
    title: "Teyrin Quick Capture",
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      preload: preloadPath,
      sandbox: true,
      webSecurity: true,
    },
    width: bounds.width,
    x: bounds.x,
    y: bounds.y,
  };
}

function createDefaultElectronAdapter(): QuickCaptureElectronAdapterV1 {
  const runtime = electronRuntime as unknown as {
    readonly BrowserWindow?: new (
      options: BrowserWindowConstructorOptions,
    ) => QuickCaptureWindowLikeV1;
    readonly globalShortcut?: {
      register(accelerator: string, callback: () => void): boolean;
      unregister(accelerator: string): void;
    };
    readonly screen?: {
      getCursorScreenPoint(): { readonly x: number; readonly y: number };
      getDisplayNearestPoint(point: {
        readonly x: number;
        readonly y: number;
      }): {
        readonly workArea: {
          readonly height: number;
          readonly width: number;
          readonly x: number;
          readonly y: number;
        };
      };
      getPrimaryDisplay(): {
        readonly workArea: {
          readonly height: number;
          readonly width: number;
          readonly x: number;
          readonly y: number;
        };
      };
    };
  };

  return {
    createWindow(options) {
      if (!runtime.BrowserWindow) {
        throw new Error("Electron BrowserWindow is unavailable.");
      }
      return new runtime.BrowserWindow(options);
    },
    getCursorWorkArea() {
      if (!runtime.screen) {
        return { height: 900, width: 1440, x: 0, y: 0 };
      }
      try {
        const cursor = runtime.screen.getCursorScreenPoint();
        return runtime.screen.getDisplayNearestPoint(cursor).workArea;
      } catch {
        return runtime.screen.getPrimaryDisplay().workArea;
      }
    },
    registerShortcut(accelerator, callback) {
      if (!runtime.globalShortcut) return false;
      return runtime.globalShortcut.register(accelerator, callback);
    },
    unregisterShortcut(accelerator) {
      runtime.globalShortcut?.unregister(accelerator);
    },
  };
}

export class QuickCaptureManager {
  readonly #configPath?: string;
  readonly #defaultShortcut: string;
  readonly #electron: QuickCaptureElectronAdapterV1;
  readonly #focusMainWindow?: () => void;
  readonly #onCapture: (payload: QuickCapturePayloadV1) => Promise<void> | void;
  readonly #preloadPath: string;
  readonly #rendererFilePath?: string;
  readonly #rendererUrl?: string;

  #config: QuickCaptureConfigV1;
  #registeredShortcut?: string;
  #conflict = false;
  #hasSavedConfig = false;
  #lastError?: string;
  #window: QuickCaptureWindowLikeV1 | null = null;

  public constructor(options: QuickCaptureManagerOptionsV1) {
    this.#configPath =
      options.configPath ??
      (options.userDataDir
        ? join(options.userDataDir, "quick-capture.json")
        : undefined);
    this.#defaultShortcut = defaultQuickCaptureShortcut(options.platform);
    this.#electron = options.electron ?? createDefaultElectronAdapter();
    this.#focusMainWindow = options.focusMainWindow;
    this.#onCapture = options.onCapture;
    this.#preloadPath = options.preloadPath;
    this.#rendererFilePath = options.rendererFilePath;
    this.#rendererUrl = options.rendererUrl;
    this.#config = this.#loadPersistedConfig();
  }

  public getConfig(): QuickCaptureConfigV1 {
    return { ...this.#config };
  }

  public getWindowWebContentsId(): number | undefined {
    if (!this.#window || this.#window.isDestroyed()) return undefined;
    return this.#window.webContents.id;
  }

  public getStatus(): QuickCaptureStatusV1 {
    return {
      conflict: this.#conflict,
      enabled: this.#config.enabled,
      ...(this.#lastError ? { error: this.#lastError } : {}),
      registered: this.#registeredShortcut !== undefined,
      shortcut: this.#config.shortcut,
      windowVisible: Boolean(
        this.#window && !this.#window.isDestroyed() && this.#window.isVisible(),
      ),
    };
  }

  /**
   * Applies the current config and registers the configured global shortcut
   * if enabled. Never throws on registration conflicts.
   */
  public start(): QuickCaptureStatusV1 {
    const first = this.#syncShortcutRegistration();
    if (!first.conflict || this.#hasSavedConfig) return first;
    const usual = this.#config;
    for (const fallback of QUICK_CAPTURE_FALLBACK_SHORTCUTS) {
      const { normalized } = validateQuickCaptureShortcut(fallback);
      if (!normalized) continue;
      this.#config = { ...usual, shortcut: normalized };
      const next = this.#syncShortcutRegistration();
      if (!next.conflict) return next;
    }
    this.#config = usual;
    return this.#syncShortcutRegistration();
  }

  public updateConfig(
    patch: Partial<QuickCaptureConfigV1>,
  ): QuickCaptureStatusV1 {
    let nextShortcut = this.#config.shortcut;
    if (patch.shortcut !== undefined) {
      const validation = validateQuickCaptureShortcut(patch.shortcut);
      if (!validation.valid || !validation.normalized) {
        throw new TypeError(validation.reason ?? "Invalid shortcut.");
      }
      nextShortcut = validation.normalized;
    }
    const nextEnabled =
      typeof patch.enabled === "boolean" ? patch.enabled : this.#config.enabled;

    this.#config = {
      enabled: nextEnabled,
      shortcut: nextShortcut,
    };
    this.#savePersistedConfig(this.#config);
    return this.#syncShortcutRegistration();
  }

  public toggle(): void {
    if (
      this.#window &&
      !this.#window.isDestroyed() &&
      this.#window.isVisible()
    ) {
      this.hide();
      return;
    }
    this.show();
  }

  public show(): void {
    const win = this.#ensureWindow();
    const workArea = this.#electron.getCursorWorkArea();
    const bounds = computeQuickCaptureBounds(workArea);
    win.setPosition(bounds.x, bounds.y);
    win.setSize(bounds.width, QUICK_CAPTURE_MIN_HEIGHT);
    win.show();
    win.focus();
    win.webContents.send("teyrin:quick-capture:opened", {
      shortcut: this.#config.shortcut,
    });
  }

  public hide(): void {
    if (this.#window && !this.#window.isDestroyed()) {
      this.#window.hide();
    }
  }

  public resize(height: number): void {
    if (!this.#window || this.#window.isDestroyed()) return;
    const clamped = Math.max(
      QUICK_CAPTURE_MIN_HEIGHT,
      Math.min(QUICK_CAPTURE_MAX_HEIGHT, Math.round(height)),
    );
    this.#window.setSize(QUICK_CAPTURE_WIDTH, clamped);
  }

  public async submit(payload: QuickCapturePayloadV1): Promise<void> {
    const text = typeof payload.text === "string" ? payload.text.trim() : "";
    if (!text) {
      throw new TypeError("Quick-capture text cannot be empty.");
    }
    if (text.length > 8_000) {
      throw new TypeError("Quick-capture text exceeds 8,000 characters.");
    }
    const mode: QuickCaptureModeV1 =
      payload.mode === "memory" ? "memory" : "ask";

    this.hide();
    this.#focusMainWindow?.();
    await this.#onCapture({ mode, text });
  }

  public dispose(): void {
    this.#unregisterCurrentShortcut();
    if (this.#window && !this.#window.isDestroyed()) {
      this.#window.destroy();
    }
    this.#window = null;
  }

  #ensureWindow(): QuickCaptureWindowLikeV1 {
    if (this.#window && !this.#window.isDestroyed()) {
      return this.#window;
    }
    const workArea = this.#electron.getCursorWorkArea();
    const bounds = computeQuickCaptureBounds(workArea);
    const options = createQuickCaptureWindowOptions(this.#preloadPath, bounds);
    const win = this.#electron.createWindow(options);

    win.webContents.on("will-navigate", (event) => {
      event.preventDefault();
    });
    win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));

    win.on("blur", () => {
      if (!win.isDestroyed() && win.isVisible()) {
        win.hide();
      }
    });
    win.on("closed", () => {
      if (this.#window === win) {
        this.#window = null;
      }
    });

    if (this.#rendererUrl) {
      void win.loadURL(buildQuickCaptureRendererUrl(this.#rendererUrl));
    } else if (this.#rendererFilePath) {
      void win.loadFile(this.#rendererFilePath, {
        query: { view: "quick-capture" },
      });
    }

    this.#window = win;
    return win;
  }

  #syncShortcutRegistration(): QuickCaptureStatusV1 {
    this.#unregisterCurrentShortcut();
    this.#conflict = false;
    this.#lastError = undefined;

    if (!this.#config.enabled) {
      return this.getStatus();
    }

    try {
      const ok = this.#electron.registerShortcut(this.#config.shortcut, () => {
        this.toggle();
      });
      if (ok) {
        this.#registeredShortcut = this.#config.shortcut;
      } else {
        this.#conflict = true;
        this.#lastError = `Shortcut "${this.#config.shortcut}" is already registered by another app.`;
      }
    } catch (error) {
      this.#conflict = true;
      this.#lastError =
        error instanceof Error && error.message
          ? error.message
          : `Could not register shortcut "${this.#config.shortcut}".`;
    }

    return this.getStatus();
  }

  #unregisterCurrentShortcut(): void {
    if (!this.#registeredShortcut) return;
    const prev = this.#registeredShortcut;
    this.#registeredShortcut = undefined;
    try {
      this.#electron.unregisterShortcut(prev);
    } catch {
      // Ignore shutdown cleanup errors when Electron app is already tearing down.
    }
  }

  #loadPersistedConfig(): QuickCaptureConfigV1 {
    const defaults: QuickCaptureConfigV1 = {
      enabled: true,
      shortcut: this.#defaultShortcut,
    };
    if (!this.#configPath || !existsSync(this.#configPath)) {
      return defaults;
    }
    try {
      const parsed = JSON.parse(
        readFileSync(this.#configPath, "utf8"),
      ) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return defaults;
      }
      const record = parsed as Record<string, unknown>;
      this.#hasSavedConfig = true;
      const enabled =
        typeof record["enabled"] === "boolean" ? record["enabled"] : true;
      const rawShortcut =
        typeof record["shortcut"] === "string"
          ? record["shortcut"]
          : this.#defaultShortcut;
      const validation = validateQuickCaptureShortcut(rawShortcut);
      return {
        enabled,
        shortcut:
          validation.valid && validation.normalized
            ? validation.normalized
            : this.#defaultShortcut,
      };
    } catch {
      return defaults;
    }
  }

  #savePersistedConfig(config: QuickCaptureConfigV1): void {
    if (!this.#configPath) return;
    try {
      mkdirSync(dirname(this.#configPath), { recursive: true });
      writeFileSync(
        this.#configPath,
        `${JSON.stringify(config, null, 2)}\n`,
        "utf8",
      );
    } catch {
      // Non-fatal persistence failure; in-memory config remains active.
    }
  }
}
