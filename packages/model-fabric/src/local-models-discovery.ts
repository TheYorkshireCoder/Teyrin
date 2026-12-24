import { existsSync, lstatSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, posix, sep, win32 } from "node:path";

import type { FetchImplementation } from "./openai-compatible.js";

export type LocalModelServerId =
  "jan" | "llama-cpp" | "lm-studio" | "mlx-lm" | "ollama";

export type InferredLocalModelTier = "fast" | "flagship" | "strong";

export interface ExternalStoragePathValidationV1 {
  readonly keepSecretsInternal: true;
  readonly kind: "external" | "internal";
  readonly normalizedPath: string;
  readonly reason?: string;
  readonly valid: boolean;
  readonly volumeName?: string;
}

export interface ValidateExternalStoragePathOptions {
  readonly allowInternal?: boolean;
  readonly checkSymlinks?: boolean;
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly systemDrive?: string;
}

export interface ExternalModelStoragePathsV1 {
  readonly externalRoot: string;
  readonly keepAppBundleInternal: true;
  readonly keepSecretsInternal: true;
  readonly kind: "external" | "internal";
  readonly mlxCacheDir: string;
  readonly modelsDir: string;
  readonly ollamaModelsDir: string;
  readonly platform: NodeJS.Platform;
  readonly reposDir: string;
  readonly securityNotice: string;
}

export interface DiscoveredLocalModelV1 {
  readonly id: string;
  readonly label: string;
  readonly parameterBillions?: number;
  readonly running: boolean;
  readonly serverDisplayName: string;
  readonly serverId: LocalModelServerId;
  readonly sizeBytes?: number;
  readonly source: "disk" | "server" | "server+disk";
  readonly supportsThinking?: boolean;
  readonly supportsTools?: boolean;
  readonly supportsVision?: boolean;
  readonly tier: InferredLocalModelTier;
}

export interface DiscoveredLocalServerV1 {
  readonly chatCompletionsEndpoint: string;
  readonly displayName: string;
  readonly id: LocalModelServerId;
  readonly models: readonly DiscoveredLocalModelV1[];
  readonly probeEndpoint: string;
  readonly running: boolean;
  readonly startHint: string;
}

export interface LocalModelsDiscoveryResultV1 {
  readonly diskModels: readonly DiscoveredLocalModelV1[];
  readonly models: readonly DiscoveredLocalModelV1[];
  readonly scannedAt: string;
  readonly servers: readonly DiscoveredLocalServerV1[];
}

export interface DiscoverLocalModelsOptions {
  readonly diskRoots?: Partial<
    Record<LocalModelServerId | "huggingface", readonly string[]>
  >;
  readonly env?: NodeJS.ProcessEnv;
  readonly externalStorageOptions?: Omit<
    ValidateExternalStoragePathOptions,
    "env" | "platform"
  >;
  readonly externalStorageRoot?: string;
  readonly fetchImplementation?: FetchImplementation;
  readonly homeDirectory?: string;
  readonly maxDepth?: number;
  readonly maxEntriesPerRoot?: number;
  readonly now?: () => Date;
  readonly platform?: NodeJS.Platform;
  readonly probeTimeoutMs?: number;
}

const DEFAULT_PROBE_TIMEOUT_MS = 1_200;
const DEFAULT_MAX_DEPTH = 4;
const DEFAULT_MAX_ENTRIES_PER_ROOT = 150;
const SAFE_LOCAL_MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,255}$/u;

const EMBEDDING_OR_NON_CHAT_MODEL =
  /(?:^|[:/_-])(?:embed|bge[-_]|e5[-_]|gte[-_]|nomic-embed|mxbai-embed|all-minilm|snowflake-arctic-embed|paraphrase-|rerank|whisper|tts|kokoro|piper|mmproj)/iu;

const FAST_VARIANT_CUE =
  /(?:^|[:/_.-])(?:flash|hydrogen|haiku|mini|nano|lite|micro|small|instant|spark|air|luna)(?:$|[:/_.-])/iu;
const FLAGSHIP_VARIANT_CUE =
  /(?:^|[:/_.-])(?:opus|pro|ultra|max|argon|neon|astra|reasoner|thinking|r1|qwq|o1|o3|o4)(?:$|[:/_.-])/iu;
const FAST_EFFORT_SUFFIX = /-(?:low)$/iu;
const FLAGSHIP_EFFORT_SUFFIX = /-(?:high|xhigh)$/iu;

/**
 * Parses parameter count in billions from a model identifier or filename
 * (e.g. `qwen3:8b` -> 8, `llama3.3:70b` -> 70, `deepseek-r1:32b` -> 32,
 * `gemma3:4b` -> 4, `phi4:14b` -> 14, `mixtral-8x7b` -> 56, `1.5b` -> 1.5).
 */
export function parseModelParameterBillions(
  modelIdOrLabel: string,
): number | undefined {
  const moeMatch =
    /(?:^|[:/_.-])(\d{1,2})x(\d{1,3}(?:\.\d+)?)b(?=$|[:/_.\s-])/iu.exec(
      modelIdOrLabel,
    );
  if (moeMatch) {
    const experts = Number(moeMatch[1]);
    const perExpert = Number(moeMatch[2]);
    if (
      Number.isFinite(experts) &&
      Number.isFinite(perExpert) &&
      experts > 0 &&
      perExpert > 0
    ) {
      return Number((experts * perExpert).toFixed(2));
    }
  }
  const match =
    /(?:^|[:/_.\s-])(\d{1,4}(?:\.\d+)?)b(?=$|[:/_.\s-]|-(?:instruct|chat|it|q[0-9]|fp16|bf16|gguf|awq|gptq))/iu.exec(
      modelIdOrLabel,
    );
  if (!match) return undefined;
  const value = Number(match[1]);
  if (!Number.isFinite(value) || value <= 0 || value > 5_000) return undefined;
  return value;
}

/**
 * Infers a quality tier (`fast` | `strong` | `flagship`) for an open-weight,
 * local, or newly discovered model from parameter count and universal naming cues.
 */
