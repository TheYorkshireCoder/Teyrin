import { existsSync as defaultExistsSync } from "node:fs";
import { stat, unlink } from "node:fs/promises";
import {
  join as joinPath,
  parse as parsePath,
  posix as posixPath,
  win32 as win32Path,
} from "node:path";

import {
  dropdownOptionsScript,
  opensTabScript,
  elementExistsScript,
  inspectElementScript,
  pageQuietScript,
  pageSnapshotScript,
  scrollScript,
  submitFormScript,
  waitConditionScript,
} from "./browser-page-scripts.js";

/**
 * Controlled Chromium browser session manager for live browser control (M9).
 *
 * Security invariants:
 * - Rule 1 (No secrets in browser): Launches a fresh isolated incognito-like
 *   context with no persistent user profile, cookies, downloads, or
 *   secret-broker access.
 * - Rule 2 (Untrusted page content): Page text and element metadata are treated
 *   strictly as untrusted data; every navigation, click, submit, and redirect
 *   is re-checked against URL safety policy (including cross-origin loopback
 *   SSRF protection).
 * - Rule 6 (Instant Stop / Kill-Switch): At most ONE controlled browser context
 *   exists per manager. `stopAll(reason?)` immediately emits inactive state,
 *   clears ephemeral screenshot buffers, aborts all in-flight operations, and
 *   forcefully closes/kills the browser even if a page hangs on `beforeunload`
 *   or a JS dialog.
 */

export const MAX_BROWSER_SCREENSHOT_BYTES = 4 * 1024 * 1024;
const DEFAULT_CLOSE_TIMEOUT_MS = 2_500;
const PNG_SIGNATURE = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
]);

export interface BrowserControlStateV1 {
  readonly active: boolean;
  readonly url?: string;
  readonly title?: string;
  readonly lastAction?: string;
  readonly stoppedReason?: string;
}

export interface BrowserInteractiveElementV1 {
  readonly index: number;
  readonly tag: string;
  readonly selector: string;
  readonly text: string;
  readonly framePath?: string;
  readonly inShadowDom?: boolean;
  readonly shadowHost?: string;
  readonly role?: string;
  readonly type?: string;
  readonly href?: string;
  readonly name?: string;
  readonly ariaLabel?: string;
  readonly formAction?: string;
  /** The text of the field's <label>, when it has one. */
  readonly label?: string;
  /** A dropdown's choices (visible labels) and the one now selected. */
  readonly options?: readonly string[];
  readonly selected?: string;
  readonly checked?: boolean;
  readonly disabled?: boolean;
  /** Which form on its page a field is in, counted from 1. */
  readonly form?: number;
  /** Set for a box that takes text: whether there is anything in it. */
  readonly filled?: boolean;
  /**
   * What the box holds, never for a password or card box. It may be a private
   * detail, so the model is only shown words it typed itself.
   */
  readonly value?: string;
}

export interface BrowserPageSnapshotV1 {
  readonly url: string;
  readonly title: string;
  readonly text: string;
  readonly elements: readonly BrowserInteractiveElementV1[];
  readonly snapshotNonce?: string;
  readonly uninspectableAreas?: readonly string[];
}

export interface BrowserScreenshotResultV1 {
  readonly png: Buffer;
  readonly url: string;
  readonly title: string;
  readonly width?: number;
  readonly height?: number;
}

export interface BrowserElementMetadataV1 {
  readonly tag?: string;
  readonly type?: string;
  readonly text?: string;
  readonly role?: string;
  readonly name?: string;
  readonly ariaLabel?: string;
  readonly href?: string;
  readonly formAction?: string;
  /** For a tick box or a round choice button: whether it is chosen. */
  readonly checked?: boolean;
  readonly label?: string;
  /** The control sits on a page or form that takes card or wallet payments. */
  readonly paymentContext?: boolean;
  readonly inForm?: boolean;
  /** Its form only looks something up, such as a site's search box. */
  readonly searchForm?: boolean;
}

/** Everything a page action can be besides open, click, type and submit. */
export type BrowserActionV1 =
  | {
      readonly direction: "down" | "up";
      readonly kind: "scroll";
      /** How many screenfuls to move. */
      readonly pages: number;
      readonly selector?: string;
    }
  | {
      readonly direction: "back" | "forward" | "reload";
      readonly kind: "history";
    }
  | { readonly key: string; readonly kind: "press"; readonly selector?: string }
  | { readonly kind: "hover"; readonly selector: string }
  | {
      readonly kind: "wait";
      readonly seconds: number;
      readonly selector?: string;
      readonly text?: string;
    }
  | { readonly index: number; readonly kind: "tab_close" | "tab_select" }
  | { readonly kind: "tab_new"; readonly url: string }
  | {
      readonly files: readonly string[];
      readonly kind: "upload";
      readonly selector: string;
    }
  | {
      readonly directory: string;
      readonly kind: "download";
      readonly maxBytes: number;
      readonly selector: string;
    };

export interface BrowserTabV1 {
  readonly active: boolean;
  readonly index: number;
  readonly title: string;
  readonly url: string;
}

export interface BrowserActionResultV1 {
  /** What happened, in plain words, when the address alone does not say. */
  readonly detail?: string;
  readonly file?: {
    readonly bytes: number;
    readonly name: string;
    readonly path: string;
  };
  readonly title: string;
  readonly url: string;
}

export const MAX_BROWSER_TABS = 8;

const PLAIN_KEY_RE =
  /^(?:Enter|Tab|Shift\+Tab|Escape|Backspace|Delete|Space|Arrow(?:Up|Down|Left|Right)|Home|End|PageUp|PageDown|[A-Za-z0-9/?])$/u;
/**
 * Shortcuts a page may handle. Copy, cut and paste are left out: they would
 * read or replace the owner's clipboard.
 */
const SHORTCUT_KEY_RE =
  /^(?:Control|Meta|ControlOrMeta|Alt)\+(?:Shift\+)?(?:Enter|Arrow(?:Up|Down|Left|Right)|[abikuyzABIKUYZ/])$/u;

export function assertBrowserKey(key: string): string {
  const trimmed = key.trim();
  if (!PLAIN_KEY_RE.test(trimmed) && !SHORTCUT_KEY_RE.test(trimmed)) {
    throw new TypeError(
      `"${trimmed.slice(0, 40)}" is not a key Teyrin can press in a page. Use Enter, Tab, Escape, Space, Backspace, Delete, an arrow, Home, End, PageUp, PageDown, one character, or a shortcut such as Control+K. Copy and paste are not available.`,
    );
  }
  return trimmed;
}

export interface BrowserUrlPolicyOptionsV1 {
  /**
   * Whether direct loopback URLs (`localhost`, `127.0.0.1`, `[::1]`) are
   * allowed. Defaults to `true` when `allowedLoopbackOrigins` is omitted, or
   * `false` when `allowedLoopbackOrigins` is explicitly supplied.
   */
  readonly allowLoopback?: boolean;
  /**
   * Explicit origin allowlist for loopback test/dev targets (for example
   * `["http://127.0.0.1:54321"]`). Origins outside this list are blocked when
   * `allowLoopback` is `false` (or omitted alongside `allowedLoopbackOrigins`).
   */
  readonly allowedLoopbackOrigins?: readonly string[];
  /**
   * Origin of the page that initiated a navigation or redirect. A non-loopback
   * remote origin is never permitted to redirect or navigate into loopback
   * unless explicitly allowlisted via `allowedLoopbackOrigins`.
   */
  readonly initiatorOrigin?: string;
}

export interface BrowserReadOptionsV1 {
  /** Keep references from the last snapshot usable, for a read after a step. */
  readonly keepRefs?: boolean;
}

export interface BrowserSessionDriverV1 {
  goto(
    url: string,
    signal?: AbortSignal,
  ): Promise<{
    readonly url: string;
    readonly title: string;
    readonly text: string;
  }>;
  readPage(
    signal?: AbortSignal,
    options?: BrowserReadOptionsV1,
  ): Promise<BrowserPageSnapshotV1>;
  screenshot(signal?: AbortSignal): Promise<BrowserScreenshotResultV1>;
  click(
    selector: string,
    signal?: AbortSignal,
  ): Promise<{
    readonly url: string;
    readonly title: string;
    readonly clickedText?: string;
  }>;
  type(
    selector: string,
    text: string,
    options?: { readonly clear?: boolean },
    signal?: AbortSignal,
  ): Promise<{ readonly url: string; readonly title: string }>;
  submit(
    selector: string,
    signal?: AbortSignal,
  ): Promise<{ readonly url: string; readonly title: string }>;
  inspectElement?(
    selector: string,
    signal?: AbortSignal,
  ): Promise<BrowserElementMetadataV1 | undefined>;
  /** The remaining actions; a driver without them can still open and click. */
  perform?(
    action: BrowserActionV1,
    signal?: AbortSignal,
  ): Promise<BrowserActionResultV1>;
  tabs?(): Promise<readonly BrowserTabV1[]>;
  close(): Promise<void>;
}

export interface BrowserDriverV1 {
  launch(
    options: {
      /** Lets an approved download through; every other one is cancelled. */
      readonly allowDownloads?: boolean;
      readonly headless?: boolean;
      /**
       * A Teyrin-owned Chrome profile folder. When set, sign-ins and cookies
       * persist between sessions in that folder (never the owner's own Chrome
       * profile). When unset, every session starts from a throwaway profile.
       */
      readonly userDataDir?: string;
      readonly validateNavigationUrl?: (
        rawUrl: string,
        policyOverrides?: { readonly initiatorOrigin?: string },
      ) => UrlValidationResultV1;
    },
    signal?: AbortSignal,
  ): Promise<BrowserSessionDriverV1>;
}

export type UrlValidationResultV1 =
  | { readonly ok: true; readonly url: string; readonly isLocalhost: boolean }
  | { readonly ok: false; readonly reason: string };

