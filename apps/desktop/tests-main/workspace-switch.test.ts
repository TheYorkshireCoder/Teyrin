import assert from "node:assert/strict";
import test from "node:test";

import { commitWorkspaceSwitch } from "../src/main/workspace-switch.js";

test("selection failure leaves the previous scoped runtime untouched", async () => {
  let stopped = false;
  await assert.rejects(
    commitWorkspaceSwitch({
      restorePrevious: async () => undefined,
      rollbackSelection: () => "previous",
      selectTarget: () => {
        throw new Error("catalogue write failed");
      },
      startSelected: async () => undefined,
      stopPrevious: () => {
        stopped = true;
      },
    }),
    /catalogue write failed/,
  );
  assert.equal(stopped, false);
});

test("target startup failure rolls selection and runtime back before rejecting", async () => {
  const order: string[] = [];
  await assert.rejects(
    commitWorkspaceSwitch({
      restorePrevious: async (selection) => {
        order.push(`restore:${selection}`);
      },
      rollbackSelection: () => {
        order.push("rollback");
        return "previous";
      },
      selectTarget: () => {
        order.push("select");
        return "target";
      },
      startSelected: async () => {
        order.push("start");
        throw new Error("target corrupt");
      },
      stopPrevious: () => {
        order.push("stop");
      },
    }),
    /target corrupt/,
  );
  assert.deepEqual(order, [
    "select",
    "stop",
    "start",
    "rollback",
    "restore:previous",
  ]);
});

test("teardown failure revokes forward progress and restores previous selection", async () => {
  const order: string[] = [];
  await assert.rejects(
    commitWorkspaceSwitch({
      restorePrevious: async () => {
        order.push("restore");
      },
      rollbackSelection: () => {
        order.push("rollback");
        return "previous";
      },
      selectTarget: () => {
        order.push("select");
        return "target";
      },
      startSelected: async () => {
        order.push("start");
      },
      stopPrevious: () => {
        order.push("stop");
        throw new Error("close failed");
      },
    }),
    /close failed/,
  );
  assert.deepEqual(order, ["select", "stop", "rollback", "restore"]);
});
