import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, normalize, posix as posixPath } from "node:path";

import {
  assertModelEvent,
  assertModelExecutionPolicyV2,
  assertModelProviderEventV2,
  assertModelRequest,
  type ModelAssistantContentBlock,
  type ModelEvent,
  type ModelExecutionPolicyV2,
  type ModelFinishReason,
  type ModelRequest,
  type ModelUsage,
} from "@teyrin/contracts";

import {
  completionFloor,
  effectiveInvocationLimits,
  estimateRequestTokens,
  estimateTextTokens,
  isNonNegativeSafeInt,
  providerAbortError,
  type ProviderAdapter,
  type ProviderRoute,
} from "./adapter-shared.js";
import { linuxContainmentInvocation } from "./linux-containment.js";
import {
  LOCAL_CLI_PROVIDER_IDS,
  NATIVE_CLI_SESSION_PROTOCOLS,
  OPENCODE_CLI_PROVIDER_ID,
  SAFE_CLI_SESSION_ID_PATTERN,
  buildCliSpawnInvocation,
  buildSafeCliEnv,
  classifyCliErrorMessage,
  createClassifiedCliError,
  createLocalCliAdapter,
  formatModelRequestAsCliPrompt,
  isLocalCliProviderId,
  isNativeCliSessionProviderId,
  isValidLocalCliModelSlug,
  killChildProcessTree,
  nativeSessionProtocolFor,
  resolveCliBinaryOnPath,
  type LocalCliChildProcess,
  type LocalCliProviderId,
  type LocalCliSpawnImplementation,
  type NativeCliSessionProtocolV1,
  type NativeCliSessionProviderIdV1,
} from "./local-cli.js";

export {
  NATIVE_CLI_SESSION_PROTOCOLS,
  OPENCODE_CLI_PROVIDER_ID,
  isNativeCliSessionProviderId,
  nativeSessionProtocolFor,
  type NativeCliSessionProtocolV1,
  type NativeCliSessionProviderIdV1,
};

export const CLAUDE_CLI_CONNECTORS_COMPLIANCE_NOTICE_V1 =
  "Uses your unmodified local Claude Code CLI interactively on this PC with only the connectors you configured in Claude Code. Teyrin never accesses Claude OAuth tokens, never runs Claude CLI unattended or for shared guests, and routes connector permissions through Teyrin's approval cards. Personal local use only.";

export type NativeCliPolicyErrorCodeV1 =
  | "capacity_exceeded"
  | "containment_unavailable"
  | "guest_session_disallowed"
  | "invalid_workspace"
  | "mcp_connectors_disallowed"
  | "unattended_disallowed"
  | "unsupported_provider";

export class NativeCliPolicyError extends Error {
  readonly code: NativeCliPolicyErrorCodeV1;

  constructor(code: NativeCliPolicyErrorCodeV1, message: string) {
    super(message);
    this.name = "NativeCliPolicyError";
    this.code = code;
  }
}

export class NativeCliHandshakeError extends Error {
  readonly providerId: NativeCliSessionProviderIdV1;
  readonly protocol: NativeCliSessionProtocolV1;

  constructor(
    providerId: NativeCliSessionProviderIdV1,
    protocol: NativeCliSessionProtocolV1,
    message: string,
  ) {
    super(message);
    this.name = "NativeCliHandshakeError";
    this.providerId = providerId;
    this.protocol = protocol;
  }
}

export interface NativeCliApprovalRequestV1 {
  readonly command?: string;
  readonly connectorServer?: string;
  readonly connectorTool?: string;
  readonly filePaths?: readonly string[];
  readonly isMcpConnectorTool?: boolean;
  readonly protocol: NativeCliSessionProtocolV1;
  readonly providerId: NativeCliSessionProviderIdV1;
  readonly rawParams: Readonly<Record<string, unknown>>;
  readonly requestId: string;
  readonly summary: string;
  readonly toolName: string;
}

export interface ParsedClaudeMcpToolNameV1 {
  readonly connectorServer: string;
  readonly connectorTool: string;
  readonly isMcpConnectorTool: true;
}

export interface ClaudeCliMcpConnectorInfoV1 {
  readonly name: string;
  readonly status: string;
  readonly transport?: string;
}

export interface ClaudeCliMcpDiscoveryResultV1 {
  readonly cliInstalled: boolean;
  readonly connectors: readonly ClaudeCliMcpConnectorInfoV1[];
  readonly error?: string;
}

export type LocalCliExecFileImplementation = (
  file: string,
  args: readonly string[],
  options: {
    readonly env?: NodeJS.ProcessEnv;
    readonly timeout?: number;
    readonly windowsHide?: boolean;
  },
) => Promise<{ readonly stderr?: string; readonly stdout: string }>;

export interface ListLocalClaudeCliMcpConnectorsOptionsV1 {
  readonly env?: NodeJS.ProcessEnv;
  readonly execFileImplementation?: LocalCliExecFileImplementation;
  readonly fileExists?: (filePath: string) => boolean;
  readonly platform?: NodeJS.Platform;
  readonly resolveCommand?: (command: string) => Promise<string | undefined>;
  readonly spawnImplementation?: LocalCliSpawnImplementation;
  readonly timeoutMs?: number;
}

export interface NativeCliApprovalDecisionV1 {
  readonly approved: boolean;
  readonly reason?: string;
  readonly scope?: "once" | "session";
}

export type NativeCliApprovalCallbackV1 = (
  request: NativeCliApprovalRequestV1,
  signal: AbortSignal,
) => Promise<NativeCliApprovalDecisionV1>;

export interface NativeCliSessionUsageV1 {
  readonly cacheCreationTokens?: number;
  readonly cacheReadTokens?: number;
  readonly completionTokens: number;
  readonly promptTokens: number;
  readonly totalTokens: number;
}

export interface NativeCliToolActivityV1 {
  readonly callId?: string;
  readonly inputSummary?: string;
  readonly status: "completed" | "failed" | "running" | "started";
  readonly title?: string;
  readonly toolName: string;
}

export type NativeCliSessionEventV1 =
  | {
      readonly protocol: NativeCliSessionProtocolV1;
      readonly providerId: NativeCliSessionProviderIdV1;
      readonly sessionId?: string;
      readonly threadId?: string;
      readonly type: "session.ready";
    }
  | {
      readonly delta: string;
      readonly type: "text.delta";
    }
  | {
      readonly delta: string;
      readonly type: "thinking.delta";
    }
  | {
      readonly activity: NativeCliToolActivityV1;
      readonly type: "tool.activity";
    }
  | {
      readonly decision: NativeCliApprovalDecisionV1;
      readonly request: NativeCliApprovalRequestV1;
      readonly type: "approval.resolved";
    }
  | {
      readonly finishReason: ModelFinishReason;
      readonly sessionId?: string;
      readonly text: string;
      readonly thinking?: string;
      readonly threadId?: string;
      readonly type: "turn.completed";
      readonly usage: NativeCliSessionUsageV1;
    }
  | {
      readonly code: string;
      readonly message: string;
      readonly type: "turn.error";
    };

export interface NativeCliTurnInputV1 {
  readonly approvalTimeoutMs?: number;
  readonly guestSession?: boolean;
  readonly onApprovalRequest?: NativeCliApprovalCallbackV1;
  readonly prompt: string;
  readonly scheduled?: boolean;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly unattended?: boolean;
}

export interface NativeCliSessionSnapshotV1 {
  readonly activeTurn: boolean;
  readonly allowMcpConnectors?: boolean;
  readonly closed: boolean;
  readonly createdAt: string;
  readonly lastUsedAt: string;
  readonly model?: string;
  readonly protocol: NativeCliSessionProtocolV1;
  readonly providerId: NativeCliSessionProviderIdV1;
  readonly sessionId?: string;
  readonly threadId?: string;
  readonly turnCount: number;
  readonly workspaceRoot: string;
}

export interface NativeCliSessionAdapterV1 {
  readonly protocol: NativeCliSessionProtocolV1;
  readonly providerId: NativeCliSessionProviderIdV1;
  readonly workspaceRoot: string;
  start(signal?: AbortSignal): Promise<void>;
  sendTurn(input: NativeCliTurnInputV1): AsyncIterable<NativeCliSessionEventV1>;
  interrupt(): Promise<void>;
  close(): Promise<void>;
  getSnapshot(): NativeCliSessionSnapshotV1;
}

export interface NativeCliSessionAdapterOptionsV1 {
  readonly allowMcpConnectors?: boolean;
  readonly allowUnattended?: boolean;
  readonly approvalTimeoutMs?: number;
  readonly blockedLoopbackPorts?: readonly number[];
  readonly defaultOnApprovalRequest?: NativeCliApprovalCallbackV1;
  readonly env?: NodeJS.ProcessEnv;
  readonly fileExists?: (filePath: string) => boolean;
  readonly guestSession?: boolean;
  readonly handshakeTimeoutMs?: number;
  readonly maxBytesPerTurn?: number;
  readonly maxLineBytes?: number;
  readonly model?: string;
  readonly platform?: NodeJS.Platform;
  readonly readOnly?: boolean;
  readonly reasoningEffort?: string;
  readonly resolveCommand?: (command: string) => Promise<string | undefined>;
  readonly resumeSessionId?: string;
  readonly resumeThreadId?: string;
  readonly sandboxMode?: "read-only" | "workspace-write";
  readonly scheduled?: boolean;
  readonly spawnImplementation?: LocalCliSpawnImplementation;
  readonly startupProbeMs?: number;
  readonly turnTimeoutMs?: number;
  readonly unattended?: boolean;
  readonly workspaceRoot: string;
}

export interface NativeCliSessionKeyPartsV1 {
  readonly conversationId: string;
  readonly providerId: NativeCliSessionProviderIdV1;
  readonly workspaceRoot: string;
}

export interface NativeCliActiveSessionViewV1 {
  readonly activeTurn: boolean;
  readonly conversationId: string;
  readonly createdAt: string;
  readonly lastUsedAt: string;
  readonly model?: string;
  readonly protocol: NativeCliSessionProtocolV1;
  readonly providerId: NativeCliSessionProviderIdV1;
  readonly sessionId?: string;
  readonly sessionKey: string;
  readonly threadId?: string;
  readonly turnCount: number;
  readonly workspaceRoot: string;
}

export interface NativeCliSessionPoolOptionsV1 {
  readonly blockedLoopbackPorts?: readonly number[] | (() => readonly number[]);
  readonly idleTtlMs?: number;
  readonly maxConcurrentSessions?: number;
  readonly now?: () => number;
  readonly sweepIntervalMs?: number;
}

export interface NativeCliProviderAdapterOptionsV1 {
  readonly allowMcpConnectors?: boolean;
  readonly allowUnattended?: boolean;
  readonly approvalTimeoutMs?: number;
  readonly blockedLoopbackPorts?: readonly number[];
  readonly conversationId?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly fallbackAdapter?: ProviderAdapter;
  readonly fallbackToOneShot?: boolean;
  readonly fileExists?: (filePath: string) => boolean;
  readonly guestSession?: boolean;
  readonly handshakeTimeoutMs?: number;
  readonly onApprovalRequest?: NativeCliApprovalCallbackV1;
  readonly onNativeEvent?: (event: NativeCliSessionEventV1) => void;
  readonly platform?: NodeJS.Platform;
  readonly policy: ModelExecutionPolicyV2;
  readonly providerId: NativeCliSessionProviderIdV1;
  readonly readOnly?: boolean;
  readonly reasoningEffort?: string;
  readonly resolveCommand?: (command: string) => Promise<string | undefined>;
  readonly resumeSessionId?: string;
  readonly resumeThreadId?: string;
  readonly sandboxMode?: "read-only" | "workspace-write";
  readonly scheduled?: boolean;
  readonly sessionPool?: NativeCliSessionPoolV1;
  readonly spawnImplementation?: LocalCliSpawnImplementation;
  readonly startupProbeMs?: number;
  readonly timeoutMs?: number;
  readonly toolCallNonce?: string;
  readonly unattended?: boolean;
  readonly workspaceRoot: string;
}

const DEFAULT_HANDSHAKE_TIMEOUT_MS = 15_000;
const DEFAULT_TURN_TIMEOUT_MS = 360_000;
const DEFAULT_APPROVAL_TIMEOUT_MS = 120_000;
const DEFAULT_STARTUP_PROBE_MS = 25;
const DEFAULT_MAX_LINE_BYTES = 2 * 1024 * 1024;
const DEFAULT_MAX_BYTES_PER_TURN = 16 * 1024 * 1024;
const DEFAULT_DETECT_TIMEOUT_MS = 5_000;
const DEFAULT_POOL_MAX_CONCURRENT = 8;
const DEFAULT_POOL_IDLE_TTL_MS = 15 * 60 * 1000;
const DEFAULT_MODEL_ALIASES: Readonly<
  Record<NativeCliSessionProviderIdV1, string>
> = {
  "antigravity-cli": "antigravity-cli-default",
  "claude-cli": "claude-cli-default",
  "codex-cli": "codex-cli-default",
  "gemini-cli": "gemini-cli-default",
  "opencode-cli": "opencode-cli-default",
};

const SECRET_ENV_KEY_PATTERN =
  /(?:api_?key|secret|token|password|credential|private_?key|^teyrin_)/iu;

const EXTRA_SAFE_NATIVE_ENV_KEYS = new Set<string>([
  "opencode_config_dir",
  "opencode_data_dir",
]);

const defaultSpawnImplementation: LocalCliSpawnImplementation = (
  command,
  args,
  options,
) =>
  spawn(command, [...args], {
    ...(options.cwd ? { cwd: options.cwd } : {}),
    ...(options.env ? { env: options.env } : {}),
    stdio: options.stdio,
    windowsHide: options.windowsHide,
  });

/**
 * Consumer subscription CLIs (`claude-cli`, `codex-cli`, `antigravity-cli`,
 * `gemini-cli`) are strictly interactive and must never run unattended or on
 * scheduled background tasks.
 */
export function isConsumerSubscriptionCliProvider(
  providerId: NativeCliSessionProviderIdV1,
): boolean {
  return (LOCAL_CLI_PROVIDER_IDS as readonly string[]).includes(providerId);
}

function windowsContainmentErrorMessage(
  providerId?: NativeCliSessionProviderIdV1,
): string {
  const subject = providerId
    ? `External CLI engine "${providerId}"`
    : "External CLI coding engines";
  return `${subject} cannot run on Windows because macOS Seatbelt containment is unavailable and Windows external-engine sandboxing is not yet enabled. Use the Native (Teyrin) engine instead — it works on a fresh Windows install without WSL or extra developer tools.`;
}

/**
 * Enforces fail-closed platform containment for external CLI engines.
 * Windows fails closed unconditionally until a bounded Windows sandbox
 * (isolated WSL worktree with `/mnt/*` unmounted or Windows AppContainer +
 * Job Object) is enabled.
 */
export function assertNativeCliPlatformContainment(
  platform: NodeJS.Platform,
  providerId?: NativeCliSessionProviderIdV1,
): void {
  if (platform === "win32") {
    throw new NativeCliPolicyError(
      "containment_unavailable",
      windowsContainmentErrorMessage(providerId),
    );
  }
}

/**
 * Enforces Teyrin's unattended-execution, shared-guest, platform-containment,
 * and opt-in Claude CLI MCP connector guardrails for native CLI sessions.
 * Consumer subscription CLIs can never run unattended, scheduled, or for
 * shared guest sessions; Claude CLI MCP connectors strictly require an
 * interactive owner session (`unattended !== true`, `scheduled !== true`,
 * `guestSession !== true`).
 */
export function assertNativeCliSessionPolicy(options: {
  readonly allowClaudeMcpConnectors?: boolean | undefined;
  readonly allowMcpConnectors?: boolean | undefined;
  readonly allowUnattended?: boolean | undefined;
  readonly guestSession?: boolean | undefined;
  readonly platform?: NodeJS.Platform | undefined;
  readonly providerId: NativeCliSessionProviderIdV1;
  readonly scheduled?: boolean | undefined;
  readonly unattended?: boolean | undefined;
}): void {
  if (!isNativeCliSessionProviderId(options.providerId)) {
    throw new NativeCliPolicyError(
      "unsupported_provider",
      `Unsupported native CLI session provider: ${String(options.providerId)}`,
    );
  }
  if (options.platform !== undefined) {
    assertNativeCliPlatformContainment(options.platform, options.providerId);
  }
  const mcpConnectorsRequested =
    options.allowClaudeMcpConnectors === true ||
    options.allowMcpConnectors === true;
  if (mcpConnectorsRequested && options.providerId !== "claude-cli") {
    throw new NativeCliPolicyError(
      "mcp_connectors_disallowed",
      `Claude CLI MCP connectors are only supported for "claude-cli", not "${options.providerId}".`,
    );
  }
  if (options.unattended === true || options.scheduled === true) {
    if (isConsumerSubscriptionCliProvider(options.providerId)) {
      throw new NativeCliPolicyError(
        "unattended_disallowed",
        `Consumer subscription CLI "${options.providerId}" cannot run in unattended or scheduled mode.`,
      );
    }
    if (options.allowUnattended !== true) {
      throw new NativeCliPolicyError(
        "unattended_disallowed",
        `Native CLI session "${options.providerId}" requires allowUnattended: true for unattended execution.`,
      );
    }
  }
  if (
    options.guestSession === true &&
    (mcpConnectorsRequested ||
      isConsumerSubscriptionCliProvider(options.providerId))
  ) {
    throw new NativeCliPolicyError(
      "guest_session_disallowed",
      `Consumer subscription CLI "${options.providerId}" and Claude CLI MCP connectors cannot be used in a shared or guest session.`,
    );
  }
}

/**
 * Parses a Claude Code MCP connector tool identifier (`mcp__<server>__<tool>`)
 * into a clean server/tool display label for Teyrin approval cards.
 */
export function parseClaudeMcpToolName(
  toolName: string,
): ParsedClaudeMcpToolNameV1 | undefined {
  if (typeof toolName !== "string") return undefined;
  const trimmed = toolName.trim();
  if (!trimmed.toLowerCase().startsWith("mcp__")) {
    return undefined;
  }
  const rest = trimmed.slice(5);
  const sepIdx = rest.indexOf("__");
  if (sepIdx > 0) {
    const connectorServer = rest.slice(0, sepIdx).trim();
    const connectorTool = rest.slice(sepIdx + 2).trim();
    if (connectorServer.length > 0 && connectorTool.length > 0) {
      return {
        connectorServer,
        connectorTool,
        isMcpConnectorTool: true,
      };
    }
  }
  const fallbackServer = rest.trim();
  if (fallbackServer.length > 0) {
    return {
      connectorServer: fallbackServer,
      connectorTool: trimmed,
      isMcpConnectorTool: true,
    };
  }
  return undefined;
}

