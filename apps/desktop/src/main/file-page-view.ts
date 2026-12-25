/**
 * Draws a page of the person's PDF, or part of one, so a model can look at a
 * drawing instead of reading only its words; fills in PDF forms; and finds
 * the exact corners behind points on a drawing, to measure it. It uses the pdf.js already in
 * the app, so it works on every computer with nothing installed.
 *
 * The file is untrusted. It is drawn in a hidden, sandboxed window with no
 * preload and no Node, in its own session that can load only pdf.js, its
 * fonts and that one file; it can reach no other file, the network or IPC
 * (Rule 5).
 */
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

import * as electronRuntime from "electron";

/** Percentages of the page from its top left corner. */
export interface PageAreaV1 {
  readonly height: number;
  readonly left: number;
  readonly top: number;
  readonly width: number;
}

export interface FilePageViewV1 {
  readonly bytes: Uint8Array;
  /** The whole page, in millimetres. Absent for a photo or picture. */
  readonly pageMm?: { readonly height: number; readonly width: number };
  readonly mediaType: "image/jpeg" | "image/png";
  readonly pageCount: number;
}

export type FilePageViewerV1 = (
  file: {
    readonly bytes: Uint8Array;
    readonly mediaType:
      | "application/pdf"
      | "image/gif"
      | "image/jpeg"
      | "image/png"
      | "image/webp";
  },
  options: { readonly area: PageAreaV1; readonly page: number },
  signal?: AbortSignal,
) => Promise<FilePageViewV1 | undefined>;

const SCHEME = "teyrin-file-view";
const PARTITION = "teyrin-file-view";
const VIEW_TIMEOUT_MS = 45_000;
/** Longest side of the picture: about the most that models look at. */
const LONGEST_SIDE = 2_000;
const MAX_VIEW_BYTES = 1_400_000;
const LIBRARY_FILE =
  /^\/(?:cmaps|iccs|standard_fonts|wasm)\/[A-Za-z0-9_-]+(?:\.[A-Za-z0-9]+)*$/u;
const PAGE_POLICY =
  "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self'; connect-src 'self'; img-src 'self' blob: data:; font-src blob: data:; style-src 'unsafe-inline'";

