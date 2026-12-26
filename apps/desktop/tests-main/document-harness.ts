import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  CONTROL_PLANE_SESSION_CONTRACT_VERSION,
  type AuthenticatedControlPlaneSessionV2,
} from "@teyrin/contracts";
import {
  DocumentEngineRepository,
  GeneratedArtifactRepositoryV2,
} from "@teyrin/document-engine";
import { pdfWithPages } from "@teyrin/file-extraction/fixtures";
import { LocalStateStore } from "@teyrin/local-state";
import { TransactionalTaskEventStoreV2 } from "@teyrin/task-runtime";

import type { fileTools } from "../src/main/chat-tools.js";
import {
  DocumentAuthoring,
  type DocumentAuthoringOptionsV1,
} from "../src/main/document-authoring.js";
import { DesktopDocumentRuntime } from "../src/main/document-runtime.js";
import { DesktopWorkspaceFileRuntime } from "../src/main/workspace-file-runtime.js";

/* A real document store and file store in a folder of their own. */

const NOW = "2026-12-25T12:00:00.000Z";
export const CHAT = "conversation_plan";
const session: AuthenticatedControlPlaneSessionV2 = {
  authenticatedAt: NOW,
  capabilities: ["chat.stream", "artifact.create", "artifact.read"],
  contractVersion: CONTROL_PLANE_SESSION_CONTRACT_VERSION,
  deviceId: "device_plan",
  expiresAt: "2099-12-25T12:00:00.000Z",
  processInstanceId: "process_plan",
  scope: {
    tenantId: "tenant_plan",
    userId: "user_plan",
    workspaceId: "workspace_plan",
  },
  sessionId: "session_plan",
  transport: "electron-ipc",
};
export const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);

export async function withRuntime(
  run: (parts: {
    authoring: DocumentAuthoring;
    directory: string;
    documents: DesktopDocumentRuntime;
    files: DesktopWorkspaceFileRuntime;
    printed: string[];
  }) => Promise<void>,
  options: DocumentAuthoringOptionsV1 = {},
): Promise<void> {
  const directory = mkdtempSync(join(tmpdir(), "teyrin-plan-"));
  const store = new LocalStateStore({
    databasePath: join(directory, "state.sqlite"),
    keyProvider: {
      getProfileKey: () => ({ key: randomBytes(32), keyId: "plan-key" }),
    },
    profileId: "founder-alpha",
  });
  try {
    const Documents = DesktopDocumentRuntime as unknown as new (
      options: unknown,
    ) => DesktopDocumentRuntime;
    const taskEvents = new TransactionalTaskEventStoreV2(store);
    // A chat starts its task before any tool runs.
    await taskEvents.append(session, {
      contractVersion: "2026-08-12",
      idempotencyKey: "plan_created",
      occurredAt: NOW,
      payload: { kind: "task.created", requestFingerprint: "a".repeat(64) },
      taskId: "task_plan",
      type: "task.created",
    });
    const documents = new Documents({
      generatedRepository: new GeneratedArtifactRepositoryV2(store),
      previewDirectory: join(directory, "previews"),
      repository: new DocumentEngineRepository(store),
      session,
      taskEvents,
      worker: {
        prepare: () => Promise.reject(new Error("No Office worker here.")),
      },
    });
    const files = await DesktopWorkspaceFileRuntime.create(store, session);
    const printed: string[] = [];
    await run({
      authoring: new DocumentAuthoring(documents, files, {
        renderHtmlToPdf: async (html) => {
          printed.push(html);
          return pdfWithPages(["Mill Lane bar chart"]);
        },
        ...options,
      }),
      directory,
      documents,
      files,
      printed,
    });
  } finally {
    store.close();
    rmSync(directory, { force: true, recursive: true });
  }
}

export const SIGNAL = new AbortController().signal;
export const pick = (tools: ReturnType<typeof fileTools>, name: string) => {
  const tool = tools.find((one) => one.name === name);
  assert.ok(tool, name);
  return tool;
};
