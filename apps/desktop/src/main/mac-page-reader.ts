import { execFile } from "node:child_process";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

/*
 * Reads and draws PDF pages with what every Mac already has (PDFKit and the
 * Vision text recogniser), so a scanned document works on a fresh install
 * with nothing to download. A PDF is untrusted input, so the process that
 * opens it has no network, cannot write files, cannot read the owner's
 * folders, and gets none of Teyrin's environment.
 */

const PAGE_SCRIPT = String.raw`
ObjC.import('AppKit'); ObjC.import('PDFKit'); ObjC.import('Vision');
function run(args) {
  const [path, mode, dpiText, ...pages] = args;
  const output = $.NSFileHandle.fileHandleWithStandardOutput;
  const say = (value) => output.writeData($(JSON.stringify(value) + '\n').dataUsingEncoding(4));
  const doc = $.PDFDocument.alloc.initWithURL($.NSURL.fileURLWithPath($(path)));
  if (doc.isNil()) throw new Error('unreadable');
  for (const number of pages.map(Number)) {
    if (number > Number(doc.pageCount)) continue;
    const page = doc.pageAtIndex(number - 1);
    const box = page.boundsForBox($.kPDFDisplayBoxCropBox);
    const turned = Math.abs(Number(page.rotation)) % 180 === 90;
    const [w, h] = turned ? [box.size.height, box.size.width] : [box.size.width, box.size.height];
    const scale = Math.min(Number(dpiText) / 72, 4000 / Math.max(w, h));
    const image = page.thumbnailOfSizeForBox($.NSMakeSize(w * scale, h * scale), $.kPDFDisplayBoxCropBox);
    const rep = $.NSBitmapImageRep.imageRepWithData(image.TIFFRepresentation);
    const png = rep.representationUsingTypeProperties($.NSBitmapImageFileTypePNG, $({}));
    if (mode === 'png') { say({ page: number, png: ObjC.unwrap(png.base64EncodedStringWithOptions(0)) }); continue; }
    // The accurate recogniser (0) needs a model macOS may still have to build, on
    // a new Mac or after it cleared its caches, and it can't from in here. The
    // fast one (1) needs nothing, so a scan is never passed off as blank.
    let request;
    for (const level of [0, 1]) {
      request = $.VNRecognizeTextRequest.alloc.init;
      request.recognitionLevel = level;
      request.usesLanguageCorrection = true;
      request.automaticallyDetectsLanguage = true;
      if ($.VNImageRequestHandler.alloc.initWithDataOptions(png, $({})).performRequestsError($([request]), null)) break;
    }
    const lines = (ObjC.unwrap(request.results) || []).map((found) => {
      const best = ObjC.unwrap(found.topCandidates(1))[0];
      return best ? ObjC.unwrap(best.string) : '';
    });
    say({ page: number, text: lines.filter(Boolean).join('\n') });
  }
}`;

/** What the process that opens an untrusted PDF may touch. */
export const MAC_PAGE_READER_PROFILE = (pdfPath: string): string =>
  [
    "(version 1)",
    "(allow default)",
    "(deny network*)",
    "(deny file-write*)",
    '(deny file-read* (subpath "/Users") (subpath "/Volumes"))',
    "(allow file-read-metadata)",
    // The text recogniser stops working without these two system folders.
    `(allow file-read* (subpath ${JSON.stringify(join(homedir(), "Library/Preferences"))}) (subpath ${JSON.stringify(join(homedir(), "Library/Caches"))}))`,
    `(allow file-read* (literal ${JSON.stringify(pdfPath)}))`,
  ].join("");

/** Enough for a long contract; the rest stay marked as unread scans. */
export const MAX_MAC_READ_PAGES = 100;
const MAX_OUTPUT_BYTES = 96 * 1024 * 1024;

interface PageLine {
  readonly page: number;
  readonly png?: string;
  readonly text?: string;
}

async function runPages(
  pdf: Uint8Array,
  mode: "png" | "text",
  pages: readonly number[],
  dpi: number,
  timeoutMs: number,
): Promise<readonly PageLine[]> {
  const wanted = [...new Set(pages)]
    .filter((page) => Number.isSafeInteger(page) && page >= 1)
    .slice(0, MAX_MAC_READ_PAGES);
  if (wanted.length === 0) return [];
  // The sandbox compares real paths, and /var is a link on macOS.
  const folder = await realpath(
    await mkdtemp(join(tmpdir(), "teyrin-mac-pages-")),
  );
  try {
    const path = join(folder, "input.pdf");
    await writeFile(path, pdf, { mode: 0o600 });
    const output = await new Promise<string>((resolve) => {
      execFile(
        "/usr/bin/sandbox-exec",
        [
          "-p",
          MAC_PAGE_READER_PROFILE(path),
          "/usr/bin/osascript",
          "-l",
          "JavaScript",
          "-e",
          PAGE_SCRIPT,
          path,
          mode,
          String(dpi),
          ...wanted.map(String),
        ],
        {
          cwd: "/",
          encoding: "utf8",
          env: { LANG: "en_GB.UTF-8", PATH: "/usr/bin:/bin", TMPDIR: folder },
          killSignal: "SIGKILL",
          maxBuffer: MAX_OUTPUT_BYTES,
          timeout: timeoutMs,
        },
        // Pages finished before a timeout or a bad page still count.
        (_error, stdout) => resolve(stdout),
      );
    });
    return output.split("\n").flatMap((line) => {
      try {
        const value = JSON.parse(line) as PageLine;
        return wanted.includes(value.page) ? [value] : [];
      } catch {
        return [];
      }
    });
  } catch {
    return [];
  } finally {
    await rm(folder, { force: true, recursive: true }).catch(() => undefined);
  }
}

/** The words on each scanned page; a page with none is left out. */
export async function readPagesOnMac(
  pdf: Uint8Array,
  pages: readonly number[],
  timeoutMs = 60_000,
): Promise<ReadonlyMap<number, string>> {
  const found = await runPages(pdf, "text", pages, 200, timeoutMs);
  return new Map(
    found.flatMap(({ page, text }) =>
      text?.trim() ? [[page, text.trim()] as const] : [],
    ),
  );
}

/** Each page drawn as a PNG. */
export async function drawPagesOnMac(
  pdf: Uint8Array,
  pages: readonly number[],
  dpi: number,
  timeoutMs: number,
): Promise<readonly { readonly bytes: Buffer; readonly page: number }[]> {
  const drawn = await runPages(pdf, "png", pages, dpi, timeoutMs);
  return drawn.flatMap(({ page, png }) =>
    png ? [{ bytes: Buffer.from(png, "base64"), page }] : [],
  );
}