/** Runs in the sandboxed window. */
const VIEW_SCRIPT = `
// A hidden window gets no animation frames, and pdf.js waits for them.
window.requestAnimationFrame = (step) => setTimeout(() => step(performance.now()), 0);
const encode = async (canvas, limit) => {
  for (const [type, quality] of [["image/png"], ["image/jpeg", 0.88], ["image/jpeg", 0.7], ["image/jpeg", 0.5]]) {
    const blob = await new Promise((done) => canvas.toBlob(done, type, quality));
    if (!blob || (blob.size > limit && quality !== 0.5)) continue;
    const bytes = new Uint8Array(await blob.arrayBuffer());
    let text = "";
    for (let at = 0; at < bytes.length; at += 32768)
      text += String.fromCharCode(...bytes.subarray(at, at + 32768));
    return { data: btoa(text), type };
  }
  throw new Error("The page could not be saved as a picture.");
};
const sheet = (width, height) => {
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(width));
  canvas.height = Math.max(1, Math.round(height));
  const context = canvas.getContext("2d");
  context.fillStyle = "#fff";
  context.fillRect(0, 0, canvas.width, canvas.height);
  return { canvas, context };
};
export const view = async ({ area, kind, limit, longest, page: number }) => {
  if (kind !== "application/pdf") {
    const picture = await createImageBitmap(await (await fetch("/file")).blob());
    const width = (picture.width * area.width) / 100;
    const height = (picture.height * area.height) / 100;
    const scale = Math.min(1, longest / Math.max(width, height));
    const { canvas, context } = sheet(width * scale, height * scale);
    context.drawImage(picture, (picture.width * area.left) / 100, (picture.height * area.top) / 100, width, height, 0, 0, canvas.width, canvas.height);
    return { ...(await encode(canvas, limit)), pages: 1 };
  }
  const { file } = await open();
  if (number > file.numPages) return { pages: file.numPages };
  const page = await file.getPage(number);
  return { ...(await draw(page, area, longest, limit)), pages: file.numPages };
};
const open = async () => {
  const pdfjs = await import("/pdf.mjs");
  pdfjs.GlobalWorkerOptions.workerSrc = "/pdf.worker.mjs";
  const loading = pdfjs.getDocument({
    cMapPacked: true,
    cMapUrl: "/cmaps/",
    data: new Uint8Array(await (await fetch("/file")).arrayBuffer()),
    enableXfa: false,
    iccUrl: "/iccs/",
    isEvalSupported: false,
    standardFontDataUrl: "/standard_fonts/",
    stopAtErrors: false,
    verbosity: 0,
    wasmUrl: "/wasm/",
  });
  return { file: await loading.promise, pdfjs };
};
const draw = async (page, area, longest, limit, over) => {
  const whole = page.getViewport({ scale: 1 });
  const width = (whole.width * area.width) / 100;
  const height = (whole.height * area.height) / 100;
  const scale = Math.min(20, longest / Math.max(width, height));
  const { canvas, context } = sheet(width * scale, height * scale);
  await page.render({
    background: "#fff",
    canvas,
    canvasContext: context,
    viewport: page.getViewport({
      offsetX: (-whole.width * scale * area.left) / 100,
      offsetY: (-whole.height * scale * area.top) / 100,
      scale,
    }),
  }).promise;
  over?.(context, (x, y) => [
    (x - (whole.width * area.left) / 100) * scale,
    (y - (whole.height * area.top) / 100) * scale,
  ]);
  const unit = (25.4 / 72) * page.userUnit;
  return {
    ...(await encode(canvas, limit)),
    pageMm: { height: whole.height * unit, width: whole.width * unit },
  };
};
const tidy = (text) => String(text ?? "").normalize("NFKC").toLowerCase().replace(/[\\s*:：._…]+/gu, " ").trim();
const YES = /^(?:yes|y|true|on|x|✓|✔|☑|☒|1|ja|oui|sí|si|sim|sì|да|tak|evet|نعم|是|はい|예|네|हाँ)$/iu;
const toBase64 = (bytes) => {
  let text = "";
  for (let at = 0; at < bytes.length; at += 32768)
    text += String.fromCharCode(...bytes.subarray(at, at + 32768));
  return btoa(text);
};
/** Text lines of a page, each letter knowing where it is printed. */
const printedLines = async (page) => {
  const { items } = await page.getTextContent();
  const lines = [[]];
  for (const item of items) {
    if (!("str" in item)) continue;
    if (item.str) lines.at(-1).push(item);
    if (item.hasEOL) lines.push([]);
  }
  return lines.filter((line) => line.length);
};
const INK = [16, 32, 96];
export const fill = async ({ fields, texts }) => {
  const { file } = await open();
  const storage = file.annotationStorage;
  const groups = [...((await file.getFieldObjects()) ?? [])].map(
    ([name, all]) => ({ name, parts: all.filter((one) => one.type && one.type !== "button" && one.type !== "signature") }),
  ).filter((one) => one.parts.length);
  // The words shown when pointing at a field are often clearer than its name.
  const hints = new Map();
  if (groups.length)
    for (let number = 1; number <= Math.min(file.numPages, 500); number += 1)
      for (const note of await (await file.getPage(number)).getAnnotations())
        if (note.alternativeText) hints.set(note.id, note.alternativeText);
  const missing = [];
  const problems = [];
  let filled = 0;
  const groupFor = (name) => {
    const key = tidy(name);
    const same = (one) => one && tidy(one) === key;
    return (
      groups.find((one) => one.name === name) ??
      groups.find((one) => same(one.name)) ??
      groups.find((one) => one.parts.some((part) => same(hints.get(part.id)))) ??
      groups.find((one) => same(one.name.split(".").at(-1)))
    );
  };
  // Words meant for beside a label belong in that label's field, if it has one.
  const inField = (one) => one.find && !one.occurrence && groupFor(one.find);
  const loose = texts.filter((one) => !inField(one));
  for (const { name, value } of [...fields, ...texts.filter(inField).map((one) => ({ name: one.find, value: one.text }))]) {
    const group = groupFor(name);
    if (!group) {
      missing.push(name);
      continue;
    }
    const parts = group.parts.filter((one) => one.editable !== false);
    const first = parts[0];
    if (!first) {
      problems.push(name + " is locked");
      continue;
    }
    if (first.type === "checkbox" || first.type === "radiobutton") {
      const wanted = tidy(value);
      const chosen = parts.filter((one) => tidy(one.exportValues) === wanted || tidy(hints.get(one.id)) === wanted);
      const on = chosen.length ? chosen : YES.test(value.trim()) && parts.length === 1 ? parts : [];
      const off = parts.length === 1 && !on.length;
      if (!on.length && !off) {
        problems.push(name + " takes one of: " + parts.map((one) => hints.get(one.id) ?? one.exportValues).join("; "));
        continue;
      }
      for (const one of parts) storage.setValue(one.id, { value: on.includes(one) });
    } else if (first.items) {
      const item = first.items.find((one) => tidy(one.displayValue) === tidy(value) || tidy(one.exportValue) === tidy(value));
      if (!item && first.type === "listbox") {
        problems.push(name + " takes one of: " + first.items.slice(0, 40).map((one) => one.displayValue).join("; "));
        continue;
      }
      if (!item && !first.editable) continue;
      for (const one of parts) storage.setValue(one.id, { value: item ? item.exportValue : value });
    } else {
      if (first.charLimit && [...value].length > first.charLimit) {
        problems.push(name + " holds at most " + first.charLimit + " characters");
        continue;
      }
      for (const one of parts) storage.setValue(one.id, { value });
    }
    filled += 1;
  }
  let placed = 0;
  for (const [index, given] of loose.entries()) {
    const from = given.page ?? 1;
    const to = given.page ?? (given.find ? Math.min(file.numPages, 500) : 1);
    let spot;
    let page;
    for (let number = from; number <= to && number <= file.numPages && !spot; number += 1) {
      page = await file.getPage(number);
      const viewport = page.getViewport({ scale: 1 });
      if (!given.find) {
        spot = { size: 10, x: (viewport.width * given.left) / 100, y: (viewport.height * given.top) / 100 };
        break;
      }
      const key = given.find.normalize("NFKC").toLowerCase().replace(/\\s+/gu, "");
      let nth = given.occurrence ?? 1;
      for (const line of await printedLines(page)) {
        const letters = line.flatMap((item) => [...item.str].map((letter, at, all) => ({ end: (at + 1) / all.length, item, letter: letter.normalize("NFKC").toLowerCase() }))).filter((one) => one.letter.trim());
        // One letter can become two (ﬁ), so count what came before it.
        const starts = [];
        let joined = "";
        for (const one of letters) {
          starts.push(joined.length);
          joined += one.letter;
        }
        let at = -1;
        do at = joined.indexOf(key, at + 1);
        while (at >= 0 && (nth -= 1) > 0);
        if (at < 0) continue;
        const last = starts.findLastIndex((start) => start < at + key.length);
        const { end, item } = letters[last];
        // An answer in Arabic or Hebrew goes to the left of its label.
        const back = item.dir === "rtl";
        const along = item.width * (back ? 1 - end : end);
        const [a, b, c, d, e, f] = item.transform;
        const length = Math.hypot(a, b) || 1;
        const [x, y] = viewport.convertToViewportPoint(e + (a / length) * along, f + (b / length) * along);
        const size = Math.hypot(c, d);
        const print = Math.min(12, Math.max(7, size));
        spot = { back, size: print, x: back ? x - 5 : x + 5, y: y - print };
        break;
      }
    }
    if (!spot) {
      missing.push(given.find ?? "page " + given.page);
      continue;
    }
    const viewport = page.getViewport({ scale: 1 });
    const size = given.size ?? spot.size;
    const font = "Helvetica, Arial, sans-serif";
    const { context } = sheet(1, 1);
    context.font = size + "px " + font;
    const lines = given.text.split("\\n");
    const width = Math.max(...lines.map((line) => context.measureText(line).width)) + size * 0.6;
    const left = Math.max(0, Math.min(spot.back ? spot.x - width : spot.x, viewport.width - width));
    const corners = [viewport.convertToPdfPoint(left, spot.y), viewport.convertToPdfPoint(left + width, spot.y + lines.length * size * 1.35)];
    const place = {
      pageIndex: page.pageNumber - 1,
      rect: [Math.min(corners[0][0], corners[1][0]), Math.min(corners[0][1], corners[1][1]), Math.max(corners[0][0], corners[1][0]), Math.max(corners[0][1], corners[1][1])],
      rotation: page.rotate,
      structTreeParentId: null,
    };
    const name = "pdfjs_internal_editor_" + index;
    if (/^[\\n\\x20-\\x7e\\xa0-\\xff]*$/u.test(given.text))
      storage.setValue(name, { ...place, annotationType: 3, color: INK, fontSize: size, value: given.text });
    else {
      // PDF readers have no letters of their own for most of the world's
      // writing, so those answers go in as a sharp picture.
      const zoom = 6;
      const canvas = document.createElement("canvas");
      canvas.width = Math.ceil(width * zoom);
      canvas.height = Math.ceil(lines.length * size * 1.35 * zoom);
      const pen = canvas.getContext("2d");
      const rtl = /^[^\\p{L}]*[\\p{Script=Arabic}\\p{Script=Hebrew}\\p{Script=Syriac}\\p{Script=Thaana}]/u.test(given.text);
      pen.scale(zoom, zoom);
      pen.font = size + "px " + font;
      pen.fillStyle = "rgb(" + INK.join(",") + ")";
      pen.direction = rtl ? "rtl" : "ltr";
      pen.textAlign = "start";
      lines.forEach((line, at) => pen.fillText(line, rtl ? width : 0, size + at * size * 1.35));
      storage.setValue(name, { ...place, annotationType: 13, bitmap: await createImageBitmap(canvas), bitmapId: name });
    }
    placed += 1;
  }
  const names = groups.map((one) => one.name).slice(0, 400);
  if (!filled && !placed) return { filled, missing, names, placed, problems };
  return { data: toBase64(await file.saveDocument()), filled, missing, names, placed, problems };
};
const LIMIT_POINTS = 600000;
export const measure = async ({ limit, longest, page: number, reach, shapes }) => {
  const { file, pdfjs } = await open();
  if (number > file.numPages) return { pages: file.numPages };
  const page = await file.getPage(number);
  const viewport = page.getViewport({ scale: 1 });
  const { OPS } = pdfjs;
  const list = await page.getOperatorList();
  const xs = [];
  const ys = [];
  let at = viewport.transform;
  const stack = [];
  const times = (m, n) => [m[0] * n[0] + m[2] * n[1], m[1] * n[0] + m[3] * n[1], m[0] * n[2] + m[2] * n[3], m[1] * n[2] + m[3] * n[3], m[0] * n[4] + m[2] * n[5] + m[4], m[1] * n[4] + m[3] * n[5] + m[5]];
  const corner = (x, y) => {
    if (xs.length >= LIMIT_POINTS) return;
    xs.push(at[0] * x + at[2] * y + at[4]);
    ys.push(at[1] * x + at[3] * y + at[5]);
  };
  list.fnArray.forEach((name, index) => {
    const given = list.argsArray[index];
    if (name === OPS.save) stack.push(at);
    else if (name === OPS.restore || name === OPS.paintFormXObjectEnd) at = stack.pop() ?? at;
    else if (name === OPS.transform) at = times(at, given);
    else if (name === OPS.paintFormXObjectBegin) {
      stack.push(at);
      if (given[0]) at = times(at, given[0]);
    } else if (name === OPS.constructPath) {
      const path = given[1]?.[0];
      if (!path) return;
      for (let i = 0; i < path.length; ) {
        const step = path[i];
        i += 1;
        const values = step === 2 ? 6 : step === 3 ? 4 : step === 4 ? 0 : 2;
        if (values) corner(path[i + values - 2], path[i + values - 1]);
        i += values;
      }
    }
  });
  const within = (Math.max(viewport.width, viewport.height) * reach) / 100;
  const found = shapes.map((points) =>
    points.map(([left, top]) => {
      const x = (viewport.width * left) / 100;
      const y = (viewport.height * top) / 100;
      let best = within * within;
      let hit = -1;
      for (let i = 0; i < xs.length; i += 1) {
        const far = (xs[i] - x) ** 2 + (ys[i] - y) ** 2;
        if (far < best) {
          best = far;
          hit = i;
        }
      }
      return hit < 0 ? [x, y, 0] : [xs[hit], ys[hit], 1];
    }),
  );
  const all = found.flat();
  const words = (await printedLines(page)).map((line) => line.map((item) => item.str).join(" "));
  const across = all.map((one) => (one[0] / viewport.width) * 100);
  const down = all.map((one) => (one[1] / viewport.height) * 100);
  const left = Math.max(0, Math.min(...across) - 4);
  const top = Math.max(0, Math.min(...down) - 4);
  const area = { height: Math.min(100, Math.max(...down) + 4) - top, left, top, width: Math.min(100, Math.max(...across) + 4) - left };
  const picture = await draw(page, area, longest, limit, (context, place) => {
    context.lineWidth = 5;
    context.font = "bold 26px Helvetica, Arial, sans-serif";
    found.forEach((points, index) => {
      const colour = ["#d6204e", "#0a66c2", "#118a3e", "#b35900", "#7a2fc4"][index % 5];
      context.strokeStyle = context.fillStyle = colour;
      context.beginPath();
      points.forEach(([x, y], step) => context[step ? "lineTo" : "moveTo"](...place(x, y)));
      if (points.length > 2) context.closePath();
      context.stroke();
      for (const [x, y] of points) context.fillRect(...place(x, y).map((one) => one - 7), 14, 14);
      // The number goes in the middle, clear of the corners.
      const [x, y] = place(...[0, 1].map((axis) => points.reduce((sum, one) => sum + one[axis], 0) / points.length));
      const text = String(index + 1);
      context.lineWidth = 6;
      context.strokeStyle = "#fff";
      context.strokeText(text, x + 10, y - 10);
      context.fillText(text, x + 10, y - 10);
    });
  });
  const unit = (25.4 / 72) * page.userUnit;
  return {
    ...picture,
    pages: file.numPages,
    scales: [...new Set(words.flatMap((line) => line.match(/\\b1\\s*[:：]\\s*\\d{1,3}(?:[ ,]?\\d{3})*\\b(?!\\s*[:：])|\\d+(?:\\s*\\/\\s*\\d+)?\\s*["”]\\s*=\\s*1\\s*['’]\\s*-?\\s*0\\s*["”]/gu) ?? []))].slice(0, 12),
    shapes: found.map((points) => points.map(([x, y, exact]) => [x * unit, y * unit, exact])),
  };
};
`;

