import assert from "node:assert/strict";
import { test } from "node:test";
import {
  COLLAB_PROTOCOL_VERSION,
  CollabProtocolError,
  assertCollabApprovalProposal,
  assertCollabAuthor,
  assertCollabInvite,
  assertCollabResourceGrants,
  assertCollabRoom,
  assertCollabSyncEvent,
  assertCollabToolRequest,
  assertCollabToolResult,
  assertContiguousSeq,
  computeCollabPayloadDigest,
  hashInviteToken,
  isProtectedBranch,
  isShareableClassification,
  matchesBranchGlob,
  type CollabApprovalProposalV1,
  type CollabAuthorV1,
  type CollabSyncEventV1,
} from "./index.js";

const author: CollabAuthorV1 = {
  id: "member-1",
  displayName: "Alex",
  kind: "collaborator",
  role: "editor",
  modelLabel: "gpt-test",
  costUsd: 0.01,
};

const validGrants = {
  github: {
    repository: "teyrin/demo",
    allowedBranchGlobs: ["collab/*", "feature/**"],
    protectDefaultBranch: true,
  },
  cloudflare: {
    projectName: "demo-site",
    allowPreviewDeploy: true,
    allowProductionDeploy: false,
  },
  supabase: {
    projectRef: "abcdefghijklmnopqrst",
    allowDevBranch: true,
    allowProductionWrite: false,
  },
  codingSandbox: { workspaceId: "ws-demo", readOnly: false },
  personalConnectorsAllowed: false,
};

function clone<T>(value: T): T {
  return structuredClone(value);
}

function proposal(): CollabApprovalProposalV1 {
  return {
    version: COLLAB_PROTOCOL_VERSION,
    id: "p1",
    roomId: "room-1",
    idempotencyKey: "idem-1",
    payloadDigest: computeCollabPayloadDigest({ branch: "collab/x" }),
    actor: author,
    actionKind: "git.push",
    target: "teyrin/demo#collab/x",
    preview: { kind: "command", text: "git push origin collab/x" },
    status: "pending",
    createdAt: "2026-11-27T00:00:00.000Z",
  };
}

function event(payload: CollabSyncEventV1["payload"]): CollabSyncEventV1 {
  return {
    version: COLLAB_PROTOCOL_VERSION,
    seq: 1,
    roomId: "room-1",
    timestamp: "2026-11-27T00:00:00.000Z",
    author,
    classification: "internal",
    payload,
  };
}

test("hashInviteToken is a stable SHA-256 hex digest", () => {
  assert.equal(
    hashInviteToken("abc"),
    "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
  );
  assert.throws(() => hashInviteToken(""), CollabProtocolError);
});

test("branch globs match one segment with * and many with **", () => {
  assert.equal(matchesBranchGlob("collab/alex", "collab/*"), true);
  assert.equal(matchesBranchGlob("collab/alex/deep", "collab/*"), false);
  assert.equal(matchesBranchGlob("collab/alex/deep", "collab/**"), true);
  assert.equal(matchesBranchGlob("refs/heads/collab/a", "collab/*"), true);
  assert.equal(matchesBranchGlob("main", "collab/*"), false);
  assert.equal(matchesBranchGlob("feature.x", "feature-x"), false);
  assert.equal(matchesBranchGlob("", "*"), false);
});

test("main and master are protected, case-insensitively", () => {
  assert.equal(isProtectedBranch("main"), true);
  assert.equal(isProtectedBranch("MASTER"), true);
  assert.equal(isProtectedBranch("refs/heads/main"), true);
  assert.equal(isProtectedBranch("collab/main"), false);
});

test("valid resource grants pass", () => {
  assert.doesNotThrow(() => assertCollabResourceGrants(validGrants));
  assert.doesNotThrow(() =>
    assertCollabResourceGrants({ personalConnectorsAllowed: false }),
  );
});

test("resource grants reject personal connectors and unknown fields", () => {
  const open = { ...clone(validGrants), personalConnectorsAllowed: true };
  assert.throws(() => assertCollabResourceGrants(open), CollabProtocolError);
  const { personalConnectorsAllowed: _omitted, ...missing } = validGrants;
  void _omitted;
  assert.throws(() => assertCollabResourceGrants(missing), CollabProtocolError);
  assert.throws(
    () => assertCollabResourceGrants({ ...validGrants, gmail: {} }),
    CollabProtocolError,
  );
});

