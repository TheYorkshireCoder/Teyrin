import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  CHAT_RUN_V1_CONTRACT_VERSION,
  MEMORY_CONTRACT_VERSION,
  type CanonicalScopeV2,
} from "@teyrin/contracts";
import { LocalStateStore, resolveLocalStatePolicy } from "@teyrin/local-state";

import {
  DEFAULT_REGIONAL_PREFERENCES_V1,
  DEFAULT_WORKFORCE_POLICY_V1,
  FounderStateRepository,
  normalizeRegionalPreferencesV1,
  normalizeWorkforcePolicy,
  type PersistentAgentActivityView,
  type PersistentAgentMemoryView,
  type PersistentAgentProfileView,
} from "./index.js";

const scope: CanonicalScopeV2 = {
  tenantId: "tenant_1",
  userId: "user_1",
  workspaceId: "workspace_1",
};
const access = { ...scope, sessionId: "session_1", teamIds: [] };

test("durably restores canonical memory across model switching", () => {
  const directory = mkdtempSync(join(tmpdir(), "teyrin-founder-state-"));
  const databasePath = join(directory, "state.sqlite");
  const key = randomBytes(32);
  const keyProvider = { getProfileKey: () => ({ key, keyId: "test-key" }) };
  const firstStore = new LocalStateStore({
    databasePath,
    keyProvider,
    profileId: "founder-alpha",
  });
  const first = new FounderStateRepository(firstStore, scope);
  const memory = first.loadMemory();
  memory.remember({
    access,
    candidate: {
      category: "preference",
      confidence: 0.9,
      createdBy: "user",
      naturalLanguage: "Use concise weekly reports.",
      object: "concise weekly reports",
      observedAt: "2026-08-12T12:00:00.000Z",
      predicate: "report.preference",
      provenance: [
        {
          evidenceId: "evidence_1",
          observedAt: "2026-08-12T12:00:00.000Z",
          permissionStatus: "active",
          sourceType: "user_statement",
          trust: "explicit_user",
        },
      ],
      scope: {
        ownerUserId: scope.userId,
        scopeId: scope.userId,
        type: "user_private",
      },
      sensitivity: "internal",
    },
    contractVersion: MEMORY_CONTRACT_VERSION,
    mode: "explicit_remember",
  });
  memory.remember({
    access,
    candidate: {
      category: "fact",
      confidence: 1,
      createdBy: "user",
      naturalLanguage: "Workspace one uses the Atlas codename.",
      object: "Atlas",
      observedAt: "2026-08-13T12:00:00.000Z",
      predicate: "workspace.codename",
      provenance: [
        {
          evidenceId: "evidence_atlas",
          observedAt: "2026-08-13T12:00:00.000Z",
          sourceType: "user_statement",
          trust: "explicit_user",
        },
      ],
      scope: {
        ownerUserId: scope.userId,
        scopeId: scope.workspaceId,
        type: "workspace_private",
      },
      sensitivity: "internal",
    },
    contractVersion: MEMORY_CONTRACT_VERSION,
    mode: "explicit_remember",
  });
  first.saveMemory(memory);
  firstStore.close();

  const secondStore = new LocalStateStore({
    databasePath,
    keyProvider,
    profileId: "founder-alpha",
  });
  const restored = new FounderStateRepository(secondStore, scope).loadMemory();
  const result = restored.search({
    access,
    asOf: "2026-08-12T12:00:00.000Z",
    contractVersion: MEMORY_CONTRACT_VERSION,
    limit: 10,
    maxSensitivity: "internal",
    purpose: "assistant_context",
    query: "weekly reports",
  });
  assert.equal(result.length, 1);
  assert.equal(restored.verifyEventChain(scope.tenantId), true);
  secondStore.close();
});

test("durably restores cited conversation checkpoints and cache metadata", () => {
  const directory = mkdtempSync(join(tmpdir(), "teyrin-founder-state-"));
  const databasePath = join(directory, "state.sqlite");
  const key = randomBytes(32);
  const keyProvider = { getProfileKey: () => ({ key, keyId: "test-key" }) };
  const state = new LocalStateStore({
    databasePath,
    keyProvider,
    profileId: "founder-alpha",
  });
  const repository = new FounderStateRepository(state, scope);
  const conversation = repository.loadConversation("conversation_1");
  conversation.addMessage(scope, "conversation_1", {
    content: "Revision P03 is approved.",
    role: "assistant",
    sensitivity: "internal",
    sourcePointers: [
      { locator: "page:3", sourceId: "source_1", versionId: "P03" },
    ],
    sourceTrust: "verified",
  });
  conversation.createCheckpoint(scope, "conversation_1", {
    decisions: ["Use P03"],
    endSequence: 1,
    namedEntities: ["P03"],
    startSequence: 1,
    summariser: { model: "model-neutral", version: "1" },
    summary: "P03 is approved.",
    unresolvedCommitments: [],
  });
  repository.saveConversation(conversation, "conversation_1");
  repository.saveContextMetadata({
    cacheMetadata: { source_1: { permissionStatus: "active" } },
    telemetry: [],
  });
  state.close();

  const restoredStore = new LocalStateStore({
    databasePath,
    keyProvider,
    profileId: "founder-alpha",
  });
  const restored = new FounderStateRepository(restoredStore, scope);
  assert.equal(
    restored.listConversations()[0]?.conversationId,
    "conversation_1",
  );
  assert.equal(restored.listConversations()[0]?.title, "Untitled chat");
  assert.equal(restored.listConversations()[0]?.pinned, false);
  assert.equal(
    restored.setConversationPinned("conversation_1", true).pinned,
    true,
  );
  assert.equal(restored.listConversations()[0]?.pinned, true);
  assert.equal(
    restored
      .loadConversation("conversation_1")
      .checkpoints(scope, "conversation_1")[0]?.sourcePointers[0]?.sourceId,
    "source_1",
  );
  assert.deepEqual(restored.loadContextMetadata()?.cacheMetadata, {
    source_1: { permissionStatus: "active" },
  });
  restoredStore.close();
});

test("rejects a stale conversation snapshot instead of replacing a newer correction", () => {
  const directory = mkdtempSync(join(tmpdir(), "teyrin-founder-state-"));
  const state = new LocalStateStore({
    databasePath: join(directory, "state.sqlite"),
    keyProvider: {
      getProfileKey: () => ({ key: randomBytes(32), keyId: "test-key" }),
    },
    profileId: "founder-alpha",
  });
  const repository = new FounderStateRepository(state, scope);
  const initial = repository.loadConversation("conversation_stale");
  const added = initial.addMessage(scope, "conversation_stale", {
    content: "Create a Word document for password: fixture-secret.",
    role: "user",
    sensitivity: "internal",
    sourcePointers: [],
    sourceTrust: "user",
  });
  repository.saveConversation(initial, "conversation_stale");

  const correctingWriter = repository.loadConversation("conversation_stale");
  const staleWriter = repository.loadConversation("conversation_stale");
  correctingWriter.correctMessage(
    scope,
    "conversation_stale",
    added.id,
    {
      content: "Create a Word document for password: fixture-secret.",
      role: "user",
      sensitivity: "restricted",
      sourcePointers: [],
      sourceTrust: "user",
    },
    "classification repair",
  );
  repository.saveConversation(correctingWriter, "conversation_stale");
  staleWriter.addMessage(scope, "conversation_stale", {
    content: "stale follow-up",
    role: "assistant",
    sensitivity: "internal",
    sourcePointers: [],
    sourceTrust: "external",
  });

  assert.throws(
    () => repository.saveConversation(staleWriter, "conversation_stale"),
    /Conversation changed while this operation was running/u,
  );
  assert.equal(
    repository
      .loadConversation("conversation_stale")
      .project(scope, "conversation_stale")[0]?.message.sensitivity,
    "restricted",
  );
  state.close();
  rmSync(directory, { force: true, recursive: true });
});

test("durably restores a validated founder appearance preference", () => {
  const directory = mkdtempSync(join(tmpdir(), "teyrin-founder-state-"));
  const databasePath = join(directory, "state.sqlite");
  const key = randomBytes(32);
  const keyProvider = { getProfileKey: () => ({ key, keyId: "test-key" }) };
  const firstStore = new LocalStateStore({
    databasePath,
    keyProvider,
    profileId: "founder-alpha",
  });
  const first = new FounderStateRepository(firstStore, scope);
  assert.equal(first.loadAppearancePreference(), "light");
  first.saveAppearancePreference("light");
  firstStore.close();

  const restoredStore = new LocalStateStore({
    databasePath,
    keyProvider,
    profileId: "founder-alpha",
  });
  const restored = new FounderStateRepository(restoredStore, scope);
  assert.equal(restored.loadAppearancePreference(), "light");
  assert.throws(
    () => restored.saveAppearancePreference("invalid" as never),
    /appearance preference is invalid/,
  );
  restoredStore.close();
});

test("durably restores the owner's computer-control settings", () => {
  const directory = mkdtempSync(join(tmpdir(), "teyrin-founder-state-"));
  const databasePath = join(directory, "state.sqlite");
  const key = randomBytes(32);
  const keyProvider = { getProfileKey: () => ({ key, keyId: "test-key" }) };
  const firstStore = new LocalStateStore({
    databasePath,
    keyProvider,
    profileId: "founder-alpha",
  });
  const first = new FounderStateRepository(firstStore, scope);
  assert.deepEqual(first.loadComputerControlSettings(), {
    autoApproveRoutine: false,
    enabled: true,
  });
  first.saveComputerControlSettings({
    autoApproveRoutine: true,
    enabled: true,
  });
  first.saveComputerControlSettings({
    autoApproveRoutine: true,
    enabled: false,
  });
  firstStore.close();

  const restoredStore = new LocalStateStore({
    databasePath,
    keyProvider,
    profileId: "founder-alpha",
  });
  const restored = new FounderStateRepository(restoredStore, scope);
  assert.deepEqual(restored.loadComputerControlSettings(), {
    autoApproveRoutine: true,
    enabled: false,
  });
  assert.throws(
    () =>
      restored.saveComputerControlSettings({
        autoApproveRoutine: "yes" as never,
        enabled: true,
      }),
    /Computer control settings are invalid/,
  );
  restoredStore.close();
});

test("remembers which browser the owner chose", () => {
  const directory = mkdtempSync(join(tmpdir(), "teyrin-founder-state-"));
  const key = randomBytes(32);
  const open = () =>
    new LocalStateStore({
      databasePath: join(directory, "state.sqlite"),
      keyProvider: { getProfileKey: () => ({ key, keyId: "test-key" }) },
      profileId: "founder-alpha",
    });
  try {
    const store = open();
    const first = new FounderStateRepository(store, scope);
    assert.equal(first.loadBrowserPlace(), "pane");
    first.saveBrowserPlace("window");
    first.saveBrowserPlace("chrome");
    assert.throws(() => first.saveBrowserPlace("safari" as never));
    store.close();

    const reopened = open();
    const restored = new FounderStateRepository(reopened, scope);
    assert.equal(restored.loadBrowserPlace(), "chrome");
    reopened.close();
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
});

test("every setting this package saves is one the store accepts", () => {
  const source = readFileSync(
    new URL("../src/index.ts", import.meta.url),
    "utf8",
  );
  const constants = new Map(
    [...source.matchAll(/const ([A-Z_]+)\s*=\s*"([^"]+)"/gu)].map((match) => [
      match[1],
      match[2],
    ]),
  );
  const saved = [
    ...source.matchAll(
      /this\.#saveSetting(?:InTransaction)?(?:<[^(]*>)?\(\s*(?:transaction,\s*)?(?:"([^"]+)"|([A-Z_]+)\b)/gu,
    ),
  ].map((match) => match[1] ?? constants.get(match[2]!) ?? match[2]!);
  assert.ok(saved.length > 30, "the settings were not found in the source");
  assert.deepEqual(
    [...new Set(saved)].filter(
      (name) => !resolveLocalStatePolicy("founder.settings_v1", name),
    ),
    [],
    "add these to founder.settings_v1 in local-state's policy-matrix.ts",
  );
});

