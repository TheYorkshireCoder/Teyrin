import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { buildHostCommandEnv } from "./host-command-runner.js";
import { containsSecretPattern } from "./computer-tool-helpers.js";
import { resolveMacOsBinary } from "./macos-path.js";
import { readsAsEnglishV1 } from "./spoken-reply-privacy.js";

export const VOICE_CONFIG_SCHEMA_VERSION = 2 as const;
export const VOICE_CONFIG_FILENAME = "voice-config.json" as const;

export const MAX_VOICE_WAV_BYTES = 15 * 1024 * 1024;
export const MIN_VOICE_WAV_BYTES = 44;
export const MAX_OPENAI_TTS_RESPONSE_BYTES = 20 * 1024 * 1024;

export const MIN_SPEECH_RATE = 0.5;
export const MAX_SPEECH_RATE = 2.0;
export const DEFAULT_SPEECH_RATE = 1.05;

export const MIN_SILENCE_TIMEOUT_MS = 800;
export const MAX_SILENCE_TIMEOUT_MS = 4000;
export const DEFAULT_SILENCE_TIMEOUT_MS = 1600;

export const MAX_SPOKEN_TEXT_CHARS = 3800;

export const VOICE_STT_ENGINES = [
  "auto",
  "local-windows",
  "local-macos",
  "local-linux",
  "openai",
  "gemini",
] as const;
export type VoiceSttEngineV1 = (typeof VOICE_STT_ENGINES)[number];
export type ResolvedVoiceSttEngineV1 = Exclude<VoiceSttEngineV1, "auto">;

/** "auto" is the plan's natural voice when there is one, else the system's. */
export const VOICE_TTS_ENGINES = ["auto", "system", "openai"] as const;
export type VoiceTtsEngineV1 = (typeof VOICE_TTS_ENGINES)[number];
export type ResolvedVoiceTtsEngineV1 = "openai" | "system" | "teyrin";

export const OPENAI_TTS_VOICES = [
  "alloy",
  "nova",
  "shimmer",
  "onyx",
  "echo",
  "fable",
] as const;
export type VoiceOpenAiTtsVoiceV1 = (typeof OPENAI_TTS_VOICES)[number];

export type VoiceSensitivityV1 =
  "public" | "internal" | "confidential" | "restricted";

export type VoiceCloudProviderIdV1 = "openai" | "gemini";

export interface VoiceConfigV1 {
  readonly sttEngine: VoiceSttEngineV1;
  readonly ttsEngine: VoiceTtsEngineV1;
  readonly ttsVoice: string;
  readonly speechRate: number;
  readonly autoSpeakReplies: boolean;
  readonly handsFreeContinuous: boolean;
  readonly silenceTimeoutMs: number;
}

export interface VoiceConfigPatchV1 {
  readonly sttEngine?: VoiceSttEngineV1;
  readonly ttsEngine?: VoiceTtsEngineV1;
  readonly ttsVoice?: string;
  readonly speechRate?: number;
  readonly autoSpeakReplies?: boolean;
  readonly handsFreeContinuous?: boolean;
  readonly silenceTimeoutMs?: number;
}

export interface VoiceTranscribeRequestV1 {
  readonly audioBase64: string;
  readonly mimeType?: string;
  readonly sensitivity?: VoiceSensitivityV1;
  readonly localOnly?: boolean;
  readonly preferredEngine?: VoiceSttEngineV1;
}

export interface VoiceTranscribeResultV1 {
  readonly text: string;
  readonly engine: ResolvedVoiceSttEngineV1;
  readonly localOnlyEnforced: boolean;
  readonly durationMs: number;
  readonly fallbackReason?: string;
}

export interface VoiceSynthesizeRequestV1 {
  readonly text: string;
  readonly sensitivity?: VoiceSensitivityV1;
  readonly localOnly?: boolean;
  readonly preferredEngine?: VoiceTtsEngineV1;
  readonly voice?: string;
  readonly speechRate?: number;
}

export interface VoiceSynthesizeOpenAiResultV1 {
  readonly engine: "openai";
  readonly audioBase64: string;
  readonly mimeType: "audio/mpeg";
  readonly spokenText: string;
  readonly speechRate: number;
  readonly voice: VoiceOpenAiTtsVoiceV1;
  readonly localOnlyEnforced: false;
}

export interface VoiceSynthesizeSystemResultV1 {
  readonly engine: "system";
  readonly spokenText: string;
  readonly speechRate: number;
  readonly preferredVoice: string;
  readonly localOnlyEnforced: boolean;
  readonly fallbackReason?: string;
}

export interface VoiceSynthesizeTeyrinResultV1 {
  readonly engine: "teyrin";
  readonly audioBase64: string;
  readonly mimeType: "audio/mpeg";
  readonly spokenText: string;
  readonly speechRate: number;
  readonly localOnlyEnforced: false;
}

export type VoiceSynthesizeResultV1 =
  | VoiceSynthesizeOpenAiResultV1
  | VoiceSynthesizeSystemResultV1
  | VoiceSynthesizeTeyrinResultV1;

/** Reaches a paid Teyrin plan. The proof stays in the main process. */
export interface VoicePlanAccessV1 {
  readonly bearerToken: string;
  readonly serviceUrl: string;
}

export interface VoiceCapabilityStatusV1 {
  readonly config: VoiceConfigV1;
  readonly localMacOsSttAvailable?: boolean;
  readonly localWindowsSttAvailable: boolean;
  readonly naturalVoiceIncluded: boolean;
  readonly openAiConfigured: boolean;
  readonly geminiConfigured: boolean;
  readonly systemTtsVoices: readonly string[];
  readonly openAiTtsVoices: readonly VoiceOpenAiTtsVoiceV1[];
  readonly effectiveDefaultSttEngine: ResolvedVoiceSttEngineV1;
  readonly effectiveDefaultTtsEngine: ResolvedVoiceTtsEngineV1;
}

export interface WavValidationResultV1 {
  readonly valid: boolean;
  readonly byteLength: number;
  readonly reason?: string;
}

export type VoiceCredentialReaderV1 = (
  providerId: VoiceCloudProviderIdV1,
) => Promise<string | null | undefined> | string | null | undefined;

export type VoiceConfidentialCloudPolicyV1 = (
  providerId: VoiceCloudProviderIdV1,
) => Promise<boolean> | boolean;

export type VoicePowerShellRunnerV1 = (
  script: string,
  options: {
    readonly env?: Record<string, string>;
    readonly timeoutMs: number;
  },
) => Promise<{ readonly stdout: string; readonly stderr: string }>;

export type VoiceMacCommandRunnerV1 = (
  command: string,
  args: readonly string[],
  options: { readonly timeoutMs: number },
) => Promise<{ readonly stdout: string; readonly stderr: string }>;