test("resource grants reject wildcard repositories", () => {
  for (const repository of ["teyrin/*", "*", "*/demo", "teyrin", "a/b/c"]) {
    const grants = clone(validGrants);
    grants.github.repository = repository;
    assert.throws(
      () => assertCollabResourceGrants(grants),
      CollabProtocolError,
      repository,
    );
  }
});

test("resource grants reject unprotected default branches", () => {
  const unprotected = clone(validGrants) as Record<string, unknown>;
  (unprotected.github as Record<string, unknown>).protectDefaultBranch = false;
  assert.throws(
    () => assertCollabResourceGrants(unprotected),
    CollabProtocolError,
  );
  for (const glob of ["main", "master", "*", "**", "m*", "refs/heads/main"]) {
    const grants = clone(validGrants);
    grants.github.allowedBranchGlobs = [glob];
    assert.throws(
      () => assertCollabResourceGrants(grants),
      CollabProtocolError,
      glob,
    );
  }
  const empty = clone(validGrants);
  empty.github.allowedBranchGlobs = [];
  assert.throws(() => assertCollabResourceGrants(empty), CollabProtocolError);
});

test("resource grants reject production access", () => {
  const cf = clone(validGrants) as Record<string, unknown>;
  (cf.cloudflare as Record<string, unknown>).allowProductionDeploy = true;
  assert.throws(() => assertCollabResourceGrants(cf), CollabProtocolError);
  const sb = clone(validGrants) as Record<string, unknown>;
  (sb.supabase as Record<string, unknown>).allowProductionWrite = true;
  assert.throws(() => assertCollabResourceGrants(sb), CollabProtocolError);
  const badRef = clone(validGrants);
  badRef.supabase.projectRef = "*";
  assert.throws(() => assertCollabResourceGrants(badRef), CollabProtocolError);
  const badWorkspace = clone(validGrants);
  badWorkspace.codingSandbox.workspaceId = "../etc";
  assert.throws(
    () => assertCollabResourceGrants(badWorkspace),
    CollabProtocolError,
  );
});

test("authors validate role, kind and cost", () => {
  assert.doesNotThrow(() => assertCollabAuthor(author));
  assert.throws(
    () => assertCollabAuthor({ ...author, role: "admin" }),
    CollabProtocolError,
  );
  assert.throws(
    () => assertCollabAuthor({ ...author, costUsd: -1 }),
    CollabProtocolError,
  );
  assert.throws(
    () => assertCollabAuthor({ ...author, token: "x" }),
    CollabProtocolError,
  );
});

test("invites hold only a token hash", () => {
  const invite = {
    version: 1,
    id: "inv-1",
    roomId: "room-1",
    tokenHash: hashInviteToken("secret"),
    role: "viewer",
    createdAt: "2026-11-27T00:00:00.000Z",
    expiresAt: "2026-12-27T00:00:00.000Z",
    revoked: false,
  };
  assert.doesNotThrow(() => assertCollabInvite(invite));
  assert.throws(
    () => assertCollabInvite({ ...invite, tokenHash: "secret" }),
    CollabProtocolError,
  );
  assert.throws(
    () => assertCollabInvite({ ...invite, revoked: "no" }),
    CollabProtocolError,
  );
});

test("rooms validate hosting mode, status and grants", () => {
  const room = {
    version: 1,
    id: "room-1",
    name: "Demo",
    hostingMode: "hybrid",
    hostStatus: "offline",
    owner: { ...author, kind: "owner", role: "trusted_collaborator" },
    createdAt: "2026-11-27T00:00:00.000Z",
    grants: validGrants,
  };
  assert.doesNotThrow(() => assertCollabRoom(room));
  assert.throws(
    () => assertCollabRoom({ ...room, hostingMode: "lan" }),
    CollabProtocolError,
  );
  assert.throws(
    () =>
      assertCollabRoom({
        ...room,
        grants: { ...validGrants, personalConnectorsAllowed: true },
      }),
    CollabProtocolError,
  );
});

test("payload digests ignore key order and detect changes", () => {
  assert.equal(
    computeCollabPayloadDigest({ a: 1, b: { c: 2, d: [1, 2] } }),
    computeCollabPayloadDigest({ b: { d: [1, 2], c: 2 }, a: 1 }),
  );
  assert.notEqual(
    computeCollabPayloadDigest({ sql: "select 1" }),
    computeCollabPayloadDigest({ sql: "drop table x" }),
  );
  assert.match(computeCollabPayloadDigest({}), /^[0-9a-f]{64}$/);
});