export interface BrowserControlManagerOptionsV1 {
  readonly allowDownloads?: boolean;
  readonly allowLoopback?: boolean;
  readonly allowedLoopbackOrigins?: readonly string[];
  readonly closeTimeoutMs?: number;
  readonly driver?: BrowserDriverV1;
  /** Test seam for public browsing, which must never use the connected driver. */
  readonly publicDriver?: BrowserDriverV1;
  readonly headless?: boolean;
  readonly maxScreenshotBytes?: number;
  readonly onStateChange?: (state: BrowserControlStateV1) => void;
  /** Teyrin-owned profile folder that keeps sign-ins between sessions. */
  readonly userDataDir?: string;
}

export type BrowserExecutableKindV1 =
  "chrome" | "chromium" | "custom" | "edge" | "playwright-chromium";

export interface BrowserExecutableCandidateV1 {
  readonly browser: BrowserExecutableKindV1;
  readonly executablePath: string;
  readonly source: "env" | "playwright" | "system";
}

export interface BrowserExecutableDiscoveryOptionsV1 {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly existsSync?: (candidatePath: string) => boolean;
  readonly platform?: NodeJS.Platform;
  readonly playwrightExecutablePath?: string;
  readonly preferSystemBrowser?: boolean;
}

export interface BrowserExecutableResolutionV1 {
  readonly candidates: readonly BrowserExecutableCandidateV1[];
  readonly checkedPaths: readonly string[];
  readonly found?: BrowserExecutableCandidateV1;
}

const MAX_SELECTOR_LENGTH = 500;
const BLOCKED_METADATA_HOSTS = new Set([
  "metadata.google.internal",
  "metadata.goog",
  "metadata",
  "metadata.azure.com",
  "instance-data",
]);
const BLOCKED_CLICK_SCHEMES = new Set([
  "chrome:",
  "chrome-extension:",
  "data:",
  "devtools:",
  "edge:",
  "file:",
  "javascript:",
  "view-source:",
]);

/* ---------------------------------------------------------------------- */
/* Cross-platform browser executable discovery (win32 + darwin + linux)    */
/* ---------------------------------------------------------------------- */

export function getSystemBrowserExecutableCandidates(
  platform: NodeJS.Platform = process.platform,
  env: Readonly<Record<string, string | undefined>> = process.env,
): readonly BrowserExecutableCandidateV1[] {
  const candidates: BrowserExecutableCandidateV1[] = [];
  const seen = new Set<string>();
  const add = (
    browser: BrowserExecutableKindV1,
    executablePath: string,
  ): void => {
    const trimmed = executablePath.trim();
    if (!trimmed) return;
    const key = platform === "win32" ? trimmed.toLowerCase() : trimmed;
    if (seen.has(key)) return;
    seen.add(key);
    candidates.push({ browser, executablePath: trimmed, source: "system" });
  };

  if (platform === "darwin") {
    add(
      "chrome",
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    );
    add(
      "edge",
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    );
    add("chromium", "/Applications/Chromium.app/Contents/MacOS/Chromium");

    const home = env["HOME"]?.trim();
    if (home) {
      add(
        "chrome",
        posixPath.join(
          home,
          "Applications",
          "Google Chrome.app",
          "Contents",
          "MacOS",
          "Google Chrome",
        ),
      );
      add(
        "edge",
        posixPath.join(
          home,
          "Applications",
          "Microsoft Edge.app",
          "Contents",
          "MacOS",
          "Microsoft Edge",
        ),
      );
      add(
        "chromium",
        posixPath.join(
          home,
          "Applications",
          "Chromium.app",
          "Contents",
          "MacOS",
          "Chromium",
        ),
      );
    }
    return candidates;
  }

  if (platform === "win32") {
    const roots: string[] = [];
    const seenRoots = new Set<string>();
    const addRoot = (raw: string | undefined): void => {
      const trimmed = raw?.trim();
      if (!trimmed) return;
      const key = trimmed.toLowerCase();
      if (seenRoots.has(key)) return;
      seenRoots.add(key);
      roots.push(trimmed);
    };

    addRoot(env["PROGRAMFILES"]);
    addRoot(env["PROGRAMFILES(X86)"]);
    addRoot(env["LOCALAPPDATA"]);
    addRoot("C:\\Program Files");
    addRoot("C:\\Program Files (x86)");

    for (const root of roots) {
      add(
        "chrome",
        win32Path.join(root, "Google", "Chrome", "Application", "chrome.exe"),
      );
      add(
        "edge",
        win32Path.join(root, "Microsoft", "Edge", "Application", "msedge.exe"),
      );
      add(
        "chromium",
        win32Path.join(root, "Chromium", "Application", "chrome.exe"),
      );
    }
    return candidates;
  }

  // Linux / other POSIX fallback
  add("chrome", "/usr/bin/google-chrome");
  add("chrome", "/usr/bin/google-chrome-stable");
  add("chrome", "/opt/google/chrome/chrome");
  add("chromium", "/usr/bin/chromium");
  add("chromium", "/usr/bin/chromium-browser");
  add("edge", "/usr/bin/microsoft-edge");
  add("edge", "/opt/microsoft/msedge/msedge");
  add("chromium", "/snap/bin/chromium");
  return candidates;
}

/**
 * Ubuntu's Chromium is a snap, which sees neither hidden folders nor the
 * system's temporary one. It gets a folder it can use, for sign-ins and files.
 */
export function snapBrowserDirectory(
  executablePath: string | undefined,
  options: BrowserExecutableDiscoveryOptionsV1 = {},
): string | undefined {
  const snap = "/snap/bin/chromium";
  const home = (options.env ?? process.env)["HOME"]?.trim();
  const isSnap =
    executablePath === snap ||
    // Ubuntu's own command for it only starts the snap.
    (executablePath === "/usr/bin/chromium-browser" &&
      (options.existsSync ?? defaultExistsSync)(snap));
  return (options.platform ?? process.platform) === "linux" && home && isSnap
    ? posixPath.join(home, "snap", "chromium", "common", "teyrin")
    : undefined;
}

export function resolveBrowserExecutable(
  options: BrowserExecutableDiscoveryOptionsV1 = {},
): BrowserExecutableResolutionV1 {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const exists = options.existsSync ?? defaultExistsSync;
  const ordered: BrowserExecutableCandidateV1[] = [];
  const seen = new Set<string>();

  const pushUnique = (candidate: BrowserExecutableCandidateV1): void => {
    const trimmed = candidate.executablePath.trim();
    if (!trimmed) return;
    const key = platform === "win32" ? trimmed.toLowerCase() : trimmed;
    if (seen.has(key)) return;
    seen.add(key);
    ordered.push({ ...candidate, executablePath: trimmed });
  };

  const envOverride = env["TEYRIN_BROWSER_EXECUTABLE_PATH"]?.trim();
  if (envOverride) {
    pushUnique({
      browser: "custom",
      executablePath: envOverride,
      source: "env",
    });
  }

  const playwrightPath = options.playwrightExecutablePath?.trim();
  const playwrightCandidate: BrowserExecutableCandidateV1 | undefined =
    playwrightPath
      ? {
          browser: "playwright-chromium",
          executablePath: playwrightPath,
          source: "playwright",
        }
      : undefined;

  if (playwrightCandidate && !options.preferSystemBrowser) {
    pushUnique(playwrightCandidate);
  }

  for (const systemCandidate of getSystemBrowserExecutableCandidates(
    platform,
    env,
  )) {
    pushUnique(systemCandidate);
  }

  if (playwrightCandidate && options.preferSystemBrowser) {
    pushUnique(playwrightCandidate);
  }

  const checkedPaths: string[] = [];
  const foundCandidates: BrowserExecutableCandidateV1[] = [];

  for (const candidate of ordered) {
    checkedPaths.push(candidate.executablePath);
    try {
      if (exists(candidate.executablePath)) {
        foundCandidates.push(candidate);
      }
    } catch {
      // Treat unreadable candidate paths as missing.
    }
  }

  return {
    candidates: foundCandidates,
    checkedPaths,
    ...(foundCandidates[0] ? { found: foundCandidates[0] } : {}),
  };
}

export function formatMissingBrowserError(
  platform: NodeJS.Platform = process.platform,
  checkedPaths: readonly string[] = [],
  causeDetail?: string,
): string {
  const installHint =
    platform === "darwin"
      ? "Install Google Chrome, Microsoft Edge, or Chromium in /Applications, or run `npx playwright install chromium`."
      : platform === "win32"
        ? "Install Google Chrome or Microsoft Edge, or run `npx playwright install chromium`."
        : "Install Google Chrome, Chromium, or Microsoft Edge, or run `npx playwright install chromium`.";
  const checkedSummary =
    checkedPaths.length > 0
      ? ` Checked ${checkedPaths.length} standard browser location${checkedPaths.length === 1 ? "" : "s"}.`
      : "";
  const detail = causeDetail?.trim()
    ? ` (${causeDetail.trim().slice(0, 200)})`
    : "";
  return `No compatible Chromium browser was found for browser control. ${installHint}${checkedSummary}${detail}`;
}

/* ---------------------------------------------------------------------- */
/* URL safety validation                                                   */
/* ---------------------------------------------------------------------- */

function normalizeAllowedOrigins(
  origins: readonly string[] | undefined,
): ReadonlySet<string> | undefined {
  if (!origins) return undefined;
  const normalized = new Set<string>();
  for (const raw of origins) {
    try {
      const parsed = new URL(raw.trim());
      if (parsed.protocol === "http:" || parsed.protocol === "https:") {
        normalized.add(parsed.origin.toLowerCase());
      }
    } catch {
      // Ignore malformed entries.
    }
  }
  return normalized;
}

function parseOriginHost(rawOrigin: string | undefined):
  | {
      readonly isLoopback: boolean;
      readonly origin: string;
    }
  | undefined {
  if (!rawOrigin) return undefined;
  try {
    const parsed = new URL(rawOrigin);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return undefined;
    }
    const hostname = parsed.hostname.toLowerCase().replace(/\.+$/u, "");
    return {
      isLoopback: isLoopbackHostname(hostname),
      origin: parsed.origin.toLowerCase(),
    };
  } catch {
    return undefined;
  }
}

