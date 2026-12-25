import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";

import type * as PdfJsModule from "pdfjs-dist/legacy/build/pdf.mjs";

import type { ExtractedUnit } from "./types.js";

/*
 * Page text from a PDF with pdf.js. The file is untrusted: pdf.js 6 never
 * evaluates font code (eval support is unconditionally off), font loading and
 * XFA are off, nothing is rendered, and both pages and time are bounded.
 */

const MAX_PAGES = 2_000;
const MAX_FORM_PAGES = 200;
const TIMEOUT_MS = 60_000;

/**
 * Minimum non-whitespace character count for a PDF page to be considered to
 * have a real text layer rather than being a scanned image.
 */
export const SCANNED_PAGE_CHAR_THRESHOLD = 25;

export interface PdfExtractionResult {
  readonly units: ExtractedUnit[];
  readonly pageCount: number;
  /** 1-based page indices with empty text or fewer than 25 non-whitespace chars. */
  readonly scannedPages: readonly number[];
  /** True when >= 50% of extracted pages have < 25 non-whitespace chars and total pages > 0. */
  readonly isLikelyScanned: boolean;
}

export interface ExtractPdfWorkerOptions {
  /** Timeout in milliseconds before terminating the worker thread. Defaults to 60s. */
  readonly timeoutMs?: number;
  /** Optional override for the compiled worker script path (primarily for testing). */
  readonly workerPath?: string | URL;
}

type PdfJs = typeof PdfJsModule;
let pdfjs: Promise<PdfJs> | undefined;

async function loadPdfJs(): Promise<PdfJs> {
  pdfjs ??= (async () => {
    const module = await import("pdfjs-dist/legacy/build/pdf.mjs");
    // In Node, pdf.js runs its worker in-process from this module.
    module.GlobalWorkerOptions.workerSrc = pathToFileURL(
      createRequire(import.meta.url).resolve(
        "pdfjs-dist/legacy/build/pdf.worker.mjs",
      ),
    ).href;
    return module;
  })();
  return pdfjs;
}

function countNonWhitespaceChars(text: string): number {
  let count = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    // Fast ASCII whitespace skip before falling back to Unicode regex.
    if (code === 32 || code === 9 || code === 10 || code === 13) continue;
    if (!/\s/u.test(text[i]!)) count += 1;
  }
  return count;
}

interface PdfFieldPart {
  readonly charLimit?: number;
  readonly editable?: boolean;
  readonly exportValues?: string;
  readonly id: string;
  readonly items?: readonly { readonly displayValue?: string }[];
  readonly page?: number;
  readonly type: string;
  readonly value?: unknown;
}

/** The form's own fields, one a line, by the name documents.edit fills in. */
async function formFields(
  document: PdfJsModule.PDFDocumentProxy,
): Promise<string> {
  const fields = (await document.getFieldObjects()) as unknown as ReadonlyMap<
    string,
    readonly PdfFieldPart[]
  > | null;
  if (!fields) return "";
  const hints = new Map<string, string>();
  const limit = Math.min(document.numPages, MAX_FORM_PAGES);
  for (let number = 1; number <= limit; number++)
    for (const note of (await (
      await document.getPage(number)
    ).getAnnotations()) as readonly {
      readonly alternativeText?: string;
      readonly id: string;
    }[])
      if (note.alternativeText) hints.set(note.id, note.alternativeText);
  const lines = [...fields].flatMap(([name, all]) => {
    const parts = all.filter((one) => one.type && one.type !== "button");
    const first = parts[0];
    if (!first) return [];
    const box = first.type === "checkbox" || first.type === "radiobutton";
    const many = parts.length > 1;
    const choices = first.items
      ? first.items.map((one) => one.displayValue ?? "").filter(Boolean)
      : box && many
        ? parts.map((one) => hints.get(one.id) ?? one.exportValues ?? "")
        : [];
    const hint = box && many ? undefined : hints.get(first.id);
    const value = [first.value]
      .flat()
      .filter((one) => one !== null && one !== undefined)
      .map(String)
      .join(", ");
    return [
      [
        name,
        ...(hint && hint !== name ? [`"${hint}"`] : []),
        `page ${(first.page ?? 0) + 1}`,
        first.type === "signature"
          ? "signature, for the person to sign"
          : box && !many
            ? "tick box: yes or no"
            : choices.length
              ? `one of: ${choices.slice(0, 60).join("; ")}`
              : "text",
        ...(first.charLimit ? [`at most ${first.charLimit} characters`] : []),
        ...(first.editable === false ? ["locked"] : []),
        ...(value && value !== "Off" && first.type !== "signature"
          ? [`now: ${value.slice(0, 300)}`]
          : []),
      ].join(" | "),
    ];
  });
  return lines.slice(0, 1_000).join("\n");
}