export function inferLocalModelTier(
  modelId: string,
  label?: string,
): InferredLocalModelTier {
  const combined = label ? `${modelId} ${label}` : modelId;
  const paramsB = parseModelParameterBillions(combined);
  if (paramsB !== undefined) {
    if (paramsB <= 14) return "fast";
    if (paramsB >= 50) return "flagship";
    return "strong";
  }
  if (FAST_VARIANT_CUE.test(combined)) return "fast";
  if (FLAGSHIP_VARIANT_CUE.test(combined)) return "flagship";
  if (FAST_EFFORT_SUFFIX.test(modelId)) return "fast";
  if (FLAGSHIP_EFFORT_SUFFIX.test(modelId)) return "flagship";
  return "strong";
}

export function isStrictLoopbackHostname(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase();
  return (
    normalized === "127.0.0.1" ||
    normalized === "localhost" ||
    normalized === "::1" ||
    normalized === "[::1]"
  );
}

/**
 * Validates that an endpoint URL is strictly `http:` on a loopback host
 * (`127.0.0.1`, `localhost`, or `::1`) without credentials. Rejects all LAN
 * or external addresses so local model discovery never touches external networks.
 */
export function assertLoopbackHttpEndpoint(endpoint: string): URL {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    throw new TypeError("Local model discovery requires a valid loopback URL.");
  }
  if (
    url.protocol !== "http:" ||
    url.username.length > 0 ||
    url.password.length > 0 ||
    !isStrictLoopbackHostname(url.hostname)
  ) {
    throw new TypeError(
      "Local model discovery is strictly limited to loopback (127.0.0.1 / localhost) HTTP endpoints.",
    );
  }
  return url;
}

/**
 * Resolves `OLLAMA_HOST` only when it points strictly to a loopback origin.
 * If `OLLAMA_HOST` points to a non-loopback IP or remote domain, returns
 * `undefined` so Teyrin never probes outside loopback.
 */
export function resolveLoopbackOllamaOrigin(
  rawOllamaHost: string | undefined,
): string | undefined {
  return resolveLoopbackOriginWithDefaultPort(rawOllamaHost, "11434");
}

/**
 * Resolves `MLX_LM_HOST` or `TEYRIN_MLX_LM_URL` only when it points strictly
 * to a loopback origin. Rejects all LAN/external addresses so discovery never
 * probes outside loopback.
 */
export function resolveLoopbackMlxLmOrigin(
  rawMlxLmHost: string | undefined,
): string | undefined {
  return resolveLoopbackOriginWithDefaultPort(rawMlxLmHost, "8080");
}

function resolveLoopbackOriginWithDefaultPort(
  rawHost: string | undefined,
  defaultPort: string,
): string | undefined {
  if (!rawHost) return undefined;
  const trimmed = rawHost.trim();
  if (!trimmed) return undefined;
  const withScheme = /^https?:\/\//iu.test(trimmed)
    ? trimmed
    : `http://${trimmed}`;
  try {
    const parsed = assertLoopbackHttpEndpoint(withScheme);
    const port = parsed.port || defaultPort;
    const host =
      parsed.hostname === "::1" || parsed.hostname === "[::1]"
        ? "[::1]"
        : parsed.hostname.toLowerCase();
    return `http://${host}:${port}`;
  } catch {
    return undefined;
  }
}

function hasAsciiControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

const MACOS_INTERNAL_VOLUME_NAMES = new Set([
  "macintosh hd",
  "macintosh hd - data",
  "system",
]);
const MACOS_OS_ROOT_SYMLINKS = new Set(["/etc", "/tmp", "/var"]);
const EXTERNAL_STORAGE_SECURITY_NOTICE =
  "Teyrin app bundle and encrypted secrets (Keychain / DPAPI safeStorage) must remain on the internal SSD; only model weights, caches, and repositories may be stored on external storage.";

function hasSymlinkEscapeOnDisk(
  normalizedPath: string,
  platform: NodeJS.Platform,
): boolean {
  if (platform !== process.platform) {
    return false;
  }
  if (platform === "win32") {
    const driveMatch = /^([A-Za-z]:\\)(.*)$/u.exec(normalizedPath);
    if (!driveMatch) return false;
    const driveRoot = driveMatch[1]!;
    const remainder = driveMatch[2]!;
    const segments = remainder.split("\\").filter((seg) => seg.length > 0);
    let current = driveRoot;
    for (const seg of segments) {
      current = win32.join(current, seg);
      try {
        if (lstatSync(current).isSymbolicLink()) {
          return true;
        }
      } catch {
        break;
      }
    }
    return false;
  }

  const segments = normalizedPath.split("/").filter((seg) => seg.length > 0);
  let current = "";
  for (const seg of segments) {
    current = `${current}/${seg}`;
    if (platform === "darwin" && MACOS_OS_ROOT_SYMLINKS.has(current)) {
      continue;
    }
    try {
      if (lstatSync(current).isSymbolicLink()) {
        return true;
      }
    } catch {
      break;
    }
  }
  return false;
}

/**
 * Validates an external-SSD storage root for macOS (`/Volumes/<volume>/...`),
 * Windows non-system drives (`D:\...`, etc.), or Linux removable mounts.
 * Rejects path traversal (`..`), NUL/control characters, and symlink escapes,
 * and always asserts `keepSecretsInternal: true`.
 */
