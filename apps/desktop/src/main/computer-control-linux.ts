/**
 * Linux Computer Control driver.
 *
 * One helper process per session (assets/helpers/linux-computer.py) that uses
 * only what desktops ship: Python with GObject, the accessibility service,
 * and the desktop's own "allow remote control" prompt on Wayland or XTEST on
 * X11. No bundled binary and no way round a refusal.
 *
 * Wayland does not say where windows are. Controls are then listed without a
 * position and pressed through the accessibility service, which also means
 * the approval card names exactly what is pressed. Anything else is clicked
 * by its place in a screenshot, and always asks.
 *
 * The permission lasts while Teyrin runs: the token that spares the owner the
 * prompt a second time is kept in memory and never written down.
 */
import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";

import {
  computeVirtualDesktopBounds,
  type ComputerActionResultV1,
  type ComputerControlDriverV1,
  type ComputerControlSessionDriverV1,
  type ComputerUiaElementV1,
  type ComputerWindowInfoV1,
  type MonitorBoundsV1,
} from "./computer-control.js";

export const LINUX_NOT_ALLOWED_HELP =
  "Teyrin was not allowed to control this computer. When your desktop asks, switch on “Allow Remote Interaction” and choose Share. Ask again to see the prompt.";
export const LINUX_NO_PORTAL_HELP =
  "This desktop does not let apps ask to control the computer. It works on GNOME, KDE Plasma and desktops that use X11.";
export const LINUX_MISSING_PARTS_HELP =
  "Computer control needs a few standard Linux parts that are not installed. On Ubuntu or Debian: sudo apt install python3-gi gir1.2-atspi-2.0 gir1.2-gtk-3.0 gir1.2-gstreamer-1.0 gstreamer1.0-pipewire. On Fedora: sudo dnf install python3-gobject at-spi2-core gtk3 pipewire-gstreamer.";

/** The owner answers a prompt from the desktop during this. */
const START_TIMEOUT_MS = 180_000;
const COMMAND_TIMEOUT_MS = 40_000;
/** One notch of a mouse wheel, in the units the tools use. */
const WHEEL_NOTCH = 120;

const PASSED_ON = [
  "DBUS_SESSION_BUS_ADDRESS",
  "DESKTOP_SESSION",
  "DISPLAY",
  "GTK_IM_MODULE",
  "HOME",
  "LANG",
  "LANGUAGE",
  "LC_ALL",
  "QT_IM_MODULE",
  "USER",
  "WAYLAND_DISPLAY",
  "XAUTHORITY",
  "XDG_CACHE_HOME",
  "XDG_CONFIG_DIRS",
  "XDG_CONFIG_HOME",
  "XDG_CURRENT_DESKTOP",
  "XDG_DATA_DIRS",
  "XDG_DATA_HOME",
  "XDG_RUNTIME_DIR",
  "XDG_SESSION_DESKTOP",
  "XDG_SESSION_TYPE",
  "XMODIFIERS",
] as const;

/** Only what the helper and an app it opens need; never Teyrin's own surroundings. */
export function linuxHelperEnv(
  env: Readonly<Record<string, string | undefined>> = process.env,
): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {
    PATH: "/usr/local/bin:/usr/bin:/bin:/usr/games:/snap/bin",
  };
  for (const name of PASSED_ON) {
    const value = env[name];
    if (value) out[name] = value;
  }
  return out;
}

/** The helper is read out of the app and handed over, so no copy is made. */
export function readLinuxHelper(name: "linux-computer" | "linux-stop"): string {
  return readFileSync(
    join(__dirname, "..", "..", "assets", "helpers", `${name}.py`),
    "utf8",
  );
}

export function startLinuxHelper(
  name: "linux-computer" | "linux-stop",
): ChildProcessWithoutNullStreams {
  // -I: nothing from the current folder or the owner's own Python set-up.
  return spawn(
    "/usr/bin/python3",
    ["-I", "-u", "-W", "ignore", "-c", readLinuxHelper(name)],
    { env: linuxHelperEnv(), stdio: "pipe" },
  );
}

export interface LinuxComputerDriverOptionsV1 {
  /** Called around every step that sends a click or a key. */
  readonly onInput?: (active: boolean) => void;
  readonly platform?: NodeJS.Platform;
  readonly start?: () => ChildProcessWithoutNullStreams;
  readonly startTimeoutMs?: number;
  readonly commandTimeoutMs?: number;
}

interface HelperLineV1 {
  readonly error?: string;
  readonly event?: "ready" | "stopped";
  readonly id?: number;
  readonly ok?: boolean;
  readonly reason?: string;
  readonly result?: unknown;
  readonly token?: string | null;
}