test("durably stores an explicit web-research consent preference", () => {
  const directory = mkdtempSync(join(tmpdir(), "teyrin-founder-state-"));
  const databasePath = join(directory, "state.sqlite");
  const key = randomBytes(32);
  const keyProvider = { getProfileKey: () => ({ key, keyId: "test-key" }) };
  const store = new LocalStateStore({
    databasePath,
    keyProvider,
    profileId: "founder-alpha",
  });
  const repository = new FounderStateRepository(store, scope);
  assert.equal(repository.loadWebResearchPreference(), "automatic");
  repository.saveWebResearchPreference("ask");
  assert.equal(repository.loadWebResearchPreference(), "ask");
  repository.saveWebResearchPreference("off");
  assert.equal(repository.loadWebResearchPreference(), "off");
  repository.saveWebResearchPreference("automatic");
  assert.equal(repository.loadWebResearchPreference(), "automatic");
  assert.throws(
    () => repository.saveWebResearchPreference("invalid" as never),
    /invalid/,
  );
  store.close();
});

test("private details are kept, and not readable in the file on disk", () => {
  const directory = mkdtempSync(join(tmpdir(), "teyrin-founder-state-"));
  const databasePath = join(directory, "state.sqlite");
  const key = randomBytes(32);
  const keyProvider = { getProfileKey: () => ({ key, keyId: "test-key" }) };
  const open = () =>
    new LocalStateStore({
      databasePath,
      keyProvider,
      profileId: "founder-alpha",
    });
  const details = [{ label: "Passport number", value: "9482QX7731" }];
  let store = open();
  assert.deepEqual(
    new FounderStateRepository(store, scope).loadPrivateDetails(),
    [],
  );
  new FounderStateRepository(store, scope).savePrivateDetails(details);
  store.close();
  store = open();
  assert.deepEqual(
    new FounderStateRepository(store, scope).loadPrivateDetails(),
    details,
  );
  store.close();
  for (const name of readdirSync(directory))
    assert.equal(
      readFileSync(join(directory, name)).includes("9482QX7731"),
      false,
      name,
    );
  rmSync(directory, { force: true, recursive: true });
});

test("principal memory and preferences survive an exact workspace switch", () => {
  const directory = mkdtempSync(join(tmpdir(), "teyrin-founder-state-"));
  const key = randomBytes(32);
  const keyProvider = { getProfileKey: () => ({ key, keyId: "test-key" }) };
  const store = new LocalStateStore({
    databasePath: join(directory, "state.sqlite"),
    keyProvider,
    profileId: "founder-alpha",
  });
  const principalRows = new Map<string, unknown>();
  const principalState = {
    load: <T>(resource: string) => principalRows.get(resource) as T | undefined,
    save: <T>(resource: string, payload: T) => {
      principalRows.set(resource, payload);
    },
  };
  const first = new FounderStateRepository(store, scope, principalState);
  const memory = first.loadMemory();
  memory.remember({
    access,
    candidate: {
      category: "preference",
      confidence: 1,
      createdBy: "user",
      naturalLanguage: "Always use metric units.",
      object: "metric units",
      observedAt: "2026-08-13T12:00:00.000Z",
      predicate: "units.preference",
      provenance: [
        {
          evidenceId: "evidence_metric",
          observedAt: "2026-08-13T12:00:00.000Z",
          sourceType: "user_statement",
          trust: "explicit_user",
        },
      ],
      scope: {
        ownerUserId: scope.userId,
        scopeId: scope.userId,
        type: "user_private",
      },
      sensitivity: "internal",
    },
    contractVersion: MEMORY_CONTRACT_VERSION,
    mode: "explicit_remember",
  });
  memory.remember({
    access,
    candidate: {
      category: "fact",
      confidence: 1,
      createdBy: "user",
      naturalLanguage: "Workspace one uses the Atlas codename.",
      object: "Atlas",
      observedAt: "2026-08-13T12:00:00.000Z",
      predicate: "workspace.codename",
      provenance: [
        {
          evidenceId: "evidence_atlas_principal",
          observedAt: "2026-08-13T12:00:00.000Z",
          sourceType: "user_statement",
          trust: "explicit_user",
        },
      ],
      scope: {
        ownerUserId: scope.userId,
        scopeId: scope.workspaceId,
        type: "workspace_private",
      },
      sensitivity: "internal",
    },
    contractVersion: MEMORY_CONTRACT_VERSION,
    mode: "explicit_remember",
  });
  first.saveMemory(memory);
  first.saveAppearancePreference("light");
  const secondScope = { ...scope, workspaceId: "workspace_2" };
  const second = new FounderStateRepository(store, secondScope, principalState);
  assert.equal(second.loadAppearancePreference(), "light");
  assert.equal(
    second
      .loadMemory()
      .exportTenantState(scope.tenantId)
      .records.some(
        (record) => record.naturalLanguage === "Always use metric units.",
      ),
    true,
  );
  assert.equal(
    second.loadMemory().search({
      access: { ...secondScope, sessionId: "session_2", teamIds: [] },
      asOf: "2026-08-13T12:00:00.000Z",
      contractVersion: MEMORY_CONTRACT_VERSION,
      limit: 10,
      maxSensitivity: "internal",
      purpose: "assistant_context",
      query: "Atlas codename",
    }).length,
    0,
  );
  assert.deepEqual(second.listConversations(), []);
  store.close();
});

test("automatic memory is enabled by default and persists as a principal preference", () => {
  const directory = mkdtempSync(join(tmpdir(), "teyrin-founder-state-"));
  const key = randomBytes(32);
  const store = new LocalStateStore({
    databasePath: join(directory, "state.sqlite"),
    keyProvider: { getProfileKey: () => ({ key, keyId: "test-key" }) },
    profileId: "founder-alpha",
  });
  const principalRows = new Map<string, unknown>();
  const principalState = {
    load: <T>(resource: string) => principalRows.get(resource) as T | undefined,
    save: <T>(resource: string, payload: T) => {
      principalRows.set(resource, payload);
    },
  };
  const first = new FounderStateRepository(store, scope, principalState);
  assert.equal(first.loadAutomaticMemoryPreference(), "on");
  first.saveAutomaticMemoryPreference("off");
  const switchedScope = { ...scope, workspaceId: "workspace_2" };
  assert.equal(
    new FounderStateRepository(
      store,
      switchedScope,
      principalState,
    ).loadAutomaticMemoryPreference(),
    "off",
  );
  store.close();
});

test("conversation and context cache identifiers cannot cross workspace scope", () => {
  const directory = mkdtempSync(join(tmpdir(), "teyrin-founder-state-"));
  const key = randomBytes(32);
  const store = new LocalStateStore({
    databasePath: join(directory, "state.sqlite"),
    keyProvider: { getProfileKey: () => ({ key, keyId: "test-key" }) },
    profileId: "founder-alpha",
  });
  const principalRows = new Map<string, unknown>();
  const principalState = {
    load: <T>(resource: string) => principalRows.get(resource) as T | undefined,
    save: <T>(resource: string, payload: T) => {
      principalRows.set(resource, payload);
    },
  };
  const first = new FounderStateRepository(store, scope, principalState);
  first.bindConversationOrigin("conversation_shared");
  const conversation = first.loadConversation("conversation_shared");
  conversation.addMessage(scope, "conversation_shared", {
    content: "Workspace one private context",
    role: "user",
    sensitivity: "internal",
    sourcePointers: [],
    sourceTrust: "verified",
  });
  first.saveConversation(conversation, "conversation_shared");
  assert.doesNotThrow(() =>
    first.assertConversationContinuation("conversation_shared"),
  );
  first.saveContextMetadata({
    cacheMetadata: { fingerprint: "workspace-one-only" },
    telemetry: [],
  });

  const secondScope = { ...scope, workspaceId: "workspace_2" };
  const second = new FounderStateRepository(store, secondScope, principalState);
  assert.throws(
    () => second.assertConversationContinuation("conversation_shared"),
    /different workspace/,
  );
  const originCount = principalRows.size;
  assert.throws(
    () => second.assertConversationContinuation("conversation_arbitrary"),
    /origin is unavailable/,
  );
  assert.equal(principalRows.size, originCount);
  assert.deepEqual(second.listConversations(), []);
  assert.deepEqual(
    second
      .loadConversation("conversation_shared")
      .project(secondScope, "conversation_shared"),
    [],
  );
  assert.equal(second.loadContextMetadata(), undefined);
  store.close();
});

test("deleting a conversation tombstones continuation and survives restart", () => {
  const directory = mkdtempSync(join(tmpdir(), "teyrin-founder-delete-"));
  const key = randomBytes(32);
  const store = new LocalStateStore({
    databasePath: join(directory, "state.sqlite"),
    keyProvider: { getProfileKey: () => ({ key, keyId: "test-key" }) },
    profileId: "founder-alpha",
  });
  const principalRows = new Map<string, unknown>();
  const principalState = {
    load: <T>(resource: string) => principalRows.get(resource) as T | undefined,
    save: <T>(resource: string, payload: T) => {
      principalRows.set(resource, payload);
    },
  };
  const repository = new FounderStateRepository(store, scope, principalState);
  repository.bindConversationOrigin("conversation_deleted");
  const conversation = repository.loadConversation("conversation_deleted");
  conversation.addMessage(scope, "conversation_deleted", {
    content: "Delete this chat",
    role: "user",
    sensitivity: "internal",
    sourcePointers: [],
    sourceTrust: "user",
  });
  repository.saveConversation(conversation, "conversation_deleted");
  const tombstone = repository.deleteConversation("conversation_deleted");
  assert.equal(tombstone.reason, "user_deleted");
  assert.deepEqual(repository.listConversations(), []);
  assert.throws(
    () => repository.assertConversationContinuation("conversation_deleted"),
    /different workspace|unavailable/,
  );
  const restored = new FounderStateRepository(store, scope, principalState);
  assert.deepEqual(restored.listConversations(), []);
  assert.throws(
    () => restored.loadConversation("conversation_deleted"),
    /deleted/,
  );
  assert.throws(
    () => restored.bindConversationOrigin("conversation_deleted"),
    /different workspace/,
  );
  store.close();
});

test("project-bound conversations cannot appear or continue in another project", () => {
  const directory = mkdtempSync(join(tmpdir(), "teyrin-founder-project-"));
  const key = randomBytes(32);
  const store = new LocalStateStore({
    databasePath: join(directory, "state.sqlite"),
    keyProvider: { getProfileKey: () => ({ key, keyId: "test-key" }) },
    profileId: "founder-alpha",
  });
  const principalRows = new Map<string, unknown>();
  const principalState = {
    load: <T>(resource: string) => principalRows.get(resource) as T | undefined,
    save: <T>(resource: string, payload: T) => {
      principalRows.set(resource, payload);
    },
  };
  const projectA = new FounderStateRepository(
    store,
    scope,
    principalState,
    "project_a",
  );
  projectA.bindConversationOrigin("conversation_project");
  const conversation = projectA.loadConversation("conversation_project");
  conversation.addMessage(scope, "conversation_project", {
    content: "Project A detail",
    role: "user",
    sensitivity: "confidential",
    sourcePointers: [],
    sourceTrust: "user",
  });
  projectA.saveConversation(conversation, "conversation_project");
  assert.equal(projectA.listConversations().length, 1);

  const projectB = new FounderStateRepository(
    store,
    scope,
    principalState,
    "project_b",
  );
  assert.deepEqual(projectB.listConversations(), []);
  assert.throws(
    () => projectB.assertConversationContinuation("conversation_project"),
    /different workspace|unavailable/,
  );
  assert.equal(
    projectB.resolveConversationOriginProjectId("conversation_project"),
    "project_a",
  );
  const foreignWorkspace = new FounderStateRepository(
    store,
    { ...scope, workspaceId: "ws_foreign" },
    principalState,
    "project_b",
  );
  assert.throws(
    () =>
      foreignWorkspace.resolveConversationOriginProjectId(
        "conversation_project",
      ),
    /different workspace/,
  );
  const workspaceRoot = new FounderStateRepository(
    store,
    scope,
    principalState,
  );
  assert.deepEqual(workspaceRoot.listConversations(), []);
  projectA.saveSelectedCodeWorkspace("ws_0123456789ab");
  projectB.saveSelectedCodeWorkspace("ws_abcdef012345");
  assert.equal(
    new FounderStateRepository(
      store,
      scope,
      principalState,
      "project_a",
    ).loadSelectedCodeWorkspace(),
    "ws_0123456789ab",
  );
  assert.equal(projectB.loadSelectedCodeWorkspace(), "ws_abcdef012345");
  assert.equal(workspaceRoot.loadSelectedCodeWorkspace(), undefined);
  assert.throws(
    () => workspaceRoot.deleteConversation("conversation_project"),
    /unavailable/,
  );
  store.close();
  rmSync(directory, { force: true, recursive: true });
});

