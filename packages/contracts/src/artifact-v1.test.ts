import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import {
  DOCUMENT_ENGINE_V1_CONTRACT_VERSION,
  assertArtifactRecordV1,
  assertArtifactSourceManifestV1,
  assertArtifactVerificationReportV1,
  assertArtifactVersionV1,
  assertDocumentJobRequestV1,
  assertDocumentJobResultV1,
  assertTemplateDefinitionV1,
} from "./artifact-v1.js";

const hash = createHash("sha256").update("fixture").digest("hex");
const scope = {
  tenantId: "tenant_a",
  userId: "user_a",
  workspaceId: "workspace_a",
};
const occurredAt = "2026-08-13T20:30:00.000Z";
const templateDefinition = {
  approvedAt: occurredAt,
  contractVersion: DOCUMENT_ENGINE_V1_CONTRACT_VERSION,
  fields: [
    {
      fieldId: "project_name",
      kind: "text" as const,
      label: "Project name",
      maximumCharacters: 200,
      required: true,
    },
  ],
  name: "Project brief",
  protectedParts: [{ partName: "word/styles.xml", sha256: hash }],
  scope,
  sourceSha256: hash,
  status: "approved" as const,
  templateId: "template_a",
};

test("accepts scope-bound artifact, version, source and verification records", () => {
  assert.doesNotThrow(() =>
    assertArtifactRecordV1({
      artifactId: "artifact_a",
      contractVersion: DOCUMENT_ENGINE_V1_CONTRACT_VERSION,
      createdAt: occurredAt,
      currentVersionId: "version_a",
      scope,
      status: "ready",
      taskId: "task_a",
      title: "Project brief",
    }),
  );
  assert.doesNotThrow(() =>
    assertArtifactVersionV1({
      artifactId: "artifact_a",
      classification: "confidential",
      contractVersion: DOCUMENT_ENGINE_V1_CONTRACT_VERSION,
      createdAt: occurredAt,
      format: "docx",
      mediaType:
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      scope,
      sha256: hash,
      sizeBytes: 1024,
      sourceManifestId: "manifest_a",
      status: "ready",
      taskId: "task_a",
      templateId: "template_a",
      verificationReportId: "report_a",
      versionId: "version_a",
    }),
  );
  assert.doesNotThrow(() =>
    assertArtifactSourceManifestV1({
      artifactId: "artifact_a",
      contractVersion: DOCUMENT_ENGINE_V1_CONTRACT_VERSION,
      createdAt: occurredAt,
      manifestId: "manifest_a",
      scope,
      sources: [
        {
          classification: "confidential",
          sha256: hash,
          sourceId: "source_a",
          versionId: "source_version_a",
        },
      ],
      taskId: "task_a",
      versionId: "version_a",
    }),
  );
  assert.doesNotThrow(() =>
    assertArtifactVerificationReportV1({
      artifactId: "artifact_a",
      checks: [{ code: "placeholders_resolved", status: "passed" }],
      contractVersion: DOCUMENT_ENGINE_V1_CONTRACT_VERSION,
      createdAt: occurredAt,
      pageRenders: [
        {
          heightPixels: 1400,
          pageNumber: 1,
          sha256: hash,
          sizeBytes: 4096,
          widthPixels: 1000,
        },
      ],
      reportId: "report_a",
      scope,
      status: "passed",
      toolVersions: [{ tool: "libreoffice", version: "24.2.7" }],
      versionId: "version_a",
    }),
  );
});