/** Must run before the app is ready, or the window can't load its scripts. */
export function registerFileViewScheme(
  protocol: Pick<
    typeof electronRuntime.protocol,
    "registerSchemesAsPrivileged"
  >,
): void {
  protocol.registerSchemesAsPrivileged([
    {
      privileges: { secure: true, standard: true, supportFetchAPI: true },
      scheme: SCHEME,
    },
  ]);
}

const waitingFiles = new Map<string, Uint8Array>();
let guardedSession = false;

function guardSession(session: electronRuntime.Session): void {
  if (guardedSession) return;
  guardedSession = true;
  session.protocol.handle(SCHEME, async (request) => {
    const url = new URL(request.url);
    const file = waitingFiles.get(url.host);
    if (!file) return new Response(null, { status: 404 });
    const reply = (body: BodyInit, type: string) =>
      new Response(body, {
        headers: {
          "content-security-policy": PAGE_POLICY,
          "content-type": type,
          "x-content-type-options": "nosniff",
        },
      });
    if (url.pathname === "/")
      return reply("<!doctype html><title>View</title>", "text/html");
    if (url.pathname === "/view.mjs")
      return reply(VIEW_SCRIPT, "text/javascript");
    if (url.pathname === "/file")
      return reply(new Uint8Array(file), "application/octet-stream");
    const { pdfJsDirectory } = await import("@teyrin/file-extraction");
    const script = /^\/pdf(?:\.worker)?\.mjs$/u.test(url.pathname);
    if (!script && !LIBRARY_FILE.test(url.pathname))
      return new Response(null, { status: 404 });
    try {
      return reply(
        new Uint8Array(
          await readFile(
            join(
              pdfJsDirectory(),
              ...(script ? ["legacy", "build"] : []),
              ...url.pathname.slice(1).split("/"),
            ),
          ),
        ),
        script || url.pathname.endsWith(".js")
          ? "text/javascript"
          : url.pathname.endsWith(".wasm")
            ? "application/wasm"
            : "application/octet-stream",
      );
    } catch {
      return new Response(null, { status: 404 });
    }
  });
  session.webRequest.onBeforeRequest((details, respond) => {
    respond({
      cancel: ![`${SCHEME}:`, "blob:", "data:"].some((allowed) =>
        details.url.startsWith(allowed),
      ),
    });
  });
  session.setPermissionRequestHandler((_contents, _permission, respond) =>
    respond(false),
  );
  session.setPermissionCheckHandler(() => false);
}