export interface DesktopVoiceRuntimeOptionsV1 {
  /** Directory for `voice-config.json` (typically Electron `app.getPath("userData")`). */
  readonly userDataDir?: string;
  /** Optional explicit path overriding `<userDataDir>/voice-config.json`. */
  readonly configPath?: string;
  /** Main-process-only credential lookup. Secrets never leave the main process. */
  readonly readProviderCredential?: VoiceCredentialReaderV1;
  /**
   * F01 confidential-cloud opt-in check. Defaults to false so confidential
   * voice audio and replies stay strictly on-device unless explicitly opted in.
   * Restricted and localOnly requests NEVER leave the machine regardless.
   */
  readonly allowConfidentialCloud?: VoiceConfidentialCloudPolicyV1;
  /** Optional fetch implementation override (for testing). */
  readonly fetchImpl?: typeof fetch;
  /** Optional file-exists override (for testing macOS local CLI detection). */
  readonly fileExists?: (filePath: string) => boolean;
  /** Optional macOS command runner override (for testing `/usr/bin/say` & whisper). */
  readonly runMacCommand?: VoiceMacCommandRunnerV1;
  /** Optional whisper.cpp model finder override (for testing). */
  readonly findWhisperModel?: (binary: string) => string | undefined;
  /** Optional PowerShell runner override (for testing). */
  readonly runPowerShell?: VoicePowerShellRunnerV1;
  /** Optional temp directory override for local Windows WAV transcription. */
  readonly tempDir?: string;
  /** Optional platform override (defaults to `process.platform`). */
  readonly platform?: NodeJS.Platform;
  /** Optional Gemini model ID (defaults to `gemini-2.5-flash`). */
  readonly geminiModel?: string;
  /** Optional HTTP request timeout in milliseconds (defaults to 45000). */
  readonly requestTimeoutMs?: number;
  /** The owner's paid plan, when it includes the natural voice. */
  readonly getPlanAccess?: () => Promise<VoicePlanAccessV1 | undefined>;
  /** The computer's language, such as "en-GB". */
  readonly localeTag?: () => string;
  /** Optional local Windows STT timeout in milliseconds (defaults to 30000). */
  readonly localSttTimeoutMs?: number;
  /** Optional Windows capability probe cache TTL in ms (defaults to 60000). */
  readonly capabilityCacheTtlMs?: number;
  /** Optional clock override (for testing). */
  readonly now?: () => number;
}

export const DEFAULT_VOICE_CONFIG_V1: VoiceConfigV1 = Object.freeze({
  sttEngine: "auto",
  ttsEngine: "auto",
  ttsVoice: "",
  speechRate: DEFAULT_SPEECH_RATE,
  // Someone who talks to Teyrin expects to hear it answer, as on a phone.
  autoSpeakReplies: true,
  handsFreeContinuous: false,
  silenceTimeoutMs: DEFAULT_SILENCE_TIMEOUT_MS,
});

const OPENAI_TRANSCRIPTIONS_URL =
  "https://api.openai.com/v1/audio/transcriptions";
const PLAN_SPEECH_TIMEOUT_MS = 8_000;
const OPENAI_SPEECH_URL = "https://api.openai.com/v1/audio/speech";
const GEMINI_HOST_ORIGIN = "https://generativelanguage.googleapis.com";
const DEFAULT_GEMINI_VOICE_MODEL = "gemini-2.5-flash";
const SAFE_GEMINI_MODEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;

const DEFAULT_REQUEST_TIMEOUT_MS = 45_000;
const DEFAULT_LOCAL_STT_TIMEOUT_MS = 30_000;
const DEFAULT_CAPABILITY_PROBE_TIMEOUT_MS = 5_000;
const DEFAULT_CAPABILITY_CACHE_TTL_MS = 60_000;
const MAX_BASE64_LENGTH = Math.ceil((MAX_VOICE_WAV_BYTES * 4) / 3) + 128;

const ALLOWED_CONFIG_PATCH_KEYS = new Set<string>([
  "sttEngine",
  "ttsEngine",
  "ttsVoice",
  "speechRate",
  "autoSpeakReplies",
  "handsFreeContinuous",
  "silenceTimeoutMs",
]);

/**
 * Fixed, non-interpolated PowerShell script for on-device Windows Speech
 * Recognition (`System.Speech`). Reads the temporary WAV file path strictly
 * from the `TEYRIN_VOICE_WAV` environment variable.
 */
const LOCAL_WINDOWS_STT_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)",
  "Add-Type -AssemblyName System.Speech",
  "$wavPath = $env:TEYRIN_VOICE_WAV",
  "if ([string]::IsNullOrWhiteSpace($wavPath) -or -not (Test-Path -LiteralPath $wavPath)) {",
  "  throw 'Temporary WAV audio file was not found.'",
  "}",
  "$engine = $null",
  "try {",
  "  $recognizers = [System.Speech.Recognition.SpeechRecognitionEngine]::InstalledRecognizers()",
  "  if ($null -eq $recognizers -or $recognizers.Count -eq 0) {",
  "    throw 'No Windows speech recognizer is installed.'",
  "  }",
  "  $engine = [System.Speech.Recognition.SpeechRecognitionEngine]::new($recognizers[0])",
  "  $engine.LoadGrammar([System.Speech.Recognition.DictationGrammar]::new())",
  "  $engine.SetInputToWaveFile($wavPath)",
  "  $segments = [System.Collections.Generic.List[string]]::new()",
  "  while ($true) {",
  "    $result = $engine.Recognize()",
  "    if ($null -eq $result) { break }",
  "    if (-not [string]::IsNullOrWhiteSpace($result.Text)) {",
  "      $segments.Add($result.Text.Trim())",
  "    }",
  "  }",
  "  [Console]::Write(($segments -join ' ').Trim())",
  "} finally {",
  "  if ($null -ne $engine) { $engine.Dispose() }",
  "}",
].join("\n");

/**
 * Fixed, non-interpolated PowerShell probe for Windows `System.Speech`
 * recognizer availability and installed Windows TTS voice names.
 */
const WINDOWS_VOICE_CAPABILITY_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)",
  "Add-Type -AssemblyName System.Speech",
  "$sttAvailable = $false",
  "try {",
  "  $recognizers = [System.Speech.Recognition.SpeechRecognitionEngine]::InstalledRecognizers()",
  "  $sttAvailable = ($null -ne $recognizers -and $recognizers.Count -gt 0)",
  "} catch {",
  "  $sttAvailable = $false",
  "}",
  "$voices = @()",
  "$synth = $null",
  "try {",
  "  $synth = [System.Speech.Synthesis.SpeechSynthesizer]::new()",
  "  $voices = @($synth.GetInstalledVoices() | Where-Object { $_.Enabled } | ForEach-Object { $_.VoiceInfo.Name })",
  "} catch {",
  "  $voices = @()",
  "} finally {",
  "  if ($null -ne $synth) { $synth.Dispose() }",
  "}",
  "$payload = [pscustomobject]@{ sttAvailable = $sttAvailable; voices = $voices }",
  "[Console]::Write(($payload | ConvertTo-Json -Compress))",
].join("\n");

interface StoredVoiceConfigEnvelopeV1 {
  readonly version: typeof VOICE_CONFIG_SCHEMA_VERSION;
  readonly sttEngine: VoiceSttEngineV1;
  readonly ttsEngine: VoiceTtsEngineV1;
  readonly ttsVoice: string;
  readonly speechRate: number;
  readonly autoSpeakReplies: boolean;
  readonly handsFreeContinuous: boolean;
  readonly silenceTimeoutMs: number;
}

interface WindowsVoiceCapabilities {
  readonly localWindowsSttAvailable: boolean;
  readonly systemTtsVoices: readonly string[];
  readonly probedAtMs: number;
}

/**
 * Validates that a binary buffer is a well-formed RIFF/WAVE audio payload
 * within the 15 MB voice recording ceiling.
 */
export function validateWavBuffer(
  buffer: Buffer | Uint8Array,
): WavValidationResultV1 {
  if (!(buffer instanceof Uint8Array)) {
    return {
      valid: false,
      byteLength: 0,
      reason: "Audio payload must be a binary buffer.",
    };
  }
  const byteLength = buffer.byteLength;
  if (byteLength === 0) {
    return {
      valid: false,
      byteLength: 0,
      reason: "Audio recording is empty.",
    };
  }
  if (byteLength > MAX_VOICE_WAV_BYTES) {
    return {
      valid: false,
      byteLength,
      reason: `Audio recording exceeds the ${Math.floor(MAX_VOICE_WAV_BYTES / (1024 * 1024))} MB limit.`,
    };
  }
  if (byteLength < MIN_VOICE_WAV_BYTES) {
    return {
      valid: false,
      byteLength,
      reason: "Audio recording is too small to be a valid WAV file.",
    };
  }
  const riff =
    buffer[0] === 0x52 &&
    buffer[1] === 0x49 &&
    buffer[2] === 0x46 &&
    buffer[3] === 0x46;
  const wave =
    buffer[8] === 0x57 &&
    buffer[9] === 0x41 &&
    buffer[10] === 0x56 &&
    buffer[11] === 0x45;
  if (!riff || !wave) {
    return {
      valid: false,
      byteLength,
      reason: "Audio recording must have a valid RIFF/WAVE header.",
    };
  }
  return { valid: true, byteLength };
}

