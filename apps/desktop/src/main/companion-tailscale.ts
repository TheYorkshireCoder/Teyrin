import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { promisify } from "node:util";

import { MACOS_TAILSCALE_PATHS } from "./macos-path.js";

const execFileAsync = promisify(execFile);
const TAILSCALE_TIMEOUT_MS = 5_000;
const WINDOWS_TAILSCALE_PATHS = [
  "C:\\Program Files\\Tailscale\\tailscale.exe",
  "C:\\Program Files (x86)\\Tailscale\\tailscale.exe",
];

export { MACOS_TAILSCALE_PATHS };

export interface TailscaleProbeResultV1 {
  readonly installed: boolean;
  readonly running: boolean;
  readonly dnsName: string | null;
  readonly serveActive: boolean;
  /**
   * Names Tailscale still serves Teyrin's port on that are not this
   * computer's current name: left behind when the machine was renamed.
   */
  readonly staleServeNames: readonly string[];
  readonly serverUrl: string | null;
  readonly serveCommand: string;
}

export interface TailscaleConfigureResultV1 {
  readonly ok: boolean;
  readonly serverUrl: string | null;
  readonly message: string;
  readonly serveCommand: string;
}

export function resolveTailscaleBinary(
  options: {
    readonly fileExists?: (filePath: string) => boolean;
    readonly platform?: NodeJS.Platform;
  } = {},
): string {
  const platform = options.platform ?? process.platform;
  const fileExists = options.fileExists ?? existsSync;
  const candidates =
    platform === "darwin"
      ? MACOS_TAILSCALE_PATHS
      : platform === "win32"
        ? WINDOWS_TAILSCALE_PATHS
        : [];
  for (const candidate of candidates) {
    if (fileExists(candidate)) return candidate;
  }
  return "tailscale";
}

export function buildTailscaleServeCommand(port: number): string {
  return `tailscale serve --bg --https=443 http://127.0.0.1:${port}`;
}

export async function probeTailscale(
  port: number,
): Promise<TailscaleProbeResultV1> {
  const binary = resolveTailscaleBinary();
  const serveCommand = buildTailscaleServeCommand(port);
  let dnsName: string | null = null;
  let running: boolean;

  try {
    const { stdout } = await execFileAsync(binary, ["status", "--json"], {
      timeout: TAILSCALE_TIMEOUT_MS,
      windowsHide: true,
    });
    const parsed = JSON.parse(stdout) as {
      readonly BackendState?: unknown;
      readonly Self?: { readonly DNSName?: unknown };
    };
    const rawDns =
      typeof parsed.Self?.DNSName === "string"
        ? parsed.Self.DNSName.replace(/\.+$/u, "")
        : "";
    if (rawDns.length > 0) {
      dnsName = rawDns;
    }
    running =
      parsed.BackendState === "Running" || (dnsName !== null && dnsName !== "");
  } catch (error) {
    if (isBinaryMissingError(error)) {
      return {
        installed: false,
        running: false,
        dnsName: null,
        serveActive: false,
        staleServeNames: [],
        serverUrl: null,
        serveCommand,
      };
    }
    return {
      installed: true,
      running: false,
      dnsName: null,
      serveActive: false,
      staleServeNames: [],
      serverUrl: null,
      serveCommand,
    };
  }

  let serveActive = false;
  let staleServeNames: readonly string[] = [];
  if (running) {
    try {
      const { stdout } = await execFileAsync(
        binary,
        ["serve", "status", "--json"],
        { timeout: TAILSCALE_TIMEOUT_MS, windowsHide: true },
      );
      const served = parseTailscaleServeStatus(stdout, port);
      serveActive = dnsName !== null && served.includes(dnsName.toLowerCase());
      staleServeNames = served.filter(
        (name) => name !== dnsName?.toLowerCase(),
      );
    } catch {
      serveActive = false;
    }
  }

  return {
    installed: true,
    running,
    dnsName,
    serveActive,
    staleServeNames,
    serverUrl: dnsName ? `https://${dnsName}` : null,
    serveCommand,
  };
}

