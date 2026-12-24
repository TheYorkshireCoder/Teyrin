import assert from "node:assert/strict";
import test from "node:test";

import {
  startMicrosoftOAuthCallbackReceiver,
  type MicrosoftOAuthFlowKind,
} from "../src/main/microsoft-oauth-callback-policy.js";

for (const flow of [
  "connect",
  "enable_sharepoint",
] as const satisfies readonly MicrosoftOAuthFlowKind[]) {
  test(`${flow} ignores hostile state callbacks and still accepts the valid callback`, async () => {
    const callbacks: { code: string; state: string }[] = [];
    let terminalCount = 0;
    let expectedState = "";
    const receiver = await startMicrosoftOAuthCallbackReceiver({
      flow,
      host: "127.0.0.1",
      isExpectedTerminalState: (state) => state === expectedState && !!state,
      onCallback: async (input) => {
        callbacks.push(input);
      },
      onTerminal: () => {
        terminalCount += 1;
      },
      path: "/oauth/callback",
      port: 0,
    });
    try {
      assert.equal(
        (await fetch(`${receiver.redirectUri}?code=hostile`)).status,
        400,
      );
      assert.equal(
        (await fetch(`${receiver.redirectUri}?code=hostile&state=wrong-state`))
          .status,
        400,
      );
      assert.equal(callbacks.length, 0);
      assert.equal(terminalCount, 0);

      expectedState = "valid-state";

      assert.equal(
        (
          await fetch(
            `${receiver.redirectUri}?code=valid-code&state=valid-state`,
          )
        ).status,
        200,
      );
      assert.deepEqual(callbacks, [
        { code: "valid-code", state: "valid-state" },
      ]);
      assert.equal(terminalCount, 1);
    } finally {
      receiver.close();
    }
  });
}
