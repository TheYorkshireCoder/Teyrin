import {
  type BrowserWindow,
  Menu,
  powerMonitor,
  type Session,
  session,
  shell,
  type WebContents,
  WebContentsView,
} from "electron";
import { randomUUID } from "node:crypto";
import { stat, unlink } from "node:fs/promises";
import { parse } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import type { CdpHostV1, CdpParams, CdpTabV1 } from "./browser-cdp-driver.js";
import {
  freeDownloadPath,
  MAX_BROWSER_TABS,
  validateBrowserUrl,
} from "./browser-control.js";
import { PICK_ELEMENT_SCRIPT } from "./browser-page-scripts.js";
import { buildSafeContextMenuTemplate } from "./context-menu.js";

/**
 * The browser built into Teyrin's window.
 *
 * The owner and Teyrin share it: the owner can type an address, sign in and
 * click about; Teyrin drives the same tabs when a task needs a page. It is
 * walled off from Teyrin itself (Rules 1 and 5): its own saved profile, no
 * preload, no Node, sandboxed, every permission refused, and every address,
 * redirect and embedded request checked against the same rules as the
 * separate browser window. Only this process can move or drive it.
 */

const PARTITION = "persist:teyrin-browser";
const HIDDEN_SIZE = { height: 800, width: 1_280 };

export interface BrowserPaneBoundsV1 {
  readonly height: number;
  readonly width: number;
  readonly x: number;
  readonly y: number;
}

export interface BrowserPaneStateV1 {
  readonly canGoBack: boolean;
  readonly canGoForward: boolean;
  /** Teyrin is driving it at the moment. */
  readonly controlled: boolean;
  /** Why the last address did not open. */
  readonly problem?: string;
  readonly tabs: readonly {
    readonly active: boolean;
    readonly id: string;
    readonly loading: boolean;
    readonly title: string;
    readonly url: string;
  }[];
}

export type BrowserPaneActionV1 =
  | { readonly kind: "back" | "forward" | "new_tab" | "reload" | "stop" }
  | { readonly kind: "close_tab" | "select_tab"; readonly tab: string }
  | { readonly kind: "navigate"; readonly url: string };

export function parseBrowserPaneAction(input: unknown): BrowserPaneActionV1 {
  const record = (input ?? {}) as Record<string, unknown>;
  const { kind, tab, url } = record;
  if (
    kind === "back" ||
    kind === "forward" ||
    kind === "new_tab" ||
    kind === "reload" ||
    kind === "stop"
  ) {
    return { kind };
  }
  if (
    (kind === "close_tab" || kind === "select_tab") &&
    typeof tab === "string" &&
    tab.length <= 64
  ) {
    return { kind, tab };
  }
  if (kind === "navigate" && typeof url === "string" && url.length <= 4_096) {
    return { kind, url };
  }
  throw new TypeError("That browser action is invalid.");
}

export function parseBrowserPaneBounds(
  input: unknown,
): BrowserPaneBoundsV1 | undefined {
  if (input === null || input === undefined) return undefined;
  const record = input as Record<string, unknown>;
  const read = (key: string): number => {
    const value = record[key];
    if (typeof value !== "number" || !Number.isFinite(value)) {
      throw new TypeError("The browser's position is invalid.");
    }
    return Math.min(20_000, Math.max(0, value));
  };
  return {
    height: read("height"),
    width: read("width"),
    x: read("x"),
    y: read("y"),
  };
}

