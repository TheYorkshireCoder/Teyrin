import { randomBytes, timingSafeEqual } from "node:crypto";
import { open, realpath } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { extname, isAbsolute, relative, resolve, sep } from "node:path";

const MAX_FILE_BYTES = 50 * 1024 * 1024;

/** Only what a web page is made of. Keys, settings and code stay unserved. */
const TYPES: Readonly<Record<string, string>> = {
  ".avif": "image/avif",
  ".css": "text/css; charset=utf-8",
  ".csv": "text/csv; charset=utf-8",
  ".gif": "image/gif",
  ".htm": "text/html; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".ico": "image/x-icon",
  ".jpeg": "image/jpeg",
  ".jpg": "image/jpeg",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".mp3": "audio/mpeg",
  ".mp4": "video/mp4",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".ttf": "font/ttf",
  ".wasm": "application/wasm",
  ".wav": "audio/wav",
  ".webm": "video/webm",
  ".webmanifest": "application/manifest+json",
  ".webp": "image/webp",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
};

function sameSecret(given: string, wanted: string): boolean {
  const left = Buffer.from(given);
  const right = Buffer.from(wanted);
  return left.length === right.length && timingSafeEqual(left, right);
}

/** The file a request names, or undefined when it is not one to serve. */
async function servedFile(
  root: string,
  pathname: string,
): Promise<{ readonly path: string; readonly type: string } | undefined> {
  let name: string;
  try {
    name = decodeURIComponent(pathname);
  } catch {
    return undefined;
  }
  if (name.endsWith("/")) name += "index.html";
  const parts = name.split("/").filter(Boolean);
  if (
    parts.length === 0 ||
    parts.some(
      (part) =>
        part.startsWith(".") ||
        part === "node_modules" ||
        /[\\\0:]/u.test(part),
    )
  ) {
    return undefined;
  }
  const type = TYPES[extname(name).toLowerCase()];
  if (!type) return undefined;
  const path = await realpath(resolve(root, ...parts)).catch(() => undefined);
  if (!path) return undefined;
  const within = relative(root, path);
  // A link may not lead out of the folder, nor to something kept back above.
  if (
    !within ||
    isAbsolute(within) ||
    within
      .split(sep)
      .some((part) => part.startsWith(".") || part === "node_modules") ||
    TYPES[extname(path).toLowerCase()] !== type
  ) {
    return undefined;
  }
  return { path, type };
}

interface Site {
  readonly origin: string;
  readonly pass: string;
  readonly server: Server;
}

/**
 * Shows a web page Teyrin has made, in Teyrin's own browser. Each folder gets
 * its own address on this computer that only the browser holding its pass can
 * read, and only until Teyrin closes.
 */
export class CodePagePreview {
  readonly #sites = new Map<string, Promise<Site>>();

  /** The address to open for `page`, a path inside `folder`. */
  public async addressFor(folder: string, page: string): Promise<string> {
    const root = await realpath(folder);
    const parts = page.replace(/\\/gu, "/").replace(/^\.\//u, "").split("/");
    const pathname = `/${parts.map(encodeURIComponent).join("/")}`;
    if (!/\.html?$/iu.test(page) || !(await servedFile(root, pathname))) {
      throw new TypeError("That page is not in the folder any more.");
    }
    let site = this.#sites.get(root);
    if (!site) {
      site = this.#start(root);
      this.#sites.set(root, site);
      site.catch(() => this.#sites.delete(root));
    }
    const { origin, pass } = await site;
    return `${origin}${pathname}?teyrin-pass=${pass}`;
  }

  public close(): void {
    for (const site of this.#sites.values()) {
      void site.then(
        ({ server }) => {
          server.closeAllConnections();
          server.close();
        },
        () => undefined,
      );
    }
    this.#sites.clear();
  }

  async #start(root: string): Promise<Site> {
    const pass = randomBytes(24).toString("hex");
    const cookie = `teyrin-page-${randomBytes(4).toString("hex")}`;
    let host = "";
    const server = createServer((request, response) => {
      const refuse = (status: number) => {
        response.writeHead(status, {
          "cache-control": "no-store",
          "content-type": "text/plain; charset=utf-8",
        });
        response.end(status === 404 ? "Not found" : "Not allowed");
      };
      void (async () => {
        // Another site may not reach in, even by naming this address its own.
        if (
          request.headers.host !== host ||
          request.headers["service-worker"] !== undefined ||
          request.headers["sec-fetch-site"] === "cross-site"
        ) {
          return refuse(403);
        }
        if (request.method !== "GET" && request.method !== "HEAD") {
          return refuse(405);
        }
        const url = new URL(request.url ?? "/", `http://${host}`);
        const given = url.searchParams.get("teyrin-pass");
        if (given !== null) {
          if (!sameSecret(given, pass)) return refuse(403);
          response.writeHead(302, {
            "cache-control": "no-store",
            location: url.pathname.replace(/^\/+/u, "/"),
            "referrer-policy": "no-referrer",
            "set-cookie": `${cookie}=${pass}; HttpOnly; SameSite=Strict; Path=/`,
          });
          response.end();
          return;
        }
        const held = (request.headers.cookie ?? "")
          .split(/;\s*/u)
          .find((entry) => entry.startsWith(`${cookie}=`))
          ?.slice(cookie.length + 1);
        if (!held || !sameSecret(held, pass)) return refuse(403);
        const file = await servedFile(root, url.pathname);
        if (!file) return refuse(404);
        const handle = await open(file.path, "r");
        try {
          const facts = await handle.stat();
          if (!facts.isFile() || facts.size > MAX_FILE_BYTES) {
            return refuse(404);
          }
          const body = await handle.readFile();
          response.writeHead(200, {
            "cache-control": "no-store",
            "content-length": body.length,
            "content-type": file.type,
            "cross-origin-resource-policy": "same-origin",
            "referrer-policy": "no-referrer",
            "x-content-type-options": "nosniff",
          });
          response.end(request.method === "HEAD" ? undefined : body);
        } finally {
          await handle.close();
        }
      })().catch(() => {
        if (response.headersSent) response.destroy();
        else refuse(404);
      });
    });
    await new Promise<void>((done, fail) => {
      server.once("error", fail);
      server.listen(0, "127.0.0.1", done);
    });
    server.unref();
    host = `127.0.0.1:${(server.address() as AddressInfo).port}`;
    return { origin: `http://${host}`, pass, server };
  }
}
