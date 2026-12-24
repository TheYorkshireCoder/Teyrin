import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";

import { BrowserControlManager } from "../src/main/browser-control.js";

const INNER_FRAME_HTML = `<!doctype html><html><head><title>Inner Frame</title></head><body>
  <label>Frame note <input id="frame-input" aria-label="Frame note"></label>
  <button id="frame-btn" onclick="document.getElementById('frame-status').textContent = 'Frame saved: ' + document.getElementById('frame-input').value">Save frame</button>
  <p id="frame-status">Idle</p>
</body></html>`;

const MAIN_HTML = `<!doctype html><html><head><title>Nested Controls</title></head><body>
  <label>Outer project <input id="outer-project" aria-label="Outer project"></label>
  <button id="outer-btn" onclick="document.getElementById('outer-status').textContent = 'Outer: ' + document.getElementById('outer-project').value">Preview</button>
  <p id="outer-status"></p>
  <div id="shadow-host"></div>
  <iframe id="inner-frame" src="/frame" style="width:320px;height:140px;"></iframe>
  <iframe id="opaque-frame" sandbox="allow-scripts" srcdoc="<button>Opaque</button>" style="width:200px;height:60px;"></iframe>
  <script>
    const host = document.getElementById('shadow-host');
    const root = host.attachShadow({ mode: 'open' });
    root.innerHTML = '<input aria-label="Shadow note"><button id="sbtn">Apply shadow</button><span id="sstatus"></span>';
    root.getElementById('sbtn').addEventListener('click', () => {
      root.getElementById('sstatus').textContent = 'Shadow: ' + root.querySelector('input').value;
    });
  </script>
</body></html>`;

const SECOND_HTML = `<!doctype html><html><head><title>Next Page</title></head><body><button id="next-btn">Next</button></body></html>`;

test("IR-414-04: controlled browser discovers & interacts with open shadow DOM + same-origin iframes, reports uninspectable iframes, and rejects stale refs", async (context) => {
  const server = createServer((request, response) => {
    if (request.url === "/frame") {
      response.writeHead(200, { "content-type": "text/html" });
      response.end(INNER_FRAME_HTML);
      return;
    }
    if (request.url === "/next") {
      response.writeHead(200, { "content-type": "text/html" });
      response.end(SECOND_HTML);
      return;
    }
    response.writeHead(200, { "content-type": "text/html" });
    response.end(MAIN_HTML);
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

    // Wait briefly for iframe document to finish loading
    await new Promise((resolve) => setTimeout(resolve, 150));

    const snap = await manager.readPage();
    assert.ok(snap.snapshotNonce);

    // 1. Outer controls present
    const outerInput = snap.elements.find(
      (el) => el.ariaLabel === "Outer project",
    );
    assert.ok(outerInput, "Expected outer input");

    // 2. Open shadow DOM controls present with inShadowDom + shadowHost
    const shadowInput = snap.elements.find(
      (el) => el.ariaLabel === "Shadow note",
    );
    const shadowBtn = snap.elements.find(
      (el) => el.inShadowDom === true && el.text.includes("Apply shadow"),
    );
    assert.ok(shadowInput, "Expected open shadow DOM input");
    assert.equal(shadowInput.inShadowDom, true);
    assert.equal(shadowInput.shadowHost, "div#shadow-host");
    assert.ok(shadowBtn, "Expected open shadow DOM button");

    // 3. Same-origin iframe controls present with framePath
    const frameInput = snap.elements.find(
      (el) => el.ariaLabel === "Frame note",
    );
    const frameBtn = snap.elements.find(
      (el) =>
        el.framePath === "iframe#inner-frame" && el.text.includes("Save frame"),
    );
    assert.ok(frameInput, "Expected same-origin iframe input");
    assert.equal(frameInput.framePath, "iframe#inner-frame");
    assert.ok(frameBtn, "Expected same-origin iframe button");

    // 4. Sandboxed opaque-origin iframe reported as uninspectable
    assert.ok(
      (snap.uninspectableAreas?.length ?? 0) >= 1,
      "Expected sandboxed iframe to appear in uninspectableAreas",
    );

    // 5. Interact with open shadow DOM & same-origin iframe via their selectors
    await manager.type(shadowInput.selector, "ShadowOK");
    await manager.click(shadowBtn.selector);

    await manager.type(frameInput.selector, "FrameOK");
    await manager.click(frameBtn.selector);

    const afterInteract = await manager.readPage();
    assert.match(afterInteract.text, /Frame saved: FrameOK/u);

    // 6. Stale ref from first snapshot MUST be rejected after re-read
    await assert.rejects(() => manager.click(shadowBtn.selector), /stale/iu);

    // 7. Ref from afterInteract MUST be rejected after navigation
    const nextRef = afterInteract.elements.find(
      (el) => el.inShadowDom === true,
    )?.selector;
    assert.ok(nextRef);
    await manager.open(`http://127.0.0.1:${port}/next`);
    await assert.rejects(() => manager.click(nextRef), /stale/iu);
  } finally {
    await manager.stopAll("test finished").catch(() => undefined);
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