function stripAnsiEscapeSequences(value: string): string {
  let out = "";
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code === 0x1b && value[i + 1] === "[") {
      i += 2;
      while (i < value.length) {
        const c = value.charCodeAt(i);
        if ((c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a)) {
          break;
        }
        i += 1;
      }
      continue;
    }
    if (code === 0x1b && value[i + 1] === "]") {
      i += 2;
      while (i < value.length) {
        const c = value.charCodeAt(i);
        if (c === 0x07) break;
        if (c === 0x1b && value[i + 1] === "\\") {
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }
    if (code === 0x1b && value[i + 1] === "(") {
      i += 2;
      continue;
    }
    if (code >= 0x20 || code === 0x09 || code === 0x0a || code === 0x0d) {
      out += value[i]!;
    }
  }
  return out;
}

const IGNORED_MCP_LIST_PREFIXES = new Set<string>([
  "checking",
  "debug",
  "error",
  "hint",
  "http",
  "https",
  "info",
  "note",
  "usage",
  "warning",
  "ws",
  "wss",
  "title",
  "status",
  "detail",
  "instance",
  "type",
  "error_code",
  "error_name",
  "error_category",
  "ray_id",
  "timestamp",
  "code",
  "message",
]);

function isJsonOrSpinnerFragment(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed) return true;
  if (/^[B\s]+$/u.test(trimmed)) return true;
  if (/^[\]{},"]+/u.test(trimmed)) return true;
  if (/^"[A-Za-z0-9_.-]+"\s*:/u.test(trimmed)) return true;
  if (/^(?:—|--|–)\s*HTTP\b/iu.test(trimmed)) return true;
  return false;
}

function sanitiseConnectorDisplayName(rawName: string): string | undefined {
  const withoutQuery = rawName.split(/[?#]/u)[0] ?? "";
  const cleaned = withoutQuery
    .replace(
      /\b(?:bearer|token|api_?key|secret|password|authorization)\b.*$/iu,
      "",
    )
    .replace(/^["'`]+|["'`]+$/gu, "")
    .replace(/\s+/gu, " ")
    .trim()
    .slice(0, 96);
  if (!cleaned) return undefined;
  const lower = cleaned.toLowerCase();
  if (IGNORED_MCP_LIST_PREFIXES.has(lower)) return undefined;
  if (lower.startsWith("no mcp servers")) return undefined;
  if (lower.startsWith("checking mcp server")) return undefined;
  return cleaned;
}

function classifyMcpConnectorTransport(details: string): string | undefined {
  if (/\(\s*sse\s*\)|\/sse\b|\bsse\b/iu.test(details)) {
    return "sse";
  }
  if (
    /\(\s*(?:streamable[- ]?)?http\s*\)|https?:\/\/|\bstreamable[- ]?http\b|\bhttp\b/iu.test(
      details,
    )
  ) {
    return "http";
  }
  if (
    /\(\s*stdio\s*\)|\bstdio\b|(?:^|\s)(?:npx|node|python3?|uvx|uv|docker|deno|bun)\b/iu.test(
      details,
    )
  ) {
    return "stdio";
  }
  return undefined;
}

function classifyMcpConnectorStatus(details: string): string {
  const segments = details.split(/\s+-\s+/u);
  const statusSegment =
    segments.length > 1 ? segments[segments.length - 1]! : details;
  if (
    /needs?\s+auth|auth(?:entication)?\s+required|unauthorized|not\s+authenticated/iu.test(
      statusSegment,
    )
  ) {
    return "needs_auth";
  }
  if (/not\s+configured|unconfigured/iu.test(statusSegment)) {
    return "not_configured";
  }
  if (
    /failed|unable\s+to\s+connect|timed?\s*out|\berror\b|✗|✘|×/iu.test(
      statusSegment,
    )
  ) {
    return "failed";
  }
  if (
    /disconnected|not\s+connected|disabled|stopped|offline/iu.test(
      statusSegment,
    )
  ) {
    return "disconnected";
  }
  if (/\bconnected\b|✓|✔/iu.test(statusSegment)) {
    return "connected";
  }
  return "configured";
}

/**
 * Parses `claude mcp list` stdout into strictly safe metadata only
 * (`name`, `status`, optional `transport`), stripping any URLs, query strings,
 * tokens, headers, or authentication arguments.
 */
export function parseClaudeMcpListOutput(
  stdout: string,
): readonly ClaudeCliMcpConnectorInfoV1[] {
  if (typeof stdout !== "string" || stdout.trim().length === 0) {
    return [];
  }
  // Normalise CRLF, then resolve carriage-return spinner overwrites per line.
  const clean = stripAnsiEscapeSequences(stdout)
    .replace(/\r\n/gu, "\n")
    .split("\n")
    .map((line) => {
      const crParts = line.split("\r").filter((part) => part.trim().length > 0);
      return crParts.length > 0 ? crParts[crParts.length - 1]! : "";
    });

  // Join wrapped continuation lines onto their owning connector entry while
  // ignoring JSON error bodies and spinner artefacts.
  const logicalLines: string[] = [];
  let skippingJsonError = false;
  for (const rawLine of clean) {
    const trimmed = rawLine.trim();
    if (!trimmed) {
      skippingJsonError = false;
      continue;
    }
    if (
      /^checking\s+mcp\s+server/iu.test(trimmed) ||
      /^no\s+mcp\s+servers\s+configured/iu.test(trimmed)
    ) {
      skippingJsonError = false;
      continue;
    }
    if (skippingJsonError) {
      if (
        /^[a-zA-Z0-9._-]+(?:\s+[a-zA-Z0-9._()/-]+)*:/u.test(trimmed) &&
        !/^"[A-Za-z0-9_.-]+":/u.test(trimmed) &&
        !/^https?:/iu.test(trimmed)
      ) {
        skippingJsonError = false;
      } else {
        continue;
      }
    }
    if (isJsonOrSpinnerFragment(trimmed)) {
      if (trimmed.includes("{") || /^—\s*HTTP\b/iu.test(trimmed)) {
        skippingJsonError = true;
      }
      continue;
    }
    const prev = logicalLines.at(-1);
    const isContinuation =
      prev !== undefined &&
      (prev.endsWith(":") ||
        /^(?:https?:\/\/|\(HTTP\)|\(SSE\)|\(stdio\)|—|–|-|\||!|✘|✗|✔|✓)/iu.test(
          trimmed,
        ));
    if (
      isContinuation &&
      !/^claude\.ai\s+/iu.test(trimmed) &&
      !/^plugin:/iu.test(trimmed)
    ) {
      logicalLines[logicalLines.length - 1] = `${prev} ${trimmed}`;
      continue;
    }
    logicalLines.push(trimmed);
  }

  const seen = new Set<string>();
  const connectors: ClaudeCliMcpConnectorInfoV1[] = [];
  for (const line of logicalLines) {
    if (connectors.length >= 64) break;
    const sepMatch = /^(.+?):\s+(.*)$/u.exec(line);
    const colonIdx = sepMatch ? -1 : line.indexOf(":");
    if (!sepMatch && colonIdx <= 0) continue;
    const rawName = (sepMatch ? sepMatch[1]! : line.slice(0, colonIdx)).trim();
    const rest = (sepMatch ? sepMatch[2]! : line.slice(colonIdx + 1)).trim();
    if (!rest) continue;
    const name = sanitiseConnectorDisplayName(rawName);
    if (!name) continue;
    const dedupKey = name.toLowerCase();
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);
    const transport = classifyMcpConnectorTransport(rest);
    const status = classifyMcpConnectorStatus(rest);
    connectors.push({
      name,
      status,
      ...(transport ? { transport } : {}),
    });
  }
  return connectors;
}

/**
 * Read-only discovery helper that runs unmodified `claude mcp list` with a
 * bounded timeout and scrubbed environment (never reading `~/.claude` or any
 * credential files) and returns only safe connector metadata.
 */
const DEFAULT_MCP_LIST_TIMEOUT_MS = 25_000;

export async function listLocalClaudeCliMcpConnectors(
  options?: ListLocalClaudeCliMcpConnectorsOptionsV1,
): Promise<ClaudeCliMcpDiscoveryResultV1> {
  const platform = options?.platform ?? process.platform;
  const timeoutMs = Math.min(
    Math.max(100, options?.timeoutMs ?? DEFAULT_MCP_LIST_TIMEOUT_MS),
    30_000,
  );
  const safeEnv = buildNativeCliSessionEnv(options?.env, platform);

  if (options?.execFileImplementation) {
    const binary = options.resolveCommand
      ? await options.resolveCommand("claude")
      : "claude";
    if (!binary) {
      return { cliInstalled: false, connectors: [] };
    }
    try {
      const result = await options.execFileImplementation(
        binary,
        ["mcp", "list"],
        {
          env: safeEnv,
          timeout: timeoutMs,
          windowsHide: true,
        },
      );
      return {
        cliInstalled: true,
        connectors: parseClaudeMcpListOutput(result.stdout ?? ""),
      };
    } catch (error) {
      const errCode =
        isPlainRecord(error) && typeof error["code"] === "string"
          ? error["code"]
          : "";
      if (errCode === "ENOENT") {
        return { cliInstalled: false, connectors: [] };
      }
      const killed = isPlainRecord(error) && error["killed"] === true;
      return {
        cliInstalled: true,
        connectors: [],
        error: killed
          ? "Timed out listing Claude CLI MCP connectors."
          : "Could not list Claude CLI MCP connectors.",
      };
    }
  }

  const spawnImplementation =
    options?.spawnImplementation ?? defaultSpawnImplementation;
  const useSystemTaskkill = options?.spawnImplementation === undefined;
  const fileExists =
    options?.fileExists ??
    (options?.spawnImplementation ? defaultMissingFile : existsSync);

  const binary = await resolveNativeCliBinary("claude", {
    ...(options?.env ? { env: options.env } : {}),
    fileExists,
    platform,
    ...(options?.resolveCommand
      ? { resolveCommand: options.resolveCommand }
      : {}),
    spawnImplementation,
    useSystemTaskkill,
  });
  if (!binary) {
    return { cliInstalled: false, connectors: [] };
  }

  const invocation = buildCliSpawnInvocation(binary, ["mcp", "list"], platform);
  return new Promise<ClaudeCliMcpDiscoveryResultV1>((resolve) => {
    let stdout = "";
    let settled = false;
    let timedOut = false;
    let child: LocalCliChildProcess;
    try {
      child = spawnImplementation(invocation.command, invocation.args, {
        env: safeEnv,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch {
      resolve({
        cliInstalled: true,
        connectors: [],
        error: "Could not launch Claude CLI to list MCP connectors.",
      });
      return;
    }

    const finish = (result: ClaudeCliMcpDiscoveryResultV1) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killChildProcessTree(child, platform, useSystemTaskkill);
      finish({
        cliInstalled: true,
        connectors: [],
        error: "Timed out listing Claude CLI MCP connectors.",
      });
    }, timeoutMs);

    child.stdin?.on("error", () => undefined);
    child.stdin?.end();
    child.stdout?.on("data", (chunk: Buffer | string) => {
      if (stdout.length < 65_536) {
        stdout += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      }
    });
    child.stderr?.on("data", () => undefined);
    child.on("error", (error) => {
      const code =
        isPlainRecord(error) && typeof error["code"] === "string"
          ? error["code"]
          : "";
      if (code === "ENOENT") {
        finish({ cliInstalled: false, connectors: [] });
        return;
      }
      finish({
        cliInstalled: true,
        connectors: [],
        error: "Could not list Claude CLI MCP connectors.",
      });
    });
    child.on("close", (code) => {
      if (timedOut) return;
      if (code !== 0) {
        finish({
          cliInstalled: true,
          connectors: [],
          error: "Could not list Claude CLI MCP connectors.",
        });
        return;
      }
      finish({
        cliInstalled: true,
        connectors: parseClaudeMcpListOutput(stdout),
      });
    });
  });
}

/**
 * Validates and normalises the outer workspace boundary (`cwd`) for a native
 * interactive CLI session. Rejects relative paths, NUL/control characters, and
 * (for live filesystem spawns) missing or non-directory paths.
 */
export function validateNativeCliWorkspaceRoot(
  workspaceRoot: string,
  options?: {
    readonly checkDirectoryExists?: boolean;
    readonly fileExists?: (filePath: string) => boolean;
  },
): string {
  if (typeof workspaceRoot !== "string") {
    throw new NativeCliPolicyError(
      "invalid_workspace",
      "Native CLI session requires a valid absolute workspaceRoot path.",
    );
  }
  const trimmed = workspaceRoot.trim();
  if (
    trimmed.length === 0 ||
    trimmed.includes("\0") ||
    /[\r\n]/u.test(trimmed)
  ) {
    throw new NativeCliPolicyError(
      "invalid_workspace",
      "Native CLI session workspaceRoot must be a clean absolute path.",
    );
  }
  const looksPosixAbsolute = trimmed.startsWith("/");
  const looksWindowsAbsolute = /^[a-zA-Z]:[\\/]/u.test(trimmed);
  if (!isAbsolute(trimmed) && !looksPosixAbsolute && !looksWindowsAbsolute) {
    throw new NativeCliPolicyError(
      "invalid_workspace",
      "Native CLI session workspaceRoot must be an absolute path.",
    );
  }
  const normalised = looksWindowsAbsolute
    ? trimmed.replace(/\//gu, "\\")
    : looksPosixAbsolute && process.platform === "win32"
      ? trimmed.replace(/\/+/gu, "/")
      : normalize(trimmed);

  if (options?.fileExists) {
    if (!options.fileExists(normalised)) {
      throw new NativeCliPolicyError(
        "invalid_workspace",
        "Native CLI session workspaceRoot does not exist.",
      );
    }
  } else if (options?.checkDirectoryExists) {
    let isDir: boolean;
    try {
      isDir = existsSync(normalised) && statSync(normalised).isDirectory();
    } catch {
      isDir = false;
    }
    if (!isDir) {
      throw new NativeCliPolicyError(
        "invalid_workspace",
        "Native CLI session workspaceRoot must be an existing directory.",
      );
    }
  }

  return normalised;
}

/**
 * Builds a scrubbed subprocess environment for native interactive CLI sessions.
 * Starts from Teyrin's strict allowlist (`buildSafeCliEnv`) and guarantees no
 * Teyrin-owned API keys, OAuth tokens, or unrelated secrets can leak into the
 * child process.
 */
export function buildNativeCliSessionEnv(
  sourceEnv: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  const safe = buildSafeCliEnv(sourceEnv, platform);
  for (const [key, value] of Object.entries(sourceEnv)) {
    if (value === undefined) continue;
    const lower = key.toLowerCase();
    if (
      EXTRA_SAFE_NATIVE_ENV_KEYS.has(lower) &&
      !SECRET_ENV_KEY_PATTERN.test(key)
    ) {
      safe[key] = value;
    }
  }
  for (const key of Object.keys(safe)) {
    if (SECRET_ENV_KEY_PATTERN.test(key)) {
      delete safe[key];
    }
  }
  return safe;
}

/**
 * Fail-closed wrapper around the caller's inline approval callback.
 * Defaults to DENY if no callback is provided, if the callback throws/rejects,
 * or if the turn signal aborts or the approval times out.
 */
export async function evaluateNativeCliApproval(
  request: NativeCliApprovalRequestV1,
  callback: NativeCliApprovalCallbackV1 | undefined,
  parentSignal?: AbortSignal,
  timeoutMs: number = DEFAULT_APPROVAL_TIMEOUT_MS,
): Promise<NativeCliApprovalDecisionV1> {
  if (!callback) {
    return {
      approved: false,
      reason: "No approval callback registered; denied by default.",
    };
  }
  if (parentSignal?.aborted) {
    return {
      approved: false,
      reason: "Approval cancelled because turn was aborted.",
    };
  }

  const controller = new AbortController();
  let timedOut = false;
  const effectiveTimeoutMs =
    Number.isSafeInteger(timeoutMs) && timeoutMs > 0
      ? timeoutMs
      : DEFAULT_APPROVAL_TIMEOUT_MS;

  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error("Approval request timed out."));
  }, effectiveTimeoutMs);

  const onParentAbort = () => {
    controller.abort(
      parentSignal?.reason ?? new Error("Turn aborted during approval."),
    );
  };
  parentSignal?.addEventListener("abort", onParentAbort, { once: true });

  try {
    const result = await new Promise<NativeCliApprovalDecisionV1>((resolve) => {
      let settled = false;
      const finish = (decision: NativeCliApprovalDecisionV1) => {
        if (settled) return;
        settled = true;
        resolve(decision);
      };
      const onLocalAbort = () => {
        finish({
          approved: false,
          reason: timedOut
            ? "Approval request timed out; denied by default."
            : "Approval request cancelled; denied by default.",
        });
      };
      controller.signal.addEventListener("abort", onLocalAbort, { once: true });
      Promise.resolve()
        .then(() => callback(request, controller.signal))
        .then(
          (decision) => {
            if (decision && decision.approved === true) {
              finish({
                approved: true,
                ...(decision.scope ? { scope: decision.scope } : {}),
                ...(decision.reason ? { reason: decision.reason } : {}),
              });
            } else {
              finish({
                approved: false,
                ...(decision?.scope ? { scope: decision.scope } : {}),
                reason: decision?.reason ?? "Denied by approval policy.",
              });
            }
          },
          () => {
            finish({
              approved: false,
              reason: "Approval callback failed; denied by default.",
            });
          },
        );
    });
    return result;
  } finally {
    clearTimeout(timer);
    parentSignal?.removeEventListener("abort", onParentAbort);
  }
}

export function nativeCliSessionKey(parts: NativeCliSessionKeyPartsV1): string {
  const conv = parts.conversationId.trim();
  const root = parts.workspaceRoot.trim();
  return `${parts.providerId}::${conv}::${root}`;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function resolveExplicitModel(
  providerId: NativeCliSessionProviderIdV1,
  model?: string,
): string | undefined {
  if (!model) return undefined;
  if (model === "default" || model === DEFAULT_MODEL_ALIASES[providerId]) {
    return undefined;
  }
  return isValidLocalCliModelSlug(model) ? model : undefined;
}

function validateSafeSessionId(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return SAFE_CLI_SESSION_ID_PATTERN.test(trimmed) ? trimmed : undefined;
}

interface MutableUsage {
  cacheCreationTokens?: number;
  cacheReadTokens?: number;
  completionTokens?: number;
  promptTokens?: number;
}

function mergeNativeUsage(target: MutableUsage, raw: unknown): void {
  if (!isPlainRecord(raw)) return;
  const input =
    raw["input_tokens"] ??
    raw["prompt_tokens"] ??
    raw["inputTokens"] ??
    raw["promptTokens"];
  const output =
    raw["output_tokens"] ??
    raw["completion_tokens"] ??
    raw["outputTokens"] ??
    raw["completionTokens"];
  const cacheRead =
    raw["cache_read_input_tokens"] ??
    raw["cached_input_tokens"] ??
    raw["cachedInputTokens"] ??
    raw["cache_read_tokens"] ??
    raw["cacheReadTokens"] ??
    raw["cached_tokens"];
  const cacheCreate =
    raw["cache_creation_input_tokens"] ??
    raw["cacheCreationInputTokens"] ??
    raw["cache_creation_tokens"] ??
    raw["cacheCreationTokens"];
  if (isNonNegativeSafeInt(input)) target.promptTokens = input;
  if (isNonNegativeSafeInt(output)) target.completionTokens = output;
  if (isNonNegativeSafeInt(cacheRead)) target.cacheReadTokens = cacheRead;
  if (isNonNegativeSafeInt(cacheCreate)) {
    target.cacheCreationTokens = cacheCreate;
  }
}

function buildFinalUsage(
  raw: MutableUsage,
  promptText: string,
  emittedText: string,
  addCacheToPrompt: boolean,
): NativeCliSessionUsageV1 {
  const basePrompt = raw.promptTokens ?? estimateTextTokens(promptText);
  const promptTokens =
    addCacheToPrompt && raw.promptTokens !== undefined
      ? raw.promptTokens +
        (raw.cacheReadTokens ?? 0) +
        (raw.cacheCreationTokens ?? 0)
      : basePrompt;
  const completionTokens = Math.max(
    raw.completionTokens ?? estimateTextTokens(emittedText),
    1,
  );
  return {
    ...(raw.cacheCreationTokens !== undefined
      ? { cacheCreationTokens: raw.cacheCreationTokens }
      : {}),
    ...(raw.cacheReadTokens !== undefined
      ? { cacheReadTokens: raw.cacheReadTokens }
      : {}),
    completionTokens,
    promptTokens,
    totalTokens: promptTokens + completionTokens,
  };
}

function unseenSuffix(fullText: string, alreadyEmitted: string): string {
  if (!fullText) return "";
  if (alreadyEmitted.length === 0) return fullText;
  if (fullText.startsWith(alreadyEmitted)) {
    return fullText.slice(alreadyEmitted.length);
  }
  return "";
}

function extractCommandFromObject(
  obj: Record<string, unknown>,
): string | undefined {
  const direct = obj["command"] ?? obj["cmd"];
  if (typeof direct === "string" && direct.trim().length > 0) {
    return direct.trim();
  }
  if (Array.isArray(direct)) {
    const parts = direct.filter(
      (part): part is string => typeof part === "string" && part.length > 0,
    );
    if (parts.length > 0) return parts.join(" ");
  }
  if (typeof obj["parsedCmd"] === "string" && obj["parsedCmd"].trim()) {
    return obj["parsedCmd"].trim();
  }
  return undefined;
}

function extractFilePathsFromObject(
  obj: Record<string, unknown>,
): readonly string[] | undefined {
  const collected: string[] = [];
  const pushIfString = (val: unknown) => {
    if (typeof val === "string" && val.trim().length > 0) {
      const trimmed = val.trim();
      if (!collected.includes(trimmed)) collected.push(trimmed);
    }
  };
  pushIfString(obj["file_path"]);
  pushIfString(obj["filePath"]);
  pushIfString(obj["path"]);
  for (const key of ["file_paths", "filePaths", "paths", "files"]) {
    const arr = obj[key];
    if (Array.isArray(arr)) {
      for (const item of arr) {
        if (typeof item === "string") {
          pushIfString(item);
        } else if (isPlainRecord(item)) {
          pushIfString(item["path"] ?? item["filePath"] ?? item["file_path"]);
        }
      }
    }
  }
  const locations = obj["locations"];
  if (Array.isArray(locations)) {
    for (const loc of locations) {
      if (isPlainRecord(loc)) {
        pushIfString(loc["path"] ?? loc["uri"]);
      }
    }
  }
  const changes = obj["changes"];
  if (isPlainRecord(changes)) {
    for (const fileKey of Object.keys(changes)) {
      pushIfString(fileKey);
    }
  } else if (Array.isArray(changes)) {
    for (const item of changes) {
      if (isPlainRecord(item)) {
        pushIfString(item["path"] ?? item["filePath"]);
      }
    }
  }
  return collected.length > 0 ? collected : undefined;
}

function sanitiseRawParams(raw: unknown): Readonly<Record<string, unknown>> {
  if (!isPlainRecord(raw)) return {};
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (SECRET_ENV_KEY_PATTERN.test(key)) continue;
    result[key] = value;
  }
  return result;
}

class AsyncEventChannel<T> {
  readonly #items: (
    | { readonly kind: "item"; readonly value: T }
    | { readonly kind: "end" }
    | { readonly kind: "error"; readonly error: Error }
  )[] = [];
  readonly #waiters: ((
    entry:
      | { readonly kind: "item"; readonly value: T }
      | { readonly kind: "end" }
      | { readonly kind: "error"; readonly error: Error },
  ) => void)[] = [];
  #closed = false;

  push(value: T): void {
    if (this.#closed) return;
    const entry = { kind: "item" as const, value };
    const waiter = this.#waiters.shift();
    if (waiter) {
      waiter(entry);
      return;
    }
    this.#items.push(entry);
  }

  end(): void {
    if (this.#closed) return;
    this.#closed = true;
    const entry = { kind: "end" as const };
    while (this.#waiters.length > 0) {
      this.#waiters.shift()?.(entry);
    }
    this.#items.push(entry);
  }

  fail(error: Error): void {
    if (this.#closed) return;
    this.#closed = true;
    const entry = { error, kind: "error" as const };
    while (this.#waiters.length > 0) {
      this.#waiters.shift()?.(entry);
    }
    this.#items.push(entry);
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<T> {
    while (true) {
      const entry =
        this.#items.shift() ??
        (await new Promise<
          | { readonly kind: "item"; readonly value: T }
          | { readonly kind: "end" }
          | { readonly kind: "error"; readonly error: Error }
        >((resolve) => {
          this.#waiters.push(resolve);
        }));
      if (entry.kind === "end") return;
      if (entry.kind === "error") throw entry.error;
      yield entry.value;
    }
  }
}

interface NdjsonTransportCallbacks {
  onClose?: (code: number | null, signal: NodeJS.Signals | null) => void;
  onError?: (error: Error) => void;
  onLine?: (line: string) => void;
}

class NdjsonProcessTransport {
  readonly #child: LocalCliChildProcess;
  readonly #maxLineBytes: number;
  readonly #platform: NodeJS.Platform;
  readonly #useSystemTaskkill: boolean;
  #callbacks: NdjsonTransportCallbacks = {};
  #closed = false;
  #exitCode: number | null = null;
  #lineBuffer = "";
  #stderrText = "";

  constructor(
    child: LocalCliChildProcess,
    options: {
      readonly maxLineBytes: number;
      readonly platform: NodeJS.Platform;
      readonly useSystemTaskkill: boolean;
    },
  ) {
    this.#child = child;
    this.#maxLineBytes = options.maxLineBytes;
    this.#platform = options.platform;
    this.#useSystemTaskkill = options.useSystemTaskkill;

    child.stdin?.on("error", () => undefined);
    child.stderr?.on("data", (chunk: Buffer | string) => {
      if (this.#stderrText.length < 8_192) {
        this.#stderrText +=
          typeof chunk === "string" ? chunk : chunk.toString("utf8");
      }
    });
    child.stdout?.on("data", (chunk: Buffer | string) => {
      const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      this.#lineBuffer += text;
      const lines = this.#lineBuffer.split("\n");
      this.#lineBuffer = lines.pop() ?? "";
      if (Buffer.byteLength(this.#lineBuffer, "utf8") > this.#maxLineBytes) {
        this.terminate();
        this.#callbacks.onError?.(
          new Error("Native CLI stream exceeded maximum line size."),
        );
        return;
      }
      for (const rawLine of lines) {
        const cleaned = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
        if (Buffer.byteLength(cleaned, "utf8") > this.#maxLineBytes) {
          this.terminate();
          this.#callbacks.onError?.(
            new Error("Native CLI stream exceeded maximum line size."),
          );
          return;
        }
        if (cleaned.length > 0) {
          this.#callbacks.onLine?.(cleaned);
        }
      }
    });
    child.on("error", (error) => {
      this.#closed = true;
      this.#callbacks.onError?.(error);
    });
    child.on("close", (code, signal) => {
      this.#closed = true;
      this.#exitCode = code;
      if (this.#lineBuffer.length > 0) {
        const trailing = this.#lineBuffer.endsWith("\r")
          ? this.#lineBuffer.slice(0, -1)
          : this.#lineBuffer;
        this.#lineBuffer = "";
        if (trailing.length > 0) {
          this.#callbacks.onLine?.(trailing);
        }
      }
      this.#callbacks.onClose?.(code, signal);
    });
  }

  get closed(): boolean {
    return this.#closed;
  }

  get exitCode(): number | null {
    return this.#exitCode;
  }

  get stderrText(): string {
    return this.#stderrText;
  }

  setCallbacks(callbacks: NdjsonTransportCallbacks): void {
    this.#callbacks = callbacks;
  }

  sendJson(payload: unknown): boolean {
    if (this.#closed || !this.#child.stdin) return false;
    try {
      this.#child.stdin.write(`${JSON.stringify(payload)}\n`, "utf8");
      return true;
    } catch {
      return false;
    }
  }

  terminate(): void {
    if (this.#closed) return;
    this.#closed = true;
    try {
      this.#child.stdin?.end();
    } catch {
      // Ignore if already ended.
    }
    killChildProcessTree(this.#child, this.#platform, this.#useSystemTaskkill);
  }
}

interface PendingRpcRequest {
  readonly reject: (error: Error) => void;
  readonly resolve: (result: unknown) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

type JsonRpcId = number | string;

class JsonRpcStdioTransport {
  readonly #transport: NdjsonProcessTransport;
  readonly #pending = new Map<string, PendingRpcRequest>();
  #nextId = 1;
  #notificationHandler?: (
    method: string,
    params: Record<string, unknown>,
  ) => void;
  #serverRequestHandler?: (
    id: JsonRpcId,
    method: string,
    params: Record<string, unknown>,
  ) => Promise<unknown>;
  #closeHandler?: (code: number | null) => void;

  constructor(transport: NdjsonProcessTransport) {
    this.#transport = transport;
    this.#transport.setCallbacks({
      onClose: (code) => {
        const detail = this.#transport.stderrText.trim();
        const classified = detail
          ? classifyCliErrorMessage(detail)
          : "Provider request failed: unavailable.";
        const error = createClassifiedCliError(
          classified === "Provider emitted an in-stream error."
            ? "Provider request failed: unavailable."
            : classified,
        );
        this.#rejectAllPending(error);
        this.#closeHandler?.(code);
      },
      onError: (error) => {
        this.#rejectAllPending(error);
        this.#closeHandler?.(-1);
      },
      onLine: (line) => {
        this.#handleLine(line);
      },
    });
  }

  get closed(): boolean {
    return this.#transport.closed;
  }

  get stderrText(): string {
    return this.#transport.stderrText;
  }

  setHandlers(handlers: {
    readonly onClose?: (code: number | null) => void;
    readonly onNotification?: (
      method: string,
      params: Record<string, unknown>,
    ) => void;
    readonly onServerRequest?: (
      id: JsonRpcId,
      method: string,
      params: Record<string, unknown>,
    ) => Promise<unknown>;
  }): void {
    this.#closeHandler = handlers.onClose;
    this.#notificationHandler = handlers.onNotification;
    this.#serverRequestHandler = handlers.onServerRequest;
  }

  notify(method: string, params?: Record<string, unknown>): boolean {
    return this.#transport.sendJson({
      jsonrpc: "2.0",
      method,
      ...(params !== undefined ? { params } : {}),
    });
  }

  request(
    method: string,
    params: Record<string, unknown> | undefined,
    options?: {
      readonly signal?: AbortSignal;
      readonly timeoutMs?: number;
    },
  ): Promise<unknown> {
    if (this.#transport.closed) {
      return Promise.reject(
        createClassifiedCliError("Provider request failed: unavailable."),
      );
    }
    if (options?.signal?.aborted) {
      return Promise.reject(providerAbortError(options.signal));
    }

    const id = this.#nextId;
    this.#nextId += 1;
    const key = String(id);
    const timeoutMs = options?.timeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS;

    return new Promise<unknown>((resolve, reject) => {
      const cleanup = () => {
        options?.signal?.removeEventListener("abort", onAbort);
      };
      const onAbort = () => {
        const pending = this.#pending.get(key);
        if (!pending) return;
        this.#pending.delete(key);
        clearTimeout(pending.timer);
        cleanup();
        reject(providerAbortError(options!.signal!));
      };
      const timer = setTimeout(() => {
        const pending = this.#pending.get(key);
        if (!pending) return;
        this.#pending.delete(key);
        cleanup();
        reject(createClassifiedCliError("Provider request timed out."));
      }, timeoutMs);

      options?.signal?.addEventListener("abort", onAbort, { once: true });
      this.#pending.set(key, {
        reject: (err) => {
          cleanup();
          reject(err);
        },
        resolve: (val) => {
          cleanup();
          resolve(val);
        },
        timer,
      });

      const sent = this.#transport.sendJson({
        id,
        jsonrpc: "2.0",
        method,
        ...(params !== undefined ? { params } : {}),
      });
      if (!sent) {
        const pending = this.#pending.get(key);
        if (pending) {
          this.#pending.delete(key);
          clearTimeout(pending.timer);
          cleanup();
        }
        reject(
          createClassifiedCliError("Provider request failed: unavailable."),
        );
      }
    });
  }

  terminate(): void {
    this.#transport.terminate();
    this.#rejectAllPending(new Error("Native CLI session closed."));
  }

  #rejectAllPending(error: Error): void {
    for (const [key, pending] of this.#pending.entries()) {
      this.#pending.delete(key);
      clearTimeout(pending.timer);
      pending.reject(error);
    }
  }

  #handleLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed) as unknown;
    } catch {
      return;
    }
    if (!isPlainRecord(parsed)) return;

    const hasId =
      typeof parsed["id"] === "number" || typeof parsed["id"] === "string";
    const hasMethod = typeof parsed["method"] === "string";

    // Server-initiated JSON-RPC request (expects a response from client).
    if (hasId && hasMethod) {
      const id = parsed["id"] as JsonRpcId;
      const method = parsed["method"] as string;
      const params = isPlainRecord(parsed["params"]) ? parsed["params"] : {};
      void this.#dispatchServerRequest(id, method, params);
      return;
    }

    // Response to a client-initiated JSON-RPC request.
    if (hasId && !hasMethod) {
      const key = String(parsed["id"]);
      const pending = this.#pending.get(key);
      if (!pending) return;
      this.#pending.delete(key);
      clearTimeout(pending.timer);
      if (parsed["error"] !== undefined) {
        const errObj = parsed["error"];
        const rawMsg =
          isPlainRecord(errObj) && typeof errObj["message"] === "string"
            ? errObj["message"]
            : "JSON-RPC error";
        const classified = classifyCliErrorMessage(rawMsg);
        pending.reject(
          createClassifiedCliError(
            classified === "Provider emitted an in-stream error."
              ? rawMsg
              : classified,
          ),
        );
        return;
      }
      pending.resolve(parsed["result"]);
      return;
    }

    // Server-initiated notification.
    if (hasMethod) {
      const method = parsed["method"] as string;
      const params = isPlainRecord(parsed["params"]) ? parsed["params"] : {};
      this.#notificationHandler?.(method, params);
    }
  }

  async #dispatchServerRequest(
    id: JsonRpcId,
    method: string,
    params: Record<string, unknown>,
  ): Promise<void> {
    if (!this.#serverRequestHandler) {
      this.#transport.sendJson({
        error: {
          code: -32601,
          message: `Unhandled server request: ${method}`,
        },
        id,
        jsonrpc: "2.0",
      });
      return;
    }
    try {
      const result = await this.#serverRequestHandler(id, method, params);
      this.#transport.sendJson({
        id,
        jsonrpc: "2.0",
        result,
      });
    } catch (error) {
      this.#transport.sendJson({
        error: {
          code: -32000,
          message:
            error instanceof Error
              ? error.message
              : "Server request handler failed.",
        },
        id,
        jsonrpc: "2.0",
      });
    }
  }
}

