import assert from "node:assert/strict";
import test from "node:test";

import type { HealthResponse } from "./health.js";

test("health response contract permits the approved shape", () => {
  const response: HealthResponse = {
    service: "control-plane",
    status: "ok",
    timestamp: "2026-08-11T00:00:00.000Z",
  };
  assert.equal(response.status, "ok");
});
