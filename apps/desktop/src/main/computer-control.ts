import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";

/**
 * Persistent Windows Computer Control manager (M10).
 *
 * Security & architecture invariants (AGENTS.md Rules 1–6):
 * - Rule 1 (No secrets): Ephemeral screenshots are held strictly in memory
 *   inside `EphemeralScreenshotStoreV1` with strict TTL, count cap, and
 *   immediate zero-fill wipe on eviction/expiry/`stopAll()`. Never written to
 *   permanent disk, chat logs, or unredacted memory.
 * - Rule 2 (Untrusted UI data): UIA trees, window titles, and screenshots are
 *   strictly bounded and treated as untrusted data.
 * - Rule 6 (Instant Stop / Kill-Switch): At most ONE persistent native helper
 *   process runs per active computer-control session (NEVER one PowerShell
 *   process per click). `stopAll(reason?)` immediately aborts in-flight
 *   commands, terminates the helper process, zero-fills all ephemeral
 *   screenshots, and notifies subscribers (overlay + UI).
 * - Windows UIPI awareness: Detects elevated / higher-integrity foreground
 *   windows (`OpenProcess` `ERROR_ACCESS_DENIED` or integrity-level mismatch)
 *   and surfaces `uipiBlocked: true` instead of silently dropping synthetic
 *   `SendInput` calls.
 */

/* ---------------------------------------------------------------------- */
/* Geometry, DPI, and Multi-Monitor Types                                  */
/* ---------------------------------------------------------------------- */

export interface RectV1 {
  readonly height: number;
  readonly width: number;
  readonly x: number;
  readonly y: number;
}

export interface PointV1 {
  readonly x: number;
  readonly y: number;
}

export interface MonitorBoundsV1 {
  readonly dpiScale: number;
  readonly id: string;
  readonly logicalBounds: RectV1;
  readonly name: string;
  readonly physicalBounds: RectV1;
  readonly primary: boolean;
}

export interface VirtualDesktopBoundsV1 {
  readonly height: number;
  readonly left: number;
  readonly top: number;
  readonly width: number;
}

export interface NormalizedAbsolutePointV1 {
  readonly clamped: boolean;
  readonly physicalX: number;
  readonly physicalY: number;
  readonly x: number;
  readonly y: number;
}

export interface ConvertedPointV1 {
  readonly dpiScale: number;
  readonly monitorId?: string;
  readonly x: number;
  readonly y: number;
}

/* ---------------------------------------------------------------------- */
/* UI Automation, UIPI, and Session Types                                  */
/* ---------------------------------------------------------------------- */

export type ProcessIntegrityLevelV1 =
  "high" | "low" | "medium" | "system" | "unknown";

export interface ComputerWindowInfoV1 {
  readonly bounds: RectV1;
  readonly integrityLevel?: ProcessIntegrityLevelV1;
  readonly processId: number;
  readonly processName: string;
  readonly title: string;
  readonly uipiBlocked: boolean;
  readonly uipiWarning?: string;
}

export interface ComputerUiaElementV1 {
  readonly automationId?: string;
  readonly bounds: RectV1;
  readonly center: PointV1;
  readonly controlType: string;
  readonly depth: number;
  readonly enabled: boolean;
  readonly index: number;
  readonly isPassword?: boolean;
  readonly name: string;
  /**
   * False when the desktop doesn't say where the control is (Wayland). It can
   * then only be pressed as the control it is, never by position.
   */
  readonly placed?: boolean;
}

export interface ComputerUiInspectionV1 {
  readonly capturedAt: string;
  readonly elements: readonly ComputerUiaElementV1[];
  readonly monitors: readonly MonitorBoundsV1[];
  readonly truncated: boolean;
  readonly virtualDesktop: VirtualDesktopBoundsV1;
  readonly window: ComputerWindowInfoV1;
}

export type ComputerCoordinateSpaceV1 = "logical" | "normalized" | "physical";
export type ComputerMouseButtonV1 = "left" | "middle" | "right";

export interface ComputerClickInputV1 {
  readonly button?: ComputerMouseButtonV1;
  readonly clickCount?: 1 | 2;
  readonly coordinateSpace?: ComputerCoordinateSpaceV1;
  readonly x: number;
  readonly y: number;
}

export interface ComputerClickCommandV1 {
  readonly absoluteX: number;
  readonly absoluteY: number;
  readonly button: ComputerMouseButtonV1;
  readonly clickCount: 1 | 2;
  readonly physicalX: number;
  readonly physicalY: number;
}

export interface ComputerTypeCommandV1 {
  readonly text: string;
}

export interface ComputerKeyCommandV1 {
  readonly combo: string;
  readonly key: string;
  readonly modifiers: readonly ComputerKeyModifierV1[];
}

export interface ComputerScrollInputV1 {
  readonly coordinateSpace?: ComputerCoordinateSpaceV1;
  readonly deltaX?: number;
  readonly deltaY?: number;
  readonly x?: number;
  readonly y?: number;
}

export interface ComputerScrollCommandV1 {
  readonly absoluteX?: number;
  readonly absoluteY?: number;
  readonly deltaX: number;
  readonly deltaY: number;
  readonly physicalX?: number;
  readonly physicalY?: number;
}

export interface ComputerActionResultV1 {
  readonly action: string;
  readonly applied: boolean;
  readonly detail?: string;
  readonly uipiBlocked: boolean;
  readonly uipiWarning?: string;
  readonly window: ComputerWindowInfoV1;
}

export interface ComputerRawScreenshotV1 {
  readonly height: number;
  readonly monitors: readonly MonitorBoundsV1[];
  readonly png: Buffer;
  readonly virtualDesktop: VirtualDesktopBoundsV1;
  readonly width: number;
  readonly window: ComputerWindowInfoV1;
}

export interface ComputerScreenshotResultV1 {
  readonly capturedAt: string;
  readonly expiresAt: number;
  readonly height: number;
  readonly id: string;
  readonly monitors: readonly MonitorBoundsV1[];
  readonly png: Buffer;
  readonly scope: "screen" | "window";
  readonly virtualDesktop: VirtualDesktopBoundsV1;
  readonly width: number;
  readonly window: ComputerWindowInfoV1;
}

export interface ComputerControlStateV1 {
  readonly active: boolean;
  readonly activeProcessName?: string;
  readonly activeWindowTitle?: string;
  readonly ephemeralScreenshotCount: number;
  readonly lastAction?: string;
  readonly stoppedReason?: string;
  readonly uipiBlocked?: boolean;
}

export interface ComputerDragCommandV1 {
  readonly fromX: number;
  readonly fromY: number;
  readonly toX: number;
  readonly toY: number;
}

export interface ComputerScreenshotOptionsV1 {
  /** A close-up of this part of the screen, in screen coordinates. */
  readonly region?: RectV1;
  /** Left out: the app Teyrin is working in, or the screen when none is. */
  readonly scope?: "screen" | "window";
}

export interface ComputerControlSessionDriverV1 {
  /**
   * Works in a running app without bringing it forward, until told otherwise.
   * Returns its window, or undefined when it has to be in front to be used.
   */
  aimAt?(
    processId: number | undefined,
    signal?: AbortSignal,
  ): Promise<ComputerWindowInfoV1 | undefined>;
  drag?(
    command: ComputerDragCommandV1,
    signal?: AbortSignal,
  ): Promise<ComputerActionResultV1>;
  click(
    command: ComputerClickCommandV1,
    signal?: AbortSignal,
  ): Promise<ComputerActionResultV1>;
  close(): Promise<void>;
  inspectUi(
    options?: {
      readonly maxDepth?: number;
      readonly maxElements?: number;
    },
    signal?: AbortSignal,
  ): Promise<ComputerUiInspectionV1>;
  isAlive(): boolean;
  /**
   * Brings a running app's window to the front and returns the window then in
   * front. Used to put back the app Teyrin is working in after the owner
   * clicks an approval card (which brings Teyrin forward).
   */
  focusProcess?(
    processId: number,
    signal?: AbortSignal,
  ): Promise<ComputerWindowInfoV1>;
  /** Opens (or switches to) an app by its plain name. */
  openApp?(
    command: { readonly background?: boolean; readonly name: string },
    signal?: AbortSignal,
  ): Promise<ComputerActionResultV1>;
  /** Presses a control from the last look that has no known position. */
  pressElement?(
    element: ComputerUiaElementV1,
    signal?: AbortSignal,
  ): Promise<ComputerActionResultV1>;
  pressKey(
    command: ComputerKeyCommandV1,
    signal?: AbortSignal,
  ): Promise<ComputerActionResultV1>;
  screenshot(
    options?: ComputerScreenshotOptionsV1,
    signal?: AbortSignal,
  ): Promise<ComputerRawScreenshotV1>;
  scroll(
    command: ComputerScrollCommandV1,
    signal?: AbortSignal,
  ): Promise<ComputerActionResultV1>;
  typeText(
    command: ComputerTypeCommandV1,
    signal?: AbortSignal,
  ): Promise<ComputerActionResultV1>;
}

export interface ComputerControlDriverV1 {
  launch(signal?: AbortSignal): Promise<ComputerControlSessionDriverV1>;
}

export interface ComputerControlManagerOptionsV1 {
  readonly driver?: ComputerControlDriverV1;
  readonly now?: () => number;
  readonly onStateChange?: (state: ComputerControlStateV1) => void;
  /** Set on a Microsoft Store copy, which may not change Windows' settings. */
  readonly refuseWindowsSettings?: boolean;
  readonly screenshotMaxCount?: number;
  readonly screenshotTtlMs?: number;
  /** Teyrin's own process id; its windows are never the working app. */
  readonly selfProcessId?: number;
}

/* ---------------------------------------------------------------------- */
/* Constants                                                               */
/* ---------------------------------------------------------------------- */

export const DEFAULT_UIA_MAX_DEPTH = 6;
export const MAX_UIA_DEPTH = 10;
export const DEFAULT_UIA_MAX_ELEMENTS = 80;
export const MAX_UIA_ELEMENTS = 120;
export const MAX_UIA_NAME_LENGTH = 160;
export const DEFAULT_EPHEMERAL_SCREENSHOT_TTL_MS = 60_000;
export const DEFAULT_EPHEMERAL_SCREENSHOT_MAX_COUNT = 3;
export const MAX_SENDINPUT_ABSOLUTE = 65_535;
export const MAX_SCROLL_DELTA = 5_000;

export const UIPI_BLOCKED_DEFAULT_WARNING =
  "The active foreground window is running with elevated privileges (Administrator / higher UIPI integrity level). Windows blocks synthetic mouse and keyboard input from non-elevated apps. Switch to a non-elevated window or perform this step manually.";

/* ---------------------------------------------------------------------- */
/* Errors                                                                  */
/* ---------------------------------------------------------------------- */

export class ComputerControlStoppedError extends Error {
  public constructor(reason?: string) {
    super(
      reason
        ? `Computer control stopped: ${reason}`
        : "Computer control was stopped.",
    );
    this.name = "ComputerControlStoppedError";
  }
}

export class ComputerCoordinateOutOfBoundsError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "ComputerCoordinateOutOfBoundsError";
  }
}

export class ComputerTargetMismatchError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "ComputerTargetMismatchError";
  }
}

/* ---------------------------------------------------------------------- */
/* Pure Multi-Monitor & DPI Coordinate Math                                */
/* ---------------------------------------------------------------------- */

/**
 * Computes the union virtual desktop bounding rectangle across all monitors
 * in physical pixels. Handles negative `left`/`top` coordinates cleanly when
 * secondary monitors sit to the left of or above the primary monitor.
 */
export function computeVirtualDesktopBounds(
  monitors: readonly MonitorBoundsV1[],
): VirtualDesktopBoundsV1 {
  if (monitors.length === 0) {
    return { height: 1080, left: 0, top: 0, width: 1920 };
  }
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;

  for (const monitor of monitors) {
    const b = monitor.physicalBounds;
    const width = Math.max(1, Math.round(b.width));
    const height = Math.max(1, Math.round(b.height));
    const x = Math.round(b.x);
    const y = Math.round(b.y);
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x + width > maxX) maxX = x + width;
    if (y + height > maxY) maxY = y + height;
  }

  return {
    height: Math.max(1, maxY - minY),
    left: minX,
    top: minY,
    width: Math.max(1, maxX - minX),
  };
}

/**
 * Strictly clamps a physical pixel point to the virtual desktop bounds
 * `[left, left + width - 1]` x `[top, top + height - 1]`.
 */
export function clampToVirtualDesktop(
  point: PointV1,
  bounds: VirtualDesktopBoundsV1,
): { readonly clamped: boolean; readonly x: number; readonly y: number } {
  const safeWidth = Math.max(1, Math.round(bounds.width));
  const safeHeight = Math.max(1, Math.round(bounds.height));
  const minX = Math.round(bounds.left);
  const minY = Math.round(bounds.top);
  const maxX = minX + safeWidth - 1;
  const maxY = minY + safeHeight - 1;

  const rawX = Number.isFinite(point.x) ? Math.round(point.x) : minX;
  const rawY = Number.isFinite(point.y) ? Math.round(point.y) : minY;

  const x = Math.min(maxX, Math.max(minX, rawX));
  const y = Math.min(maxY, Math.max(minY, rawY));
  return {
    clamped: x !== rawX || y !== rawY,
    x,
    y,
  };
}

