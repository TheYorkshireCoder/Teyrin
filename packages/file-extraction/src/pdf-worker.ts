import { isMainThread, parentPort, workerData } from "node:worker_threads";

import { extractPdf } from "./pdf.js";

if (!isMainThread && parentPort) {
  const port = parentPort;
  const data = workerData as { readonly bytes?: Uint8Array } | undefined;
  void (async () => {
    try {
      if (!(data?.bytes instanceof Uint8Array)) {
        throw new TypeError("PDF worker received invalid bytes payload.");
      }
      const result = await extractPdf(data.bytes);
      port.postMessage({ ok: true, result });
    } catch (error) {
      const message =
        error instanceof Error ? error.message : String(error ?? "PDF error");
      port.postMessage({ error: message, ok: false });
    }
  })();
}
