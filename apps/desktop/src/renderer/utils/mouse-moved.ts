import type { MouseEvent } from "react";

/**
 * Runs only when the mouse itself moved. A list that scrolls or changes under a
 * resting mouse sends the same events, and following those would take the
 * highlight away from someone using the arrow keys.
 */
export const whenMouseMoves =
  (select: () => void) =>
  ({ movementX, movementY }: MouseEvent): void => {
    if (movementX !== 0 || movementY !== 0) select();
  };