/**
 * Normalizes a physical virtual-desktop pixel point into Win32 `SendInput`
 * absolute virtual-desktop coordinates `[0, 65535]` suitable for
 * `MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK`.
 * Always applies strict virtual-desktop bounds clamping first.
 */
export function normalizeToVirtualDesktopAbsolute(
  point: PointV1,
  bounds: VirtualDesktopBoundsV1,
): NormalizedAbsolutePointV1 {
  const safeWidth = Math.max(1, Math.round(bounds.width));
  const safeHeight = Math.max(1, Math.round(bounds.height));
  const clamped = clampToVirtualDesktop(point, {
    height: safeHeight,
    left: Math.round(bounds.left),
    top: Math.round(bounds.top),
    width: safeWidth,
  });

  const absX =
    safeWidth <= 1
      ? 0
      : Math.min(
          MAX_SENDINPUT_ABSOLUTE,
          Math.max(
            0,
            Math.round(
              ((clamped.x - Math.round(bounds.left)) * MAX_SENDINPUT_ABSOLUTE) /
                (safeWidth - 1),
            ),
          ),
        );
  const absY =
    safeHeight <= 1
      ? 0
      : Math.min(
          MAX_SENDINPUT_ABSOLUTE,
          Math.max(
            0,
            Math.round(
              ((clamped.y - Math.round(bounds.top)) * MAX_SENDINPUT_ABSOLUTE) /
                (safeHeight - 1),
            ),
          ),
        );

  return {
    clamped: clamped.clamped,
    physicalX: clamped.x,
    physicalY: clamped.y,
    x: absX,
    y: absY,
  };
}

/**
 * Converts a normalized unit coordinate `[0..1, 0..1]` into physical virtual
 * desktop pixels, strictly clamped to `[0, 1]` before mapping.
 */
export function unitNormalizedToPhysicalPoint(
  point: PointV1,
  bounds: VirtualDesktopBoundsV1,
): { readonly clamped: boolean; readonly x: number; readonly y: number } {
  const rawX = Number.isFinite(point.x) ? point.x : 0;
  const rawY = Number.isFinite(point.y) ? point.y : 0;
  const unitX = Math.min(1, Math.max(0, rawX));
  const unitY = Math.min(1, Math.max(0, rawY));
  const safeWidth = Math.max(1, Math.round(bounds.width));
  const safeHeight = Math.max(1, Math.round(bounds.height));
  const physX = Math.round(bounds.left) + Math.round(unitX * (safeWidth - 1));
  const physY = Math.round(bounds.top) + Math.round(unitY * (safeHeight - 1));
  return {
    clamped: unitX !== rawX || unitY !== rawY,
    x: physX,
    y: physY,
  };
}

/**
 * Converts logical DIP coordinates into physical pixels using the containing
 * (or nearest) monitor's per-monitor DPI scale factor and physical origin.
 */
export function logicalToPhysicalPoint(
  point: PointV1,
  monitors: readonly MonitorBoundsV1[],
): ConvertedPointV1 {
  const monitor = findMonitorForPoint(point, monitors, "logicalBounds");
  if (!monitor) {
    return { dpiScale: 1, x: Math.round(point.x), y: Math.round(point.y) };
  }
  const scale = sanitizeDpiScale(monitor.dpiScale);
  const localX = point.x - monitor.logicalBounds.x;
  const localY = point.y - monitor.logicalBounds.y;
  return {
    dpiScale: scale,
    monitorId: monitor.id,
    x: Math.round(monitor.physicalBounds.x + localX * scale),
    y: Math.round(monitor.physicalBounds.y + localY * scale),
  };
}

/**
 * Converts physical pixel coordinates into logical DIP coordinates using the
 * containing (or nearest) monitor's per-monitor DPI scale factor.
 */
export function physicalToLogicalPoint(
  point: PointV1,
  monitors: readonly MonitorBoundsV1[],
): ConvertedPointV1 {
  const monitor = findMonitorForPoint(point, monitors, "physicalBounds");
  if (!monitor) {
    return { dpiScale: 1, x: Math.round(point.x), y: Math.round(point.y) };
  }
  const scale = sanitizeDpiScale(monitor.dpiScale);
  const localX = point.x - monitor.physicalBounds.x;
  const localY = point.y - monitor.physicalBounds.y;
  return {
    dpiScale: scale,
    monitorId: monitor.id,
    x: Math.round(monitor.logicalBounds.x + localX / scale),
    y: Math.round(monitor.logicalBounds.y + localY / scale),
  };
}

function sanitizeDpiScale(scale: number): number {
  if (!Number.isFinite(scale) || scale <= 0) return 1;
  return Math.min(8, Math.max(0.25, scale));
}

function findMonitorForPoint(
  point: PointV1,
  monitors: readonly MonitorBoundsV1[],
  field: "logicalBounds" | "physicalBounds",
): MonitorBoundsV1 | undefined {
  if (monitors.length === 0) return undefined;
  for (const monitor of monitors) {
    const rect = monitor[field];
    if (
      point.x >= rect.x &&
      point.x < rect.x + rect.width &&
      point.y >= rect.y &&
      point.y < rect.y + rect.height
    ) {
      return monitor;
    }
  }
  // Fallback to the nearest monitor by clamped Euclidean distance.
  let best = monitors[0]!;
  let bestDistSq = Number.POSITIVE_INFINITY;
  for (const monitor of monitors) {
    const rect = monitor[field];
    const cx = Math.min(
      rect.x + Math.max(1, rect.width) - 1,
      Math.max(rect.x, point.x),
    );
    const cy = Math.min(
      rect.y + Math.max(1, rect.height) - 1,
      Math.max(rect.y, point.y),
    );
    const dx = point.x - cx;
    const dy = point.y - cy;
    const distSq = dx * dx + dy * dy;
    if (distSq < bestDistSq) {
      bestDistSq = distSq;
      best = monitor;
    }
  }
  return best;
}

/* ---------------------------------------------------------------------- */
/* Key Combo Validation & Parsing                                          */
/* ---------------------------------------------------------------------- */

export type ComputerKeyModifierV1 = "Alt" | "Ctrl" | "Shift" | "Win";

const MODIFIER_ALIASES: Readonly<Record<string, ComputerKeyModifierV1>> = {
  alt: "Alt",
  // macOS names: Command is the Win/meta key, Option is Alt.
  cmd: "Win",
  command: "Win",
  control: "Ctrl",
  ctrl: "Ctrl",
  meta: "Win",
  opt: "Alt",
  option: "Alt",
  shift: "Shift",
  super: "Win",
  win: "Win",
  windows: "Win",
};

const NAMED_KEYS: Readonly<Record<string, string>> = {
  arrowdown: "Down",
  arrowleft: "Left",
  arrowright: "Right",
  arrowup: "Up",
  backspace: "Backspace",
  del: "Delete",
  delete: "Delete",
  down: "Down",
  end: "End",
  enter: "Enter",
  esc: "Escape",
  escape: "Escape",
  home: "Home",
  ins: "Insert",
  insert: "Insert",
  left: "Left",
  pagedown: "PageDown",
  pageup: "PageUp",
  pgdn: "PageDown",
  pgup: "PageUp",
  return: "Enter",
  right: "Right",
  space: "Space",
  spacebar: "Space",
  tab: "Tab",
  up: "Up",
};