async function resolveNativeCliBinary(
  command: string,
  options: {
    readonly env?: NodeJS.ProcessEnv;
    readonly fileExists: (filePath: string) => boolean;
    readonly platform: NodeJS.Platform;
    readonly resolveCommand?: (cmd: string) => Promise<string | undefined>;
    readonly spawnImplementation: LocalCliSpawnImplementation;
    readonly useSystemTaskkill: boolean;
  },
): Promise<string | undefined> {
  if (options.resolveCommand) {
    return options.resolveCommand(command);
  }
  if (!options.useSystemTaskkill && options.fileExists === defaultMissingFile) {
    return command;
  }
  return resolveCliBinaryOnPath(command, {
    ...(options.env ? { env: options.env } : {}),
    fileExists: options.fileExists,
    platform: options.platform,
    spawnImplementation: options.spawnImplementation,
    timeoutMs: DEFAULT_DETECT_TIMEOUT_MS,
    useSystemTaskkill: options.useSystemTaskkill,
  });
}

function defaultMissingFile(): boolean {
  return false;
}

const PROVIDER_CONFIG_DIRECTORIES: Readonly<
  Record<NativeCliSessionProviderIdV1, readonly (readonly string[])[]>
> = {
  "antigravity-cli": [
    [".config", "agy"],
    [".local", "share", "agy"],
    [".antigravity"],
    ["Library", "Application Support", "Antigravity"],
  ],
  "claude-cli": [[".claude"], ["Library", "Application Support", "Claude"]],
  "codex-cli": [[".codex"], ["Library", "Application Support", "Codex"]],
  "gemini-cli": [[".gemini"], [".config", "gemini"]],
  "opencode-cli": [
    [".config", "opencode"],
    [".local", "share", "opencode"],
    [".local", "state", "opencode"],
    ["Library", "Application Support", "ai.opencode.desktop"],
    [".cache", "opencode"],
  ],
};

/** Only the selected engine's own credential/session directories are opened. */
const PROVIDER_ENV_DIRECTORIES: Readonly<
  Record<NativeCliSessionProviderIdV1, readonly string[]>
> = {
  "antigravity-cli": [],
  "claude-cli": ["CLAUDE_CONFIG_DIR"],
  "codex-cli": ["CODEX_HOME"],
  "gemini-cli": ["GEMINI_CLI_HOME"],
  "opencode-cli": ["OPENCODE_CONFIG_DIR", "OPENCODE_DATA_DIR"],
};

/** Provider-specific cache and log directories, kept writable. */
const PROVIDER_CACHE_DIRECTORIES: Readonly<
  Record<NativeCliSessionProviderIdV1, readonly (readonly string[])[]>
> = {
  "antigravity-cli": [
    ["Library", "Caches", "Antigravity"],
    ["Library", "Logs", "Antigravity"],
  ],
  "claude-cli": [
    ["Library", "Caches", "Claude"],
    ["Library", "Logs", "Claude"],
  ],
  "codex-cli": [
    ["Library", "Caches", "Codex"],
    ["Library", "Logs", "Codex"],
  ],
  "gemini-cli": [
    ["Library", "Caches", "gemini"],
    ["Library", "Logs", "gemini"],
  ],
  "opencode-cli": [
    ["Library", "Caches", "opencode"],
    ["Library", "Caches", "ai.opencode.desktop"],
    ["Library", "Logs", "opencode"],
    [".cache", "opencode"],
  ],
};