test("persists a chat run atomically with its canonical user-event anchor", () => {
  const directory = mkdtempSync(join(tmpdir(), "teyrin-founder-chat-run-"));
  const store = new LocalStateStore({
    databasePath: join(directory, "state.sqlite"),
    keyProvider: {
      getProfileKey: () => ({ key: randomBytes(32), keyId: "test-key" }),
    },
    profileId: "founder-alpha",
  });
  const repository = new FounderStateRepository(store, scope);
  const conversation = repository.loadConversation("conversation_run");
  const prompt = "Keep this result with the original conversation.";
  const userEvent = conversation.addMessage(scope, "conversation_run", {
    content: prompt,
    role: "user",
    sensitivity: "internal",
    sourcePointers: [],
    sourceTrust: "user",
  });
  const now = "2026-09-12T10:00:00.000Z";
  const initial = {
    attempts: [
      {
        artifactLocators: [],
        attemptId: "attempt_1",
        checkpointSequence: 0,
        createdAt: now,
        leaseStatus: "not_started" as const,
        partialText: "",
        partialTextTruncated: false,
        requestId: "request_1",
        sourceLocators: [],
        status: "prepared" as const,
        streamId: "stream_1",
        taskId: "task_1",
        updatedAt: now,
      },
    ],
    contractVersion: CHAT_RUN_V1_CONTRACT_VERSION,
    conversationId: "conversation_run",
    createdAt: now,
    request: {
      inputClassification: "internal" as const,
      modelRoute: "auto",
      promptDigest: createHash("sha256").update(prompt).digest("hex"),
    },
    revision: 1,
    runId: "run_1",
    scope,
    status: "active" as const,
    updatedAt: now,
    userEventDigest: userEvent.eventHash,
    userEventId: userEvent.id,
  };
  const created = repository.transaction((transaction) => {
    repository.saveConversationWithClassificationAttestationsInTransaction(
      transaction,
      conversation,
      "conversation_run",
      [userEvent.id],
    );
    return repository.appendChatRunInTransaction(transaction, initial);
  });
  assert.equal(repository.loadChatRun("run_1")?.recordHash, created.recordHash);
  assert.equal(repository.listChatRuns("conversation_run").length, 1);
  const replay = repository.transaction((transaction) =>
    repository.appendChatRunInTransaction(transaction, initial),
  );
  assert.equal(replay.recordHash, created.recordHash);
  store.transaction((transaction) => {
    const rows = transaction.list<readonly unknown[]>(
      "conversation.index",
      scope,
      "conversations",
    );
    transaction.write({
      payload: [
        ...Array.from({ length: 100 }, (_, index) => ({
          conversationId: `conversation_pinned_${index}`,
          pinned: true,
          title: `Pinned ${index}`,
          updatedAt: now,
        })),
        {
          conversationId: "conversation_run",
          pinned: false,
          title: "Run",
          updatedAt: now,
        },
      ],
      resourceId: "conversations",
      scope,
      sequence: rows.length + 1,
      table: "conversation.index",
    });
  });
  assert.equal(
    repository
      .listConversations(100)
      .some((item) => item.conversationId === "conversation_run"),
    false,
  );
  assert.deepEqual(
    repository.listActiveChatRuns().map((run) => run.runId),
    ["run_1"],
  );
  store.close();
  rmSync(directory, { force: true, recursive: true });
});

test("lists and finds every chat, not only the newest hundred", () => {
  const directory = mkdtempSync(join(tmpdir(), "teyrin-founder-many-"));
  const key = randomBytes(32);
  const store = new LocalStateStore({
    databasePath: join(directory, "state.sqlite"),
    keyProvider: { getProfileKey: () => ({ key, keyId: "test-key" }) },
    profileId: "founder-alpha",
  });
  const root = new FounderStateRepository(store, scope);
  const project = new FounderStateRepository(
    store,
    scope,
    undefined,
    "project_a",
  );
  for (let index = 0; index < 130; index += 1)
    root.reserveConversation(`conversation_${index}`);
  project.reserveConversation("conversation_project");

  assert.equal(root.listSidebarConversations().length, 131);
  assert.equal(root.listConversations("all").length, 130);
  assert.equal(
    root.findConversation("conversation_0")?.conversationId,
    "conversation_0",
  );
  // Finding a chat still never crosses into another project.
  assert.equal(root.findConversation("conversation_project"), undefined);
  store.close();
  rmSync(directory, { force: true, recursive: true });
});

test("rejects stale chat-run writers and reopening a terminal run", () => {
  const directory = mkdtempSync(join(tmpdir(), "teyrin-founder-chat-run-"));
  const store = new LocalStateStore({
    databasePath: join(directory, "state.sqlite"),
    keyProvider: {
      getProfileKey: () => ({ key: randomBytes(32), keyId: "test-key" }),
    },
    profileId: "founder-alpha",
  });
  const repository = new FounderStateRepository(store, scope);
  const conversation = repository.loadConversation("conversation_terminal");
  const prompt = "Finish once.";
  const userEvent = conversation.addMessage(scope, "conversation_terminal", {
    content: prompt,
    role: "user",
    sensitivity: "internal",
    sourcePointers: [],
    sourceTrust: "user",
  });
  const now = "2026-09-12T10:00:00.000Z";
  const base = {
    attempts: [
      {
        artifactLocators: [],
        attemptId: "attempt_terminal",
        checkpointSequence: 0,
        createdAt: now,
        leaseStatus: "not_started" as const,
        partialText: "",
        partialTextTruncated: false,
        requestId: "request_terminal",
        sourceLocators: [],
        status: "prepared" as const,
        streamId: "stream_terminal",
        taskId: "task_terminal",
        updatedAt: now,
      },
    ],
    contractVersion: CHAT_RUN_V1_CONTRACT_VERSION,
    conversationId: "conversation_terminal",
    createdAt: now,
    request: {
      inputClassification: "internal" as const,
      modelRoute: "auto",
      promptDigest: createHash("sha256").update(prompt).digest("hex"),
    },
    revision: 1,
    runId: "run_terminal",
    scope,
    status: "active" as const,
    updatedAt: now,
    userEventDigest: userEvent.eventHash,
    userEventId: userEvent.id,
  };
  const created = repository.transaction((transaction) => {
    repository.saveConversationWithClassificationAttestationsInTransaction(
      transaction,
      conversation,
      "conversation_terminal",
      [userEvent.id],
    );
    return repository.appendChatRunInTransaction(transaction, base);
  });
  const running = repository.transaction((transaction) =>
    repository.appendChatRunInTransaction(transaction, {
      ...base,
      attempts: [
        {
          ...base.attempts[0],
          leaseStatus: "active",
          status: "running",
        },
      ],
      previousRecordHash: created.recordHash,
      revision: 2,
    }),
  );
  assert.throws(
    () =>
      repository.transaction((transaction) => {
        repository.appendChatRunInTransaction(transaction, {
          ...base,
          attempts: running.attempts,
          previousRecordHash: running.recordHash,
          revision: 3,
          updatedAt: "2026-09-12T10:00:02.000Z",
        });
        assert.equal(
          repository.loadChatRunInTransaction(transaction, "run_terminal")
            ?.revision,
          3,
        );
        throw new Error("disk full");
      }),
    /disk full/,
  );
  assert.equal(
    repository.loadChatRun("run_terminal")?.recordHash,
    running.recordHash,
  );
  const completed = repository.transaction((transaction) =>
    repository.appendChatRunInTransaction(transaction, {
      ...base,
      attempts: [
        {
          ...running.attempts[0],
          completedAt: now,
          leaseStatus: "settled",
          status: "completed",
        },
      ],
      previousRecordHash: running.recordHash,
      revision: 3,
      status: "completed",
    }),
  );
  assert.equal(completed.status, "completed");
  // A write that is undone must not be remembered as the newest record, and
  // a second repository must see what this one wrote.
  assert.equal(
    new FounderStateRepository(store, scope).loadChatRun("run_terminal")
      ?.recordHash,
    completed.recordHash,
  );
  assert.throws(() =>
    repository.transaction((transaction) =>
      repository.appendChatRunInTransaction(transaction, {
        ...base,
        previousRecordHash: created.recordHash,
        revision: 2,
        updatedAt: "2026-09-12T10:00:01.000Z",
      }),
    ),
  );
  assert.throws(() =>
    repository.transaction((transaction) =>
      repository.appendChatRunInTransaction(transaction, {
        ...base,
        attempts: [
          ...completed.attempts,
          {
            ...base.attempts[0],
            attemptId: "attempt_reopened",
            requestId: "request_reopened",
            streamId: "stream_reopened",
            taskId: "task_reopened",
          },
        ],
        previousRecordHash: completed.recordHash,
        revision: 4,
        status: "active",
      }),
    ),
  );
  store.close();
  rmSync(directory, { force: true, recursive: true });
});

