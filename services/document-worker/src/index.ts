import {
  spawn,
  type ChildProcessWithoutNullStreams,
  type SpawnOptionsWithoutStdio,
} from "node:child_process";
import { createHash, timingSafeEqual } from "node:crypto";
import { join } from "node:path";

import {
  assertDocumentJobRequestV1,
  assertGeneratedDocumentJobRequestV2,
  assertOfficeRenderJobRequestV3,
  type DocumentJobRequestV1,
  type DocumentJobResultV1,
  type GeneratedDocumentJobRequestV2,
  type GeneratedDocumentJobResultV2,
  type OfficeRenderJobRequestV3,
  type OfficeRenderJobResultV3,
} from "@teyrin/contracts";
import {
  verifyDocumentJobResult,
  verifyGeneratedDocumentJobResultV2,
  verifyOfficeRenderJobResultV3,
} from "@teyrin/document-engine";

type AnyDocumentJobRequest =
  | DocumentJobRequestV1
  | GeneratedDocumentJobRequestV2
  | OfficeRenderJobRequestV3;
type AnyDocumentJobResult =
  DocumentJobResultV1 | GeneratedDocumentJobResultV2 | OfficeRenderJobResultV3;

const WSL_DISTRIBUTION = "Ubuntu-24.04";
export const DEFAULT_LIMA_DOCUMENT_INSTANCE = "teyrin-sandbox";
const DOCUMENT_WORKER_PATH = "/opt/teyrin/bin/document-worker";
const MAX_STDERR_BYTES = 65_536;
const MAX_RESULT_ENVELOPE_BYTES = 46_200_000;
const MAX_IDEMPOTENCY_ENTRIES = 1_024;

export interface DocumentWorkerAuditEventV1 {
  readonly artifactId: string;
  readonly inputBytes: number;
  readonly occurredAt: string;
  readonly outcome: "denied" | "succeeded";
  readonly recipe: AnyDocumentJobRequest["recipe"];
  readonly requestHash: string;
  readonly scope: DocumentJobRequestV1["scope"];
  readonly taskId: string;
  readonly versionId: string;
}

export interface DocumentWorkerGuestRunner {
  execute(
    request: AnyDocumentJobRequest,
    signal?: AbortSignal,
  ): Promise<unknown>;
  stop?(): void;
}

export interface SpawnDocumentWorker {
  (
    command: string,
    args: readonly string[],
    options: SpawnOptionsWithoutStdio & {
      readonly stdio: readonly ["pipe", "pipe", "pipe"];
    },
  ): ChildProcessWithoutNullStreams;
}

export class DocumentWorkerError extends Error {
  /**
   * The sandbox or its tools are not set up on this computer (no Lima VM or
   * WSL distribution, no worker, no LibreOffice), as opposed to a job the
   * worker refused. Callers may then fall back to an in-app path.
   */
  readonly unavailable: boolean;

  constructor(
    message: string,
    options: { readonly unavailable?: boolean } = {},
  ) {
    super(message);
    this.name = "DocumentWorkerError";
    this.unavailable = options.unavailable === true;
  }
}

/**
 * Main-owned boundary for fixed document recipes. The worker result is
 * untrusted until both contract validation and byte/hash recomputation pass.
 */
export class IsolatedDocumentWorker {
  readonly #audit: DocumentWorkerAuditEventV1[] = [];
  readonly #cached = new Map<
    string,
    { readonly requestHash: string; readonly result: AnyDocumentJobResult }
  >();
  readonly #guest: DocumentWorkerGuestRunner;
  readonly #now: () => Date;
  #stopped = false;

  constructor(options: {
    readonly guest: DocumentWorkerGuestRunner;
    readonly now?: () => Date;
  }) {
    this.#guest = options.guest;
    this.#now = options.now ?? (() => new Date());
  }