const FUNCTION_KEY_RE = /^f(?:[1-9]|1[0-9]|2[0-4])$/iu;
const SINGLE_KEY_RE = /^[A-Za-z0-9`\-=[\]\\;',./]$/u;

export function parseKeyCombo(raw: string): ComputerKeyCommandV1 {
  if (typeof raw !== "string") {
    throw new TypeError("Key combo must be a string.");
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 64 || /\p{C}/u.test(trimmed)) {
    throw new TypeError("Key combo is empty or contains invalid characters.");
  }
  const parts = trimmed
    .split("+")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  if (parts.length === 0 || parts.length > 5) {
    throw new TypeError(`Invalid key combo "${trimmed}".`);
  }

  const modifiers: ComputerKeyModifierV1[] = [];
  const seenModifiers = new Set<ComputerKeyModifierV1>();

  for (let i = 0; i < parts.length - 1; i += 1) {
    const mod = MODIFIER_ALIASES[parts[i]!.toLowerCase()];
    if (!mod) {
      throw new TypeError(`Unsupported key modifier "${parts[i]}".`);
    }
    if (!seenModifiers.has(mod)) {
      seenModifiers.add(mod);
      modifiers.push(mod);
    }
  }

  const finalToken = parts[parts.length - 1]!;
  const lowerFinal = finalToken.toLowerCase();
  if (MODIFIER_ALIASES[lowerFinal]) {
    throw new TypeError(
      `Key combo "${trimmed}" must end with a primary key, not a bare modifier.`,
    );
  }

  let normalizedKey: string;
  if (NAMED_KEYS[lowerFinal]) {
    normalizedKey = NAMED_KEYS[lowerFinal]!;
  } else if (FUNCTION_KEY_RE.test(finalToken)) {
    normalizedKey = finalToken.toUpperCase();
  } else if (SINGLE_KEY_RE.test(finalToken)) {
    normalizedKey = finalToken.toUpperCase();
  } else {
    throw new TypeError(`Unsupported key "${finalToken}".`);
  }

  const combo = [...modifiers, normalizedKey].join("+");
  return { combo, key: normalizedKey, modifiers };
}

/**
 * Formats a normalised key combo using platform-native modifier labels for UI
 * approval cards and chat tool summaries (`Cmd`/`Option` on macOS).
 */
export function formatKeyComboForDisplay(
  command: Pick<ComputerKeyCommandV1, "combo" | "key" | "modifiers">,
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform !== "darwin" || command.modifiers.length === 0) {
    return command.combo;
  }
  const displayModifiers = command.modifiers.map((mod) =>
    mod === "Win" ? "Cmd" : mod === "Alt" ? "Option" : mod,
  );
  return [...displayModifiers, command.key].join("+");
}

/* ---------------------------------------------------------------------- */
/* Ephemeral Screenshot Storage (In-Memory Only, TTL + Cap + Zero-Fill)    */
/* ---------------------------------------------------------------------- */

export interface EphemeralScreenshotMetadataV1 {
  readonly capturedAt: string;
  readonly expiresAt: number;
  readonly height: number;
  readonly id: string;
  readonly scope: "screen" | "window";
  readonly sizeBytes: number;
  readonly width: number;
  readonly windowTitle: string;
}

export interface EphemeralScreenshotEntryV1 extends EphemeralScreenshotMetadataV1 {
  readonly png: Buffer;
}

export interface EphemeralScreenshotStoreOptionsV1 {
  readonly maxCount?: number;
  readonly now?: () => number;
  readonly ttlMs?: number;
}

/**
 * In-memory-only ephemeral screenshot buffer store.
 *
 * Security invariants (AGENTS.md Rule 1 & Rule 6):
 * - Never writes PNG bytes to disk, SQLite, or chat logs.
 * - Enforces strict TTL expiry (default 60s) and strict max count cap (default 3).
 * - Immediately zero-fills (`buffer.fill(0)`) PNG buffers on TTL expiry,
 *   cap eviction, individual delete, and `wipeAll()` / `stopAll()`.
 */
export class EphemeralScreenshotStoreV1 {
  readonly #entries = new Map<string, EphemeralScreenshotEntryV1>();
  readonly #maxCount: number;
  readonly #now: () => number;
  readonly #ttlMs: number;

  public constructor(options: EphemeralScreenshotStoreOptionsV1 = {}) {
    this.#ttlMs = Math.max(
      1,
      options.ttlMs ?? DEFAULT_EPHEMERAL_SCREENSHOT_TTL_MS,
    );
    this.#maxCount = Math.max(
      1,
      Math.floor(options.maxCount ?? DEFAULT_EPHEMERAL_SCREENSHOT_MAX_COUNT),
    );
    this.#now = options.now ?? (() => Date.now());
  }

  public get ttlMs(): number {
    return this.#ttlMs;
  }

  public get maxCount(): number {
    return this.#maxCount;
  }

  public get size(): number {
    this.pruneExpired();
    return this.#entries.size;
  }

  /**
   * Stores a copy of `png` in a private owned buffer with strict TTL & count
   * cap. If `wipeSource` is true, zero-fills the caller's source buffer after
   * copying.
   */
  public put(
    png: Buffer,
    meta: {
      readonly height: number;
      readonly scope: "screen" | "window";
      readonly width: number;
      readonly windowTitle: string;
      readonly wipeSource?: boolean;
    },
  ): EphemeralScreenshotEntryV1 {
    this.pruneExpired();

    // Evict oldest entries until below maxCount, zero-filling each evicted buffer.
    while (this.#entries.size >= this.#maxCount) {
      const oldestKey = this.#entries.keys().next().value;
      if (oldestKey === undefined) break;
      this.#wipeAndDelete(oldestKey);
    }

    const nowMs = this.#now();
    const owned = Buffer.allocUnsafe(png.byteLength);
    png.copy(owned);
    if (meta.wipeSource) {
      png.fill(0);
    }

    const entry: EphemeralScreenshotEntryV1 = {
      capturedAt: new Date(nowMs).toISOString(),
      expiresAt: nowMs + this.#ttlMs,
      height: meta.height,
      id: `shot_${randomUUID().replace(/-/gu, "").slice(0, 16)}`,
      png: owned,
      scope: meta.scope,
      sizeBytes: owned.byteLength,
      width: meta.width,
      windowTitle: meta.windowTitle,
    };
    this.#entries.set(entry.id, entry);
    return entry;
  }

  public get(id: string): EphemeralScreenshotEntryV1 | undefined {
    this.pruneExpired();
    return this.#entries.get(id);
  }

  public listMetadata(): readonly EphemeralScreenshotMetadataV1[] {
    this.pruneExpired();
    return [...this.#entries.values()].map(
      ({
        capturedAt,
        expiresAt,
        height,
        id,
        scope,
        sizeBytes,
        width,
        windowTitle,
      }) => ({
        capturedAt,
        expiresAt,
        height,
        id,
        scope,
        sizeBytes,
        width,
        windowTitle,
      }),
    );
  }

  public delete(id: string): boolean {
    return this.#wipeAndDelete(id);
  }

  public pruneExpired(): number {
    const nowMs = this.#now();
    let pruned = 0;
    for (const [id, entry] of this.#entries.entries()) {
      if (nowMs >= entry.expiresAt) {
        this.#wipeAndDelete(id);
        pruned += 1;
      }
    }
    return pruned;
  }

  /**
   * Immediately zero-fills every stored screenshot buffer in memory and clears
   * the store. Called automatically by `ComputerControlManagerV1.stopAll()`.
   */
  public wipeAll(): number {
    let wiped = 0;
    for (const id of [...this.#entries.keys()]) {
      if (this.#wipeAndDelete(id)) {
        wiped += 1;
      }
    }
    return wiped;
  }

  #wipeAndDelete(id: string): boolean {
    const existing = this.#entries.get(id);
    if (!existing) return false;
    existing.png.fill(0);
    this.#entries.delete(id);
    return true;
  }
}

/* ---------------------------------------------------------------------- */
/* ComputerControlManagerV1                                                */
/* ---------------------------------------------------------------------- */

/** Terminals and script hosts: opening one would be a host shell (Rule 4). */
const BLOCKED_APP_NAMES =
  /^(?:blackbox|console|foot|gnome[- ]terminal|gnome[- ]console|guake|kgx|konsole|(?:mate|xfce4?|lx|q|deepin)[- ]?terminal|ptyxis|sakura|terminator|terminology|tilda|tilix|u?xterm|urxvt|yakuake|cmd|command prompt|powershell|powershell ise|pwsh|windows terminal|wt|terminal|iterm2?|warp|ghostty|alacritty|kitty|hyper|wezterm|tabby|script editor|automator|shortcuts|wscript|cscript|mshta|rundll32|regsvr32|regedit|bash|zsh|sh|wsl|ubuntu|osascript|console|task scheduler|taskschd)$/iu;

/**
 * Checks an app name from the model: a plain name such as "Notes" or
 * "Notepad", never a path, a command line or a terminal.
 */
export function validateAppName(name: unknown): string {
  if (typeof name !== "string") {
    throw new TypeError('App name must be text, such as "Notes".');
  }
  const trimmed = name
    .trim()
    .replace(/\.(?:app|exe)$/iu, "")
    .trim();
  if (!/^[\p{L}\p{N}][\p{L}\p{N} ._()+-]{0,79}$/u.test(trimmed)) {
    throw new TypeError(
      'App name must be a plain app name, such as "Notes" or "Notepad" (no paths or commands).',
    );
  }
  if (BLOCKED_APP_NAMES.test(trimmed)) {
    throw new Error(
      `Teyrin does not open terminals or script hosts (${trimmed}). Commands run from the Code screen instead.`,
    );
  }
  return trimmed;
}

/** Programs whose only job is changing how Windows works. */
const WINDOWS_SETTINGS_PROGRAMS =
  /^(?:systemsettings\w*|sechealthui|control|mmc|regedit|msconfig|systemproperties\w*|useraccountcontrolsettings|optionalfeatures|dpiscaling|displayswitch|settings|windows settings|control panel|windows security|registry editor)$/iu;
/**
 * Windows shows Settings and other apps through one shared program, and Control
 * Panel through File Explorer, so those two are told apart by their title.
 */
const WINDOWS_SETTINGS_TITLES =
  /^(?:settings|windows security|control panel(?:\\.*)?|einstellungen|windows-sicherheit|systemsteuerung(?:\\.*)?|paramètres|sécurité windows|panneau de configuration(?:\\.*)?|configuración|seguridad de windows|panel de control(?:\\.*)?|impostazioni|pannello di controllo(?:\\.*)?|definições|configurações|painel de controle?(?:\\.*)?|instellingen|configuratiescherm(?:\\.*)?|ustawienia|panel sterowania(?:\\.*)?)$/iu;

const WINDOWS_SETTINGS_URI_RE =
  /^(?:ms-settings|ms-windows-defender|windowsdefender):/iu;

export function isWindowsSettings(
  window: Pick<ComputerWindowInfoV1, "processName" | "title">,
): boolean {
  const raw = window.processName.trim();
  if (WINDOWS_SETTINGS_URI_RE.test(raw)) return true;
  const program = raw.replace(/^.*[/\\]/u, "").replace(/\.exe$/iu, "");
  return (
    WINDOWS_SETTINGS_PROGRAMS.test(program) ||
    (/^(?:applicationframehost|explorer)$/iu.test(program) &&
      WINDOWS_SETTINGS_TITLES.test(window.title.trim()))
  );
}

const WINDOWS_SETTINGS_KEY_SET = new Set(["i", "u", "x"]);

const WINDOWS_SETTINGS_REFUSAL =
  "Teyrin from the Microsoft Store doesn't change Windows settings. Tell the person which setting to change so that they can do it.";

export interface ComputerTargetAppV1 {
  readonly processId: number;
  readonly processName: string;
  readonly title: string;
}

export class ComputerControlManagerV1 {
  readonly #driver: ComputerControlDriverV1;
  readonly #refuseWindowsSettings: boolean;
  readonly #selfProcessId: number;
  #inFront = false;
  #target: ComputerTargetAppV1 | undefined;
  readonly #listeners = new Set<(state: ComputerControlStateV1) => void>();
  readonly #stopListeners = new Set<() => void>();
  readonly #screenshots: EphemeralScreenshotStoreV1;
  #lastInspection: ComputerUiInspectionV1 | undefined;
  #lastObservationGeometry:
    | {
        readonly monitors: readonly MonitorBoundsV1[];
        readonly window: ComputerWindowInfoV1;
      }
    | undefined;
  #session: ComputerControlSessionDriverV1 | undefined;
  #sessionAbort: AbortController | undefined;
  #state: ComputerControlStateV1 = {
    active: false,
    ephemeralScreenshotCount: 0,
  };

  public constructor(options: ComputerControlManagerOptionsV1 = {}) {
    this.#driver = options.driver ?? createWindowsPersistentComputerDriver();
    this.#refuseWindowsSettings = options.refuseWindowsSettings === true;
    this.#selfProcessId = options.selfProcessId ?? process.pid;
    this.#screenshots = new EphemeralScreenshotStoreV1({
      ...(options.screenshotMaxCount !== undefined
        ? { maxCount: options.screenshotMaxCount }
        : {}),
      ...(options.now ? { now: options.now } : {}),
      ...(options.screenshotTtlMs !== undefined
        ? { ttlMs: options.screenshotTtlMs }
        : {}),
    });
    if (options.onStateChange) {
      this.#listeners.add(options.onStateChange);
    }
  }

  public getState(): ComputerControlStateV1 {
    return {
      ...this.#state,
      ephemeralScreenshotCount: this.#screenshots.size,
    };
  }

  /** The app Teyrin is working in: the last one it opened or acted in. */
  public getTarget(): ComputerTargetAppV1 | undefined {
    return this.#target;
  }

  /**
   * Opens an app (or switches to it if it is already open) and makes it the
   * app later clicks and keystrokes go to.
   */
  public async openApp(
    name: string,
    signal?: AbortSignal,
    options: { readonly inFront?: boolean } = {},
  ): Promise<ComputerActionResultV1> {
    const appName = validateAppName(name);
    if (
      this.#refuseWindowsSettings &&
      isWindowsSettings({ processName: appName, title: "" })
    ) {
      throw new Error(WINDOWS_SETTINGS_REFUSAL);
    }
    this.#inFront = options.inFront === true;
    return this.#runAction(`Opening ${appName}…`, signal, async (s) => {
      const session = await this.#ensureSession(s);
      if (!session.openApp) {
        throw new Error("Opening apps is not supported on this computer.");
      }
      const result = await session.openApp(
        { background: !this.#inFront, name: appName },
        s,
      );
      this.#lastInspection = undefined;
      this.#lastObservationGeometry = undefined;
      this.#noteWindow(result.window);
      this.#updateState({
        active: true,
        activeProcessName: result.window.processName,
        activeWindowTitle: result.window.title,
        ephemeralScreenshotCount: this.#screenshots.size,
        lastAction: `Opened ${appName}`,
        uipiBlocked: result.uipiBlocked,
      });
      return result;
    });
  }

  /** Remembers the window as the working app unless it is Teyrin's own. */
  #noteWindow(window: ComputerWindowInfoV1 | undefined): void {
    if (
      window &&
      Number.isInteger(window.processId) &&
      window.processId > 0 &&
      window.processId !== this.#selfProcessId
    ) {
      this.#target = {
        processId: window.processId,
        processName: window.processName,
        title: window.title,
      };
    }
  }

  /**
   * Makes sure input goes to the window the approval card named, not to
   * Teyrin: aims at the working app where it is, or puts it back in front
   * when it cannot be used from behind.
   */
  async #focusTarget(
    session: ComputerControlSessionDriverV1,
    signal: AbortSignal,
  ): Promise<ComputerWindowInfoV1 | undefined> {
    const target = this.#target;
    const aimed = await session.aimAt?.(
      this.#inFront ? undefined : target?.processId,
      signal,
    );
    if (target && aimed?.processId === target.processId) {
      this.#noteWindow(aimed);
      return aimed;
    }
    if (!target || !session.focusProcess) return undefined;
    const window = await session.focusProcess(target.processId, signal);
    if (window.processId !== target.processId) {
      this.#target = undefined;
      throw new Error(
        `Could not bring ${target.processName || "the app"} back to the front; it may have closed. Open it again first.`,
      );
    }
    this.#noteWindow(window);
    return window;
  }

  /** As above, for anything that changes the app rather than looks at it. */
  async #focusForInput(
    session: ComputerControlSessionDriverV1,
    signal: AbortSignal,
  ): Promise<ComputerWindowInfoV1 | undefined> {
    const window = await this.#focusTarget(session, signal);
    if (!this.#refuseWindowsSettings) return window;
    const app = window ?? this.#target;
    if (!app) {
      throw new Error("Open the app or look at the screen first.");
    }
    if (isWindowsSettings(app)) throw new Error(WINDOWS_SETTINGS_REFUSAL);
    return window;
  }

  public getLastInspection(): ComputerUiInspectionV1 | undefined {
    return this.#lastInspection;
  }

  /** The smallest control last seen at a place on the screen. */
  public elementAt(point: PointV1): ComputerUiaElementV1 | undefined {
    return this.#lastInspection?.elements
      .filter(
        ({ bounds, placed }) =>
          placed !== false &&
          point.x >= bounds.x &&
          point.y >= bounds.y &&
          point.x < bounds.x + bounds.width &&
          point.y < bounds.y + bounds.height,
      )
      .sort(
        (a, b) =>
          a.bounds.width * a.bounds.height - b.bounds.width * b.bounds.height,
      )[0];
  }

  public getScreenshotStore(): EphemeralScreenshotStoreV1 {
    return this.#screenshots;
  }

  public subscribe(
    listener: (state: ComputerControlStateV1) => void,
  ): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  public async inspectUi(
    options?: {
      readonly maxDepth?: number;
      readonly maxElements?: number;
    },
    signal?: AbortSignal,
  ): Promise<ComputerUiInspectionV1> {
    const maxDepth = Math.min(
      MAX_UIA_DEPTH,
      Math.max(1, Math.floor(options?.maxDepth ?? DEFAULT_UIA_MAX_DEPTH)),
    );
    const maxElements = Math.min(
      MAX_UIA_ELEMENTS,
      Math.max(1, Math.floor(options?.maxElements ?? DEFAULT_UIA_MAX_ELEMENTS)),
    );

    return this.#runAction(
      "Inspecting active window UI…",
      signal,
      async (s) => {
        const session = await this.#ensureSession(s);
        await this.#focusTarget(session, s);
        const raw = await session.inspectUi({ maxDepth, maxElements }, s);
        const normalized = normalizeInspectionResult(raw, maxElements);
        this.#lastInspection = normalized;
        this.#lastObservationGeometry = {
          monitors: normalized.monitors,
          window: normalized.window,
        };
        this.#noteWindow(normalized.window);
        this.#updateState({
          active: true,
          activeProcessName: normalized.window.processName,
          activeWindowTitle: normalized.window.title,
          ephemeralScreenshotCount: this.#screenshots.size,
          lastAction: `Inspected UI (${normalized.window.title || "active window"})`,
          uipiBlocked: normalized.window.uipiBlocked,
        });
        return normalized;
      },
    );
  }

  public async screenshot(
    options?: ComputerScreenshotOptionsV1,
    signal?: AbortSignal,
  ): Promise<ComputerScreenshotResultV1> {
    const scope =
      options?.scope ??
      (this.#target && !this.#inFront && this.#session?.aimAt
        ? "window"
        : "screen");
    return this.#runAction(
      `Capturing ephemeral ${scope} screenshot…`,
      signal,
      async (s) => {
        const session = await this.#ensureSession(s);
        await this.#focusTarget(session, s);
        const raw = await session.screenshot(
          { ...(options?.region ? { region: options.region } : {}), scope },
          s,
        );
        this.#lastObservationGeometry = {
          monitors: raw.monitors,
          window: raw.window,
        };
        this.#noteWindow(raw.window);
        const virtualDesktop =
          raw.monitors.length > 0
            ? computeVirtualDesktopBounds(raw.monitors)
            : raw.virtualDesktop;
        const entry = this.#screenshots.put(raw.png, {
          height: raw.height,
          scope,
          width: raw.width,
          windowTitle: raw.window.title,
          wipeSource: true,
        });
        this.#updateState({
          active: true,
          activeProcessName: raw.window.processName,
          activeWindowTitle: raw.window.title,
          ephemeralScreenshotCount: this.#screenshots.size,
          lastAction: `Captured ephemeral ${scope} screenshot`,
          uipiBlocked: raw.window.uipiBlocked,
        });
        return {
          capturedAt: entry.capturedAt,
          expiresAt: entry.expiresAt,
          height: entry.height,
          id: entry.id,
          monitors: raw.monitors,
          png: entry.png,
          scope,
          virtualDesktop,
          width: entry.width,
          window: raw.window,
        };
      },
    );
  }

  public async click(
    input: ComputerClickInputV1,
    signal?: AbortSignal,
  ): Promise<ComputerActionResultV1> {
    const button: ComputerMouseButtonV1 = input.button ?? "left";
    const clickCount: 1 | 2 = input.clickCount === 2 ? 2 : 1;
    const coordinateSpace: ComputerCoordinateSpaceV1 =
      input.coordinateSpace ?? "physical";

    return this.#runAction(
      `Clicking (${input.x}, ${input.y})…`,
      signal,
      async (s) => {
        const session = await this.#ensureSession(s);
        const focusedWindow = await this.#focusForInput(session, s);
        const geometry = await this.#resolveDesktopGeometry(session, s, {
          focusedWindow,
          verifyAgainstObservation: true,
        });
        const resolved = resolvePointToAbsolute(
          { x: input.x, y: input.y },
          coordinateSpace,
          geometry.monitors,
          geometry.virtualDesktop,
        );
        if (resolved.clamped) {
          throw new ComputerCoordinateOutOfBoundsError(
            `Target coordinate (${input.x}, ${input.y}) in ${coordinateSpace} space lies outside the active display bounds. Inspect the screen again and supply an in-bounds coordinate.`,
          );
        }
        const result = await session.click(
          {
            absoluteX: resolved.x,
            absoluteY: resolved.y,
            button,
            clickCount,
            physicalX: resolved.physicalX,
            physicalY: resolved.physicalY,
          },
          s,
        );
        this.#noteWindow(result.window);
        this.#updateState({
          active: true,
          activeProcessName: result.window.processName,
          activeWindowTitle: result.window.title,
          ephemeralScreenshotCount: this.#screenshots.size,
          lastAction: `${clickCount === 2 ? "Double-clicked" : "Clicked"} (${resolved.physicalX}, ${resolved.physicalY})`,
          uipiBlocked: result.uipiBlocked,
        });
        return result;
      },
    );
  }

  /** Clicks a control from the last look, by position where that is known. */
  public async clickElement(
    element: ComputerUiaElementV1,
    options: Pick<ComputerClickInputV1, "button" | "clickCount"> = {},
    signal?: AbortSignal,
  ): Promise<ComputerActionResultV1> {
    if (element.placed !== false) {
      return this.click(
        { ...options, coordinateSpace: "physical", ...element.center },
        signal,
      );
    }
    if ((options.button ?? "left") !== "left" || options.clickCount === 2) {
      throw new Error(
        "Only an ordinary click works by number here. Take a screenshot and give the position instead.",
      );
    }
    return this.#runAction(
      `Clicking ${element.name || element.controlType}…`,
      signal,
      async (s) => {
        const session = await this.#ensureSession(s);
        await this.#focusForInput(session, s);
        if (!session.pressElement) {
          throw new Error("That control has no known position.");
        }
        const result = await session.pressElement(element, s);
        this.#noteWindow(result.window);
        this.#updateState({
          active: true,
          activeProcessName: result.window.processName,
          activeWindowTitle: result.window.title,
          ephemeralScreenshotCount: this.#screenshots.size,
          lastAction: `Clicked ${element.name || element.controlType}`,
          uipiBlocked: result.uipiBlocked,
        });
        return result;
      },
    );
  }

  /** Drags from one place to another, which needs the app in front. */
  public async drag(
    from: PointV1,
    to: PointV1,
    signal?: AbortSignal,
  ): Promise<ComputerActionResultV1> {
    return this.#runAction("Dragging…", signal, async (s) => {
      const session = await this.#ensureSession(s);
      if (!session.drag) {
        throw new Error("Dragging is not supported on this computer.");
      }
      const focusedWindow = await this.#focusForInput(session, s);
      const geometry = await this.#resolveDesktopGeometry(session, s, {
        focusedWindow,
        verifyAgainstObservation: true,
      });
      const [start, end] = [from, to].map((point) =>
        resolvePointToAbsolute(
          point,
          "physical",
          geometry.monitors,
          geometry.virtualDesktop,
        ),
      ) as [NormalizedAbsolutePointV1, NormalizedAbsolutePointV1];
      if (start.clamped || end.clamped) {
        throw new ComputerCoordinateOutOfBoundsError(
          "That drag starts or ends outside the active display bounds.",
        );
      }
      const result = await session.drag(
        {
          fromX: start.physicalX,
          fromY: start.physicalY,
          toX: end.physicalX,
          toY: end.physicalY,
        },
        s,
      );
      this.#noteWindow(result.window);
      this.#updateState({
        active: true,
        activeProcessName: result.window.processName,
        activeWindowTitle: result.window.title,
        ephemeralScreenshotCount: this.#screenshots.size,
        lastAction: "Dragged",
        uipiBlocked: result.uipiBlocked,
      });
      return result;
    });
  }

  public async typeText(
    text: string,
    signal?: AbortSignal,
  ): Promise<ComputerActionResultV1> {
    if (typeof text !== "string" || text.length === 0 || text.length > 4_000) {
      throw new TypeError(
        "Text to type must be between 1 and 4000 characters.",
      );
    }
    return this.#runAction("Typing text…", signal, async (s) => {
      const session = await this.#ensureSession(s);
      await this.#focusForInput(session, s);
      const result = await session.typeText({ text }, s);
      this.#noteWindow(result.window);
      this.#updateState({
        active: true,
        activeProcessName: result.window.processName,
        activeWindowTitle: result.window.title,
        ephemeralScreenshotCount: this.#screenshots.size,
        lastAction: `Typed ${text.length} character(s)`,
        uipiBlocked: result.uipiBlocked,
      });
      return result;
    });
  }

  public async pressKey(
    combo: string,
    signal?: AbortSignal,
  ): Promise<ComputerActionResultV1> {
    const parsed = parseKeyCombo(combo);
    if (
      this.#refuseWindowsSettings &&
      parsed.modifiers.includes("Win") &&
      WINDOWS_SETTINGS_KEY_SET.has(parsed.key.toLowerCase())
    ) {
      throw new Error(WINDOWS_SETTINGS_REFUSAL);
    }
    return this.#runAction(`Pressing ${parsed.combo}…`, signal, async (s) => {
      const session = await this.#ensureSession(s);
      await this.#focusForInput(session, s);
      const result = await session.pressKey(parsed, s);
      this.#noteWindow(result.window);
      this.#updateState({
        active: true,
        activeProcessName: result.window.processName,
        activeWindowTitle: result.window.title,
        ephemeralScreenshotCount: this.#screenshots.size,
        lastAction: `Pressed ${parsed.combo}`,
        uipiBlocked: result.uipiBlocked,
      });
      return result;
    });
  }

  public async scroll(
    input: ComputerScrollInputV1,
    signal?: AbortSignal,
  ): Promise<ComputerActionResultV1> {
    const deltaX = clampScrollDelta(input.deltaX ?? 0);
    const deltaY = clampScrollDelta(input.deltaY ?? 0);
    if (deltaX === 0 && deltaY === 0) {
      throw new TypeError("Scroll requires a non-zero deltaX or deltaY.");
    }

    return this.#runAction("Scrolling…", signal, async (s) => {
      const session = await this.#ensureSession(s);
      const focusedWindow = await this.#focusForInput(session, s);
      let absoluteX: number | undefined;
      let absoluteY: number | undefined;
      let physicalX: number | undefined;
      let physicalY: number | undefined;

      if (input.x !== undefined && input.y !== undefined) {
        const geometry = await this.#resolveDesktopGeometry(session, s, {
          focusedWindow,
          verifyAgainstObservation: true,
        });
        const resolved = resolvePointToAbsolute(
          { x: input.x, y: input.y },
          input.coordinateSpace ?? "physical",
          geometry.monitors,
          geometry.virtualDesktop,
        );
        if (resolved.clamped) {
          throw new ComputerCoordinateOutOfBoundsError(
            `Scroll coordinate (${input.x}, ${input.y}) lies outside the active display bounds.`,
          );
        }
        absoluteX = resolved.x;
        absoluteY = resolved.y;
        physicalX = resolved.physicalX;
        physicalY = resolved.physicalY;
      }

      const result = await session.scroll(
        {
          ...(absoluteX !== undefined ? { absoluteX } : {}),
          ...(absoluteY !== undefined ? { absoluteY } : {}),
          deltaX,
          deltaY,
          ...(physicalX !== undefined ? { physicalX } : {}),
          ...(physicalY !== undefined ? { physicalY } : {}),
        },
        s,
      );
      this.#noteWindow(result.window);
      this.#updateState({
        active: true,
        activeProcessName: result.window.processName,
        activeWindowTitle: result.window.title,
        ephemeralScreenshotCount: this.#screenshots.size,
        lastAction: `Scrolled (dx=${deltaX}, dy=${deltaY})`,
        uipiBlocked: result.uipiBlocked,
      });
      return result;
    });
  }

  /**
   * Rule 6 instant kill-switch:
   * - Immediately aborts any in-flight command
   * - Terminates the persistent helper process
   * - Immediately zero-fills & wipes all ephemeral screenshots
   * - Notifies all subscribers (Stop overlay + UI)
   */
  /**
   * Runs when Stop or the halt hotkey stops computer control, e.g. to end a
   * test copy of Teyrin the agent started. Returns an unsubscribe function.
   */
  public onStop(listener: () => void): () => void {
    this.#stopListeners.add(listener);
    return () => {
      this.#stopListeners.delete(listener);
    };
  }

  /**
   * Makes a process Teyrin started itself (a test copy of Teyrin) the working
   * app, waiting until it shows a window. Never Teyrin's own process.
   */
  public async attachProcess(
    processId: number,
    signal?: AbortSignal,
    options: { readonly timeoutMs?: number } = {},
  ): Promise<ComputerWindowInfoV1> {
    if (
      !Number.isSafeInteger(processId) ||
      processId <= 0 ||
      processId === this.#selfProcessId
    ) {
      throw new Error("That process cannot be the working app.");
    }
    return this.#runAction("Switching to the test copy…", signal, async (s) => {
      const session = await this.#ensureSession(s);
      if (!session.focusProcess) {
        throw new Error("Switching apps is not supported on this computer.");
      }
      const deadline = Date.now() + (options.timeoutMs ?? 45_000);
      for (;;) {
        const window = await session.focusProcess(processId, s);
        if (window.processId === processId && window.title.trim() !== "") {
          this.#lastInspection = undefined;
          this.#lastObservationGeometry = undefined;
          this.#noteWindow(window);
          this.#updateState({
            active: true,
            activeProcessName: window.processName,
            activeWindowTitle: window.title,
            ephemeralScreenshotCount: this.#screenshots.size,
            lastAction: "Switched to the test copy",
          });
          return window;
        }
        if (Date.now() > deadline) {
          throw new Error("The test copy did not show a window in time.");
        }
        await new Promise<void>((resolveWait, rejectWait) => {
          const timer = setTimeout(() => {
            s.removeEventListener("abort", onAbort);
            resolveWait();
          }, 500);
          const onAbort = () => {
            clearTimeout(timer);
            rejectWait(toAbortError(s.reason));
          };
          s.addEventListener("abort", onAbort, { once: true });
        });
      }
    });
  }

  public async stopAll(reason = "Stopped by owner"): Promise<void> {
    for (const listener of this.#stopListeners) {
      try {
        listener();
      } catch {
        // A stop listener must never keep computer control running.
      }
    }
    const abortController = this.#sessionAbort;
    const session = this.#session;
    this.#sessionAbort = undefined;
    this.#session = undefined;
    this.#lastInspection = undefined;
    this.#lastObservationGeometry = undefined;
    this.#target = undefined;
    this.#inFront = false;

    // Immediately zero-fill and clear every ephemeral screenshot buffer.
    this.#screenshots.wipeAll();

    if (abortController && !abortController.signal.aborted) {
      abortController.abort(new ComputerControlStoppedError(reason));
    }

    if (session) {
      try {
        await session.close();
      } catch {
        // Best-effort cleanup on kill-switch; never leave state stuck active.
      }
    }

    this.#updateState({
      active: false,
      ephemeralScreenshotCount: 0,
      lastAction: "Stopped",
      stoppedReason: reason,
    });
  }

  async #ensureSession(
    signal: AbortSignal,
  ): Promise<ComputerControlSessionDriverV1> {
    if (this.#session && this.#session.isAlive()) {
      return this.#session;
    }
    this.#session = undefined;
    if (signal.aborted) {
      throw toAbortError(signal.reason);
    }
    const launched = await this.#driver.launch(signal);
    if (signal.aborted) {
      await launched.close().catch(() => undefined);
      throw toAbortError(signal.reason);
    }
    this.#session = launched;
    this.#updateState({
      active: true,
      ephemeralScreenshotCount: this.#screenshots.size,
      lastAction: "Started computer control",
    });
    return launched;
  }

  async #resolveDesktopGeometry(
    session: ComputerControlSessionDriverV1,
    signal: AbortSignal,
    options?: {
      readonly focusedWindow?: ComputerWindowInfoV1;
      readonly forceRefresh?: boolean;
      readonly verifyAgainstObservation?: boolean;
    },
  ): Promise<{
    readonly monitors: readonly MonitorBoundsV1[];
    readonly virtualDesktop: VirtualDesktopBoundsV1;
  }> {
    if (
      options?.verifyAgainstObservation &&
      this.#lastObservationGeometry &&
      options.focusedWindow
    ) {
      const prevObserved = this.#lastObservationGeometry;
      if (
        windowMovedSignificantly(prevObserved.window, options.focusedWindow)
      ) {
        this.#lastInspection = undefined;
        this.#lastObservationGeometry = undefined;
        throw new ComputerTargetMismatchError(
          `Target window "${options.focusedWindow.title || prevObserved.window.title || "app"}" moved or changed after the last observation. Inspect the screen again for a fresh target.`,
        );
      }
      if (this.#lastInspection && this.#lastInspection.monitors.length > 0) {
        return {
          monitors: this.#lastInspection.monitors,
          virtualDesktop: this.#lastInspection.virtualDesktop,
        };
      }
    }
    if (
      !options?.forceRefresh &&
      !options?.verifyAgainstObservation &&
      this.#lastInspection &&
      this.#lastInspection.monitors.length > 0
    ) {
      return {
        monitors: this.#lastInspection.monitors,
        virtualDesktop: this.#lastInspection.virtualDesktop,
      };
    }
    const inspected = await session.inspectUi(
      { maxDepth: 2, maxElements: 1 },
      signal,
    );
    const virtualDesktop =
      inspected.monitors.length > 0
        ? computeVirtualDesktopBounds(inspected.monitors)
        : inspected.virtualDesktop;
    if (options?.verifyAgainstObservation && this.#lastObservationGeometry) {
      const prev = this.#lastObservationGeometry;
      if (!monitorsMatch(prev.monitors, inspected.monitors)) {
        this.#lastInspection = undefined;
        this.#lastObservationGeometry = undefined;
        throw new ComputerTargetMismatchError(
          "Display layout or scale changed after the last observation. Capture a fresh screen inspection before clicking.",
        );
      }
      if (windowMovedSignificantly(prev.window, inspected.window)) {
        this.#lastInspection = undefined;
        this.#lastObservationGeometry = undefined;
        throw new ComputerTargetMismatchError(
          `Target window "${inspected.window.title || prev.window.title || "app"}" moved or changed after the last observation. Inspect the screen again for a fresh target.`,
        );
      }
    }
    return {
      monitors: inspected.monitors,
      virtualDesktop,
    };
  }

  async #runAction<T>(
    actionLabel: string,
    callerSignal: AbortSignal | undefined,
    fn: (actionSignal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    if (callerSignal?.aborted) {
      throw toAbortError(callerSignal.reason);
    }
    if (!this.#sessionAbort || this.#sessionAbort.signal.aborted) {
      this.#sessionAbort = new AbortController();
    }
    const sessionController = this.#sessionAbort;
    const linked = new AbortController();
    const onAbort = (reason: unknown): void => {
      if (!linked.signal.aborted) linked.abort(reason);
    };
    const onSessionAbort = (): void => onAbort(sessionController.signal.reason);
    const onCallerAbort = (): void => onAbort(callerSignal?.reason);

    sessionController.signal.addEventListener("abort", onSessionAbort, {
      once: true,
    });
    callerSignal?.addEventListener("abort", onCallerAbort, { once: true });

    if (this.#state.active) {
      this.#updateState({
        ...this.#state,
        ephemeralScreenshotCount: this.#screenshots.size,
        lastAction: actionLabel,
      });
    }

    try {
      return await raceWithAbort(fn(linked.signal), linked.signal);
    } finally {
      sessionController.signal.removeEventListener("abort", onSessionAbort);
      callerSignal?.removeEventListener("abort", onCallerAbort);
    }
  }

  #updateState(next: ComputerControlStateV1): void {
    this.#state = next;
    for (const listener of this.#listeners) {
      try {
        listener(next);
      } catch {
        // State listeners must never break computer-control lifecycle.
      }
    }
  }
}

/* ---------------------------------------------------------------------- */
/* Coordinate & Inspection Normalization Helpers                           */
/* ---------------------------------------------------------------------- */

export function resolvePointToAbsolute(
  point: PointV1,
  coordinateSpace: ComputerCoordinateSpaceV1,
  monitors: readonly MonitorBoundsV1[],
  virtualDesktop: VirtualDesktopBoundsV1,
): NormalizedAbsolutePointV1 {
  const effectiveBounds =
    monitors.length > 0
      ? computeVirtualDesktopBounds(monitors)
      : virtualDesktop;

  let physicalPoint: PointV1;
  let preClamped = false;

  if (coordinateSpace === "normalized") {
    const mapped = unitNormalizedToPhysicalPoint(point, effectiveBounds);
    physicalPoint = { x: mapped.x, y: mapped.y };
    preClamped = mapped.clamped;
  } else if (coordinateSpace === "logical") {
    const converted = logicalToPhysicalPoint(point, monitors);
    physicalPoint = { x: converted.x, y: converted.y };
  } else {
    physicalPoint = point;
  }

  const normalized = normalizeToVirtualDesktopAbsolute(
    physicalPoint,
    effectiveBounds,
  );
  return {
    ...normalized,
    clamped: preClamped || normalized.clamped,
  };
}

function clampScrollDelta(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(
    -MAX_SCROLL_DELTA,
    Math.min(MAX_SCROLL_DELTA, Math.round(value)),
  );
}

function normalizeInspectionResult(
  raw: ComputerUiInspectionV1,
  maxElements: number,
): ComputerUiInspectionV1 {
  const virtualDesktop =
    raw.monitors.length > 0
      ? computeVirtualDesktopBounds(raw.monitors)
      : raw.virtualDesktop;
  const capped = raw.elements.slice(0, maxElements).map((el, idx) => ({
    ...el,
    index: idx + 1,
    name: el.isPassword
      ? "[password field]"
      : el.name.slice(0, MAX_UIA_NAME_LENGTH),
  }));
  return {
    capturedAt: raw.capturedAt || new Date().toISOString(),
    elements: capped,
    monitors: raw.monitors,
    truncated: raw.truncated || raw.elements.length > maxElements,
    virtualDesktop,
    window: {
      ...raw.window,
      uipiWarning:
        raw.window.uipiBlocked && !raw.window.uipiWarning
          ? UIPI_BLOCKED_DEFAULT_WARNING
          : raw.window.uipiWarning,
    },
  };
}

/* ---------------------------------------------------------------------- */
/* Persistent Native Windows Helper (One Process per Session, NDJSON)      */
/* ---------------------------------------------------------------------- */

interface NdjsonResponseV1 {
  readonly error?: string;
  readonly id?: string;
  readonly ok?: boolean;
  readonly pid?: number;
  readonly result?: Record<string, unknown>;
  readonly type?: string;
}

export interface PersistentProcessTransportOptionsV1 {
  readonly commandTimeoutMs?: number;
  readonly platform?: NodeJS.Platform;
  readonly spawnHelper?: () => ChildProcessWithoutNullStreams;
  readonly startupTimeoutMs?: number;
}

/**
 * Builds the PowerShell + embedded C# bootstrap script compiled ONCE via
 * `Add-Type` inside a single persistent helper process communicating via
 * NDJSON over stdin/stdout.
 */
export function buildWindowsComputerHelperScript(): string {
  return String.raw`
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)

Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes

$csharp = @'
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Windows.Automation;

namespace TeyrinComputerControl
{
    public static class NativeHelper
    {
        private const int ERROR_ACCESS_DENIED = 5;
        private const uint PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
        private const uint TOKEN_QUERY = 0x0008;
        private const int TokenIntegrityLevel = 25;
        private const int SM_XVIRTUALSCREEN = 76;
        private const int SM_YVIRTUALSCREEN = 77;
        private const int SM_CXVIRTUALSCREEN = 78;
        private const int SM_CYVIRTUALSCREEN = 79;
        private const uint MONITORINFOF_PRIMARY = 1;
        private const int MDT_EFFECTIVE_DPI = 0;

        private const uint INPUT_MOUSE = 0;
        private const uint INPUT_KEYBOARD = 1;

        private const uint MOUSEEVENTF_MOVE = 0x0001;
        private const uint MOUSEEVENTF_LEFTDOWN = 0x0002;
        private const uint MOUSEEVENTF_LEFTUP = 0x0004;
        private const uint MOUSEEVENTF_RIGHTDOWN = 0x0008;
        private const uint MOUSEEVENTF_RIGHTUP = 0x0010;
        private const uint MOUSEEVENTF_MIDDLEDOWN = 0x0020;
        private const uint MOUSEEVENTF_MIDDLEUP = 0x0040;
        private const uint MOUSEEVENTF_WHEEL = 0x0800;
        private const uint MOUSEEVENTF_HWHEEL = 0x01000;
        private const uint MOUSEEVENTF_VIRTUALDESK = 0x4000;
        private const uint MOUSEEVENTF_ABSOLUTE = 0x8000;

