import {
  type BrowserActionV1,
  type BrowserDriverV1,
  type BrowserElementMetadataV1,
  type BrowserInteractiveElementV1,
  BlockedNavigationError,
  MAX_BROWSER_TABS,
  settlePage,
} from "./browser-control.js";
import {
  clickPointScript,
  pressElementScript,
  elementExistsScript,
  focusScript,
  inspectElementScript,
  onElementScript,
  pageQuietScript,
  pageSnapshotScript,
  prepareFieldScript,
  scrollScript,
  submitFormScript,
  waitConditionScript,
} from "./browser-page-scripts.js";

/**
 * Drives a page over the Chrome DevTools protocol.
 *
 * The same driver works the pane inside Teyrin and the owner's Chrome; each
 * supplies a host that knows how to open tabs, check addresses and save files
 * there. Teyrin's scripts run in their own world inside the page, so a page
 * cannot change what they see by redefining the browser's functions.
 */

export interface CdpTabV1 {
  readonly id: string;
  /** Brings the tab to the front of its window. */
  activate(): Promise<void>;
  close(): Promise<void>;
  /**
   * Makes the page draw once. Pages stop drawing while the screen is off or
   * their window is covered, and many only update themselves as they draw.
   */
  drawFrame?(): Promise<void>;
  /** Called before Teyrin itself opens an address in this tab. */
  expectNavigation(url: string): void;
  on(listener: (method: string, params: CdpParams) => void): () => void;
  send(method: string, params?: CdpParams): Promise<CdpParams>;
}

export type CdpParams = Record<string, unknown>;

export interface CdpRefusalV1 {
  /** The owner may allow it if asked, so the session carries on. */
  readonly needsOwner?: boolean;
  readonly reason: string;
  readonly url: string;
}

export interface CdpHostV1 {
  /** Tabs Teyrin may use when it starts, the one in front first. */
  readonly tabs: readonly CdpTabV1[];
  /** The host refused an address; says why. */
  onBlocked(listener: (refusal: CdpRefusalV1) => void): () => void;
  /** A page opened a tab. The host only keeps it when `allowTabs` says so. */
  onTab(listener: (tab: CdpTabV1) => void): () => void;
  onTabClosed(listener: (tab: CdpTabV1) => void): () => void;
  allowTabs(allowed: boolean): void;
  openTab(): Promise<CdpTabV1>;
  /** Ends Teyrin's control. The host decides whether its tabs stay open. */
  release(): Promise<void>;
  saveNextDownload?(options: {
    readonly directory: string;
    readonly maxBytes: number;
  }): {
    cancel(): void;
    readonly file: Promise<{
      readonly bytes: number;
      readonly name: string;
      readonly path: string;
    }>;
  };
}

interface TabState {
  readonly inFlight: Set<string>;
  /** The document request under way, when one is. */
  loading: string | undefined;
  mainFrame: string | undefined;
  navigations: number;
  nextRef: number;
  nonce: string | undefined;
  readonly off: () => void;
  snapshotNavigations: number;
  readonly tab: CdpTabV1;
}

const LOAD_TIMEOUT_MS = 25_000;

const STALE =
  "Element reference is stale after page navigation or re-render. Call browser.read_page again.";

const POINT_PROBLEMS: Readonly<Record<string, string>> = {
  covered:
    "Something on the page is covering that element, such as a banner or menu. To fill in a box, use browser.type or browser.fill_form on it without clicking it first. For anything else, close the banner or press Escape, then try again.",
  disabled: "That element is switched off at the moment.",
  hidden: "That element is not visible at the moment.",
  missing: "That element is not on the page.",
};

interface KeyV1 {
  readonly code: string;
  readonly key: string;
  readonly keyCode: number;
  readonly text?: string;
}

const NAMED_KEYS: Readonly<Record<string, KeyV1>> = {
  ArrowDown: { code: "ArrowDown", key: "ArrowDown", keyCode: 40 },
  ArrowLeft: { code: "ArrowLeft", key: "ArrowLeft", keyCode: 37 },
  ArrowRight: { code: "ArrowRight", key: "ArrowRight", keyCode: 39 },
  ArrowUp: { code: "ArrowUp", key: "ArrowUp", keyCode: 38 },
  Backspace: { code: "Backspace", key: "Backspace", keyCode: 8 },
  Delete: { code: "Delete", key: "Delete", keyCode: 46 },
  End: { code: "End", key: "End", keyCode: 35 },
  Enter: { code: "Enter", key: "Enter", keyCode: 13, text: "\r" },
  Escape: { code: "Escape", key: "Escape", keyCode: 27 },
  Home: { code: "Home", key: "Home", keyCode: 36 },
  PageDown: { code: "PageDown", key: "PageDown", keyCode: 34 },
  PageUp: { code: "PageUp", key: "PageUp", keyCode: 33 },
  Space: { code: "Space", key: " ", keyCode: 32, text: " " },
  Tab: { code: "Tab", key: "Tab", keyCode: 9 },
};