  auditEvents(): readonly DocumentWorkerAuditEventV1[] {
    return [...this.#audit];
  }

  stop(): void {
    this.#stopped = true;
    this.#cached.clear();
    this.#guest.stop?.();
  }

  execute(
    request: DocumentJobRequestV1,
    signal?: AbortSignal,
  ): Promise<DocumentJobResultV1>;
  execute(
    request: GeneratedDocumentJobRequestV2,
    signal?: AbortSignal,
  ): Promise<GeneratedDocumentJobResultV2>;
  execute(
    request: OfficeRenderJobRequestV3,
    signal?: AbortSignal,
  ): Promise<OfficeRenderJobResultV3>;
  async execute(
    request: AnyDocumentJobRequest,
    signal?: AbortSignal,
  ): Promise<AnyDocumentJobResult> {
    assertAnyDocumentRequest(request);
    if (this.#stopped)
      throw new DocumentWorkerError("Document worker is stopped.");
    if (signal?.aborted)
      throw new DocumentWorkerError("Document job was cancelled.");
    const inputBytes =
      "inputBytesBase64" in request
        ? Buffer.from(request.inputBytesBase64, "base64").byteLength
        : Buffer.byteLength(JSON.stringify(request.content), "utf8");
    if (inputBytes > request.limits.maximumInputBytes)
      throw new DocumentWorkerError(
        "Document input exceeds the request limit.",
      );

    const requestHash = hashRequest(request);
    const cacheKey = [
      request.scope.tenantId,
      request.scope.userId,
      request.scope.workspaceId,
      request.taskId,
      request.artifactId,
      request.versionId,
      request.idempotencyKey,
    ].join("\u0000");
    const cached = this.#cached.get(cacheKey);
    if (cached) {
      if (!sameHash(cached.requestHash, requestHash))
        throw new DocumentWorkerError(
          "Document idempotency key cannot be reused with modified input.",
        );
      return cached.result;
    }

    try {
      const untrusted = await this.#guest.execute(request, signal);
      const result =
        request.contractVersion === "2026-10-22"
          ? verifyOfficeRenderJobResultV3(
              request,
              untrusted as OfficeRenderJobResultV3,
            )
          : request.contractVersion === "2026-08-14"
            ? verifyGeneratedDocumentJobResultV2(
                request,
                untrusted as GeneratedDocumentJobResultV2,
              )
            : verifyDocumentJobResult(
                request,
                untrusted as DocumentJobResultV1,
              );
      if (this.#cached.size >= MAX_IDEMPOTENCY_ENTRIES) {
        const oldest = this.#cached.keys().next().value;
        if (oldest) this.#cached.delete(oldest);
      }
      this.#cached.set(cacheKey, { requestHash, result });
      this.#audit.push({
        artifactId: request.artifactId,
        inputBytes,
        occurredAt: this.#now().toISOString(),
        outcome: "succeeded",
        recipe: request.recipe,
        requestHash,
        scope: request.scope,
        taskId: request.taskId,
        versionId: request.versionId,
      });
      return result;
    } catch (error) {
      this.#audit.push({
        artifactId: request.artifactId,
        inputBytes,
        occurredAt: this.#now().toISOString(),
        outcome: "denied",
        recipe: request.recipe,
        requestHash,
        scope: request.scope,
        taskId: request.taskId,
        versionId: request.versionId,
      });
      if (error instanceof DocumentWorkerError) throw error;
      throw new DocumentWorkerError("Document worker rejected the job.");
    }
  }
}

/** Fixed Windows-to-WSL adapter. Requests travel on stdin, never argv. */
export class WslDocumentWorkerGuestRunner implements DocumentWorkerGuestRunner {
  readonly #spawn: SpawnDocumentWorker;
  readonly #wslPath: string;
  #active: ChildProcessWithoutNullStreams | undefined;

  constructor(
    options: {
      readonly spawn?: SpawnDocumentWorker;
      readonly wslPath?: string;
    } = {},
  ) {
    this.#spawn = options.spawn ?? (spawn as SpawnDocumentWorker);
    this.#wslPath =
      options.wslPath ??
      join(process.env["SystemRoot"] ?? "C:\\Windows", "System32", "wsl.exe");
  }

  stop(): void {
    this.#active?.kill();
  }