        private const uint KEYEVENTF_KEYUP = 0x0002;
        private const uint KEYEVENTF_UNICODE = 0x0004;

        private const int SECURITY_MANDATORY_LOW_RID = 0x1000;
        private const int SECURITY_MANDATORY_MEDIUM_RID = 0x2000;
        private const int SECURITY_MANDATORY_HIGH_RID = 0x3000;
        private const int SECURITY_MANDATORY_SYSTEM_RID = 0x4000;

        [StructLayout(LayoutKind.Sequential)]
        private struct RECT { public int Left; public int Top; public int Right; public int Bottom; }

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        private struct MONITORINFOEX
        {
            public int cbSize;
            public RECT rcMonitor;
            public RECT rcWork;
            public uint dwFlags;
            [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)]
            public string szDevice;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct INPUT { public uint type; public InputUnion U; }

        [StructLayout(LayoutKind.Explicit)]
        private struct InputUnion
        {
            [FieldOffset(0)] public MOUSEINPUT mi;
            [FieldOffset(0)] public KEYBDINPUT ki;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct MOUSEINPUT
        {
            public int dx;
            public int dy;
            public uint mouseData;
            public uint dwFlags;
            public uint time;
            public UIntPtr dwExtraInfo;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct KEYBDINPUT
        {
            public ushort wVk;
            public ushort wScan;
            public uint dwFlags;
            public uint time;
            public UIntPtr dwExtraInfo;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct SID_AND_ATTRIBUTES { public IntPtr Sid; public uint Attributes; }

        [StructLayout(LayoutKind.Sequential)]
        private struct TOKEN_MANDATORY_LABEL { public SID_AND_ATTRIBUTES Label; }

        private delegate bool MonitorEnumProc(IntPtr hMonitor, IntPtr hdcMonitor, ref RECT lprcMonitor, IntPtr dwData);

        [DllImport("user32.dll")]
        private static extern bool SetProcessDpiAwarenessContext(IntPtr value);

        [DllImport("shcore.dll")]
        private static extern int SetProcessDpiAwareness(int value);

        [DllImport("user32.dll")]
        private static extern bool SetProcessDPIAware();

        [DllImport("user32.dll")]
        private static extern int GetSystemMetrics(int nIndex);

        [DllImport("user32.dll")]
        private static extern bool EnumDisplayMonitors(IntPtr hdc, IntPtr lprcClip, MonitorEnumProc lpfnEnum, IntPtr dwData);

        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        private static extern bool GetMonitorInfo(IntPtr hMonitor, ref MONITORINFOEX lpmi);

        [DllImport("shcore.dll")]
        private static extern int GetDpiForMonitor(IntPtr hmonitor, int dpiType, out uint dpiX, out uint dpiY);

        [DllImport("user32.dll")]
        private static extern IntPtr GetForegroundWindow();

        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        private static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);

        [DllImport("user32.dll")]
        private static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);

