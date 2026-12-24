import assert from "node:assert/strict";
import test from "node:test";

import {
  DEVELOPER_CONNECTION_PROVIDERS_V1,
  DEVELOPER_CONNECTION_RESOURCE_KINDS_V1,
  DEVELOPER_WORKSPACE_PROVIDERS_V1,
  DEVELOPER_WORKSPACE_RESOURCE_KINDS_V1,
} from "./index.js";

test("every connectable provider can appear in a workspace view", () => {
  // These drifted. Notion could be connected but not represented, so a single
  // Notion connection failed the whole view's validation and took every other
  // connection down with it: the app showed nothing connected at all.
  for (const provider of DEVELOPER_CONNECTION_PROVIDERS_V1) {
    assert.ok(
      (DEVELOPER_WORKSPACE_PROVIDERS_V1 as readonly string[]).includes(
        provider,
      ),
      `${provider} can be connected but cannot be shown in a workspace`,
    );
  }
});

test("every grantable resource kind can appear in a workspace view", () => {
  for (const kind of DEVELOPER_CONNECTION_RESOURCE_KINDS_V1) {
    assert.ok(
      (DEVELOPER_WORKSPACE_RESOURCE_KINDS_V1 as readonly string[]).includes(
        kind,
      ),
      `${kind} can be granted but cannot be shown in a workspace`,
    );
  }
});