  async execute(
    request: AnyDocumentJobRequest,
    signal?: AbortSignal,
  ): Promise<unknown> {
    assertAnyDocumentRequest(request);
    if (this.#active) throw new DocumentWorkerError("Document worker is busy.");
    return await runDocumentWorkerSubprocess({
      args: createWslDocumentWorkerArgs(),
      command: this.#wslPath,
      env: createMinimalWindowsEnvironment(),
      setupHint: WSL_DOCUMENT_TOOLS_SETUP_HINT,
      onActiveChange: (child) => {
        this.#active = child;
      },
      request,
      signal,
      spawn: this.#spawn,
      windowsHide: true,
    });
  }
}

/** Fixed macOS-to-Lima adapter. Requests travel on stdin with zero host mounts. */
/** How to install the document tools in Teyrin's sandbox, per platform. */
export const LIMA_DOCUMENT_TOOLS_SETUP_HINT =
  "Set them up once from the Teyrin repository with: node scripts/setup-mac-document-tools.mjs (installs the document worker, LibreOffice and poppler-utils in the teyrin-sandbox Lima VM).";
export const WSL_DOCUMENT_TOOLS_SETUP_HINT =
  "Set them up by running infra/sandbox/provision-ubuntu.sh as root in the Ubuntu-24.04 WSL sandbox, or update just the worker with: node scripts/update-document-worker.mjs.";

const DOCUMENT_WORKER_DENIAL_TEXT: Readonly<Record<string, string>> = {
  renderer_missing:
    "LibreOffice or poppler-utils is not installed in Teyrin's sandbox, so the document could not be rendered or converted.",
  tool_rejected:
    "LibreOffice or poppler could not process this document (it may be damaged or use features the safe renderer refuses).",
  tool_timeout: "Rendering the document took too long and was stopped.",
};

/**
 * A specific, safe reason for a document job that ended with a non-zero exit.
 * Only fixed worker codes are recognised; guest stderr is never passed on.
 */
export function describeDocumentGuestFailure(
  code: number | null,
  stderr: string,
  setupHint: string,
): { readonly message: string; readonly unavailable: boolean } {
  // wsl.exe writes UTF-16: drop the NULs so its messages can be matched.
  const trimmed = stderr.replaceAll("\0", "").trim();
  if (
    code === 126 ||
    code === 127 ||
    /failed to execute \/opt\/teyrin\/bin\/document-worker|\/opt\/teyrin\/bin\/document-worker: (?:No such file|not found|Permission denied)/u.test(
      trimmed,
    )
  ) {
    return {
      message: `The document tools are not installed in Teyrin's sandbox (the document worker is missing). ${setupHint}`,
      unavailable: true,
    };
  }
  if (
    /instance "?[\w.-]+"?\s+(?:does not exist|is not running|not found)|no distribution with the supplied name|WSL_E_DISTRO_NOT_FOUND|WSL_E_WSL_OPTIONAL_COMPONENT_REQUIRED|Windows Subsystem for Linux has not been enabled/iu.test(
      trimmed,
    )
  ) {
    return {
      message: `Teyrin's document sandbox is not set up or not running. ${setupHint}`,
      unavailable: true,
    };
  }
  const denied = /^document-worker-denied:([a-z_]+)$/mu.exec(trimmed)?.[1];
  if (denied) {
    const text = DOCUMENT_WORKER_DENIAL_TEXT[denied];
    if (denied === "renderer_missing") {
      return { message: `${text} ${setupHint}`, unavailable: true };
    }
    return {
      message: text
        ? `${text} (document-worker-denied:${denied})`
        : `Document guest rejected the job (document-worker-denied:${denied}).`,
      unavailable: false,
    };
  }
  if (/^document-worker-failed$/mu.test(trimmed)) {
    return {
      message: "Document guest rejected the job (document-worker-failed).",
      unavailable: false,
    };
  }
  return { message: "Document guest rejected the job.", unavailable: false };
}

export class LimaDocumentWorkerGuestRunner implements DocumentWorkerGuestRunner {
  readonly #instanceName: string;
  readonly #limactlPath: string;
  readonly #spawn: SpawnDocumentWorker;
  #active: ChildProcessWithoutNullStreams | undefined;