/** Checks what the window sent back, which an unusual file could have shaped. */
export function readFileView(value: unknown): FilePageViewV1 | undefined {
  if (!value || typeof value !== "object") return undefined;
  const { data, pageMm, pages, type } = value as Record<string, unknown>;
  if (typeof pages !== "number" || !Number.isSafeInteger(pages) || pages < 1)
    return undefined;
  if (data === undefined)
    return {
      bytes: new Uint8Array(),
      mediaType: "image/png",
      pageCount: pages,
    };
  if (typeof data !== "string" || data.length > MAX_VIEW_BYTES * 2)
    return undefined;
  const bytes = new Uint8Array(Buffer.from(data, "base64"));
  const png = bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e;
  const jpeg = bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  const mediaType = png ? "image/png" : jpeg ? "image/jpeg" : undefined;
  if (!mediaType || type !== mediaType) return undefined;
  const size = pageMm as Record<string, unknown> | undefined;
  return {
    bytes,
    mediaType,
    pageCount: pages,
    ...(typeof size?.["width"] === "number" &&
    typeof size["height"] === "number" &&
    size["width"] > 0 &&
    size["height"] > 0
      ? {
          pageMm: {
            height: Math.round(size["height"]),
            width: Math.round(size["width"]),
          },
        }
      : {}),
  };
}

