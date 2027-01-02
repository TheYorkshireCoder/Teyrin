/**
 * Prints a self-contained HTML page to PDF with Electron's own Chromium, so
 * documents look the same on macOS and Windows with nothing extra installed.
 *
 * The page renders in a hidden, sandboxed window with scripts off, in its own
 * session that refuses every request except the page itself; it can reach no
 * file, network or IPC (Rule 5).
 */
import { randomUUID } from "node:crypto";

import * as electronRuntime from "electron";

export interface HtmlPdfChromeV1 {
  readonly footerTemplate: string;
  readonly headerTemplate: string;
}

export type HtmlPdfRendererV1 = (
  html: string,
  chrome: HtmlPdfChromeV1,
  signal?: AbortSignal,
) => Promise<Uint8Array | undefined>;

const RENDER_TIMEOUT_MS = 30_000;
const MAX_HTML_BYTES = 48 * 1024 * 1024;
/** Pages are handed over in memory: a link this long would not load. */
const PAGE_SCHEME = "teyrin-page";
const PARTITION = "teyrin-pdf-render";
const PAINT_SETTLE_MS = 200;
const PAINT_WAIT_MS = 8_000;

export type HtmlPngRendererV1 = (
  html: string,
  size: {
    readonly height: number;
    /** Dots per pixel, so a preview stays sharp when it is enlarged. */
    readonly scale?: 1 | 2;
    readonly width: number;
  },
  signal?: AbortSignal,
) => Promise<Uint8Array | undefined>;

interface ElectronRenderRuntime {
  readonly BrowserWindow: typeof electronRuntime.BrowserWindow;
  readonly session: typeof electronRuntime.session;
}

function electronRenderRuntime(): ElectronRenderRuntime | undefined {
  const runtime = electronRuntime as unknown as {
    readonly BrowserWindow?: typeof electronRuntime.BrowserWindow;
    readonly session?: typeof electronRuntime.session;
  };
  const { BrowserWindow, session } = runtime;
  if (typeof BrowserWindow !== "function" || !session) return undefined;
  return { BrowserWindow, session };
}

let guardedSession = false;
const waitingPages = new Map<string, string>();

/**
 * Loads the page in a hidden, script-free, sandboxed window whose session
 * refuses every request but the page itself, runs `use`, then destroys it.
 */
async function withRenderWindow<T>(
  runtime: ElectronRenderRuntime,
  html: string,
  size: {
    readonly height: number;
    readonly width: number;
    readonly offscreen?: boolean;
    readonly scale?: 1 | 2;
  },
  signal: AbortSignal | undefined,
  use: (window: electronRuntime.BrowserWindow) => Promise<T>,
): Promise<T | undefined> {
  if (signal?.aborted) return undefined;
  if (html.length > MAX_HTML_BYTES) return undefined;
  const pageId = randomUUID();
  const url = `${PAGE_SCHEME}://${pageId}/`;
  const renderSession = runtime.session.fromPartition(PARTITION, {
    cache: false,
  });
  if (!guardedSession) {
    guardedSession = true;
    renderSession.protocol.handle(PAGE_SCHEME, (request) => {
      const known = waitingPages.get(new URL(request.url).host);
      return known === undefined
        ? new Response(null, { status: 404 })
        : new Response(known, {
            headers: {
              "content-type": "text/html; charset=utf-8",
              "content-security-policy":
                "default-src 'none'; img-src data:; font-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'",
            },
          });
    });
    renderSession.webRequest.onBeforeRequest((details, respond) => {
      respond({
        cancel:
          !details.url.startsWith("data:") &&
          !(
            details.resourceType === "mainFrame" &&
            details.url.startsWith(`${PAGE_SCHEME}://`)
          ),
      });
    });
    renderSession.setPermissionRequestHandler((_wc, _p, respond) =>
      respond(false),
    );
  }
  const window = new runtime.BrowserWindow({
    height: size.height,
    show: false,
    useContentSize: true,
    webPreferences: {
      contextIsolation: true,
      javascript: false,
      nodeIntegration: false,
      ...(size.offscreen
        ? { offscreen: { deviceScaleFactor: size.scale ?? 1 } }
        : {}),
      sandbox: true,
      session: renderSession,
      spellcheck: false,
      webSecurity: true,
    },
    width: size.width,
  });
  window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  window.webContents.on("will-navigate", (event) => event.preventDefault());
  const abort = () => {
    if (!window.isDestroyed()) window.destroy();
  };
  signal?.addEventListener("abort", abort, { once: true });
  const timer = setTimeout(abort, RENDER_TIMEOUT_MS);
  waitingPages.set(pageId, html);
  try {
    await window.loadURL(url);
    if (window.isDestroyed()) return undefined;
    return await use(window);
  } catch {
    return undefined;
  } finally {
    waitingPages.delete(pageId);
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
    abort();
  }
}

export function createElectronHtmlPdfRenderer(): HtmlPdfRendererV1 | undefined {
  const runtime = electronRenderRuntime();
  if (!runtime) return undefined;
  return (html, chrome, signal) =>
    withRenderWindow(
      runtime,
      html,
      { height: 1123, width: 794 },
      signal,
      async (window) =>
        new Uint8Array(
          await window.webContents.printToPDF({
            displayHeaderFooter: Boolean(
              chrome.headerTemplate || chrome.footerTemplate,
            ),
            footerTemplate: chrome.footerTemplate,
            headerTemplate: chrome.headerTemplate,
            pageSize: "A4",
            preferCSSPageSize: true,
            printBackground: true,
          }),
        ),
    );
}

/**
 * Draws a page of HTML to a PNG (M10): how Office previews are made in-app,
 * with nothing installed. Same locked-down window as the PDF renderer, drawn
 * offscreen so a hidden window still paints.
 */
export function createElectronHtmlPngRenderer(): HtmlPngRendererV1 | undefined {
  const runtime = electronRenderRuntime();
  if (!runtime) return undefined;
  return (html, size, signal) =>
    withRenderWindow(
      runtime,
      html,
      { ...size, offscreen: true },
      signal,
      (window) =>
        new Promise<Uint8Array | undefined>((resolve) => {
          const contents = window.webContents;
          let latest: electronRuntime.NativeImage | undefined;
          let quiet: ReturnType<typeof setTimeout> | undefined;
          const finish = () => {
            clearTimeout(giveUp);
            if (quiet) clearTimeout(quiet);
            contents.removeListener("paint", onPaint);
            contents.removeListener("destroyed", finish);
            try {
              resolve(latest && new Uint8Array(latest.toPNG()));
            } catch {
              resolve(undefined);
            }
          };
          const onPaint = (
            _event: unknown,
            _dirty: unknown,
            image: electronRuntime.NativeImage,
          ) => {
            if (image.isEmpty()) return;
            const frame = image.getSize();
            if (frame.width < 2 || frame.height < 2) return;
            latest = image;
            if (quiet) clearTimeout(quiet);
            quiet = setTimeout(finish, PAINT_SETTLE_MS);
          };
          const giveUp = setTimeout(finish, PAINT_WAIT_MS);
          contents.once("destroyed", finish);
          contents.on("paint", onPaint);
          // Request a fresh frame after load so the initial empty window
          // cannot be mistaken for a document preview.
          try {
            contents.invalidate();
          } catch {
            finish();
          }
        }),
    );
}