/**
 * Converts Markdown-formatted assistant replies into clean, natural plain text
 * suitable for speech synthesis: replaces fenced code blocks, removes raw URLs
 * and citation markers, strips Markdown syntax, and bounds total length.
 */
export function stripMarkdownForSpeech(
  markdown: string,
  maxChars: number = MAX_SPOKEN_TEXT_CHARS,
): string {
  if (typeof markdown !== "string" || markdown.trim().length === 0) {
    return "";
  }
  const limit = Math.max(32, Math.floor(maxChars));

  let text = markdown.replace(/\r\n?/gu, "\n");

  // Replace fenced code blocks (``` or ~~~) with a concise spoken placeholder.
  text = text.replace(
    /(^|\n)[ \t]*(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:\n[ \t]*\2[ \t]*(?=\n|$)|$)/gu,
    "\nCode block omitted.\n",
  );

  // Remove HTML comments and tags.
  text = text.replace(/<!--[\s\S]*?-->/gu, " ");
  text = text.replace(/<\/?[A-Za-z][A-Za-z0-9-]*(?:\s+[^>]*)?>/gu, " ");

  // Remove Markdown reference-style link definitions: [id]: https://...
  text = text.replace(/^[ \t]*\[[^\]]+\]:[ \t]*\S+[^\n]*$/gmu, "");

  // Convert Markdown images ![alt](url) -> alt (or omit if empty).
  text = text.replace(/!\[([^\]]*)\]\([^)]*\)/gu, (_, alt: string) =>
    alt.trim() ? `${alt.trim()} ` : " ",
  );

  // Convert Markdown links [label](url) -> label.
  text = text.replace(/\[([^\]]+)\]\((?:[^()\s]+|\([^)]*\))*\)/gu, "$1");

  // Strip citation markers such as [1], [1, 2], [^3], [source: ...], [cite: ...].
  text = text.replace(
    /\[\s*(?:\^?\d+(?:\s*[,;-]\s*\^?\d+)*|(?:source|sources|cite|citation|ref)\s*:[^\]]+)\s*\]/giu,
    "",
  );

  // Strip angle-bracket autolinks and bare URLs.
  text = text.replace(/<https?:\/\/[^>\s]+>/giu, "");
  text = text.replace(/\b(?:https?:\/\/|www\.)[^\s<>()]+/giu, "");

  // Remove horizontal rules and Markdown table delimiter rows.
  text = text.replace(/^[ \t]*(?:[-*_][ \t]*){3,}$/gmu, "\n");
  text = text.replace(/^[ \t]*\|?(?:[ \t]*:?-{3,}:?[ \t]*\|)+[ \t]*$/gmu, "");

  // Clean Markdown table rows into readable comma-separated clauses.
  text = text.replace(/^[ \t]*\|(.+)\|[ \t]*$/gmu, (_, row: string) =>
    row
      .split("|")
      .map((cell) => cell.trim())
      .filter((cell) => cell.length > 0)
      .join(", "),
  );

  // Strip headings, blockquotes, checkboxes, and list prefixes.
  text = text.replace(/^[ \t]*#{1,6}[ \t]+/gmu, "");
  text = text.replace(/^[ \t]*(?:>[ \t]*)+/gmu, "");
  text = text.replace(/^[ \t]*[-*+•][ \t]+\[[ xX]\][ \t]+/gmu, "");
  text = text.replace(/^[ \t]*[-*+•][ \t]+/gmu, "");
  text = text.replace(/^[ \t]*\d+[.)][ \t]+/gmu, "");

  // Unwrap inline code spans.
  text = text.replace(/`([^`]+)`/gu, "$1");

  // Strip emphasis and strikethrough markers while keeping inner words intact.
  text = text.replace(/(\*\*\*|___)([^\n]+?)\1/gu, "$2");
  text = text.replace(/(\*\*|__)([^\n]+?)\1/gu, "$2");
  text = text.replace(/~~([^\n]+?)~~/gu, "$1");
  text = text.replace(/(^|[^\w*])\*([^\n*]+?)\*(?=[^\w*]|$)/gu, "$1$2");
  text = text.replace(/(^|[^\w_])_([^\n_]+?)_(?=[^\w_]|$)/gu, "$1$2");

  // Remove leftover backslashes escaping Markdown punctuation.
  text = text.replace(/\\([\\`*_{}[\]()#+\-.!|>~])/gu, "$1");

  // Normalize lines and whitespace into smooth spoken prose.
  const lines = text
    .split("\n")
    .map((line) => line.replace(/[ \t]+/gu, " ").trim())
    .filter((line) => line.length > 0);

  let spoken = lines.join(" ").replace(/\s+([.,!?;:])/gu, "$1");
  spoken = spoken.replace(/\s{2,}/gu, " ").trim();

  if (spoken.length <= limit) {
    return spoken;
  }

  const slice = spoken.slice(0, Math.max(1, limit - 3));
  const lastSentenceBreak = Math.max(
    slice.lastIndexOf(". "),
    slice.lastIndexOf("! "),
    slice.lastIndexOf("? "),
  );
  if (lastSentenceBreak >= Math.floor(limit * 0.6)) {
    return slice.slice(0, lastSentenceBreak + 1).trim();
  }
  const lastSpace = slice.lastIndexOf(" ");
  const cut =
    lastSpace >= Math.floor(limit * 0.5) ? slice.slice(0, lastSpace) : slice;
  return `${cut.replace(/[.,;:\-\s]+$/u, "")}...`;
}

export class DesktopVoiceRuntime {
  readonly #allowConfidentialCloud: VoiceConfidentialCloudPolicyV1;
  readonly #capabilityCacheTtlMs: number;
  readonly #configPath?: string;
  readonly #fetchImpl: typeof fetch;
  readonly #fileExists: (filePath: string) => boolean;
  readonly #geminiModel: string;
  readonly #localSttTimeoutMs: number;
  readonly #now: () => number;
  readonly #platform: NodeJS.Platform;
  readonly #readProviderCredential: VoiceCredentialReaderV1;
  readonly #requestTimeoutMs: number;
  readonly #runMacCommand: VoiceMacCommandRunnerV1;
  readonly #getPlanAccess: () => Promise<VoicePlanAccessV1 | undefined>;
  readonly #localeTag: () => string;
  readonly #findWhisperModel: (binary: string) => string | undefined;
  readonly #runPowerShell: VoicePowerShellRunnerV1;
  readonly #tempDir: string;

  #config: VoiceConfigV1;
  #persistQueue: Promise<void> = Promise.resolve();
  #windowsCapabilities?: WindowsVoiceCapabilities;