/**
 * Validates that a URL is safe for the controlled browser to visit.
 * Allows `https://` for public hosts, plus `http://localhost:*`,
 * `http://127.0.0.1:*`, and `http://[::1]:*` only when permitted by policy
 * (`allowLoopback` or explicit `allowedLoopbackOrigins`) and never via a
 * cross-origin redirect from a remote site. Strictly blocks `file://`,
 * `chrome://`, `javascript:`, `data:`, embedded credentials, `*.localhost`,
 * private RFC1918 networks, link-local, and cloud metadata endpoints.
 */
export function validateBrowserUrl(
  rawUrl: string,
  options: BrowserUrlPolicyOptionsV1 = {},
): UrlValidationResultV1 {
  const trimmed = typeof rawUrl === "string" ? rawUrl.trim() : "";
  if (!trimmed || trimmed.length > 4_096 || /\p{C}/u.test(trimmed)) {
    return { ok: false, reason: "The URL is empty or malformed." };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, reason: "The URL could not be parsed." };
  }

  const protocol = parsed.protocol.toLowerCase();
  if (protocol !== "https:" && protocol !== "http:") {
    return {
      ok: false,
      reason: `Blocked protocol "${protocol}". Only https:// and local http://localhost URLs are allowed.`,
    };
  }

  if (parsed.username || parsed.password) {
    return {
      ok: false,
      reason: "URLs with embedded credentials are not allowed.",
    };
  }

  const hostname = parsed.hostname.toLowerCase().replace(/\.+$/u, "");
  if (!hostname) {
    return { ok: false, reason: "The URL has no hostname." };
  }

  if (hostname.endsWith(".localhost")) {
    return {
      ok: false,
      reason: `Blocked loopback subdomain "${hostname}".`,
    };
  }

  const isLocalhost = isLoopbackHostname(hostname);
  const originLower = parsed.origin.toLowerCase();
  const explicitLoopbackAllowlist = normalizeAllowedOrigins(
    options.allowedLoopbackOrigins,
  );
  const isExplicitlyAllowlisted =
    explicitLoopbackAllowlist?.has(originLower) ?? false;

  if (isLocalhost) {
    const initiator = parseOriginHost(options.initiatorOrigin);
    if (initiator && !initiator.isLoopback && !isExplicitlyAllowlisted) {
      return {
        ok: false,
        reason: `Blocked cross-origin redirect from remote site to loopback address "${originLower}".`,
      };
    }

    const allowLoopback =
      options.allowLoopback ?? explicitLoopbackAllowlist === undefined;
    if (!allowLoopback && !isExplicitlyAllowlisted) {
      return {
        ok: false,
        reason: `Blocked loopback address "${originLower}". Loopback access requires an explicit allowlist.`,
      };
    }
  }

  if (protocol === "http:" && !isLocalhost) {
    return {
      ok: false,
      reason:
        "Plain http:// is only allowed for localhost or 127.0.0.1. Use https:// for remote sites.",
    };
  }

  if (!isLocalhost) {
    if (BLOCKED_METADATA_HOSTS.has(hostname)) {
      return {
        ok: false,
        reason: `Blocked cloud metadata host "${hostname}".`,
      };
    }
    const blockedIpReason = checkBlockedIpAddress(hostname);
    if (blockedIpReason) {
      return { ok: false, reason: blockedIpReason };
    }
  }

  return { isLocalhost, ok: true, url: parsed.toString() };
}

function isLoopbackHostname(hostname: string): boolean {
  return (
    hostname === "localhost" ||
    hostname === "127.0.0.1" ||
    hostname === "[::1]" ||
    hostname === "::1"
  );
}

function checkBlockedIpAddress(hostname: string): string | undefined {
  const bare =
    hostname.startsWith("[") && hostname.endsWith("]")
      ? hostname.slice(1, -1)
      : hostname;

  // IPv4-mapped IPv6 (e.g. ::ffff:169.254.169.254 or ::ffff:a9fe:a9fe)
  if (bare.startsWith("::ffff:")) {
    const mapped = bare.slice("::ffff:".length);
    const dotted = parseIpv4Octets(mapped) ?? parseHexIpv4(mapped);
    if (dotted) {
      return checkBlockedIpv4Octets(dotted, bare);
    }
    return `Blocked IPv4-mapped address "${bare}".`;
  }

  // Pure IPv6 private / link-local / unspecified / AWS metadata
  if (bare.includes(":")) {
    if (
      bare === "::" ||
      bare === "0:0:0:0:0:0:0:0" ||
      bare.startsWith("fc") ||
      bare.startsWith("fd") ||
      bare.startsWith("fe8") ||
      bare.startsWith("fe9") ||
      bare.startsWith("fea") ||
      bare.startsWith("feb")
    ) {
      return `Blocked private or link-local IPv6 address "${bare}".`;
    }
    return undefined;
  }

  const ipv4 = parseIpv4Octets(bare);
  if (ipv4) {
    return checkBlockedIpv4Octets(ipv4, bare);
  }
  return undefined;
}

function parseIpv4Octets(
  host: string,
): readonly [number, number, number, number] | undefined {
  const parts = host.split(".");
  if (parts.length !== 4) return undefined;
  const nums: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/u.test(part)) return undefined;
    const n = Number(part);
    if (n < 0 || n > 255) return undefined;
    nums.push(n);
  }
  return [nums[0]!, nums[1]!, nums[2]!, nums[3]!];
}

