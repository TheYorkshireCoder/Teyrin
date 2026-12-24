import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  isMainThread,
  parentPort,
  Worker,
  workerData,
} from "node:worker_threads";

import type { PdfExtractionResult } from "@teyrin/file-extraction" with {
  "resolution-mode": "import",
};

/*
 * Off-main-thread PDF text extraction worker for Electron main.
 * Keeps the desktop UI event loop responsive even on 100+ page PDFs, while
 * falling back cleanly to direct extraction if the compiled worker script is
 * not present in a test environment.
 */

const DEFAULT_WORKER_TIMEOUT_MS = 60_000;

interface PdfWorkerResponse {
  readonly error?: string;
  readonly ok: boolean;
  readonly result?: PdfExtractionResult;
}

if (!isMainThread && parentPort) {
  const port = parentPort;
  const payload = workerData as { readonly bytes?: Uint8Array } | undefined;
  void (async () => {
    try {
      if (!(payload?.bytes instanceof Uint8Array)) {
        throw new TypeError("PDF extract worker received invalid bytes.");
      }
      const extraction = await import("@teyrin/file-extraction");
      const result = await extraction.extractPdf(payload.bytes);
      port.postMessage({ ok: true, result } satisfies PdfWorkerResponse);
    } catch (error) {
      const message =
        error instanceof Error ? error.message : String(error ?? "PDF error");
      port.postMessage({
        error: message,
        ok: false,
      } satisfies PdfWorkerResponse);
    }
  })();
}

export interface PdfOffMainThreadOptionsV1 {
  /** Timeout in milliseconds before terminating the worker. Defaults to 60s. */
  readonly timeoutMs?: number;
  /** Optional worker script path override (primarily for tests). */
  readonly workerScriptPath?: string;
}

/** Resolves the compiled worker script beside this module (`dist/main` or `test-dist/src/main`). */
export function resolvePdfExtractWorkerPath(): string {
  return join(__dirname, "pdf-extract-worker.js");
}

/**
 * Extracts a PDF off the Electron main event loop using a Node `worker_threads`
 * worker with a bounded timeout. Falls back safely to direct `extractPdf` when
 * the compiled worker script is absent or cannot be spawned in the environment.
 */
export async function extractPdfOffMainThread(
  bytes: Uint8Array,
  options: PdfOffMainThreadOptionsV1 = {},
): Promise<PdfExtractionResult> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_WORKER_TIMEOUT_MS;
  const workerPath = options.workerScriptPath ?? resolvePdfExtractWorkerPath();

  const runDirect = async (): Promise<PdfExtractionResult> => {
    const extraction = await import("@teyrin/file-extraction");
    return extraction.extractPdf(bytes);
  };

  if (!existsSync(workerPath)) {
    return runDirect();
  }

  // Copy before transferring so the caller's bytes buffer stays intact for hashing/storage.
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);

  return new Promise<PdfExtractionResult>((resolve, reject) => {
    let settled = false;
    let worker: Worker;
    try {
      worker = new Worker(workerPath, {
        transferList: [copy.buffer],
        workerData: { bytes: copy },
      });
    } catch {
      void runDirect().then(resolve, reject);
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

    worker.on("message", (message: PdfWorkerResponse) => {
      finish(() => {
        void worker.terminate();
        if (message && message.ok && message.result) {
          resolve(message.result);
        } else {
          reject(
            new Error(
              message?.error ?? "PDF extract worker failed without details.",
            ),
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
            `PDF extract worker exited unexpectedly with code ${code} before returning a result.`,
          ),
        );
      });
    });
  });
}