  public constructor(
    options: DesktopVoiceRuntimeOptionsV1 = {},
    initialConfig: VoiceConfigV1 = DEFAULT_VOICE_CONFIG_V1,
  ) {
    this.#configPath =
      options.configPath ??
      (options.userDataDir
        ? join(options.userDataDir, VOICE_CONFIG_FILENAME)
        : undefined);
    this.#readProviderCredential =
      options.readProviderCredential ?? (() => null);
    this.#allowConfidentialCloud =
      options.allowConfidentialCloud ?? (() => false);
    this.#fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.#fileExists = options.fileExists ?? existsSync;
    this.#runMacCommand = options.runMacCommand ?? defaultRunMacCommand;
    this.#getPlanAccess = options.getPlanAccess ?? (async () => undefined);
    this.#localeTag = options.localeTag ?? (() => "en-GB");
    this.#findWhisperModel = options.findWhisperModel ?? findWhisperModel;
    this.#runPowerShell = options.runPowerShell ?? defaultRunPowerShell;
    this.#tempDir = options.tempDir ?? tmpdir();
    this.#platform = options.platform ?? process.platform;
    this.#geminiModel = validateGeminiModel(
      options.geminiModel ?? DEFAULT_GEMINI_VOICE_MODEL,
    );
    this.#requestTimeoutMs =
      options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.#localSttTimeoutMs =
      options.localSttTimeoutMs ?? DEFAULT_LOCAL_STT_TIMEOUT_MS;
    this.#capabilityCacheTtlMs =
      options.capabilityCacheTtlMs ?? DEFAULT_CAPABILITY_CACHE_TTL_MS;
    this.#now = options.now ?? (() => Date.now());
    this.#config = normalizeVoiceConfig(initialConfig);
  }

  public static async create(
    options: DesktopVoiceRuntimeOptionsV1 = {},
  ): Promise<DesktopVoiceRuntime> {
    const configPath =
      options.configPath ??
      (options.userDataDir
        ? join(options.userDataDir, VOICE_CONFIG_FILENAME)
        : undefined);
    const loadedConfig = configPath
      ? await loadVoiceConfigFromDisk(configPath)
      : DEFAULT_VOICE_CONFIG_V1;
    return new DesktopVoiceRuntime(options, loadedConfig);
  }

  public getConfig(): VoiceConfigV1 {
    return { ...this.#config };
  }

  public async updateConfig(patch: VoiceConfigPatchV1): Promise<VoiceConfigV1> {
    if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
      throw new TypeError("Voice configuration update must be an object.");
    }
    const record = patch as Record<string, unknown>;
    for (const key of Object.keys(record)) {
      if (!ALLOWED_CONFIG_PATCH_KEYS.has(key)) {
        throw new TypeError(
          `Voice configuration contains an unsupported field: ${key}.`,
        );
      }
    }

    const next: VoiceConfigV1 = {
      sttEngine:
        record["sttEngine"] !== undefined
          ? assertSttEngine(record["sttEngine"])
          : this.#config.sttEngine,
      ttsEngine:
        record["ttsEngine"] !== undefined
          ? assertTtsEngine(record["ttsEngine"])
          : this.#config.ttsEngine,
      ttsVoice:
        record["ttsVoice"] !== undefined
          ? assertTtsVoice(record["ttsVoice"])
          : this.#config.ttsVoice,
      speechRate:
        record["speechRate"] !== undefined
          ? assertSpeechRate(record["speechRate"])
          : this.#config.speechRate,
      autoSpeakReplies:
        record["autoSpeakReplies"] !== undefined
          ? assertBoolean(record["autoSpeakReplies"], "autoSpeakReplies")
          : this.#config.autoSpeakReplies,
      handsFreeContinuous:
        record["handsFreeContinuous"] !== undefined
          ? assertBoolean(record["handsFreeContinuous"], "handsFreeContinuous")
          : this.#config.handsFreeContinuous,
      silenceTimeoutMs:
        record["silenceTimeoutMs"] !== undefined
          ? assertSilenceTimeoutMs(record["silenceTimeoutMs"])
          : this.#config.silenceTimeoutMs,
    };

    this.#config = next;
    await this.#persistConfig();
    return this.getConfig();
  }

  public async getStatus(): Promise<VoiceCapabilityStatusV1> {
    const [platformCaps, plan, openAiKey, geminiKey] = await Promise.all([
      this.#probePlatformCapabilities(),
      this.#getPlanAccess().catch(() => undefined),
      this.#safeReadCredential("openai"),
      this.#safeReadCredential("gemini"),
    ]);

    const openAiConfigured = openAiKey !== null;
    const geminiConfigured = geminiKey !== null;
    const config = this.getConfig();

    const effectiveDefaultSttEngine = resolveEffectiveDefaultSttEngine(
      config.sttEngine,
      openAiConfigured,
      geminiConfigured,
      this.#platform,
    );
    const naturalVoiceIncluded = plan !== undefined;
    const effectiveDefaultTtsEngine: ResolvedVoiceTtsEngineV1 =
      config.ttsEngine === "openai" && openAiConfigured
        ? "openai"
        : config.ttsEngine === "auto" && naturalVoiceIncluded
          ? "teyrin"
          : "system";

    return {
      config,
      ...(this.#platform === "darwin"
        ? { localMacOsSttAvailable: platformCaps.localMacOsSttAvailable }
        : {}),
      localWindowsSttAvailable: platformCaps.localWindowsSttAvailable,
      naturalVoiceIncluded,
      openAiConfigured,
      geminiConfigured,
      systemTtsVoices: [...platformCaps.systemTtsVoices],
      openAiTtsVoices: [...OPENAI_TTS_VOICES],
      effectiveDefaultSttEngine,
      effectiveDefaultTtsEngine,
    };
  }

  public async transcribeAudio(
    request: VoiceTranscribeRequestV1,
  ): Promise<VoiceTranscribeResultV1> {
    if (!request || typeof request !== "object" || Array.isArray(request)) {
      throw new TypeError("Voice transcription request must be an object.");
    }
    const wavBuffer = decodeAndValidateWavBase64(request.audioBase64);
    const startedAtMs = this.#now();

    const sensitivity = normalizeSensitivity(request.sensitivity);
    const localOnly = Boolean(request.localOnly);
    const requestedEngine = request.preferredEngine
      ? assertSttEngine(request.preferredEngine)
      : this.#config.sttEngine;

    // F01 Hard Privacy Gate: restricted data or localOnly ALWAYS stays on-device.
    if (localOnly || sensitivity === "restricted") {
      const reason = localOnly
        ? "Local-only mode kept voice transcription on-device."
        : "Restricted sensitivity kept voice transcription on-device.";
      const localResult = await this.#transcribeLocally(wavBuffer);
      return {
        text: localResult.text,
        engine: localResult.engine,
        localOnlyEnforced: true,
        durationMs: Math.max(0, this.#now() - startedAtMs),
        ...(requestedEngine !== localResult.engine
          ? { fallbackReason: reason }
          : {}),
      };
    }

    if (
      requestedEngine === "local-windows" ||
      requestedEngine === "local-macos" ||
      requestedEngine === "local-linux"
    ) {
      const localResult =
        this.#platform === "linux" || requestedEngine === "local-linux"
          ? await this.#transcribeLocally(wavBuffer)
          : requestedEngine === "local-windows"
            ? {
                engine: "local-windows" as const,
                text: await this.#transcribeWithLocalWindows(wavBuffer),
              }
            : {
                engine: "local-macos" as const,
                text: await this.#transcribeWithWhisper(wavBuffer),
              };
      return {
        text: localResult.text,
        engine: localResult.engine,
        localOnlyEnforced: false,
        durationMs: Math.max(0, this.#now() - startedAtMs),
      };
    }

    if (requestedEngine === "openai" || requestedEngine === "gemini") {
      const cloudDecision = await this.#checkCloudPermission(
        requestedEngine,
        sensitivity,
        localOnly,
      );
      if (!cloudDecision.allowed) {
        const localResult = await this.#transcribeLocally(wavBuffer);
        return {
          text: localResult.text,
          engine: localResult.engine,
          localOnlyEnforced: true,
          durationMs: Math.max(0, this.#now() - startedAtMs),
          fallbackReason: cloudDecision.reason,
        };
      }

      const apiKey = await this.#safeReadCredential(requestedEngine);
      if (!apiKey) {
        const localResult = await this.#transcribeLocally(wavBuffer);
        return {
          text: localResult.text,
          engine: localResult.engine,
          localOnlyEnforced: false,
          durationMs: Math.max(0, this.#now() - startedAtMs),
          fallbackReason: `${requestedEngine === "openai" ? "OpenAI" : "Gemini"} API key is not configured; used on-device speech recognition.`,
        };
      }

      const text =
        requestedEngine === "openai"
          ? await this.#transcribeWithOpenAi(wavBuffer, apiKey)
          : await this.#transcribeWithGemini(wavBuffer, apiKey);
      return {
        text,
        engine: requestedEngine,
        localOnlyEnforced: false,
        durationMs: Math.max(0, this.#now() - startedAtMs),
      };
    }

    // "auto": try configured & privacy-eligible OpenAI, then Gemini, then local fallback.
    let confidentialBlocked = false;
    for (const provider of ["openai", "gemini"] as const) {
      const cloudDecision = await this.#checkCloudPermission(
        provider,
        sensitivity,
        localOnly,
      );
      if (!cloudDecision.allowed) {
        confidentialBlocked = true;
        continue;
      }
      const apiKey = await this.#safeReadCredential(provider);
      if (!apiKey) {
        continue;
      }
      const text =
        provider === "openai"
          ? await this.#transcribeWithOpenAi(wavBuffer, apiKey)
          : await this.#transcribeWithGemini(wavBuffer, apiKey);
      return {
        text,
        engine: provider,
        localOnlyEnforced: false,
        durationMs: Math.max(0, this.#now() - startedAtMs),
      };
    }

    const localResult = await this.#transcribeLocally(wavBuffer);
    return {
      text: localResult.text,
      engine: localResult.engine,
      localOnlyEnforced: confidentialBlocked,
      durationMs: Math.max(0, this.#now() - startedAtMs),
      ...(confidentialBlocked
        ? {
            fallbackReason:
              "Confidential sensitivity kept voice transcription on-device.",
          }
        : {}),
    };
  }

  /**
   * `naturalVoiceAllowed` is decided by the main process from the chat itself,
   * never by the window that asks.
   */
  public async synthesizeSpeech(
    request: VoiceSynthesizeRequestV1,
    naturalVoiceAllowed = false,
  ): Promise<VoiceSynthesizeResultV1> {
    if (!request || typeof request !== "object" || Array.isArray(request)) {
      throw new TypeError("Voice synthesis request must be an object.");
    }
    if (typeof request.text !== "string") {
      throw new TypeError("Voice synthesis text must be a string.");
    }

    const spokenText = stripMarkdownForSpeech(request.text);
    const speechRate =
      request.speechRate !== undefined
        ? assertSpeechRate(request.speechRate)
        : this.#config.speechRate;
    const preferredVoice =
      request.voice !== undefined
        ? assertTtsVoice(request.voice)
        : this.#config.ttsVoice;

    const sensitivity = normalizeSensitivity(request.sensitivity);
    const localOnly = Boolean(request.localOnly);
    const requestedEngine = request.preferredEngine
      ? assertTtsEngine(request.preferredEngine)
      : this.#config.ttsEngine;

    if (spokenText.length === 0) {
      return {
        engine: "system",
        spokenText: "",
        speechRate,
        preferredVoice,
        localOnlyEnforced: localOnly || sensitivity === "restricted",
      };
    }

    if (
      requestedEngine === "auto" &&
      naturalVoiceAllowed &&
      !localOnly &&
      (sensitivity === "public" || sensitivity === "internal") &&
      readsAsEnglishV1(spokenText, this.#localeTag())
    ) {
      const audioBase64 = await this.#synthesizeWithPlan(spokenText);
      if (audioBase64) {
        return {
          engine: "teyrin",
          audioBase64,
          mimeType: "audio/mpeg",
          spokenText,
          speechRate,
          localOnlyEnforced: false,
        };
      }
    }

    if (requestedEngine !== "openai") {
      return {
        engine: "system",
        spokenText,
        speechRate,
        preferredVoice,
        localOnlyEnforced: localOnly || sensitivity === "restricted",
      };
    }

    // F01 Hard Privacy Gate for cloud TTS.
    const cloudDecision = await this.#checkCloudPermission(
      "openai",
      sensitivity,
      localOnly,
    );
    if (!cloudDecision.allowed) {
      return {
        engine: "system",
        spokenText,
        speechRate,
        preferredVoice,
        localOnlyEnforced: true,
        fallbackReason: cloudDecision.reason,
      };
    }

    const apiKey = await this.#safeReadCredential("openai");
    if (!apiKey) {
      return {
        engine: "system",
        spokenText,
        speechRate,
        preferredVoice,
        localOnlyEnforced: false,
        fallbackReason:
          "OpenAI API key is not configured; used system speech synthesis.",
      };
    }

    const openAiVoice = resolveOpenAiVoice(preferredVoice);
    const audioBase64 = await this.#synthesizeWithOpenAi(
      spokenText,
      openAiVoice,
      speechRate,
      apiKey,
    );
    return {
      engine: "openai",
      audioBase64,
      mimeType: "audio/mpeg",
      spokenText,
      speechRate,
      voice: openAiVoice,
      localOnlyEnforced: false,
    };
  }

  async #checkCloudPermission(
    provider: VoiceCloudProviderIdV1,
    sensitivity: VoiceSensitivityV1,
    localOnly: boolean,
  ): Promise<{ readonly allowed: boolean; readonly reason?: string }> {
    if (localOnly) {
      return {
        allowed: false,
        reason: "Local-only mode keeps voice processing strictly on-device.",
      };
    }
    if (sensitivity === "restricted") {
      return {
        allowed: false,
        reason: "Restricted content must never be sent to cloud voice APIs.",
      };
    }
    if (sensitivity === "confidential") {
      const optedIn = Boolean(await this.#allowConfidentialCloud(provider));
      if (!optedIn) {
        return {
          allowed: false,
          reason:
            "Confidential content stays on-device unless cloud opt-in is enabled.",
        };
      }
    }
    return { allowed: true };
  }

  async #safeReadCredential(
    provider: VoiceCloudProviderIdV1,
  ): Promise<string | null> {
    try {
      const raw = await this.#readProviderCredential(provider);
      if (typeof raw !== "string") return null;
      const trimmed = raw.trim();
      return trimmed.length > 0 ? trimmed : null;
    } catch {
      return null;
    }
  }

  async #probePlatformCapabilities(): Promise<
    WindowsVoiceCapabilities & { readonly localMacOsSttAvailable: boolean }
  > {
    if (this.#platform === "darwin") {
      const nowMs = this.#now();
      let voices: readonly string[];
      try {
        const { stdout } = await this.#runMacCommand(
          "/usr/bin/say",
          ["-v", "?"],
          {
            timeoutMs: DEFAULT_CAPABILITY_PROBE_TIMEOUT_MS,
          },
        );
        voices = parseMacOsSayVoices(stdout);
      } catch {
        voices = [];
      }
      const whisperBin = this.#resolveMacOsWhisperBinary();
      return {
        localMacOsSttAvailable:
          whisperBin !== undefined &&
          this.#findWhisperModel(whisperBin) !== undefined,
        localWindowsSttAvailable: false,
        probedAtMs: nowMs,
        systemTtsVoices: voices,
      };
    }
    if (this.#platform === "linux") {
      const whisperBin = this.#resolveMacOsWhisperBinary();
      return {
        localMacOsSttAvailable: false,
        // The overlay reads this as "speech works on this computer".
        localWindowsSttAvailable:
          whisperBin !== undefined &&
          this.#findWhisperModel(whisperBin) !== undefined,
        systemTtsVoices: [],
        probedAtMs: this.#now(),
      };
    }
    if (this.#platform !== "win32") {
      return {
        localMacOsSttAvailable: false,
        localWindowsSttAvailable: false,
        systemTtsVoices: [],
        probedAtMs: this.#now(),
      };
    }
    const nowMs = this.#now();
    if (
      this.#windowsCapabilities &&
      nowMs - this.#windowsCapabilities.probedAtMs < this.#capabilityCacheTtlMs
    ) {
      return { ...this.#windowsCapabilities, localMacOsSttAvailable: false };
    }
    try {
      const { stdout } = await this.#runPowerShell(
        WINDOWS_VOICE_CAPABILITY_SCRIPT,
        {
          timeoutMs: DEFAULT_CAPABILITY_PROBE_TIMEOUT_MS,
        },
      );
      const parsed = JSON.parse(stdout.trim()) as {
        readonly sttAvailable?: unknown;
        readonly voices?: unknown;
      };
      const voices = Array.isArray(parsed.voices)
        ? parsed.voices.filter(
            (entry): entry is string =>
              typeof entry === "string" && entry.trim().length > 0,
          )
        : typeof parsed.voices === "string" && parsed.voices.trim().length > 0
          ? [parsed.voices.trim()]
          : [];
      const capabilities: WindowsVoiceCapabilities = {
        localWindowsSttAvailable: parsed.sttAvailable === true,
        systemTtsVoices: voices,
        probedAtMs: nowMs,
      };
      this.#windowsCapabilities = capabilities;
      return { ...capabilities, localMacOsSttAvailable: false };
    } catch {
      const fallback: WindowsVoiceCapabilities = {
        localWindowsSttAvailable: false,
        systemTtsVoices: [],
        probedAtMs: nowMs,
      };
      this.#windowsCapabilities = fallback;
      return { ...fallback, localMacOsSttAvailable: false };
    }
  }

  #resolveMacOsWhisperBinary(): string | undefined {
    for (const candidate of ["whisper-cli", "whisper-cpp"]) {
      const resolved = resolveMacOsBinary(candidate, {
        fileExists: this.#fileExists,
        platform: "darwin",
      });
      if (resolved) return resolved;
    }
    return undefined;
  }

  async #transcribeLocally(wavBuffer: Buffer): Promise<{
    readonly engine: "local-linux" | "local-macos" | "local-windows";
    readonly text: string;
  }> {
    if (this.#platform === "darwin" || this.#platform === "linux") {
      return {
        engine: this.#platform === "darwin" ? "local-macos" : "local-linux",
        text: await this.#transcribeWithWhisper(wavBuffer),
      };
    }
    return {
      engine: "local-windows",
      text: await this.#transcribeWithLocalWindows(wavBuffer),
    };
  }

  /** whisper.cpp, which the owner installs, on a Mac or Linux. */
  async #transcribeWithWhisper(wavBuffer: Buffer): Promise<string> {
    if (this.#platform !== "darwin" && this.#platform !== "linux") {
      throw new Error(
        "On-device macOS speech recognition is only available on macOS.",
      );
    }
    const online =
      "or configure an OpenAI or Gemini API key in Settings → Models & Keys. Nothing was sent.";
    const whisperBin = this.#resolveMacOsWhisperBinary();
    if (!whisperBin) {
      throw new Error(
        this.#platform === "darwin"
          ? `On-device macOS voice transcription requires whisper-cpp (install with: brew install whisper-cpp), ${online}`
          : `On-device speech needs whisper.cpp with its whisper-cli command on this computer, ${online}`,
      );
    }
    const model = this.#findWhisperModel(whisperBin);
    if (!model) {
      throw new Error(
        `On-device speech needs a whisper.cpp voice model. Put one, such as ggml-base.bin, in ~/.local/share/whisper.cpp, ${online}`,
      );
    }
    const tempPath = join(this.#tempDir, `teyrin-voice-${randomUUID()}.wav`);
    await mkdir(this.#tempDir, { recursive: true });
    await writeFile(tempPath, wavBuffer, { mode: 0o600 });
    try {
      const { stdout } = await this.#runMacCommand(
        whisperBin,
        [
          "-m",
          model,
          // English-only models refuse any other setting.
          ...(model.includes(".en.") ? [] : ["-l", "auto"]),
          "-nt",
          "-np",
          "-f",
          tempPath,
        ],
        { timeoutMs: this.#localSttTimeoutMs },
      );
      return stdout.trim();
    } catch (error) {
      throw new Error(
        `On-device speech recognition failed: ${sanitizeErrorMessage(error)}. Configure an OpenAI or Gemini API key in Settings → Models & Keys if offline recognition is unavailable.`,
        { cause: error },
      );
    } finally {
      await rm(tempPath, { force: true }).catch(() => undefined);
    }
  }

  async #transcribeWithLocalWindows(wavBuffer: Buffer): Promise<string> {
    if (this.#platform !== "win32") {
      throw new Error(
        "On-device Windows Speech Recognition is only available on Windows.",
      );
    }
    const tempPath = join(this.#tempDir, `teyrin-voice-${randomUUID()}.wav`);
    await mkdir(this.#tempDir, { recursive: true });
    await writeFile(tempPath, wavBuffer, { mode: 0o600 });
    try {
      const { stdout } = await this.#runPowerShell(LOCAL_WINDOWS_STT_SCRIPT, {
        env: { TEYRIN_VOICE_WAV: tempPath },
        timeoutMs: this.#localSttTimeoutMs,
      });
      return stdout.trim();
    } catch (error) {
      throw new Error(
        `Local Windows speech recognition failed: ${sanitizeErrorMessage(error)}`,
        { cause: error },
      );
    } finally {
      await rm(tempPath, { force: true }).catch(() => undefined);
    }
  }

  async #transcribeWithOpenAi(
    wavBuffer: Buffer,
    apiKey: string,
  ): Promise<string> {
    const formData = new FormData();
    const audioBytes = new Uint8Array(wavBuffer);
    formData.append(
      "file",
      new Blob([audioBytes], { type: "audio/wav" }),
      "voice.wav",
    );
    formData.append("model", "whisper-1");

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.#requestTimeoutMs);
    try {
      const response = await this.#fetchImpl(OPENAI_TRANSCRIPTIONS_URL, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
        },
        body: formData,
        redirect: "error",
        signal: controller.signal,
      });
      if (!response.ok) {
        const detail = await readBoundedErrorText(response);
        throw new Error(
          `OpenAI voice transcription failed (${response.status}): ${sanitizeErrorMessage(detail, apiKey)}`,
        );
      }
      const payload = (await response.json()) as { readonly text?: unknown };
      if (typeof payload.text !== "string") {
        throw new Error(
          "OpenAI voice transcription returned an unexpected payload.",
        );
      }
      return payload.text.trim();
    } catch (error) {
      throw toRedactedVoiceError(error, apiKey);
    } finally {
      clearTimeout(timer);
    }
  }

  async #transcribeWithGemini(
    wavBuffer: Buffer,
    apiKey: string,
  ): Promise<string> {
    const url = `${GEMINI_HOST_ORIGIN}/v1beta/models/${encodeURIComponent(this.#geminiModel)}:generateContent`;
    const body = JSON.stringify({
      contents: [
        {
          role: "user",
          parts: [
            {
              text: "Transcribe the following audio verbatim. Output only the spoken words with standard punctuation, with no preamble or commentary.",
            },
            {
              inline_data: {
                mime_type: "audio/wav",
                data: wavBuffer.toString("base64"),
              },
            },
          ],
        },
      ],
      generationConfig: {
        temperature: 0,
      },
    });

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.#requestTimeoutMs);
    try {
      const response = await this.#fetchImpl(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-goog-api-key": apiKey,
        },
        body,
        redirect: "error",
        signal: controller.signal,
      });
      if (!response.ok) {
        const detail = await readBoundedErrorText(response);
        throw new Error(
          `Gemini voice transcription failed (${response.status}): ${sanitizeErrorMessage(detail, apiKey)}`,
        );
      }
      const payload = (await response.json()) as {
        readonly candidates?: readonly {
          readonly content?: {
            readonly parts?: readonly { readonly text?: unknown }[];
          };
        }[];
      };
      const parts = payload.candidates?.[0]?.content?.parts;
      if (!Array.isArray(parts)) {
        throw new Error(
          "Gemini voice transcription returned an unexpected payload.",
        );
      }
      const text = parts
        .map((part) => (typeof part.text === "string" ? part.text : ""))
        .join(" ")
        .trim();
      return text;
    } catch (error) {
      throw toRedactedVoiceError(error, apiKey);
    } finally {
      clearTimeout(timer);
    }
  }

  /** Undefined on any failure, so the system voice speaks instead. */
  async #synthesizeWithPlan(spokenText: string): Promise<string | undefined> {
    if (containsSecretPattern(spokenText).matched) return undefined;
    try {
      const plan = await this.#getPlanAccess();
      if (!plan?.serviceUrl.startsWith("https://")) return undefined;
      const response = await this.#fetchImpl(
        `${plan.serviceUrl.replace(/\/+$/u, "")}/v1/audio/speech`,
        {
          body: JSON.stringify({
            format: "mp3",
            text: spokenText.slice(0, 4_000),
            voice:
              this.#localeTag().toLowerCase() === "en-us"
                ? "af_heart"
                : "bf_emma",
          }),
          headers: {
            Authorization: `Bearer ${plan.bearerToken}`,
            "content-type": "application/json",
          },
          method: "POST",
          // The plan's proof is never passed on to another address.
          redirect: "error",
          signal: AbortSignal.timeout(PLAN_SPEECH_TIMEOUT_MS),
        },
      );
      if (!response.ok) return undefined;
      const audio = await response.arrayBuffer();
      return audio.byteLength > 0 &&
        audio.byteLength <= MAX_OPENAI_TTS_RESPONSE_BYTES
        ? Buffer.from(audio).toString("base64")
        : undefined;
    } catch {
      return undefined;
    }
  }

  async #synthesizeWithOpenAi(
    spokenText: string,
    voice: VoiceOpenAiTtsVoiceV1,
    speed: number,
    apiKey: string,
  ): Promise<string> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.#requestTimeoutMs);
    try {
      const response = await this.#fetchImpl(OPENAI_SPEECH_URL, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          model: "tts-1",
          input: spokenText,
          voice,
          speed,
          response_format: "mp3",
        }),
        redirect: "error",
        signal: controller.signal,
      });
      if (!response.ok) {
        const detail = await readBoundedErrorText(response);
        throw new Error(
          `OpenAI speech synthesis failed (${response.status}): ${sanitizeErrorMessage(detail, apiKey)}`,
        );
      }
      const audioArrayBuffer = await response.arrayBuffer();
      if (audioArrayBuffer.byteLength === 0) {
        throw new Error("OpenAI speech synthesis returned empty audio.");
      }
      if (audioArrayBuffer.byteLength > MAX_OPENAI_TTS_RESPONSE_BYTES) {
        throw new Error(
          "OpenAI speech synthesis audio exceeded the maximum allowed size.",
        );
      }
      return Buffer.from(audioArrayBuffer).toString("base64");
    } catch (error) {
      throw toRedactedVoiceError(error, apiKey);
    } finally {
      clearTimeout(timer);
    }
  }

  #persistConfig(): Promise<void> {
    const configPath = this.#configPath;
    if (!configPath) {
      return Promise.resolve();
    }
    const envelope: StoredVoiceConfigEnvelopeV1 = {
      version: VOICE_CONFIG_SCHEMA_VERSION,
      ...this.#config,
    };
    const run = this.#persistQueue.then(async () => {
      await mkdir(dirname(configPath), { recursive: true });
      const tempPath = `${configPath}.${randomUUID()}.tmp`;
      await writeFile(tempPath, `${JSON.stringify(envelope, null, 2)}\n`, {
        encoding: "utf8",
        mode: 0o600,
      });
      await rename(tempPath, configPath);
    });
    this.#persistQueue = run.catch(() => undefined);
    return run;
  }
}