        [DllImport("user32.dll")]
        private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);

        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        private static extern IntPtr FindWindowEx(IntPtr hwndParent, IntPtr hwndChildAfter, string lpszClass, string lpszWindow);

        [DllImport("user32.dll", SetLastError = true)]
        private static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern IntPtr OpenProcess(uint dwDesiredAccess, bool bInheritHandle, uint dwProcessId);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool CloseHandle(IntPtr hObject);

        [DllImport("advapi32.dll", SetLastError = true)]
        private static extern bool OpenProcessToken(IntPtr ProcessHandle, uint DesiredAccess, out IntPtr TokenHandle);

        [DllImport("advapi32.dll", SetLastError = true)]
        private static extern bool GetTokenInformation(IntPtr TokenHandle, int TokenInformationClass, IntPtr TokenInformation, int TokenInformationLength, out int ReturnLength);

        [DllImport("advapi32.dll")]
        private static extern IntPtr GetSidSubAuthorityCount(IntPtr pSid);

        [DllImport("advapi32.dll")]
        private static extern IntPtr GetSidSubAuthority(IntPtr pSid, uint nSubAuthority);

        public static void EnablePerMonitorDpiV2()
        {
            try
            {
                if (SetProcessDpiAwarenessContext(new IntPtr(-4))) return;
            }
            catch { }
            try
            {
                if (SetProcessDpiAwareness(2) == 0) return;
            }
            catch { }
            try { SetProcessDPIAware(); } catch { }
        }

        private static int GetProcessIntegrityRid(IntPtr hProcess)
        {
            IntPtr token = IntPtr.Zero;
            if (!OpenProcessToken(hProcess, TOKEN_QUERY, out token)) return -1;
            try
            {
                int len = 0;
                GetTokenInformation(token, TokenIntegrityLevel, IntPtr.Zero, 0, out len);
                if (len <= 0) return -1;
                IntPtr buf = Marshal.AllocHGlobal(len);
                try
                {
                    if (!GetTokenInformation(token, TokenIntegrityLevel, buf, len, out len)) return -1;
                    TOKEN_MANDATORY_LABEL label = Marshal.PtrToStructure<TOKEN_MANDATORY_LABEL>(buf);
                    IntPtr countPtr = GetSidSubAuthorityCount(label.Label.Sid);
                    byte count = Marshal.ReadByte(countPtr);
                    if (count == 0) return -1;
                    IntPtr ridPtr = GetSidSubAuthority(label.Label.Sid, (uint)(count - 1));
                    return Marshal.ReadInt32(ridPtr);
                }
                finally { Marshal.FreeHGlobal(buf); }
            }
            finally { CloseHandle(token); }
        }

        private static string RidToIntegrityName(int rid)
        {
            if (rid >= SECURITY_MANDATORY_SYSTEM_RID) return "system";
            if (rid >= SECURITY_MANDATORY_HIGH_RID) return "high";
            if (rid >= SECURITY_MANDATORY_MEDIUM_RID) return "medium";
            if (rid >= SECURITY_MANDATORY_LOW_RID) return "low";
            return "unknown";
        }

        public static Dictionary<string, object> GetVirtualDesktop()
        {
            return new Dictionary<string, object>
            {
                { "left", GetSystemMetrics(SM_XVIRTUALSCREEN) },
                { "top", GetSystemMetrics(SM_YVIRTUALSCREEN) },
                { "width", Math.Max(1, GetSystemMetrics(SM_CXVIRTUALSCREEN)) },
                { "height", Math.Max(1, GetSystemMetrics(SM_CYVIRTUALSCREEN)) }
            };
        }

        public static List<Dictionary<string, object>> GetMonitors()
        {
            var list = new List<Dictionary<string, object>>();
            int idx = 0;
            EnumDisplayMonitors(IntPtr.Zero, IntPtr.Zero, delegate (IntPtr hMon, IntPtr hdc, ref RECT rc, IntPtr data)
            {
                idx++;
                var info = new MONITORINFOEX();
                info.cbSize = Marshal.SizeOf(typeof(MONITORINFOEX));
                GetMonitorInfo(hMon, ref info);
                uint dpiX = 96, dpiY = 96;
                try { GetDpiForMonitor(hMon, MDT_EFFECTIVE_DPI, out dpiX, out dpiY); } catch { dpiX = 96; }
                double scale = Math.Max(0.25, dpiX / 96.0);
                int physX = info.rcMonitor.Left;
                int physY = info.rcMonitor.Top;
                int physW = Math.Max(1, info.rcMonitor.Right - info.rcMonitor.Left);
                int physH = Math.Max(1, info.rcMonitor.Bottom - info.rcMonitor.Top);
                list.Add(new Dictionary<string, object>
                {
                    { "id", "monitor-" + idx },
                    { "name", info.szDevice ?? ("Display " + idx) },
                    { "primary", (info.dwFlags & MONITORINFOF_PRIMARY) != 0 },
                    { "dpiScale", Math.Round(scale, 4) },
                    { "physicalBounds", new Dictionary<string, object> { { "x", physX }, { "y", physY }, { "width", physW }, { "height", physH } } },
                    { "logicalBounds", new Dictionary<string, object> { { "x", (int)Math.Round(physX / scale) }, { "y", (int)Math.Round(physY / scale) }, { "width", (int)Math.Round(physW / scale) }, { "height", (int)Math.Round(physH / scale) } } }
                });
                return true;
            }, IntPtr.Zero);
            return list;
        }

        public static Dictionary<string, object> GetForegroundWindowInfo()
        {
            IntPtr hwnd = GetForegroundWindow();
            var titleBuf = new StringBuilder(512);
            if (hwnd != IntPtr.Zero) GetWindowText(hwnd, titleBuf, titleBuf.Capacity);
            RECT rect;
            if (hwnd == IntPtr.Zero || !GetWindowRect(hwnd, out rect))
            {
                rect = new RECT { Left = 0, Top = 0, Right = 0, Bottom = 0 };
            }

            uint pid = 0;
            if (hwnd != IntPtr.Zero) GetWindowThreadProcessId(hwnd, out pid);
            string processName = "unknown";
            bool uipiBlocked = false;
            string uipiWarning = null;
            string integrity = "unknown";

            if (pid != 0)
            {
                try { processName = Process.GetProcessById((int)pid).ProcessName; } catch { }
                if (hwnd != IntPtr.Zero && string.Equals(processName, "ApplicationFrameHost", StringComparison.OrdinalIgnoreCase))
                {
                    try
                    {
                        IntPtr coreHwnd = FindWindowEx(hwnd, IntPtr.Zero, "Windows.UI.Core.CoreWindow", null);
                        if (coreHwnd != IntPtr.Zero)
                        {
                            uint corePid = 0;
                            GetWindowThreadProcessId(coreHwnd, out corePid);
                            if (corePid != 0 && corePid != pid)
                            {
                                processName = Process.GetProcessById((int)corePid).ProcessName;
                            }
                        }
                    }
                    catch { }
                }
                int selfRid = GetProcessIntegrityRid(Process.GetCurrentProcess().Handle);
                IntPtr hTarget = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
                if (hTarget == IntPtr.Zero)
                {
                    int err = Marshal.GetLastWin32Error();
                    if (err == ERROR_ACCESS_DENIED)
                    {
                        uipiBlocked = true;
                        integrity = "high";
                        uipiWarning = "Foreground window belongs to an elevated or protected process (ERROR_ACCESS_DENIED). Windows UIPI blocks synthetic input from non-elevated apps.";
                    }
                }
                else
                {
                    try
                    {
                        int targetRid = GetProcessIntegrityRid(hTarget);
                        integrity = RidToIntegrityName(targetRid);
                        if (selfRid > 0 && targetRid > selfRid)
                        {
                            uipiBlocked = true;
                            uipiWarning = "Foreground window integrity level (" + integrity + ") exceeds Teyrin's integrity level (" + RidToIntegrityName(selfRid) + "). Windows UIPI blocks synthetic input.";
                        }
                    }
                    finally { CloseHandle(hTarget); }
                }
            }

            var result = new Dictionary<string, object>
            {
                { "title", titleBuf.ToString() },
                { "processName", processName },
                { "processId", (int)pid },
                { "bounds", new Dictionary<string, object> {
                    { "x", rect.Left },
                    { "y", rect.Top },
                    { "width", Math.Max(0, rect.Right - rect.Left) },
                    { "height", Math.Max(0, rect.Bottom - rect.Top) }
                }},
                { "uipiBlocked", uipiBlocked },
                { "integrityLevel", integrity }
            };
            if (uipiWarning != null) result["uipiWarning"] = uipiWarning;
            return result;
        }

        public static Dictionary<string, object> InspectUi(int maxDepth, int maxElements)
        {
            var winInfo = GetForegroundWindowInfo();
            var monitors = GetMonitors();
            var virtualDesktop = GetVirtualDesktop();
            var elements = new List<Dictionary<string, object>>();
            bool truncated = false;

            IntPtr hwnd = GetForegroundWindow();
            if (hwnd != IntPtr.Zero)
            {
                try
                {
                    AutomationElement root = AutomationElement.FromHandle(hwnd);
                    if (root != null)
                    {
                        var queue = new Queue<Tuple<AutomationElement, int>>();
                        queue.Enqueue(Tuple.Create(root, 0));
                        TreeWalker walker = TreeWalker.ControlViewWalker;
                        while (queue.Count > 0)
                        {
                            var current = queue.Dequeue();
                            AutomationElement el = current.Item1;
                            int depth = current.Item2;
                            try
                            {
                                var rect = el.Current.BoundingRectangle;
                                bool hasBounds = !rect.IsEmpty && !double.IsInfinity(rect.X) && !double.IsNaN(rect.X) && rect.Width > 0 && rect.Height > 0;
                                if (depth > 0 && hasBounds)
                                {
                                    if (elements.Count >= maxElements)
                                    {
                                        truncated = true;
                                        break;
                                    }
                                    bool isPassword = false;
                                    try { isPassword = el.Current.IsPassword; } catch { }
                                    string name = isPassword ? "[password field]" : (el.Current.Name ?? "");
                                    if (name.Length > 160) name = name.Substring(0, 160);
                                    string controlType = el.Current.ControlType != null ? el.Current.ControlType.ProgrammaticName : "ControlType.Custom";
                                    string automationId = el.Current.AutomationId ?? "";
                                    int rx = (int)Math.Round(rect.X);
                                    int ry = (int)Math.Round(rect.Y);
                                    int rw = (int)Math.Round(rect.Width);
                                    int rh = (int)Math.Round(rect.Height);
                                    var item = new Dictionary<string, object>
                                    {
                                        { "index", elements.Count + 1 },
                                        { "name", name },
                                        { "controlType", controlType },
                                        { "enabled", el.Current.IsEnabled },
                                        { "isPassword", isPassword },
                                        { "depth", depth },
                                        { "bounds", new Dictionary<string, object> { { "x", rx }, { "y", ry }, { "width", rw }, { "height", rh } } },
                                        { "center", new Dictionary<string, object> { { "x", rx + rw / 2 }, { "y", ry + rh / 2 } } }
                                    };
                                    if (!string.IsNullOrEmpty(automationId)) item["automationId"] = automationId;
                                    elements.Add(item);
                                }
                                if (depth < maxDepth)
                                {
                                    AutomationElement child = walker.GetFirstChild(el);
                                    int siblingGuard = 0;
                                    while (child != null && siblingGuard < 200)
                                    {
                                        queue.Enqueue(Tuple.Create(child, depth + 1));
                                        child = walker.GetNextSibling(child);
                                        siblingGuard++;
                                    }
                                }
                            }
                            catch { }
                        }
                    }
                }
                catch { }
            }

            return new Dictionary<string, object>
            {
                { "window", winInfo },
                { "monitors", monitors },
                { "virtualDesktop", virtualDesktop },
                { "elements", elements },
                { "truncated", truncated },
                { "capturedAt", DateTime.UtcNow.ToString("o") }
            };
        }