/** Shared read-only toolchains and caches; no engine may write into them. */
const READ_ONLY_TOOLCHAIN_DIRECTORIES: readonly (readonly string[])[] = [
  [".npm"],
  [".bun"],
  [".nvm"],
  [".fnm"],
  [".cache"],
  [".local", "share", "pnpm"],
  [".local", "state", "fnm_multishells"],
  ["Library", "Caches"],
  ["Library", "Logs"],
  ["Library", "pnpm"],
];

export function nativeCliSeatbeltProfile(input: {
  readonly binaryPath: string;
  readonly blockedLoopbackPorts?: readonly number[];
  readonly env?: NodeJS.ProcessEnv;
  readonly providerId: NativeCliSessionProviderIdV1;
  readonly workspaceRoot: string;
}): string {
  const env = input.env ?? process.env;
  const home = env["HOME"] ?? homedir();
  const literal = (path: string) => JSON.stringify(path);
  const configDirectories = PROVIDER_CONFIG_DIRECTORIES[input.providerId].map(
    (segments) => posixPath.join(home, ...segments),
  );
  for (const key of PROVIDER_ENV_DIRECTORIES[input.providerId]) {
    const value = env[key];
    if (value) configDirectories.push(value);
  }
  const cacheDirectories = PROVIDER_CACHE_DIRECTORIES[input.providerId].map(
    (segments) => posixPath.join(home, ...segments),
  );
  const readOnlyToolchains = READ_ONLY_TOOLCHAIN_DIRECTORIES.map((segments) =>
    posixPath.join(home, ...segments),
  );
  const configFiles =
    input.providerId === "claude-cli"
      ? [posixPath.join(home, ".claude.json")]
      : [];
  let realBinary = input.binaryPath;
  try {
    realBinary = realpathSync(input.binaryPath);
  } catch {
    // The spawner will surface a missing binary; containment still scopes it.
  }
  let realWorkspace = input.workspaceRoot;
  try {
    realWorkspace = realpathSync(input.workspaceRoot);
  } catch {
    // Keep configured path if it does not yet exist on disk.
  }
  const pathList = (path: string) => `(subpath ${literal(path)})`;
  const fileList = (path: string) => `(literal ${literal(path)})`;
  const readWritePaths = [
    input.workspaceRoot,
    ...(realWorkspace !== input.workspaceRoot ? [realWorkspace] : []),
    ...configDirectories,
    ...cacheDirectories,
    "/private/tmp",
    "/tmp",
    "/private/var/folders",
  ];
  const readOnlyPaths = [posixPath.dirname(realBinary), ...readOnlyToolchains];
  const loopbackBlocks = (input.blockedLoopbackPorts ?? [])
    .filter((port) => Number.isInteger(port) && port > 0 && port < 65_536)
    // Seatbelt takes only `*` or `localhost` as the host and refuses the whole
    // profile otherwise; localhost covers 127.0.0.1, ::1 and 0.0.0.0.
    .map((port) => `(deny network-outbound (remote ip "localhost:${port}"))`);
  return [
    "(version 1)",
    "(allow default)",
    '(deny file-read* (subpath "/Users") (subpath "/Volumes"))',
    "(deny file-write*)",
    `(allow file-read-metadata (subpath ${literal(home)}))`,
    `(allow file-read* ${[...readWritePaths, ...readOnlyPaths].map(pathList).join(" ")} ${configFiles.map(fileList).join(" ")})`,
    `(allow file-write* ${readWritePaths.map(pathList).join(" ")} ${configFiles.map(fileList).join(" ")} (literal "/dev/null"))`,
    ...loopbackBlocks,
  ].join("\n");
}

/** Linux's own places for toolchains and engine caches. */
const LINUX_READ_ONLY_TOOLCHAINS: readonly (readonly string[])[] = [
  [".npm"],
  [".bun"],
  [".nvm"],
  [".fnm"],
  [".volta"],
  [".cache", "node"],
  [".local", "share", "fnm"],
  [".local", "share", "pnpm"],
];
const LINUX_CACHE_DIRECTORIES: Readonly<
  Record<NativeCliSessionProviderIdV1, readonly (readonly string[])[]>
> = {
  "antigravity-cli": [[".cache", "agy"]],
  "claude-cli": [
    [".cache", "claude"],
    [".cache", "claude-cli-nodejs"],
    [".local", "state", "claude"],
  ],
  "codex-cli": [[".cache", "codex"]],
  "gemini-cli": [[".cache", "gemini"]],
  "opencode-cli": [[".cache", "opencode"]],
};

/** The package a script belongs to, whose neighbours it loads when it runs. */
function installFolder(realBinary: string): string {
  const packages = realBinary.indexOf("/node_modules/");
  return packages > 0
    ? realBinary.slice(0, packages + "/node_modules".length)
    : posixPath.dirname(realBinary);
}

/**
 * The same limits as the Mac profile: the engine reads the system, its own
 * install, settings and caches, and the workspace. The rest of the home
 * folder, other drives and the desktop's sockets are not there for it.
 */
function nativeCliBubblewrapInvocation(input: {
  readonly args: readonly string[];
  readonly binaryPath: string;
  readonly blockedLoopbackPorts?: readonly number[];
  readonly env?: NodeJS.ProcessEnv;
  readonly providerId: NativeCliSessionProviderIdV1;
  readonly workspaceRoot: string;
}): { readonly args: readonly string[]; readonly command: string } {
  const env = input.env ?? process.env;
  const home = env["HOME"] ?? homedir();
  const inHome = (segments: readonly string[]) =>
    posixPath.join(home, ...segments);
  let realBinary = input.binaryPath;
  try {
    realBinary = realpathSync(input.binaryPath);
  } catch {
    // Reported as a missing program when it is started.
  }
  const custom = PROVIDER_ENV_DIRECTORIES[input.providerId]
    .map((key) => env[key])
    .filter((value): value is string => Boolean(value));
  return linuxContainmentInvocation({
    args: input.args,
    blockedLoopbackPorts: input.blockedLoopbackPorts ?? [],
    command: realBinary,
    cwd: input.workspaceRoot,
    hidden: ["/home", "/root", "/media", "/mnt", home].filter(
      (path) => path === home || existsSync(path),
    ),
    network: true,
    readOnly: [
      "/opt",
      "/home/linuxbrew/.linuxbrew",
      ...LINUX_READ_ONLY_TOOLCHAINS.map(inHome),
      installFolder(realBinary),
    ],
    writable: [
      ...PROVIDER_CONFIG_DIRECTORIES[input.providerId]
        .filter(([first]) => first !== "Library")
        .map(inHome),
      ...custom,
      ...LINUX_CACHE_DIRECTORIES[input.providerId].map(inHome),
      ...(input.providerId === "claude-cli" ? [inHome([".claude.json"])] : []),
      input.workspaceRoot,
    ],
  });
}

/**
 * Wraps a native coding CLI in the operating system's own sandbox: Seatbelt
 * on macOS and bubblewrap on Linux. Other platforms fail closed.
 */
export function nativeCliContainmentInvocation(input: {
  readonly args: readonly string[];
  readonly binaryPath: string;
  readonly blockedLoopbackPorts?: readonly number[];
  readonly env?: NodeJS.ProcessEnv;
  readonly platform: NodeJS.Platform;
  readonly providerId: NativeCliSessionProviderIdV1;
  readonly workspaceRoot: string;
}): { readonly args: readonly string[]; readonly command: string } {
  assertNativeCliPlatformContainment(input.platform, input.providerId);
  if (input.platform === "linux") return nativeCliBubblewrapInvocation(input);
  if (input.platform !== "darwin") {
    throw new NativeCliPolicyError(
      "containment_unavailable",
      `Native CLI coding engines require macOS Seatbelt containment. ${input.platform} native CLI execution is disabled until an equivalent sandbox exists.`,
    );
  }
  return {
    args: [
      "-p",
      nativeCliSeatbeltProfile({
        binaryPath: input.binaryPath,
        ...(input.blockedLoopbackPorts
          ? { blockedLoopbackPorts: input.blockedLoopbackPorts }
          : {}),
        ...(input.env ? { env: input.env } : {}),
        providerId: input.providerId,
        workspaceRoot: input.workspaceRoot,
      }),
      "--",
      input.binaryPath,
      ...input.args,
    ],
    command: "/usr/bin/sandbox-exec",
  };
}

