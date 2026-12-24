import assert from "node:assert/strict";
import test from "node:test";

import { startLoopbackOAuthReceiver } from "../src/main/oauth-callback.js";

test("accepts one loopback GET callback and returns a locked-down success page", async () => {
  const callbacks: { code: string; state: string }[] = [];
  const receiver = await startLoopbackOAuthReceiver({
    host: "127.0.0.1",
    isExpectedTerminalState: (state) => state === "random-state",
    onCallback: async (input) => {
      callbacks.push(input);
    },
    path: "/oauth/callback",
    port: 0,
  });
  try {
    const response = await fetch(
      `${receiver.redirectUri}?code=single-use-code&state=random-state`,
    );
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.match(
      response.headers.get("content-security-policy") ?? "",
      /default-src 'none'/,
    );
    assert.match(await response.text(), /Teyrin is connected/);
    assert.deepEqual(callbacks, [
      { code: "single-use-code", state: "random-state" },
    ]);
  } finally {
    receiver.close();
  }
});

test("rejects wrong paths without consuming the callback and handles provider denial", async () => {
  let calls = 0;
  const receiver = await startLoopbackOAuthReceiver({
    host: "127.0.0.1",
    isExpectedTerminalState: (state) => state === "random-state",
    onCallback: async () => {
      calls += 1;
    },
    path: "/oauth/callback",
    port: 0,
  });
  try {
    const wrongPath = await fetch(
      receiver.redirectUri.replace("/oauth/callback", "/favicon.ico"),
    );
    assert.equal(wrongPath.status, 404);
    const hostileDenial = await fetch(
      `${receiver.redirectUri}?error=access_denied&state=wrong-state`,
    );
    assert.equal(hostileDenial.status, 400);
    const denied = await fetch(
      `${receiver.redirectUri}?error=access_denied&state=random-state`,
    );
    assert.equal(denied.status, 400);
    assert.equal(calls, 0);
    assert.match(await denied.text(), /could not connect/);
  } finally {
    receiver.close();
  }
});

test("a rejected callback does not consume the receiver before a valid callback", async () => {
  const receiver = await startLoopbackOAuthReceiver({
    host: "127.0.0.1",
    isExpectedTerminalState: (state) => state === "expected-state",
    onCallback: async ({ state }) => {
      if (state !== "expected-state") throw new Error("invalid state");
    },
    path: "/oauth/callback",
    port: 0,
  });
  try {
    const hostile = await fetch(
      `${receiver.redirectUri}?code=hostile&state=wrong-state`,
    );
    assert.equal(hostile.status, 400);
    const valid = await fetch(
      `${receiver.redirectUri}?code=valid&state=expected-state`,
    );
    assert.equal(valid.status, 200);
  } finally {
    receiver.close();
  }
});

test("a valid callback whose credential exchange fails never renders success", async () => {
  const receiver = await startLoopbackOAuthReceiver({
    host: "127.0.0.1",
    isExpectedTerminalState: (state) => state === "expected-state",
    onCallback: async () => {
      throw new Error("provider response contained secret-token-value");
    },
    path: "/oauth/callback",
    port: 0,
  });
  try {
    const failed = await fetch(
      `${receiver.redirectUri}?code=one-time-code&state=expected-state`,
    );
    const body = await failed.text();
    assert.equal(failed.status, 400);
    assert.match(body, /could not connect/);
    assert.doesNotMatch(body, /Teyrin is connected/);
    assert.doesNotMatch(body, /secret-token-value/);
  } finally {
    receiver.close();
  }
});