export function parseMacOsSayVoices(stdout: string): readonly string[] {
  const seen = new Set<string>();
  const voices: string[] = [];
  for (const rawLine of stdout.split(/\r?\n/u)) {
    const line = rawLine.trimEnd();
    if (!line) continue;
    const match = /^(.+?)\s+[a-z]{2,3}[_-][A-Za-z0-9_-]{2,}\s+#/u.exec(line);
    const name = (match ? match[1] : line.split(/\s{2,}/u)[0])?.trim();
    if (!name || seen.has(name)) continue;
    seen.add(name);
    voices.push(name);
  }
  return voices;
}

function defaultRunMacCommand(
  command: string,
  args: readonly string[],
  options: { readonly timeoutMs: number },
): Promise<{ readonly stdout: string; readonly stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(
      command,
      [...args],
      {
        encoding: "utf8",
        maxBuffer: 2 * 1024 * 1024,
        timeout: options.timeoutMs,
      },
      (error, stdout, stderr) => {
        if (error) {
          reject(
            new Error(
              stderr?.trim() || error.message || "macOS voice command failed.",
            ),
          );
          return;
        }
        resolve({ stdout: stdout ?? "", stderr: stderr ?? "" });
      },
    );
  });
}

function defaultRunPowerShell(
  script: string,
  options: {
    readonly env?: Record<string, string>;
    readonly timeoutMs: number;
  },
): Promise<{ readonly stdout: string; readonly stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-Command",
        script,
      ],
      {
        env: {
          // Same rule as host commands: credential-looking variables in the
          // owner's environment never reach a child process.
          ...buildHostCommandEnv(),
          ...(options.env ?? {}),
        },
        timeout: options.timeoutMs,
        maxBuffer: 2 * 1024 * 1024,
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        if (error) {
          reject(
            new Error(
              stderr?.trim() || error.message || "PowerShell execution failed.",
            ),
          );
          return;
        }
        resolve({ stdout: stdout ?? "", stderr: stderr ?? "" });
      },
    );
  });
}

