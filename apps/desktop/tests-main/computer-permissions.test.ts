import assert from "node:assert/strict";
import test from "node:test";

import {
  computerPermissionProblem,
  readComputerPermissions,
  askMacToListTeyrin,
} from "../src/main/computer-permissions.js";
import { buildComputerTools } from "../src/main/computer-tools.js";

test("macOS permissions are read from the system and never prompt", () => {
  const prompts: boolean[] = [];
  const permissions = readComputerPermissions({
    getMediaAccessStatus: () => "not-determined",
    isTrustedAccessibilityClient: (prompt) => {
      prompts.push(prompt);
      return false;
    },
    platform: "darwin",
  });
  assert.deepEqual(permissions, {
    accessibility: "denied",
    screenRecording: "not_determined",
  });
  assert.deepEqual(prompts, [false]);
  assert.deepEqual(readComputerPermissions({ platform: "win32" }), {
    accessibility: "not_applicable",
    screenRecording: "not_applicable",
  });
  assert.match(
    computerPermissionProblem("input", permissions) ?? "",
    /Accessibility permission/u,
  );
  // Not yet asked is not a refusal: macOS asks the owner the first time.
  assert.equal(computerPermissionProblem("screen", permissions), undefined);
});

test("a computer action with Accessibility missing is refused before any approval card", async () => {
  let approvals = 0;
  const tools = buildComputerTools({
    gate: {
      run: async () => {
        approvals += 1;
        throw new Error("the gate must not be reached");
      },
    } as never,
    manager: {} as never,
    maxResultBytes: 64_000,
    permissionProblem: (needs) =>
      needs === "input" ? "Teyrin needs Accessibility permission." : undefined,
  });
  const openApp = tools.find((tool) => tool.name === "computer.open_app");
  assert.ok(openApp);
  const result = await openApp.execute(
    { name: "Notes" },
    new AbortController().signal,
    { currentClassification: "internal", toolCallId: "call_1" },
  );
  assert.equal(result.status, "error");
  assert.match(result.content, /Accessibility permission/u);
  assert.equal(approvals, 0);
});

test("setting up a permission asks macOS to list this copy, only when it is missing", async () => {
  const prompts: boolean[] = [];
  let screenRequests = 0;
  const probe = (accessibility: boolean, screen: string) => ({
    getMediaAccessStatus: () => screen,
    isTrustedAccessibilityClient: (prompt: boolean) => {
      if (prompt) prompts.push(prompt);
      return accessibility;
    },
    platform: "darwin" as const,
    requestScreenAccess: async () => {
      screenRequests += 1;
    },
  });
  await askMacToListTeyrin("accessibility", probe(false, "denied"));
  await askMacToListTeyrin("screenRecording", probe(false, "not-determined"));
  assert.deepEqual(prompts, [true]);
  assert.equal(screenRequests, 1);

  await askMacToListTeyrin("accessibility", probe(true, "granted"));
  await askMacToListTeyrin("screenRecording", probe(true, "granted"));
  await askMacToListTeyrin("accessibility", {
    ...probe(false, "denied"),
    platform: "win32",
  });
  assert.deepEqual(prompts, [true]);
  assert.equal(screenRequests, 1);
});