test("cross-owner fallback regression: forgotten memory cannot resurrect through LocalState fallback or re-seeding", () => {
  const directory = mkdtempSync(join(tmpdir(), "teyrin-founder-fallback-"));
  const key = randomBytes(32);
  const store = new LocalStateStore({
    databasePath: join(directory, "state.sqlite"),
    keyProvider: { getProfileKey: () => ({ key, keyId: "test-key" }) },
    profileId: "founder-alpha",
  });

  // 1. Create legacy LocalState memory with record M
  const legacyRepo = new FounderStateRepository(store, scope);
  const memory = legacyRepo.loadMemory();
  const rememberResult = memory.remember({
    access,
    candidate: {
      category: "fact",
      confidence: 1,
      createdBy: "user",
      naturalLanguage: "Canary Secret Fact M",
      object: "Canary Secret",
      observedAt: "2026-08-13T12:00:00.000Z",
      predicate: "secret.canary",
      provenance: [
        {
          evidenceId: "evidence_canary",
          observedAt: "2026-08-13T12:00:00.000Z",
          sourceType: "user_statement",
          trust: "explicit_user",
        },
      ],
      scope: {
        ownerUserId: scope.userId,
        scopeId: scope.userId,
        type: "user_private",
      },
      sensitivity: "internal",
    },
    contractVersion: MEMORY_CONTRACT_VERSION,
    mode: "explicit_remember",
  });
  legacyRepo.saveMemory(memory);
  const canaryId = rememberResult.record!.id;

  // Verify M exists in legacy LocalState
  const legacySearch = legacyRepo.loadMemory().search({
    access,
    asOf: "2026-08-13T12:00:00.000Z",
    contractVersion: MEMORY_CONTRACT_VERSION,
    limit: 10,
    maxSensitivity: "internal",
    purpose: "assistant_context",
    query: "Canary Secret",
  });
  assert.equal(legacySearch.length, 1);

  // 2. Mock principal store with loadResult tracking
  let markerMode: "absent" | "current_v2" = "absent";
  let principalRow: unknown = undefined;
  let forceCorrupt = false;

  const principalStore = {
    load: <T>(resource: string): T | undefined => {
      const res = principalStore.loadResult<T>(resource);
      return res.status === "present" ? res.value : undefined;
    },
    loadResult: <T>(
      resource: string,
    ): { status: "absent" } | { status: "present"; value: T } => {
      void resource;
      if (forceCorrupt) {
        throw new Error("Principal state cutover corruption (fail-closed)");
      }
      if (markerMode === "absent") {
        return { status: "absent" };
      }
      if (markerMode === "current_v2" && principalRow === undefined) {
        throw new Error("Current row missing for current_v2 principal state");
      }
      return { status: "present", value: principalRow as T };
    },
    save: <T>(resource: string, payload: T) => {
      markerMode = "current_v2";
      principalRow = payload;
    },
  };

  // 3. First read with principalStore (which is absent) seeds principal store from legacy state
  const repoWithPrincipal = new FounderStateRepository(
    store,
    scope,
    principalStore,
  );
  const loadedInitial = repoWithPrincipal.loadMemory();
  const foundInitial = loadedInitial.search({
    access,
    asOf: "2026-08-13T12:00:00.000Z",
    contractVersion: MEMORY_CONTRACT_VERSION,
    limit: 10,
    maxSensitivity: "internal",
    purpose: "assistant_context",
    query: "Canary Secret",
  });
  assert.equal(foundInitial.length, 1);

  // Seed principal store
  principalStore.save(
    "memory",
    loadedInitial.exportTenantState(scope.tenantId),
  );
  assert.equal(markerMode, "current_v2");

  // 4. Forget M in principal state
  const memoryEngineForgot = repoWithPrincipal.loadMemory();
  memoryEngineForgot.forget(access, canaryId);
  repoWithPrincipal.saveMemory(memoryEngineForgot);

  // Verify M is forgotten in principal state
  const reloadedAfterForget = repoWithPrincipal.loadMemory();
  const searchAfterForget = reloadedAfterForget.search({
    access,
    asOf: "2026-08-13T15:00:00.000Z",
    contractVersion: MEMORY_CONTRACT_VERSION,
    limit: 10,
    maxSensitivity: "internal",
    purpose: "assistant_context",
    query: "Canary Secret",
  });
  assert.equal(searchAfterForget.length, 0);

  // 5. Corrupt principal state row / make invalid -> loadMemory MUST fail closed, NOT fall back to legacy LocalState!
  forceCorrupt = true;
  assert.throws(
    () => repoWithPrincipal.loadMemory(),
    /Principal state cutover corruption/,
  );

  // 6. Delete principal row while marker is current_v2 -> MUST fail closed, NOT fall back to legacy LocalState!
  forceCorrupt = false;
  principalRow = undefined;
  assert.throws(
    () => repoWithPrincipal.loadMemory(),
    /Current row missing for current_v2/,
  );

  store.close();
  rmSync(directory, { force: true, recursive: true });
});

test("confidential cloud provider opt-in defaults empty and stores deduplicated sorted settings", () => {
  const directory = mkdtempSync(join(tmpdir(), "teyrin-founder-conf-cloud-"));
  const key = randomBytes(32);
  const store = new LocalStateStore({
    databasePath: join(directory, "state.sqlite"),
    keyProvider: { getProfileKey: () => ({ key, keyId: "test-key" }) },
    profileId: "founder-alpha",
  });
  const repository = new FounderStateRepository(store, scope);

  assert.deepEqual(repository.loadConfidentialCloudBlockedProviders(), []);
  repository.saveConfidentialCloudBlockedProviders([
    "openrouter",
    "openai",
    "openrouter",
  ]);
  assert.deepEqual(repository.loadConfidentialCloudBlockedProviders(), [
    "openai",
    "openrouter",
  ]);
  repository.saveConfidentialCloudBlockedProviders([]);
  assert.deepEqual(repository.loadConfidentialCloudBlockedProviders(), []);
  assert.throws(
    () => repository.saveConfidentialCloudBlockedProviders(["bad provider!"]),
    /invalid/u,
  );

  assert.deepEqual(repository.loadDisabledProviders(), []);
  repository.saveDisabledProviders([
    "antigravity-cli",
    "anthropic",
    "antigravity-cli",
  ]);
  assert.deepEqual(repository.loadDisabledProviders(), [
    "anthropic",
    "antigravity-cli",
  ]);
  repository.saveDisabledProviders([]);
  assert.deepEqual(repository.loadDisabledProviders(), []);
  assert.throws(
    () => repository.saveDisabledProviders(["bad provider!"]),
    /invalid/u,
  );

  store.close();
  rmSync(directory, { force: true, recursive: true });
});

test("project decision log CRUD persists encrypted state, updates, supersedes, filters, and deletes", () => {
  const directory = mkdtempSync(join(tmpdir(), "teyrin-project-decisions-"));
  const databasePath = join(directory, "state.sqlite");
  const key = randomBytes(32);
  const keyProvider = { getProfileKey: () => ({ key, keyId: "test-key" }) };

  const firstStore = new LocalStateStore({
    databasePath,
    keyProvider,
    profileId: "founder-alpha",
  });
  const firstRepo = new FounderStateRepository(firstStore, scope);

  assert.deepEqual(firstRepo.listProjectDecisions(), []);

  const createdAlpha = firstRepo.saveProjectDecision({
    decision: "Use SQLite WAL mode with per-profile AES-GCM encryption.",
    projectId: "proj-alpha",
    rationale: "Single-user local-first footprint with atomic transactions.",
    sourceConversationId: "conv-arch-1",
    title: "Local storage engine",
  });
  assert.equal(createdAlpha.status, "active");
  assert.equal(createdAlpha.projectId, "proj-alpha");
  assert.equal(createdAlpha.sourceConversationId, "conv-arch-1");
  assert.ok(createdAlpha.id.startsWith("dec_"));

  const createdBeta = firstRepo.saveProjectDecision({
    decision: "Ship desktop builds via signed MSIX packages.",
    projectId: "proj-beta",
    rationale: "Clean Windows install and update story.",
    title: "Windows packaging",
  });
  assert.equal(createdBeta.status, "active");

  // Filter by projectId vs listing all projects.
  assert.deepEqual(
    firstRepo.listProjectDecisions("proj-alpha").map((item) => item.id),
    [createdAlpha.id],
  );
  assert.equal(firstRepo.listProjectDecisions().length, 2);

  // Update and supersede existing decision while preserving createdAt.
  const supersededAlpha = firstRepo.saveProjectDecision({
    decision: createdAlpha.decision,
    id: createdAlpha.id,
    projectId: "proj-alpha",
    rationale: "Superseded after migrating to V2 current-row tables.",
    status: "superseded",
    title: "Local storage engine (V1)",
  });
  assert.equal(supersededAlpha.createdAt, createdAlpha.createdAt);
  assert.equal(supersededAlpha.status, "superseded");
  assert.equal(supersededAlpha.sourceConversationId, "conv-arch-1");

  const replacementAlpha = firstRepo.saveProjectDecision({
    decision: "Store replaceable state in V2 single-row tables.",
    projectId: "proj-alpha",
    rationale: "Avoids unbounded append growth for mutable settings.",
    title: "Local storage engine (V2)",
  });
  firstStore.close();

  // Survives restart and sorts active decisions before superseded ones.
  const secondStore = new LocalStateStore({
    databasePath,
    keyProvider,
    profileId: "founder-alpha",
  });
  const secondRepo = new FounderStateRepository(secondStore, scope);
  const alphaDecisions = secondRepo.listProjectDecisions("proj-alpha");
  assert.deepEqual(
    alphaDecisions.map((item) => [item.id, item.status]),
    [
      [replacementAlpha.id, "active"],
      [supersededAlpha.id, "superseded"],
    ],
  );

  // Bound project repository defaults list/save to its projectId.
  const boundBetaRepo = new FounderStateRepository(
    secondStore,
    scope,
    undefined,
    "proj-beta",
  );
  assert.deepEqual(
    boundBetaRepo.listProjectDecisions().map((item) => item.id),
    [createdBeta.id],
  );

  // Delete cleanly and return false when already deleted.
  assert.equal(secondRepo.deleteProjectDecision(supersededAlpha.id), true);
  assert.equal(secondRepo.deleteProjectDecision(supersededAlpha.id), false);
  assert.deepEqual(
    secondRepo.listProjectDecisions("proj-alpha").map((item) => item.id),
    [replacementAlpha.id],
  );

  // Reject invalid identifiers and empty titles.
  assert.throws(
    () =>
      secondRepo.saveProjectDecision({
        decision: "Valid decision",
        projectId: "proj-alpha",
        rationale: "Valid rationale",
        title: "   ",
      }),
    /title/u,
  );
  assert.throws(
    () => secondRepo.listProjectDecisions("bad project!"),
    /safe identifier/u,
  );

  secondStore.close();
  rmSync(directory, { force: true, recursive: true });
});

test("persists rich per-run metadata (toolSteps, thinking, route, author) and monthly spend alert across restart", () => {
  const directory = mkdtempSync(join(tmpdir(), "teyrin-founder-state-meta-"));
  const databasePath = join(directory, "state.sqlite");
  const key = randomBytes(32);
  const keyProvider = { getProfileKey: () => ({ key, keyId: "test-key" }) };

  const firstStore = new LocalStateStore({
    databasePath,
    keyProvider,
    profileId: "founder-alpha",
  });
  const firstRepo = new FounderStateRepository(firstStore, scope);

  // Older runs without metadata load cleanly as undefined.
  assert.equal(firstRepo.loadChatRunMetadata("run_legacy"), undefined);
  assert.equal(firstRepo.loadMonthlySpendAlertUsdCents(), null);

  firstRepo.saveChatRunMetadata("run_rich_1", {
    author: "collaborator",
    route: {
      displayName: "Anthropic",
      model: "claude-sonnet-4-5",
      providerId: "anthropic",
      reason: "Auto chose claude-sonnet-4-5 for coding.",
    },
    thinking: "Step 1: check tests. Step 2: summarise.",
    toolSteps: [
      {
        argsPreview: '{"path":"README.md"}',
        durationMs: 42,
        id: "call_1",
        label: "Reading file…",
        name: "files.read",
        outputPreview: "# Teyrin",
        phase: "completed",
        round: 1,
        status: "completed",
      },
      {
        id: "call_2",
        label: "Sending email…",
        name: "gmail.send",
        phase: "completed",
        round: 2,
        status: "denied",
      },
    ],
  });
  firstRepo.saveMonthlySpendAlertUsdCents(5_000);
  assert.throws(
    () => firstRepo.saveMonthlySpendAlertUsdCents(0),
    /Monthly spend alert threshold is invalid/u,
  );
  firstStore.close();

  const secondStore = new LocalStateStore({
    databasePath,
    keyProvider,
    profileId: "founder-alpha",
  });
  const secondRepo = new FounderStateRepository(secondStore, scope);
  assert.equal(secondRepo.loadChatRunMetadata("run_legacy"), undefined);
  assert.equal(secondRepo.loadMonthlySpendAlertUsdCents(), 5_000);

  const restored = secondRepo.loadChatRunMetadata("run_rich_1");
  assert.deepEqual(restored, {
    author: "collaborator",
    route: {
      displayName: "Anthropic",
      model: "claude-sonnet-4-5",
      providerId: "anthropic",
      reason: "Auto chose claude-sonnet-4-5 for coding.",
    },
    thinking: "Step 1: check tests. Step 2: summarise.",
    toolSteps: [
      {
        argsPreview: '{"path":"README.md"}',
        durationMs: 42,
        id: "call_1",
        label: "Reading file…",
        name: "files.read",
        outputPreview: "# Teyrin",
        phase: "completed",
        round: 1,
        status: "completed",
      },
      {
        id: "call_2",
        label: "Sending email…",
        name: "gmail.send",
        phase: "completed",
        round: 2,
        status: "denied",
      },
    ],
  });

  secondRepo.saveMonthlySpendAlertUsdCents(null);
  assert.equal(secondRepo.loadMonthlySpendAlertUsdCents(), null);

  // Rolling spend caps: uncapped defaults, independent updates, null to disable, and validation
  assert.deepEqual(secondRepo.loadRollingSpendCaps(), {
    dailyUsdCents: null,
    weeklyUsdCents: null,
    monthlyUsdCents: null,
  });
  assert.throws(
    () =>
      secondRepo.saveRollingSpendCaps({
        dailyUsdCents: -1,
        weeklyUsdCents: 2_000,
        monthlyUsdCents: 5_000,
      }),
    /Rolling daily spend cap is invalid/u,
  );
  assert.throws(
    () =>
      secondRepo.saveRollingSpendCaps({
        dailyUsdCents: 500,
        weeklyUsdCents: 12.5,
        monthlyUsdCents: 5_000,
      }),
    /Rolling weekly spend cap is invalid/u,
  );
  secondRepo.saveRollingSpendCaps({
    dailyUsdCents: 0,
    weeklyUsdCents: null,
    monthlyUsdCents: 10_000,
  });
  secondStore.close();

  const thirdStore = new LocalStateStore({
    databasePath,
    keyProvider,
    profileId: "founder-alpha",
  });
  const thirdRepo = new FounderStateRepository(thirdStore, scope);
  assert.deepEqual(thirdRepo.loadRollingSpendCaps(), {
    dailyUsdCents: 0,
    weeklyUsdCents: null,
    monthlyUsdCents: 10_000,
  });
  thirdStore.close();
  rmSync(directory, { force: true, recursive: true });
});

