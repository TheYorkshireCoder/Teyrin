import type { WebContents } from "electron";

/**
 * Keeps Teyrin from clicking its own windows, above all its approval cards.
 *
 * On Wayland nobody says which window is under a point, so a click meant for
 * another app could land on Teyrin beside it. While one is being sent, and
 * for a moment after, Teyrin's own pages ignore the mouse. Keys need no
 * guard: they only go out once the right app is confirmed to be in front.
 */
const SETTLE_MS = 400;

export interface ControlInputGuardV1 {
  /** Whether a mouse event now may be Teyrin's own. */
  blocks(): boolean;
  sending(active: boolean): void;
}

export function createControlInputGuard(
  now: () => number = Date.now,
): ControlInputGuardV1 {
  let sending = 0;
  let until = 0;
  return {
    blocks: () => sending > 0 || now() < until,
    sending(active) {
      sending = Math.max(0, sending + (active ? 1 : -1));
      if (!active) until = now() + SETTLE_MS;
    },
  };
}

export const controlInputGuard = createControlInputGuard();

/** The Stop button is left alone: pressing it only ever stops. */
export function guardPageFromControlInput(
  contents: Pick<WebContents, "getURL" | "on">,
  guard: ControlInputGuardV1 = controlInputGuard,
): void {
  contents.on("before-mouse-event", (event) => {
    if (guard.blocks() && !contents.getURL().startsWith("data:")) {
      event.preventDefault();
    }
  });
}