test("approval proposals and tool contracts validate", () => {
  assert.doesNotThrow(() => assertCollabApprovalProposal(proposal()));
  assert.throws(
    () =>
      assertCollabApprovalProposal({ ...proposal(), payloadDigest: "short" }),
    CollabProtocolError,
  );
  assert.throws(
    () => assertCollabApprovalProposal({ ...proposal(), status: "done" }),
    CollabProtocolError,
  );
  const request = {
    version: 1,
    requestId: "r1",
    roomId: "room-1",
    idempotencyKey: "idem-1",
    actor: author,
    tool: "git_push",
    actionKind: "git.push",
    target: "teyrin/demo#collab/x",
    payloadDigest: computeCollabPayloadDigest({ x: 1 }),
    arguments: { branch: "collab/x" },
  };
  assert.doesNotThrow(() => assertCollabToolRequest(request));
  assert.throws(
    () => assertCollabToolRequest({ ...request, actionKind: "rm -rf" }),
    CollabProtocolError,
  );
  const result = {
    version: 1,
    requestId: "r1",
    idempotencyKey: "idem-1",
    status: "pending_approval",
    proposalId: "p1",
  };
  assert.doesNotThrow(() => assertCollabToolResult(result));
  assert.throws(
    () => assertCollabToolResult({ ...result, proposalId: undefined }),
    CollabProtocolError,
  );
});

test("every sync event payload type validates", () => {
  const sha = computeCollabPayloadDigest("file");
  const payloads: CollabSyncEventV1["payload"][] = [
    { type: "message.posted", messageId: "m1", text: "hi" },
    {
      type: "file.shared",
      fileId: "f1",
      path: "src/a.ts",
      mediaType: "text/plain",
      sizeBytes: 4,
      sha256: sha,
      text: "file",
    },
    {
      type: "artifact.shared",
      artifactId: "a1",
      title: "T",
      kind: "md",
      content: "x",
    },
    { type: "code.diff_updated", path: "a.ts", unifiedDiff: "@@ -1 +1 @@" },
    { type: "terminal.chunk", runId: "run1", stream: "stdout", text: "ok" },
    { type: "proposal.created", proposal: proposal() },
    { type: "proposal.resolved", proposalId: "p1", status: "approved" },
    { type: "host.status_changed", status: "paused" },
    { type: "run.stopped", reason: "host stop" },
  ];
  for (const payload of payloads) {
    assert.doesNotThrow(() => assertCollabSyncEvent(event(payload)));
  }
});

test("sync events reject bad seq, unknown types and extra fields", () => {
  const base = event({ type: "message.posted", messageId: "m", text: "x" });
  assert.throws(
    () => assertCollabSyncEvent({ ...base, seq: 0 }),
    CollabProtocolError,
  );
  assert.throws(
    () => assertCollabSyncEvent({ ...base, seq: 1.5 }),
    CollabProtocolError,
  );
  assert.throws(
    () => assertCollabSyncEvent({ ...base, payload: { type: "gmail.read" } }),
    CollabProtocolError,
  );
  assert.throws(
    () =>
      assertCollabSyncEvent({
        ...base,
        payload: {
          type: "message.posted",
          messageId: "m",
          text: "x",
          apiKey: "k",
        },
      }),
    CollabProtocolError,
  );
  assert.throws(
    () => assertCollabSyncEvent({ ...base, classification: "secret" }),
    CollabProtocolError,
  );
});

test("assertContiguousSeq rejects invalid afterSeq values", () => {
  assert.doesNotThrow(() => assertContiguousSeq([], 0));
  for (const afterSeq of [-1, 1.5, Number.NaN]) {
    assert.throws(
      () => assertContiguousSeq([], afterSeq),
      (error: unknown) =>
        error instanceof CollabProtocolError &&
        /non-negative integer/i.test(error.message),
    );
  }
});

test("sequence contiguity and shareable classifications", () => {
  assert.doesNotThrow(() =>
    assertContiguousSeq([{ seq: 4 }, { seq: 5 }, { seq: 6 }], 3),
  );
  assert.throws(
    () => assertContiguousSeq([{ seq: 4 }, { seq: 6 }], 3),
    CollabProtocolError,
  );
  assert.equal(isShareableClassification("public"), true);
  assert.equal(isShareableClassification("internal"), true);
  assert.equal(isShareableClassification("confidential"), false);
  assert.equal(isShareableClassification("restricted"), false);
  assert.equal(isShareableClassification(undefined), false);
});