        public static Dictionary<string, object> CaptureScreenshot(string scope)
        {
            var winInfo = GetForegroundWindowInfo();
            var monitors = GetMonitors();
            var vd = GetVirtualDesktop();
            int x = (int)vd["left"];
            int y = (int)vd["top"];
            int w = (int)vd["width"];
            int h = (int)vd["height"];

            if (scope == "window")
            {
                var wb = (Dictionary<string, object>)winInfo["bounds"];
                int ww = (int)wb["width"];
                int wh = (int)wb["height"];
                if (ww > 0 && wh > 0)
                {
                    x = (int)wb["x"];
                    y = (int)wb["y"];
                    w = ww;
                    h = wh;
                }
            }

            w = Math.Max(1, Math.Min(w, 7680));
            h = Math.Max(1, Math.Min(h, 4320));

            using (var bmp = new Bitmap(w, h, PixelFormat.Format24bppRgb))
            using (var g = Graphics.FromImage(bmp))
            using (var ms = new MemoryStream())
            {
                g.CopyFromScreen(x, y, 0, 0, new Size(w, h), CopyPixelOperation.SourceCopy);
                bmp.Save(ms, ImageFormat.Png);
                string b64 = Convert.ToBase64String(ms.ToArray());
                return new Dictionary<string, object>
                {
                    { "pngBase64", b64 },
                    { "width", w },
                    { "height", h },
                    { "window", winInfo },
                    { "monitors", monitors },
                    { "virtualDesktop", vd }
                };
            }
        }

        public static Dictionary<string, object> SendClick(int absX, int absY, string button, int clickCount)
        {
            var winInfo = GetForegroundWindowInfo();
            if ((bool)winInfo["uipiBlocked"])
            {
                return new Dictionary<string, object>
                {
                    { "action", "click" },
                    { "applied", false },
                    { "uipiBlocked", true },
                    { "uipiWarning", winInfo.ContainsKey("uipiWarning") ? winInfo["uipiWarning"] : "Blocked by UIPI." },
                    { "window", winInfo }
                };
            }

            uint downFlag = MOUSEEVENTF_LEFTDOWN;
            uint upFlag = MOUSEEVENTF_LEFTUP;
            if (button == "right") { downFlag = MOUSEEVENTF_RIGHTDOWN; upFlag = MOUSEEVENTF_RIGHTUP; }
            else if (button == "middle") { downFlag = MOUSEEVENTF_MIDDLEDOWN; upFlag = MOUSEEVENTF_MIDDLEUP; }

            var inputs = new List<INPUT>();
            inputs.Add(new INPUT {
                type = INPUT_MOUSE,
                U = new InputUnion { mi = new MOUSEINPUT { dx = absX, dy = absY, dwFlags = MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK } }
            });
            for (int i = 0; i < Math.Max(1, Math.Min(2, clickCount)); i++)
            {
                inputs.Add(new INPUT {
                    type = INPUT_MOUSE,
                    U = new InputUnion { mi = new MOUSEINPUT { dx = absX, dy = absY, dwFlags = downFlag | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK } }
                });
                inputs.Add(new INPUT {
                    type = INPUT_MOUSE,
                    U = new InputUnion { mi = new MOUSEINPUT { dx = absX, dy = absY, dwFlags = upFlag | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK } }
                });
            }
            var arr = inputs.ToArray();
            uint sent = SendInput((uint)arr.Length, arr, Marshal.SizeOf(typeof(INPUT)));
            return new Dictionary<string, object>
            {
                { "action", "click" },
                { "applied", sent == arr.Length },
                { "uipiBlocked", false },
                { "window", GetForegroundWindowInfo() }
            };
        }

        public static Dictionary<string, object> SendUnicodeText(string text)
        {
            var winInfo = GetForegroundWindowInfo();
            if ((bool)winInfo["uipiBlocked"])
            {
                return new Dictionary<string, object>
                {
                    { "action", "type" },
                    { "applied", false },
                    { "uipiBlocked", true },
                    { "uipiWarning", winInfo.ContainsKey("uipiWarning") ? winInfo["uipiWarning"] : "Blocked by UIPI." },
                    { "window", winInfo }
                };
            }

            var inputs = new List<INPUT>();
            foreach (char ch in text)
            {
                inputs.Add(new INPUT {
                    type = INPUT_KEYBOARD,
                    U = new InputUnion { ki = new KEYBDINPUT { wVk = 0, wScan = ch, dwFlags = KEYEVENTF_UNICODE } }
                });
                inputs.Add(new INPUT {
                    type = INPUT_KEYBOARD,
                    U = new InputUnion { ki = new KEYBDINPUT { wVk = 0, wScan = ch, dwFlags = KEYEVENTF_UNICODE | KEYEVENTF_KEYUP } }
                });
            }
            var arr = inputs.ToArray();
            uint sent = arr.Length == 0 ? 0 : SendInput((uint)arr.Length, arr, Marshal.SizeOf(typeof(INPUT)));
            return new Dictionary<string, object>
            {
                { "action", "type" },
                { "applied", sent == arr.Length },
                { "uipiBlocked", false },
                { "window", GetForegroundWindowInfo() }
            };
        }