  constructor(
    options: {
      readonly instanceName?: string;
      readonly limactlPath?: string;
      readonly spawn?: SpawnDocumentWorker;
    } = {},
  ) {
    this.#spawn = options.spawn ?? (spawn as SpawnDocumentWorker);
    this.#instanceName = options.instanceName ?? DEFAULT_LIMA_DOCUMENT_INSTANCE;
    this.#limactlPath = options.limactlPath ?? "limactl";
  }

  stop(): void {
    this.#active?.kill();
  }

  async execute(
    request: AnyDocumentJobRequest,
    signal?: AbortSignal,
  ): Promise<unknown> {
    assertAnyDocumentRequest(request);
    if (this.#active) throw new DocumentWorkerError("Document worker is busy.");
    return await runDocumentWorkerSubprocess({
      args: createLimaDocumentWorkerArgs(this.#instanceName),
      command: this.#limactlPath,
      env: createMinimalMacOsEnvironment(),
      setupHint: LIMA_DOCUMENT_TOOLS_SETUP_HINT,
      onActiveChange: (child) => {
        this.#active = child;
      },
      request,
      signal,
      spawn: this.#spawn,
      windowsHide: false,
    });
  }
}

class UnsupportedDocumentWorkerGuestRunner implements DocumentWorkerGuestRunner {
  async execute(): Promise<unknown> {
    throw new DocumentWorkerError(
      "Document worker guest runner is only supported on Windows (WSL) and macOS (Lima).",
      { unavailable: true },
    );
  }
}

/**
 * Platform factory selecting the WSL guest runner on Windows or the locked-down
 * Lima ARM64 VM guest runner on macOS.
 */
export function createDocumentWorkerGuestRunner(
  options: {
    readonly instanceName?: string;
    readonly limactlPath?: string;
    readonly platform?: NodeJS.Platform;
    readonly spawn?: SpawnDocumentWorker;
    readonly wslPath?: string;
  } = {},
): DocumentWorkerGuestRunner {
  const platform = options.platform ?? process.platform;
  if (platform === "win32") {
    return new WslDocumentWorkerGuestRunner({
      ...(options.spawn ? { spawn: options.spawn } : {}),
      ...(options.wslPath ? { wslPath: options.wslPath } : {}),
    });
  }
  if (platform === "darwin") {
    return new LimaDocumentWorkerGuestRunner({
      ...(options.instanceName ? { instanceName: options.instanceName } : {}),
      ...(options.limactlPath ? { limactlPath: options.limactlPath } : {}),
      ...(options.spawn ? { spawn: options.spawn } : {}),
    });
  }
  return new UnsupportedDocumentWorkerGuestRunner();
}

function runDocumentWorkerSubprocess(input: {
  readonly args: readonly string[];
  readonly command: string;
  readonly env: NodeJS.ProcessEnv;
  readonly onActiveChange: (
    child: ChildProcessWithoutNullStreams | undefined,
  ) => void;
  readonly request: AnyDocumentJobRequest;
  readonly signal?: AbortSignal | undefined;
  readonly spawn: SpawnDocumentWorker;
  readonly windowsHide: boolean;
  /** How the owner installs the document tools in this sandbox. */
  readonly setupHint: string;
}): Promise<unknown> {
  return new Promise((resolveResult, rejectResult) => {
    const child = input.spawn(input.command, input.args, {
      env: input.env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: input.windowsHide,
    });
    input.onActiveChange(child);
    let stdout = "";
    let stderr = "";
    let stderrBytes = 0;
    let exceededOutput = false;
    let timedOut = false;
    let cancelled = false;
    const finish = (error?: Error, result?: unknown): void => {
      input.onActiveChange(undefined);
      input.signal?.removeEventListener("abort", onAbort);
      if (error) rejectResult(error);
      else resolveResult(result);
    };
    const onAbort = (): void => {
      cancelled = true;
      child.kill();
    };
    input.signal?.addEventListener("abort", onAbort, { once: true });
    const timeout = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, input.request.limits.timeoutMs);
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
      if (Buffer.byteLength(stdout, "utf8") > MAX_RESULT_ENVELOPE_BYTES) {
        exceededOutput = true;
        child.kill();
      }
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderrBytes += chunk.byteLength;
      if (stderrBytes <= MAX_STDERR_BYTES) stderr += chunk.toString("utf8");
      if (stderrBytes > MAX_STDERR_BYTES) child.kill();
    });
    child.once("error", () => {
      clearTimeout(timeout);
      finish(
        new DocumentWorkerError(
          `Document guest could not start: Teyrin's sandbox is not available. ${input.setupHint}`,
          { unavailable: true },
        ),
      );
    });
    child.once("close", (code) => {
      clearTimeout(timeout);
      if (cancelled)
        return finish(new DocumentWorkerError("Document job was cancelled."));
      if (timedOut)
        return finish(new DocumentWorkerError("Document job timed out."));
      if (exceededOutput || stderrBytes > MAX_STDERR_BYTES)
        return finish(
          new DocumentWorkerError("Document guest output exceeded policy."),
        );
      if (code !== 0) {
        const failure = describeDocumentGuestFailure(
          code,
          stderr,
          input.setupHint,
        );
        return finish(
          new DocumentWorkerError(failure.message, {
            unavailable: failure.unavailable,
          }),
        );
      }
      try {
        finish(undefined, JSON.parse(stdout) as unknown);
      } catch {
        finish(
          new DocumentWorkerError("Document guest returned invalid JSON."),
        );
      }
    });
    child.stdin.end(JSON.stringify(input.request), "utf8");
  });
}