export async function extractPdf(
  bytes: Uint8Array,
): Promise<PdfExtractionResult> {
  const { getDocument, VerbosityLevel } = await loadPdfJs();
  const packageRoot = dirname(
    createRequire(import.meta.url).resolve("pdfjs-dist/package.json"),
  );
  const task = getDocument({
    data: new Uint8Array(bytes),
    disableFontFace: true,
    enableXfa: false,
    isOffscreenCanvasSupported: false,
    // Bundled metrics for the 14 standard fonts, so unembedded text maps right.
    standardFontDataUrl: `${pathToFileURL(join(packageRoot, "standard_fonts")).href}/`,
    stopAtErrors: false,
    useSystemFonts: false,
    // Rendering-only capabilities (canvas, Path2D) are absent by design.
    verbosity: VerbosityLevel.ERRORS,
  });
  const timer = setTimeout(() => void task.destroy(), TIMEOUT_MS);
  try {
    const document = await task.promise;
    const pageCount = document.numPages;
    const limit = Math.min(pageCount, MAX_PAGES);
    const units: ExtractedUnit[] = [];
    const scannedPages: number[] = [];
    for (let number = 1; number <= limit; number++) {
      const page = await document.getPage(number);
      try {
        const content = await page.getTextContent();
        let text = "";
        for (const item of content.items) {
          if (!("str" in item)) continue;
          text += item.str;
          if (item.hasEOL) text += "\n";
          else if (item.str && !item.str.endsWith(" ")) text += " ";
        }
        const cleaned = text
          .replace(/[ \t]+\n/gu, "\n")
          .replace(/\n{3,}/gu, "\n\n")
          .trim();
        if (countNonWhitespaceChars(cleaned) < SCANNED_PAGE_CHAR_THRESHOLD) {
          scannedPages.push(number);
        }
        units.push({
          index: number,
          kind: "page",
          label: `Page ${number}`,
          text: cleaned,
        });
      } finally {
        page.cleanup();
      }
    }
    const form = await formFields(document).catch(() => "");
    if (form)
      units.push({
        index: pageCount + 1,
        kind: "section",
        label: "Form fields",
        text: form,
      });
    await task.destroy();
    const pagesRead = units.length - (form ? 1 : 0);
    const isLikelyScanned =
      pagesRead > 0 && scannedPages.length * 2 >= pagesRead;
    return { isLikelyScanned, pageCount, scannedPages, units };
  } finally {
    clearTimeout(timer);
  }
}

interface PdfWorkerMessage {
  readonly error?: string;
  readonly ok: boolean;
  readonly result?: PdfExtractionResult;
}

/**
 * Runs `extractPdf` inside a Node `worker_threads` worker so multi-hundred-page
 * PDFs never block the Electron main event loop. Safely falls back to direct
 * `extractPdf` when the compiled worker file is unavailable (e.g. virtual test
 * environments).
 */
export async function extractPdfInWorker(
  bytes: Uint8Array,
  options: ExtractPdfWorkerOptions = {},
): Promise<PdfExtractionResult> {
  const timeoutMs = options.timeoutMs ?? TIMEOUT_MS;
  const workerTarget =
    options.workerPath ?? new URL("./pdf-worker.js", import.meta.url);
  const resolvedPath =
    workerTarget instanceof URL ? fileURLToPath(workerTarget) : workerTarget;

  if (!existsSync(resolvedPath)) {
    return extractPdf(bytes);
  }

  // Copy bytes before transferring so the caller's Uint8Array is never detached.
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);

  return new Promise<PdfExtractionResult>((resolve, reject) => {
    let settled = false;
    let worker: Worker;
    try {
      worker = new Worker(workerTarget, {
        transferList: [copy.buffer],
        workerData: { bytes: copy },
      });
    } catch {
      // If the runtime environment cannot spawn a worker, fall back cleanly.
      void extractPdf(bytes).then(resolve, reject);
      return;
    }

    const finish = (action: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      action();
    };

    const timer = setTimeout(() => {
      finish(() => {
        void worker.terminate();
        reject(new Error(`PDF extraction timed out after ${timeoutMs}ms.`));
      });
    }, timeoutMs);

    worker.on("message", (message: PdfWorkerMessage) => {
      finish(() => {
        void worker.terminate();
        if (message && message.ok && message.result) {
          resolve(message.result);
        } else {
          reject(
            new Error(message?.error ?? "PDF worker failed without details."),
          );
        }
      });
    });

    worker.on("error", (error: Error) => {
      finish(() => {
        void worker.terminate();
        reject(error);
      });
    });

    worker.on("exit", (code) => {
      finish(() => {
        reject(
          new Error(
            `PDF worker exited unexpectedly with code ${code} before returning a result.`,
          ),
        );
      });
    });
  });
}

/** Where pdf.js and its fonts are, for the window that draws PDF pages. */
export function pdfJsDirectory(): string {
  return dirname(
    createRequire(import.meta.url).resolve("pdfjs-dist/package.json"),
  );
}