test("persists model-scorecard setting across restarts and rejects non-object payloads", () => {
  const directory = mkdtempSync(
    join(tmpdir(), "teyrin-founder-state-scorecard-"),
  );
  const databasePath = join(directory, "state.sqlite");
  const key = randomBytes(32);
  const keyProvider = { getProfileKey: () => ({ key, keyId: "test-key" }) };

  const firstStore = new LocalStateStore({
    databasePath,
    keyProvider,
    profileId: "founder-alpha",
  });
  const firstRepo = new FounderStateRepository(firstStore, scope);
  assert.equal(firstRepo.loadModelScorecard(), undefined);
  assert.throws(
    () =>
      firstRepo.saveModelScorecard([] as unknown as Record<string, unknown>),
    /must be an object/u,
  );
  const payload = {
    buckets: [
      {
        cacheReadTokens: 200,
        failures: 0,
        lastUsedAt: "2026-11-27T12:00:00.000Z",
        latencySamples: 1,
        modelId: "claude-sonnet-4-5",
        modelLabel: "Claude Sonnet 4.5",
        providerId: "anthropic",
        regenerations: 0,
        requests: 1,
        retries: 0,
        successes: 1,
        taskKind: "coding",
        totalCostUsd: 0.0042,
        totalLatencyMs: 1200,
        totalTokens: 1500,
        undos: 0,
      },
    ],
    updatedAt: "2026-11-27T12:00:00.000Z",
    version: 1,
  };
  firstRepo.saveModelScorecard(payload);
  firstStore.close();

  const secondStore = new LocalStateStore({
    databasePath,
    keyProvider,
    profileId: "founder-alpha",
  });
  const secondRepo = new FounderStateRepository(secondStore, scope);
  assert.deepEqual(secondRepo.loadModelScorecard(), payload);
  secondStore.close();
  rmSync(directory, { force: true, recursive: true });
});

test("external routing priors snapshot and enabled toggle persist cleanly", () => {
  const directory = mkdtempSync(
    join(tmpdir(), "teyrin-founder-state-external-priors-"),
  );
  const databasePath = join(directory, "founder.sqlite");
  const key = randomBytes(32);
  const keyProvider = { getProfileKey: () => ({ key, keyId: "test-key" }) };

  const firstStore = new LocalStateStore({
    databasePath,
    keyProvider,
    profileId: "founder-alpha",
  });
  const firstRepo = new FounderStateRepository(firstStore, scope);
  assert.equal(firstRepo.loadExternalRoutingPriors(), undefined);
  assert.equal(firstRepo.loadExternalRoutingPriorsEnabled(), true);
  assert.throws(
    () =>
      firstRepo.saveExternalRoutingPriors(
        [] as unknown as Record<string, unknown>,
      ),
    /must be an object/u,
  );
  const payload = {
    entries: [
      {
        canonicalKey: "deepseek/deepseek-v4-pro",
        codingRank: 2,
        codingShare: 0.14,
        modelSlug: "deepseek/deepseek-v4-pro",
        sources: ["openrouter_rankings"],
      },
    ],
    expiresAt: "2026-12-08T21:00:00.000Z",
    fetchedAt: "2026-12-07T21:00:00.000Z",
    schemaVersion: 1,
  };
  firstRepo.saveExternalRoutingPriors(payload);
  firstRepo.saveExternalRoutingPriorsEnabled(false);
  firstStore.close();

  const secondStore = new LocalStateStore({
    databasePath,
    keyProvider,
    profileId: "founder-alpha",
  });
  const secondRepo = new FounderStateRepository(secondStore, scope);
  assert.deepEqual(secondRepo.loadExternalRoutingPriors(), payload);
  assert.equal(secondRepo.loadExternalRoutingPriorsEnabled(), false);
  secondStore.close();
  rmSync(directory, { force: true, recursive: true });
});

test("tool approval migration notice and subscription CLI unattended guardrail persist cleanly", () => {
  const directory = mkdtempSync(
    join(tmpdir(), "teyrin-founder-state-stage-h0-"),
  );
  const databasePath = join(directory, "state.sqlite");
  const key = randomBytes(32);
  const keyProvider = { getProfileKey: () => ({ key, keyId: "test-key" }) };

  const store = new LocalStateStore({
    databasePath,
    keyProvider,
    profileId: "founder-alpha",
  });
  const repo = new FounderStateRepository(store, scope);

  assert.equal(repo.loadToolApprovalMigrationNotice(), null);
  assert.equal(repo.loadAllowSubscriptionCliUnattended(), false);

  repo.saveToolApprovalMigrationNotice({
    dismissed: false,
    migratedAt: "2026-12-01T07:00:00.000Z",
    removedTools: ["git.push", "code.run", "git.push"],
    version: 1,
  });
  assert.deepEqual(repo.loadToolApprovalMigrationNotice(), {
    dismissed: false,
    migratedAt: "2026-12-01T07:00:00.000Z",
    removedTools: ["code.run", "git.push"],
    version: 1,
  });

  repo.saveAllowSubscriptionCliUnattended(true);
  assert.equal(repo.loadAllowSubscriptionCliUnattended(), true);
  repo.saveAllowSubscriptionCliUnattended(false);
  assert.equal(repo.loadAllowSubscriptionCliUnattended(), false);

  store.close();
  rmSync(directory, { force: true, recursive: true });
});

test("provider discovered models, provider default models, and orchestration role routes persist and validate strictly", () => {
  const directory = mkdtempSync(join(tmpdir(), "teyrin-founder-state-models-"));
  const databasePath = join(directory, "state.sqlite");
  const key = randomBytes(32);
  const keyProvider = { getProfileKey: () => ({ key, keyId: "test-key" }) };

  const store = new LocalStateStore({
    databasePath,
    keyProvider,
    profileId: "founder-alpha",
  });
  const repo = new FounderStateRepository(store, scope);

  assert.deepEqual(repo.loadProviderDiscoveredModels(), {});
  assert.deepEqual(repo.loadProviderDefaultModels(), {});
  assert.deepEqual(repo.loadOrchestrationRoutes(), {});

  repo.saveProviderDiscoveredModels({
    google: {
      fetchedAt: "2026-12-02T16:00:00.000Z",
      models: ["gemini-2.5-flash", "gemini-2.5-pro", "gemini-2.5-flash"],
    },
    openai: {
      fetchedAt: "2026-12-02T16:00:00.000Z",
      models: ["gpt-5.2", "gpt-4.1"],
    },
  });
  assert.deepEqual(repo.loadProviderDiscoveredModels(), {
    google: {
      fetchedAt: "2026-12-02T16:00:00.000Z",
      models: ["gemini-2.5-flash", "gemini-2.5-pro"],
    },
    openai: {
      fetchedAt: "2026-12-02T16:00:00.000Z",
      models: ["gpt-5.2", "gpt-4.1"],
    },
  });

  repo.saveProviderDefaultModels({
    google: "gemini-2.5-pro",
    openai: "gpt-5.2-mini",
  });
  assert.deepEqual(repo.loadProviderDefaultModels(), {
    google: "gemini-2.5-pro",
    openai: "gpt-5.2-mini",
  });

  repo.saveOrchestrationRoutes({
    architect: { model: "claude-sonnet-4-5", providerId: "anthropic" },
    background: { model: "qwen3:4b", providerId: "ollama" },
    cloudEscalation: { model: "gpt-5.2", providerId: "openai" },
    localWorker: { model: "qwen3:8b", providerId: "ollama" },
    reviewer: { model: "gpt-5.2", providerId: "openai" },
  });
  assert.deepEqual(repo.loadOrchestrationRoutes(), {
    architect: { model: "claude-sonnet-4-5", providerId: "anthropic" },
    background: { model: "qwen3:4b", providerId: "ollama" },
    cloudEscalation: { model: "gpt-5.2", providerId: "openai" },
    localWorker: { model: "qwen3:8b", providerId: "ollama" },
    reviewer: { model: "gpt-5.2", providerId: "openai" },
  });

  assert.equal(repo.loadAllowUnknownPricedOrchestration(), true);
  repo.saveAllowUnknownPricedOrchestration(false);
  assert.equal(repo.loadAllowUnknownPricedOrchestration(), false);
  repo.saveAllowUnknownPricedOrchestration(true);
  assert.equal(repo.loadAllowUnknownPricedOrchestration(), true);

  // Omitted keys are cleared cleanly
  repo.saveOrchestrationRoutes({
    architect: { model: "claude-opus-4-5", providerId: "anthropic" },
  });
  assert.deepEqual(repo.loadOrchestrationRoutes(), {
    architect: { model: "claude-opus-4-5", providerId: "anthropic" },
  });

  // Invalid model slugs and provider IDs are rejected
  assert.throws(() =>
    repo.saveProviderDefaultModels({ google: "../evil-model" }),
  );
  assert.throws(() =>
    repo.saveProviderDiscoveredModels({
      "bad provider": { fetchedAt: "2026-12-02T16:00:00.000Z", models: ["a"] },
    }),
  );
  assert.throws(() =>
    repo.saveOrchestrationRoutes({
      architect: { model: "bad model with spaces", providerId: "openai" },
    }),
  );

  store.close();
  rmSync(directory, { force: true, recursive: true });
});

test("persists explicit routing presets and migrates the legacy three-mode setting", () => {
  const directory = mkdtempSync(join(tmpdir(), "teyrin-founder-state-"));
  const databasePath = join(directory, "state.sqlite");
  const key = randomBytes(32);
  const keyProvider = { getProfileKey: () => ({ key, keyId: "test-key" }) };
  const store = new LocalStateStore({
    databasePath,
    keyProvider,
    profileId: "founder-alpha",
  });
  const repository = new FounderStateRepository(store, scope);

  assert.equal(repository.loadRoutingPreset(), "balanced");
  repository.saveRoutingPreset("subscription_first");
  assert.equal(repository.loadRoutingPreset(), "subscription_first");
  // Legacy readers still see a consistent mode.
  assert.equal(repository.loadAutoRoutingMode(), "balanced");

  repository.saveRoutingPreset("maximum_quality");
  assert.equal(repository.loadAutoRoutingMode(), "best_quality");
  repository.saveRoutingPreset("autonomous_value");
  assert.equal(repository.loadRoutingPreset(), "autonomous_value");
  assert.equal(repository.loadAutoRoutingMode(), "lowest_cost");
  repository.saveAutoRoutingMode("lowest_cost");
  assert.equal(repository.loadRoutingPreset(), "cheapest_verified");

  // A profile written before presets existed still upgrades by mapping mode.
  repository.saveAutoRoutingMode("best_quality");
  assert.equal(repository.loadRoutingPreset(), "maximum_quality");
  assert.throws(() =>
    repository.saveRoutingPreset("not-a-preset" as "balanced"),
  );

  store.close();
  rmSync(directory, { force: true, recursive: true });
});

