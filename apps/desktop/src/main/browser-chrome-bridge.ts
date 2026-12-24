import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";

import type * as CompanionProtocol from "@teyrin/companion-protocol" with {
  "resolution-mode": "import",
};
import type {
  CdpHostV1,
  CdpParams,
  CdpRefusalV1,
  CdpTabV1,
} from "./browser-cdp-driver.js";
import { validateBrowserUrl } from "./browser-control.js";

/**
 * Teyrin's side of the link to the owner's own Chrome.
 *
 * Teyrin's Chrome extension connects to this port on this computer only. Each
 * side proves it holds the pairing code without sending it, so neither a web
 * page, another extension nor another program can pose as either end. Teyrin
 * works in tabs it opened itself or that the owner handed over from the
 * extension, never the rest, and only on sites the owner has said yes to.
 */

export const CHROME_BRIDGE_PORT = 47_623;
const BRIDGE_PATH = "/teyrin-chrome";
const BRIDGE_VERSION = 1;
const HANDSHAKE_MS = 5_000;
const CALL_TIMEOUT_MS = 40_000;
/** Screenshots are the largest thing sent. */
const MAX_MESSAGE_BYTES = 48 * 1024 * 1024;

type Connection =
  CompanionProtocol.CompanionWebSocketConnection<ConnectionState>;

interface ConnectionState {
  /** Set once the other end has proved it holds the pairing code. */
  expected?: string;
  proven: boolean;
}

export interface ChromeBridgeStateV1 {
  readonly connected: boolean;
  readonly problem?: string;
}

export interface ChromeBridgeOptionsV1 {
  readonly encryption: {
    decrypt(encrypted: Buffer): string;
    encrypt(plaintext: string): Buffer;
  };
  readonly onChanged?: (state: ChromeBridgeStateV1) => void;
  /** The owner pressed Stop, or Chrome's own Cancel. */
  readonly onStopped?: () => void;
  readonly port?: number;
  /** Where the encrypted pairing code is kept. */
  readonly storePath: string;
}

/** The site an address belongs to, as shown when asking the owner. */
export function siteOf(url: string): string | undefined {
  try {
    const { hostname, protocol } = new URL(url);
    if (!/^https?:$/u.test(protocol) || !hostname) return undefined;
    return hostname.toLowerCase().replace(/^www\./u, "");
  } catch {
    return undefined;
  }
}

/** HTTP(S) origin only, so opaque pages like about:blank never become "null". */
function originOf(url: string): string | undefined {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "http:" || parsed.protocol === "https:"
      ? parsed.origin
      : undefined;
  } catch {
    return undefined;
  }
}

function proof(code: string, role: string, first: string, second: string) {
  return createHmac("sha256", code)
    .update(`${role}:${first}:${second}`)
    .digest("hex");
}