        private static ushort ResolveVirtualKey(string keyName)
        {
            if (string.IsNullOrWhiteSpace(keyName)) return 0;
            string normalized = keyName.Trim().ToLowerInvariant();
            switch (normalized)
            {
                case "ctrl":
                case "control": return 0x11;
                case "alt":
                case "option": return 0x12;
                case "shift": return 0x10;
                case "win":
                case "meta":
                case "cmd":
                case "super": return 0x5B;
                case "enter":
                case "return": return 0x0D;
                case "tab": return 0x09;
                case "escape":
                case "esc": return 0x1B;
                case "backspace": return 0x08;
                case "delete":
                case "del": return 0x2E;
                case "insert": return 0x2D;
                case "space": return 0x20;
                case "up":
                case "arrowup": return 0x26;
                case "down":
                case "arrowdown": return 0x28;
                case "left":
                case "arrowleft": return 0x25;
                case "right":
                case "arrowright": return 0x27;
                case "home": return 0x24;
                case "end": return 0x23;
                case "pageup": return 0x21;
                case "pagedown": return 0x22;
                default:
                    if (normalized.StartsWith("f") && normalized.Length >= 2)
                    {
                        int fn;
                        if (int.TryParse(normalized.Substring(1), out fn) && fn >= 1 && fn <= 24)
                            return (ushort)(0x6F + fn);
                    }
                    if (normalized.Length == 1)
                    {
                        char c = char.ToUpperInvariant(normalized[0]);
                        if ((c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9')) return (ushort)c;
                    }
                    return 0;
            }
        }

        public static Dictionary<string, object> SendKeyCombo(string[] modifiers, string key)
        {
            var winInfo = GetForegroundWindowInfo();
            if ((bool)winInfo["uipiBlocked"])
            {
                return new Dictionary<string, object>
                {
                    { "action", "key" },
                    { "applied", false },
                    { "uipiBlocked", true },
                    { "uipiWarning", winInfo.ContainsKey("uipiWarning") ? winInfo["uipiWarning"] : "Blocked by UIPI." },
                    { "window", winInfo }
                };
            }

            var vks = new List<ushort>();
            if (modifiers != null)
            {
                foreach (var mod in modifiers)
                {
                    ushort vk = ResolveVirtualKey(mod);
                    if (vk != 0) vks.Add(vk);
                }
            }
            ushort mainVk = ResolveVirtualKey(key);
            if (mainVk == 0) throw new ArgumentException("Unsupported key: " + key);
            vks.Add(mainVk);

            var inputs = new List<INPUT>();
            foreach (ushort vk in vks)
            {
                inputs.Add(new INPUT { type = INPUT_KEYBOARD, U = new InputUnion { ki = new KEYBDINPUT { wVk = vk, dwFlags = 0 } } });
            }
            for (int i = vks.Count - 1; i >= 0; i--)
            {
                inputs.Add(new INPUT { type = INPUT_KEYBOARD, U = new InputUnion { ki = new KEYBDINPUT { wVk = vks[i], dwFlags = KEYEVENTF_KEYUP } } });
            }
            var arr = inputs.ToArray();
            uint sent = SendInput((uint)arr.Length, arr, Marshal.SizeOf(typeof(INPUT)));
            return new Dictionary<string, object>
            {
                { "action", "key" },
                { "applied", sent == arr.Length },
                { "uipiBlocked", false },
                { "window", GetForegroundWindowInfo() }
            };
        }

        public static Dictionary<string, object> SendScroll(int deltaX, int deltaY, bool hasPoint, int absX, int absY)
        {
            var winInfo = GetForegroundWindowInfo();
            if ((bool)winInfo["uipiBlocked"])
            {
                return new Dictionary<string, object>
                {
                    { "action", "scroll" },
                    { "applied", false },
                    { "uipiBlocked", true },
                    { "uipiWarning", winInfo.ContainsKey("uipiWarning") ? winInfo["uipiWarning"] : "Blocked by UIPI." },
                    { "window", winInfo }
                };
            }

            var inputs = new List<INPUT>();
            if (hasPoint)
            {
                inputs.Add(new INPUT {
                    type = INPUT_MOUSE,
                    U = new InputUnion { mi = new MOUSEINPUT { dx = absX, dy = absY, dwFlags = MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK } }
                });
            }
            if (deltaY != 0)
            {
                inputs.Add(new INPUT {
                    type = INPUT_MOUSE,
                    U = new InputUnion { mi = new MOUSEINPUT { mouseData = unchecked((uint)deltaY), dwFlags = MOUSEEVENTF_WHEEL } }
                });
            }
            if (deltaX != 0)
            {
                inputs.Add(new INPUT {
                    type = INPUT_MOUSE,
                    U = new InputUnion { mi = new MOUSEINPUT { mouseData = unchecked((uint)deltaX), dwFlags = MOUSEEVENTF_HWHEEL } }
                });
            }
            var arr = inputs.ToArray();
            uint sent = arr.Length == 0 ? 0 : SendInput((uint)arr.Length, arr, Marshal.SizeOf(typeof(INPUT)));
            return new Dictionary<string, object>
            {
                { "action", "scroll" },
                { "applied", sent == arr.Length },
                { "uipiBlocked", false },
                { "window", GetForegroundWindowInfo() }
            };
        }
    }
}
'@

Add-Type -TypeDefinition $csharp -ReferencedAssemblies @(
    'System.Drawing',
    'System.Windows.Forms',
    'UIAutomationClient',
    'UIAutomationTypes',
    'WindowsBase'
)

[TeyrinComputerControl.NativeHelper]::EnablePerMonitorDpiV2()
$readyJson = @{ type = 'ready'; pid = $PID } | ConvertTo-Json -Compress
[Console]::Out.WriteLine($readyJson)
[Console]::Out.Flush()

while ($null -ne ($line = [Console]::In.ReadLine())) {
    if ([string]::IsNullOrWhiteSpace($line)) { continue }
    $reqId = ''
    try {
        $req = $line | ConvertFrom-Json
        $reqId = [string]$req.id
        $op = [string]$req.op
        if ($op -eq 'shutdown') {
            $resp = @{ id = $reqId; ok = $true; result = @{ closed = $true } } | ConvertTo-Json -Compress
            [Console]::Out.WriteLine($resp)
            [Console]::Out.Flush()
            break
        }
        $res = $null
        switch ($op) {
            'inspect_ui' {
                $md = if ($null -ne $req.maxDepth) { [int]$req.maxDepth } else { 6 }
                $me = if ($null -ne $req.maxElements) { [int]$req.maxElements } else { 80 }
                $res = [TeyrinComputerControl.NativeHelper]::InspectUi($md, $me)
            }
            'screenshot' {
                $sc = if ($null -ne $req.scope) { [string]$req.scope } else { 'screen' }
                $res = [TeyrinComputerControl.NativeHelper]::CaptureScreenshot($sc)
            }
            'click' {
                $res = [TeyrinComputerControl.NativeHelper]::SendClick([int]$req.absoluteX, [int]$req.absoluteY, [string]$req.button, [int]$req.clickCount)
            }
            'type' {
                $res = [TeyrinComputerControl.NativeHelper]::SendUnicodeText([string]$req.text)
            }
            'key' {
                $mods = @()
                if ($null -ne $req.modifiers) { $mods = [string[]]@($req.modifiers) }
                $res = [TeyrinComputerControl.NativeHelper]::SendKeyCombo($mods, [string]$req.key)
            }
            'open_app' {
                Start-Process -FilePath ([string]$req.name) -ErrorAction Stop | Out-Null
                Start-Sleep -Milliseconds 1500
                $res = @{ action = 'open_app'; applied = $true; uipiBlocked = $false; window = [TeyrinComputerControl.NativeHelper]::GetForegroundWindowInfo() }
            }
            'focus' {
                $res = [TeyrinComputerControl.NativeHelper]::GetForegroundWindowInfo()
                if ([int]$res['processId'] -ne [int]$req.processId) {
                    $null = (New-Object -ComObject WScript.Shell).AppActivate([int]$req.processId)
                    Start-Sleep -Milliseconds 250
                    $res = [TeyrinComputerControl.NativeHelper]::GetForegroundWindowInfo()
                }
            }
            'scroll' {
                $hasPt = ($null -ne $req.absoluteX) -and ($null -ne $req.absoluteY)
                $ax = if ($hasPt) { [int]$req.absoluteX } else { 0 }
                $ay = if ($hasPt) { [int]$req.absoluteY } else { 0 }
                $res = [TeyrinComputerControl.NativeHelper]::SendScroll([int]$req.deltaX, [int]$req.deltaY, $hasPt, $ax, $ay)
            }
            default {
                throw "Unsupported computer-control op: $op"
            }
        }
        $outJson = @{ id = $reqId; ok = $true; result = $res } | ConvertTo-Json -Depth 12 -Compress
        [Console]::Out.WriteLine($outJson)
        [Console]::Out.Flush()
    } catch {
        $errJson = @{ id = $reqId; ok = $false; error = $_.Exception.Message } | ConvertTo-Json -Compress
        [Console]::Out.WriteLine($errJson)
        [Console]::Out.Flush()
    }
}
`.trim();
}

/**
 * Creates the production persistent Windows UIA + `SendInput` driver.
 * Spawns ONE persistent PowerShell + compiled C# process per active session
 * using NDJSON stdin/stdout. Fails gracefully on non-Windows platforms.
 */
export function createWindowsPersistentComputerDriver(
  options: PersistentProcessTransportOptionsV1 = {},
): ComputerControlDriverV1 {
  const platform = options.platform ?? process.platform;
  const startupTimeoutMs = options.startupTimeoutMs ?? 20_000;
  const commandTimeoutMs = options.commandTimeoutMs ?? 15_000;

  return {
    async launch(
      signal?: AbortSignal,
    ): Promise<ComputerControlSessionDriverV1> {
      if (platform !== "win32" && !options.spawnHelper) {
        throw new Error(
          `Windows Computer Control is only available on Windows (win32); current platform is "${platform}".`,
        );
      }
      if (signal?.aborted) {
        throw toAbortError(signal.reason);
      }

      const child = options.spawnHelper
        ? options.spawnHelper()
        : spawn(
            "powershell.exe",
            [
              "-NoProfile",
              "-NonInteractive",
              "-ExecutionPolicy",
              "Bypass",
              "-Command",
              "$b = [Console]::In.ReadLine(); if ($b) { Invoke-Expression ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($b))) }",
            ],
            {
              stdio: ["pipe", "pipe", "pipe"],
              windowsHide: true,
            },
          );

      let alive = true;
      let closed = false;
      const stderrChunks: string[] = [];
      const pending = new Map<
        string,
        {
          readonly reject: (err: Error) => void;
          readonly resolve: (value: Record<string, unknown>) => void;
          readonly timer: NodeJS.Timeout;
        }
      >();

      const rejectAllPending = (err: Error): void => {
        for (const [id, entry] of pending.entries()) {
          clearTimeout(entry.timer);
          pending.delete(id);
          entry.reject(err);
        }
      };

      const terminateChild = (): void => {
        alive = false;
        closed = true;
        try {
          child.stdin.end();
        } catch {
          // Ignore broken pipe on shutdown.
        }
        try {
          child.kill("SIGKILL");
        } catch {
          try {
            child.kill();
          } catch {
            // Process already exited.
          }
        }
      };

      let resolveReady!: () => void;
      let rejectReady!: (err: Error) => void;
      const readyPromise = new Promise<void>((resolve, reject) => {
        resolveReady = resolve;
        rejectReady = reject;
      });
      let isReady = false;

      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk: string) => {
        if (stderrChunks.length < 16) {
          stderrChunks.push(chunk.slice(0, 512));
        }
      });

      const rl = createInterface({ crlfDelay: Infinity, input: child.stdout });
      rl.on("line", (line) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        let msg: NdjsonResponseV1;
        try {
          msg = JSON.parse(trimmed) as NdjsonResponseV1;
        } catch {
          return;
        }
        if (!isReady && msg.type === "ready") {
          isReady = true;
          resolveReady();
          return;
        }
        if (typeof msg.id === "string" && pending.has(msg.id)) {
          const entry = pending.get(msg.id)!;
          clearTimeout(entry.timer);
          pending.delete(msg.id);
          if (msg.ok && msg.result) {
            entry.resolve(msg.result);
          } else {
            entry.reject(
              new Error(msg.error || "Windows computer-control helper failed."),
            );
          }
        }
      });

      child.on("error", (err) => {
        alive = false;
        const wrapped = new Error(
          `Persistent Windows computer-control helper failed to start: ${err.message}`,
          { cause: err },
        );
        if (!isReady) rejectReady(wrapped);
        rejectAllPending(wrapped);
      });

      child.on("exit", (code) => {
        alive = false;
        const detail = stderrChunks.join("").trim().slice(0, 300);
        const err = new Error(
          closed
            ? "Windows computer-control helper closed."
            : `Windows computer-control helper exited unexpectedly (code ${String(code ?? "null")})${detail ? `: ${detail}` : ""}.`,
        );
        if (!isReady) rejectReady(err);
        rejectAllPending(err);
      });

      // Bootstrap the persistent process once (compiled via Add-Type once).
      if (!options.spawnHelper) {
        const bootstrapBase64 = Buffer.from(
          buildWindowsComputerHelperScript(),
          "utf8",
        ).toString("base64");
        child.stdin.write(`${bootstrapBase64}\n`);
      }

      const startupTimer = setTimeout(() => {
        if (!isReady) {
          terminateChild();
          rejectReady(
            new Error(
              `Timed out after ${startupTimeoutMs}ms starting persistent Windows computer-control helper.`,
            ),
          );
        }
      }, startupTimeoutMs);
      startupTimer.unref();

      const onLaunchAbort = (): void => {
        if (!isReady) {
          terminateChild();
          rejectReady(toAbortError(signal?.reason));
        }
      };
      signal?.addEventListener("abort", onLaunchAbort, { once: true });

      try {
        await readyPromise;
      } finally {
        clearTimeout(startupTimer);
        signal?.removeEventListener("abort", onLaunchAbort);
      }

      const sendCommand = (
        payload: Record<string, unknown>,
        cmdSignal?: AbortSignal,
      ): Promise<Record<string, unknown>> => {
        if (!alive || closed) {
          return Promise.reject(
            new ComputerControlStoppedError(
              "Persistent computer-control helper is no longer running.",
            ),
          );
        }
        if (cmdSignal?.aborted) {
          return Promise.reject(toAbortError(cmdSignal.reason));
        }

        const id = randomUUID();
        return new Promise<Record<string, unknown>>((resolve, reject) => {
          const cleanupAbort = (): void => {
            cmdSignal?.removeEventListener("abort", onCmdAbort);
          };
          const onCmdAbort = (): void => {
            const entry = pending.get(id);
            if (entry) {
              clearTimeout(entry.timer);
              pending.delete(id);
            }
            reject(toAbortError(cmdSignal?.reason));
          };
          cmdSignal?.addEventListener("abort", onCmdAbort, { once: true });

          const timer = setTimeout(() => {
            pending.delete(id);
            cleanupAbort();
            reject(
              new Error(
                `Windows computer-control command "${String(payload["op"])}" timed out after ${commandTimeoutMs}ms.`,
              ),
            );
          }, commandTimeoutMs);
          timer.unref();

          pending.set(id, {
            reject: (err) => {
              cleanupAbort();
              reject(err);
            },
            resolve: (val) => {
              cleanupAbort();
              resolve(val);
            },
            timer,
          });

          try {
            child.stdin.write(`${JSON.stringify({ ...payload, id })}\n`);
          } catch (err) {
            const entry = pending.get(id);
            if (entry) {
              clearTimeout(entry.timer);
              pending.delete(id);
            }
            cleanupAbort();
            reject(
              err instanceof Error
                ? err
                : new Error("Failed writing command to helper process."),
            );
          }
        });
      };

      return {
        async click(command, cmdSignal) {
          const res = await sendCommand(
            {
              absoluteX: command.absoluteX,
              absoluteY: command.absoluteY,
              button: command.button,
              clickCount: command.clickCount,
              op: "click",
            },
            cmdSignal,
          );
          return res as unknown as ComputerActionResultV1;
        },
        async close() {
          if (closed) return;
          closed = true;
          try {
            if (alive) {
              child.stdin.write(
                `${JSON.stringify({ id: "shutdown", op: "shutdown" })}\n`,
              );
            }
          } catch {
            // Ignore write errors during shutdown.
          }
          terminateChild();
          rl.close();
          rejectAllPending(
            new ComputerControlStoppedError(
              "Persistent computer-control helper closed.",
            ),
          );
        },
        async inspectUi(opts, cmdSignal) {
          const res = await sendCommand(
            {
              maxDepth: opts?.maxDepth ?? DEFAULT_UIA_MAX_DEPTH,
              maxElements: opts?.maxElements ?? DEFAULT_UIA_MAX_ELEMENTS,
              op: "inspect_ui",
            },
            cmdSignal,
          );
          return res as unknown as ComputerUiInspectionV1;
        },
        isAlive() {
          return alive && !closed;
        },
        async pressKey(command, cmdSignal) {
          const res = await sendCommand(
            {
              key: command.key,
              modifiers: command.modifiers,
              op: "key",
            },
            cmdSignal,
          );
          return res as unknown as ComputerActionResultV1;
        },
        async screenshot(opts, cmdSignal) {
          const res = await sendCommand(
            {
              op: "screenshot",
              scope: opts?.scope ?? "screen",
            },
            cmdSignal,
          );
          const pngBase64 =
            typeof res["pngBase64"] === "string" ? res["pngBase64"] : "";
          const png = Buffer.from(pngBase64, "base64");
          return {
            height: Number(res["height"] ?? 0),
            monitors: (res["monitors"] as MonitorBoundsV1[]) ?? [],
            png,
            virtualDesktop: res[
              "virtualDesktop"
            ] as unknown as VirtualDesktopBoundsV1,
            width: Number(res["width"] ?? 0),
            window: res["window"] as unknown as ComputerWindowInfoV1,
          };
        },
        async scroll(command, cmdSignal) {
          const res = await sendCommand(
            {
              ...(command.absoluteX !== undefined
                ? { absoluteX: command.absoluteX }
                : {}),
              ...(command.absoluteY !== undefined
                ? { absoluteY: command.absoluteY }
                : {}),
              deltaX: command.deltaX,
              deltaY: command.deltaY,
              op: "scroll",
            },
            cmdSignal,
          );
          return res as unknown as ComputerActionResultV1;
        },
        async openApp(command, cmdSignal) {
          const res = await sendCommand(
            { name: command.name, op: "open_app" },
            cmdSignal,
          );
          return res as unknown as ComputerActionResultV1;
        },
        async focusProcess(processId, cmdSignal) {
          const res = await sendCommand({ op: "focus", processId }, cmdSignal);
          return res as unknown as ComputerWindowInfoV1;
        },
        async typeText(command, cmdSignal) {
          const res = await sendCommand(
            {
              op: "type",
              text: command.text,
            },
            cmdSignal,
          );
          return res as unknown as ComputerActionResultV1;
        },
      };
    },
  };
}

/* ---------------------------------------------------------------------- */
/* Internal Abort & Target-Verification Helpers                            */
/* ---------------------------------------------------------------------- */

function monitorsMatch(
  prev: readonly MonitorBoundsV1[],
  curr: readonly MonitorBoundsV1[],
): boolean {
  if (prev.length !== curr.length) return false;
  for (let i = 0; i < prev.length; i += 1) {
    const a = prev[i]!;
    const b = curr[i]!;
    if (Math.abs(a.dpiScale - b.dpiScale) > 1e-3) return false;
    if (
      a.physicalBounds.x !== b.physicalBounds.x ||
      a.physicalBounds.y !== b.physicalBounds.y ||
      a.physicalBounds.width !== b.physicalBounds.width ||
      a.physicalBounds.height !== b.physicalBounds.height
    ) {
      return false;
    }
  }
  return true;
}

function windowMovedSignificantly(
  prev: ComputerWindowInfoV1,
  curr: ComputerWindowInfoV1,
): boolean {
  if (
    prev.processId > 0 &&
    curr.processId > 0 &&
    prev.processId !== curr.processId
  ) {
    return true;
  }
  const prevHasBounds = prev.bounds.width > 0 && prev.bounds.height > 0;
  const currHasBounds = curr.bounds.width > 0 && curr.bounds.height > 0;
  if (!prevHasBounds || !currHasBounds) return false;
  return (
    Math.abs(prev.bounds.x - curr.bounds.x) > 4 ||
    Math.abs(prev.bounds.y - curr.bounds.y) > 4 ||
    Math.abs(prev.bounds.width - curr.bounds.width) > 4 ||
    Math.abs(prev.bounds.height - curr.bounds.height) > 4
  );
}

function toAbortError(reason: unknown): Error {
  if (reason instanceof Error) return reason;
  if (typeof reason === "string" && reason.trim()) {
    return new ComputerControlStoppedError(reason.trim());
  }
  return new ComputerControlStoppedError();
}

function raceWithAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  if (signal.aborted) {
    return Promise.reject(toAbortError(signal.reason));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      reject(toAbortError(signal.reason));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}
