import assert from "node:assert/strict";
import test from "node:test";

import {
  buildSafeContextMenuTemplate,
  normaliseSafeExternalUrl,
} from "../src/main/context-menu.js";

test("context menu exposes only native edit roles and no development escape", () => {
  const items = buildSafeContextMenuTemplate(
    { editable: true, linkUrl: "", selectionText: "Founder note" },
    () => undefined,
  );
  assert.deepEqual(
    items.map((item) => item.role ?? item.type),
    ["cut", "copy", "paste", "separator", "selectAll"],
  );
  assert.equal(
    items.some((item) => item.label === "Inspect Element"),
    false,
  );
});

test("context menu revalidates links before external navigation", () => {
  let opened: string | undefined;
  const items = buildSafeContextMenuTemplate(
    {
      editable: false,
      linkUrl: "https://docs.example.test/guide?view=founder",
      selectionText: "",
    },
    (url) => {
      opened = url;
    },
  );
  const external = items.find((item) => item.label === "Open link in browser");
  assert.ok(external?.click);
  external.click?.(undefined as never, undefined as never, undefined as never);
  assert.equal(opened, "https://docs.example.test/guide?view=founder");
  assert.equal(normaliseSafeExternalUrl("http://example.test"), undefined);
  assert.equal(normaliseSafeExternalUrl("https://127.0.0.1/admin"), undefined);
  assert.equal(
    normaliseSafeExternalUrl("https://user:pass@example.test"),
    undefined,
  );
});
