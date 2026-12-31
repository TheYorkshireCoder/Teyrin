import assert from "node:assert/strict";
import test from "node:test";
import { CloudSyncWatchV1 } from "../src/main/cloud-sync-watch.js";

function watching() {
  const state = {
    asked: [] as boolean[],
    inUse: true,
    mark: "a",
    now: 0,
    online: true,
    /** How long each sync takes. */
    takes: 0,
  };
  const watch = new CloudSyncWatchV1({
    catchUp: async (changedHere) => {
      state.asked.push(changedHere);
      state.now += state.takes;
      return state.online;
    },
    contentMark: () => state.mark,
    inUse: () => state.inUse,
    now: () => state.now,
  });
  return {
    /** Lets time pass, and says what was asked during it. */
    async pass(seconds: number) {
      state.asked = [];
      const end = state.now + seconds * 1_000;
      while (state.now < end) {
        state.now += 5_000;
        await watch.tick();
      }
      return state.asked;
    },
    state,
    watch,
  };
}

test("a change made here leaves within seconds, once", async () => {
  const { pass, state } = watching();
  await pass(5);
  state.mark = "b";
  assert.deepEqual(await pass(5), [true]);
  assert.deepEqual(await pass(10), []);
});

test("other devices are asked about often in use, and less often otherwise", async () => {
  const { pass, state } = watching();
  await pass(5);
  assert.deepEqual(await pass(60), [false, false, false]);
  state.inUse = false;
  assert.deepEqual(await pass(60), [false]);
});

test("coming back to Teyrin looks straight away", async () => {
  const { pass, state, watch } = watching();
  await pass(5);
  state.asked = [];
  await watch.wake();
  assert.deepEqual(state.asked, [false]);
});

test("a change that could not be sent is kept and sent once back online", async () => {
  const { pass, state } = watching();
  await pass(5);
  state.online = false;
  state.mark = "b";
  assert.deepEqual(await pass(60), [true, true]);
  state.online = true;
  assert.deepEqual(await pass(15), [true]);
  assert.deepEqual(await pass(5), []);
});

test("a slow sync is followed by a rest, so it never takes over the computer", async () => {
  const { pass, state } = watching();
  await pass(5);
  state.takes = 1_000;
  state.mark = "b";
  assert.deepEqual(await pass(5), [true]);
  state.mark = "c";
  assert.deepEqual(await pass(15), []);
  assert.deepEqual(await pass(10), [true]);
});