export function createWslDocumentWorkerArgs(): readonly string[] {
  return [
    "--distribution",
    WSL_DISTRIBUTION,
    "--user",
    "root",
    "--exec",
    "/usr/bin/unshare",
    "--net",
    "--fork",
    "--pid",
    "--mount-proc",
    "/usr/sbin/runuser",
    "-u",
    "teyrin",
    "--",
    DOCUMENT_WORKER_PATH,
    "--run",
  ];
}

export function createLimaDocumentWorkerArgs(
  instanceName: string = DEFAULT_LIMA_DOCUMENT_INSTANCE,
): readonly string[] {
  return [
    "shell",
    "--workdir",
    "/",
    instanceName,
    "--",
    "sudo",
    "-n",
    "/usr/bin/unshare",
    "--net",
    "--fork",
    "--pid",
    "--mount-proc",
    "/usr/sbin/runuser",
    "-u",
    "teyrin",
    "--",
    DOCUMENT_WORKER_PATH,
    "--run",
  ];
}

export function createMinimalWindowsEnvironment(): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = {};
  for (const key of ["SystemRoot", "WINDIR"]) {
    const value = process.env[key];
    if (value) environment[key] = value;
  }
  return environment;
}

export function createMinimalMacOsEnvironment(
  sourceEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = {};
  for (const key of [
    "HOME",
    "LANG",
    "LC_ALL",
    "LIMA_HOME",
    "LOGNAME",
    "TMPDIR",
    "USER",
  ]) {
    const value = sourceEnv[key];
    if (value) environment[key] = value;
  }
  const existing = sourceEnv["PATH"] ?? "";
  const extra = ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"];
  const merged = [
    ...new Set([...existing.split(":"), ...extra].filter(Boolean)),
  ];
  environment["PATH"] = merged.join(":");
  return environment;
}

function hashRequest(request: AnyDocumentJobRequest): string {
  return createHash("sha256")
    .update(JSON.stringify(request), "utf8")
    .digest("hex");
}

function assertAnyDocumentRequest(request: AnyDocumentJobRequest): void {
  if (request.contractVersion === "2026-10-22")
    assertOfficeRenderJobRequestV3(request);
  else if (request.contractVersion === "2026-08-14")
    assertGeneratedDocumentJobRequestV2(request);
  else assertDocumentJobRequestV1(request);
}

function sameHash(left: string, right: string): boolean {
  return timingSafeEqual(Buffer.from(left, "hex"), Buffer.from(right, "hex"));
}
