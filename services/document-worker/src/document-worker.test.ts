import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import {
  DOCUMENT_ENGINE_V1_CONTRACT_VERSION,
  DOCUMENT_ENGINE_V2_CONTRACT_VERSION,
  type DocumentJobRequestV1,
  type DocumentJobResultV1,
  type GeneratedDocumentJobRequestV2,
  type GeneratedDocumentJobResultV2,
} from "@teyrin/contracts";

import {
  DocumentWorkerError,
  IsolatedDocumentWorker,
  LimaDocumentWorkerGuestRunner,
  WslDocumentWorkerGuestRunner,
  createDocumentWorkerGuestRunner,
  createLimaDocumentWorkerArgs,
  createMinimalMacOsEnvironment,
  createMinimalWindowsEnvironment,
  createWslDocumentWorkerArgs,
  describeDocumentGuestFailure,
  LIMA_DOCUMENT_TOOLS_SETUP_HINT,
} from "./index.js";

const input = Buffer.from("template");
const output = Buffer.from("result");
const hash = (value: Uint8Array): string =>
  createHash("sha256").update(value).digest("hex");

function request(): DocumentJobRequestV1 {
  return {
    artifactId: "artifact_a",
    contractVersion: DOCUMENT_ENGINE_V1_CONTRACT_VERSION,
    idempotencyKey: "job_a",
    inputBytesBase64: input.toString("base64"),
    limits: {
      maximumExpandedBytes: 1_024,
      maximumInputBytes: 1_024,
      maximumOutputBytes: 1_024,
      maximumPages: 2,
      timeoutMs: 5_000,
    },
    recipe: "pdf.extract-v1",
    scope: {
      tenantId: "tenant_a",
      userId: "user_a",
      workspaceId: "workspace_a",
    },
    taskId: "task_a",
    versionId: "version_a",
  };
}

function result(): DocumentJobResultV1 {
  return {
    artifactId: "artifact_a",
    contractVersion: DOCUMENT_ENGINE_V1_CONTRACT_VERSION,
    outputs: [
      {
        bytesBase64: output.toString("base64"),
        logicalName: "extracted.txt",
        mediaType: "text/plain",
        role: "extracted-text",
        sha256: hash(output),
        sizeBytes: output.byteLength,
      },
    ],
    recipe: "pdf.extract-v1",
    status: "completed",
    toolVersions: [{ tool: "document-worker", version: "1.0.0" }],
    versionId: "version_a",
  };
}

test("binds replay to the complete canonical request", async () => {
  let calls = 0;
  const worker = new IsolatedDocumentWorker({
    guest: {
      execute: () => {
        calls += 1;
        return Promise.resolve(result());
      },
    },
    now: () => new Date("2026-08-13T21:00:00.000Z"),
  });
  assert.deepEqual(await worker.execute(request()), result());
  assert.deepEqual(await worker.execute(request()), result());
  assert.equal(calls, 1);
  await assert.rejects(
    worker.execute({
      ...request(),
      inputBytesBase64: Buffer.from("changed").toString("base64"),
    }),
    /cannot be reused/,
  );
  assert.equal(worker.auditEvents().length, 1);
});

test("rejects forged result hashes before canonical acceptance", async () => {
  const worker = new IsolatedDocumentWorker({
    guest: {
      execute: () =>
        Promise.resolve({
          ...result(),
          outputs: [{ ...result().outputs[0], sha256: hash(input) }],
        }),
    },
  });
  await assert.rejects(worker.execute(request()), /rejected the job/);
  assert.equal(worker.auditEvents()[0]?.outcome, "denied");
});

test("uses one fixed no-egress WSL command and a minimal environment", () => {
  const args = createWslDocumentWorkerArgs();
  assert.deepEqual(args.slice(-2), [
    "/opt/teyrin/bin/document-worker",
    "--run",
  ]);
  assert.equal(args.includes("--net"), true);
  assert.equal(args.includes("--mount-proc"), true);
  assert.equal(
    args.some((value) => value.includes("artifact_a")),
    false,
  );
  assert.deepEqual(
    Object.keys(createMinimalWindowsEnvironment()).sort(),
    ["SystemRoot", "WINDIR"].filter((key) => process.env[key]).sort(),
  );
  assert.equal(new DocumentWorkerError("safe").name, "DocumentWorkerError");
});