async function loadVoiceConfigFromDisk(
  configPath: string,
): Promise<VoiceConfigV1> {
  try {
    const raw = await readFile(configPath, "utf8");
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return DEFAULT_VOICE_CONFIG_V1;
    }
    if (parsed["version"] === VOICE_CONFIG_SCHEMA_VERSION) {
      return normalizeVoiceConfig(parsed);
    }
    // Before version 2 every saved file said "system" and "don't speak", chosen or not.
    return normalizeVoiceConfig({
      ...parsed,
      autoSpeakReplies: DEFAULT_VOICE_CONFIG_V1.autoSpeakReplies,
      ttsEngine:
        parsed["ttsEngine"] === "system" ? "auto" : parsed["ttsEngine"],
    });
  } catch {
    return DEFAULT_VOICE_CONFIG_V1;
  }
}

function normalizeVoiceConfig(
  candidate: Partial<Record<keyof VoiceConfigV1, unknown>>,
): VoiceConfigV1 {
  return {
    sttEngine: isSttEngine(candidate.sttEngine)
      ? candidate.sttEngine
      : DEFAULT_VOICE_CONFIG_V1.sttEngine,
    ttsEngine: isTtsEngine(candidate.ttsEngine)
      ? candidate.ttsEngine
      : DEFAULT_VOICE_CONFIG_V1.ttsEngine,
    ttsVoice:
      typeof candidate.ttsVoice === "string" &&
      candidate.ttsVoice.length <= 128 &&
      !/[\r\n\0]/u.test(candidate.ttsVoice)
        ? candidate.ttsVoice.trim()
        : DEFAULT_VOICE_CONFIG_V1.ttsVoice,
    speechRate:
      typeof candidate.speechRate === "number" &&
      Number.isFinite(candidate.speechRate)
        ? clampSpeechRate(candidate.speechRate)
        : DEFAULT_VOICE_CONFIG_V1.speechRate,
    autoSpeakReplies:
      typeof candidate.autoSpeakReplies === "boolean"
        ? candidate.autoSpeakReplies
        : DEFAULT_VOICE_CONFIG_V1.autoSpeakReplies,
    handsFreeContinuous:
      typeof candidate.handsFreeContinuous === "boolean"
        ? candidate.handsFreeContinuous
        : DEFAULT_VOICE_CONFIG_V1.handsFreeContinuous,
    silenceTimeoutMs:
      typeof candidate.silenceTimeoutMs === "number" &&
      Number.isFinite(candidate.silenceTimeoutMs)
        ? clampSilenceTimeoutMs(candidate.silenceTimeoutMs)
        : DEFAULT_VOICE_CONFIG_V1.silenceTimeoutMs,
  };
}