function parseHexIpv4(
  host: string,
): readonly [number, number, number, number] | undefined {
  const match = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/iu.exec(host);
  if (!match) return undefined;
  const hi = Number.parseInt(match[1]!, 16);
  const lo = Number.parseInt(match[2]!, 16);
  return [(hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff];
}

function checkBlockedIpv4Octets(
  octets: readonly [number, number, number, number],
  displayHost: string,
): string | undefined {
  const [a, b] = octets;
  if (a === 169 && b === 254) {
    return `Blocked link-local / cloud metadata IP "${displayHost}".`;
  }
  if (a === 10) {
    return `Blocked private network IP "${displayHost}".`;
  }
  if (a === 192 && b === 168) {
    return `Blocked private network IP "${displayHost}".`;
  }
  if (a === 172 && b >= 16 && b <= 31) {
    return `Blocked private network IP "${displayHost}".`;
  }
  if (a === 100 && b >= 64 && b <= 127) {
    return `Blocked shared/CGNAT IP "${displayHost}".`;
  }
  if (a === 0 || a === 127) {
    return `Blocked non-routable IP "${displayHost}".`;
  }
  return undefined;
}

export function assertSafeSelector(selector: string): string {
  if (
    typeof selector !== "string" ||
    !selector.trim() ||
    selector.length > MAX_SELECTOR_LENGTH ||
    /\p{C}/u.test(selector)
  ) {
    throw new TypeError("Browser CSS selector is invalid.");
  }
  return selector.trim();
}

function validateScreenshotBuffer(
  png: Buffer,
  maxBytes: number,
): string | undefined {
  if (!Buffer.isBuffer(png) || png.byteLength < PNG_SIGNATURE.byteLength) {
    return "Browser screenshot returned an empty or invalid PNG buffer.";
  }
  if (png.byteLength > maxBytes) {
    return `Browser screenshot exceeded the ${maxBytes}-byte safety limit (${png.byteLength} bytes).`;
  }
  if (!png.subarray(0, PNG_SIGNATURE.byteLength).equals(PNG_SIGNATURE)) {
    return "Browser screenshot bytes do not have a valid PNG signature.";
  }
  return undefined;
}

/* ---------------------------------------------------------------------- */
/* BrowserControlManager                                                   */
/* ---------------------------------------------------------------------- */

export class BrowserStoppedError extends Error {
  public constructor(reason?: string) {
    super(
      reason
        ? `Browser session stopped: ${reason}`
        : "Browser session was stopped.",
    );
    this.name = "BrowserStoppedError";
  }
}

export class UnsafeNavigationError extends Error {
  public constructor(
    public readonly stopReason: string,
    message: string,
  ) {
    super(message);
    this.name = "UnsafeNavigationError";
  }
}

/** A driver's page tried to reach an address it may not. Ends the session. */
export class BlockedNavigationError extends UnsafeNavigationError {
  public constructor(url: string, reason: string) {
    super(
      `Blocked redirect to ${url}`,
      `Blocked redirect to unsafe destination (${url}): ${reason}`,
    );
    this.name = "BlockedNavigationError";
  }
}

export class BrowserControlManager {
  readonly #allowDownloads: boolean;
  readonly #closeTimeoutMs: number;
  readonly #driver: BrowserDriverV1;
  readonly #publicDriver: BrowserDriverV1;
  #publicSession = false;
  readonly #ephemeralBuffers = new Set<Buffer>();
  readonly #headless: boolean;
  readonly #userDataDir: string | undefined;
  readonly #listeners = new Set<(state: BrowserControlStateV1) => void>();
  readonly #maxScreenshotBytes: number;
  readonly #urlPolicy: BrowserUrlPolicyOptionsV1;
  #currentOrigin: string | undefined;
  #session: BrowserSessionDriverV1 | undefined;
  #sessionAbort: AbortController | undefined;
  #state: BrowserControlStateV1 = { active: false };

  public constructor(options: BrowserControlManagerOptionsV1 = {}) {
    this.#driver = options.driver ?? createPlaywrightBrowserDriver();
    this.#publicDriver =
      options.publicDriver ?? createPlaywrightBrowserDriver();
    this.#allowDownloads = options.allowDownloads === true;
    this.#headless = options.headless ?? true;
    this.#userDataDir = options.userDataDir;
    this.#closeTimeoutMs = Math.max(
      50,
      options.closeTimeoutMs ?? DEFAULT_CLOSE_TIMEOUT_MS,
    );
    this.#maxScreenshotBytes = Math.max(
      1_024,
      options.maxScreenshotBytes ?? MAX_BROWSER_SCREENSHOT_BYTES,
    );
    this.#urlPolicy = {
      ...(options.allowLoopback !== undefined
        ? { allowLoopback: options.allowLoopback }
        : {}),
      ...(options.allowedLoopbackOrigins !== undefined
        ? { allowedLoopbackOrigins: [...options.allowedLoopbackOrigins] }
        : {}),
    };
    if (options.onStateChange) {
      this.#listeners.add(options.onStateChange);
    }
  }

  public getState(): BrowserControlStateV1 {
    return this.#state;
  }

  public get publicSession(): boolean {
    return this.#publicSession;
  }

  public getEphemeralBufferCount(): number {
    return this.#ephemeralBuffers.size;
  }

  public subscribe(
    listener: (state: BrowserControlStateV1) => void,
  ): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  public async open(
    rawUrl: string,
    signal?: AbortSignal,
    publicOnly = false,
  ): Promise<{
    readonly url: string;
    readonly title: string;
    readonly text: string;
    readonly isLocalhost: boolean;
  }> {
    const validated = this.#validateUrl(rawUrl);
    if (!validated.ok) {
      throw new Error(validated.reason);
    }
    const requestedOrigin = safeOrigin(validated.url);

    return this.#runAction("Opening page…", signal, async (actionSignal) => {
      const session = await this.#ensureSession(actionSignal, publicOnly);
      // Set the requested origin before goto so remote-to-loopback redirects
      // during navigation are intercepted immediately.
      this.#currentOrigin = requestedOrigin;
      const result = await session.goto(validated.url, actionSignal);
      const finalCheck = this.#validateUrl(result.url, requestedOrigin);
      if (!finalCheck.ok) {
        throw new UnsafeNavigationError(
          `Blocked redirect to ${result.url}`,
          `Blocked redirect to unsafe destination: ${finalCheck.reason}`,
        );
      }
      this.#currentOrigin = safeOrigin(result.url);
      this.#updateState({
        active: true,
        lastAction: `Opened ${result.url}`,
        title: result.title,
        url: result.url,
      });
      return {
        isLocalhost: finalCheck.isLocalhost,
        text: result.text,
        title: result.title,
        url: result.url,
      };
    });
  }

  public async readPage(
    signal?: AbortSignal,
    options?: BrowserReadOptionsV1,
  ): Promise<BrowserPageSnapshotV1> {
    return this.#runAction("Reading page…", signal, async (actionSignal) => {
      const session = this.#requireActiveSession();
      const snapshot = await session.readPage(actionSignal, options);
      const check = this.#validateUrl(snapshot.url, this.#currentOrigin);
      if (!check.ok) {
        throw new UnsafeNavigationError(
          `Blocked unsafe page URL ${snapshot.url}`,
          `Blocked unsafe browser destination: ${check.reason}`,
        );
      }
      this.#currentOrigin = safeOrigin(snapshot.url);
      this.#updateState({
        active: true,
        lastAction: "Read page",
        title: snapshot.title,
        url: snapshot.url,
      });
      return snapshot;
    });
  }

  public async screenshot(
    signal?: AbortSignal,
  ): Promise<BrowserScreenshotResultV1> {
    return this.#runAction(
      "Capturing screenshot…",
      signal,
      async (actionSignal) => {
        const session = this.#requireActiveSession();
        const shot = await session.screenshot(actionSignal);
        if (actionSignal.aborted) {
          zeroBuffer(shot.png);
          throw toAbortError(actionSignal.reason);
        }
        const check = this.#validateUrl(shot.url, this.#currentOrigin);
        if (!check.ok) {
          zeroBuffer(shot.png);
          throw new UnsafeNavigationError(
            `Blocked unsafe page URL ${shot.url}`,
            `Blocked unsafe browser destination: ${check.reason}`,
          );
        }
        const bufferError = validateScreenshotBuffer(
          shot.png,
          this.#maxScreenshotBytes,
        );
        if (bufferError) {
          zeroBuffer(shot.png);
          throw new Error(bufferError);
        }
        // Track ephemeral screenshot buffer so stopAll() can wipe it cleanly.
        this.#ephemeralBuffers.add(shot.png);
        this.#currentOrigin = safeOrigin(shot.url);
        this.#updateState({
          active: true,
          lastAction: "Captured screenshot",
          title: shot.title,
          url: shot.url,
        });
        return shot;
      },
    );
  }

  public async inspectElement(
    selector: string,
    signal?: AbortSignal,
  ): Promise<BrowserElementMetadataV1 | undefined> {
    const safeSelector = assertSafeSelector(selector);
    const session = this.#requireActiveSession();
    if (!session.inspectElement) return undefined;
    return this.#runAction(
      "Inspecting element…",
      signal,
      async (actionSignal) =>
        session.inspectElement!(safeSelector, actionSignal),
    );
  }

  public async click(
    selector: string,
    signal?: AbortSignal,
  ): Promise<{
    readonly url: string;
    readonly title: string;
    readonly clickedText?: string;
  }> {
    const safeSelector = assertSafeSelector(selector);
    return this.#runAction(
      `Clicking ${safeSelector}`,
      signal,
      async (actionSignal) => {
        const session = this.#requireActiveSession();
        const originBeforeClick = this.#currentOrigin;
        if (session.inspectElement) {
          const meta = await session
            .inspectElement(safeSelector, actionSignal)
            .catch(() => undefined);
          const blockedHrefReason = checkUnsafeElementHref(meta?.href);
          if (blockedHrefReason) {
            throw new Error(blockedHrefReason);
          }
        }
        const result = await session.click(safeSelector, actionSignal);
        const check = this.#validateUrl(result.url, originBeforeClick);
        if (!check.ok) {
          throw new UnsafeNavigationError(
            `Blocked navigation to ${result.url}`,
            `Blocked navigation to unsafe destination: ${check.reason}`,
          );
        }
        this.#currentOrigin = safeOrigin(result.url);
        this.#updateState({
          active: true,
          lastAction: `Clicked ${safeSelector}`,
          title: result.title,
          url: result.url,
        });
        return result;
      },
    );
  }

  public async type(
    selector: string,
    text: string,
    options?: { readonly clear?: boolean },
    signal?: AbortSignal,
  ): Promise<{ readonly url: string; readonly title: string }> {
    const safeSelector = assertSafeSelector(selector);
    return this.#runAction(
      `Typing into ${safeSelector}`,
      signal,
      async (actionSignal) => {
        const session = this.#requireActiveSession();
        const originBeforeType = this.#currentOrigin;
        const result = await session.type(
          safeSelector,
          text,
          options,
          actionSignal,
        );
        const check = this.#validateUrl(result.url, originBeforeType);
        if (!check.ok) {
          throw new UnsafeNavigationError(
            `Blocked unsafe page URL ${result.url}`,
            `Blocked unsafe browser destination: ${check.reason}`,
          );
        }
        this.#currentOrigin = safeOrigin(result.url);
        this.#updateState({
          active: true,
          lastAction: `Typed into ${safeSelector}`,
          title: result.title,
          url: result.url,
        });
        return result;
      },
    );
  }

  public async submit(
    selector: string,
    signal?: AbortSignal,
  ): Promise<{ readonly url: string; readonly title: string }> {
    const safeSelector = assertSafeSelector(selector);
    return this.#runAction(
      `Submitting ${safeSelector}`,
      signal,
      async (actionSignal) => {
        const session = this.#requireActiveSession();
        const originBeforeSubmit = this.#currentOrigin;
        const result = await session.submit(safeSelector, actionSignal);
        const check = this.#validateUrl(result.url, originBeforeSubmit);
        if (!check.ok) {
          throw new UnsafeNavigationError(
            `Blocked form navigation to ${result.url}`,
            `Blocked form navigation to unsafe destination: ${check.reason}`,
          );
        }
        this.#currentOrigin = safeOrigin(result.url);
        this.#updateState({
          active: true,
          lastAction: `Submitted ${safeSelector}`,
          title: result.title,
          url: result.url,
        });
        return result;
      },
    );
  }

  /** Every other page action, held to the same address rules as a click. */
  public async perform(
    action: BrowserActionV1,
    signal?: AbortSignal,
    publicOnly = false,
  ): Promise<BrowserActionResultV1> {
    const safe = checkedBrowserAction(action);
    if (safe.kind === "tab_new") {
      const target = this.#validateUrl(safe.url);
      if (!target.ok) throw new Error(target.reason);
    }
    const label = describeBrowserAction(safe);
    return this.#runAction(label, signal, async (actionSignal) => {
      const session = this.#requireActiveSession();
      if (publicOnly && !this.#publicSession) {
        throw new Error("Open a public browser session first.");
      }
      if (!session.perform) {
        throw new Error("This browser does not support that action.");
      }
      const originBefore = this.#currentOrigin;
      const result = await session.perform(safe, actionSignal);
      // Another tab has its own history, so the page being left did not
      // bring the browser to its address.
      const check = this.#validateUrl(
        result.url,
        safe.kind.startsWith("tab_") ? undefined : originBefore,
      );
      if (!check.ok) {
        throw new UnsafeNavigationError(
          `Blocked navigation to ${result.url}`,
          `Blocked navigation to unsafe destination: ${check.reason}`,
        );
      }
      this.#currentOrigin = safeOrigin(result.url);
      this.#updateState({
        active: true,
        lastAction: label,
        title: result.title,
        url: result.url,
      });
      return result;
    });
  }

  public async tabs(): Promise<readonly BrowserTabV1[]> {
    return (await this.#requireActiveSession().tabs?.()) ?? [];
  }

  public async close(reason = "Closed by agent"): Promise<void> {
    await this.stopAll(reason);
  }

  /**
   * Rule 6 instant kill-switch: immediately emits inactive state, clears
   * ephemeral screenshot buffers, aborts every in-flight action, and
   * forcefully tears down the browser context within a bounded timeout.
   */
  public async stopAll(reason = "Stopped by owner"): Promise<void> {
    const abortController = this.#sessionAbort;
    const session = this.#session;
    this.#sessionAbort = undefined;
    this.#session = undefined;
    this.#publicSession = false;
    this.#currentOrigin = undefined;

    this.#clearEphemeralBuffers();

    // Emit inactive state immediately before awaiting teardown so the UI Stop
    // button and global hotkey never appear stuck if a page hangs on close.
    this.#updateState({
      active: false,
      lastAction: "Stopped",
      stoppedReason: reason,
    });

    if (abortController && !abortController.signal.aborted) {
      abortController.abort(new BrowserStoppedError(reason));
    }

    if (session) {
      try {
        await withBoundedTimeout(
          session.close(),
          this.#closeTimeoutMs,
          undefined,
        );
      } catch {
        // Best-effort cleanup on kill-switch; never leave state stuck active.
      }
    }
  }

  #clearEphemeralBuffers(): void {
    for (const buf of this.#ephemeralBuffers) {
      zeroBuffer(buf);
    }
    this.#ephemeralBuffers.clear();
  }

  #validateUrl(
    rawUrl: string,
    initiatorOrigin?: string,
  ): UrlValidationResultV1 {
    return validateBrowserUrl(rawUrl, {
      ...this.#urlPolicy,
      ...(initiatorOrigin ? { initiatorOrigin } : {}),
    });
  }

  async #ensureSession(
    signal: AbortSignal,
    publicOnly: boolean,
  ): Promise<BrowserSessionDriverV1> {
    if (this.#session) {
      if (publicOnly !== this.#publicSession) {
        throw new Error(
          "Stop the current browser session before switching between public browsing and the configured browser.",
        );
      }
      return this.#session;
    }
    if (signal.aborted) {
      throw toAbortError(signal.reason);
    }
    const driver = publicOnly ? this.#publicDriver : this.#driver;
    const launched = await driver.launch(
      {
        ...(this.#allowDownloads ? { allowDownloads: true } : {}),
        headless: this.#headless,
        ...(!publicOnly && this.#userDataDir
          ? { userDataDir: this.#userDataDir }
          : {}),
        validateNavigationUrl: (rawUrl, overrides) =>
          this.#validateUrl(
            rawUrl,
            overrides?.initiatorOrigin ?? this.#currentOrigin,
          ),
      },
      signal,
    );
    if (signal.aborted || this.#session) {
      await withBoundedTimeout(
        launched.close().catch(() => undefined),
        this.#closeTimeoutMs,
        undefined,
      );
      if (signal.aborted) throw toAbortError(signal.reason);
      throw new Error("Another browser session opened first. Retry this page.");
    }
    this.#publicSession = publicOnly;
    this.#session = launched;
    this.#updateState({
      active: true,
      lastAction: "Started isolated browser session",
    });
    return launched;
  }

  #requireActiveSession(): BrowserSessionDriverV1 {
    if (!this.#session) {
      throw new Error(
        "No active browser session. Call browser.open with a URL first.",
      );
    }
    return this.#session;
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
        lastAction: actionLabel,
      });
    }

    try {
      const result = await raceWithAbort(fn(linked.signal), linked.signal);
      return result;
    } catch (error) {
      if (error instanceof UnsafeNavigationError) {
        await this.stopAll(error.stopReason);
        throw new Error(error.message, { cause: error });
      }
      throw error;
    } finally {
      sessionController.signal.removeEventListener("abort", onSessionAbort);
      callerSignal?.removeEventListener("abort", onCallerAbort);
    }
  }

  #updateState(next: BrowserControlStateV1): void {
    this.#state = next;
    for (const listener of this.#listeners) {
      try {
        listener(next);
      } catch {
        // State listeners must never break browser lifecycle.
      }
    }
  }
}