test("reconciles legacy routing preset and V2 policy atomically while preserving manual locks and reversible snapshots", () => {
  const directory = mkdtempSync(join(tmpdir(), "teyrin-founder-state-"));
  const databasePath = join(directory, "state.sqlite");
  const key = randomBytes(32);
  const keyProvider = { getProfileKey: () => ({ key, keyId: "test-key" }) };
  const store = new LocalStateStore({
    databasePath,
    keyProvider,
    profileId: "founder-alpha",
  });
  const repository = new FounderStateRepository(store, scope);
  try {
    // Saving Maximum via V2 updates legacy preset and auto-routing-mode atomically
    repository.saveRoutingPolicyV2({ approach: "auto", preset: "maximum" });
    assert.equal(repository.loadRoutingPreset(), "maximum_quality");
    assert.equal(repository.loadAutoRoutingMode(), "best_quality");
    assert.equal(repository.loadRoutingPolicyV2().preset, "maximum");

    // Saving Balanced via legacy setter NEVER leaves stale V2 Maximum active
    repository.saveRoutingPreset("balanced");
    assert.equal(repository.loadRoutingPreset(), "balanced");
    assert.equal(repository.loadAutoRoutingMode(), "balanced");
    assert.equal(repository.loadRoutingPolicyV2().preset, "balanced");
    assert.equal(repository.loadRoutingPolicyV2().approach, "auto");

    // Same guarantee when V2 had stale Economy
    repository.saveRoutingPolicyV2({ approach: "auto", preset: "economy" });
    assert.equal(repository.loadRoutingPreset(), "cheapest_verified");
    repository.saveRoutingPreset("balanced");
    assert.equal(repository.loadRoutingPolicyV2().preset, "balanced");

    // Preserves deliberate explicit manual lock while clearing stale preset tier
    repository.saveRoutingPolicyV2({
      approach: "manual",
      manualFallbackAllowed: false,
      manualSelection: { model: "qwen3:8b", providerId: "ollama" },
      preset: "maximum",
    });
    repository.saveRoutingPreset("balanced");
    const afterBalanced = repository.loadRoutingPolicyV2();
    assert.equal(afterBalanced.preset, "balanced");
    assert.equal(afterBalanced.approach, "manual");
    assert.deepEqual(afterBalanced.manualSelection, {
      model: "qwen3:8b",
      providerId: "ollama",
    });

    // Updating unrelated V2 fields never clobbers local_only
    repository.saveRoutingPreset("local_only");
    repository.saveRoutingPolicyV2({ qualificationRecords: [] });
    assert.equal(repository.loadRoutingPreset(), "local_only");

    // Simulate a pre-existing disagreeing database (legacy balanced + stale V2 maximum)
    store.transaction((transaction) => {
      transaction.write({
        payload: { preset: "balanced" },
        resourceId: "routing-preset",
        scope,
        sequence: 99,
        table: "founder.settings_v1",
      });
      transaction.write({
        payload: { mode: "balanced" },
        resourceId: "auto-routing-mode",
        scope,
        sequence: 99,
        table: "founder.settings_v1",
      });
      transaction.write({
        payload: {
          approach: "auto",
          customFallbacks: [],
          customRoles: {},
          manualFallbackAllowed: false,
          preset: "maximum",
          qualificationRecords: [],
          shadowModeEnabled: true,
        },
        resourceId: "routing-policy-v2",
        scope,
        sequence: 99,
        table: "founder.settings_v1",
      });
    });

    // Read-time reconciliation prevents stale Maximum from overriding Balanced
    const reconciledRead = repository.loadRoutingPolicyV2();
    assert.equal(reconciledRead.preset, "balanced");
    assert.equal(reconciledRead.migrationSnapshot?.legacyPreset, "balanced");
    assert.equal(reconciledRead.migrationSnapshot?.v2Preset, "maximum");

    // Write-time reconciliation persists snapshot, and restore reverses it cleanly
    repository.saveRoutingPreset("balanced");
    const persisted = repository.loadRoutingPolicyV2();
    assert.equal(persisted.preset, "balanced");
    assert.equal(persisted.migrationSnapshot?.v2Preset, "maximum");
    assert.equal(persisted.migrationSnapshot?.legacyPreset, "balanced");

    assert.equal(repository.restoreRoutingMigrationSnapshot(), true);
    const afterRestoreRaw = store.latestHistory<{ readonly preset: string }>(
      "founder.settings_v1",
      scope,
      "routing-policy-v2",
    )?.payload;
    assert.equal(afterRestoreRaw?.preset, "maximum");
    assert.equal(repository.restoreRoutingMigrationSnapshot(), false);
  } finally {
    store.close();
    rmSync(directory, { force: true, recursive: true });
  }
});

test("persists 8-role orchestration engineId and reasoningEffort while remaining backward-compatible with v1 route entries", () => {
  const directory = mkdtempSync(join(tmpdir(), "teyrin-founder-state-"));
  const databasePath = join(directory, "state.sqlite");
  const key = randomBytes(32);
  const keyProvider = { getProfileKey: () => ({ key, keyId: "test-key" }) };
  const store = new LocalStateStore({
    databasePath,
    keyProvider,
    profileId: "founder-alpha",
  });
  const repo = new FounderStateRepository(store, scope);

  try {
    repo.saveOrchestrationRoutes({
      architect: {
        engineId: "claude-cli",
        model: "claude-opus-4-5",
        providerId: "anthropic",
        reasoningEffort: "xhigh",
      },
      background: {
        engineId: "native",
        model: "qwen3:4b",
        providerId: "ollama",
        reasoningEffort: "low",
      },
      cloudEscalation: {
        engineId: "codex-cli",
        model: "gpt-5.2",
        providerId: "openai",
        reasoningEffort: "high",
      },
      localWorker: {
        engineId: "opencode",
        model: "qwen3:8b",
        providerId: "ollama",
        reasoningEffort: "medium",
      },
      repair: {
        engineId: "opencode",
        model: "qwen3:8b",
        providerId: "ollama",
        reasoningEffort: "high",
      },
      research: {
        engineId: "gemini-cli",
        model: "gemini-2.5-pro",
        providerId: "google",
        reasoningEffort: "default",
      },
      reviewer: {
        engineId: "antigravity-cli",
        model: "gpt-5.2",
        providerId: "openai",
        reasoningEffort: "high",
      },
      specialist: {
        model: "deepseek-reasoner",
        providerId: "deepseek",
      },
    });

    assert.deepEqual(repo.loadOrchestrationRoutes(), {
      architect: {
        engineId: "claude-cli",
        model: "claude-opus-4-5",
        providerId: "anthropic",
        reasoningEffort: "xhigh",
      },
      background: {
        engineId: "native",
        model: "qwen3:4b",
        providerId: "ollama",
        reasoningEffort: "low",
      },
      cloudEscalation: {
        engineId: "codex-cli",
        model: "gpt-5.2",
        providerId: "openai",
        reasoningEffort: "high",
      },
      localWorker: {
        engineId: "opencode",
        model: "qwen3:8b",
        providerId: "ollama",
        reasoningEffort: "medium",
      },
      repair: {
        engineId: "opencode",
        model: "qwen3:8b",
        providerId: "ollama",
        reasoningEffort: "high",
      },
      research: {
        engineId: "gemini-cli",
        model: "gemini-2.5-pro",
        providerId: "google",
        reasoningEffort: "default",
      },
      reviewer: {
        engineId: "antigravity-cli",
        model: "gpt-5.2",
        providerId: "openai",
        reasoningEffort: "high",
      },
      specialist: {
        model: "deepseek-reasoner",
        providerId: "deepseek",
      },
    });

    // Reject invalid engineId and reasoningEffort values cleanly.
    assert.throws(
      () =>
        repo.saveOrchestrationRoutes({
          architect: {
            engineId: "rogue-engine" as "native",
            model: "claude-opus-4-5",
            providerId: "anthropic",
          },
        }),
      /engine/iu,
    );
    assert.throws(
      () =>
        repo.saveOrchestrationRoutes({
          architect: {
            model: "claude-opus-4-5",
            providerId: "anthropic",
            reasoningEffort: "turbo" as "high",
          },
        }),
      /reasoning effort/iu,
    );
  } finally {
    store.close();
    rmSync(directory, { force: true, recursive: true });
  }
});

test("round-trips Phase C/D orchestration concurrency, routes, routing preset, and unknown-priced setting on real LocalStateStore", () => {
  const directory = mkdtempSync(join(tmpdir(), "teyrin-founder-state-"));
  const databasePath = join(directory, "state.sqlite");
  const key = randomBytes(32);
  const keyProvider = { getProfileKey: () => ({ key, keyId: "test-key" }) };
  const store = new LocalStateStore({
    databasePath,
    keyProvider,
    profileId: "founder-alpha",
  });
  const repo = new FounderStateRepository(store, scope);

  try {
    assert.equal(repo.loadOrchestrationConcurrency(), "auto");
    repo.saveOrchestrationConcurrency(4);
    assert.equal(repo.loadOrchestrationConcurrency(), 4);
    repo.saveOrchestrationConcurrency(8);
    assert.equal(repo.loadOrchestrationConcurrency(), 8);
    repo.saveOrchestrationConcurrency("auto");
    assert.equal(repo.loadOrchestrationConcurrency(), "auto");
    assert.throws(() => repo.saveOrchestrationConcurrency(0));
    assert.throws(() => repo.saveOrchestrationConcurrency(33));

    repo.saveOrchestrationRoutes({
      localWorker: {
        engineId: "opencode",
        model: "qwen3:8b",
        providerId: "ollama",
        reasoningEffort: "medium",
      },
      research: {
        engineId: "native",
        model: "gpt-5.2",
        providerId: "openai",
        reasoningEffort: "low",
      },
    });
    repo.saveRoutingPreset("cheapest_verified");
    repo.saveAllowUnknownPricedOrchestration(true);
    repo.saveAllowUnknownPricedProviders([
      "OpenRouter",
      " deepseek ",
      "openrouter",
    ]);
    repo.saveOrchestrationConcurrency(6);

    // Reopen against the same encrypted SQLite database to verify durability
    const reopened = new FounderStateRepository(store, scope);
    assert.equal(reopened.loadOrchestrationConcurrency(), 6);
    assert.equal(reopened.loadRoutingPreset(), "cheapest_verified");
    assert.equal(reopened.loadAllowUnknownPricedOrchestration(), true);
    assert.deepEqual(reopened.loadAllowUnknownPricedProviders(), [
      "deepseek",
      "openrouter",
    ]);
    assert.deepEqual(reopened.loadOrchestrationRoutes(), {
      localWorker: {
        engineId: "opencode",
        model: "qwen3:8b",
        providerId: "ollama",
        reasoningEffort: "medium",
      },
      research: {
        engineId: "native",
        model: "gpt-5.2",
        providerId: "openai",
        reasoningEffort: "low",
      },
    });
  } finally {
    store.close();
    rmSync(directory, { force: true, recursive: true });
  }
});

