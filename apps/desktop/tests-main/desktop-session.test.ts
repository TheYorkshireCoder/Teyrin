import assert from "node:assert/strict";
import test from "node:test";
import {
  assertAuthenticatedControlPlaneSessionV2,
  type ControlPlaneCapabilityV2,
} from "@teyrin/contracts";

import { DesktopSessionAuthority } from "../src/main/desktop-session.js";

test("desktop sessions bind process identity, scope, capabilities, and auto-renew across long idle periods", () => {
  let now = new Date("2026-08-12T12:00:00.000Z");
  const authority = new DesktopSessionAuthority("device-1", () => now);
  const session = authority.issue(
    {
      tenantId: "local_tenant",
      userId: "user_local",
      workspaceId: "workspace_one",
    },
    3,
  );

  assert.equal(session.deviceId, "device-1");
  assert.equal(session.scope.workspaceId, "workspace_one");
  assert.equal(session.expiresAt, "2026-08-12T20:00:00.000Z");
  assert.equal(authority.requireWorkspaceEpoch(), 3);
  assert.match(session.processInstanceId, /^process_/);
  assert.doesNotThrow(() => assertAuthenticatedControlPlaneSessionV2(session));
  assert.equal(
    authority.require("microsoft.read").sessionId,
    session.sessionId,
  );

  // Advance past the initial 8-hour window (9 hours): session slides forward
  // while preserving sessionId, scope, processInstanceId, and workspaceEpoch.
  now = new Date("2026-08-12T21:00:00.000Z");
  const renewed9h = authority.require("microsoft.read");
  assert.equal(renewed9h.sessionId, session.sessionId);
  assert.deepEqual(renewed9h.scope, session.scope);
  assert.equal(renewed9h.processInstanceId, session.processInstanceId);
  assert.equal(renewed9h.expiresAt, "2026-08-13T05:00:00.000Z");
  assert.doesNotThrow(() =>
    assertAuthenticatedControlPlaneSessionV2(renewed9h),
  );
  assert.equal(authority.requireWorkspaceEpoch(), 3);
  assert.equal(
    authority.requireSameSession(session.sessionId, "chat.stream").sessionId,
    session.sessionId,
  );

  // Advance by 48 hours from issue: session still slides forward seamlessly.
  now = new Date("2026-08-14T12:00:00.000Z");
  const renewed48h = authority.requireSameSession(
    session.sessionId,
    "chat.stream",
  );
  assert.equal(renewed48h.sessionId, session.sessionId);
  assert.deepEqual(renewed48h.scope, session.scope);
  assert.equal(renewed48h.processInstanceId, session.processInstanceId);
  assert.equal(renewed48h.expiresAt, "2026-08-14T20:00:00.000Z");
  assert.doesNotThrow(() =>
    assertAuthenticatedControlPlaneSessionV2(renewed48h),
  );
  assert.equal(authority.requireWorkspaceEpoch(), 3);
});

test("unissued desktop sessions fail closed", () => {
  const authority = new DesktopSessionAuthority();
  assert.throws(
    () => authority.require("microsoft.read"),
    /^Error: Authenticated desktop session is unavailable or expired\.$/,
  );
  assert.throws(
    () => authority.requireWorkspaceEpoch(),
    /^Error: Authenticated desktop session is unavailable or expired\.$/,
  );
  assert.throws(
    () => authority.requireSameSession("desktop_missing", "chat.stream"),
    /^Error: Authenticated desktop session is unavailable or expired\.$/,
  );
});

test("desktop session revocation fails closed immediately", () => {
  let now = new Date("2026-08-12T12:00:00.000Z");
  const authority = new DesktopSessionAuthority("device-1", () => now);
  const session = authority.issue(
    {
      tenantId: "local_tenant",
      userId: "user_local",
      workspaceId: "workspace_one",
    },
    1,
  );
  authority.revoke();
  assert.throws(
    () => authority.require("microsoft.read"),
    /^Error: Authenticated desktop session is unavailable or expired\.$/,
  );
  assert.throws(
    () => authority.requireWorkspaceEpoch(),
    /^Error: Authenticated desktop session is unavailable or expired\.$/,
  );
  assert.throws(
    () => authority.requireSameSession(session.sessionId, "chat.stream"),
    /^Error: Authenticated desktop session is unavailable or expired\.$/,
  );

  // Advancing the clock after revoke never revives a revoked session.
  now = new Date("2026-08-12T22:00:00.000Z");
  assert.throws(
    () => authority.require("microsoft.read"),
    /^Error: Authenticated desktop session is unavailable or expired\.$/,
  );
});

test("missing capability still fails closed without renewing the session", () => {
  let now = new Date("2026-08-12T12:00:00.000Z");
  const authority = new DesktopSessionAuthority("device-1", () => now);
  authority.issue(
    {
      tenantId: "local_tenant",
      userId: "user_local",
      workspaceId: "workspace_one",
    },
    1,
  );
  now = new Date("2026-08-12T21:00:00.000Z");
  assert.throws(
    () => authority.require("not.a.capability" as ControlPlaneCapabilityV2),
    /^Error: Authenticated desktop capability is required\.$/,
  );
});

test("issuing a new workspace epoch invalidates the previous session", () => {
  const authority = new DesktopSessionAuthority();
  const first = authority.issue(
    {
      tenantId: "local_tenant",
      userId: "user_local",
      workspaceId: "workspace_one",
    },
    1,
  );
  const second = authority.issue(
    {
      tenantId: "local_tenant",
      userId: "user_local",
      workspaceId: "workspace_two",
    },
    2,
  );
  assert.notEqual(first.sessionId, second.sessionId);
  assert.equal(
    authority.require("workspace.read").scope.workspaceId,
    "workspace_two",
  );
  assert.equal(authority.requireWorkspaceEpoch(), 2);
  assert.throws(
    () => authority.requireSameSession(first.sessionId, "chat.stream"),
    /workspace changed/,
  );
});
