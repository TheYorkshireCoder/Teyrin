import assert from "node:assert/strict";
import test from "node:test";

import {
  readPlanCodeV1,
  startPlanV1,
  writePlanCodeV1,
  type CloudPlanRuntimeV1,
} from "../src/main/cloud-plan.js";

const KEY = `TEYRIN-SYNC-${"0123ABCD-".repeat(8)}9F0E`;
const CODE = "ABCDE-FGHJK-MNPQR-STUVW";

test("one code carries the plan and the key, however it is pasted", () => {
  const text = writePlanCodeV1(CODE, KEY);
  const both = { activationCode: CODE, recoveryKey: KEY };
  assert.deepEqual(readPlanCodeV1(text), both);
  assert.deepEqual(readPlanCodeV1(`  ${text.toLowerCase()}\n`), both);
  assert.deepEqual(
    readPlanCodeV1(text.replace("TEYRIN-SYNC", "\r\n TEYRIN-SYNC")),
    both,
  );
  // Broken over two lines in the middle of the key by a messaging app.
  assert.deepEqual(
    readPlanCodeV1(`${text.slice(0, 60)}\n${text.slice(60)}`),
    both,
  );
});

test("either half still works alone, as older versions gave", () => {
  assert.deepEqual(readPlanCodeV1(CODE), { activationCode: CODE });
  assert.deepEqual(readPlanCodeV1(KEY), { recoveryKey: KEY });
  assert.equal(writePlanCodeV1(CODE), CODE);
});

test("a code with its end cut off is refused, not half used", () => {
  const text = writePlanCodeV1(CODE, KEY);
  assert.throws(() => readPlanCodeV1(text.slice(0, -6)), /Part of that code/u);
  assert.throws(() => readPlanCodeV1("  "), /Enter the code/u);
  assert.throws(() => readPlanCodeV1("A".repeat(401)), /Enter the code/u);
  assert.throws(() => readPlanCodeV1(undefined), /Enter the code/u);
});

function fakeRuntime(options: { enabled?: boolean; key?: string } = {}) {
  const did: string[] = [];
  const runtime: CloudPlanRuntimeV1 = {
    agreeToPlan: async (given) => {
      did.push(given?.everything ? "agree to everything" : "agree");
      return {} as never;
    },
    autoSetupOnFirstSubscription: async () => {
      did.push("set up");
      return { status: { enabled: options.enabled ?? true } as never };
    },
    connectExistingVault: async (key) => did.push(`join ${key.slice(-4)}`),
    hasRecoveryKey: async (key) => key === options.key,
    syncIfEnabled: async () => did.push("sync"),
  };
  return { did, runtime };
}

test("subscribing starts sync with nothing else to press", async () => {
  const { did, runtime } = fakeRuntime();
  await startPlanV1(runtime, { agreed: true });
  assert.deepEqual(did, ["agree", "set up", "sync"]);
});

test("a second computer joins the first one's chats", async () => {
  const { did, runtime } = fakeRuntime();
  await startPlanV1(runtime, { agreed: true, recoveryKey: KEY });
  assert.deepEqual(did, ["agree", "join 9F0E"]);
  const again = fakeRuntime({ key: KEY });
  await startPlanV1(again.runtime, { recoveryKey: KEY });
  assert.deepEqual(again.did, ["set up", "sync"]);
});

test("starting again later never agrees on the owner's behalf", async () => {
  const { did, runtime } = fakeRuntime({ enabled: false });
  await startPlanV1(runtime);
  assert.deepEqual(did, ["set up"]);
});