function checkedBrowserAction(action: BrowserActionV1): BrowserActionV1 {
  const selector = "selector" in action ? action.selector : undefined;
  if (selector !== undefined) assertSafeSelector(selector);
  switch (action.kind) {
    case "press":
      return { ...action, key: assertBrowserKey(action.key) };
    case "scroll":
      return { ...action, pages: Math.min(10, Math.max(0.1, action.pages)) };
    case "wait":
      return { ...action, seconds: Math.min(30, Math.max(0, action.seconds)) };
    default:
      return action;
  }
}

function describeBrowserAction(action: BrowserActionV1): string {
  switch (action.kind) {
    case "download":
      return "Downloading a file";
    case "history":
      return action.direction === "reload"
        ? "Reloading the page"
        : `Going ${action.direction}`;
    case "hover":
      return "Pointing at a control";
    case "press":
      return `Pressing ${action.key}`;
    case "scroll":
      return `Scrolling ${action.direction}`;
    case "tab_close":
      return "Closing a tab";
    case "tab_new":
      return "Opening a tab";
    case "tab_select":
      return "Switching tab";
    case "upload":
      return "Choosing a file to upload";
    case "wait":
      return "Waiting for the page";
  }
}

/** A name safe to save under, with nothing that could leave the folder. */
export function safeDownloadName(suggested: string): string {
  const base = suggested.split(/[\\/]/u).at(-1) ?? "";
  const clean = base
    .replace(/[\p{C}<>:"|?*]/gu, "")
    .replace(/^\.+/u, "")
    .trim()
    .slice(-120);
  return clean || "download";
}

/** A path in `directory` that does not overwrite anything already there. */
export function freeDownloadPath(
  directory: string,
  suggested: string,
  exists: (path: string) => boolean = defaultExistsSync,
): string {
  const name = safeDownloadName(suggested);
  const { ext, name: stem } = parsePath(name);
  let candidate = joinPath(directory, name);
  for (let copy = 1; exists(candidate); copy += 1) {
    candidate = joinPath(directory, `${stem} (${copy})${ext}`);
  }
  return candidate;
}

export interface PageSettleProbeV1 {
  /** Requests the page started since the action and has not finished. */
  readonly busy: () => boolean;
  /** A page load that has begun but not arrived. */
  readonly navigating: () => boolean;
  /** Waits for the page to stop changing. */
  readonly quiet: () => Promise<unknown>;
}

const SETTLE_CAP_MS = 1_500;
const NAVIGATION_CAP_MS = 10_000;

/**
 * Waits for what an action set off, and no longer: a page load, the requests
 * a single-page app makes, then the redraw. A page that does nothing costs
 * one short quiet check.
 */
export async function settlePage(probe: PageSettleProbeV1): Promise<void> {
  const started = Date.now();
  await probe.quiet();
  for (;;) {
    const elapsed = Date.now() - started;
    if (probe.navigating()) {
      if (elapsed > NAVIGATION_CAP_MS) return;
      await delayMs(25);
      continue;
    }
    if (!probe.busy() || elapsed > SETTLE_CAP_MS) break;
    await delayMs(25);
  }
  if (Date.now() - started > 150) await probe.quiet();
}

/* ---------------------------------------------------------------------- */
/* Dynamic Playwright driver (isolated incognito context)                  */
/* ---------------------------------------------------------------------- */

export interface PlaywrightLikeDialog {
  type?(): string;
  message?(): string;
  accept?(promptText?: string): Promise<void>;
  dismiss?(): Promise<void>;
}

export interface PlaywrightLikeDownload {
  cancel?(): Promise<void>;
  failure?(): Promise<string | null>;
  saveAs?(path: string): Promise<void>;
  suggestedFilename?(): string;
  url?(): string;
}

interface PlaywrightLikeRequest {
  isNavigationRequest?(): boolean;
  resourceType?(): string;
}

export interface PlaywrightLikeFrame {
  url?(): string;
  evaluate<T>(
    fn: string | ((...args: unknown[]) => T),
    arg?: unknown,
  ): Promise<T>;
  click(selector: string, options?: { timeout?: number }): Promise<void>;
  fill(
    selector: string,
    value: string,
    options?: { timeout?: number },
  ): Promise<void>;
  type(
    selector: string,
    value: string,
    options?: { timeout?: number },
  ): Promise<void>;
  selectOption(
    selector: string,
    values: { value: string },
    options?: { timeout?: number },
  ): Promise<string[]>;
  hover?(selector: string, options?: { timeout?: number }): Promise<void>;
  setInputFiles?(
    selector: string,
    files: string[],
    options?: { timeout?: number },
  ): Promise<void>;
  parentFrame?(): unknown;
}

export interface PlaywrightLikePage extends PlaywrightLikeFrame {
  goto(
    url: string,
    options?: { waitUntil?: string; timeout?: number },
  ): Promise<unknown>;
  title(): Promise<string>;
  url(): string;
  bringToFront?(): Promise<void>;
  goBack?(options?: { waitUntil?: string; timeout?: number }): Promise<unknown>;
  goForward?(options?: {
    waitUntil?: string;
    timeout?: number;
  }): Promise<unknown>;
  reload?(options?: { waitUntil?: string; timeout?: number }): Promise<unknown>;
  readonly keyboard?: { press(key: string): Promise<void> };
  frames?(): readonly PlaywrightLikeFrame[];
  screenshot(options?: { type?: "png"; fullPage?: boolean }): Promise<Buffer>;
  press(
    selector: string,
    key: string,
    options?: { timeout?: number },
  ): Promise<void>;
  viewportSize(): { width: number; height: number } | null;
  waitForLoadState?(
    state?: "domcontentloaded" | "load" | "networkidle",
    options?: { timeout?: number },
  ): Promise<void>;
  close?(options?: { runBeforeUnload?: boolean }): Promise<void>;
  on?(
    event: "dialog",
    listener: (dialog: PlaywrightLikeDialog) => void,
  ): unknown;
  on?(
    event: "download",
    listener: (download: PlaywrightLikeDownload) => void,
  ): unknown;
  on?(
    event: "popup",
    listener: (popup: { close?(): Promise<void> }) => void,
  ): unknown;
  on?(
    event: "framenavigated",
    listener: (frame: { parentFrame?(): unknown; url?(): string }) => void,
  ): unknown;
  on?(event: string, listener: (...args: unknown[]) => void): unknown;
}

export interface PlaywrightLikeResponse {
  status(): number;
  headers(): Record<string, string>;
}

export interface PlaywrightLikeContext {
  route(
    url: string,
    handler: (route: {
      request(): {
        url(): string;
        isNavigationRequest(): boolean;
        frame?(): { page?(): unknown; parentFrame?(): unknown };
      };
      abort(errorCode?: string): Promise<void>;
      continue(): Promise<void>;
      fetch?(options?: {
        maxRedirects?: number;
      }): Promise<PlaywrightLikeResponse>;
      fulfill?(options: { response: PlaywrightLikeResponse }): Promise<void>;
    }) => Promise<void>,
  ): Promise<void>;
  newPage(): Promise<PlaywrightLikePage>;
  pages?(): PlaywrightLikePage[];
  close(): Promise<void>;
}

export interface PlaywrightLikeBrowser {
  newContext(options?: Record<string, unknown>): Promise<PlaywrightLikeContext>;
  close(): Promise<void>;
  process?(): {
    kill?(signal?: NodeJS.Signals | number): boolean;
  } | null;
}

export interface PlaywrightLikeModule {
  chromium?: {
    executablePath?(): string;
    launch(options?: Record<string, unknown>): Promise<PlaywrightLikeBrowser>;
    launchPersistentContext?(
      userDataDir: string,
      options?: Record<string, unknown>,
    ): Promise<PlaywrightLikeContext>;
  };
}

export interface PlaywrightBrowserDriverOptionsV1 {
  readonly closeStepTimeoutMs?: number;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly existsSync?: (candidatePath: string) => boolean;
  readonly loadPlaywright?: () => Promise<PlaywrightLikeModule>;
  readonly onDialogDismissed?: (info: {
    readonly message: string;
    readonly type: string;
  }) => void;
  readonly platform?: NodeJS.Platform;
}

interface DriverTab {
  /** Background requests under way, so an answer is waited for. */
  readonly inFlight: Set<unknown>;
  /** Page loads that have started but not arrived. */
  readonly loading: Set<unknown>;
  navigations: number;
  nextRef: number;
  origin: string | undefined;
  readonly page: PlaywrightLikePage;
  snapshotNavigations: number;
  snapshotNonce?: string | undefined;
}

export function createPlaywrightBrowserDriver(
  driverOptions: PlaywrightBrowserDriverOptionsV1 = {},
): BrowserDriverV1 {
  const platform = driverOptions.platform ?? process.platform;
  const env = driverOptions.env ?? process.env;
  const existsSync = driverOptions.existsSync ?? defaultExistsSync;
  const closeStepTimeoutMs = Math.max(
    50,
    driverOptions.closeStepTimeoutMs ?? 1_000,
  );
  const loadModule = driverOptions.loadPlaywright ?? loadPlaywrightModule;

  return {
    async launch(options, signal) {
      const pw = await loadModule();
      if (!pw.chromium) {
        throw new Error(formatMissingBrowserError(platform));
      }
      if (signal?.aborted) throw toAbortError(signal.reason);

      let playwrightBundledPath: string | undefined;
      try {
        playwrightBundledPath = pw.chromium.executablePath?.();
      } catch {
        playwrightBundledPath = undefined;
      }

      const resolution = resolveBrowserExecutable({
        env,
        existsSync,
        platform,
        ...(playwrightBundledPath
          ? { playwrightExecutablePath: playwrightBundledPath }
          : {}),
      });

      let browser: PlaywrightLikeBrowser | undefined;
      let persistentContext: PlaywrightLikeContext | undefined;
      let lastLaunchError: unknown;
      // No cookies or storage beyond the Teyrin-owned profile, no unsolicited
      // downloads, no granted permissions and no service workers.
      const contextOptions: Record<string, unknown> = {
        acceptDownloads: options.allowDownloads === true,
        ignoreHTTPSErrors: false,
        permissions: [],
        serviceWorkers: "block",
        // A visible window sizes the page to the window; headless uses a
        // fixed desktop viewport.
        viewport:
          options.headless === false ? null : { height: 800, width: 1280 },
      };
      const launchPersistent =
        options.userDataDir && pw.chromium.launchPersistentContext
          ? pw.chromium.launchPersistentContext.bind(pw.chromium)
          : undefined;

      // Try each discovered executable in priority order (env override ->
      // Playwright bundled Chromium -> installed Chrome / Edge / Chromium).
      const attempts: ReadonlyArray<BrowserExecutableCandidateV1 | undefined> =
        resolution.candidates.length > 0 ? resolution.candidates : [undefined];

      for (const candidate of attempts) {
        if (signal?.aborted) throw toAbortError(signal.reason);
        const snapDirectory = snapBrowserDirectory(candidate?.executablePath, {
          env,
          existsSync,
          platform,
        });
        const launchArgs: Record<string, unknown> = {
          // Playwright leaves this off unless asked, and these are pages from
          // anywhere: a page must stay inside the browser's own sandbox.
          chromiumSandbox: true,
          headless: options.headless ?? true,
          timeout: 20_000,
          ...(candidate && candidate.source !== "playwright"
            ? { executablePath: candidate.executablePath }
            : {}),
          ...(snapDirectory
            ? { downloadsPath: posixPath.join(snapDirectory, "downloads") }
            : {}),
        };
        if (launchPersistent && options.userDataDir) {
          try {
            persistentContext = await launchPersistent(
              snapDirectory
                ? posixPath.join(snapDirectory, "browser-profile")
                : options.userDataDir,
              {
                ...launchArgs,
                ...contextOptions,
              },
            );
            break;
          } catch (error) {
            // The profile may be locked by a stuck Chrome; fall back to a
            // throwaway profile rather than failing the task.
            lastLaunchError = error;
          }
        }
        try {
          browser = await pw.chromium.launch(launchArgs);
          break;
        } catch (error) {
          lastLaunchError = error;
        }
      }

      const closeBrowser = async (): Promise<void> => {
        if (browser) await browser.close();
        else await persistentContext?.close();
      };

      if (!browser && !persistentContext) {
        const detail =
          lastLaunchError instanceof Error
            ? lastLaunchError.message
            : String(lastLaunchError ?? "");
        throw new Error(
          formatMissingBrowserError(platform, resolution.checkedPaths, detail),
          ...(lastLaunchError ? [{ cause: lastLaunchError }] : []),
        );
      }

      // Rule 1: either the Teyrin-owned persistent profile or a fresh
      // incognito-like context; never the owner's own browser profile.
      let context: PlaywrightLikeContext;
      try {
        context =
          persistentContext ??
          (await (browser as PlaywrightLikeBrowser).newContext(contextOptions));

        const validator = options.validateNavigationUrl ?? validateBrowserUrl;
        const tabs: DriverTab[] = [];
        let tab: DriverTab;
        /** Set while the owner's approved click may start a download. */
        let awaitedDownload:
          ((download: PlaywrightLikeDownload) => void) | undefined;
        /** Set while Teyrin's own click may open a tab. */
        let expectingTab = false;
        let lastBlockedNavigation:
          { readonly reason: string; readonly url: string } | undefined;

        const tabForRequest = (req: {
          frame?(): { page?(): unknown };
        }): DriverTab | undefined => {
          try {
            const owner = req.frame?.().page?.();
            return tabs.find((entry) => entry.page === owner) ?? tab;
          } catch {
            // The first request of a new tab has no frame yet; it came from
            // the tab in use.
            return tab;
          }
        };

        await context.route("**/*", async (route) => {
          const req = route.request();
          const reqUrl = req.url();
          const from = tabForRequest(req);
          const currentOrigin = from?.origin;
          if (req.isNavigationRequest()) {
            const check = validator(reqUrl, {
              ...(currentOrigin ? { initiatorOrigin: currentOrigin } : {}),
            });
            if (!check.ok) {
              lastBlockedNavigation = { reason: check.reason, url: reqUrl };
              await route.abort("blockedbyclient");
              return;
            }
            // Intercept HTTP 3xx redirects before Chromium opens any socket to
            // the redirect target (Playwright route.continue() otherwise follows
            // server-side redirects without re-invoking context.route).
            if (
              typeof route.fetch === "function" &&
              typeof route.fulfill === "function"
            ) {
              try {
                const response = await route.fetch({ maxRedirects: 0 });
                const status = response.status();
                if (status >= 300 && status < 400) {
                  const headers = response.headers();
                  const location = headers["location"];
                  if (location) {
                    let resolvedTarget = location;
                    try {
                      resolvedTarget = new URL(location, reqUrl).toString();
                    } catch {
                      resolvedTarget = location;
                    }
                    const redirectInitiator =
                      currentOrigin ?? safeOrigin(reqUrl);
                    const redirectCheck = validator(resolvedTarget, {
                      ...(redirectInitiator
                        ? { initiatorOrigin: redirectInitiator }
                        : {}),
                    });
                    if (!redirectCheck.ok) {
                      lastBlockedNavigation = {
                        reason: redirectCheck.reason,
                        url: resolvedTarget,
                      };
                      await route.abort("blockedbyclient");
                      return;
                    }
                  }
                }
                await route.fulfill({ response });
                return;
              } catch {
                await route.abort("failed").catch(() => undefined);
                return;
              }
            }
            await route.continue();
            return;
          }

          // Block SSRF subresources (private IPs, cloud metadata, file:, or
          // remote-to-loopback fetches), while permitting inline data:/blob:.
          const lower = reqUrl.toLowerCase();
          if (!lower.startsWith("data:") && !lower.startsWith("blob:")) {
            const subCheck = validator(reqUrl, {
              ...(currentOrigin ? { initiatorOrigin: currentOrigin } : {}),
            });
            if (!subCheck.ok) {
              await route.abort("blockedbyclient");
              return;
            }
          }
          await route.continue();
        });

        const adopt = (
          page: PlaywrightLikePage,
          origin?: string,
        ): DriverTab => {
          const entry: DriverTab = {
            inFlight: new Set(),
            loading: new Set(),
            navigations: 0,
            nextRef: 1,
            origin,
            page,
            snapshotNavigations: -1,
          };
          tabs.push(entry);

          // Auto-dismiss unexpected JS alert/confirm/prompt dialogs so they
          // never hang the controlled browser; accept beforeunload so closing
          // is never trapped by a hostile page.
          page.on?.("dialog", (dialog) => {
            const dialogType = dialog.type?.() ?? "alert";
            const dialogMessage = (dialog.message?.() ?? "").slice(0, 200);
            driverOptions.onDialogDismissed?.({
              message: dialogMessage,
              type: dialogType,
            });
            if (dialogType === "beforeunload") {
              void dialog.accept?.().catch(() => undefined);
            } else {
              void dialog.dismiss?.().catch(() => undefined);
            }
          });

          // A download only goes ahead when the owner has just approved it.
          page.on?.("download", (download) => {
            if (awaitedDownload) awaitedDownload(download);
            else void download.cancel?.().catch(() => undefined);
          });
          // A tab only stays when Teyrin's own click opened it. Every address
          // it loads passes the same checks as the first tab's.
          page.on?.("popup", (popup) => {
            const next = popup as Partial<PlaywrightLikePage>;
            if (
              expectingTab &&
              typeof next.evaluate === "function" &&
              tabs.length < MAX_BROWSER_TABS
            ) {
              tab = adopt(next as PlaywrightLikePage, entry.origin);
            } else {
              void popup.close?.().catch(() => undefined);
            }
          });
          page.on?.("framenavigated", (frame) => {
            try {
              if (!frame.parentFrame || frame.parentFrame() === null) {
                entry.navigations += 1;
                entry.snapshotNonce = undefined;
                entry.loading.clear();
                entry.inFlight.clear();
                const frameUrl = frame.url?.();
                if (frameUrl) {
                  const nextOrigin = safeOrigin(frameUrl);
                  if (nextOrigin) entry.origin = nextOrigin;
                }
              }
            } catch {
              // Ignore frame inspection errors during teardown.
            }
          });
          page.on?.("request", (request) => {
            const started = request as PlaywrightLikeRequest & {
              frame?(): { parentFrame?(): unknown };
            };
            try {
              if (started.isNavigationRequest?.()) {
                if (started.frame?.().parentFrame?.() === null) {
                  entry.loading.add(request);
                }
              } else if (
                /^(?:fetch|xhr)$/u.test(started.resourceType?.() ?? "")
              ) {
                entry.inFlight.add(request);
              }
            } catch {
              // A request from a page that is closing.
            }
          });
          const finished = (request: unknown): void => {
            entry.inFlight.delete(request);
          };
          page.on?.("requestfinished", finished);
          page.on?.("requestfailed", (request) => {
            finished(request);
            entry.loading.delete(request);
          });
          page.on?.("close", () => {
            const at = tabs.indexOf(entry);
            if (at >= 0) tabs.splice(at, 1);
            if (tab === entry && tabs.length > 0) tab = tabs.at(-1)!;
          });
          return entry;
        };

        tab = adopt(
          persistentContext?.pages?.()[0] ?? (await context.newPage()),
        );

        let closed = false;
        const closeAll = async (): Promise<void> => {
          if (closed) return;
          closed = true;

          await withBoundedTimeout(
            Promise.allSettled(
              [...tabs].map((entry) =>
                Promise.resolve(entry.page.close?.({ runBeforeUnload: false })),
              ),
            ).then(() => undefined),
            closeStepTimeoutMs,
            undefined,
          );

          await withBoundedTimeout(
            context.close().catch(() => undefined),
            closeStepTimeoutMs,
            undefined,
          );

          const browserClosed = await withBoundedTimeout(
            closeBrowser()
              .then(() => true)
              .catch(() => false),
            closeStepTimeoutMs,
            false,
          );

          if (!browserClosed) {
            try {
              const proc = browser?.process?.();
              if (proc?.kill) {
                try {
                  proc.kill("SIGKILL");
                } catch {
                  proc.kill();
                }
              }
            } catch {
              // Best-effort forced teardown when browser process hangs.
            }
          }
        };

        const consumeBlockedNavigation = (): void => {
          const blocked = lastBlockedNavigation;
          lastBlockedNavigation = undefined;
          if (blocked) {
            throw new UnsafeNavigationError(
              `Blocked redirect to ${blocked.url}`,
              `Blocked redirect to unsafe destination (${blocked.url}): ${blocked.reason}`,
            );
          }
        };

        const settleAfterInteraction = async (): Promise<void> => {
          const before = tab.navigations;
          await settlePage({
            busy: () => tab.inFlight.size > 0,
            navigating: () => tab.loading.size > 0,
            quiet: () =>
              // A page that navigates away takes the watcher with it.
              withBoundedTimeout(
                tab.page
                  .evaluate(pageQuietScript(60, 500))
                  .catch(() => undefined),
                700,
                undefined,
              ),
          });
          if (tab.navigations > before) {
            await tab.page
              .waitForLoadState?.("domcontentloaded", { timeout: 10_000 })
              .catch(() => undefined);
          }
        };

        /** Runs one of Teyrin's own actions and waits for what it set off. */
        const act = async (run: () => Promise<unknown>): Promise<void> => {
          lastBlockedNavigation = undefined;
          const before = tab;
          before.inFlight.clear();
          before.loading.clear();
          const navigations = before.navigations;
          expectingTab = true;
          try {
            await run();
            await settleAfterInteraction();
            // A tab opened at the last moment still needs to load.
            if (tab !== before) await settleAfterInteraction();
            else if (before.navigations > navigations) {
              await before.page
                .waitForLoadState?.("domcontentloaded", { timeout: 10_000 })
                .catch(() => undefined);
            }
          } catch (error) {
            consumeBlockedNavigation();
            throw error;
          } finally {
            expectingTab = false;
          }
          consumeBlockedNavigation();
          tab.origin = safeOrigin(tab.page.url()) ?? tab.origin;
        };

        const whereNow = async (): Promise<{
          readonly title: string;
          readonly url: string;
        }> => ({ title: await safePageTitle(tab.page), url: tab.page.url() });

        const requireTab = (index: number): DriverTab => {
          const found = tabs[index - 1];
          if (!found) {
            throw new Error(
              `There is no tab ${index}. ${tabs.length} tab${tabs.length === 1 ? " is" : "s are"} open.`,
            );
          }
          return found;
        };

        const extractRefToken = (
          selector: string,
        ): { readonly nonce: string; readonly ref: string } | undefined => {
          const match = /data-teyrin-ref=["']([a-z0-9]+-\d+)["']/iu.exec(
            selector,
          );
          if (!match) return undefined;
          const ref = match[1]!;
          const dashIdx = ref.lastIndexOf("-");
          if (dashIdx <= 0) return undefined;
          return { nonce: ref.slice(0, dashIdx), ref };
        };

        const resolveTargetSurface = async (
          selector: string,
        ): Promise<PlaywrightLikeFrame> => {
          const refToken = extractRefToken(selector);
          if (refToken) {
            if (
              !tab.snapshotNonce ||
              refToken.nonce !== tab.snapshotNonce ||
              tab.navigations !== tab.snapshotNavigations
            ) {
              throw new Error(
                "Element reference is stale after page navigation or re-render. Call browser.read_page again.",
              );
            }
          }
          const checkScript = elementExistsScript(selector);
          const inMain = await tab.page
            .evaluate<boolean>(checkScript)
            .catch(() => false);
          if (inMain === true) {
            return tab.page;
          }
          if (typeof tab.page.frames === "function") {
            for (const frame of tab.page.frames()) {
              const inFrame = await frame
                .evaluate<boolean>(checkScript)
                .catch(() => false);
              if (inFrame === true) {
                return frame;
              }
            }
          }
          if (refToken) {
            throw new Error(
              "Element reference is stale after page navigation or re-render. Call browser.read_page again.",
            );
          }
          return tab.page;
        };

        return {
          async goto(url) {
            lastBlockedNavigation = undefined;
            tab.snapshotNonce = undefined;
            tab.origin = safeOrigin(url);
            try {
              await tab.page.goto(url, {
                timeout: 25_000,
                waitUntil: "domcontentloaded",
              });
            } catch (error) {
              consumeBlockedNavigation();
              throw error;
            }
            consumeBlockedNavigation();
            const finalUrl = tab.page.url();
            tab.origin = safeOrigin(finalUrl) ?? tab.origin;
            const title = await safePageTitle(tab.page);
            const text = await tab.page.evaluate<string>(
              `(() => (document.body ? document.body.innerText : "").slice(0, 12000))()`,
            );
            return { text, title, url: finalUrl };
          },
          async readPage(_signal, readOptions) {
            const title = await safePageTitle(tab.page);
            const url = tab.page.url();
            const keep =
              readOptions?.keepRefs === true &&
              tab.snapshotNonce !== undefined &&
              tab.navigations === tab.snapshotNavigations;
            const nonce = keep
              ? tab.snapshotNonce!
              : Math.random().toString(36).slice(2, 8);
            const snapshot = await tab.page.evaluate<{
              text: string;
              elements: BrowserInteractiveElementV1[];
              uninspectableAreas: string[];
              nextRef?: number;
            }>(pageSnapshotScript(nonce, keep ? tab.nextRef : undefined));
            tab.snapshotNonce = nonce;
            tab.snapshotNavigations = tab.navigations;
            tab.nextRef = snapshot.nextRef ?? 1;
            return {
              elements: snapshot.elements,
              snapshotNonce: nonce,
              text: snapshot.text,
              title,
              ...(snapshot.uninspectableAreas.length > 0
                ? { uninspectableAreas: snapshot.uninspectableAreas }
                : {}),
              url,
            };
          },
          async screenshot() {
            const png = await tab.page.screenshot({
              fullPage: false,
              type: "png",
            });
            const viewport = tab.page.viewportSize();
            return {
              ...(viewport
                ? { height: viewport.height, width: viewport.width }
                : {}),
              png,
              title: await safePageTitle(tab.page),
              url: tab.page.url(),
            };
          },
          async inspectElement(selector) {
            const surface = await resolveTargetSurface(selector);
            return surface.evaluate<BrowserElementMetadataV1 | undefined>(
              inspectElementScript(selector),
            );
          },
          async click(selector) {
            const surface = await resolveTargetSurface(selector);
            const opensTab = await surface
              .evaluate<boolean>(opensTabScript(selector))
              .catch(() => false);
            await act(async () => {
              const before = tabs.length;
              await surface.click(selector, { timeout: 10_000 });
              // The new tab can take a moment to arrive on a busy computer.
              const deadline = Date.now() + 3_000;
              while (
                opensTab === true &&
                tabs.length === before &&
                before < MAX_BROWSER_TABS &&
                !lastBlockedNavigation &&
                Date.now() < deadline
              ) {
                await delayMs(20);
              }
            });
            return whereNow();
          },
          async type(selector, text, typeOptions) {
            const surface = await resolveTargetSurface(selector);
            // A dropdown takes one of its options, matched by visible label
            // or value, instead of typed text.
            const dropdown = await surface.evaluate<{
              readonly options: readonly { label: string; value: string }[];
            } | null>(dropdownOptionsScript(selector));
            if (dropdown && Array.isArray(dropdown.options)) {
              const wanted = text.trim().toLowerCase();
              const match =
                dropdown.options.find(
                  (option) => option.label.toLowerCase() === wanted,
                ) ??
                dropdown.options.find(
                  (option) => option.value.toLowerCase() === wanted,
                );
              if (!match) {
                throw new Error(
                  `"${text.slice(0, 60)}" is not one of this dropdown's options: ${dropdown.options
                    .slice(0, 20)
                    .map((option) => option.label || option.value)
                    .join(", ")}.`,
                );
              }
              await surface.selectOption(
                selector,
                { value: match.value },
                { timeout: 10_000 },
              );
              return whereNow();
            }
            if (typeOptions?.clear !== false) {
              await surface.fill(selector, text, { timeout: 10_000 });
            } else {
              await surface.type(selector, text, { timeout: 10_000 });
            }
            return whereNow();
          },
          async submit(selector) {
            const surface = await resolveTargetSurface(selector);
            await act(async () => {
              const submitted = await surface.evaluate<boolean>(
                submitFormScript(selector),
              );
              if (!submitted) {
                await surface.click(selector, { timeout: 10_000 });
              }
            });
            return whereNow();
          },
          async tabs() {
            return Promise.all(
              tabs.map(async (entry, index) => ({
                active: entry === tab,
                index: index + 1,
                title: await safePageTitle(entry.page),
                url: entry.page.url(),
              })),
            );
          },
          async perform(action, actionSignal) {
            const load = { timeout: 25_000, waitUntil: "domcontentloaded" };
            switch (action.kind) {
              case "history": {
                const { page } = tab;
                const from = page.url();
                await act(async () => {
                  if (action.direction === "reload") {
                    await page.reload?.(load);
                    return;
                  }
                  const moved =
                    action.direction === "back"
                      ? await page.goBack?.(load)
                      : await page.goForward?.(load);
                  if (moved === null && page.url() === from) {
                    throw new Error(
                      `There is no page to go ${action.direction} to.`,
                    );
                  }
                });
                return whereNow();
              }
              case "hover": {
                const surface = await resolveTargetSurface(action.selector);
                await act(async () =>
                  surface.hover?.(action.selector, { timeout: 10_000 }),
                );
                return whereNow();
              }
              case "press": {
                const { key, selector } = action;
                const surface = selector
                  ? await resolveTargetSurface(selector)
                  : undefined;
                await act(async () => {
                  if (selector && surface) {
                    await (surface as PlaywrightLikePage).press(selector, key, {
                      timeout: 10_000,
                    });
                  } else await tab.page.keyboard?.press(key);
                });
                return whereNow();
              }
              case "scroll": {
                const surface = action.selector
                  ? await resolveTargetSurface(action.selector)
                  : tab.page;
                let position: string | undefined;
                await act(async () => {
                  position = await surface.evaluate<string | undefined>(
                    scrollScript(
                      action.direction,
                      action.pages,
                      action.selector,
                    ),
                  );
                });
                return {
                  ...(await whereNow()),
                  ...(position ? { detail: `Now ${position}.` } : {}),
                };
              }
              case "wait": {
                const wanted = action.text ?? action.selector;
                const deadline = Date.now() + action.seconds * 1_000;
                if (!wanted) {
                  await delayMs(action.seconds * 1_000);
                  return whereNow();
                }
                const script = waitConditionScript(action);
                for (;;) {
                  if (actionSignal?.aborted) {
                    throw toAbortError(actionSignal.reason);
                  }
                  const surfaces = [tab.page, ...(tab.page.frames?.() ?? [])];
                  for (const surface of surfaces) {
                    const met = await surface
                      .evaluate<boolean>(script)
                      .catch(() => false);
                    if (met === true) {
                      return {
                        ...(await whereNow()),
                        detail: `"${wanted.slice(0, 80)}" is there now.`,
                      };
                    }
                  }
                  if (Date.now() >= deadline) {
                    return {
                      ...(await whereNow()),
                      detail: `"${wanted.slice(0, 80)}" did not appear within ${action.seconds} seconds.`,
                    };
                  }
                  await delayMs(100);
                }
              }
              case "tab_close": {
                const closing = requireTab(action.index);
                if (tabs.length === 1) {
                  throw new Error(
                    "That is the only tab. Use browser.close to finish.",
                  );
                }
                await closing.page.close?.({ runBeforeUnload: false });
                const at = tabs.indexOf(closing);
                if (at >= 0) tabs.splice(at, 1);
                if (tab === closing) tab = tabs.at(-1)!;
                return whereNow();
              }
              case "tab_new": {
                if (tabs.length >= MAX_BROWSER_TABS) {
                  throw new Error(
                    `${MAX_BROWSER_TABS} tabs are already open. Close one first.`,
                  );
                }
                const opened = adopt(
                  await context.newPage(),
                  safeOrigin(action.url),
                );
                tab = opened;
                lastBlockedNavigation = undefined;
                try {
                  await opened.page.goto(action.url, load);
                } catch (error) {
                  consumeBlockedNavigation();
                  throw error;
                }
                consumeBlockedNavigation();
                return whereNow();
              }
              case "tab_select": {
                tab = requireTab(action.index);
                await tab.page.bringToFront?.().catch(() => undefined);
                return whereNow();
              }
              case "upload": {
                const surface = await resolveTargetSurface(action.selector);
                await act(async () =>
                  surface.setInputFiles?.(action.selector, [...action.files], {
                    timeout: 15_000,
                  }),
                );
                return whereNow();
              }
              case "download": {
                const surface = await resolveTargetSurface(action.selector);
                let settle: (download: PlaywrightLikeDownload) => void = () =>
                  undefined;
                const arrival = new Promise<PlaywrightLikeDownload>(
                  (resolve) => {
                    settle = resolve;
                  },
                );
                // One click, one file: anything after it is cancelled.
                awaitedDownload = (download) => {
                  awaitedDownload = undefined;
                  settle(download);
                };
                try {
                  await act(() =>
                    surface.click(action.selector, { timeout: 10_000 }),
                  );
                  const download = await withBoundedTimeout(
                    arrival,
                    20_000,
                    undefined,
                  );
                  if (!download?.saveAs) {
                    throw new Error("Nothing was downloaded.");
                  }
                  const source = download.url?.() ?? "";
                  if (!/^(?:blob|data):/iu.test(source)) {
                    const check = validator(source, {
                      ...(tab.origin ? { initiatorOrigin: tab.origin } : {}),
                    });
                    if (!check.ok) {
                      await download.cancel?.().catch(() => undefined);
                      throw new Error(check.reason);
                    }
                  }
                  const path = freeDownloadPath(
                    action.directory,
                    download.suggestedFilename?.() ?? "download",
                    existsSync,
                  );
                  await download.saveAs(path);
                  const { size } = await stat(path);
                  if (size > action.maxBytes) {
                    await unlink(path).catch(() => undefined);
                    throw new Error(
                      `The file is larger than the ${Math.round(action.maxBytes / 1_048_576)} MB limit, so it was not kept.`,
                    );
                  }
                  return {
                    ...(await whereNow()),
                    file: { bytes: size, name: parsePath(path).base, path },
                  };
                } finally {
                  awaitedDownload = undefined;
                }
              }
            }
          },
          close: closeAll,
        };
      } catch (error) {
        await withBoundedTimeout(
          closeBrowser().catch(() => undefined),
          closeStepTimeoutMs,
          undefined,
        );
        throw error;
      }
    },
  };
}

async function loadPlaywrightModule(): Promise<PlaywrightLikeModule> {
  const candidates = ["playwright-core", "playwright", "@playwright/test"];
  for (const specifier of candidates) {
    try {
      const mod = (await import(specifier)) as PlaywrightLikeModule;
      if (mod && mod.chromium) return mod;
    } catch {
      // Try next candidate.
    }
  }
  throw new Error(
    "Playwright is not installed. Install `playwright-core` or `@playwright/test` and Chromium to enable live browser control.",
  );
}

/* ---------------------------------------------------------------------- */
/* Internal helpers                                                        */
/* ---------------------------------------------------------------------- */

async function safePageTitle(page: PlaywrightLikePage): Promise<string> {
  try {
    return await page.title();
  } catch {
    await page
      .waitForLoadState?.("domcontentloaded", { timeout: 5_000 })
      .catch(() => undefined);
    try {
      return await page.title();
    } catch {
      return "";
    }
  }
}

function safeOrigin(rawUrl: string): string | undefined {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return parsed.origin.toLowerCase();
    }
    return undefined;
  } catch {
    return undefined;
  }
}