function decodeAndValidateWavBase64(audioBase64: string): Buffer {
  if (typeof audioBase64 !== "string") {
    throw new TypeError("audioBase64 must be a base64 string.");
  }
  const stripped = audioBase64
    .trim()
    .replace(/^data:audio\/[a-z0-9.+-]+;base64,/iu, "");
  if (stripped.length === 0) {
    throw new TypeError("Audio recording is empty.");
  }
  if (stripped.length > MAX_BASE64_LENGTH) {
    throw new TypeError(
      `Audio recording exceeds the ${Math.floor(MAX_VOICE_WAV_BYTES / (1024 * 1024))} MB limit.`,
    );
  }
  if (!/^[A-Za-z0-9+/]+={0,2}$/u.test(stripped)) {
    throw new TypeError("Audio recording is not valid base64 data.");
  }
  const buffer = Buffer.from(stripped, "base64");
  const validation = validateWavBuffer(buffer);
  if (!validation.valid) {
    throw new TypeError(validation.reason ?? "Audio recording is invalid.");
  }
  return buffer;
}

function isSttEngine(value: unknown): value is VoiceSttEngineV1 {
  return (
    typeof value === "string" &&
    (VOICE_STT_ENGINES as readonly string[]).includes(value)
  );
}

function isTtsEngine(value: unknown): value is VoiceTtsEngineV1 {
  return (
    typeof value === "string" &&
    (VOICE_TTS_ENGINES as readonly string[]).includes(value)
  );
}

