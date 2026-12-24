import assert from "node:assert/strict";
import test from "node:test";

import { sourcePolicyForChatIntent } from "../src/main/chat-intent.js";

test("chat intent never opts into workspace source retrieval", () => {
  assert.equal(sourcePolicyForChatIntent("chat"), "none");
  assert.equal(sourcePolicyForChatIntent("work"), "workspace");
  assert.equal(sourcePolicyForChatIntent("research"), "research");
  assert.equal(sourcePolicyForChatIntent(undefined), "workspace");
});