export function validateExternalStoragePath(
  rawPath: string,
  options: ValidateExternalStoragePathOptions = {},
): ExternalStoragePathValidationV1 {
  const platform = options.platform ?? process.platform;
  if (typeof rawPath !== "string" || rawPath.trim().length === 0) {
    return {
      keepSecretsInternal: true,
      kind: "internal",
      normalizedPath: "",
      reason: "External storage path must be a non-empty absolute path.",
      valid: false,
    };
  }
  if (hasAsciiControlCharacter(rawPath)) {
    return {
      keepSecretsInternal: true,
      kind: "internal",
      normalizedPath: "",
      reason:
        "External storage path must not contain NUL or control characters.",
      valid: false,
    };
  }

  const trimmed = rawPath.trim();
  const rawSegments = trimmed.split(/[\\/]/u);
  if (rawSegments.some((segment) => segment === "..")) {
    return {
      keepSecretsInternal: true,
      kind: "internal",
      normalizedPath: "",
      reason: "External storage path must not contain '..' traversal segments.",
      valid: false,
    };
  }

  let normalizedPath: string;
  let kind: "external" | "internal";
  let volumeName: string | undefined;

  if (platform === "darwin") {
    if (!trimmed.startsWith("/") || trimmed.includes("\\")) {
      return {
        keepSecretsInternal: true,
        kind: "internal",
        normalizedPath: "",
        reason:
          "macOS storage paths must be absolute POSIX paths starting with '/'.",
        valid: false,
      };
    }
    const normalized = posix.normalize(trimmed).replace(/\/+$/u, "") || "/";
    normalizedPath = normalized;
    if (normalized === "/Volumes") {
      return {
        keepSecretsInternal: true,
        kind: "internal",
        normalizedPath: "",
        reason:
          "macOS external storage path must specify a mounted volume under /Volumes/<volume>.",
        valid: false,
      };
    }
    if (normalized.startsWith("/Volumes/")) {
      const parts = normalized.split("/").filter((p) => p.length > 0);
      const candidateVolume = parts[1];
      if (
        !candidateVolume ||
        candidateVolume === "." ||
        candidateVolume === ".."
      ) {
        return {
          keepSecretsInternal: true,
          kind: "internal",
          normalizedPath: "",
          reason:
            "macOS external storage path must specify a valid volume name under /Volumes/<volume>.",
          valid: false,
        };
      }
      volumeName = candidateVolume;
      kind = MACOS_INTERNAL_VOLUME_NAMES.has(candidateVolume.toLowerCase())
        ? "internal"
        : "external";
    } else {
      kind = "internal";
    }
  } else if (platform === "win32") {
    if (trimmed.startsWith("\\\\") || trimmed.startsWith("//")) {
      return {
        keepSecretsInternal: true,
        kind: "internal",
        normalizedPath: "",
        reason:
          "UNC network paths are not permitted as local external storage roots.",
        valid: false,
      };
    }
    const driveMatch = /^([A-Za-z]):(?:[\\/](.*))?$/u.exec(trimmed);
    if (!driveMatch) {
      return {
        keepSecretsInternal: true,
        kind: "internal",
        normalizedPath: "",
        reason:
          "Windows storage paths must be absolute drive paths (for example D:\\Teyrin).",
        valid: false,
      };
    }
    const driveLetter = driveMatch[1]!.toUpperCase();
    const rawSystemDrive = (
      options.systemDrive ??
      options.env?.["SystemDrive"] ??
      process.env["SystemDrive"] ??
      "C:"
    )
      .trim()
      .toUpperCase();
    const systemDriveLetter = /^[A-Z]/u.exec(rawSystemDrive)?.[0] ?? "C";
    const normalized = win32.normalize(
      `${driveLetter}:\\${(driveMatch[2] ?? "").replace(/\//gu, "\\")}`,
    );
    normalizedPath =
      normalized.length > 3 ? normalized.replace(/\\+$/u, "") : normalized;
    volumeName = `${driveLetter}:`;
    kind = driveLetter !== systemDriveLetter ? "external" : "internal";
  } else {
    if (!trimmed.startsWith("/") || trimmed.includes("\\")) {
      return {
        keepSecretsInternal: true,
        kind: "internal",
        normalizedPath: "",
        reason: "POSIX storage paths must be absolute paths starting with '/'.",
        valid: false,
      };
    }
    const normalized = posix.normalize(trimmed).replace(/\/+$/u, "") || "/";
    normalizedPath = normalized;
    const parts = normalized.split("/").filter((p) => p.length > 0);
    if (parts[0] === "mnt" && parts.length >= 2) {
      kind = "external";
      volumeName = parts[1];
    } else if (parts[0] === "media" && parts.length >= 3) {
      kind = "external";
      volumeName = parts[2];
    } else if (
      parts[0] === "run" &&
      parts[1] === "media" &&
      parts.length >= 4
    ) {
      kind = "external";
      volumeName = parts[3];
    } else {
      kind = "internal";
    }
  }

  if (
    options.checkSymlinks !== false &&
    hasSymlinkEscapeOnDisk(normalizedPath, platform)
  ) {
    return {
      keepSecretsInternal: true,
      kind,
      normalizedPath: "",
      reason:
        "External storage path must not traverse symbolic links or junctions.",
      valid: false,
      ...(volumeName !== undefined ? { volumeName } : {}),
    };
  }

  if (kind === "internal" && options.allowInternal !== true) {
    return {
      keepSecretsInternal: true,
      kind: "internal",
      normalizedPath,
      reason:
        platform === "darwin"
          ? "External storage on macOS must reside on an external volume under /Volumes/<volume>/...; app bundle and secrets stay on the internal SSD."
          : platform === "win32"
            ? "External storage on Windows must reside on a non-system drive (for example D:\\...); app bundle and secrets stay on the internal system drive."
            : "External storage must reside on a mounted external volume; app bundle and secrets stay on internal storage.",
      valid: false,
      ...(volumeName !== undefined ? { volumeName } : {}),
    };
  }

  return {
    keepSecretsInternal: true,
    kind,
    normalizedPath,
    valid: true,
    ...(volumeName !== undefined ? { volumeName } : {}),
  };
}

/**
 * Resolves structured model and repository directories under a validated
 * external SSD root (`modelsDir`, `ollamaModelsDir`, `mlxCacheDir`, `reposDir`).
 * Always enforces that the Teyrin app bundle and encrypted secrets remain on
 * the internal SSD.
 */
export function resolveExternalModelStoragePaths(
  externalRoot: string,
  platform: NodeJS.Platform = process.platform,
  options: Omit<ValidateExternalStoragePathOptions, "platform"> = {},
): ExternalModelStoragePathsV1 {
  const validation = validateExternalStoragePath(externalRoot, {
    ...options,
    platform,
  });
  if (!validation.valid) {
    throw new TypeError(
      validation.reason ?? "Invalid external model storage root.",
    );
  }
  const joinPath = platform === "win32" ? win32.join : posix.join;
  const root = validation.normalizedPath;
  const modelsDir = joinPath(root, "models");
  return {
    externalRoot: root,
    keepAppBundleInternal: true,
    keepSecretsInternal: true,
    kind: validation.kind,
    mlxCacheDir: joinPath(modelsDir, "mlx-cache"),
    modelsDir,
    ollamaModelsDir: joinPath(modelsDir, "ollama"),
    platform,
    reposDir: joinPath(root, "repos"),
    securityNotice: EXTERNAL_STORAGE_SECURITY_NOTICE,
  };
}