test("accepts an approved content-control template and a fixed worker request", () => {
  assert.doesNotThrow(() => assertTemplateDefinitionV1(templateDefinition));
  assert.doesNotThrow(() =>
    assertDocumentJobRequestV1({
      artifactId: "artifact_a",
      contractVersion: DOCUMENT_ENGINE_V1_CONTRACT_VERSION,
      fieldValues: [{ fieldId: "project_name", value: "Teyrin" }],
      idempotencyKey: "job_a",
      inputBytesBase64: Buffer.from("template").toString("base64"),
      limits: {
        maximumExpandedBytes: 64 * 1024 * 1024,
        maximumInputBytes: 8 * 1024 * 1024,
        maximumOutputBytes: 32 * 1024 * 1024,
        maximumPages: 100,
        timeoutMs: 120_000,
      },
      recipe: "docx.map-render-v1",
      scope,
      taskId: "task_a",
      templateDefinition,
      templateId: "template_a",
      versionId: "version_a",
    }),
  );
});

test("rejects caller authority, active-shape drift and false verification", () => {
  assert.throws(
    () =>
      assertDocumentJobRequestV1({
        artifactId: "artifact_a",
        command: "libreoffice",
        contractVersion: DOCUMENT_ENGINE_V1_CONTRACT_VERSION,
        idempotencyKey: "job_a",
        inputBytesBase64: Buffer.from("template").toString("base64"),
        limits: {
          maximumExpandedBytes: 64,
          maximumInputBytes: 64,
          maximumOutputBytes: 64,
          maximumPages: 1,
          timeoutMs: 1_000,
        },
        recipe: "docx.import-template-v1",
        scope,
        taskId: "task_a",
        versionId: "version_a",
      }),
    /must not contain command/,
  );
  assert.throws(
    () =>
      assertArtifactVerificationReportV1({
        artifactId: "artifact_a",
        checks: [{ code: "placeholders_resolved", status: "failed" }],
        contractVersion: DOCUMENT_ENGINE_V1_CONTRACT_VERSION,
        createdAt: occurredAt,
        pageRenders: [
          {
            heightPixels: 10,
            pageNumber: 1,
            sha256: hash,
            sizeBytes: 10,
            widthPixels: 10,
          },
        ],
        reportId: "report_a",
        scope,
        status: "passed",
        toolVersions: [{ tool: "worker", version: "1" }],
        versionId: "version_a",
      }),
    /passed report cannot contain/,
  );
  assert.throws(
    () =>
      assertArtifactVersionV1({
        artifactId: "artifact_a",
        classification: "internal",
        contractVersion: DOCUMENT_ENGINE_V1_CONTRACT_VERSION,
        createdAt: occurredAt,
        format: "docx",
        mediaType: "application/pdf",
        scope,
        sha256: hash,
        sizeBytes: 1,
        sourceManifestId: "manifest_a",
        status: "pending",
        taskId: "task_a",
        versionId: "version_a",
      }),
    /media type/,
  );
});

test("strictly validates worker output bytes and hashes", () => {
  const bytesBase64 = Buffer.from("result").toString("base64");
  assert.doesNotThrow(() =>
    assertDocumentJobResultV1({
      artifactId: "artifact_a",
      contractVersion: DOCUMENT_ENGINE_V1_CONTRACT_VERSION,
      outputs: [
        {
          bytesBase64,
          logicalName: "document.docx",
          mediaType:
            "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
          role: "document",
          sha256: createHash("sha256").update("result").digest("hex"),
          sizeBytes: 6,
        },
      ],
      recipe: "docx.map-render-v1",
      status: "completed",
      toolVersions: [{ tool: "worker", version: "1.0.0" }],
      versionId: "version_a",
    }),
  );
  assert.throws(
    () =>
      assertDocumentJobResultV1({
        artifactId: "artifact_a",
        contractVersion: DOCUMENT_ENGINE_V1_CONTRACT_VERSION,
        outputs: [
          {
            bytesBase64,
            logicalName: "../escape",
            mediaType: "text/plain",
            role: "extracted-text",
            sha256: hash,
            sizeBytes: 6,
          },
        ],
        recipe: "pdf.extract-v1",
        status: "completed",
        toolVersions: [{ tool: "worker", version: "1" }],
        versionId: "version_a",
      }),
    /logical name/,
  );
});