function spawnNativeProcess(
  binaryPath: string,
  cliArgs: readonly string[],
  workspaceRoot: string,
  options: {
    readonly blockedLoopbackPorts?: readonly number[];
    readonly containment: "off" | "required";
    readonly env?: NodeJS.ProcessEnv;
    readonly maxLineBytes: number;
    readonly platform: NodeJS.Platform;
    readonly providerId: NativeCliSessionProviderIdV1;
    readonly spawnImplementation: LocalCliSpawnImplementation;
    readonly useSystemTaskkill: boolean;
  },
): NdjsonProcessTransport {
  assertNativeCliPlatformContainment(options.platform, options.providerId);
  const invocation = buildCliSpawnInvocation(
    binaryPath,
    cliArgs,
    options.platform,
  );
  const contained =
    options.containment === "required"
      ? nativeCliContainmentInvocation({
          args: invocation.args,
          binaryPath: invocation.command,
          ...(options.blockedLoopbackPorts
            ? { blockedLoopbackPorts: options.blockedLoopbackPorts }
            : {}),
          ...(options.env ? { env: options.env } : {}),
          platform: options.platform,
          providerId: options.providerId,
          workspaceRoot,
        })
      : invocation;
  const child = options.spawnImplementation(contained.command, contained.args, {
    cwd: workspaceRoot,
    env: buildNativeCliSessionEnv(options.env, options.platform),
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  return new NdjsonProcessTransport(child, {
    maxLineBytes: options.maxLineBytes,
    platform: options.platform,
    useSystemTaskkill: options.useSystemTaskkill,
  });
}

/**
 * Native interactive session adapter for Claude Code CLI using NDJSON
 * `--input-format stream-json --output-format stream-json --verbose`.
 * Keeps the CLI session alive across turns for native prompt caching and
 * routes `control_request` permission prompts through Teyrin's approval broker.
 */
export class ClaudeStreamJsonSessionAdapterV1 implements NativeCliSessionAdapterV1 {
  readonly protocol = "claude-stream-json" as const;
  readonly providerId = "claude-cli" as const;
  readonly workspaceRoot: string;

  readonly #options: NativeCliSessionAdapterOptionsV1;
  readonly #allowMcpConnectors: boolean;
  readonly #platform: NodeJS.Platform;
  readonly #spawnImplementation: LocalCliSpawnImplementation;
  readonly #useSystemTaskkill: boolean;
  readonly #fileExists: (filePath: string) => boolean;
  readonly #explicitModel?: string;
  readonly #createdAt: string;

  #transport?: NdjsonProcessTransport;
  #binaryPath?: string;
  #sessionId?: string;
  #closed = false;
  #activeTurn = false;
  #turnCount = 0;
  #lastUsedAt: string;
  #activeAbortController?: AbortController;

  constructor(options: NativeCliSessionAdapterOptionsV1) {
    const allowMcpConnectors = options.allowMcpConnectors === true;
    const platform = options.platform ?? process.platform;
    assertNativeCliSessionPolicy({
      allowClaudeMcpConnectors: allowMcpConnectors,
      allowUnattended: options.allowUnattended,
      guestSession: options.guestSession,
      platform,
      providerId: "claude-cli",
      scheduled: options.scheduled,
      unattended: options.unattended,
    });
    this.#useSystemTaskkill = options.spawnImplementation === undefined;
    this.workspaceRoot = validateNativeCliWorkspaceRoot(options.workspaceRoot, {
      checkDirectoryExists: this.#useSystemTaskkill,
      ...(options.fileExists ? { fileExists: options.fileExists } : {}),
    });
    this.#options = options;
    this.#allowMcpConnectors = allowMcpConnectors;
    this.#platform = platform;
    this.#spawnImplementation =
      options.spawnImplementation ?? defaultSpawnImplementation;
    this.#fileExists =
      options.fileExists ??
      (options.spawnImplementation ? defaultMissingFile : existsSync);
    this.#explicitModel = resolveExplicitModel("claude-cli", options.model);
    this.#sessionId = validateSafeSessionId(options.resumeSessionId);
    const nowIso = new Date().toISOString();
    this.#createdAt = nowIso;
    this.#lastUsedAt = nowIso;
  }

  getSnapshot(): NativeCliSessionSnapshotV1 {
    return {
      activeTurn: this.#activeTurn,
      allowMcpConnectors: this.#allowMcpConnectors,
      closed: this.#closed,
      createdAt: this.#createdAt,
      lastUsedAt: this.#lastUsedAt,
      ...(this.#explicitModel ? { model: this.#explicitModel } : {}),
      protocol: this.protocol,
      providerId: this.providerId,
      ...(this.#sessionId ? { sessionId: this.#sessionId } : {}),
      turnCount: this.#turnCount,
      workspaceRoot: this.workspaceRoot,
    };
  }

  async start(signal?: AbortSignal): Promise<void> {
    assertNativeCliPlatformContainment(this.#platform, this.providerId);
    if (this.#closed) {
      throw new Error("Native CLI session has already been closed.");
    }
    if (this.#transport && !this.#transport.closed) {
      return;
    }
    if (signal?.aborted) {
      throw providerAbortError(signal);
    }

    const binary =
      this.#binaryPath ??
      (await resolveNativeCliBinary("claude", {
        ...(this.#options.env ? { env: this.#options.env } : {}),
        fileExists: this.#fileExists,
        platform: this.#platform,
        ...(this.#options.resolveCommand
          ? { resolveCommand: this.#options.resolveCommand }
          : {}),
        spawnImplementation: this.#spawnImplementation,
        useSystemTaskkill: this.#useSystemTaskkill,
      }));
    if (!binary) {
      throw new NativeCliHandshakeError(
        this.providerId,
        this.protocol,
        "Claude CLI binary could not be located on PATH.",
      );
    }
    this.#binaryPath = binary;

    const cliArgs = this.#buildArgs(this.#sessionId);
    let transport: NdjsonProcessTransport;
    try {
      transport = spawnNativeProcess(binary, cliArgs, this.workspaceRoot, {
        ...(this.#options.blockedLoopbackPorts
          ? { blockedLoopbackPorts: this.#options.blockedLoopbackPorts }
          : {}),
        containment: this.#options.spawnImplementation ? "off" : "required",
        ...(this.#options.env ? { env: this.#options.env } : {}),
        maxLineBytes: this.#options.maxLineBytes ?? DEFAULT_MAX_LINE_BYTES,
        platform: this.#platform,
        providerId: this.providerId,
        spawnImplementation: this.#spawnImplementation,
        useSystemTaskkill: this.#useSystemTaskkill,
      });
    } catch (error) {
      if (error instanceof NativeCliPolicyError) throw error;
      throw new NativeCliHandshakeError(
        this.providerId,
        this.protocol,
        error instanceof Error ? error.message : "Failed to spawn Claude CLI.",
      );
    }

    // Probe briefly to catch immediate spawn errors or unsupported flag exits.
    const probeMs = this.#options.startupProbeMs ?? DEFAULT_STARTUP_PROBE_MS;
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const done = (err?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        if (err) {
          transport.terminate();
          reject(err);
        } else {
          resolve();
        }
      };
      const onAbort = () => done(providerAbortError(signal!));
      signal?.addEventListener("abort", onAbort, { once: true });
      const timer = setTimeout(() => done(), probeMs);

      transport.setCallbacks({
        onClose: (code) => {
          const detail = transport.stderrText.trim();
          done(
            new NativeCliHandshakeError(
              this.providerId,
              this.protocol,
              detail ||
                `Claude CLI exited during startup (code ${String(code)}).`,
            ),
          );
        },
        onError: (error) => {
          done(
            new NativeCliHandshakeError(
              this.providerId,
              this.protocol,
              error.message,
            ),
          );
        },
        onLine: (line) => {
          try {
            const parsed = JSON.parse(line) as unknown;
            if (isPlainRecord(parsed)) {
              const sid = validateSafeSessionId(parsed["session_id"]);
              if (sid) this.#sessionId = sid;
              if (parsed["type"] === "system") {
                done();
              }
            }
          } catch {
            // Ignore non-JSON preamble.
          }
        },
      });
    });

    this.#transport = transport;
    this.#lastUsedAt = new Date().toISOString();
  }

  async *sendTurn(
    input: NativeCliTurnInputV1,
  ): AsyncIterable<NativeCliSessionEventV1> {
    assertNativeCliSessionPolicy({
      allowClaudeMcpConnectors: this.#allowMcpConnectors,
      allowUnattended: this.#options.allowUnattended,
      guestSession: input.guestSession ?? this.#options.guestSession,
      platform: this.#platform,
      providerId: this.providerId,
      scheduled: input.scheduled ?? this.#options.scheduled,
      unattended: input.unattended ?? this.#options.unattended,
    });
    if (this.#closed) {
      throw new Error("Native CLI session has already been closed.");
    }
    if (this.#activeTurn) {
      throw new Error("A turn is already active on this native CLI session.");
    }

    await this.start(input.signal);
    const transport = this.#transport!;
    this.#activeTurn = true;
    this.#lastUsedAt = new Date().toISOString();

    const turnController = new AbortController();
    this.#activeAbortController = turnController;

    const timeoutMs =
      input.timeoutMs ?? this.#options.turnTimeoutMs ?? DEFAULT_TURN_TIMEOUT_MS;
    const turnTimer = setTimeout(() => {
      turnController.abort(
        createClassifiedCliError("Provider request timed out."),
      );
    }, timeoutMs);

    const onExternalAbort = () => {
      turnController.abort(
        input.signal?.reason ?? new Error("Provider stream was cancelled."),
      );
    };
    input.signal?.addEventListener("abort", onExternalAbort, { once: true });
    if (input.signal?.aborted) onExternalAbort();

    const channel = new AsyncEventChannel<NativeCliSessionEventV1>();
    const onTurnAbort = () => {
      // Send Claude interrupt control frame best-effort, then terminate process
      // so stale frames from the aborted turn cannot leak into future turns.
      transport.sendJson({
        request: { subtype: "interrupt" },
        request_id: `interrupt_${randomUUID()}`,
        type: "control_request",
      });
      transport.terminate();
      channel.fail(providerAbortError(turnController.signal));
    };
    turnController.signal.addEventListener("abort", onTurnAbort, {
      once: true,
    });

    const maxBytes =
      this.#options.maxBytesPerTurn ?? DEFAULT_MAX_BYTES_PER_TURN;
    let turnBytes = 0;
    let emittedText = "";
    let emittedThinking = "";
    let emittedReady = false;
    const usage: MutableUsage = {};
    const pendingControlPromises: Promise<void>[] = [];
    const approvalCallback =
      input.onApprovalRequest ?? this.#options.defaultOnApprovalRequest;
    const approvalTimeoutMs =
      input.approvalTimeoutMs ??
      this.#options.approvalTimeoutMs ??
      DEFAULT_APPROVAL_TIMEOUT_MS;

    const emitReadyIfNeeded = () => {
      if (emittedReady) return;
      emittedReady = true;
      channel.push({
        protocol: this.protocol,
        providerId: this.providerId,
        ...(this.#sessionId ? { sessionId: this.#sessionId } : {}),
        type: "session.ready",
      });
    };

    transport.setCallbacks({
      onClose: (code) => {
        if (turnController.signal.aborted) return;
        const detail = transport.stderrText.trim();
        const classified = detail
          ? classifyCliErrorMessage(detail)
          : "Provider request failed: provider.";
        channel.fail(
          createClassifiedCliError(
            classified === "Provider emitted an in-stream error." && code !== 0
              ? "Provider request failed: provider."
              : classified,
          ),
        );
      },
      onError: (error) => {
        if (turnController.signal.aborted) return;
        channel.fail(error);
      },
      onLine: (line) => {
        if (turnController.signal.aborted) return;
        turnBytes += Buffer.byteLength(line, "utf8");
        if (turnBytes > maxBytes) {
          transport.terminate();
          channel.fail(
            new Error("Provider stream exceeds approved limits (bytes)."),
          );
          return;
        }
        let payload: unknown;
        try {
          payload = JSON.parse(line) as unknown;
        } catch {
          return;
        }
        if (!isPlainRecord(payload)) return;

        const sid = validateSafeSessionId(payload["session_id"]);
        if (sid) this.#sessionId = sid;

        const type = payload["type"];
        if (type === "system") {
          emitReadyIfNeeded();
          return;
        }

        if (type === "control_request") {
          emitReadyIfNeeded();
          const p = this.#handleClaudeControlRequest(
            payload,
            transport,
            approvalCallback,
            turnController.signal,
            approvalTimeoutMs,
            channel,
          );
          pendingControlPromises.push(p);
          return;
        }

        if (type === "stream_event" && isPlainRecord(payload["event"])) {
          emitReadyIfNeeded();
          const ev = payload["event"];
          if (
            ev["type"] === "content_block_delta" &&
            isPlainRecord(ev["delta"])
          ) {
            const delta = ev["delta"];
            if (
              delta["type"] === "text_delta" &&
              typeof delta["text"] === "string" &&
              delta["text"].length > 0
            ) {
              emittedText += delta["text"];
              channel.push({ delta: delta["text"], type: "text.delta" });
            } else if (
              delta["type"] === "thinking_delta" &&
              typeof delta["thinking"] === "string" &&
              delta["thinking"].length > 0
            ) {
              emittedThinking += delta["thinking"];
              channel.push({
                delta: delta["thinking"],
                type: "thinking.delta",
              });
            }
          } else if (
            ev["type"] === "content_block_start" &&
            isPlainRecord(ev["content_block"]) &&
            ev["content_block"]["type"] === "tool_use"
          ) {
            const block = ev["content_block"];
            const toolName =
              typeof block["name"] === "string" ? block["name"] : "tool";
            const callId =
              typeof block["id"] === "string" ? block["id"] : undefined;
            channel.push({
              activity: {
                ...(callId ? { callId } : {}),
                status: "started",
                toolName,
              },
              type: "tool.activity",
            });
          } else if (
            ev["type"] === "message_start" &&
            isPlainRecord(ev["message"])
          ) {
            mergeNativeUsage(usage, ev["message"]["usage"]);
          } else if (ev["type"] === "message_delta") {
            mergeNativeUsage(usage, ev["usage"]);
          }
          return;
        }

        if (type === "assistant" && isPlainRecord(payload["message"])) {
          emitReadyIfNeeded();
          if (
            payload["is_api_error_message"] === true ||
            typeof payload["error"] === "string" ||
            payload["api_error_status"] !== undefined
          ) {
            const detail =
              typeof payload["error"] === "string"
                ? payload["error"]
                : String(payload["api_error_status"] ?? "error");
            channel.fail(
              createClassifiedCliError(classifyCliErrorMessage(detail)),
            );
            return;
          }
          const msg = payload["message"];
          mergeNativeUsage(usage, msg["usage"]);
          if (Array.isArray(msg["content"])) {
            let fullText = "";
            let fullThinking = "";
            for (const block of msg["content"]) {
              if (!isPlainRecord(block)) continue;
              if (
                block["type"] === "text" &&
                typeof block["text"] === "string"
              ) {
                fullText += block["text"];
              } else if (
                block["type"] === "thinking" &&
                typeof block["thinking"] === "string"
              ) {
                fullThinking += block["thinking"];
              }
            }
            const thinkingDelta = unseenSuffix(fullThinking, emittedThinking);
            if (thinkingDelta.length > 0) {
              emittedThinking += thinkingDelta;
              channel.push({ delta: thinkingDelta, type: "thinking.delta" });
            }
            const textDelta = unseenSuffix(fullText, emittedText);
            if (textDelta.length > 0) {
              emittedText += textDelta;
              channel.push({ delta: textDelta, type: "text.delta" });
            }
          }
          return;
        }

        if (type === "result") {
          emitReadyIfNeeded();
          mergeNativeUsage(usage, payload["usage"]);
          if (payload["is_error"] === true) {
            const detail =
              typeof payload["result"] === "string"
                ? payload["result"]
                : "Claude CLI reported a turn error.";
            const classified = classifyCliErrorMessage(detail);
            channel.push({
              code: "turn_error",
              message: classified,
              type: "turn.error",
            });
            channel.fail(createClassifiedCliError(classified));
            return;
          }
          if (
            typeof payload["result"] === "string" &&
            payload["result"].length > 0 &&
            emittedText.length === 0
          ) {
            emittedText = payload["result"];
            channel.push({ delta: payload["result"], type: "text.delta" });
          }
          this.#turnCount += 1;
          this.#lastUsedAt = new Date().toISOString();
          channel.push({
            finishReason: "stop",
            ...(this.#sessionId ? { sessionId: this.#sessionId } : {}),
            text: emittedText,
            ...(emittedThinking.length > 0
              ? { thinking: emittedThinking }
              : {}),
            type: "turn.completed",
            usage: buildFinalUsage(usage, input.prompt, emittedText, true),
          });
          channel.end();
          return;
        }

        if (type === "error") {
          const detail =
            typeof payload["message"] === "string"
              ? payload["message"]
              : typeof payload["error"] === "string"
                ? payload["error"]
                : "Provider emitted an in-stream error.";
          channel.fail(
            createClassifiedCliError(classifyCliErrorMessage(detail)),
          );
        }
      },
    });

    // Send user turn over stdin NDJSON without closing stdin so the live
    // session persists for prompt caching across subsequent turns.
    const userEnvelope: Record<string, unknown> = {
      message: {
        content: [{ text: input.prompt, type: "text" }],
        role: "user",
      },
      type: "user",
    };
    if (this.#sessionId) {
      userEnvelope["session_id"] = this.#sessionId;
    }
    const sent = transport.sendJson(userEnvelope);
    if (!sent) {
      channel.fail(
        createClassifiedCliError("Provider request failed: unavailable."),
      );
    }

    try {
      for await (const event of channel) {
        yield event;
      }
      await Promise.allSettled(pendingControlPromises);
    } finally {
      clearTimeout(turnTimer);
      input.signal?.removeEventListener("abort", onExternalAbort);
      turnController.signal.removeEventListener("abort", onTurnAbort);
      this.#activeTurn = false;
      this.#activeAbortController = undefined;
      this.#lastUsedAt = new Date().toISOString();
      // Keep process alive for next turn unless terminated/closed.
      if (!transport.closed) {
        transport.setCallbacks({
          onClose: () => {
            this.#transport = undefined;
          },
          onError: () => {
            this.#transport = undefined;
          },
        });
      } else {
        this.#transport = undefined;
      }
    }
  }

  async interrupt(): Promise<void> {
    if (this.#activeAbortController) {
      this.#activeAbortController.abort(new Error("Turn interrupted."));
      return;
    }
    if (this.#transport && !this.#transport.closed) {
      this.#transport.sendJson({
        request: { subtype: "interrupt" },
        request_id: `interrupt_${randomUUID()}`,
        type: "control_request",
      });
    }
  }

  async close(): Promise<void> {
    this.#closed = true;
    this.#activeAbortController?.abort(new Error("Native CLI session closed."));
    this.#transport?.terminate();
    this.#transport = undefined;
  }

  #buildArgs(resumeSessionId?: string): readonly string[] {
    return [
      "--print",
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      "--verbose",
      "--include-partial-messages",
      "--permission-mode",
      "default",
      ...(this.#allowMcpConnectors ? [] : ["--strict-mcp-config"]),
      ...(this.#explicitModel ? ["--model", this.#explicitModel] : []),
      ...(resumeSessionId ? ["--resume", resumeSessionId] : []),
    ];
  }

  async #handleClaudeControlRequest(
    payload: Record<string, unknown>,
    transport: NdjsonProcessTransport,
    callback: NativeCliApprovalCallbackV1 | undefined,
    turnSignal: AbortSignal,
    approvalTimeoutMs: number,
    channel: AsyncEventChannel<NativeCliSessionEventV1>,
  ): Promise<void> {
    const requestId =
      typeof payload["request_id"] === "string"
        ? payload["request_id"]
        : typeof payload["id"] === "string"
          ? payload["id"]
          : `ctrl_${randomUUID()}`;
    const inner = isPlainRecord(payload["request"])
      ? payload["request"]
      : payload;
    const toolName =
      typeof inner["tool_name"] === "string"
        ? inner["tool_name"]
        : typeof inner["toolName"] === "string"
          ? inner["toolName"]
          : typeof inner["subtype"] === "string"
            ? inner["subtype"]
            : "tool";
    const toolInput = isPlainRecord(inner["input"]) ? inner["input"] : inner;
    const command = extractCommandFromObject(toolInput);
    const filePaths = extractFilePathsFromObject(toolInput);
    const mcpInfo = parseClaudeMcpToolName(toolName);
    const summary = mcpInfo
      ? `Claude Code connector "${mcpInfo.connectorServer}" requests permission to run ${mcpInfo.connectorTool} (${toolName}).`
      : command
        ? `Claude requests permission to run ${toolName}: ${command}`
        : filePaths
          ? `Claude requests permission to use ${toolName} on ${filePaths.join(", ")}`
          : `Claude requests permission to use ${toolName}.`;

    const approvalRequest: NativeCliApprovalRequestV1 = {
      ...(command ? { command } : {}),
      ...(mcpInfo
        ? {
            connectorServer: mcpInfo.connectorServer,
            connectorTool: mcpInfo.connectorTool,
            isMcpConnectorTool: true,
          }
        : {}),
      ...(filePaths ? { filePaths } : {}),
      protocol: this.protocol,
      providerId: this.providerId,
      rawParams: sanitiseRawParams(toolInput),
      requestId,
      summary,
      toolName,
    };

    const decision: NativeCliApprovalDecisionV1 =
      mcpInfo && !this.#allowMcpConnectors
        ? {
            approved: false,
            reason: "Claude CLI MCP connectors are disabled (opt-in required).",
          }
        : await evaluateNativeCliApproval(
            approvalRequest,
            callback,
            turnSignal,
            approvalTimeoutMs,
          );
    channel.push({
      decision,
      request: approvalRequest,
      type: "approval.resolved",
    });

    const responseBody: Record<string, unknown> = decision.approved
      ? {
          behavior: "allow",
          ...(isPlainRecord(inner["input"])
            ? { updatedInput: inner["input"] }
            : {}),
        }
      : {
          behavior: "deny",
          message: decision.reason ?? "Denied by Teyrin approval policy.",
        };

    transport.sendJson({
      response: {
        request_id: requestId,
        response: responseBody,
        subtype: "success",
      },
      type: "control_response",
    });
  }
}

/**
 * Native interactive session adapter for OpenAI Codex CLI (`codex app-server`),
 * speaking JSON-RPC 2.0 over stdio with `initialize` -> `thread/start` (or
 * `thread/resume`) -> `turn/start` / `turn/interrupt` and server-initiated
 * command/file approval interception.
 */
export class CodexAppServerSessionAdapterV1 implements NativeCliSessionAdapterV1 {
  readonly protocol = "codex-app-server" as const;
  readonly providerId = "codex-cli" as const;
  readonly workspaceRoot: string;

  readonly #options: NativeCliSessionAdapterOptionsV1;
  readonly #platform: NodeJS.Platform;
  readonly #spawnImplementation: LocalCliSpawnImplementation;
  readonly #useSystemTaskkill: boolean;
  readonly #fileExists: (filePath: string) => boolean;
  readonly #explicitModel?: string;
  readonly #sandboxMode: "read-only" | "workspace-write";
  readonly #createdAt: string;

  #rpc?: JsonRpcStdioTransport;
  #threadId?: string;
  #activeTurnId?: string;
  #closed = false;
  #activeTurn = false;
  #turnCount = 0;
  #lastUsedAt: string;
  #activeAbortController?: AbortController;

  constructor(options: NativeCliSessionAdapterOptionsV1) {
    const platform = options.platform ?? process.platform;
    assertNativeCliSessionPolicy({
      allowClaudeMcpConnectors: options.allowMcpConnectors,
      allowUnattended: options.allowUnattended,
      guestSession: options.guestSession,
      platform,
      providerId: "codex-cli",
      scheduled: options.scheduled,
      unattended: options.unattended,
    });
    this.#useSystemTaskkill = options.spawnImplementation === undefined;
    this.workspaceRoot = validateNativeCliWorkspaceRoot(options.workspaceRoot, {
      checkDirectoryExists: this.#useSystemTaskkill,
      ...(options.fileExists ? { fileExists: options.fileExists } : {}),
    });
    this.#options = options;
    this.#platform = platform;
    this.#spawnImplementation =
      options.spawnImplementation ?? defaultSpawnImplementation;
    this.#fileExists =
      options.fileExists ??
      (options.spawnImplementation ? defaultMissingFile : existsSync);
    this.#explicitModel = resolveExplicitModel("codex-cli", options.model);
    this.#sandboxMode = options.sandboxMode ?? "workspace-write";
    this.#threadId = validateSafeSessionId(options.resumeThreadId);
    const nowIso = new Date().toISOString();
    this.#createdAt = nowIso;
    this.#lastUsedAt = nowIso;
  }

  getSnapshot(): NativeCliSessionSnapshotV1 {
    return {
      activeTurn: this.#activeTurn,
      closed: this.#closed,
      createdAt: this.#createdAt,
      lastUsedAt: this.#lastUsedAt,
      ...(this.#explicitModel ? { model: this.#explicitModel } : {}),
      protocol: this.protocol,
      providerId: this.providerId,
      ...(this.#threadId ? { threadId: this.#threadId } : {}),
      turnCount: this.#turnCount,
      workspaceRoot: this.workspaceRoot,
    };
  }

  async start(signal?: AbortSignal): Promise<void> {
    assertNativeCliPlatformContainment(this.#platform, this.providerId);
    if (this.#closed) {
      throw new Error("Native CLI session has already been closed.");
    }
    if (this.#rpc && !this.#rpc.closed && this.#threadId) {
      return;
    }
    if (signal?.aborted) {
      throw providerAbortError(signal);
    }

    const binary = await resolveNativeCliBinary("codex", {
      ...(this.#options.env ? { env: this.#options.env } : {}),
      fileExists: this.#fileExists,
      platform: this.#platform,
      ...(this.#options.resolveCommand
        ? { resolveCommand: this.#options.resolveCommand }
        : {}),
      spawnImplementation: this.#spawnImplementation,
      useSystemTaskkill: this.#useSystemTaskkill,
    });
    if (!binary) {
      throw new NativeCliHandshakeError(
        this.providerId,
        this.protocol,
        "Codex CLI binary could not be located on PATH.",
      );
    }

    const cliArgs = [
      "app-server",
      "-c",
      'approval_policy="on-request"',
      "-c",
      `sandbox_mode="${this.#sandboxMode}"`,
      ...(this.#explicitModel ? ["-c", `model="${this.#explicitModel}"`] : []),
    ];

    let transport: NdjsonProcessTransport;
    try {
      transport = spawnNativeProcess(binary, cliArgs, this.workspaceRoot, {
        ...(this.#options.blockedLoopbackPorts
          ? { blockedLoopbackPorts: this.#options.blockedLoopbackPorts }
          : {}),
        containment: this.#options.spawnImplementation ? "off" : "required",
        ...(this.#options.env ? { env: this.#options.env } : {}),
        maxLineBytes: this.#options.maxLineBytes ?? DEFAULT_MAX_LINE_BYTES,
        platform: this.#platform,
        providerId: this.providerId,
        spawnImplementation: this.#spawnImplementation,
        useSystemTaskkill: this.#useSystemTaskkill,
      });
    } catch (error) {
      if (error instanceof NativeCliPolicyError) throw error;
      throw new NativeCliHandshakeError(
        this.providerId,
        this.protocol,
        error instanceof Error
          ? error.message
          : "Failed to spawn Codex app-server.",
      );
    }

    const rpc = new JsonRpcStdioTransport(transport);
    const handshakeTimeoutMs =
      this.#options.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS;

    try {
      await rpc.request(
        "initialize",
        {
          capabilities: { experimentalApi: false },
          clientInfo: { name: "teyrin", version: "1.0.0" },
        },
        { ...(signal ? { signal } : {}), timeoutMs: handshakeTimeoutMs },
      );
      rpc.notify("initialized");

      const threadResult = this.#threadId
        ? await rpc.request(
            "thread/resume",
            {
              approvalPolicy: "on-request",
              cwd: this.workspaceRoot,
              sandbox: this.#sandboxMode,
              threadId: this.#threadId,
              ...(this.#explicitModel ? { model: this.#explicitModel } : {}),
            },
            { ...(signal ? { signal } : {}), timeoutMs: handshakeTimeoutMs },
          )
        : await rpc.request(
            "thread/start",
            {
              approvalPolicy: "on-request",
              cwd: this.workspaceRoot,
              sandbox: this.#sandboxMode,
              ...(this.#explicitModel ? { model: this.#explicitModel } : {}),
            },
            { ...(signal ? { signal } : {}), timeoutMs: handshakeTimeoutMs },
          );

      const resolvedThreadId = extractCodexThreadId(threadResult);
      if (!resolvedThreadId) {
        throw new Error("Codex app-server did not return a thread ID.");
      }
      this.#threadId = resolvedThreadId;
      this.#rpc = rpc;
      this.#lastUsedAt = new Date().toISOString();
    } catch (error) {
      rpc.terminate();
      if (signal?.aborted) {
        throw providerAbortError(signal);
      }
      throw new NativeCliHandshakeError(
        this.providerId,
        this.protocol,
        error instanceof Error
          ? error.message
          : "Codex app-server handshake failed.",
      );
    }
  }

  async *sendTurn(
    input: NativeCliTurnInputV1,
  ): AsyncIterable<NativeCliSessionEventV1> {
    assertNativeCliSessionPolicy({
      allowClaudeMcpConnectors: this.#options.allowMcpConnectors,
      allowUnattended: this.#options.allowUnattended,
      guestSession: input.guestSession ?? this.#options.guestSession,
      platform: this.#platform,
      providerId: this.providerId,
      scheduled: input.scheduled ?? this.#options.scheduled,
      unattended: input.unattended ?? this.#options.unattended,
    });
    if (this.#closed) {
      throw new Error("Native CLI session has already been closed.");
    }
    if (this.#activeTurn) {
      throw new Error("A turn is already active on this native CLI session.");
    }

    await this.start(input.signal);
    const rpc = this.#rpc!;
    const threadId = this.#threadId!;

    this.#activeTurn = true;
    this.#activeTurnId = undefined;
    this.#lastUsedAt = new Date().toISOString();

    const turnController = new AbortController();
    this.#activeAbortController = turnController;

    const timeoutMs =
      input.timeoutMs ?? this.#options.turnTimeoutMs ?? DEFAULT_TURN_TIMEOUT_MS;
    const turnTimer = setTimeout(() => {
      turnController.abort(
        createClassifiedCliError("Provider request timed out."),
      );
    }, timeoutMs);

    const onExternalAbort = () => {
      turnController.abort(
        input.signal?.reason ?? new Error("Provider stream was cancelled."),
      );
    };
    input.signal?.addEventListener("abort", onExternalAbort, { once: true });
    if (input.signal?.aborted) onExternalAbort();

    const channel = new AsyncEventChannel<NativeCliSessionEventV1>();
    const onTurnAbort = () => {
      if (!rpc.closed) {
        rpc.notify("turn/interrupt", {
          threadId,
          ...(this.#activeTurnId ? { turnId: this.#activeTurnId } : {}),
        });
      }
      channel.fail(providerAbortError(turnController.signal));
    };
    turnController.signal.addEventListener("abort", onTurnAbort, {
      once: true,
    });

    let emittedText = "";
    let emittedThinking = "";
    const usage: MutableUsage = {};
    const approvalCallback =
      input.onApprovalRequest ?? this.#options.defaultOnApprovalRequest;
    const approvalTimeoutMs =
      input.approvalTimeoutMs ??
      this.#options.approvalTimeoutMs ??
      DEFAULT_APPROVAL_TIMEOUT_MS;

    rpc.setHandlers({
      onClose: () => {
        if (turnController.signal.aborted) return;
        const detail = rpc.stderrText.trim();
        const classified = detail
          ? classifyCliErrorMessage(detail)
          : "Provider request failed: unavailable.";
        channel.fail(
          createClassifiedCliError(
            classified === "Provider emitted an in-stream error."
              ? "Provider request failed: unavailable."
              : classified,
          ),
        );
      },
      onNotification: (method, params) => {
        if (turnController.signal.aborted) return;

        if (method === "turn/started") {
          const turnObj = isPlainRecord(params["turn"])
            ? params["turn"]
            : params;
          if (typeof turnObj["id"] === "string") {
            this.#activeTurnId = turnObj["id"];
          } else if (typeof params["turnId"] === "string") {
            this.#activeTurnId = params["turnId"];
          }
          return;
        }

        if (
          method === "item/agentMessage/delta" ||
          method === "item/agent_message/delta"
        ) {
          const delta =
            typeof params["delta"] === "string"
              ? params["delta"]
              : isPlainRecord(params["delta"]) &&
                  typeof params["delta"]["text"] === "string"
                ? params["delta"]["text"]
                : "";
          if (delta.length > 0) {
            emittedText += delta;
            channel.push({ delta, type: "text.delta" });
          }
          return;
        }

        if (
          method === "item/reasoning/delta" ||
          method === "item/reasoning/summaryTextDelta"
        ) {
          const delta =
            typeof params["delta"] === "string"
              ? params["delta"]
              : isPlainRecord(params["delta"]) &&
                  typeof params["delta"]["text"] === "string"
                ? params["delta"]["text"]
                : "";
          if (delta.length > 0) {
            emittedThinking += delta;
            channel.push({ delta, type: "thinking.delta" });
          }
          return;
        }

        if (method === "thread/tokenUsage/updated") {
          const tokenUsage = isPlainRecord(params["tokenUsage"])
            ? params["tokenUsage"]
            : params;
          mergeNativeUsage(usage, tokenUsage["last"] ?? tokenUsage);
          return;
        }

        if (method === "item/started" || method === "item/completed") {
          const item = isPlainRecord(params["item"]) ? params["item"] : params;
          const itemType =
            typeof item["type"] === "string" ? item["type"] : undefined;
          if (
            method === "item/completed" &&
            (itemType === "agentMessage" || itemType === "agent_message")
          ) {
            const fullText = extractCodexItemText(item);
            const suffix = unseenSuffix(fullText, emittedText);
            if (suffix.length > 0) {
              emittedText += suffix;
              channel.push({ delta: suffix, type: "text.delta" });
            }
            return;
          }
          if (
            itemType === "commandExecution" ||
            itemType === "fileChange" ||
            itemType === "mcpToolCall"
          ) {
            channel.push({
              activity: {
                ...(typeof item["id"] === "string"
                  ? { callId: item["id"] }
                  : {}),
                status: method === "item/completed" ? "completed" : "started",
                toolName: itemType,
              },
              type: "tool.activity",
            });
          }
          return;
        }

        if (method === "turn/completed") {
          const turnObj = isPlainRecord(params["turn"])
            ? params["turn"]
            : params;
          mergeNativeUsage(usage, params["usage"]);
          mergeNativeUsage(usage, turnObj["usage"]);
          const status =
            typeof turnObj["status"] === "string"
              ? turnObj["status"]
              : "completed";
          if (status === "failed" || params["error"] !== undefined) {
            const rawErr =
              isPlainRecord(params["error"]) &&
              typeof params["error"]["message"] === "string"
                ? params["error"]["message"]
                : typeof params["error"] === "string"
                  ? params["error"]
                  : "Codex turn failed.";
            const classified = classifyCliErrorMessage(rawErr);
            channel.push({
              code: "turn_error",
              message: classified,
              type: "turn.error",
            });
            channel.fail(createClassifiedCliError(classified));
            return;
          }
          if (status === "interrupted") {
            channel.fail(new Error("Provider stream was cancelled."));
            return;
          }
          this.#turnCount += 1;
          this.#lastUsedAt = new Date().toISOString();
          channel.push({
            finishReason: "stop",
            text: emittedText,
            ...(emittedThinking.length > 0
              ? { thinking: emittedThinking }
              : {}),
            threadId,
            type: "turn.completed",
            usage: buildFinalUsage(usage, input.prompt, emittedText, false),
          });
          channel.end();
        }
      },
      onServerRequest: async (id, method, params) => {
        if (
          method === "item/commandExecution/requestApproval" ||
          method === "item/fileChange/requestApproval" ||
          method.endsWith("/requestApproval")
        ) {
          const isCommand = method.includes("commandExecution");
          const toolName = isCommand
            ? "commandExecution"
            : method.includes("fileChange")
              ? "fileChange"
              : method;
          const command = extractCommandFromObject(params);
          const filePaths = extractFilePathsFromObject(params);
          const summary = command
            ? `Codex requests permission to run command: ${command}`
            : filePaths
              ? `Codex requests permission to modify files: ${filePaths.join(", ")}`
              : `Codex requests approval for ${toolName}.`;

          const approvalRequest: NativeCliApprovalRequestV1 = {
            ...(command ? { command } : {}),
            ...(filePaths ? { filePaths } : {}),
            protocol: this.protocol,
            providerId: this.providerId,
            rawParams: sanitiseRawParams(params),
            requestId: String(id),
            summary,
            toolName,
          };

          const decision = await evaluateNativeCliApproval(
            approvalRequest,
            approvalCallback,
            turnController.signal,
            approvalTimeoutMs,
          );
          channel.push({
            decision,
            request: approvalRequest,
            type: "approval.resolved",
          });
          return {
            decision: decision.approved
              ? decision.scope === "session"
                ? "acceptForSession"
                : "accept"
              : "decline",
          };
        }

        throw new Error(`Unsupported Codex server request: ${method}`);
      },
    });

    channel.push({
      protocol: this.protocol,
      providerId: this.providerId,
      threadId,
      type: "session.ready",
    });

    // Dispatch turn/start request; notifications drive streaming until turn/completed.
    const startTurnPromise = rpc
      .request(
        "turn/start",
        {
          approvalPolicy: "on-request",
          cwd: this.workspaceRoot,
          input: [{ text: input.prompt, type: "text" }],
          threadId,
        },
        { signal: turnController.signal, timeoutMs },
      )
      .then(
        (result) => {
          if (isPlainRecord(result)) {
            const turnObj = isPlainRecord(result["turn"])
              ? result["turn"]
              : result;
            if (typeof turnObj["id"] === "string") {
              this.#activeTurnId = turnObj["id"];
            } else if (typeof result["turnId"] === "string") {
              this.#activeTurnId = result["turnId"];
            }
          }
        },
        (error: unknown) => {
          if (!turnController.signal.aborted) {
            channel.fail(
              error instanceof Error
                ? error
                : new Error("Codex turn/start failed."),
            );
          }
        },
      );

    try {
      for await (const event of channel) {
        yield event;
      }
      await startTurnPromise;
    } finally {
      clearTimeout(turnTimer);
      input.signal?.removeEventListener("abort", onExternalAbort);
      turnController.signal.removeEventListener("abort", onTurnAbort);
      this.#activeTurn = false;
      this.#activeTurnId = undefined;
      this.#activeAbortController = undefined;
      this.#lastUsedAt = new Date().toISOString();
      if (!rpc.closed) {
        rpc.setHandlers({
          onClose: () => {
            this.#rpc = undefined;
          },
        });
      } else {
        this.#rpc = undefined;
      }
    }
  }

  async interrupt(): Promise<void> {
    if (this.#rpc && !this.#rpc.closed && this.#threadId) {
      this.#rpc.notify("turn/interrupt", {
        threadId: this.#threadId,
        ...(this.#activeTurnId ? { turnId: this.#activeTurnId } : {}),
      });
    }
    this.#activeAbortController?.abort(new Error("Turn interrupted."));
  }

  async close(): Promise<void> {
    this.#closed = true;
    this.#activeAbortController?.abort(new Error("Native CLI session closed."));
    this.#rpc?.terminate();
    this.#rpc = undefined;
  }
}

function extractCodexThreadId(result: unknown): string | undefined {
  if (!isPlainRecord(result)) return undefined;
  if (isPlainRecord(result["thread"])) {
    const nested = validateSafeSessionId(result["thread"]["id"]);
    if (nested) return nested;
  }
  return (
    validateSafeSessionId(result["threadId"]) ??
    validateSafeSessionId(result["id"])
  );
}

function extractCodexItemText(item: Record<string, unknown>): string {
  if (typeof item["text"] === "string") return item["text"];
  if (Array.isArray(item["content"])) {
    let combined = "";
    for (const part of item["content"]) {
      if (isPlainRecord(part) && typeof part["text"] === "string") {
        combined += part["text"];
      }
    }
    return combined;
  }
  return "";
}

/**
 * Shared ACP (Agent Client Protocol) JSON-RPC 2.0 stdio adapter base used by
 * `AgyAcpSessionAdapterV1` (`agy acp --stdio --sandbox`) and
 * `OpenCodeSessionAdapterV1` (`opencode acp`).
 */
abstract class BaseAcpSessionAdapterV1 implements NativeCliSessionAdapterV1 {
  abstract readonly protocol: "acp-stdio" | "opencode-acp";
  abstract readonly providerId: "antigravity-cli" | "opencode-cli";
  readonly workspaceRoot: string;

  readonly #command: string;
  readonly #options: NativeCliSessionAdapterOptionsV1;
  readonly #platform: NodeJS.Platform;
  readonly #spawnImplementation: LocalCliSpawnImplementation;
  readonly #useSystemTaskkill: boolean;
  readonly #fileExists: (filePath: string) => boolean;
  readonly #explicitModel?: string;
  readonly #readOnly: boolean;
  readonly #reasoningEffort?: string;
  readonly #createdAt: string;

  #rpc?: JsonRpcStdioTransport;
  #sessionId?: string;
  #closed = false;
  #activeTurn = false;
  #turnCount = 0;
  #lastUsedAt: string;
  #activeAbortController?: AbortController;

  protected constructor(
    providerId: "antigravity-cli" | "opencode-cli",
    command: string,
    options: NativeCliSessionAdapterOptionsV1,
  ) {
    const platform = options.platform ?? process.platform;
    assertNativeCliSessionPolicy({
      allowClaudeMcpConnectors: options.allowMcpConnectors,
      allowUnattended: options.allowUnattended,
      guestSession: options.guestSession,
      platform,
      providerId,
      scheduled: options.scheduled,
      unattended: options.unattended,
    });
    this.#command = command;
    this.#useSystemTaskkill = options.spawnImplementation === undefined;
    this.workspaceRoot = validateNativeCliWorkspaceRoot(options.workspaceRoot, {
      checkDirectoryExists: this.#useSystemTaskkill,
      ...(options.fileExists ? { fileExists: options.fileExists } : {}),
    });
    this.#options = options;
    this.#platform = platform;
    this.#spawnImplementation =
      options.spawnImplementation ?? defaultSpawnImplementation;
    this.#fileExists =
      options.fileExists ??
      (options.spawnImplementation ? defaultMissingFile : existsSync);
    this.#explicitModel = resolveExplicitModel(providerId, options.model);
    this.#readOnly = options.readOnly === true;
    this.#reasoningEffort = options.reasoningEffort?.trim() || undefined;
    this.#sessionId = validateSafeSessionId(options.resumeSessionId);
    const nowIso = new Date().toISOString();
    this.#createdAt = nowIso;
    this.#lastUsedAt = nowIso;
  }

  protected abstract buildAcpArgs(
    explicitModel?: string,
    reasoningEffort?: string,
  ): readonly string[];

  getSnapshot(): NativeCliSessionSnapshotV1 {
    return {
      activeTurn: this.#activeTurn,
      closed: this.#closed,
      createdAt: this.#createdAt,
      lastUsedAt: this.#lastUsedAt,
      ...(this.#explicitModel ? { model: this.#explicitModel } : {}),
      protocol: this.protocol,
      providerId: this.providerId,
      ...(this.#sessionId ? { sessionId: this.#sessionId } : {}),
      turnCount: this.#turnCount,
      workspaceRoot: this.workspaceRoot,
    };
  }

  async start(signal?: AbortSignal): Promise<void> {
    assertNativeCliPlatformContainment(this.#platform, this.providerId);
    if (this.#closed) {
      throw new Error("Native CLI session has already been closed.");
    }
    if (this.#rpc && !this.#rpc.closed && this.#sessionId) {
      return;
    }
    if (signal?.aborted) {
      throw providerAbortError(signal);
    }

    const binary = await resolveNativeCliBinary(this.#command, {
      ...(this.#options.env ? { env: this.#options.env } : {}),
      fileExists: this.#fileExists,
      platform: this.#platform,
      ...(this.#options.resolveCommand
        ? { resolveCommand: this.#options.resolveCommand }
        : {}),
      spawnImplementation: this.#spawnImplementation,
      useSystemTaskkill: this.#useSystemTaskkill,
    });
    if (!binary) {
      throw new NativeCliHandshakeError(
        this.providerId,
        this.protocol,
        `${this.#command} CLI binary could not be located on PATH.`,
      );
    }

    const cliArgs = this.buildAcpArgs(
      this.#explicitModel,
      this.#reasoningEffort,
    );
    let transport: NdjsonProcessTransport;
    try {
      transport = spawnNativeProcess(binary, cliArgs, this.workspaceRoot, {
        ...(this.#options.blockedLoopbackPorts
          ? { blockedLoopbackPorts: this.#options.blockedLoopbackPorts }
          : {}),
        containment: this.#options.spawnImplementation ? "off" : "required",
        ...(this.#options.env ? { env: this.#options.env } : {}),
        maxLineBytes: this.#options.maxLineBytes ?? DEFAULT_MAX_LINE_BYTES,
        platform: this.#platform,
        providerId: this.providerId,
        spawnImplementation: this.#spawnImplementation,
        useSystemTaskkill: this.#useSystemTaskkill,
      });
    } catch (error) {
      if (error instanceof NativeCliPolicyError) throw error;
      throw new NativeCliHandshakeError(
        this.providerId,
        this.protocol,
        error instanceof Error
          ? error.message
          : `Failed to spawn ${this.#command} ACP process.`,
      );
    }

    const rpc = new JsonRpcStdioTransport(transport);
    const handshakeTimeoutMs =
      this.#options.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS;

    try {
      await rpc.request(
        "initialize",
        {
          clientCapabilities: {
            fs: { readTextFile: false, writeTextFile: false },
            terminal: false,
          },
          clientInfo: { name: "teyrin", version: "1.0.0" },
          protocolVersion: 1,
        },
        { ...(signal ? { signal } : {}), timeoutMs: handshakeTimeoutMs },
      );

      let resolvedSessionId: string | undefined;
      let sessionResult: unknown;
      if (this.#sessionId) {
        sessionResult = await rpc.request(
          "session/load",
          {
            cwd: this.workspaceRoot,
            mcpServers: [],
            sessionId: this.#sessionId,
          },
          { ...(signal ? { signal } : {}), timeoutMs: handshakeTimeoutMs },
        );
        resolvedSessionId =
          extractAcpSessionId(sessionResult) ?? this.#sessionId;
      } else {
        sessionResult = await rpc.request(
          "session/new",
          {
            cwd: this.workspaceRoot,
            mcpServers: [],
          },
          { ...(signal ? { signal } : {}), timeoutMs: handshakeTimeoutMs },
        );
        resolvedSessionId = extractAcpSessionId(sessionResult);
      }

      if (!resolvedSessionId) {
        throw new Error("ACP server did not return a sessionId.");
      }
      await this.#applyAcpConfigOptions(
        rpc,
        resolvedSessionId,
        sessionResult,
        signal,
        handshakeTimeoutMs,
      );
      await this.#applyAcpReadOnlyMode(
        rpc,
        resolvedSessionId,
        sessionResult,
        signal,
        handshakeTimeoutMs,
      );
      this.#sessionId = resolvedSessionId;
      this.#rpc = rpc;
      this.#lastUsedAt = new Date().toISOString();
    } catch (error) {
      rpc.terminate();
      if (signal?.aborted) {
        throw providerAbortError(signal);
      }
      throw new NativeCliHandshakeError(
        this.providerId,
        this.protocol,
        error instanceof Error ? error.message : "ACP handshake failed.",
      );
    }
  }

  async #applyAcpConfigOptions(
    rpc: JsonRpcStdioTransport,
    sessionId: string,
    result: unknown,
    signal: AbortSignal | undefined,
    timeoutMs: number,
  ): Promise<void> {
    const record = isPlainRecord(result) ? result : undefined;
    const options = Array.isArray(record?.["configOptions"])
      ? record["configOptions"].filter(isPlainRecord)
      : [];
    const findOption = (
      id: string,
      source: readonly Record<string, unknown>[] = options,
    ) => source.find((option) => option["id"] === id);
    const setOption = async (
      configId: string,
      value: string,
    ): Promise<unknown> =>
      await rpc.request(
        "session/set_config_option",
        { configId, sessionId, value },
        { ...(signal ? { signal } : {}), timeoutMs },
      );

    let currentOptions: readonly Record<string, unknown>[] = options;
    if (this.#explicitModel) {
      const modelOption = findOption("model");
      if (modelOption) {
        const values = acpConfigOptionValues(modelOption);
        if (values.length > 0 && !values.includes(this.#explicitModel)) {
          throw new Error(
            `The ${this.providerId} session does not offer the selected model "${this.#explicitModel}".`,
          );
        }
        const modelResult = await setOption("model", this.#explicitModel);
        const updatedOptions = acpConfigOptionsFromResult(modelResult);
        if (updatedOptions.length > 0) currentOptions = updatedOptions;
      } else if (this.providerId === "opencode-cli") {
        throw new Error(
          `The ${this.providerId} ACP session did not advertise model selection; refusing to use its default model.`,
        );
      }
    }

    if (this.#reasoningEffort && this.#reasoningEffort !== "default") {
      const effortOption = findOption("effort", currentOptions);
      if (effortOption) {
        const values = acpConfigOptionValues(effortOption);
        const mapped = mapAcpReasoningEffort(this.#reasoningEffort, values);
        if (!mapped) {
          throw new Error(
            `The ${this.providerId} session does not support reasoning effort "${this.#reasoningEffort}". Available: ${values.join(", ") || "none"}.`,
          );
        }
        await setOption("effort", mapped);
      } else if (this.providerId === "opencode-cli") {
        throw new Error(
          `The ${this.providerId} session model does not support reasoning effort "${this.#reasoningEffort}". Choose a model that supports it or set effort to Default.`,
        );
      }
    }
  }

  async #applyAcpReadOnlyMode(
    rpc: JsonRpcStdioTransport,
    sessionId: string,
    result: unknown,
    signal: AbortSignal | undefined,
    timeoutMs: number,
  ): Promise<void> {
    if (!this.#readOnly) return;
    const options = acpConfigOptionsFromResult(result);
    const modeOption = options.find((option) => option["id"] === "mode");
    const values = modeOption ? acpConfigOptionValues(modeOption) : [];
    if (!values.includes("plan")) {
      throw new Error(
        `The ${this.providerId} session does not advertise a read-only plan mode; refusing to run a read-only step through this engine.`,
      );
    }
    await rpc.request(
      "session/set_mode",
      { modeId: "plan", sessionId },
      { ...(signal ? { signal } : {}), timeoutMs },
    );
  }

  async *sendTurn(
    input: NativeCliTurnInputV1,
  ): AsyncIterable<NativeCliSessionEventV1> {
    assertNativeCliSessionPolicy({
      allowClaudeMcpConnectors: this.#options.allowMcpConnectors,
      allowUnattended: this.#options.allowUnattended,
      guestSession: input.guestSession ?? this.#options.guestSession,
      platform: this.#platform,
      providerId: this.providerId,
      scheduled: input.scheduled ?? this.#options.scheduled,
      unattended: input.unattended ?? this.#options.unattended,
    });
    if (this.#closed) {
      throw new Error("Native CLI session has already been closed.");
    }
    if (this.#activeTurn) {
      throw new Error("A turn is already active on this native CLI session.");
    }

    await this.start(input.signal);
    const rpc = this.#rpc!;
    const sessionId = this.#sessionId!;

    this.#activeTurn = true;
    this.#lastUsedAt = new Date().toISOString();

    const turnController = new AbortController();
    this.#activeAbortController = turnController;

    const timeoutMs =
      input.timeoutMs ?? this.#options.turnTimeoutMs ?? DEFAULT_TURN_TIMEOUT_MS;
    const turnTimer = setTimeout(() => {
      turnController.abort(
        createClassifiedCliError("Provider request timed out."),
      );
    }, timeoutMs);

    const onExternalAbort = () => {
      turnController.abort(
        input.signal?.reason ?? new Error("Provider stream was cancelled."),
      );
    };
    input.signal?.addEventListener("abort", onExternalAbort, { once: true });
    if (input.signal?.aborted) onExternalAbort();

    const channel = new AsyncEventChannel<NativeCliSessionEventV1>();
    const onTurnAbort = () => {
      if (!rpc.closed) {
        rpc.notify("session/cancel", { sessionId });
      }
      channel.fail(providerAbortError(turnController.signal));
    };
    turnController.signal.addEventListener("abort", onTurnAbort, {
      once: true,
    });

    let emittedText = "";
    let emittedThinking = "";
    const usage: MutableUsage = {};
    const approvalCallback =
      input.onApprovalRequest ?? this.#options.defaultOnApprovalRequest;
    const approvalTimeoutMs =
      input.approvalTimeoutMs ??
      this.#options.approvalTimeoutMs ??
      DEFAULT_APPROVAL_TIMEOUT_MS;

    rpc.setHandlers({
      onClose: () => {
        if (turnController.signal.aborted) return;
        const detail = rpc.stderrText.trim();
        const classified = detail
          ? classifyCliErrorMessage(detail)
          : "Provider request failed: unavailable.";
        channel.fail(
          createClassifiedCliError(
            classified === "Provider emitted an in-stream error."
              ? "Provider request failed: unavailable."
              : classified,
          ),
        );
      },
      onNotification: (method, params) => {
        if (turnController.signal.aborted) return;
        if (method !== "session/update") return;

        mergeNativeUsage(usage, params["usage"]);
        const update = isPlainRecord(params["update"])
          ? params["update"]
          : params;
        mergeNativeUsage(usage, update["usage"]);

        const kind = update["sessionUpdate"] ?? update["type"];
        if (kind === "agent_message_chunk") {
          const text = extractAcpChunkText(update);
          if (text.length > 0) {
            emittedText += text;
            channel.push({ delta: text, type: "text.delta" });
          }
          return;
        }
        if (kind === "agent_thought_chunk") {
          const thought = extractAcpChunkText(update);
          if (thought.length > 0) {
            emittedThinking += thought;
            channel.push({ delta: thought, type: "thinking.delta" });
          }
          return;
        }
        if (kind === "tool_call" || kind === "tool_call_update") {
          const rawStatus =
            typeof update["status"] === "string" ? update["status"] : "running";
          const status =
            rawStatus === "completed" || rawStatus === "done"
              ? "completed"
              : rawStatus === "failed" || rawStatus === "error"
                ? "failed"
                : rawStatus === "pending" || rawStatus === "started"
                  ? "started"
                  : "running";
          const toolName =
            typeof update["kind"] === "string"
              ? update["kind"]
              : typeof update["title"] === "string"
                ? update["title"]
                : "tool";
          channel.push({
            activity: {
              ...(typeof update["toolCallId"] === "string"
                ? { callId: update["toolCallId"] }
                : {}),
              status,
              ...(typeof update["title"] === "string"
                ? { title: update["title"] }
                : {}),
              toolName,
            },
            type: "tool.activity",
          });
        }
      },
      onServerRequest: async (id, method, params) => {
        if (method === "session/request_permission") {
          const toolCall = isPlainRecord(params["toolCall"])
            ? params["toolCall"]
            : {};
          const rawInput = isPlainRecord(toolCall["rawInput"])
            ? toolCall["rawInput"]
            : toolCall;
          const toolName =
            typeof toolCall["kind"] === "string"
              ? toolCall["kind"]
              : typeof toolCall["title"] === "string"
                ? toolCall["title"]
                : "tool";
          const command =
            extractCommandFromObject(rawInput) ??
            extractCommandFromObject(toolCall);
          const filePaths =
            extractFilePathsFromObject(toolCall) ??
            extractFilePathsFromObject(rawInput);
          const summary =
            typeof toolCall["title"] === "string" &&
            toolCall["title"].trim().length > 0
              ? toolCall["title"].trim()
              : command
                ? `${this.providerId} requests permission to run: ${command}`
                : filePaths
                  ? `${this.providerId} requests permission for ${toolName} on ${filePaths.join(", ")}`
                  : `${this.providerId} requests permission for ${toolName}.`;

          const approvalRequest: NativeCliApprovalRequestV1 = {
            ...(command ? { command } : {}),
            ...(filePaths ? { filePaths } : {}),
            protocol: this.protocol,
            providerId: this.providerId,
            rawParams: sanitiseRawParams(params),
            requestId:
              typeof toolCall["toolCallId"] === "string"
                ? toolCall["toolCallId"]
                : String(id),
            summary,
            toolName,
          };

          const decision = await evaluateNativeCliApproval(
            approvalRequest,
            approvalCallback,
            turnController.signal,
            approvalTimeoutMs,
          );
          channel.push({
            decision,
            request: approvalRequest,
            type: "approval.resolved",
          });

          const optionId = selectAcpPermissionOptionId(
            params["options"],
            decision,
          );
          return {
            outcome: {
              optionId,
              outcome: "selected",
            },
          };
        }

        throw new Error(`Unsupported ACP server request: ${method}`);
      },
    });

    channel.push({
      protocol: this.protocol,
      providerId: this.providerId,
      sessionId,
      type: "session.ready",
    });

    const promptPromise = rpc
      .request(
        "session/prompt",
        {
          prompt: [{ text: input.prompt, type: "text" }],
          sessionId,
        },
        { signal: turnController.signal, timeoutMs },
      )
      .then(
        (result) => {
          if (turnController.signal.aborted) return;
          const record = isPlainRecord(result) ? result : {};
          mergeNativeUsage(usage, record["usage"]);
          const stopReason =
            typeof record["stopReason"] === "string"
              ? record["stopReason"]
              : "end_turn";
          if (stopReason === "cancelled") {
            channel.fail(new Error("Provider stream was cancelled."));
            return;
          }
          if (
            typeof record["text"] === "string" &&
            record["text"].length > 0 &&
            emittedText.length === 0
          ) {
            emittedText = record["text"];
            channel.push({ delta: record["text"], type: "text.delta" });
          }
          this.#turnCount += 1;
          this.#lastUsedAt = new Date().toISOString();
          const finishReason: ModelFinishReason =
            stopReason === "max_tokens" ? "length" : "stop";
          channel.push({
            finishReason,
            sessionId,
            text: emittedText,
            ...(emittedThinking.length > 0
              ? { thinking: emittedThinking }
              : {}),
            type: "turn.completed",
            usage: buildFinalUsage(usage, input.prompt, emittedText, false),
          });
          channel.end();
        },
        (error: unknown) => {
          if (!turnController.signal.aborted) {
            channel.fail(
              error instanceof Error
                ? error
                : new Error("ACP session/prompt failed."),
            );
          }
        },
      );

    try {
      for await (const event of channel) {
        yield event;
      }
      await promptPromise;
    } finally {
      clearTimeout(turnTimer);
      input.signal?.removeEventListener("abort", onExternalAbort);
      turnController.signal.removeEventListener("abort", onTurnAbort);
      this.#activeTurn = false;
      this.#activeAbortController = undefined;
      this.#lastUsedAt = new Date().toISOString();
      if (!rpc.closed) {
        rpc.setHandlers({
          onClose: () => {
            this.#rpc = undefined;
          },
        });
      } else {
        this.#rpc = undefined;
      }
    }
  }

  async interrupt(): Promise<void> {
    if (this.#rpc && !this.#rpc.closed && this.#sessionId) {
      this.#rpc.notify("session/cancel", { sessionId: this.#sessionId });
    }
    this.#activeAbortController?.abort(new Error("Turn interrupted."));
  }

  async close(): Promise<void> {
    this.#closed = true;
    this.#activeAbortController?.abort(new Error("Native CLI session closed."));
    this.#rpc?.terminate();
    this.#rpc = undefined;
  }
}

function extractAcpSessionId(result: unknown): string | undefined {
  if (!isPlainRecord(result)) return undefined;
  return (
    validateSafeSessionId(result["sessionId"]) ??
    validateSafeSessionId(result["id"])
  );
}

function acpConfigOptionsFromResult(
  result: unknown,
): readonly Record<string, unknown>[] {
  if (!isPlainRecord(result)) return [];
  const options = result["configOptions"];
  return Array.isArray(options) ? options.filter(isPlainRecord) : [];
}

function acpConfigOptionValues(
  option: Record<string, unknown>,
): readonly string[] {
  const raw = option["options"];
  if (!Array.isArray(raw)) return [];
  const values: string[] = [];
  for (const entry of raw) {
    if (!isPlainRecord(entry)) continue;
    if (typeof entry["value"] === "string") {
      values.push(entry["value"]);
      continue;
    }
    const grouped = entry["options"];
    if (!Array.isArray(grouped)) continue;
    for (const nested of grouped) {
      if (isPlainRecord(nested) && typeof nested["value"] === "string") {
        values.push(nested["value"]);
      }
    }
  }
  return values;
}

function mapAcpReasoningEffort(
  requested: string,
  available: readonly string[],
): string | undefined {
  const normalized = requested.trim().toLowerCase();
  if (available.includes(normalized)) return normalized;
  if (normalized === "xhigh" && available.includes("max")) return "max";
  if (normalized === "max" && available.includes("xhigh")) return "xhigh";
  return undefined;
}

function extractAcpChunkText(update: Record<string, unknown>): string {
  if (isPlainRecord(update["content"])) {
    const contentText = update["content"]["text"];
    if (typeof contentText === "string") return contentText;
  }
  if (typeof update["text"] === "string") return update["text"];
  if (typeof update["delta"] === "string") return update["delta"];
  return "";
}

function selectAcpPermissionOptionId(
  rawOptions: unknown,
  decision: NativeCliApprovalDecisionV1,
): string {
  const options = Array.isArray(rawOptions)
    ? rawOptions.filter((entry): entry is Record<string, unknown> =>
        isPlainRecord(entry),
      )
    : [];
  const findByKind = (kind: string): string | undefined => {
    const match = options.find((opt) => opt["kind"] === kind);
    return typeof match?.["optionId"] === "string"
      ? match["optionId"]
      : undefined;
  };
  if (decision.approved) {
    if (decision.scope === "session") {
      return (
        findByKind("allow_always") ?? findByKind("allow_once") ?? "allow_once"
      );
    }
    return findByKind("allow_once") ?? "allow_once";
  }
  return (
    findByKind("reject_once") ?? findByKind("reject_always") ?? "reject_once"
  );
}

/**
 * Native ACP session adapter for Google Antigravity CLI
 * (`agy acp --stdio --sandbox --add-dir <workspaceRoot>`).
 * Never passes `--dangerously-skip-permissions`.
 */
export class AgyAcpSessionAdapterV1 extends BaseAcpSessionAdapterV1 {
  readonly protocol = "acp-stdio" as const;
  readonly providerId = "antigravity-cli" as const;

  constructor(options: NativeCliSessionAdapterOptionsV1) {
    super("antigravity-cli", "agy", options);
  }

  protected buildAcpArgs(
    explicitModel?: string,
    reasoningEffort?: string,
  ): readonly string[] {
    return [
      "acp",
      "--stdio",
      "--sandbox",
      "--add-dir",
      this.workspaceRoot,
      ...(explicitModel ? ["--model", explicitModel] : []),
      ...(reasoningEffort && reasoningEffort !== "default"
        ? ["--effort", reasoningEffort === "xhigh" ? "max" : reasoningEffort]
        : []),
    ];
  }
}

/**
 * Native ACP session adapter for OpenCode (`opencode acp`) serving as Teyrin's
 * optional open-harness benchmark control.
 */
export class OpenCodeSessionAdapterV1 extends BaseAcpSessionAdapterV1 {
  readonly protocol = "opencode-acp" as const;
  readonly providerId = OPENCODE_CLI_PROVIDER_ID;

  constructor(options: NativeCliSessionAdapterOptionsV1) {
    super(OPENCODE_CLI_PROVIDER_ID, "opencode", options);
  }

  protected buildAcpArgs(
    explicitModel?: string,
    reasoningEffort?: string,
  ): readonly string[] {
    // `opencode acp` does not accept `--model` or `--effort`; the model and
    // effort are applied through ACP `session/set_config_option` after the
    // session is created. The base adapter owns that handshake.
    void explicitModel;
    void reasoningEffort;
    return ["acp"];
  }
}

/**
 * Factory creating the appropriate native interactive CLI session adapter for
 * a supported provider.
 */
export function createNativeCliSessionAdapter(
  providerId: NativeCliSessionProviderIdV1,
  options: NativeCliSessionAdapterOptionsV1,
): NativeCliSessionAdapterV1 {
  assertNativeCliPlatformContainment(
    options.platform ?? process.platform,
    providerId,
  );
  switch (providerId) {
    case "claude-cli":
      return new ClaudeStreamJsonSessionAdapterV1(options);
    case "codex-cli":
      return new CodexAppServerSessionAdapterV1(options);
    case "antigravity-cli":
      return new AgyAcpSessionAdapterV1(options);
    case "opencode-cli":
      return new OpenCodeSessionAdapterV1(options);
    case "gemini-cli":
      throw new NativeCliPolicyError(
        "unsupported_provider",
        'Provider "gemini-cli" does not have a native interactive CLI session adapter.',
      );
  }
}

interface PooledSessionEntry {
  readonly adapter: NativeCliSessionAdapterV1;
  readonly conversationId: string;
  readonly createdAtMs: number;
  lastUsedAtMs: number;
  readonly sessionKey: string;
}

/**
 * Manages persistent native interactive CLI sessions keyed by
 * `(conversationId, providerId, workspaceRoot)` so multi-turn conversations
 * preserve prompt caching and session/thread IDs with bounded concurrency and
 * automatic idle eviction.
 */
export class NativeCliSessionPoolV1 {
  readonly #entries = new Map<string, PooledSessionEntry>();
  readonly #blockedLoopbackPorts?:
    readonly number[] | (() => readonly number[]);
  readonly #maxConcurrentSessions: number;
  readonly #idleTtlMs: number;
  readonly #now: () => number;
  readonly #sweepTimer?: ReturnType<typeof setInterval>;

  constructor(options?: NativeCliSessionPoolOptionsV1) {
    this.#blockedLoopbackPorts = options?.blockedLoopbackPorts;
    this.#maxConcurrentSessions = Math.max(
      1,
      options?.maxConcurrentSessions ?? DEFAULT_POOL_MAX_CONCURRENT,
    );
    this.#idleTtlMs = Math.max(
      1,
      options?.idleTtlMs ?? DEFAULT_POOL_IDLE_TTL_MS,
    );
    this.#now = options?.now ?? (() => Date.now());
    if (options?.sweepIntervalMs !== undefined && options.sweepIntervalMs > 0) {
      this.#sweepTimer = setInterval(() => {
        void this.evictIdleSessions();
      }, options.sweepIntervalMs);
      this.#sweepTimer.unref();
    }
  }

  get size(): number {
    return this.#entries.size;
  }

  getSession(
    key: NativeCliSessionKeyPartsV1 | string,
  ): NativeCliSessionAdapterV1 | undefined {
    const resolvedKey =
      typeof key === "string" ? key : nativeCliSessionKey(key);
    const entry = this.#entries.get(resolvedKey);
    if (!entry) return undefined;
    if (entry.adapter.getSnapshot().closed) {
      this.#entries.delete(resolvedKey);
      return undefined;
    }
    return entry.adapter;
  }

  async getOrCreateSession(
    keyParts: NativeCliSessionKeyPartsV1,
    adapterOptions: Omit<NativeCliSessionAdapterOptionsV1, "workspaceRoot">,
  ): Promise<{
    readonly adapter: NativeCliSessionAdapterV1;
    readonly reused: boolean;
    readonly sessionKey: string;
  }> {
    assertNativeCliPlatformContainment(
      adapterOptions.platform ?? process.platform,
      keyParts.providerId,
    );
    const nowMs = this.#now();
    await this.evictIdleSessions(nowMs);

    const sessionKey = nativeCliSessionKey(keyParts);
    const existing = this.#entries.get(sessionKey);
    const requestedExplicitModel = resolveExplicitModel(
      keyParts.providerId,
      adapterOptions.model,
    );
    if (existing && !existing.adapter.getSnapshot().closed) {
      const existingSnap = existing.adapter.getSnapshot();
      const modelChanged =
        adapterOptions.model !== undefined &&
        existingSnap.model !== requestedExplicitModel;
      const mcpModeChanged =
        keyParts.providerId === "claude-cli" &&
        (existingSnap.allowMcpConnectors === true) !==
          (adapterOptions.allowMcpConnectors === true);
      if ((!modelChanged && !mcpModeChanged) || existingSnap.activeTurn) {
        existing.lastUsedAtMs = nowMs;
        return { adapter: existing.adapter, reused: true, sessionKey };
      }
      this.#entries.delete(sessionKey);
      await existing.adapter.close();
    } else if (existing) {
      this.#entries.delete(sessionKey);
    }

    if (this.#entries.size >= this.#maxConcurrentSessions) {
      const evicted = await this.#evictOldestIdleSession();
      if (!evicted) {
        throw new NativeCliPolicyError(
          "capacity_exceeded",
          `Native CLI session pool limit reached (${this.#maxConcurrentSessions} active sessions).`,
        );
      }
    }

    const poolBlockedPorts =
      typeof this.#blockedLoopbackPorts === "function"
        ? this.#blockedLoopbackPorts()
        : this.#blockedLoopbackPorts;
    const blockedLoopbackPorts =
      adapterOptions.blockedLoopbackPorts || poolBlockedPorts
        ? [
            ...(poolBlockedPorts ?? []),
            ...(adapterOptions.blockedLoopbackPorts ?? []),
          ]
        : undefined;
    const adapter = createNativeCliSessionAdapter(keyParts.providerId, {
      ...adapterOptions,
      ...(blockedLoopbackPorts ? { blockedLoopbackPorts } : {}),
      workspaceRoot: keyParts.workspaceRoot,
    });
    this.#entries.set(sessionKey, {
      adapter,
      conversationId: keyParts.conversationId,
      createdAtMs: nowMs,
      lastUsedAtMs: nowMs,
      sessionKey,
    });
    return { adapter, reused: false, sessionKey };
  }

  touch(key: NativeCliSessionKeyPartsV1 | string): void {
    const resolvedKey =
      typeof key === "string" ? key : nativeCliSessionKey(key);
    const entry = this.#entries.get(resolvedKey);
    if (entry) {
      entry.lastUsedAtMs = this.#now();
    }
  }

  async evictIdleSessions(nowMs: number = this.#now()): Promise<number> {
    const toClose: PooledSessionEntry[] = [];
    for (const [key, entry] of this.#entries.entries()) {
      const snapshot = entry.adapter.getSnapshot();
      if (snapshot.closed) {
        this.#entries.delete(key);
        continue;
      }
      if (
        !snapshot.activeTurn &&
        nowMs - entry.lastUsedAtMs >= this.#idleTtlMs
      ) {
        this.#entries.delete(key);
        toClose.push(entry);
      }
    }
    await Promise.allSettled(toClose.map((entry) => entry.adapter.close()));
    return toClose.length;
  }

  async interrupt(key: NativeCliSessionKeyPartsV1 | string): Promise<boolean> {
    const resolvedKey =
      typeof key === "string" ? key : nativeCliSessionKey(key);
    const entry = this.#entries.get(resolvedKey);
    if (!entry) return false;
    await entry.adapter.interrupt();
    return true;
  }

  async closeSession(
    key: NativeCliSessionKeyPartsV1 | string,
  ): Promise<boolean> {
    const resolvedKey =
      typeof key === "string" ? key : nativeCliSessionKey(key);
    const entry = this.#entries.get(resolvedKey);
    if (!entry) return false;
    this.#entries.delete(resolvedKey);
    await entry.adapter.close();
    return true;
  }

  async closeAll(): Promise<void> {
    if (this.#sweepTimer) {
      clearInterval(this.#sweepTimer);
    }
    const entries = [...this.#entries.values()];
    this.#entries.clear();
    await Promise.allSettled(entries.map((entry) => entry.adapter.close()));
  }

  listActiveSessions(): readonly NativeCliActiveSessionViewV1[] {
    const views: NativeCliActiveSessionViewV1[] = [];
    for (const entry of this.#entries.values()) {
      const snap = entry.adapter.getSnapshot();
      if (snap.closed) continue;
      views.push({
        activeTurn: snap.activeTurn,
        conversationId: entry.conversationId,
        createdAt: snap.createdAt,
        lastUsedAt: snap.lastUsedAt,
        ...(snap.model ? { model: snap.model } : {}),
        protocol: snap.protocol,
        providerId: snap.providerId,
        ...(snap.sessionId ? { sessionId: snap.sessionId } : {}),
        sessionKey: entry.sessionKey,
        ...(snap.threadId ? { threadId: snap.threadId } : {}),
        turnCount: snap.turnCount,
        workspaceRoot: snap.workspaceRoot,
      });
    }
    return views;
  }

  async #evictOldestIdleSession(): Promise<boolean> {
    let oldest: PooledSessionEntry | undefined;
    for (const entry of this.#entries.values()) {
      if (entry.adapter.getSnapshot().activeTurn) continue;
      if (!oldest || entry.lastUsedAtMs < oldest.lastUsedAtMs) {
        oldest = entry;
      }
    }
    if (!oldest) return false;
    this.#entries.delete(oldest.sessionKey);
    await oldest.adapter.close();
    return true;
  }
}

function validateNativeProviderRequest(
  policy: ModelExecutionPolicyV2,
  request: ModelRequest,
  effectiveLimits: ModelExecutionPolicyV2["limits"],
): void {
  assertModelRequest(request);
  const { endpointProfile } = policy;
  if (!endpointProfile.permittedModels.includes(request.model)) {
    throw new TypeError("Model is not approved by the endpoint profile.");
  }
  for (const classification of request.requirements.dataClassifications) {
    if (
      !policy.dataPolicy.allowedClassifications.includes(classification) ||
      !endpointProfile.dataHandling.acceptedClassifications.includes(
        classification,
      )
    ) {
      throw new TypeError(
        `Provider endpoint is not eligible for ${classification} data.`,
      );
    }
  }
  if (
    request.requirements.zeroRetention === true &&
    (!policy.dataPolicy.zeroRetentionRequired ||
      !endpointProfile.dataHandling.zeroRetention)
  ) {
    throw new TypeError(
      "Provider endpoint does not satisfy requested zero retention.",
    );
  }
  if (estimateRequestTokens(request) > effectiveLimits.maxPromptTokens) {
    throw new Error("Provider prompt exceeds approved token limit.");
  }
}

function formatNativeTurnPrompt(
  request: ModelRequest,
  isFollowUpTurn: boolean,
): string {
  if (!isFollowUpTurn) {
    return formatModelRequestAsCliPrompt(request);
  }
  // On follow-up turns in a live persistent session, send only the latest user
  // message text so the native CLI keeps its prompt cache warm.
  for (let i = request.messages.length - 1; i >= 0; i -= 1) {
    const msg = request.messages[i];
    if (msg && msg.role === "user") {
      const textParts = msg.content
        .filter((block) => block.type === "text")
        .map((block) => block.text)
        .filter((text) => text.length > 0);
      if (textParts.length > 0) {
        return textParts.join("\n").trim();
      }
    }
  }
  return formatModelRequestAsCliPrompt(request);
}

/**
 * Bridges a pooled native interactive CLI/ACP session adapter onto Teyrin's
 * standard `ProviderAdapter` interface (`ModelEvent` stream) with automatic
 * fallback to the existing one-shot `createLocalCliAdapter` if the native
 * interactive handshake fails.
 */
export function createNativeCliProviderAdapter(
  options: NativeCliProviderAdapterOptionsV1,
): ProviderAdapter {
  const { policy, providerId } = options;
  const platform = options.platform ?? process.platform;
  assertModelExecutionPolicyV2(policy);
  assertNativeCliSessionPolicy({
    allowClaudeMcpConnectors: options.allowMcpConnectors,
    allowUnattended: options.allowUnattended,
    guestSession: options.guestSession,
    platform,
    providerId,
    scheduled: options.scheduled,
    unattended: options.unattended,
  });

  const validatedWorkspaceRoot = validateNativeCliWorkspaceRoot(
    options.workspaceRoot,
    {
      checkDirectoryExists: options.spawnImplementation === undefined,
      ...(options.fileExists ? { fileExists: options.fileExists } : {}),
    },
  );

  const pool = options.sessionPool ?? new NativeCliSessionPoolV1();
  const route: ProviderRoute = {
    endpoint: policy.endpointProfile.endpoint,
    id: policy.endpointProfile.id,
    kind: "direct",
  };

  let cachedFallback: ProviderAdapter | undefined = options.fallbackAdapter;
  const resolveFallback = (): ProviderAdapter | undefined => {
    assertNativeCliPlatformContainment(platform, providerId);
    if (options.fallbackToOneShot === false) return undefined;
    if (cachedFallback) return cachedFallback;
    if (!isLocalCliProviderId(providerId)) return undefined;
    cachedFallback = createLocalCliAdapter({
      ...(options.env ? { env: options.env } : {}),
      ...(options.fileExists ? { fileExists: options.fileExists } : {}),
      platform,
      policy,
      providerId: providerId as LocalCliProviderId,
      ...(options.resolveCommand
        ? { resolveCommand: options.resolveCommand }
        : {}),
      ...(options.spawnImplementation
        ? { spawnImplementation: options.spawnImplementation }
        : {}),
      ...(options.timeoutMs !== undefined
        ? { timeoutMs: options.timeoutMs }
        : {}),
      ...(options.toolCallNonce
        ? { toolCallNonce: options.toolCallNonce }
        : {}),
    });
    return cachedFallback;
  };

  return {
    route,
    async *stream(
      request,
      credentials,
      streamOptions,
    ): AsyncIterable<ModelEvent> {
      const effectiveLimits = effectiveInvocationLimits(
        policy.limits,
        streamOptions,
      );
      validateNativeProviderRequest(policy, request, effectiveLimits);
      assertNativeCliSessionPolicy({
        allowClaudeMcpConnectors: options.allowMcpConnectors,
        allowUnattended: options.allowUnattended,
        guestSession: options.guestSession,
        platform,
        providerId,
        scheduled: options.scheduled,
        unattended: options.unattended,
      });

      const nativeProtocol = nativeSessionProtocolFor(providerId);
      if (!nativeProtocol) {
        const fallback = resolveFallback();
        if (!fallback) {
          throw new NativeCliPolicyError(
            "unsupported_provider",
            `Provider "${providerId}" has no native session protocol and fallback is disabled.`,
          );
        }
        yield* fallback.stream(request, credentials, streamOptions);
        return;
      }

      const conversationId = options.conversationId ?? request.taskId;
      const keyParts: NativeCliSessionKeyPartsV1 = {
        conversationId,
        providerId,
        workspaceRoot: validatedWorkspaceRoot,
      };
      const zeroRetention = request.requirements.zeroRetention === true;

      const { adapter, sessionKey } = await pool.getOrCreateSession(keyParts, {
        ...(options.allowMcpConnectors !== undefined
          ? { allowMcpConnectors: options.allowMcpConnectors }
          : {}),
        ...(options.allowUnattended !== undefined
          ? { allowUnattended: options.allowUnattended }
          : {}),
        ...(options.approvalTimeoutMs !== undefined
          ? { approvalTimeoutMs: options.approvalTimeoutMs }
          : {}),
        ...(options.blockedLoopbackPorts
          ? { blockedLoopbackPorts: options.blockedLoopbackPorts }
          : {}),
        ...(options.onApprovalRequest
          ? { defaultOnApprovalRequest: options.onApprovalRequest }
          : {}),
        ...(options.env ? { env: options.env } : {}),
        ...(options.fileExists ? { fileExists: options.fileExists } : {}),
        ...(options.guestSession !== undefined
          ? { guestSession: options.guestSession }
          : {}),
        ...(options.handshakeTimeoutMs !== undefined
          ? { handshakeTimeoutMs: options.handshakeTimeoutMs }
          : {}),
        maxLineBytes: effectiveLimits.maxLineBytes,
        maxBytesPerTurn: effectiveLimits.maxBytes,
        model: request.model,
        ...(options.readOnly ? { readOnly: true } : {}),
        ...(options.reasoningEffort
          ? { reasoningEffort: options.reasoningEffort }
          : {}),
        ...(options.platform ? { platform: options.platform } : {}),
        ...(options.resolveCommand
          ? { resolveCommand: options.resolveCommand }
          : {}),
        ...(!zeroRetention && options.resumeSessionId
          ? { resumeSessionId: options.resumeSessionId }
          : {}),
        ...(!zeroRetention && options.resumeThreadId
          ? { resumeThreadId: options.resumeThreadId }
          : {}),
        ...(options.sandboxMode ? { sandboxMode: options.sandboxMode } : {}),
        ...(options.scheduled !== undefined
          ? { scheduled: options.scheduled }
          : {}),
        ...(options.spawnImplementation
          ? { spawnImplementation: options.spawnImplementation }
          : {}),
        ...(options.startupProbeMs !== undefined
          ? { startupProbeMs: options.startupProbeMs }
          : {}),
        turnTimeoutMs: Math.min(
          effectiveLimits.timeoutMs,
          options.timeoutMs ?? DEFAULT_TURN_TIMEOUT_MS,
        ),
        ...(options.unattended !== undefined
          ? { unattended: options.unattended }
          : {}),
      });

      const isFollowUpTurn = adapter.getSnapshot().turnCount > 0;

      // Attempt startup handshake before emitting response.started so that a
      // handshake failure can cleanly fall back to one-shot local-cli mode.
      try {
        await adapter.start(streamOptions?.signal);
      } catch (error) {
        await pool.closeSession(sessionKey);
        if (
          error instanceof NativeCliHandshakeError &&
          !streamOptions?.signal?.aborted
        ) {
          const fallback = resolveFallback();
          if (fallback) {
            yield* fallback.stream(request, credentials, streamOptions);
            return;
          }
        }
        throw error;
      }

      const providerStarted = {
        requestId: request.id,
        type: "response.started" as const,
      };
      assertModelProviderEventV2(providerStarted);
      const started = {
        model: request.model,
        occurredAt: new Date().toISOString(),
        provider: route.id,
        requestId: request.id,
        type: "response.started" as const,
      };
      assertModelEvent(started);
      yield started;

      const promptText = formatNativeTurnPrompt(request, isFollowUpTurn);
      let textDeltaIndex = 0;
      let thinkingDeltaIndex = 0;
      let completedEvent:
        | Extract<NativeCliSessionEventV1, { type: "turn.completed" }>
        | undefined;

      for await (const nativeEvent of adapter.sendTurn({
        ...(options.approvalTimeoutMs !== undefined
          ? { approvalTimeoutMs: options.approvalTimeoutMs }
          : {}),
        ...(options.blockedLoopbackPorts
          ? { blockedLoopbackPorts: options.blockedLoopbackPorts }
          : {}),
        ...(options.guestSession !== undefined
          ? { guestSession: options.guestSession }
          : {}),
        ...(options.onApprovalRequest
          ? { onApprovalRequest: options.onApprovalRequest }
          : {}),
        prompt: promptText,
        ...(options.scheduled !== undefined
          ? { scheduled: options.scheduled }
          : {}),
        ...(streamOptions?.signal ? { signal: streamOptions.signal } : {}),
        timeoutMs: Math.min(
          effectiveLimits.timeoutMs,
          options.timeoutMs ?? DEFAULT_TURN_TIMEOUT_MS,
        ),
        ...(options.unattended !== undefined
          ? { unattended: options.unattended }
          : {}),
      })) {
        options.onNativeEvent?.(nativeEvent);
        if (nativeEvent.type === "thinking.delta") {
          const thinkingEvent = {
            delta: nativeEvent.delta,
            index: thinkingDeltaIndex,
            requestId: request.id,
            type: "thinking_delta" as const,
          };
          thinkingDeltaIndex += 1;
          assertModelEvent(thinkingEvent);
          yield thinkingEvent;
        } else if (nativeEvent.type === "text.delta") {
          const providerDelta = {
            delta: nativeEvent.delta,
            index: textDeltaIndex,
            requestId: request.id,
            type: "response.delta" as const,
          };
          assertModelProviderEventV2(providerDelta);
          const deltaEvent = {
            delta: { text: nativeEvent.delta, type: "text" as const },
            index: textDeltaIndex,
            requestId: request.id,
            type: "response.delta" as const,
          };
          textDeltaIndex += 1;
          assertModelEvent(deltaEvent);
          yield deltaEvent;
        } else if (nativeEvent.type === "turn.completed") {
          completedEvent = nativeEvent;
        }
      }

      pool.touch(sessionKey);
      if (zeroRetention) {
        await pool.closeSession(sessionKey);
      }

      if (!completedEvent) {
        throw new Error("Provider returned an empty streaming response.");
      }

      const content: ModelAssistantContentBlock[] = [];
      if (completedEvent.thinking && completedEvent.thinking.length > 0) {
        content.push({
          thinking: completedEvent.thinking,
          type: "thinking",
        });
      }
      content.push({
        text: completedEvent.text,
        type: "text",
      });

      const usage: ModelUsage = {
        ...(completedEvent.usage.cacheCreationTokens !== undefined
          ? { cacheCreationTokens: completedEvent.usage.cacheCreationTokens }
          : {}),
        ...(completedEvent.usage.cacheReadTokens !== undefined
          ? { cacheReadTokens: completedEvent.usage.cacheReadTokens }
          : {}),
        completionTokens: completedEvent.usage.completionTokens,
        promptTokens: completedEvent.usage.promptTokens,
        totalTokens: completedEvent.usage.totalTokens,
      };
      if (
        usage.completionTokens > effectiveLimits.maxCompletionTokens ||
        completionFloor(content, 0) > effectiveLimits.maxCompletionTokens
      ) {
        throw new Error("Provider completion exceeds approved token limit.");
      }

      const providerCompleted = {
        completionTokens: Math.max(1, usage.completionTokens),
        requestId: request.id,
        type: "response.completed" as const,
      };
      assertModelProviderEventV2(providerCompleted);

      const completed = {
        content,
        finishReason: completedEvent.finishReason,
        model: request.model,
        occurredAt: new Date().toISOString(),
        provider: route.id,
        requestId: request.id,
        type: "response.completed" as const,
        usage,
      };
      assertModelEvent(completed);
      yield completed;
    },
  };
}
