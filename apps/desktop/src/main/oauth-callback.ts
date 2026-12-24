import { createServer, type ServerResponse } from "node:http";
import { trackTeyrinLoopbackServer } from "./teyrin-loopback-ports.js";

export interface LoopbackOAuthReceiver {
  readonly close: () => void;
  readonly redirectUri: string;
}

export async function startLoopbackOAuthReceiver(options: {
  readonly formatError?: (error: unknown) => string;
  readonly host: "127.0.0.1" | "localhost";
  readonly isExpectedTerminalState: (state: string) => boolean;
  readonly onStateMismatch?: () => void;
  readonly onCallback: (input: {
    readonly code: string;
    readonly state: string;
  }) => Promise<void>;
  readonly onTerminal?: () => void;
  readonly path: `/${string}`;
  readonly port: number;
}): Promise<LoopbackOAuthReceiver> {
  const server = createServer();
  let handled = false;
  const address = await new Promise<{ host: string; port: number }>(
    (resolve, reject) => {
      server.once("error", reject);
      trackTeyrinLoopbackServer(server);
      server.listen(options.port, options.host, () => {
        server.off("error", reject);
        const bound = server.address();
        if (!bound || typeof bound === "string") {
          reject(new Error("OAuth callback receiver has no TCP address."));
          return;
        }
        resolve({ host: options.host, port: bound.port });
      });
    },
  );
  const redirectUri = `http://${address.host}:${address.port}${options.path}`;
  const close = () => {
    if (server.listening) server.close();
  };
  server.on("request", (request, response) => {
    void (async () => {
      if (handled || request.method !== "GET") {
        sendPage(
          response,
          404,
          "Callback unavailable",
          "Return to Teyrin and try again.",
        );
        return;
      }
      const url = new URL(request.url ?? "", redirectUri);
      if (url.pathname !== options.path) {
        sendPage(
          response,
          404,
          "Callback unavailable",
          "Return to Teyrin and try again.",
        );
        return;
      }
      try {
        if (url.searchParams.get("error")) {
          if (
            !options.isExpectedTerminalState(
              url.searchParams.get("state") ?? "",
            )
          ) {
            sendPage(
              response,
              400,
              "Teyrin could not connect",
              "Return to Teyrin and try the connection again.",
            );
            return;
          }
          handled = true;
          sendPage(
            response,
            400,
            "Teyrin could not connect",
            "Return to Teyrin and try the connection again.",
          );
          options.onTerminal?.();
          close();
          return;
        }
        const callbackState = url.searchParams.get("state") ?? "";
        if (!options.isExpectedTerminalState(callbackState)) {
          sendPage(
            response,
            400,
            "Teyrin could not connect",
            "Return to Teyrin and try the connection again.",
          );
          options.onStateMismatch?.();
          return;
        }
        // A valid one-time callback is consumed before token exchange. A
        // provider failure must not leave the same authorisation code
        // replayable, and it must never fall through to the success page.
        handled = true;
        await options.onCallback({
          code: url.searchParams.get("code") ?? "",
          state: callbackState,
        });
        sendPage(
          response,
          200,
          "Teyrin is connected",
          "You can close this window and return to Teyrin.",
        );
        options.onTerminal?.();
      } catch (error) {
        const formatted = options.formatError?.(error)?.trim();
        const detail =
          formatted && formatted.length > 0
            ? formatted.slice(0, 320)
            : "Return to Teyrin and try the connection again.";
        sendPage(response, 400, "Teyrin could not connect", detail);
      }
      if (handled) close();
    })();
  });
  return {
    close,
    redirectUri,
  };
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function sendPage(
  response: ServerResponse,
  status: number,
  heading: string,
  message: string,
): void {
  const safeHeading = escapeHtml(heading);
  const safeMessage = escapeHtml(message);
  response.writeHead(status, {
    "cache-control": "no-store",
    "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'",
    "content-type": "text/html; charset=utf-8",
    "x-content-type-options": "nosniff",
  });
  response.end(
    `<!doctype html><html><head><title>${safeHeading}</title><style>body{font:16px system-ui;background:#081723;color:#eaf4fb;padding:4rem;max-width:42rem;margin:auto}h1{color:#72e1a3}</style></head><body><h1>${safeHeading}</h1><p>${safeMessage}</p></body></html>`,
  );
}