/** What someone typed in the address box, as an address. */
export function typedAddress(typed: string): string {
  const text = typed.trim();
  if (/^https?:\/\//iu.test(text)) return text;
  if (/^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:\/|$)/iu.test(text)) {
    return `http://${text}`;
  }
  if (/^[^\s/:]+\.[^\s/:]{2,}(?::\d+)?(?:[/?#]\S*)?$/u.test(text)) {
    return `https://${text}`;
  }
  throw new TypeError(
    "Enter a web address, such as example.com or localhost:3000.",
  );
}

interface PaneTab {
  /** A picture that was asked for and has not come yet. */
  drawing?: Promise<void> | undefined;
  /** False until something has loaded; see `#attach`. */
  hasPage: boolean;
  readonly id: string;
  readonly listeners: Set<(method: string, params: CdpParams) => void>;
  /** Origin the tab is on or heading to, for judging where it may go next. */
  origin: string | undefined;
  readonly view: WebContentsView;
}

/** Longer than any page takes to draw, short enough not to be felt. */
const DRAW_LIMIT_MS = 250;
const PICTURE_LIMIT_MS = 6_000;

interface PendingDownload {
  readonly directory: string;
  readonly fail: (error: Error) => void;
  readonly maxBytes: number;
  readonly save: (path: string) => Promise<void>;
}

function originOf(url: string): string | undefined {
  try {
    return new URL(url).origin;
  } catch {
    return undefined;
  }
}

export class BrowserPane {
  readonly #changed: (state: BrowserPaneStateV1) => void;
  readonly #getWindow: () => BrowserWindow | undefined;
  readonly #onEscape: () => void;
  readonly #onBlocked = new Set<
    (blocked: { readonly reason: string; readonly url: string }) => void
  >();
  readonly #onTab = new Set<(tab: CdpTabV1) => void>();
  readonly #onTabClosed = new Set<(tab: CdpTabV1) => void>();
  #allowTabs = false;
  #bounds: BrowserPaneBoundsV1 | undefined;
  #controlled = false;
  #current: PaneTab | undefined;
  #download: PendingDownload | undefined;
  #problem: string | undefined;
  #window: BrowserWindow | undefined;
  /** Teyrin's own key presses on their way in. */
  #typing = 0;
  #session: Session | undefined;
  readonly #tabs: PaneTab[] = [];

  public constructor(options: {
    readonly getWindow: () => BrowserWindow | undefined;
    readonly onChanged: (state: BrowserPaneStateV1) => void;
    /** The owner pressed Escape in the page while Teyrin was driving it. */
    readonly onEscape: () => void;
  }) {
    this.#getWindow = options.getWindow;
    this.#changed = options.onChanged;
    this.#onEscape = options.onEscape;
  }

  /** There is a window to live in. */
  public get available(): boolean {
    const window = this.#getWindow();
    return Boolean(window && !window.isDestroyed());
  }

  public getState(): BrowserPaneStateV1 {
    const contents = this.#current?.view.webContents;
    return {
      canGoBack: contents?.navigationHistory.canGoBack() ?? false,
      canGoForward: contents?.navigationHistory.canGoForward() ?? false,
      controlled: this.#controlled,
      ...(this.#problem ? { problem: this.#problem } : {}),
      tabs: this.#tabs.map((tab) => ({
        active: tab === this.#current,
        id: tab.id,
        loading: tab.view.webContents.isLoadingMainFrame(),
        title: tab.view.webContents.getTitle().slice(0, 300),
        url: tab.view.webContents.getURL().slice(0, 4_096),
      })),
    };
  }

  /** Where the panel shows the page now; undefined while it is not showing. */
  public setBounds(bounds: BrowserPaneBoundsV1 | undefined): void {
    this.#bounds = bounds;
    this.#layout();
  }

  /** Something the owner did in the panel. */
  public async act(action: BrowserPaneActionV1): Promise<BrowserPaneStateV1> {
    this.#problem = undefined;
    const contents = this.#current?.view.webContents;
    switch (action.kind) {
      case "back":
        contents?.navigationHistory.goBack();
        break;
      case "close_tab": {
        const tab = this.#tabs.find((entry) => entry.id === action.tab);
        if (tab) this.#close(tab);
        break;
      }
      case "forward":
        contents?.navigationHistory.goForward();
        break;
      case "navigate":
        await this.#go(typedAddress(action.url));
        break;
      case "new_tab":
        this.#open();
        break;
      case "reload":
        contents?.reload();
        break;
      case "select_tab": {
        const tab = this.#tabs.find((entry) => entry.id === action.tab);
        if (tab) this.#select(tab);
        break;
      }
      case "stop":
        contents?.stop();
        break;
    }
    this.#announce();
    return this.getState();
  }

  /** Opens a page for the owner, beside whatever they already had open. */
  public async show(url: string): Promise<void> {
    this.#problem = undefined;
    const current = this.#current?.view.webContents.getURL();
    const { origin } = new URL(url);
    const reuse = this.#tabs.find((tab) =>
      tab.view.webContents.getURL().startsWith(`${origin}/`),
    );
    if (reuse) this.#select(reuse);
    else if (current && current !== "about:blank") this.#open();
    await this.#go(url);
    this.#announce();
  }

  /** The owner clicks an element to talk about it. */
  public async pickElement(): Promise<string | null> {
    const contents = this.#current?.view.webContents;
    if (!contents) throw new Error("Open a page first.");
    contents.focus();
    const selected: unknown = await contents.executeJavaScriptInIsolatedWorld(
      1002,
      [{ code: PICK_ELEMENT_SCRIPT }],
    );
    return typeof selected === "string" && selected.length <= 240
      ? selected
      : null;
  }

  /** Signs the pane out of every site and forgets where it has been. */
  public async clear(): Promise<void> {
    for (const tab of [...this.#tabs]) this.#close(tab);
    const store = session.fromPartition(PARTITION);
    await store.clearStorageData();
    await store.clearCache();
    await store.clearAuthCache();
    this.#announce();
  }

  /** Hands the pane to Teyrin until it is released. */
  public connect(): CdpHostV1 {
    if (!this.available) throw new Error("Teyrin's window is not open.");
    if (this.#controlled) throw new Error("The browser is already in use.");
    this.#controlled = true;
    const first = this.#current ?? this.#open();
    const ordered = [first, ...this.#tabs.filter((tab) => tab !== first)];
    for (const tab of ordered) this.#attach(tab);
    this.#announce();
    const listen =
      <T>(listeners: Set<T>) =>
      (listener: T) => {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      };
    return {
      allowTabs: (allowed) => {
        this.#allowTabs = allowed;
      },
      onBlocked: listen(this.#onBlocked),
      onTab: listen(this.#onTab),
      onTabClosed: listen(this.#onTabClosed),
      openTab: async () => {
        const tab = this.#open();
        this.#attach(tab);
        return this.#handle(tab);
      },
      release: async () => {
        // The pages stay as they are for the owner; only control ends.
        this.#controlled = false;
        this.#allowTabs = false;
        this.#download?.fail(new Error("Stopped."));
        this.#download = undefined;
        for (const tab of this.#tabs) {
          const { webContents } = tab.view;
          if (webContents.isDestroyed()) continue;
          webContents.stop();
          tab.listeners.clear();
          if (webContents.debugger.isAttached()) webContents.debugger.detach();
        }
        this.#announce();
      },
      saveNextDownload: ({ directory, maxBytes }) => {
        let pending: PendingDownload | undefined;
        const file = new Promise<{
          readonly bytes: number;
          readonly name: string;
          readonly path: string;
        }>((resolve, reject) => {
          pending = {
            directory,
            fail: reject,
            maxBytes,
            save: async (path) => {
              const { size } = await stat(path);
              if (size > maxBytes) {
                await unlink(path).catch(() => undefined);
                reject(new Error("The file is larger than Teyrin will keep."));
                return;
              }
              resolve({ bytes: size, name: parse(path).base, path });
            },
          };
        });
        // Nothing may be waiting when it fails.
        file.catch(() => undefined);
        this.#download = pending;
        return {
          cancel: () => {
            if (this.#download === pending) this.#download = undefined;
          },
          file,
        };
      },
      tabs: ordered.map((tab) => this.#handle(tab)),
    };
  }

  #handle(tab: PaneTab): CdpTabV1 {
    const { webContents } = tab.view;
    return {
      activate: async () => this.#select(tab),
      close: async () => this.#close(tab),
      drawFrame: async () => {
        if (!this.#controlled || webContents.isDestroyed()) return;
        // A page in view draws by itself unless the screen is asleep, which it
        // can't be if somebody has just used the computer.
        if (this.#isSeen(tab) && powerMonitor.getSystemIdleTime() < 60) return;
        if (!this.#canDraw()) throw new Error("Nothing is being drawn.");
        // A picture asked for as the page changes, or in a closed window, may
        // never come. It is not waited for, nor asked for again meanwhile.
        if (tab.drawing) throw new Error("Nothing is being drawn.");
        const drawing = webContents.debugger
          .sendCommand("Page.captureScreenshot", { format: "jpeg", quality: 1 })
          .then(
            () => undefined,
            () => undefined,
          );
        tab.drawing = drawing;
        const drawn = await Promise.race([
          drawing.then(() => true),
          delay(DRAW_LIMIT_MS, false),
        ]);
        if (drawn) tab.drawing = undefined;
        else {
          void drawing.then(() => {
            if (tab.drawing === drawing) tab.drawing = undefined;
          });
          throw new Error("Nothing is being drawn.");
        }
      },
      expectNavigation: (url) => {
        tab.origin = originOf(url);
        this.#problem = undefined;
      },
      id: tab.id,
      on: (listener) => {
        tab.listeners.add(listener);
        return () => {
          tab.listeners.delete(listener);
        };
      },
      send: async (method, params) => {
        if (!this.#controlled || webContents.isDestroyed()) {
          throw new Error("The browser is no longer under Teyrin's control.");
        }
        if (method === "Page.captureScreenshot") {
          const picture = this.#canDraw()
            ? await Promise.race([
                webContents.debugger.sendCommand(method, params),
                delay(PICTURE_LIMIT_MS, undefined),
              ])
            : undefined;
          if (picture) return picture as CdpParams;
          throw new Error(
            "A picture of this page needs Teyrin's window to be open. The page can still be read and used without one.",
          );
        }
        const typing = method === "Input.dispatchKeyEvent";
        if (typing) this.#typing += 1;
        try {
          return (await webContents.debugger.sendCommand(
            method,
            params,
          )) as CdpParams;
        } finally {
          if (typing) this.#typing -= 1;
        }
      },
    };
  }

  #attach(tab: PaneTab): void {
    const { webContents } = tab.view;
    const { debugger: protocol } = webContents;
    if (!protocol.isAttached()) protocol.attach("1.3");
    // A new tab answers nothing until it has a page, so it gets an empty one.
    if (!tab.hasPage && !webContents.isLoading()) {
      void webContents.loadURL("about:blank").catch(() => undefined);
    }
    this.#fixSize(tab);
  }

  /** On Linux nothing in a window that is closed to the tray is ever drawn. */
  #canDraw(): boolean {
    if (process.platform !== "linux") return true;
    const window = this.#getWindow();
    return window?.isVisible() === true || window?.isMinimized() === true;
  }

  #isSeen(tab: PaneTab): boolean {
    const window = this.#getWindow();
    return (
      tab === this.#current &&
      this.#bounds !== undefined &&
      window?.isVisible() === true &&
      !window.isMinimized()
    );
  }

  /**
   * A page nobody can see has no reliable size, and none at all while
   * Teyrin's window is hidden, so Teyrin gives it a normal window's.
   */
  #fixSize(tab: PaneTab): void {
    const { webContents } = tab.view;
    if (webContents.isDestroyed() || !webContents.debugger.isAttached()) return;
    // Giving a tab a size before its first page makes Electron itself crash.
    if (!tab.hasPage) return;
    const seen = this.#isSeen(tab);
    void (
      seen
        ? webContents.debugger.sendCommand(
            "Emulation.clearDeviceMetricsOverride",
          )
        : webContents.debugger.sendCommand(
            "Emulation.setDeviceMetricsOverride",
            { ...HIDDEN_SIZE, deviceScaleFactor: 0, mobile: false },
          )
    ).catch(() => undefined);
  }

  #sharedSession(): Session {
    if (this.#session) return this.#session;
    const store = session.fromPartition(PARTITION);
    this.#session = store;
    // Sites turn away browsers they do not know; this is the Chromium it is.
    store.setUserAgent(
      store
        .getUserAgent()
        .replace(/\s(?:Electron|Teyrin|@?teyrin\/?[\w-]*)\/\S+/giu, ""),
    );
    store.setPermissionRequestHandler((_contents, _permission, callback) =>
      callback(false),
    );
    store.setPermissionCheckHandler(() => false);
    store.setDevicePermissionHandler(() => false);
    store.webRequest.onBeforeRequest((details, callback) => {
      const tab = this.#tabs.find(
        (entry) => entry.view.webContents.id === details.webContentsId,
      );
      const reason = this.#refusal(details.url, tab);
      if (!reason) {
        callback({});
        return;
      }
      callback({ cancel: true });
      if (details.resourceType === "mainFrame") {
        this.#blocked(details.url, reason);
      }
    });
    store.on("will-download", (event, item) => {
      const wanted = this.#download;
      if (!wanted) {
        // While Teyrin drives, nothing is saved unless the owner approved
        // it. The owner's own downloads ask where to save, as usual.
        if (this.#controlled) event.preventDefault();
        return;
      }
      this.#download = undefined;
      if (item.getTotalBytes() > wanted.maxBytes) {
        event.preventDefault();
        wanted.fail(new Error("The file is larger than Teyrin will keep."));
        return;
      }
      const path = freeDownloadPath(wanted.directory, item.getFilename());
      item.setSavePath(path);
      item.on("updated", () => {
        if (item.getReceivedBytes() > wanted.maxBytes) item.cancel();
      });
      item.once("done", (_event, outcome) => {
        if (outcome === "completed") void wanted.save(path).catch(wanted.fail);
        else wanted.fail(new Error("The download did not finish."));
      });
    });
    return store;
  }

  /** Why an address may not be loaded, or undefined when it may. */
  #refusal(url: string, tab: PaneTab | undefined): string | undefined {
    if (/^(?:blob|data):/iu.test(url)) return undefined;
    const check = validateBrowserUrl(url.replace(/^ws(s?):/iu, "http$1:"), {
      ...(tab?.origin ? { initiatorOrigin: tab.origin } : {}),
    });
    return check.ok ? undefined : check.reason;
  }

  #blocked(url: string, reason: string): void {
    this.#problem = reason;
    for (const listener of this.#onBlocked) listener({ reason, url });
    this.#announce();
  }

  async #go(url: string): Promise<void> {
    const check = validateBrowserUrl(url);
    if (!check.ok) {
      this.#problem = check.reason;
      return;
    }
    const tab = this.#current ?? this.#open();
    tab.origin = originOf(check.url);
    try {
      await tab.view.webContents.loadURL(check.url);
    } catch (error) {
      const code = (error as { code?: string }).code ?? "";
      // Leaving a page before it finishes, or a refusal already explained.
      if (code === "ERR_ABORTED" || this.#problem) return;
      this.#problem = /REFUSED|UNREACHABLE/u.test(code)
        ? `Nothing answered at ${new URL(check.url).host}. Is it running?`
        : /NAME_NOT_RESOLVED/u.test(code)
          ? `There is no site at ${new URL(check.url).host}.`
          : /CERT/u.test(code)
            ? "That site's security certificate is not valid, so it was not opened."
            : "That page did not load.";
    }
  }

  #open(contents?: WebContents): PaneTab {
    const window = this.#getWindow();
    if (!window || window.isDestroyed()) {
      throw new Error("Teyrin's window is not open.");
    }
    if (this.#tabs.length >= MAX_BROWSER_TABS) {
      throw new Error(`${MAX_BROWSER_TABS} tabs are already open.`);
    }
    this.#followWindow(window);
    const store = this.#sharedSession();
    const view = new WebContentsView({
      ...(contents ? { webContents: contents } : {}),
      webPreferences: {
        backgroundThrottling: false,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        session: store,
        webSecurity: true,
        webviewTag: false,
      },
    });
    const tab: PaneTab = {
      // A tab a site opened comes with its page.
      hasPage: contents !== undefined,
      id: randomUUID(),
      listeners: new Set(),
      origin: this.#current?.origin,
      view,
    };
    if (!contents) tab.origin = undefined;
    this.#tabs.push(tab);
    this.#watch(tab);
    view.setBackgroundColor("white");
    window.contentView.addChildView(view);
    this.#select(tab);
    return tab;
  }

  #followWindow(window: BrowserWindow): void {
    if (this.#window === window) return;
    this.#window = window;
    // Tabs of a window that has gone went with it.
    this.#tabs.length = 0;
    this.#current = undefined;
    const layout = () => this.#layout();
    window.on("hide", layout);
    window.on("minimize", layout);
    window.on("restore", layout);
    window.on("show", layout);
  }

  #watch(tab: PaneTab): void {
    const { webContents } = tab.view;
    webContents.setWindowOpenHandler(({ url }) => {
      const room = this.#tabs.length < MAX_BROWSER_TABS;
      const wanted = !this.#controlled || this.#allowTabs;
      const reason =
        url && url !== "about:blank" ? this.#refusal(url, tab) : undefined;
      if (!room || !wanted || reason) {
        if (reason) this.#blocked(url, reason);
        return { action: "deny" };
      }
      return {
        action: "allow",
        createWindow: (options) => {
          const opened = this.#open(
            (options as { webContents?: WebContents }).webContents,
          );
          // The page waits for this to return, so taking hold of the new tab
          // any sooner would leave both sides waiting on each other.
          setImmediate(() => {
            if (!this.#controlled || opened.view.webContents.isDestroyed()) {
              return;
            }
            this.#attach(opened);
            const handle = this.#handle(opened);
            for (const listener of this.#onTab) listener(handle);
          });
          return opened.view.webContents;
        },
      };
    });
    webContents.on("will-attach-webview", (event) => event.preventDefault());
    webContents.on("did-navigate", (_event, url) => {
      const first = !tab.hasPage;
      tab.hasPage = true;
      if (first) this.#fixSize(tab);
      if (url === "about:blank") return;
      // The empty page a tab began with is nowhere to go back to.
      const { navigationHistory } = webContents;
      if (
        navigationHistory.length() === 2 &&
        navigationHistory.getEntryAtIndex(0)?.url === "about:blank"
      ) {
        navigationHistory.removeEntryAtIndex(0);
      }
    });
    webContents.on("before-input-event", (_event, input) => {
      if (input.key === "Escape" && this.#controlled && this.#typing === 0) {
        this.#onEscape();
      }
    });
    webContents.on("did-navigate", (_event, url) => {
      tab.origin = originOf(url);
      this.#announce();
    });
    webContents.on("did-navigate-in-page", () => this.#announce());
    webContents.on("page-title-updated", () => this.#announce());
    webContents.on("did-start-loading", () => this.#announce());
    webContents.on("did-stop-loading", () => this.#announce());
    webContents.on("destroyed", () => this.#forget(tab));
    webContents.debugger.on("message", (_event, method, params) => {
      for (const listener of tab.listeners) {
        listener(method, params as CdpParams);
      }
    });
    webContents.on("context-menu", (_event, params) => {
      const window = this.#getWindow();
      const template = buildSafeContextMenuTemplate(
        {
          editable: params.isEditable,
          linkUrl: params.linkURL,
          selectionText: params.selectionText,
        },
        (url) => {
          void shell.openExternal(url).catch(() => undefined);
        },
      );
      if (window && template.length) {
        Menu.buildFromTemplate(template).popup({ window });
      }
    });
  }

  #select(tab: PaneTab): void {
    this.#current = tab;
    this.#layout();
    this.#announce();
  }

  #close(tab: PaneTab): void {
    const window = this.#getWindow();
    if (window && !window.isDestroyed()) {
      window.contentView.removeChildView(tab.view);
    }
    this.#forget(tab);
    if (!tab.view.webContents.isDestroyed()) tab.view.webContents.close();
  }

  #forget(tab: PaneTab): void {
    const at = this.#tabs.indexOf(tab);
    if (at < 0) return;
    this.#tabs.splice(at, 1);
    const handle = this.#handle(tab);
    for (const listener of this.#onTabClosed) listener(handle);
    if (this.#current === tab) {
      this.#current = this.#tabs.at(-1);
      this.#layout();
    }
    this.#announce();
  }

  #layout(): void {
    const window = this.#getWindow();
    if (!window || window.isDestroyed()) return;
    const zoom = window.webContents.getZoomFactor();
    // All but one corner pixel out of sight: a page with nothing at all on
    // show stops drawing, and pictures of it then never arrive.
    const { height, width } = window.getContentBounds();
    const shown = this.#bounds;
    for (const tab of this.#tabs) {
      const onStage = tab === this.#current && shown !== undefined;
      const size = shown
        ? {
            height: Math.max(1, Math.round(shown.height * zoom)),
            width: Math.max(1, Math.round(shown.width * zoom)),
          }
        : HIDDEN_SIZE;
      tab.view.setBounds({
        ...size,
        x: onStage ? Math.round(shown.x * zoom) : width - 1,
        y: onStage ? Math.round(shown.y * zoom) : height - 1,
      });
      this.#fixSize(tab);
    }
  }

  #announce(): void {
    this.#changed(this.getState());
  }
}
