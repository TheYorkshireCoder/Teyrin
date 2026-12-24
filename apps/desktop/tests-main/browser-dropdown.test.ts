import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";

import { BrowserControlManager } from "../src/main/browser-control.js";

const PAGE = `<!doctype html><html><head><title>Rooms</title></head><body>
<form id="booking">
  <label for="room">Room</label>
  <select id="room"><option value="a">Room A</option><option value="b">Room B</option></select>
  <label>Your   surname <input id="name"></label>
</form></body></html>`;

test("the controlled browser lists a dropdown's options and chooses one by its label", async (context) => {
  const server = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "text/html" });
    response.end(PAGE);
  });
  await new Promise<void>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve()),
  );
  const { port } = server.address() as AddressInfo;
  const manager = new BrowserControlManager({ headless: true });
  try {
    try {
      await manager.open(`http://127.0.0.1:${port}/`);
    } catch (error) {
      context.skip(`No browser available here: ${String(error)}`);
      return;
    }
    const before = await manager.readPage();
    const room = before.elements.find((element) => element.tag === "select");
    assert.deepEqual(room?.options, ["Room A", "Room B"]);
    assert.equal(room?.selected, "Room A");
    assert.equal(room?.label, "Room");
    const name = before.elements.find((element) => element.tag === "input");
    assert.equal(name?.label, "Your surname");

    await manager.type("#room", "Room B");
    const after = await manager.readPage();
    assert.equal(
      after.elements.find((element) => element.tag === "select")?.selected,
      "Room B",
    );
    await assert.rejects(
      () => manager.type("#room", "Room Z"),
      /not one of this dropdown's options: Room A, Room B/u,
    );
  } finally {
    await manager.stopAll("test finished").catch(() => undefined);
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