const MODIFIERS: Readonly<Record<string, number>> = {
  Alt: 1,
  Control: 2,
  ControlOrMeta: process.platform === "darwin" ? 4 : 2,
  Meta: 4,
  Shift: 8,
};

function keyFor(name: string): KeyV1 {
  const named = NAMED_KEYS[name];
  if (named) return named;
  const upper = name.toUpperCase();
  return {
    code: /[A-Z]/u.test(upper)
      ? `Key${upper}`
      : /\d/u.test(name)
        ? `Digit${name}`
        : "Slash",
    key: name,
    keyCode: /[A-Z\d]/u.test(upper) ? upper.charCodeAt(0) : 191,
    text: name,
  };
}

/** Settles with `work`, or with `late()` once the time is up. */
async function within<T>(
  work: Promise<T>,
  ms: number,
  late: () => T,
): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<T>((resolve, reject) => {
        timer = setTimeout(() => {
          try {
            resolve(late());
          } catch (error) {
            reject(error as Error);
          }
        }, ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

const pause = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

export function createCdpBrowserDriver(
  connect: (signal?: AbortSignal) => Promise<CdpHostV1>,
): BrowserDriverV1 {
  return {
    async launch(options, signal) {
      const host = await connect(signal);
      const tabs: TabState[] = [];
      let current: TabState;
      let blocked: CdpRefusalV1 | undefined;
      let released = false;
      /** A tab a page has just opened, until Teyrin has hold of it. */
      let arriving: Promise<void> | undefined;
      /** A page has asked for a tab that is not here yet. */
      let opening = false;

      const adopt = async (tab: CdpTabV1): Promise<TabState> => {
        const known = tabs.find((entry) => entry.tab.id === tab.id);
        if (known) return known;
        const state: TabState = {
          inFlight: new Set(),
          loading: undefined,
          mainFrame: undefined,
          navigations: 0,
          nextRef: 1,
          nonce: undefined,
          off: tab.on((method, params) => observe(state, method, params)),
          snapshotNavigations: -1,
          tab,
        };
        tabs.push(state);
        await Promise.all([
          tab.send("Page.enable"),
          tab.send("Network.enable", { maxTotalBufferSize: 0 }),
          tab.send("Runtime.enable"),
          // A page in the background still behaves as if it were in use.
          tab
            .send("Emulation.setFocusEmulationEnabled", { enabled: true })
            .catch(() => undefined),
        ]);
        const { frameTree } = (await tab.send("Page.getFrameTree")) as {
          frameTree: { frame: { id: string } };
        };
        state.mainFrame = frameTree.frame.id;
        return state;
      };

      function observe(
        state: TabState,
        method: string,
        params: CdpParams,
      ): void {
        const requestId = String(params["requestId"] ?? "");
        switch (method) {
          case "Network.requestWillBeSent": {
            const type = params["type"];
            if (type === "Document") {
              if (params["frameId"] === state.mainFrame) {
                state.loading = requestId;
              }
            } else if (type === "Fetch" || type === "XHR") {
              state.inFlight.add(requestId);
            }
            return;
          }
          case "Network.loadingFinished":
          case "Network.loadingFailed":
            state.inFlight.delete(requestId);
            if (
              method === "Network.loadingFailed" &&
              state.loading === requestId
            ) {
              state.loading = undefined;
            }
            return;
          case "Page.frameNavigated":
          case "Page.navigatedWithinDocument": {
            const frame = params["frame"] as
              { id: string; parentId?: string } | undefined;
            if (frame) {
              if (frame.parentId) return;
              state.mainFrame = frame.id;
              state.inFlight.clear();
              state.loading = undefined;
            } else if (params["frameId"] !== state.mainFrame) return;
            state.navigations += 1;
            return;
          }
          case "Page.windowOpen":
            opening = true;
            return;
          case "Page.javascriptDialogOpening":
            // Never let a page's own dialog hold everything up. Leaving is
            // allowed; anything else is answered "no".
            void state.tab
              .send("Page.handleJavaScriptDialog", {
                accept: params["type"] === "beforeunload",
              })
              .catch(() => undefined);
            return;
        }
      }

      /** Runs a script in Teyrin's own world of the page. */
      const evaluate = async <T>(
        script: string,
        state: TabState = current,
        handle = false,
      ): Promise<T> => {
        for (let attempt = 0; ; attempt += 1) {
          try {
            const world = await state.tab.send("Page.createIsolatedWorld", {
              frameId: state.mainFrame,
              worldName: "teyrin",
            });
            const reply = (await state.tab.send("Runtime.evaluate", {
              awaitPromise: true,
              contextId: world["executionContextId"],
              expression: script,
              returnByValue: !handle,
            })) as {
              exceptionDetails?: {
                exception?: { description?: string };
                text?: string;
              };
              result: { objectId?: string; value?: unknown };
            };
            if (reply.exceptionDetails) {
              throw new Error(
                (
                  reply.exceptionDetails.exception?.description ??
                  reply.exceptionDetails.text ??
                  "The page script failed."
                )
                  .split("\n", 1)[0]!
                  .slice(0, 300),
              );
            }
            return (handle ? reply.result.objectId : reply.result.value) as T;
          } catch (error) {
            // The page moved on while the script was on its way in.
            const movedOn =
              error instanceof Error &&
              /context|navigated|No frame|destroyed/iu.test(error.message);
            if (!movedOn || attempt >= 5 || released) throw error;
            await pause(60);
          }
        }
      };

      const whereNow = async (state: TabState = current) => {
        const history = (await state.tab.send("Page.getNavigationHistory")) as {
          currentIndex: number;
          entries: { title: string; url: string }[];
        };
        const entry = history.entries[history.currentIndex];
        const title = await evaluate<string>("document.title", state).catch(
          () => entry?.title ?? "",
        );
        return { title, url: entry?.url ?? "about:blank" };
      };

      const throwIfBlocked = (): void => {
        const found = blocked;
        blocked = undefined;
        if (found?.needsOwner) throw new Error(found.reason);
        if (found) throw new BlockedNavigationError(found.url, found.reason);
      };

      const ready = async (state: TabState): Promise<void> => {
        const deadline = Date.now() + 10_000;
        while (Date.now() < deadline) {
          const at = await evaluate<string>("document.readyState", state).catch(
            () => "loading",
          );
          if (at !== "loading") return;
          await pause(25);
        }
      };

      const settle = async (): Promise<void> => {
        const state = current;
        const before = state.navigations;
        let settling = true;
        const drawFrame = state.tab.drawFrame;
        let initialFrames: Promise<void> | undefined;
        if (drawFrame) {
          let resolveInitial!: () => void;
          initialFrames = new Promise<void>((resolve) => {
            resolveInitial = resolve;
          });
          void (async () => {
            let frames = 0;
            try {
              while (settling) {
                await drawFrame().catch(() => pause(50));
                frames += 1;
                if (frames >= 2) resolveInitial();
                await pause(15);
              }
            } finally {
              resolveInitial();
            }
          })();
        }
        try {
          if (initialFrames) {
            // A page on its way out never draws again, so it is not waited for.
            const leaving = async () => {
              while (
                settling &&
                state.loading === undefined &&
                state.navigations === before
              ) {
                await pause(10);
              }
            };
            await Promise.race([initialFrames, leaving(), pause(600)]);
          }
          await settlePage({
            busy: () => state.inFlight.size > 0,
            navigating: () => state.loading !== undefined,
            quiet: () =>
              Promise.race([
                evaluate(pageQuietScript(60, 500), state).catch(
                  () => undefined,
                ),
                pause(700),
              ]),
          });
        } finally {
          settling = false;
        }
        if (state.navigations > before) await ready(state);
      };

      const act = async (run: () => Promise<unknown>): Promise<void> => {
        const before = current;
        const { navigations } = before;
        blocked = undefined;
        opening = false;
        before.inFlight.clear();
        before.loading = undefined;
        host.allowTabs(tabs.length < MAX_BROWSER_TABS);
        try {
          await run();
          await settle();
          const deadline = Date.now() + 3_000;
          while (
            opening &&
            !arriving &&
            !blocked &&
            tabs.length < MAX_BROWSER_TABS &&
            Date.now() < deadline
          ) {
            await pause(20);
          }
          await arriving;
          if (current !== before) await settle();
          else if (before.navigations > navigations) await ready(before);
        } catch (error) {
          throwIfBlocked();
          throw error;
        } finally {
          host.allowTabs(false);
          arriving = undefined;
        }
        throwIfBlocked();
      };

      const load = async (state: TabState, url: string): Promise<void> => {
        blocked = undefined;
        state.nonce = undefined;
        state.tab.expectNavigation(url);
        const before = state.navigations;
        const deadline = Date.now() + LOAD_TIMEOUT_MS;
        const reply = await within<CdpParams>(
          state.tab.send("Page.navigate", { url }),
          LOAD_TIMEOUT_MS,
          () => ({ errorText: "it took too long to answer" }),
        );
        throwIfBlocked();
        const failure = reply["errorText"];
        // A page that turns into a download reports itself as aborted.
        if (typeof failure === "string" && failure) {
          throw new Error(`The page did not load (${failure}).`);
        }
        while (state.navigations === before && Date.now() < deadline) {
          throwIfBlocked();
          await pause(15);
        }
        await ready(state);
        throwIfBlocked();
      };

      /** A numbered reference only means something on the page it came from. */
      const checkRef = async (selector: string): Promise<void> => {
        const ref = /data-teyrin-ref=["']([a-z0-9]+)-\d+["']/iu.exec(selector);
        if (!ref) return;
        if (
          ref[1] !== current.nonce ||
          current.navigations !== current.snapshotNavigations ||
          !(await evaluate<boolean>(elementExistsScript(selector, true)))
        ) {
          throw new Error(STALE);
        }
      };

      const findPoint = async (selector: string) => {
        await checkRef(selector);
        return evaluate<{ reason?: string; x?: number; y?: number }>(
          clickPointScript(selector),
        );
      };

      const pointAt = async (selector: string) => {
        const found = await findPoint(selector);
        if (found.x === undefined || found.y === undefined) {
          throw new Error(
            POINT_PROBLEMS[found.reason ?? "missing"] ??
              POINT_PROBLEMS["missing"],
          );
        }
        return { x: found.x, y: found.y };
      };

      const mouse = (type: string, at: { x: number; y: number }) =>
        current.tab.send("Input.dispatchMouseEvent", {
          ...at,
          ...(type === "mouseMoved"
            ? { button: "none" }
            : { button: "left", clickCount: 1 }),
          type,
        });

      const clickAt = async (selector: string): Promise<void> => {
        const found = await findPoint(selector);
        // Behind a cookie or donation banner: press the control itself, so the
        // click still reaches it and never the banner.
        if (
          found.reason === "covered" &&
          (await evaluate<string>(pressElementScript(selector))) === "pressed"
        ) {
          return;
        }
        if (found.x === undefined || found.y === undefined) {
          throw new Error(
            POINT_PROBLEMS[found.reason ?? "missing"] ??
              POINT_PROBLEMS["missing"],
          );
        }
        const at = { x: found.x, y: found.y };
        await mouse("mouseMoved", at);
        await mouse("mousePressed", at);
        await mouse("mouseReleased", at);
      };

      const pressKey = async (combination: string): Promise<void> => {
        const parts = combination.split("+");
        const key = keyFor(parts.pop()!);
        const modifiers = parts.reduce(
          (sum, part) => sum | (MODIFIERS[part] ?? 0),
          0,
        );
        // A shortcut must not also type its letter.
        const types = key.text !== undefined && (modifiers & 7) === 0;
        const event = {
          code: key.code,
          key: key.key,
          modifiers,
          nativeVirtualKeyCode: key.keyCode,
          windowsVirtualKeyCode: key.keyCode,
        };
        await current.tab.send("Input.dispatchKeyEvent", {
          ...event,
          ...(types ? { text: key.text, unmodifiedText: key.text } : {}),
          type: types ? "keyDown" : "rawKeyDown",
        });
        await current.tab.send("Input.dispatchKeyEvent", {
          ...event,
          type: "keyUp",
        });
      };

      const requireTab = (index: number): TabState => {
        const found = tabs[index - 1];
        if (!found) {
          throw new Error(
            `There is no tab ${index}. ${tabs.length} tab${tabs.length === 1 ? " is" : "s are"} open.`,
          );
        }
        return found;
      };

      const forget = (state: TabState): void => {
        state.off();
        const at = tabs.indexOf(state);
        if (at >= 0) tabs.splice(at, 1);
        if (current === state && tabs.length > 0) current = tabs.at(-1)!;
      };

      const offs = [
        host.onBlocked((refusal) => {
          blocked = refusal;
        }),
        host.onTab((tab) => {
          arriving = adopt(tab).then(
            (state) => {
              current = state;
            },
            () => undefined,
          );
        }),
        host.onTabClosed((tab) => {
          const state = tabs.find((entry) => entry.tab.id === tab.id);
          if (state) forget(state);
        }),
      ];

      const release = async (): Promise<void> => {
        if (released) return;
        released = true;
        for (const off of offs) off();
        for (const state of tabs) state.off();
        await host.release();
      };

      try {
        const open = host.tabs.length > 0 ? host.tabs : [await host.openTab()];
        for (const tab of open.slice(0, MAX_BROWSER_TABS)) await adopt(tab);
        current = tabs[0]!;
      } catch (error) {
        await release();
        throw error;
      }

      const perform = async (
        action: BrowserActionV1,
        actionSignal?: AbortSignal,
      ) => {
        switch (action.kind) {
          case "history": {
            const state = current;
            const history = (await state.tab.send(
              "Page.getNavigationHistory",
            )) as { currentIndex: number; entries: { id: number }[] };
            const target =
              history.entries[
                history.currentIndex + (action.direction === "back" ? -1 : 1)
              ];
            if (action.direction !== "reload" && !target) {
              throw new Error(`There is no page to go ${action.direction} to.`);
            }
            await act(async () => {
              const before = state.navigations;
              if (action.direction === "reload") {
                await state.tab.send("Page.reload");
              } else {
                await state.tab.send("Page.navigateToHistoryEntry", {
                  entryId: target!.id,
                });
              }
              const deadline = Date.now() + 10_000;
              while (state.navigations === before && Date.now() < deadline) {
                await pause(15);
              }
            });
            return whereNow();
          }
          case "hover":
            await act(async () =>
              mouse("mouseMoved", await pointAt(action.selector)),
            );
            return whereNow();
          case "press":
            await act(async () => {
              if (action.selector) {
                await checkRef(action.selector);
                if (!(await evaluate<boolean>(focusScript(action.selector)))) {
                  throw new Error(POINT_PROBLEMS["missing"]);
                }
              }
              await pressKey(action.key);
            });
            return whereNow();
          case "scroll": {
            if (action.selector) await checkRef(action.selector);
            let position: string | undefined;
            await act(async () => {
              position = await evaluate<string | undefined>(
                scrollScript(
                  action.direction,
                  action.pages,
                  action.selector,
                  true,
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
              await pause(action.seconds * 1_000);
              return whereNow();
            }
            const script = waitConditionScript(action, true);
            for (;;) {
              actionSignal?.throwIfAborted();
              if (await evaluate<boolean>(script).catch(() => false)) {
                return {
                  ...(await whereNow()),
                  detail: `"${wanted.slice(0, 80)}" is there now.`,
                };
              }
              if (Date.now() >= deadline) {
                return {
                  ...(await whereNow()),
                  detail: `"${wanted.slice(0, 80)}" did not appear within ${action.seconds} seconds.`,
                };
              }
              await pause(100);
            }
          }
          case "tab_close": {
            const closing = requireTab(action.index);
            if (tabs.length === 1) {
              throw new Error(
                "That is the only tab. Use browser.close to finish.",
              );
            }
            await closing.tab.close();
            forget(closing);
            await current.tab.activate();
            return whereNow();
          }
          case "tab_new": {
            if (tabs.length >= MAX_BROWSER_TABS) {
              throw new Error(
                `${MAX_BROWSER_TABS} tabs are already open. Close one first.`,
              );
            }
            current = await adopt(await host.openTab());
            await load(current, action.url);
            return whereNow();
          }
          case "tab_select":
            current = requireTab(action.index);
            await current.tab.activate();
            return whereNow();
          case "upload": {
            await checkRef(action.selector);
            const field = await evaluate<string | undefined>(
              onElementScript(
                action.selector,
                'return el && el.tagName === "INPUT" && el.type === "file" ? el : null;',
                true,
              ),
              current,
              true,
            );
            if (!field) throw new Error("That is not a file field.");
            await act(() =>
              current.tab.send("DOM.setFileInputFiles", {
                files: [...action.files],
                objectId: field,
              }),
            );
            return whereNow();
          }
          case "download": {
            if (!host.saveNextDownload) {
              throw new Error("This browser cannot save files for Teyrin.");
            }
            const saving = host.saveNextDownload(action);
            try {
              await act(() => clickAt(action.selector));
              const file = await within(saving.file, 20_000, () => {
                throw new Error("Nothing was downloaded.");
              });
              return { ...(await whereNow()), file };
            } finally {
              saving.cancel();
            }
          }
        }
      };

      return {
        async click(selector) {
          await act(() => clickAt(selector));
          return whereNow();
        },
        close: release,
        async goto(url) {
          await load(current, url);
          const text = await evaluate<string>(
            '(document.body ? document.body.innerText : "").slice(0, 12000)',
          );
          return { ...(await whereNow()), text };
        },
        async inspectElement(selector) {
          await checkRef(selector);
          return evaluate<BrowserElementMetadataV1 | undefined>(
            inspectElementScript(selector, true),
          );
        },
        perform,
        async readPage(_signal, readOptions) {
          const state = current;
          const keep =
            readOptions?.keepRefs === true &&
            state.nonce !== undefined &&
            state.navigations === state.snapshotNavigations;
          const nonce = keep
            ? state.nonce!
            : Math.random().toString(36).slice(2, 8).padEnd(6, "0");
          const { navigations } = state;
          const snapshot = await evaluate<{
            elements: BrowserInteractiveElementV1[];
            nextRef: number;
            text: string;
            uninspectableAreas: string[];
          }>(
            pageSnapshotScript(nonce, keep ? state.nextRef : undefined),
            state,
          );
          state.nonce = nonce;
          state.nextRef = snapshot.nextRef;
          state.snapshotNavigations = navigations;
          return {
            ...(await whereNow(state)),
            elements: snapshot.elements,
            snapshotNonce: nonce,
            text: snapshot.text,
            ...(snapshot.uninspectableAreas.length > 0
              ? { uninspectableAreas: snapshot.uninspectableAreas }
              : {}),
          };
        },
        async screenshot() {
          const size = await evaluate<{
            height: number;
            ratio: number;
            width: number;
          }>(
            "({ height: innerHeight, ratio: devicePixelRatio || 1, width: innerWidth })",
          );
          const { data } = await current.tab.send("Page.captureScreenshot", {
            // One image pixel per page pixel, whatever the display.
            clip: {
              height: size.height,
              scale: 1 / size.ratio,
              width: size.width,
              ...(await evaluate<{ x: number; y: number }>(
                "({ x: scrollX, y: scrollY })",
              )),
            },
            format: "png",
          });
          return {
            ...(await whereNow()),
            height: size.height,
            png: Buffer.from(String(data), "base64"),
            width: size.width,
          };
        },
        async submit(selector) {
          await checkRef(selector);
          await act(async () => {
            const submitted = await evaluate<boolean>(
              submitFormScript(selector, true),
            );
            if (!submitted) await clickAt(selector);
          });
          return whereNow();
        },
        async tabs() {
          return Promise.all(
            tabs.map(async (state, index) => ({
              active: state === current,
              index: index + 1,
              ...(await whereNow(state)),
            })),
          );
        },
        async type(selector, text, typeOptions) {
          await checkRef(selector);
          const outcome = await evaluate<
            string | { readonly options: readonly string[] }
          >(prepareFieldScript(selector, text, typeOptions?.clear !== false));
          if (typeof outcome === "object") {
            throw new Error(
              `"${text.slice(0, 60)}" is not one of this dropdown's options: ${outcome.options.join(", ")}.`,
            );
          }
          if (outcome === "rejected") {
            throw new Error(
              `"${text.slice(0, 60)}" is not a value this field accepts. Dates are written as 2027-01-31 and times as 14:30.`,
            );
          }
          if (outcome === "not_field") {
            throw new Error("That element does not take text.");
          }
          if (outcome === "missing" || outcome === "disabled") {
            throw new Error(POINT_PROBLEMS[outcome]);
          }
          if (outcome === "ready") {
            if (text) await current.tab.send("Input.insertText", { text });
            else if (typeOptions?.clear !== false) await pressKey("Backspace");
          }
          return whereNow();
        },
      };
    },
  };
}