/** Runs one of the page's own functions on a file, in a window of its own. */
function fileWindowRunner():
  | ((
      task: "fill" | "measure" | "view",
      bytes: Uint8Array,
      options: unknown,
      signal?: AbortSignal,
    ) => Promise<unknown>)
  | undefined {
  const { BrowserWindow, session } = electronRuntime as unknown as Partial<
    typeof electronRuntime
  >;
  if (typeof BrowserWindow !== "function" || !session) return undefined;
  return async (task, bytes, options, signal) => {
    if (signal?.aborted) return undefined;
    const viewSession = session.fromPartition(PARTITION, { cache: false });
    guardSession(viewSession);
    const viewId = randomUUID();
    const window = new BrowserWindow({
      show: false,
      webPreferences: {
        backgroundThrottling: false,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        session: viewSession,
        spellcheck: false,
        webSecurity: true,
      },
    });
    const { webContents } = window;
    webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    webContents.on("will-navigate", (event) => event.preventDefault());
    const close = () => {
      if (!window.isDestroyed()) window.destroy();
    };
    signal?.addEventListener("abort", close, { once: true });
    // A closed window never answers, so waiting on it alone would hang.
    const closed = new Promise<undefined>((resolve) => {
      window.once("closed", () => resolve(undefined));
      webContents.once("render-process-gone", () => resolve(undefined));
    });
    const timer = setTimeout(close, VIEW_TIMEOUT_MS);
    waitingFiles.set(viewId, bytes);
    try {
      const given = JSON.stringify(options);
      const done = window
        .loadURL(`${SCHEME}://${viewId}/`)
        .then(() =>
          webContents.executeJavaScript(
            `import("/view.mjs").then((page) => page.${task}(${given}))`,
          ),
        )
        .catch(() => undefined);
      return await Promise.race([done, closed]);
    } finally {
      waitingFiles.delete(viewId);
      clearTimeout(timer);
      signal?.removeEventListener("abort", close);
      close();
    }
  };
}

