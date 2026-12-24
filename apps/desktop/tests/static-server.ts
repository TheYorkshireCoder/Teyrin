import { createServer, type Server } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, normalize, relative, resolve } from "node:path";

import { UI_TEST_PORT } from "../playwright.config.js";

const contentTypes: Record<string, string> = {
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
};

function close(server: Server): Promise<void> {
  return new Promise((resolveClose, rejectClose) => {
    server.closeAllConnections();
    server.close((error) => (error ? rejectClose(error) : resolveClose()));
  });
}

export default async function globalSetup(): Promise<() => Promise<void>> {
  const rendererRoot = resolve(process.cwd(), "dist", "renderer");
  const server = createServer(async (request, response) => {
    const requestedPath = new URL(request.url ?? "/", "http://localhost")
      .pathname;
    const relativePath =
      requestedPath === "/" ? "index.html" : requestedPath.slice(1);
    const filePath = normalize(resolve(rendererRoot, relativePath));

    if (relative(rendererRoot, filePath).startsWith("..")) {
      response.writeHead(403).end();
      return;
    }

    try {
      const content = await readFile(filePath);
      response.writeHead(200, {
        "content-type":
          contentTypes[extname(filePath)] ?? "application/octet-stream",
      });
      response.end(content);
    } catch {
      response.writeHead(404).end();
    }
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(UI_TEST_PORT, "127.0.0.1", () => {
      server.off("error", rejectListen);
      resolveListen();
    });
  });

  return () => close(server);
}