/**
 * The host names `tailscale serve status --json` publishes over HTTPS 443
 * with a proxy to Teyrin's local port. Serve settings are keyed by host
 * name, so after a machine is renamed they keep pointing at the old name and
 * the phone gets a TLS error on the new one.
 */
export function parseTailscaleServeStatus(
  json: string,
  port: number,
): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return [];
  }
  const web =
    parsed && typeof parsed === "object"
      ? (parsed as { readonly Web?: unknown }).Web
      : undefined;
  if (!web || typeof web !== "object") return [];
  const targets = new Set([
    `http://127.0.0.1:${port}`,
    `http://localhost:${port}`,
    `127.0.0.1:${port}`,
    `localhost:${port}`,
  ]);
  const names: string[] = [];
  for (const [hostPort, config] of Object.entries(web)) {
    const [host, servedPort] = hostPort.split(":");
    if (!host || servedPort !== "443") continue;
    const handlers =
      config && typeof config === "object"
        ? (config as { readonly Handlers?: unknown }).Handlers
        : undefined;
    if (!handlers || typeof handlers !== "object") continue;
    const proxiesTeyrin = Object.values(handlers).some((handler) => {
      const proxy =
        handler && typeof handler === "object"
          ? (handler as { readonly Proxy?: unknown }).Proxy
          : undefined;
      return (
        typeof proxy === "string" && targets.has(proxy.replace(/\/+$/u, ""))
      );
    });
    if (proxiesTeyrin) names.push(host.toLowerCase().replace(/\.+$/u, ""));
  }
  return names;
}

export async function configureTailscaleServe(
  port: number,
): Promise<TailscaleConfigureResultV1> {
  const binary = resolveTailscaleBinary();
  const serveCommand = buildTailscaleServeCommand(port);
  const probe = await probeTailscale(port);
  if (!probe.installed) {
    return {
      ok: false,
      serverUrl: null,
      message:
        process.platform === "darwin"
          ? "Tailscale was not found on this Mac. Install Tailscale first."
          : "Tailscale was not found on this computer. Install Tailscale first.",
      serveCommand,
    };
  }
  if (!probe.running || !probe.dnsName) {
    return {
      ok: false,
      serverUrl: null,
      message:
        process.platform === "darwin"
          ? "Sign in to Tailscale on this Mac, then try again."
          : "Sign in to Tailscale on this computer, then try again.",
      serveCommand,
    };
  }

  if (probe.serveActive) {
    return {
      ok: true,
      serverUrl: `https://${probe.dnsName}`,
      message: `Tailscale HTTPS is active at https://${probe.dnsName}.`,
      serveCommand,
    };
  }
  try {
    await execFileAsync(
      binary,
      ["serve", "--bg", "--https=443", `http://127.0.0.1:${port}`],
      {
        timeout: TAILSCALE_TIMEOUT_MS,
        windowsHide: true,
      },
    );
    return {
      ok: true,
      serverUrl: `https://${probe.dnsName}`,
      message: `Tailscale HTTPS is active at https://${probe.dnsName}.`,
      serveCommand,
    };
  } catch (error) {
    const detail = error instanceof Error ? error.message : "";
    const permissionHint = /access is denied|elevat|permission|operator/iu.test(
      detail,
    )
      ? process.platform === "darwin"
        ? "Run this command once in Terminal (with sudo if prompted) to enable Tailscale HTTPS:"
        : "Run this command once in an Administrator terminal to enable Tailscale HTTPS:"
      : "Could not configure Tailscale Serve automatically. Run this command in a terminal:";
    return {
      ok: false,
      serverUrl: `https://${probe.dnsName}`,
      message: `${permissionHint} ${serveCommand}`,
      serveCommand,
    };
  }
}

function isBinaryMissingError(error: unknown): boolean {
  return (
    !!error &&
    typeof error === "object" &&
    "code" in error &&
    (error as { code?: unknown }).code === "ENOENT"
  );
}
