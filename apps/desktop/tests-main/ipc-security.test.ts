import assert from "node:assert/strict";
import test from "node:test";

import {
  approvedDevelopmentUrl,
  isTrustedIpcSender,
} from "../src/main/ipc-security.js";

function event(input: {
  readonly frameUrl: string;
  readonly mainFrame?: boolean;
  readonly senderId?: number;
}) {
  const mainFrame = { url: input.frameUrl };
  return {
    sender: { id: input.senderId ?? 7, mainFrame },
    senderFrame:
      input.mainFrame === false ? { url: input.frameUrl } : mainFrame,
  } as never;
}

const packagedUrl =
  "file:///C:/Program%20Files/Teyrin/resources/app.asar/dist/renderer/index.html";

test("packaged IPC accepts only the exact registered main frame and packaged URL", () => {
  const policy = {
    developmentUrl: "https://attacker.example/",
    expectedPackagedUrl: packagedUrl,
    expectedWebContentsId: 7,
    packaged: true,
  } as const;
  assert.equal(
    isTrustedIpcSender(event({ frameUrl: packagedUrl }), policy),
    true,
  );
  assert.equal(
    isTrustedIpcSender(
      event({ frameUrl: "file:///C:/tmp/attacker.html" }),
      policy,
    ),
    false,
  );
  assert.equal(
    isTrustedIpcSender(event({ frameUrl: packagedUrl, senderId: 8 }), policy),
    false,
  );
  assert.equal(
    isTrustedIpcSender(
      event({ frameUrl: packagedUrl, mainFrame: false }),
      policy,
    ),
    false,
  );
  assert.equal(
    isTrustedIpcSender(
      event({ frameUrl: "https://attacker.example/" }),
      policy,
    ),
    false,
  );
});

test("development IPC accepts only one exact loopback application URL", () => {
  const policy = {
    developmentUrl: "http://127.0.0.1:5173/",
    expectedPackagedUrl: packagedUrl,
    expectedWebContentsId: 7,
    packaged: false,
  } as const;
  assert.equal(
    isTrustedIpcSender(event({ frameUrl: "http://127.0.0.1:5173/" }), policy),
    true,
  );
  assert.equal(
    isTrustedIpcSender(event({ frameUrl: "http://localhost:5173/" }), policy),
    false,
  );
  assert.equal(
    isTrustedIpcSender(
      event({ frameUrl: "http://127.0.0.1:5173/other" }),
      policy,
    ),
    false,
  );
});

test("development URL validation rejects remote, credentialled, and path URLs", () => {
  assert.equal(
    approvedDevelopmentUrl("http://127.0.0.1:5173/"),
    "http://127.0.0.1:5173/",
  );
  assert.equal(approvedDevelopmentUrl("https://example.com/"), undefined);
  assert.equal(
    approvedDevelopmentUrl("http://user:pass@localhost:5173/"),
    undefined,
  );
  assert.equal(approvedDevelopmentUrl("http://localhost:5173/app"), undefined);
});