function assertSttEngine(value: unknown): VoiceSttEngineV1 {
  if (!isSttEngine(value)) {
    throw new TypeError(
      `sttEngine must be one of: ${VOICE_STT_ENGINES.join(", ")}.`,
    );
  }
  return value;
}

function assertTtsEngine(value: unknown): VoiceTtsEngineV1 {
  if (!isTtsEngine(value)) {
    throw new TypeError(
      `ttsEngine must be one of: ${VOICE_TTS_ENGINES.join(", ")}.`,
    );
  }
  return value;
}

function assertTtsVoice(value: unknown): string {
  if (typeof value !== "string") {
    throw new TypeError("ttsVoice must be a string.");
  }
  const trimmed = value.trim();
  if (trimmed.length > 128 || /[\r\n\0]/u.test(trimmed)) {
    throw new TypeError("ttsVoice contains invalid characters or is too long.");
  }
  return trimmed;
}

function assertSpeechRate(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new TypeError("speechRate must be a finite number.");
  }
  return clampSpeechRate(value);
}

function assertSilenceTimeoutMs(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new TypeError("silenceTimeoutMs must be a finite number.");
  }
  return clampSilenceTimeoutMs(value);
}

function assertBoolean(value: unknown, fieldName: string): boolean {
  if (typeof value !== "boolean") {
    throw new TypeError(`${fieldName} must be a boolean.`);
  }
  return value;
}

function clampSpeechRate(value: number): number {
  const clamped = Math.min(MAX_SPEECH_RATE, Math.max(MIN_SPEECH_RATE, value));
  return Math.round(clamped * 100) / 100;
}

function clampSilenceTimeoutMs(value: number): number {
  return Math.round(
    Math.min(MAX_SILENCE_TIMEOUT_MS, Math.max(MIN_SILENCE_TIMEOUT_MS, value)),
  );
}

function normalizeSensitivity(value: unknown): VoiceSensitivityV1 {
  if (
    value === "public" ||
    value === "internal" ||
    value === "confidential" ||
    value === "restricted"
  ) {
    return value;
  }
  return "internal";
}

const WHISPER_MODEL_ORDER = ["small", "base", "turbo", "medium", "tiny"];

/** The most suitable whisper.cpp model in the places people keep them. */
export function findWhisperModel(
  binary: string,
  home: string = homedir(),
  list: (folder: string) => readonly string[] = (folder) => readdirSync(folder),
): string | undefined {
  const rank = (name: string) => {
    const at = WHISPER_MODEL_ORDER.findIndex((size) => name.includes(size));
    return at < 0 ? WHISPER_MODEL_ORDER.length : at;
  };
  for (const folder of [
    join(home, ".local/share/whisper.cpp"),
    join(home, ".cache/whisper.cpp"),
    join(home, "whisper.cpp/models"),
    join(dirname(binary), "../share/whisper-cpp"),
    join(dirname(binary), "../share/whisper.cpp"),
    "/usr/share/whisper.cpp/models",
  ]) {
    try {
      const [best] = list(folder)
        // Homebrew ships a "for-tests" model that hears nothing.
        .filter((name) => /^ggml-[\w.-]+\.bin$/u.test(name))
        .filter((name) => !name.includes("silero"))
        .sort((a, b) => rank(a) - rank(b) || a.localeCompare(b, "en"));
      if (best) return join(folder, best);
    } catch {
      // That folder isn't there.
    }
  }
  return undefined;
}

function resolveOpenAiVoice(preferredVoice: string): VoiceOpenAiTtsVoiceV1 {
  const normalized = preferredVoice.trim().toLowerCase();
  if ((OPENAI_TTS_VOICES as readonly string[]).includes(normalized)) {
    return normalized as VoiceOpenAiTtsVoiceV1;
  }
  return "nova";
}

function resolveEffectiveDefaultSttEngine(
  configured: VoiceSttEngineV1,
  openAiConfigured: boolean,
  geminiConfigured: boolean,
  platform: NodeJS.Platform = process.platform,
): ResolvedVoiceSttEngineV1 {
  const localDefault: ResolvedVoiceSttEngineV1 =
    platform === "darwin"
      ? "local-macos"
      : platform === "linux"
        ? "local-linux"
        : "local-windows";
  if (
    configured === "local-linux" ||
    configured === "local-macos" ||
    configured === "local-windows"
  ) {
    return platform === "linux" ? "local-linux" : configured;
  }
  if (configured === "openai") {
    return openAiConfigured ? "openai" : localDefault;
  }
  if (configured === "gemini") {
    return geminiConfigured ? "gemini" : localDefault;
  }
  if (openAiConfigured) return "openai";
  if (geminiConfigured) return "gemini";
  return localDefault;
}

function validateGeminiModel(model: string): string {
  const trimmed = model.trim();
  if (!SAFE_GEMINI_MODEL_PATTERN.test(trimmed)) {
    throw new TypeError("Invalid Gemini voice model identifier.");
  }
  return trimmed;
}

async function readBoundedErrorText(response: Response): Promise<string> {
  try {
    const raw = await response.text();
    return raw.slice(0, 400).replace(/\s+/gu, " ").trim();
  } catch {
    return response.statusText || "Request failed";
  }
}

function toRedactedVoiceError(error: unknown, secret?: string): Error {
  return new Error(sanitizeErrorMessage(error, secret));
}

function sanitizeErrorMessage(error: unknown, secret?: string): string {
  let message =
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : "Voice operation failed.";
  if (secret && secret.length >= 6) {
    message = message.split(secret).join("[redacted]");
  }
  message = message
    .replace(/\bBearer\s+[^\s"']+/giu, "Bearer [redacted]")
    .replace(/\bsk-[A-Za-z0-9_-]{8,}/gu, "[redacted]")
    .replace(/\bAIza[0-9A-Za-z_-]{12,}/gu, "[redacted]")
    .replace(/x-goog-api-key\s*[:=]\s*\S+/giu, "x-goog-api-key: [redacted]");
  return message.slice(0, 500);
}