export function isSafeLocalModelSlug(value: string): boolean {
  return (
    SAFE_LOCAL_MODEL_ID.test(value) &&
    !value.includes("..") &&
    !value.includes("//") &&
    !EMBEDDING_OR_NON_CHAT_MODEL.test(value)
  );
}

interface LocalServerSpec {
  readonly chatCompletionsEndpoint: string;
  readonly displayName: string;
  readonly id: LocalModelServerId;
  readonly kind: "ollama" | "openai";
  readonly probeEndpoint: string;
  readonly startHint: string;
}

function buildLocalServerSpecs(
  env: NodeJS.ProcessEnv,
): readonly LocalServerSpec[] {
  const customOllamaOrigin = resolveLoopbackOllamaOrigin(env["OLLAMA_HOST"]);
  const ollamaOrigin = customOllamaOrigin ?? "http://127.0.0.1:11434";
  const customMlxLmOrigin =
    resolveLoopbackMlxLmOrigin(env["TEYRIN_MLX_LM_URL"]) ??
    resolveLoopbackMlxLmOrigin(env["MLX_LM_HOST"]);
  const mlxLmOrigin = customMlxLmOrigin ?? "http://127.0.0.1:8080";
  return [
    {
      chatCompletionsEndpoint: `${ollamaOrigin}/v1/chat/completions`,
      displayName: "Ollama",
      id: "ollama",
      kind: "ollama",
      probeEndpoint: `${ollamaOrigin}/api/tags`,
      startHint:
        "Start Ollama (`ollama serve` or open the Ollama app) to run these models locally.",
    },
    {
      chatCompletionsEndpoint: `${mlxLmOrigin}/v1/chat/completions`,
      displayName: "MLX-LM",
      id: "mlx-lm",
      kind: "openai",
      probeEndpoint: `${mlxLmOrigin}/v1/models`,
      startHint:
        "Start MLX-LM (`mlx_lm.server --model <model> --port 8080`) on Apple Silicon to serve MLX models locally.",
    },
    {
      chatCompletionsEndpoint: "http://127.0.0.1:1234/v1/chat/completions",
      displayName: "LM Studio",
      id: "lm-studio",
      kind: "openai",
      probeEndpoint: "http://127.0.0.1:1234/v1/models",
      startHint:
        "Open LM Studio and start the Local Server on 127.0.0.1:1234 (or run `lms server start`).",
    },
    {
      chatCompletionsEndpoint: "http://127.0.0.1:8080/v1/chat/completions",
      displayName: "llama.cpp / LocalAI",
      id: "llama-cpp",
      kind: "openai",
      probeEndpoint: "http://127.0.0.1:8080/v1/models",
      startHint:
        "Start `llama-server` or LocalAI on 127.0.0.1:8080 to serve local GGUF models.",
    },
    {
      chatCompletionsEndpoint: "http://127.0.0.1:1337/v1/chat/completions",
      displayName: "Jan",
      id: "jan",
      kind: "openai",
      probeEndpoint: "http://127.0.0.1:1337/v1/models",
      startHint: "Open Jan and enable the Local API Server on 127.0.0.1:1337.",
    },
  ];
}

