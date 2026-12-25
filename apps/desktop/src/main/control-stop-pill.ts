import { type ChildProcessWithoutNullStreams } from "node:child_process";

import { startLinuxHelper } from "./computer-control-linux.js";

/**
 * Teyrin's Stop button on Wayland, where the usual window cannot stay on top
 * (assets/helpers/linux-stop.py). If it cannot run, the usual window is used.
 */
export interface ControlStopPillV1 {
  dispose(): void;
  hide(): void;
  /** False when it cannot be shown and the usual window must be. */
  show(label: string, hint: string): boolean;
}

export interface ControlStopPillEventsV1 {
  readonly onGone: () => void;
  readonly onStop: () => void;
}

export function usesControlStopPill(
  platform: NodeJS.Platform = process.platform,
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  return (
    platform === "linux" &&
    Boolean(env["WAYLAND_DISPLAY"]) &&
    Boolean(env["DISPLAY"])
  );
}

export function createControlStopPill(
  events: ControlStopPillEventsV1,
  start: () => ChildProcessWithoutNullStreams = () =>
    startLinuxHelper("linux-stop"),
): ControlStopPillV1 {
  let child: ChildProcessWithoutNullStreams | undefined;
  let broken = false;

  const close = (): void => {
    const ended = child;
    child = undefined;
    ended?.stdin.end();
    ended?.kill();
  };

  return {
    dispose: close,
    hide: close,
    show(label, hint) {
      if (broken) return false;
      try {
        if (!child) {
          const started = start();
          child = started;
          const gone = () => {
            if (child !== started) return;
            close();
            broken = true;
            events.onGone();
          };
          let partial = "";
          started.stdout.on("data", (chunk: Buffer) => {
            partial += chunk.toString("utf8");
            const lines = partial.split("\n");
            partial = lines.pop() ?? "";
            for (const line of lines) {
              if (line.includes('"stop"') && child === started) events.onStop();
              else if (line.includes('"failed"')) gone();
            }
          });
          started.stderr.resume();
          started.stdin.on("error", () => undefined);
          started.on("error", gone);
          started.on("exit", gone);
        }
        child.stdin.write(`${JSON.stringify({ hint, label })}\n`);
        return true;
      } catch {
        broken = true;
        close();
        return false;
      }
    },
  };
}