export function createElectronFilePageViewer(): FilePageViewerV1 | undefined {
  const run = fileWindowRunner();
  return (
    run &&
    (async (file, { area, page }, signal) =>
      readFileView(
        await run(
          "view",
          file.bytes,
          {
            area,
            kind: file.mediaType,
            limit: MAX_VIEW_BYTES,
            longest: LONGEST_SIDE,
            page,
          },
          signal,
        ),
      ))
  );
}

/** Words to put on a page: after a printed label, or at a place in percent. */
export interface PdfTextV1 {
  readonly find?: string;
  readonly left?: number;
  /** Which match of `find` on the page, when it is printed more than once. */
  readonly occurrence?: number;
  readonly page?: number;
  readonly size?: number;
  readonly text: string;
  readonly top?: number;
}
export interface PdfFillResultV1 {
  /** Missing when nothing could be filled in. */
  readonly bytes?: Uint8Array;
  readonly filled: number;
  readonly missing: readonly string[];
  /** The names of the form's own fields. */
  readonly names: readonly string[];
  readonly placed: number;
  readonly problems: readonly string[];
}
export type PdfFormFillerV1 = (
  bytes: Uint8Array,
  request: {
    readonly fields: readonly {
      readonly name: string;
      readonly value: string;
    }[];
    readonly texts: readonly PdfTextV1[];
  },
  signal?: AbortSignal,
) => Promise<PdfFillResultV1 | undefined>;

