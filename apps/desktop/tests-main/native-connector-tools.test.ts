import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";

import { nativeConnectorTools } from "../src/renderer/components/settings/native-connector-tools.js";

const mainFolder = path.join(process.cwd(), "src", "main");
const mainSource = readdirSync(mainFolder)
  .filter((name) => name.endsWith(".ts"))
  .map((name) => readFileSync(path.join(mainFolder, name), "utf8"))
  .join("\n");

test("every tool listed under Connections is a real tool", () => {
  for (const [connector, tools] of Object.entries(nativeConnectorTools)) {
    for (const { name } of tools) {
      assert.ok(
        mainSource.includes(`name: "${name}"`),
        `${connector}: ${name}`,
      );
    }
  }
});

test("a listed tool that asks first is never shown as reading", () => {
  for (const tools of Object.values(nativeConnectorTools)) {
    for (const { mode, name } of tools) {
      const asks = mainSource.includes(`toolName: "${name}"`);
      assert.equal(mode, asks ? "write" : "read", name);
    }
  }
});