function checkUnsafeElementHref(href: string | undefined): string | undefined {
  if (!href) return undefined;
  const trimmed = href.trim();
  if (!trimmed) return undefined;
  const colonIdx = trimmed.indexOf(":");
  if (colonIdx <= 0) return undefined;
  const scheme = trimmed.slice(0, colonIdx + 1).toLowerCase();
  if (BLOCKED_CLICK_SCHEMES.has(scheme)) {
    return `Blocked clicking link with unsafe protocol "${scheme}".`;
  }
  return undefined;
}

function zeroBuffer(buffer: Buffer | undefined): void {
  if (!buffer || !Buffer.isBuffer(buffer)) return;
  try {
    buffer.fill(0);
  } catch {
    // Ignore read-only or detached buffers.
  }
}

function delayMs(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

function withBoundedTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  fallbackValue: T,
): Promise<T> {
  return new Promise<T>((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve(fallbackValue);
    }, timeoutMs);
    timer.unref?.();

    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      },
      () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(fallbackValue);
      },
    );
  });
}

/* ---------------------------------------------------------------------- */
/* Abort helpers                                                           */
/* ---------------------------------------------------------------------- */

function toAbortError(reason: unknown): Error {
  if (reason instanceof Error) return reason;
  return new BrowserStoppedError(
    typeof reason === "string" ? reason : undefined,
  );
}

function raceWithAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  if (signal.aborted) {
    return Promise.reject(toAbortError(signal.reason));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(toAbortError(signal.reason));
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