const shortList = (value: unknown): readonly string[] =>
  Array.isArray(value)
    ? value
        .filter((one): one is string => typeof one === "string")
        .slice(0, 400)
        .map((one) => one.slice(0, 600))
    : [];
const count = (value: unknown): number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0
    ? value
    : 0;

export function readPdfFill(value: unknown): PdfFillResultV1 | undefined {
  if (!value || typeof value !== "object") return undefined;
  const raw = value as Record<string, unknown>;
  const bytes =
    typeof raw["data"] === "string"
      ? new Uint8Array(Buffer.from(raw["data"], "base64"))
      : undefined;
  if (bytes && Buffer.from(bytes.subarray(0, 1_024)).indexOf("%PDF-") < 0)
    return undefined;
  return {
    ...(bytes ? { bytes } : {}),
    filled: count(raw["filled"]),
    missing: shortList(raw["missing"]),
    names: shortList(raw["names"]),
    placed: count(raw["placed"]),
    problems: shortList(raw["problems"]),
  };
}

export function createElectronPdfFormFiller(): PdfFormFillerV1 | undefined {
  const run = fileWindowRunner();
  return (
    run &&
    (async (bytes, request, signal) =>
      readPdfFill(await run("fill", bytes, request, signal)))
  );
}

/** Points in percent of the page from its top left corner. */
export type PagePointV1 = readonly [left: number, top: number];
export interface PageMeasureV1 {
  readonly pageCount: number;
  readonly picture?: FilePageViewV1;
  /** Scales printed on the page, such as 1:100. */
  readonly scales: readonly string[];
  /** Each point in millimetres on the page, and whether it met a corner. */
  readonly shapes: readonly (readonly {
    readonly exact: boolean;
    readonly x: number;
    readonly y: number;
  }[])[];
}
export type PageMeasurerV1 = (
  bytes: Uint8Array,
  request: {
    readonly page: number;
    readonly shapes: readonly (readonly PagePointV1[])[];
  },
  signal?: AbortSignal,
) => Promise<PageMeasureV1 | undefined>;

/** How far a point may move to meet a drawn corner, in percent of the page. */
const SNAP_REACH = 0.7;

export function readPageMeasure(value: unknown): PageMeasureV1 | undefined {
  const picture = readFileView(value);
  if (!picture) return undefined;
  const raw = value as Record<string, unknown>;
  const shapes = Array.isArray(raw["shapes"]) ? raw["shapes"] : [];
  const read = shapes.map((points: unknown) =>
    (Array.isArray(points) ? points : []).map((point: unknown) => {
      const [x, y, exact] = Array.isArray(point) ? (point as unknown[]) : [];
      return { exact: exact === 1, x: Number(x), y: Number(y) };
    }),
  );
  if (read.flat().some((one) => !Number.isFinite(one.x + one.y)))
    return undefined;
  return {
    pageCount: picture.pageCount,
    ...(picture.bytes.length ? { picture } : {}),
    scales: shortList(raw["scales"]).slice(0, 12),
    shapes: read,
  };
}

export function createElectronPageMeasurer(): PageMeasurerV1 | undefined {
  const run = fileWindowRunner();
  return (
    run &&
    (async (bytes, request, signal) =>
      readPageMeasure(
        await run(
          "measure",
          bytes,
          {
            ...request,
            limit: MAX_VIEW_BYTES,
            longest: LONGEST_SIDE,
            reach: SNAP_REACH,
          },
          signal,
        ),
      ))
  );
}