async function fetchWithTimeout(
  fetchImplementation: FetchImplementation,
  url: URL,
  timeoutMs: number,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(new Error("Local model discovery timed out."));
  }, timeoutMs);
  try {
    return await fetchImplementation(url, {
      headers: { accept: "application/json" },
      method: "GET",
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Disambiguates loopback port 8080 servers so `mlx-lm`, `llama-cpp`, and
 * unrelated web servers sharing port 8080 are never misclassified as one another.
 */
export function classifyLoopbackPort8080Server(input: {
  readonly modelIds: readonly string[];
  readonly payload: Readonly<Record<string, unknown>>;
  readonly serverHeader?: string | null;
}): "llama-cpp" | "mlx-lm" | "unknown" {
  const header = (input.serverHeader ?? "").toLowerCase();
  if (/llama|localai/u.test(header)) return "llama-cpp";
  if (/mlx/u.test(header)) return "mlx-lm";

  const rawList = Array.isArray(input.payload["data"])
    ? input.payload["data"]
    : Array.isArray(input.payload["models"])
      ? input.payload["models"]
      : [];
  const ownedByValues = rawList
    .map((entry) =>
      entry && typeof entry === "object"
        ? String(
            (entry as Record<string, unknown>)["owned_by"] ?? "",
          ).toLowerCase()
        : "",
    )
    .filter(Boolean);
  if (ownedByValues.some((owner) => owner.includes("mlx"))) return "mlx-lm";
  if (
    ownedByValues.some(
      (owner) =>
        owner.includes("llama") ||
        owner.includes("llamacpp") ||
        owner.includes("localai"),
    )
  ) {
    return "llama-cpp";
  }
  if (input.modelIds.some((id) => isMlxModelId(id))) return "mlx-lm";
  if (input.modelIds.some((id) => /\.gguf$/iu.test(id))) return "llama-cpp";
  return rawList.length > 0 ? "llama-cpp" : "unknown";
}

async function probeLocalServer(
  spec: LocalServerSpec,
  fetchImplementation: FetchImplementation,
  timeoutMs: number,
): Promise<{
  readonly models: readonly DiscoveredLocalModelV1[];
  readonly running: boolean;
}> {
  let url: URL;
  try {
    url = assertLoopbackHttpEndpoint(spec.probeEndpoint);
  } catch {
    return { models: [], running: false };
  }

  try {
    const response = await fetchWithTimeout(
      fetchImplementation,
      url,
      timeoutMs,
    );
    if (!response.ok) {
      return { models: [], running: false };
    }
    const payload = (await response.json()) as Record<string, unknown>;
    if (spec.kind === "ollama") {
      const rawModels = Array.isArray(payload["models"])
        ? payload["models"]
        : [];
      const models: DiscoveredLocalModelV1[] = [];
      const seen = new Set<string>();
      for (const item of rawModels) {
        if (!item || typeof item !== "object") continue;
        const record = item as Record<string, unknown>;
        const rawName =
          typeof record["name"] === "string"
            ? record["name"].trim()
            : typeof record["model"] === "string"
              ? record["model"].trim()
              : "";
        if (!rawName || !isSafeLocalModelSlug(rawName) || seen.has(rawName)) {
          continue;
        }
        seen.add(rawName);
        const sizeBytes =
          typeof record["size"] === "number" &&
          Number.isFinite(record["size"]) &&
          record["size"] > 0
            ? Math.round(record["size"])
            : undefined;
        const parameterBillions = parseModelParameterBillions(rawName);
        models.push({
          id: rawName,
          label: rawName,
          ...(parameterBillions !== undefined ? { parameterBillions } : {}),
          running: true,
          serverDisplayName: spec.displayName,
          serverId: spec.id,
          ...(sizeBytes !== undefined ? { sizeBytes } : {}),
          source: "server",
          tier: inferLocalModelTier(rawName),
        });
      }
      return { models, running: true };
    }

    // OpenAI-compatible `/v1/models` payload: `{ data: [{ id: "..." }] }` or `{ models: [...] }`
    const rawList = Array.isArray(payload["data"])
      ? payload["data"]
      : Array.isArray(payload["models"])
        ? payload["models"]
        : [];
    const modelIds = rawList
      .map((item) => {
        if (!item || typeof item !== "object") return "";
        const record = item as Record<string, unknown>;
        return typeof record["id"] === "string"
          ? record["id"].trim()
          : typeof record["name"] === "string"
            ? record["name"].trim()
            : "";
      })
      .filter(Boolean);
    if (
      url.port === "8080" &&
      (spec.id === "mlx-lm" || spec.id === "llama-cpp")
    ) {
      const detected = classifyLoopbackPort8080Server({
        modelIds,
        payload,
        serverHeader: response.headers?.get?.("server") ?? null,
      });
      if (detected === "unknown" || detected !== spec.id) {
        return { models: [], running: false };
      }
    }
    const models: DiscoveredLocalModelV1[] = [];
    const seen = new Set<string>();
    for (const item of rawList) {
      if (!item || typeof item !== "object") continue;
      const record = item as Record<string, unknown>;
      const rawId =
        typeof record["id"] === "string"
          ? record["id"].trim()
          : typeof record["name"] === "string"
            ? record["name"].trim()
            : "";
      if (!rawId || !isSafeLocalModelSlug(rawId) || seen.has(rawId)) {
        continue;
      }
      seen.add(rawId);
      const parameterBillions = parseModelParameterBillions(rawId);
      const caps = record["capabilities"];
      const capsList = Array.isArray(caps)
        ? caps.map((c) => String(c).toLowerCase())
        : undefined;
      const supportsTools =
        typeof record["supports_tools"] === "boolean"
          ? record["supports_tools"]
          : capsList
            ? capsList.includes("tools")
            : undefined;
      const supportsThinking = capsList
        ? capsList.includes("thinking")
        : undefined;
      const supportsVision = capsList ? capsList.includes("vision") : undefined;
      models.push({
        id: rawId,
        label: rawId,
        ...(parameterBillions !== undefined ? { parameterBillions } : {}),
        running: true,
        serverDisplayName: spec.displayName,
        serverId: spec.id,
        ...(supportsThinking !== undefined ? { supportsThinking } : {}),
        ...(supportsTools !== undefined ? { supportsTools } : {}),
        ...(supportsVision !== undefined ? { supportsVision } : {}),
        source: "server",
        tier: inferLocalModelTier(rawId),
      });
    }
    return { models, running: true };
  } catch {
    return { models: [], running: false };
  }
}

interface ScannedEntry {
  readonly isDirectory: boolean;
  readonly isFile: boolean;
  readonly relativeSegments: readonly string[];
  readonly sizeBytes?: number;
}

/**
 * Bounded read-only directory walk. Reads only directory entries and file stat
 * sizes (never reads file contents) up to `maxDepth` and `maxEntries`.
 */
function scanDirectoryBounded(
  rootPath: string,
  maxDepth: number,
  maxEntries: number,
): readonly ScannedEntry[] {
  if (!rootPath || !existsSync(rootPath)) return [];
  const results: ScannedEntry[] = [];
  const queue: {
    readonly depth: number;
    readonly fullPath: string;
    readonly segments: readonly string[];
  }[] = [{ depth: 0, fullPath: rootPath, segments: [] }];

  while (queue.length > 0 && results.length < maxEntries) {
    const current = queue.shift()!;
    if (current.depth >= maxDepth) continue;
    let dirents;
    try {
      dirents = readdirSync(current.fullPath, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const dirent of dirents) {
      if (results.length >= maxEntries) break;
      const name = dirent.name;
      if (!name || name.startsWith(".")) continue;
      const childPath = join(current.fullPath, name);
      const segments = [...current.segments, name];
      const nextDepth = current.depth + 1;
      if (dirent.isDirectory()) {
        results.push({
          isDirectory: true,
          isFile: false,
          relativeSegments: segments,
        });
        if (nextDepth < maxDepth) {
          queue.push({
            depth: nextDepth,
            fullPath: childPath,
            segments,
          });
        }
      } else if (dirent.isFile()) {
        let sizeBytes: number | undefined;
        try {
          const st = statSync(childPath);
          if (st.size > 0) sizeBytes = st.size;
        } catch {
          // Ignore stat failures.
        }
        results.push({
          isDirectory: false,
          isFile: true,
          relativeSegments: segments,
          ...(sizeBytes !== undefined ? { sizeBytes } : {}),
        });
      }
    }
  }
  return results;
}

function parseOllamaManifestEntries(
  entries: readonly ScannedEntry[],
): readonly DiscoveredLocalModelV1[] {
  const models: DiscoveredLocalModelV1[] = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    if (!entry.isFile) continue;
    const segs = entry.relativeSegments;
    // Standard layout: <registry>/<namespace>/<model>/<tag>
    // e.g. registry.ollama.ai/library/gemma4/26b -> gemma4:26b
    // or <namespace>/<model>/<tag>
    let modelId: string | undefined;
    if (segs.length >= 4) {
      const namespace = segs[segs.length - 3]!;
      const model = segs[segs.length - 2]!;
      const tag = segs[segs.length - 1]!;
      modelId =
        namespace === "library"
          ? `${model}:${tag}`
          : `${namespace}/${model}:${tag}`;
    } else if (segs.length === 3) {
      const namespace = segs[0]!;
      const model = segs[1]!;
      const tag = segs[2]!;
      modelId =
        namespace === "library"
          ? `${model}:${tag}`
          : `${namespace}/${model}:${tag}`;
    } else if (segs.length === 2) {
      modelId = `${segs[0]!}:${segs[1]!}`;
    }
    if (!modelId || !isSafeLocalModelSlug(modelId) || seen.has(modelId)) {
      continue;
    }
    seen.add(modelId);
    const parameterBillions = parseModelParameterBillions(modelId);
    models.push({
      id: modelId,
      label: modelId,
      ...(parameterBillions !== undefined ? { parameterBillions } : {}),
      running: false,
      serverDisplayName: "Ollama",
      serverId: "ollama",
      source: "disk",
      tier: inferLocalModelTier(modelId),
    });
  }
  return models;
}

function parseGgufAndFolderEntries(
  entries: readonly ScannedEntry[],
  serverId: LocalModelServerId,
  serverDisplayName: string,
): readonly DiscoveredLocalModelV1[] {
  const models: DiscoveredLocalModelV1[] = [];
  const seen = new Set<string>();

  for (const entry of entries) {
    if (!entry.isFile) continue;
    const fileName = entry.relativeSegments.at(-1) ?? "";
    if (!fileName.toLowerCase().endsWith(".gguf")) continue;
    if (/^mmproj/iu.test(fileName)) continue;
    // Skip multi-part shards after shard 1 (e.g. *-00002-of-00003.gguf)
    if (/-0000[2-9]-of-\d{5}\.gguf$/iu.test(fileName)) continue;

    const stem = fileName.slice(0, -".gguf".length);
    const parent =
      entry.relativeSegments.length >= 2
        ? entry.relativeSegments[0]
        : undefined;
    const candidateId =
      parent && !stem.toLowerCase().startsWith(parent.toLowerCase())
        ? `${parent}/${stem}`
        : stem;
    if (
      !candidateId ||
      !isSafeLocalModelSlug(candidateId) ||
      seen.has(candidateId)
    ) {
      continue;
    }
    seen.add(candidateId);
    const parameterBillions = parseModelParameterBillions(candidateId);
    models.push({
      id: candidateId,
      label: stem,
      ...(parameterBillions !== undefined ? { parameterBillions } : {}),
      running: false,
      serverDisplayName,
      serverId,
      ...(entry.sizeBytes !== undefined ? { sizeBytes: entry.sizeBytes } : {}),
      source: "disk",
      tier: inferLocalModelTier(candidateId, stem),
    });
  }

  // Jan also stores models in folders with `model.yml` / `model.json`
  if (serverId === "jan" && models.length === 0) {
    for (const entry of entries) {
      if (
        entry.isDirectory &&
        entry.relativeSegments.length === 1 &&
        isSafeLocalModelSlug(entry.relativeSegments[0]!)
      ) {
        const id = entry.relativeSegments[0]!;
        if (seen.has(id)) continue;
        seen.add(id);
        const parameterBillions = parseModelParameterBillions(id);
        models.push({
          id,
          label: id,
          ...(parameterBillions !== undefined ? { parameterBillions } : {}),
          running: false,
          serverDisplayName,
          serverId,
          source: "disk",
          tier: inferLocalModelTier(id),
        });
      }
    }
  }

  return models;
}

const MLX_MODEL_ID_CUE = /(?:^|[/:_.-])mlx(?:$|[/:_.-])|^mlx-community\//iu;
const MLX_WEIGHT_OR_CONFIG_FILE =
  /^(?:config\.json|model\.safetensors\.index\.json|weights\.npz|.*\.safetensors|.*\.npz)$/iu;

function isMlxModelId(modelId: string): boolean {
  return MLX_MODEL_ID_CUE.test(modelId);
}

function parseHuggingFaceHubFolderName(folder: string): string | undefined {
  if (!folder.startsWith("models--")) return undefined;
  const parts = folder
    .slice("models--".length)
    .split("--")
    .filter((p) => p.length > 0);
  if (parts.length === 0) return undefined;
  return parts.join("/");
}

function parseHuggingFaceHubEntries(
  entries: readonly ScannedEntry[],
): readonly DiscoveredLocalModelV1[] {
  const models: DiscoveredLocalModelV1[] = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    if (!entry.isDirectory || entry.relativeSegments.length !== 1) continue;
    const modelId = parseHuggingFaceHubFolderName(entry.relativeSegments[0]!);
    if (!modelId || !isSafeLocalModelSlug(modelId) || seen.has(modelId)) {
      continue;
    }
    seen.add(modelId);
    const isMlx = isMlxModelId(modelId);
    const parameterBillions = parseModelParameterBillions(modelId);
    models.push({
      id: modelId,
      label: modelId,
      ...(parameterBillions !== undefined ? { parameterBillions } : {}),
      running: false,
      serverDisplayName: isMlx ? "MLX-LM" : "llama.cpp / LocalAI",
      serverId: isMlx ? "mlx-lm" : "llama-cpp",
      source: "disk",
      tier: inferLocalModelTier(modelId),
    });
  }
  return models;
}

function parseMlxDiskEntries(
  entries: readonly ScannedEntry[],
): readonly DiscoveredLocalModelV1[] {
  const models: DiscoveredLocalModelV1[] = [];
  const seen = new Set<string>();

  // 1. Hugging Face hub cache layout (`models--mlx-community--...` or `hub/models--...`)
  for (const entry of entries) {
    if (!entry.isDirectory) continue;
    const segs = entry.relativeSegments;
    const folder =
      segs.length === 1
        ? segs[0]
        : segs.length === 2 && segs[0]?.toLowerCase() === "hub"
          ? segs[1]
          : undefined;
    if (!folder) continue;
    const modelId = parseHuggingFaceHubFolderName(folder);
    if (!modelId || !isSafeLocalModelSlug(modelId) || seen.has(modelId)) {
      continue;
    }
    seen.add(modelId);
    const parameterBillions = parseModelParameterBillions(modelId);
    models.push({
      id: modelId,
      label: modelId,
      ...(parameterBillions !== undefined ? { parameterBillions } : {}),
      running: false,
      serverDisplayName: "MLX-LM",
      serverId: "mlx-lm",
      source: "disk",
      tier: inferLocalModelTier(modelId),
    });
  }

  // 2. Direct MLX model folders (`<org>/<model>/config.json` or `<model>/*.safetensors`)
  const dirSizes = new Map<string, number>();
  const dirHasMarker = new Set<string>();
  for (const entry of entries) {
    if (!entry.isFile) continue;
    const segs = entry.relativeSegments;
    if (segs.length < 2 || segs.length > 3) continue;
    if (
      segs[0]?.toLowerCase() === "hub" ||
      segs[0]?.startsWith("models--") ||
      segs[1]?.startsWith("models--")
    ) {
      continue;
    }
    const fileName = segs.at(-1) ?? "";
    if (!MLX_WEIGHT_OR_CONFIG_FILE.test(fileName)) continue;
    const modelId = segs.length === 3 ? `${segs[0]!}/${segs[1]!}` : segs[0]!;
    if (!isSafeLocalModelSlug(modelId)) continue;
    dirHasMarker.add(modelId);
    if (
      entry.sizeBytes !== undefined &&
      /\.(?:safetensors|npz)$/iu.test(fileName)
    ) {
      dirSizes.set(modelId, (dirSizes.get(modelId) ?? 0) + entry.sizeBytes);
    }
  }

  for (const modelId of dirHasMarker) {
    if (seen.has(modelId)) continue;
    seen.add(modelId);
    const parameterBillions = parseModelParameterBillions(modelId);
    const sizeBytes = dirSizes.get(modelId);
    models.push({
      id: modelId,
      label: modelId,
      ...(parameterBillions !== undefined ? { parameterBillions } : {}),
      running: false,
      serverDisplayName: "MLX-LM",
      serverId: "mlx-lm",
      ...(sizeBytes !== undefined && sizeBytes > 0 ? { sizeBytes } : {}),
      source: "disk",
      tier: inferLocalModelTier(modelId),
    });
  }

  return models;
}

function defaultDiskRoots(
  env: NodeJS.ProcessEnv,
  homeDir: string,
  platform: NodeJS.Platform,
): Record<LocalModelServerId | "huggingface", readonly string[]> {
  const userProfile = (env["USERPROFILE"] ?? homeDir).trim() || homeDir;
  const localAppData = (
    env["LOCALAPPDATA"] ?? join(userProfile, "AppData", "Local")
  ).trim();
  const appData = (
    env["APPDATA"] ?? join(userProfile, "AppData", "Roaming")
  ).trim();
  const ollamaModelsEnv = (env["OLLAMA_MODELS"] ?? "").trim();

  const ollamaRoots: string[] = [];
  if (ollamaModelsEnv) {
    ollamaRoots.push(
      basename(ollamaModelsEnv).toLowerCase() === "manifests"
        ? ollamaModelsEnv
        : join(ollamaModelsEnv, "manifests"),
    );
  }
  ollamaRoots.push(join(userProfile, ".ollama", "models", "manifests"));
  if (homeDir !== userProfile) {
    ollamaRoots.push(join(homeDir, ".ollama", "models", "manifests"));
  }
  if (platform === "win32") {
    ollamaRoots.push("D:\\Ollama\\models\\manifests");
  }

  const lmStudioRoots = [
    join(userProfile, ".lmstudio", "models"),
    join(userProfile, ".cache", "lm-studio", "models"),
    ...(localAppData ? [join(localAppData, "LM Studio", "models")] : []),
  ];

  const janRoots = [
    join(userProfile, "jan", "models"),
    ...(appData ? [join(appData, "Jan", "data", "models")] : []),
  ];

  const hfCacheHome = (env["HF_HOME"] ?? "").trim();
  const hfHubRoots = [
    ...(hfCacheHome ? [join(hfCacheHome, "hub")] : []),
    join(userProfile, ".cache", "huggingface", "hub"),
  ];

  const mlxModelsEnv = (
    env["TEYRIN_MLX_MODELS_DIR"] ??
    env["MLX_MODELS_DIR"] ??
    ""
  ).trim();
  const mlxRoots = [
    ...(mlxModelsEnv ? [mlxModelsEnv] : []),
    join(userProfile, ".cache", "mlx"),
    join(userProfile, ".cache", "mlx-lm"),
  ];

  const dedupe = (paths: readonly string[]) => [
    ...new Set(
      paths.map((p) => p.replace(/[\\/]+$/u, "").replace(/\\/gu, sep)),
    ),
  ];

  return {
    huggingface: dedupe(hfHubRoots),
    jan: dedupe(janRoots),
    "llama-cpp": [],
    "lm-studio": dedupe(lmStudioRoots),
    "mlx-lm": dedupe(mlxRoots),
    ollama: dedupe(ollamaRoots),
  };
}

/**
 * Discovers running local model servers (strictly on loopback `127.0.0.1` /
 * `localhost`) and installed on-disk models across Ollama, MLX-LM, LM Studio,
 * llama.cpp/LocalAI, Jan, Hugging Face Hub cache, and optional validated
 * external-SSD storage roots.
 */
export async function discoverLocalModels(
  options?: DiscoverLocalModelsOptions,
): Promise<LocalModelsDiscoveryResultV1> {
  const env = options?.env ?? process.env;
  const platform = options?.platform ?? process.platform;
  const homeDir = options?.homeDirectory ?? homedir();
  const fetchImplementation = options?.fetchImplementation ?? fetch;
  const probeTimeoutMs = options?.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  const maxDepth = Math.min(
    DEFAULT_MAX_DEPTH,
    Math.max(1, options?.maxDepth ?? DEFAULT_MAX_DEPTH),
  );
  const maxEntriesPerRoot = Math.min(
    DEFAULT_MAX_ENTRIES_PER_ROOT,
    Math.max(1, options?.maxEntriesPerRoot ?? DEFAULT_MAX_ENTRIES_PER_ROOT),
  );
  const scannedAt = (options?.now ? options.now() : new Date()).toISOString();

  const serverSpecs = buildLocalServerSpecs(env);
  const probed = await Promise.all(
    serverSpecs.map(async (spec) => ({
      ...(await probeLocalServer(spec, fetchImplementation, probeTimeoutMs)),
      spec,
    })),
  );

  const baseRoots: Record<
    LocalModelServerId | "huggingface",
    readonly string[]
  > = {
    ...defaultDiskRoots(env, homeDir, platform),
    ...(options?.diskRoots ?? {}),
  };

  const mergeRoots = (
    existing: readonly string[],
    extra: readonly string[],
  ): readonly string[] => [...new Set([...existing, ...extra])];

  let roots = baseRoots;
  if (options?.externalStorageRoot) {
    const validation = validateExternalStoragePath(
      options.externalStorageRoot,
      {
        ...options.externalStorageOptions,
        env,
        platform,
      },
    );
    if (validation.valid) {
      const ext = resolveExternalModelStoragePaths(
        validation.normalizedPath,
        platform,
        {
          ...options.externalStorageOptions,
          env,
        },
      );
      const joinPath = platform === "win32" ? win32.join : posix.join;
      roots = {
        ...baseRoots,
        huggingface: mergeRoots(baseRoots.huggingface, [
          joinPath(ext.mlxCacheDir, "hub"),
          joinPath(ext.modelsDir, "huggingface", "hub"),
        ]),
        "llama-cpp": mergeRoots(baseRoots["llama-cpp"], [ext.modelsDir]),
        "lm-studio": mergeRoots(baseRoots["lm-studio"], [
          joinPath(ext.modelsDir, "lm-studio"),
        ]),
        "mlx-lm": mergeRoots(baseRoots["mlx-lm"], [
          ext.mlxCacheDir,
          joinPath(ext.mlxCacheDir, "hub"),
          joinPath(ext.modelsDir, "mlx"),
        ]),
        ollama: mergeRoots(baseRoots.ollama, [
          joinPath(ext.ollamaModelsDir, "manifests"),
        ]),
      };
    }
  }

  const diskByServer = new Map<LocalModelServerId, DiscoveredLocalModelV1[]>([
    ["ollama", []],
    ["mlx-lm", []],
    ["lm-studio", []],
    ["llama-cpp", []],
    ["jan", []],
  ]);

  for (const root of roots.ollama ?? []) {
    const entries = scanDirectoryBounded(root, maxDepth, maxEntriesPerRoot);
    diskByServer.get("ollama")!.push(...parseOllamaManifestEntries(entries));
  }
  for (const root of roots["mlx-lm"] ?? []) {
    const entries = scanDirectoryBounded(root, maxDepth, maxEntriesPerRoot);
    diskByServer.get("mlx-lm")!.push(...parseMlxDiskEntries(entries));
  }
  for (const root of roots["lm-studio"] ?? []) {
    const entries = scanDirectoryBounded(root, maxDepth, maxEntriesPerRoot);
    diskByServer
      .get("lm-studio")!
      .push(...parseGgufAndFolderEntries(entries, "lm-studio", "LM Studio"));
  }
  for (const root of roots.jan ?? []) {
    const entries = scanDirectoryBounded(root, maxDepth, maxEntriesPerRoot);
    diskByServer
      .get("jan")!
      .push(...parseGgufAndFolderEntries(entries, "jan", "Jan"));
  }
  for (const root of roots["llama-cpp"] ?? []) {
    const entries = scanDirectoryBounded(root, maxDepth, maxEntriesPerRoot);
    diskByServer
      .get("llama-cpp")!
      .push(
        ...parseGgufAndFolderEntries(
          entries,
          "llama-cpp",
          "llama.cpp / LocalAI",
        ),
      );
  }
  for (const root of roots.huggingface ?? []) {
    const entries = scanDirectoryBounded(root, 2, maxEntriesPerRoot);
    for (const model of parseHuggingFaceHubEntries(entries)) {
      diskByServer.get(model.serverId)!.push(model);
    }
  }

  const servers: DiscoveredLocalServerV1[] = [];
  const allModels: DiscoveredLocalModelV1[] = [];
  const diskModels: DiscoveredLocalModelV1[] = [];

  for (const { models: runningModels, running, spec } of probed) {
    const rawDisk = diskByServer.get(spec.id) ?? [];
    const dedupedDisk = new Map<string, DiscoveredLocalModelV1>();
    for (const item of rawDisk) {
      if (!dedupedDisk.has(item.id)) {
        dedupedDisk.set(item.id, item);
      }
    }

    const runningIds = new Set(runningModels.map((m) => m.id));
    const mergedRunning = runningModels.map((m): DiscoveredLocalModelV1 => {
      const diskMatch = dedupedDisk.get(m.id);
      return {
        ...m,
        ...(m.sizeBytes === undefined && diskMatch?.sizeBytes !== undefined
          ? { sizeBytes: diskMatch.sizeBytes }
          : {}),
        source: diskMatch ? "server+disk" : "server",
      };
    });

    servers.push({
      chatCompletionsEndpoint: spec.chatCompletionsEndpoint,
      displayName: spec.displayName,
      id: spec.id,
      models: mergedRunning,
      probeEndpoint: spec.probeEndpoint,
      running,
      startHint: spec.startHint,
    });

    allModels.push(...mergedRunning);

    for (const diskItem of dedupedDisk.values()) {
      const isAlsoRunning = running && runningIds.has(diskItem.id);
      const enriched: DiscoveredLocalModelV1 = {
        ...diskItem,
        running: isAlsoRunning,
        source: isAlsoRunning ? "server+disk" : "disk",
      };
      diskModels.push(enriched);
      if (!isAlsoRunning) {
        allModels.push(enriched);
      }
    }
  }

  return {
    diskModels,
    models: allModels,
    scannedAt,
    servers,
  };
}
