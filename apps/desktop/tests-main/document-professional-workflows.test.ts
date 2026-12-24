import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { DesktopDocumentRuntime } from "../src/main/document-runtime.js";

test("F01: confidential structured artifacts stay in memory (no plaintext disk write in artifact-previews) and officeArtifact preserves confidential classification", async () => {
  const dir = mkdtempSync(join(tmpdir(), "teyrin-doc-f01-"));
  const previewDir = join(dir, "artifact-previews");
  try {
    const scope = { tenantId: "t1", userId: "u1", workspaceId: "w1" };
    const mappedBundle = {
      artifact: { status: "ready", title: "Board Confidential Brief" },
      bytes: {
        bytesBase64: Buffer.from("PK\x03\x04fake-docx").toString("base64"),
      },
      verification: { status: "passed" },
      version: {
        classification: "confidential",
        format: "docx",
        status: "ready",
      },
    };
    const Runtime = DesktopDocumentRuntime as unknown as new (
      options: unknown,
    ) => DesktopDocumentRuntime;
    const runtime = new Runtime({
      generatedRepository: {
        listArtifacts: () => [],
        loadArtifact: () => undefined,
      } as never,
      jobQueue: { stats: { active: 0, maxConcurrency: 1, queued: 0 } } as never,
      previewDirectory: previewDir,
      repository: {
        listArtifacts: () => [],
        loadArtifact: (_scope: unknown, id: string) =>
          id === "artifact_board_1" ? mappedBundle : undefined,
      } as never,
      session: {
        expiresAt: "2099-01-01T00:00:00.000Z",
        scope,
        sessionId: "sess-1",
        transport: "electron-ipc",
      } as never,
      taskEvents: { append: async () => undefined } as never,
      workers: [
        {
          execute: async () => ({ outputs: [], toolVersions: {} }),
          id: "w0",
          stop: () => undefined,
        },
      ],
    });

    // F01: officeArtifact MUST return "confidential", never downgraded to "internal".
    const loaded = runtime.officeArtifact("artifact_board_1");
    assert.equal(loaded?.classification, "confidential");
    assert.equal(loaded?.format, "docx");

    // Confidential structured artifact must NOT be persisted plaintext under artifact-previews/.
    const view = await runtime.createStructuredArtifact(
      {
        bytes: Buffer.from("secret board revenue 999999"),
        fileName: "board.csv",
        format: "csv",
        mimeType: "text/csv",
        title: "Board Revenue",
      },
      {
        classification: "confidential",
        lifecycle: {
          externallyOwnedLifecycle: true,
          requestId: "req-conf-1",
          taskId: "task-conf-1",
        },
      },
    );
    const structuredDir = join(previewDir, "generated-structured");
    assert.equal(
      existsSync(structuredDir) && readdirSync(structuredDir).length > 0,
      false,
    );
    const readBack = runtime.readStructuredArtifact(view.artifactId);
    assert.equal(readBack?.classification, "confidential");
    assert.match(
      Buffer.from(readBack!.bytes).toString("utf8"),
      /secret board revenue/u,
    );

    // Internal structured artifact still persists normally with 0o600 mode.
    const internalView = await runtime.createStructuredArtifact(
      {
        bytes: Buffer.from("public summary"),
        fileName: "notes.md",
        format: "md",
        mimeType: "text/markdown",
        title: "Public Notes",
      },
      {
        classification: "internal",
        lifecycle: {
          externallyOwnedLifecycle: true,
          requestId: "req-int-1",
          taskId: "task-int-1",
        },
      },
    );
    assert.equal(
      existsSync(join(structuredDir, `${internalView.artifactId}.json`)),
      true,
    );

    // P0 F01: confidential image/screenshot artifacts must also stay strictly in memory.
    const confImgView = await runtime.createImageArtifact(
      {
        bytes: Buffer.from("fake-confidential-png"),
        fileName: "secret-screen.png",
        mimeType: "image/png",
        title: "Secret Dashboard",
      },
      {
        classification: "confidential",
        lifecycle: {
          externallyOwnedLifecycle: true,
          requestId: "req-img-conf",
          taskId: "task-img-conf",
        },
      },
    );
    const imagesDir = join(previewDir, "generated-images");
    assert.equal(
      existsSync(imagesDir) && readdirSync(imagesDir).length > 0,
      false,
    );
    assert.ok(
      runtime
        .listArtifacts()
        .some((item) => item.artifactId === confImgView.artifactId),
    );
    assert.equal(
      runtime.readArtifactPreview(confImgView.artifactId)?.kind,
      "image",
    );

    // Internal image artifact still persists under generated-images/.
    const intImgView = await runtime.createImageArtifact(
      {
        bytes: Buffer.from("fake-internal-png"),
        fileName: "normal-screen.png",
        mimeType: "image/png",
        title: "Normal Screenshot",
      },
      {
        classification: "internal",
        lifecycle: {
          externallyOwnedLifecycle: true,
          requestId: "req-img-int",
          taskId: "task-img-int",
        },
      },
    );
    assert.equal(
      existsSync(join(imagesDir, `${intImgView.artifactId}.json`)),
      true,
    );
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
});