export function linuxHelpFor(problem: string): string {
  if (problem.startsWith("NOT_ALLOWED")) return LINUX_NOT_ALLOWED_HELP;
  if (problem.startsWith("NO_PORTAL")) return LINUX_NO_PORTAL_HELP;
  if (problem.startsWith("MISSING_PARTS")) return LINUX_MISSING_PARTS_HELP;
  return problem;
}

/** Wheel units to whole notches, never rounding a real scroll away. */
export function wheelNotches(delta: number): number {
  if (delta === 0) return 0;
  return (
    Math.sign(delta) * Math.max(1, Math.round(Math.abs(delta) / WHEEL_NOTCH))
  );
}

export function createLinuxComputerDriver(
  options: LinuxComputerDriverOptionsV1 = {},
): ComputerControlDriverV1 {
  const platform = options.platform ?? process.platform;
  let token: string | undefined;

  return {
    async launch(signal) {
      if (platform !== "linux" && !options.start) {
        throw new Error(
          `Linux Computer Control is only available on Linux; current platform is "${platform}".`,
        );
      }
      signal?.throwIfAborted();
      const child = (
        options.start ?? (() => startLinuxHelper("linux-computer"))
      )();
      const waiting = new Map<
        number,
        {
          readonly reject: (error: Error) => void;
          readonly resolve: (value: unknown) => void;
        }
      >();
      let alive = true;
      let nextId = 0;
      let endedBecause = "Computer control session is closed.";
      let settleReady: ((line: HelperLineV1) => void) | undefined;

      const end = (reason: string): void => {
        if (!alive) return;
        alive = false;
        endedBecause = reason;
        // Its input closing is what makes the helper let go of the desktop.
        child.stdin.end();
        const kill = setTimeout(() => child.kill("SIGKILL"), 1_500);
        kill.unref();
        settleReady?.({ error: reason, event: "ready" });
        for (const call of waiting.values()) call.reject(new Error(reason));
        waiting.clear();
      };

      const decoder = new StringDecoder("utf8");
      let partial = "";
      child.stdout.on("data", (chunk: Buffer) => {
        partial += decoder.write(chunk);
        let at: number;
        while ((at = partial.indexOf("\n")) >= 0) {
          const text = partial.slice(0, at);
          partial = partial.slice(at + 1);
          let line: HelperLineV1;
          try {
            line = JSON.parse(text) as HelperLineV1;
          } catch {
            continue;
          }
          if (line.event === "ready") settleReady?.(line);
          else if (line.event === "stopped") {
            end("Stopped from the desktop's own screen sharing sign.");
          } else if (line.id !== undefined) {
            const call = waiting.get(line.id);
            waiting.delete(line.id);
            if (line.ok) call?.resolve(line.result);
            else call?.reject(new Error(linuxHelpFor(line.error ?? "Failed.")));
          }
        }
      });
      child.stderr.resume();
      child.stdin.on("error", () => undefined);
      child.on("error", () => end(LINUX_MISSING_PARTS_HELP));
      child.on("exit", () => end("Computer control ended unexpectedly."));

      const ready = await new Promise<HelperLineV1>((resolve) => {
        const timer = setTimeout(
          () => resolve({ error: "NOT_ALLOWED", event: "ready" }),
          options.startTimeoutMs ?? START_TIMEOUT_MS,
        );
        const stop = () => end("Computer control was stopped.");
        signal?.addEventListener("abort", stop, { once: true });
        settleReady = (line) => {
          clearTimeout(timer);
          signal?.removeEventListener("abort", stop);
          settleReady = undefined;
          resolve(line);
        };
        child.stdin.write(`${JSON.stringify({ token: token ?? null })}\n`);
      });
      if (ready.error) {
        const help = linuxHelpFor(ready.error);
        end(help);
        // A refused or outdated token must not be offered again.
        token = undefined;
        throw new Error(help);
      }
      token = ready.token ?? undefined;

      const call = async <T>(
        op: string,
        fields: Readonly<Record<string, unknown>>,
        callSignal?: AbortSignal,
      ): Promise<T> => {
        callSignal?.throwIfAborted();
        if (!alive) throw new Error(endedBecause);
        const id = (nextId += 1);
        return new Promise<T>((resolve, reject) => {
          const done = () => {
            clearTimeout(timer);
            callSignal?.removeEventListener("abort", stop);
          };
          // Whatever it was doing, ending the helper is what stops it.
          const stop = () => end("Computer control was stopped.");
          const timer = setTimeout(
            () => end("The desktop took too long to answer."),
            options.commandTimeoutMs ?? COMMAND_TIMEOUT_MS,
          );
          callSignal?.addEventListener("abort", stop, { once: true });
          waiting.set(id, {
            reject: (error) => {
              done();
              reject(error);
            },
            resolve: (value) => {
              done();
              resolve(value as T);
            },
          });
          child.stdin.write(`${JSON.stringify({ ...fields, id, op })}\n`);
        });
      };

      /** The app Teyrin is working in; the helper refuses any other. */
      let target: number | undefined;
      const input = async (
        op: string,
        fields: Readonly<Record<string, unknown>>,
        callSignal?: AbortSignal,
        detail?: string,
      ): Promise<ComputerActionResultV1> => {
        options.onInput?.(true);
        try {
          const window = await call<ComputerWindowInfoV1>(
            op,
            { ...fields, pid: target },
            callSignal,
          );
          return {
            action: op,
            applied: true,
            ...(detail ? { detail } : {}),
            uipiBlocked: false,
            window,
          };
        } finally {
          options.onInput?.(false);
        }
      };

      const session: ComputerControlSessionDriverV1 = {
        isAlive: () => alive,
        async close() {
          end("Computer control session is closed.");
        },
        async openApp(command, callSignal) {
          options.onInput?.(true);
          try {
            const { name, window } = await call<{
              readonly name: string;
              readonly window: ComputerWindowInfoV1;
            }>("open", { name: command.name }, callSignal);
            target = window.processId;
            return {
              action: "open_app",
              applied: true,
              detail: name,
              uipiBlocked: false,
              window,
            };
          } finally {
            options.onInput?.(false);
          }
        },
        async focusProcess(processId, callSignal) {
          options.onInput?.(true);
          try {
            const window = await call<ComputerWindowInfoV1>(
              "focus",
              { pid: processId },
              callSignal,
            );
            target = window.processId === processId ? processId : undefined;
            return window;
          } finally {
            options.onInput?.(false);
          }
        },
        click: (command, callSignal) =>
          input(
            "click",
            {
              button: command.button,
              count: command.clickCount,
              x: Math.round(command.physicalX),
              y: Math.round(command.physicalY),
            },
            callSignal,
          ),
        async pressElement(element, callSignal) {
          options.onInput?.(true);
          try {
            const { how, window } = await call<{
              readonly how: string;
              readonly window: ComputerWindowInfoV1;
            }>(
              "press",
              {
                index: element.index,
                pid: target,
                ...(element.isPassword ? {} : { name: element.name }),
              },
              callSignal,
            );
            return {
              action: "click",
              applied: true,
              detail: how,
              uipiBlocked: false,
              window,
            };
          } finally {
            options.onInput?.(false);
          }
        },
        drag: (command, callSignal) =>
          input(
            "drag",
            {
              toX: Math.round(command.toX),
              toY: Math.round(command.toY),
              x: Math.round(command.fromX),
              y: Math.round(command.fromY),
            },
            callSignal,
          ),
        scroll: (command, callSignal) =>
          input(
            "scroll",
            {
              dx: wheelNotches(command.deltaX),
              // Up is positive for the tools and negative for a desktop.
              dy: -wheelNotches(command.deltaY),
              ...(command.physicalX !== undefined &&
              command.physicalY !== undefined
                ? {
                    x: Math.round(command.physicalX),
                    y: Math.round(command.physicalY),
                  }
                : {}),
            },
            callSignal,
          ),
        typeText: (command, callSignal) =>
          input("type", { text: command.text }, callSignal),
        pressKey: (command, callSignal) =>
          input(
            "key",
            { key: command.key, modifiers: command.modifiers },
            callSignal,
            command.combo,
          ),
        async inspectUi(inspectOptions, callSignal) {
          const seen = await call<{
            readonly elements: readonly ComputerUiaElementV1[];
            readonly monitors: readonly MonitorBoundsV1[];
            readonly truncated: boolean;
            readonly window: ComputerWindowInfoV1;
          }>(
            "inspect",
            {
              maxDepth: inspectOptions?.maxDepth ?? 6,
              maxElements: inspectOptions?.maxElements ?? 80,
              pid: target,
            },
            callSignal,
          );
          return {
            ...seen,
            capturedAt: new Date().toISOString(),
            virtualDesktop: computeVirtualDesktopBounds(seen.monitors),
          };
        },
        async screenshot(shotOptions, callSignal) {
          const shot = await call<{
            readonly height: number;
            readonly monitors: readonly MonitorBoundsV1[];
            readonly png: string;
            readonly width: number;
            readonly window: ComputerWindowInfoV1;
          }>(
            "screenshot",
            {
              pid: target,
              region: shotOptions?.region,
              scope: shotOptions?.scope ?? "screen",
            },
            callSignal,
          );
          return {
            ...shot,
            png: Buffer.from(shot.png, "base64"),
            virtualDesktop: computeVirtualDesktopBounds(shot.monitors),
          };
        },
      };
      return session;
    },
  };
}