test("persists per-provider unknown-price authorisation fail-closed on real LocalStateStore", () => {
  const directory = mkdtempSync(join(tmpdir(), "teyrin-founder-state-"));
  const databasePath = join(directory, "state.sqlite");
  const key = randomBytes(32);
  const keyProvider = { getProfileKey: () => ({ key, keyId: "test-key" }) };
  const firstStore = new LocalStateStore({
    databasePath,
    keyProvider,
    profileId: "founder-alpha",
  });

  try {
    const repo = new FounderStateRepository(firstStore, scope);
    assert.deepEqual(repo.loadAllowUnknownPricedProviders(), []);

    repo.saveAllowUnknownPricedProviders([
      "OpenRouter",
      "deepseek",
      "openrouter",
    ]);
    assert.deepEqual(repo.loadAllowUnknownPricedProviders(), [
      "deepseek",
      "openrouter",
    ]);

    assert.throws(() => repo.saveAllowUnknownPricedProviders(["bad provider"]));
    assert.throws(() => repo.saveAllowUnknownPricedProviders(["../evil"]));
    assert.throws(() => repo.saveAllowUnknownPricedProviders([""]));
    assert.throws(() =>
      repo.saveAllowUnknownPricedProviders("openrouter" as never),
    );
    assert.throws(() => repo.saveAllowUnknownPricedProviders([123 as never]));
    firstStore.close();

    const reopenedStore = new LocalStateStore({
      databasePath,
      keyProvider,
      profileId: "founder-alpha",
    });
    try {
      const reopened = new FounderStateRepository(reopenedStore, scope);
      assert.deepEqual(reopened.loadAllowUnknownPricedProviders(), [
        "deepseek",
        "openrouter",
      ]);
      reopened.saveAllowUnknownPricedProviders([]);
      assert.deepEqual(reopened.loadAllowUnknownPricedProviders(), []);
    } finally {
      reopenedStore.close();
    }
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
});

test("persists provider exclusions, autonomous eval policy, onboarding state, and locked orchestration routes", () => {
  const directory = mkdtempSync(join(tmpdir(), "teyrin-founder-state-"));
  const databasePath = join(directory, "state.sqlite");
  const key = randomBytes(32);
  const keyProvider = { getProfileKey: () => ({ key, keyId: "test-key" }) };
  const store = new LocalStateStore({
    databasePath,
    keyProvider,
    profileId: "founder-alpha",
  });

  try {
    const repo = new FounderStateRepository(store, scope);
    assert.deepEqual(repo.loadProviderExcludedModels(), {});
    repo.saveProviderExcludedModels({
      openai: ["gpt-4.1-mini", "gpt-4.1-nano"],
    });
    assert.deepEqual(repo.loadProviderExcludedModels(), {
      openai: ["gpt-4.1-mini", "gpt-4.1-nano"],
    });

    const defaultEvalPolicy = repo.loadAutonomousEvalPolicy();
    assert.equal(defaultEvalPolicy.enabled, false);
    assert.ok(defaultEvalPolicy.maxCycleBudgetUsd > 0);
    repo.saveAutonomousEvalPolicy({
      enabled: true,
      maxCycleBudgetUsd: 1.5,
      maxWeeklyBudgetUsd: 5.0,
    });
    assert.deepEqual(repo.loadAutonomousEvalPolicy(), {
      enabled: true,
      maxCycleBudgetUsd: 1.5,
      maxWeeklyBudgetUsd: 5.0,
    });

    const initialOnboarding = repo.loadOnboardingState();
    assert.equal(initialOnboarding.completed, false);
    repo.saveOnboardingState({
      approvedProviders: ["claude-cli", "codex-cli"],
      completed: true,
      completedAt: "2026-12-06T12:00:00.000Z",
      dismissed: false,
      version: 1,
    });
    assert.deepEqual(repo.loadOnboardingState(), {
      approvedProviders: ["claude-cli", "codex-cli"],
      completed: true,
      completedAt: "2026-12-06T12:00:00.000Z",
      dismissed: false,
      version: 1,
    });

    repo.saveOrchestrationRoutes({
      architect: {
        engineId: "native",
        locked: true,
        model: "claude-opus-4-6",
        providerId: "anthropic",
      },
      reviewer: {
        engineId: "native",
        model: "gpt-5",
        providerId: "openai",
      },
    });
    const routes = repo.loadOrchestrationRoutes();
    assert.equal(routes.architect?.locked, true);
    assert.equal(routes.reviewer?.locked, undefined);
  } finally {
    store.close();
    rmSync(directory, { force: true, recursive: true });
  }
});

test("WorkforcePolicyV1 defaults, persistence round-trip, partial patching, and bounds clamping", () => {
  assert.deepEqual(DEFAULT_WORKFORCE_POLICY_V1, {
    version: 1,
    taskBudgetEnabled: false,
    maxTaskBudgetUsd: 1.0,
    autoEscalate: true,
    parallelExecution: true,
    autoStartSmallPlanUsd: 0.25,
    currencyDisplay: "USD",
  });

  // Bounds validation & invalid inputs in normalizeWorkforcePolicy
  assert.deepEqual(normalizeWorkforcePolicy(null), DEFAULT_WORKFORCE_POLICY_V1);
  assert.deepEqual(
    normalizeWorkforcePolicy({
      taskBudgetEnabled: true,
      maxTaskBudgetUsd: 0.001,
      autoStartSmallPlanUsd: -3,
      currencyDisplay: "EUR",
      autoEscalate: "nope",
      parallelExecution: false,
    }),
    {
      version: 1,
      taskBudgetEnabled: true,
      maxTaskBudgetUsd: 0.05,
      autoEscalate: true,
      parallelExecution: false,
      autoStartSmallPlanUsd: 0,
      currencyDisplay: "USD",
    },
  );
  assert.deepEqual(
    normalizeWorkforcePolicy({
      maxTaskBudgetUsd: 250,
      autoStartSmallPlanUsd: 42,
      currencyDisplay: "GBP",
    }),
    {
      version: 1,
      taskBudgetEnabled: false,
      maxTaskBudgetUsd: 50,
      autoEscalate: true,
      parallelExecution: true,
      autoStartSmallPlanUsd: 10,
      currencyDisplay: "GBP",
    },
  );
  assert.deepEqual(
    normalizeWorkforcePolicy({
      maxTaskBudgetUsd: Number.NaN,
      autoStartSmallPlanUsd: Number.POSITIVE_INFINITY,
    }),
    DEFAULT_WORKFORCE_POLICY_V1,
  );

  const directory = mkdtempSync(join(tmpdir(), "teyrin-founder-state-"));
  const databasePath = join(directory, "state.sqlite");
  const key = randomBytes(32);
  const keyProvider = { getProfileKey: () => ({ key, keyId: "test-key" }) };
  const store = new LocalStateStore({
    databasePath,
    keyProvider,
    profileId: "founder-alpha",
  });

  try {
    const repo = new FounderStateRepository(store, scope);
    assert.deepEqual(repo.loadWorkforcePolicy(), DEFAULT_WORKFORCE_POLICY_V1);

    const saved = repo.saveWorkforcePolicy({
      taskBudgetEnabled: true,
      maxTaskBudgetUsd: 3.5,
      autoEscalate: false,
      currencyDisplay: "GBP",
    });
    assert.deepEqual(saved, {
      version: 1,
      taskBudgetEnabled: true,
      maxTaskBudgetUsd: 3.5,
      autoEscalate: false,
      parallelExecution: true,
      autoStartSmallPlanUsd: 0.25,
      currencyDisplay: "GBP",
    });

    // Partial patch preserves existing persisted settings and clamps bounds.
    const patched = repo.saveWorkforcePolicy({
      maxTaskBudgetUsd: 99,
      autoStartSmallPlanUsd: -1,
    });
    assert.deepEqual(patched, {
      version: 1,
      taskBudgetEnabled: true,
      maxTaskBudgetUsd: 50,
      autoEscalate: false,
      parallelExecution: true,
      autoStartSmallPlanUsd: 0,
      currencyDisplay: "GBP",
    });
    assert.deepEqual(repo.loadWorkforcePolicy(), patched);
  } finally {
    store.close();
  }

  // Reopen encrypted SQLite store to verify durable round-trip.
  const reopened = new LocalStateStore({
    databasePath,
    keyProvider,
    profileId: "founder-alpha",
  });
  try {
    const repo2 = new FounderStateRepository(reopened, scope);
    assert.deepEqual(repo2.loadWorkforcePolicy(), {
      version: 1,
      taskBudgetEnabled: true,
      maxTaskBudgetUsd: 50,
      autoEscalate: false,
      parallelExecution: true,
      autoStartSmallPlanUsd: 0,
      currencyDisplay: "GBP",
    });
  } finally {
    reopened.close();
    rmSync(directory, { force: true, recursive: true });
  }
});

test("regional preferences persist encrypted across reopen and normalize safely", () => {
  assert.deepEqual(
    normalizeRegionalPreferencesV1({
      currencyDisplay: "eur",
      dateFormat: "iso",
      regionCountry: "de",
      unitSystem: "metric",
    }),
    {
      currencyDisplay: "EUR",
      dateFormat: "iso",
      regionCountry: "DE",
      schemaVersion: 1,
      unitSystem: "metric",
    },
  );
  assert.deepEqual(
    normalizeRegionalPreferencesV1({
      currencyDisplay: "INVALID",
      dateFormat: "nope",
      regionCountry: "123",
      unitSystem: "mars",
    }),
    DEFAULT_REGIONAL_PREFERENCES_V1,
  );
  const directory = mkdtempSync(join(tmpdir(), "teyrin-founder-regional-"));
  const databasePath = join(directory, "state.sqlite");
  const key = randomBytes(32);
  const keyProvider = { getProfileKey: () => ({ key, keyId: "test-key" }) };
  const store = new LocalStateStore({
    databasePath,
    keyProvider,
    profileId: "founder-alpha",
  });
  try {
    const repo = new FounderStateRepository(store, scope);
    assert.deepEqual(
      repo.loadRegionalPreferences(),
      DEFAULT_REGIONAL_PREFERENCES_V1,
    );
    repo.saveRegionalPreferences({
      currencyDisplay: "USD",
      dateFormat: "mdy",
      regionCountry: "US",
      unitSystem: "us",
    });
  } finally {
    store.close();
  }
  const reopened = new LocalStateStore({
    databasePath,
    keyProvider,
    profileId: "founder-alpha",
  });
  try {
    const repo2 = new FounderStateRepository(reopened, scope);
    const loaded = repo2.loadRegionalPreferences();
    assert.equal(loaded.currencyDisplay, "USD");
    assert.equal(loaded.dateFormat, "mdy");
    assert.equal(loaded.regionCountry, "US");
    assert.equal(loaded.schemaVersion, 1);
    assert.equal(loaded.unitSystem, "us");
    assert.equal(typeof loaded.updatedAt, "string");
    assert.ok(Number.isFinite(Date.parse(loaded.updatedAt!)));

    const explicitTs = "2027-01-15T12:30:00.000Z";
    const savedExplicit = repo2.saveRegionalPreferences({
      currencyDisplay: "GBP",
      dateFormat: "dmy",
      regionCountry: "GB",
      unitSystem: "uk",
      updatedAt: explicitTs,
    });
    assert.equal(savedExplicit.updatedAt, explicitTs);
    assert.equal(repo2.loadRegionalPreferences().updatedAt, explicitTs);
  } finally {
    reopened.close();
    rmSync(directory, { force: true, recursive: true });
  }
});

test("persistent agents, memories, and activity persist encrypted with strict validation and scope isolation", () => {
  const directory = mkdtempSync(join(tmpdir(), "teyrin-founder-agents-"));
  const databasePath = join(directory, "state.sqlite");
  const key = randomBytes(32);
  const keyProvider = { getProfileKey: () => ({ key, keyId: "test-key" }) };
  const store = new LocalStateStore({
    databasePath,
    keyProvider,
    profileId: "founder-alpha",
  });

  const agentProfile: PersistentAgentProfileView = {
    schemaVersion: 1,
    id: "agent_chief_1",
    name: "Chief of Staff",
    roleTemplate: "chief_of_staff",
    purpose: "Coordinate specialists and surface daily priorities.",
    instructions: "Always require owner approval before delegating.",
    responsibilities: ["Triage inbox", "Coordinate projects"],
    nonGoals: ["Send emails autonomously"],
    assignedProjectIds: ["proj_alpha"],
    permittedFolderIds: ["folder_docs"],
    approvedTools: ["memory.read", "project.read"],
    memoryScope: "user_private",
    sharedProjectMemoryIds: ["proj_alpha"],
    budget: {
      maxCostUsdCentsPerRun: 50,
      maxCostUsdCentsPerDay: 200,
      maxRunsPerDay: 20,
    },
    maxDelegationDepth: 2,
    triggers: [
      {
        id: "trig_1",
        kind: "heartbeat_email",
        enabled: true,
        cooldownMinutes: 30,
      },
    ],
    status: "active",
    scheduleId: "sched_chief_1",
    createdAt: "2026-12-09T10:00:00.000Z",
    updatedAt: "2026-12-09T10:00:00.000Z",
    spentTodayUsdCents: 12,
    runsToday: 1,
  };

  const agentMemory: PersistentAgentMemoryView = {
    id: "mem_1",
    agentId: "agent_chief_1",
    scope: "project",
    projectId: "proj_alpha",
    content: "Release target is Friday afternoon.",
    classification: "confidential",
    provenance: "owner:manual",
    createdAt: "2026-12-09T10:05:00.000Z",
  };

  const agentActivity: PersistentAgentActivityView = {
    id: "act_1",
    agentId: "agent_chief_1",
    agentName: "Chief of Staff",
    kind: "briefing",
    status: "completed",
    summary: "Prepared morning briefing.",
    costUsdCents: 4,
    createdAt: "2026-12-09T10:10:00.000Z",
  };

  try {
    const repo = new FounderStateRepository(store, scope);
    assert.deepEqual(repo.loadPersistentAgents(), []);
    assert.deepEqual(repo.loadPersistentAgentMemories(), []);
    assert.deepEqual(repo.loadPersistentAgentActivity(), []);

    repo.savePersistentAgents([agentProfile]);
    repo.savePersistentAgentMemories([agentMemory]);
    repo.savePersistentAgentActivity([agentActivity]);

    assert.deepEqual(repo.loadPersistentAgents(), [agentProfile]);
    assert.deepEqual(repo.loadPersistentAgentMemories(), [agentMemory]);
    assert.deepEqual(repo.loadPersistentAgentActivity(), [agentActivity]);

    // Reject invalid schemaVersion / depth > 2 / duplicate IDs / missing projectId
    assert.throws(
      () =>
        repo.savePersistentAgents([{ ...agentProfile, maxDelegationDepth: 3 }]),
      TypeError,
    );
    assert.throws(
      () => repo.savePersistentAgents([agentProfile, agentProfile]),
      TypeError,
    );
    assert.throws(
      () =>
        repo.savePersistentAgentMemories([
          {
            id: "mem_bad",
            agentId: "agent_chief_1",
            scope: "project",
            content: "Missing projectId",
            classification: "internal",
            provenance: "owner:manual",
            createdAt: "2026-12-09T10:05:00.000Z",
          },
        ]),
      TypeError,
    );
    assert.throws(
      () =>
        repo.savePersistentAgentActivity([
          { ...agentActivity, costUsdCents: -1 },
        ]),
      TypeError,
    );

    // Different scope cannot see another workspace's encrypted agent state
    const otherRepo = new FounderStateRepository(store, {
      ...scope,
      workspaceId: "workspace_other",
    });
    assert.deepEqual(otherRepo.loadPersistentAgents(), []);
    assert.deepEqual(otherRepo.loadPersistentAgentMemories(), []);
    assert.deepEqual(otherRepo.loadPersistentAgentActivity(), []);
  } finally {
    store.close();
  }

  // Reopen encrypted SQLite store to verify durable restart recovery
  const reopened = new LocalStateStore({
    databasePath,
    keyProvider,
    profileId: "founder-alpha",
  });
  try {
    const repo2 = new FounderStateRepository(reopened, scope);
    assert.deepEqual(repo2.loadPersistentAgents(), [agentProfile]);
    assert.deepEqual(repo2.loadPersistentAgentMemories(), [agentMemory]);
    assert.deepEqual(repo2.loadPersistentAgentActivity(), [agentActivity]);
  } finally {
    reopened.close();
    rmSync(directory, { force: true, recursive: true });
  }
});

test("persists bypass-permissions preference across LocalStateStore restart", () => {
  const directory = mkdtempSync(join(tmpdir(), "teyrin-founder-state-bypass-"));
  const databasePath = join(directory, "state.sqlite");
  const key = randomBytes(32);
  const keyProvider = { getProfileKey: () => ({ key, keyId: "test-key" }) };

  const store1 = new LocalStateStore({
    databasePath,
    keyProvider,
    profileId: "founder-alpha",
  });
  try {
    const repo1 = new FounderStateRepository(store1, scope);
    assert.equal(repo1.loadBypassPermissionsPreference(), false);
    repo1.saveBypassPermissionsPreference(true);
    assert.equal(repo1.loadBypassPermissionsPreference(), true);
  } finally {
    store1.close();
  }

  const store2 = new LocalStateStore({
    databasePath,
    keyProvider,
    profileId: "founder-alpha",
  });
  try {
    const repo2 = new FounderStateRepository(store2, scope);
    assert.equal(repo2.loadBypassPermissionsPreference(), true);
    repo2.saveBypassPermissionsPreference(false);
    assert.equal(repo2.loadBypassPermissionsPreference(), false);
  } finally {
    store2.close();
    rmSync(directory, { force: true, recursive: true });
  }
});

test("cross-project recall defaults ON for new users and OFF (with one-time prompt) for existing users", () => {
  const newDir = mkdtempSync(join(tmpdir(), "teyrin-founder-state-xproj-new-"));
  const existingDir = mkdtempSync(
    join(tmpdir(), "teyrin-founder-state-xproj-old-"),
  );
  const key = randomBytes(32);
  const keyProvider = { getProfileKey: () => ({ key, keyId: "test-key" }) };

  // New user: zero conversations, no saved preference -> defaults true, no prompt.
  const newStore = new LocalStateStore({
    databasePath: join(newDir, "state.sqlite"),
    keyProvider,
    profileId: "founder-alpha",
  });
  try {
    const newRepo = new FounderStateRepository(newStore, scope);
    assert.equal(newRepo.loadCrossProjectRecallPreference(), true);
    assert.equal(newRepo.shouldPromptCrossProjectRecall(), false);
    newRepo.saveCrossProjectRecallPreference(false);
    assert.equal(newRepo.loadCrossProjectRecallPreference(), false);
    assert.equal(newRepo.shouldPromptCrossProjectRecall(), false);
  } finally {
    newStore.close();
    rmSync(newDir, { force: true, recursive: true });
  }

  // Existing user: has conversations, no saved preference -> defaults false, prompts once across restart.
  const existingDb = join(existingDir, "state.sqlite");
  const existingStore1 = new LocalStateStore({
    databasePath: existingDb,
    keyProvider,
    profileId: "founder-alpha",
  });
  try {
    const repo1 = new FounderStateRepository(existingStore1, scope);
    const conv = repo1.loadConversation("conversation_existing_1");
    conv.addMessage(scope, "conversation_existing_1", {
      content: "Earlier chat",
      role: "user",
      sensitivity: "internal",
      sourcePointers: [],
      sourceTrust: "verified",
    });
    repo1.saveConversation(conv, "conversation_existing_1");

    assert.equal(repo1.loadCrossProjectRecallPreference(), false);
    assert.equal(repo1.shouldPromptCrossProjectRecall(), true);
    repo1.markCrossProjectRecallPrompted();
    assert.equal(repo1.shouldPromptCrossProjectRecall(), false);
    assert.equal(repo1.loadCrossProjectRecallPreference(), false);
  } finally {
    existingStore1.close();
  }

  const existingStore2 = new LocalStateStore({
    databasePath: existingDb,
    keyProvider,
    profileId: "founder-alpha",
  });
  try {
    const repo2 = new FounderStateRepository(existingStore2, scope);
    assert.equal(repo2.loadCrossProjectRecallPreference(), false);
    assert.equal(repo2.shouldPromptCrossProjectRecall(), false);
    repo2.saveCrossProjectRecallPreference(true);
    assert.equal(repo2.loadCrossProjectRecallPreference(), true);
    assert.equal(repo2.shouldPromptCrossProjectRecall(), false);
  } finally {
    existingStore2.close();
    rmSync(existingDir, { force: true, recursive: true });
  }
});

test("persists undoneMemorySources and extended memory telemetry fields across restart", () => {
  const directory = mkdtempSync(join(tmpdir(), "teyrin-founder-state-undo-"));
  const databasePath = join(directory, "state.sqlite");
  const key = randomBytes(32);
  const keyProvider = { getProfileKey: () => ({ key, keyId: "test-key" }) };

  const store1 = new LocalStateStore({
    databasePath,
    keyProvider,
    profileId: "founder-alpha",
  });
  try {
    const repo1 = new FounderStateRepository(store1, scope);
    assert.equal(
      repo1.isMemorySourceSuppressed("conv_1", "hash_abc", "I live in York"),
      false,
    );
    repo1.recordUndoneMemorySource({
      conversationId: "conv_1",
      messageHash: "hash_abc",
      normalizedFact: "  I live in York!  ",
      suppressedAt: "2026-12-30T10:00:00.000Z",
    });
    repo1.recordDismissedSensitivePromptHash("sens_hash_99");

    repo1.saveChatRunMetadata("run_mem_ext_1", {
      memorySaved: [
        {
          action: "superseded",
          messageHash: "hash_abc",
          recordId: "mem_york",
          scope: "user_private",
          supersededIds: ["mem_leeds"],
          text: "I live in York now.",
        },
      ],
      memoryUsed: [
        {
          pinned: true,
          projectName: "Home",
          recordId: "mem_dog",
          scope: "user_private",
          score: 0.92,
          shortLabel: "your dog Biscuit",
          sourceConversationId: "conv_pets",
          sourceConversationTitle: "Pets chat",
          sourceDate: "2026-12-20",
          text: "We've got a dog called Biscuit.",
        },
      ],
    });
  } finally {
    store1.close();
  }

  const store2 = new LocalStateStore({
    databasePath,
    keyProvider,
    profileId: "founder-alpha",
  });
  try {
    const repo2 = new FounderStateRepository(store2, scope);
    assert.equal(
      repo2.isMemorySourceSuppressed("conv_1", "hash_abc", "i live in york"),
      true,
    );
    assert.equal(
      repo2.isMemorySourceSuppressed("conv_1", "hash_other", "i live in york"),
      false,
    );
    assert.equal(repo2.isSensitivePromptDismissed("sens_hash_99"), true);
    assert.equal(repo2.isSensitivePromptDismissed("sens_hash_other"), false);

    const meta = repo2.loadChatRunMetadata("run_mem_ext_1");
    assert.deepEqual(meta?.memorySaved, [
      {
        action: "superseded",
        messageHash: "hash_abc",
        recordId: "mem_york",
        scope: "user_private",
        supersededIds: ["mem_leeds"],
        text: "I live in York now.",
      },
    ]);
    assert.deepEqual(meta?.memoryUsed, [
      {
        pinned: true,
        projectName: "Home",
        recordId: "mem_dog",
        scope: "user_private",
        score: 0.92,
        shortLabel: "your dog Biscuit",
        sourceConversationId: "conv_pets",
        sourceConversationTitle: "Pets chat",
        sourceDate: "2026-12-20",
        text: "We've got a dog called Biscuit.",
      },
    ]);
  } finally {
    store2.close();
    rmSync(directory, { force: true, recursive: true });
  }
});