function sameText(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

export class ChromeBridge {
  readonly #calls = new Map<
    number,
    {
      readonly reject: (error: Error) => void;
      readonly resolve: (value: unknown) => void;
      readonly timer: NodeJS.Timeout;
    }
  >();
  #code: string | undefined;
  #connection: Connection | undefined;
  #controlled = false;
  #nextCall = 1;
  readonly #onBlocked = new Set<(refusal: CdpRefusalV1) => void>();
  readonly #onTab = new Set<(tab: CdpTabV1) => void>();
  readonly #onTabClosed = new Set<(tab: CdpTabV1) => void>();
  readonly #options: ChromeBridgeOptionsV1;
  #problem: string | undefined;
  #server: Server | undefined;
  readonly #sites = new Set<string>();
  readonly #tabs = new Map<
    number,
    {
      readonly handle: CdpTabV1;
      readonly listeners: Set<(method: string, params: CdpParams) => void>;
      mainFrame: string | undefined;
      origin: string | undefined;
    }
  >();
  #wss: CompanionProtocol.CompanionWebSocketServer<ConnectionState> | undefined;

  public constructor(options: ChromeBridgeOptionsV1) {
    this.#options = options;
  }

  public get port(): number {
    return this.#options.port ?? CHROME_BRIDGE_PORT;
  }

  public getState(): ChromeBridgeStateV1 {
    return {
      connected: this.#connection?.isOpen === true,
      ...(this.#problem ? { problem: this.#problem } : {}),
    };
  }

  /** What the owner enters in the extension, once. */
  public pairingCode(): string {
    if (this.#code) return this.#code;
    const { encryption, storePath } = this.#options;
    if (existsSync(storePath)) {
      try {
        this.#code = encryption.decrypt(readFileSync(storePath));
        return this.#code;
      } catch {
        // Unreadable, for example after moving computers: pair again.
      }
    }
    return this.resetPairing();
  }

  /** Cuts off the paired Chrome; it needs the new code to come back. */
  public resetPairing(): string {
    const code = randomBytes(20).toString("hex");
    writeFileSync(
      this.#options.storePath,
      this.#options.encryption.encrypt(code),
      { mode: 0o600 },
    );
    this.#code = code;
    this.#sites.clear();
    this.#connection?.close(4_001, "Pair again");
    return code;
  }

  /** Listens only while the owner has chosen their own Chrome. */
  public async setWanted(wanted: boolean): Promise<void> {
    if (!wanted) {
      const server = this.#server;
      this.#server = undefined;
      this.#problem = undefined;
      this.#wss?.closeAll();
      this.#wss = undefined;
      if (server) await new Promise((resolve) => server.close(resolve));
      this.#changed();
      return;
    }
    if (this.#server) return;
    this.pairingCode();
    const server = createServer((_request, response) => {
      response.writeHead(404).end();
    });
    this.#server = server;
    const { CompanionWebSocketServer } =
      await import("@teyrin/companion-protocol");
    this.#wss = new CompanionWebSocketServer<ConnectionState>({
      authenticate: (request) =>
        // Web pages cannot fake these, so they never get as far as the proof.
        /^chrome-extension:\/\/[a-p]{32}$/u.test(
          request.headers.origin ?? "",
        ) && request.headers.host === `127.0.0.1:${this.port}`
          ? { proven: false }
          : null,
      maxPayloadBytes: MAX_MESSAGE_BYTES,
      onClose: (connection) => {
        if (connection === this.#connection) this.#lost();
      },
      onConnection: (connection) => {
        setTimeout(() => {
          if (!connection.context.proven) connection.close(4_003, "No proof");
        }, HANDSHAKE_MS).unref();
      },
      onMessage: (connection, message) => {
        try {
          this.#receive(connection, JSON.parse(message) as CdpParams);
        } catch {
          connection.close(4_002, "Not understood");
        }
      },
      path: BRIDGE_PATH,
    });
    this.#wss.attach(server);
    await new Promise<void>((resolve) => {
      server.once("error", () => {
        this.#problem =
          "Another program is using the port Teyrin needs to reach Chrome.";
        this.#server = undefined;
        resolve();
      });
      server.listen(this.port, "127.0.0.1", () => {
        this.#problem = undefined;
        resolve();
      });
    });
    this.#changed();
  }

  /** Whether the owner has let Teyrin use this address's site. */
  public siteAllowed(url: string): boolean {
    const site = siteOf(url);
    if (!site) return false;
    // The owner's own app on this computer needs no permission of its own.
    if (/^(?:localhost|127\.0\.0\.1|\[::1\])$/u.test(site)) return true;
    return [...this.#sites].some(
      (allowed) => site === allowed || site.endsWith(`.${allowed}`),
    );
  }

  public allowSite(url: string): void {
    const site = siteOf(url);
    if (site) this.#sites.add(site);
  }

  /** Takes control of Teyrin's tabs in the owner's Chrome. */
  public async connect(): Promise<CdpHostV1> {
    if (!this.#connection?.isOpen) {
      throw new Error(
        this.#problem ??
          "Teyrin is not connected to the owner's Chrome. Ask them to open Chrome, check Teyrin's extension there, or choose another browser in Settings, Safety.",
      );
    }
    if (this.#controlled) throw new Error("The browser is already in use.");
    this.#controlled = true;
    let open: readonly { readonly id: number; readonly shared?: string }[];
    try {
      open = (await this.#call("start")) as typeof open;
      for (const tab of open) {
        // Handing over a tab says yes to the site it is on.
        if (tab.shared) this.allowSite(tab.shared);
        await this.#prepare(tab.id);
      }
    } catch (error) {
      this.#controlled = false;
      throw error;
    }
    const listen =
      <T>(listeners: Set<T>) =>
      (listener: T) => {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      };
    return {
      allowTabs: (allowed) => {
        void this.#call("allow_tabs", { allowed }).catch(() => undefined);
      },
      onBlocked: listen(this.#onBlocked),
      onTab: listen(this.#onTab),
      onTabClosed: listen(this.#onTabClosed),
      openTab: async () => {
        const { id } = (await this.#call("open_tab")) as { id: number };
        await this.#prepare(id);
        return this.#tab(id).handle;
      },
      release: async () => {
        this.#controlled = false;
        this.#tabs.clear();
        await this.#call("stop").catch(() => undefined);
      },
      tabs: open.map((tab) => this.#tab(tab.id).handle),
    };
  }

  #tab(id: number) {
    const known = this.#tabs.get(id);
    if (known) return known;
    const listeners = new Set<(method: string, params: CdpParams) => void>();
    const handle: CdpTabV1 = {
      activate: async () => {
        await this.#call("activate", { tab: id });
      },
      close: async () => {
        await this.#call("close_tab", { tab: id });
      },
      expectNavigation: (url) => {
        const known = this.#tabs.get(id);
        if (known) known.origin = originOf(url);
      },
      id: String(id),
      on: (listener) => {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
      send: async (method, params) =>
        (await this.#call("send", {
          method,
          params: params ?? {},
          tab: id,
        })) as CdpParams,
    };
    const tab = {
      handle,
      listeners,
      mainFrame: undefined as string | undefined,
      origin: undefined as string | undefined,
    };
    this.#tabs.set(id, tab);
    return tab;
  }

  /** Every page load, redirects included, is checked before it leaves. */
  async #prepare(id: number): Promise<void> {
    const tab = this.#tab(id);
    const { frameTree } = (await tab.handle.send("Page.getFrameTree")) as {
      frameTree: { frame: { id: string; url?: string } };
    };
    tab.mainFrame = frameTree.frame.id;
    if (typeof frameTree.frame.url === "string") {
      tab.origin = originOf(frameTree.frame.url);
    }
    await Promise.all([
      tab.handle.send("Fetch.enable", {
        patterns: [{ resourceType: "Document", urlPattern: "*" }],
      }),
      // Nothing is saved to the owner's disk by a page Teyrin is driving.
      tab.handle
        .send("Page.setDownloadBehavior", { behavior: "deny" })
        .catch(() => undefined),
    ]);
  }

  #decide(id: number, params: CdpParams): void {
    const tab = this.#tab(id);
    const request = params["request"] as
      { headers?: Record<string, unknown>; url?: unknown } | undefined;
    const url = request?.url;
    const headers = request?.headers;
    const referer =
      typeof headers?.["Referer"] === "string"
        ? headers["Referer"]
        : typeof headers?.["referer"] === "string"
          ? headers["referer"]
          : undefined;
    const initiatorOrigin =
      tab.origin ?? (referer ? originOf(referer) : undefined);
    const requestId = params["requestId"];
    const address = typeof url === "string" ? url : "";
    const inMainFrame = params["frameId"] === tab.mainFrame;
    const check = /^(?:about|blob|data):/iu.test(address)
      ? ({ ok: true } as const)
      : validateBrowserUrl(address, initiatorOrigin ? { initiatorOrigin } : {});
    const refusal: CdpRefusalV1 | undefined = !check.ok
      ? { reason: check.reason, url: address }
      : inMainFrame && !this.siteAllowed(address)
        ? {
            needsOwner: true,
            reason: `That leads to ${siteOf(address) ?? "another site"}, which the owner has not let Teyrin use in their Chrome. To ask them, call browser.open with ${address.slice(0, 500)}.`,
            url: address,
          }
        : undefined;
    void tab.handle
      .send(
        refusal ? "Fetch.failRequest" : "Fetch.continueRequest",
        refusal ? { errorReason: "Aborted", requestId } : { requestId },
      )
      .catch(() => undefined);
    if (refusal && inMainFrame) {
      for (const listener of this.#onBlocked) listener(refusal);
    }
  }

  #receive(connection: Connection, message: CdpParams): void {
    if (!connection.context.proven) {
      this.#greet(connection, message);
      return;
    }
    if (connection !== this.#connection) return;
    const tab = typeof message["tab"] === "number" ? message["tab"] : undefined;
    switch (message["type"]) {
      case "event": {
        if (tab === undefined || !this.#controlled) return;
        const method = String(message["method"]);
        const params = (message["params"] ?? {}) as CdpParams;
        if (method === "Fetch.requestPaused") {
          this.#decide(tab, params);
          return;
        }
        const known = this.#tab(tab);
        const frame = params["frame"] as
          { id: string; parentId?: string; url?: string } | undefined;
        if (method === "Page.frameNavigated" && frame && !frame.parentId) {
          known.mainFrame = frame.id;
          if (typeof frame.url === "string") known.origin = originOf(frame.url);
        }
        for (const listener of known.listeners) listener(method, params);
        return;
      }
      case "result": {
        const call = this.#calls.get(Number(message["id"]));
        if (!call) return;
        this.#calls.delete(Number(message["id"]));
        clearTimeout(call.timer);
        const { error } = message;
        if (typeof error !== "string") call.resolve(message["result"] ?? {});
        else {
          call.reject(
            new Error(
              /not allowed/iu.test(error)
                ? "Chrome does not let Teyrin do that. The owner needs to do this step."
                : error.slice(0, 300),
            ),
          );
        }
        return;
      }
      case "stopped":
        this.#options.onStopped?.();
        return;
      case "tab_closed": {
        const known = tab === undefined ? undefined : this.#tabs.get(tab);
        if (!known) return;
        this.#tabs.delete(tab!);
        for (const listener of this.#onTabClosed) listener(known.handle);
        return;
      }
      case "tab_opened":
        if (tab === undefined || !this.#controlled) return;
        void this.#prepare(tab)
          .then(() => {
            for (const listener of this.#onTab) listener(this.#tab(tab).handle);
          })
          .catch(() => undefined);
        return;
    }
  }

  #greet(connection: Connection, message: CdpParams): void {
    const code = this.pairingCode();
    const { context } = connection;
    if (message["type"] === "hello" && context.expected === undefined) {
      if (message["version"] !== BRIDGE_VERSION) {
        connection.close(4_004, "Update the extension");
        return;
      }
      const theirs = String(message["nonce"]);
      const ours = randomBytes(16).toString("hex");
      context.expected = proof(code, "chrome", ours, theirs);
      connection.sendJson({
        nonce: ours,
        proof: proof(code, "teyrin", theirs, ours),
        type: "challenge",
      });
      return;
    }
    if (
      message["type"] === "proof" &&
      context.expected !== undefined &&
      sameText(String(message["proof"]), context.expected)
    ) {
      context.proven = true;
      const before = this.#connection;
      if (before) this.#lost();
      before?.close(4_000, "Replaced");
      this.#connection = connection;
      connection.sendJson({ type: "ready" });
      this.#changed();
      return;
    }
    connection.close(4_003, "Wrong code");
  }

  #call(name: string, details: CdpParams = {}): Promise<unknown> {
    const connection = this.#connection;
    if (!connection?.isOpen) {
      return Promise.reject(new Error("The owner's Chrome is not connected."));
    }
    const id = this.#nextCall++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#calls.delete(id);
        reject(new Error("Chrome did not answer."));
      }, CALL_TIMEOUT_MS);
      this.#calls.set(id, { reject, resolve, timer });
      connection.sendJson({ ...details, call: name, id, type: "call" });
    });
  }

  #lost(): void {
    this.#connection = undefined;
    const wasControlled = this.#controlled;
    for (const call of this.#calls.values()) {
      clearTimeout(call.timer);
      call.reject(new Error("The connection to the owner's Chrome closed."));
    }
    this.#calls.clear();
    this.#tabs.clear();
    if (wasControlled) this.#options.onStopped?.();
    this.#changed();
  }

  #changed(): void {
    this.#options.onChanged?.(this.getState());
  }
}