test("accepts only a verified fixed generated Office recipe", async () => {
  const workbook = Buffer.from("xlsx");
  const pdf = Buffer.from("pdf");
  const preview = Buffer.from("png");
  const generatedRequest: GeneratedDocumentJobRequestV2 = {
    artifactId: "artifact_xlsx",
    content: {
      columns: ["Item", "Owner"],
      kind: "spreadsheet",
      rows: [["Review", "Alex"]],
      sheetName: "Plan",
      title: "Project plan",
    },
    contractVersion: DOCUMENT_ENGINE_V2_CONTRACT_VERSION,
    idempotencyKey: "job_xlsx",
    limits: {
      maximumExpandedBytes: 1_024,
      maximumInputBytes: 1_024,
      maximumOutputBytes: 1_024,
      maximumPages: 2,
      timeoutMs: 5_000,
    },
    recipe: "xlsx.create-render-v2",
    scope: {
      tenantId: "tenant_a",
      userId: "user_a",
      workspaceId: "workspace_a",
    },
    taskId: "task_xlsx",
    versionId: "version_xlsx",
  };
  const generatedResult: GeneratedDocumentJobResultV2 = {
    artifactId: generatedRequest.artifactId,
    contractVersion: DOCUMENT_ENGINE_V2_CONTRACT_VERSION,
    outputs: [
      {
        bytesBase64: workbook.toString("base64"),
        logicalName: "plan.xlsx",
        mediaType:
          "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        role: "document",
        sha256: hash(workbook),
        sizeBytes: workbook.byteLength,
      },
      {
        bytesBase64: pdf.toString("base64"),
        logicalName: "plan.pdf",
        mediaType: "application/pdf",
        role: "pdf",
        sha256: hash(pdf),
        sizeBytes: pdf.byteLength,
      },
      {
        bytesBase64: preview.toString("base64"),
        logicalName: "page-1.png",
        mediaType: "image/png",
        role: "preview",
        sha256: hash(preview),
        sizeBytes: preview.byteLength,
      },
    ],
    recipe: generatedRequest.recipe,
    status: "completed",
    toolVersions: [{ tool: "document-worker", version: "1.1.0" }],
    versionId: generatedRequest.versionId,
  };
  const worker = new IsolatedDocumentWorker({
    guest: { execute: () => Promise.resolve(generatedResult) },
  });
  assert.deepEqual(await worker.execute(generatedRequest), generatedResult);
  await assert.rejects(
    worker.execute({
      ...generatedRequest,
      content: { ...generatedRequest.content, title: "Changed" },
    }),
    /cannot be reused/,
  );
});

test("Lima document worker uses zero-mount unshare --net args and factory selects per platform", () => {
  const args = createLimaDocumentWorkerArgs("teyrin-sandbox");
  assert.deepEqual(args.slice(0, 4), [
    "shell",
    "--workdir",
    "/",
    "teyrin-sandbox",
  ]);
  assert.equal(args.includes("--net"), true);
  assert.equal(args.includes("--mount-proc"), true);
  assert.deepEqual(args.slice(-2), [
    "/opt/teyrin/bin/document-worker",
    "--run",
  ]);

  const macEnv = createMinimalMacOsEnvironment({
    HOME: "/Users/owner",
    OPENAI_API_KEY: "sk-secret",
    PATH: "/usr/bin",
  });
  assert.equal(macEnv["OPENAI_API_KEY"], undefined);
  assert.ok(macEnv["PATH"]?.includes("/opt/homebrew/bin"));

  assert.ok(
    createDocumentWorkerGuestRunner({ platform: "win32" }) instanceof
      WslDocumentWorkerGuestRunner,
  );
  assert.ok(
    createDocumentWorkerGuestRunner({ platform: "darwin" }) instanceof
      LimaDocumentWorkerGuestRunner,
  );
});

test("a document job that fails says why and how to set up the tools", () => {
  const missing = describeDocumentGuestFailure(
    1,
    "runuser: failed to execute /opt/teyrin/bin/document-worker: No such file or directory",
    LIMA_DOCUMENT_TOOLS_SETUP_HINT,
  );
  assert.equal(missing.unavailable, true);
  const missingWorker = missing.message;
  assert.match(missingWorker, /document worker is missing/u);
  assert.match(missingWorker, /setup-mac-document-tools\.mjs/u);
  assert.match(
    describeDocumentGuestFailure(
      3,
      "document-worker-denied:renderer_missing\n",
      LIMA_DOCUMENT_TOOLS_SETUP_HINT,
    ).message,
    /LibreOffice or poppler-utils is not installed.*setup-mac-document-tools/u,
  );
  assert.deepEqual(
    describeDocumentGuestFailure(3, "document-worker-denied:zip_unsafe", ""),
    {
      message:
        "Document guest rejected the job (document-worker-denied:zip_unsafe).",
      unavailable: false,
    },
  );
  // Anything else the guest printed is never passed on.
  assert.deepEqual(
    describeDocumentGuestFailure(4, "Traceback: secret /home/teyrin/x", ""),
    { message: "Document guest rejected the job.", unavailable: false },
  );
  // A VM that is not running, or a missing WSL distribution (UTF-16 output).
  assert.equal(
    describeDocumentGuestFailure(
      1,
      'FATA[0000] instance "teyrin-sandbox" does not exist',
      "",
    ).unavailable,
    true,
  );
  assert.equal(
    describeDocumentGuestFailure(
      4294967295,
      "There is no distribution with the supplied name."
        .split("")
        .join("\u0000"),
      "",
    ).unavailable,
    true,
  );
});
