/**
 * Paid-plan hosted media endpoints for Teyrin Cloud:
 * - In-chat FLUX image generation (`POST /v1/images`)
 * - Neural voice text-to-speech via Kokoro-82M (`POST /v1/audio/speech`)
 * - Neural speech-to-text via Whisper Large v3 Turbo (`POST /v1/audio/transcriptions`)
 *
 * Security & privacy invariants:
 * - Prompts, spoken text, generated images, and uploaded audio are NEVER logged
 *   or retained on Cloudflare.
 * - Image generation requests `response_format: "b64_json"` so upstream does
 *   not store hosted image URLs.
 * - Secret scanner rejects private keys, API keys, JWTs, Bearer tokens, and
 *   credentials before any upstream call.
 * - Redirects (`3xx`) are rejected (`redirect: "manual"`) so upstream API keys
 *   are never forwarded to another host.
 */

import { randomBytes } from "node:crypto";

export const DEEPINFRA_IMAGES_URL =
  "https://api.deepinfra.com/v1/openai/images/generations";
export const DEEPINFRA_SPEECH_URL =
  "https://api.deepinfra.com/v1/openai/audio/speech";
export const DEEPINFRA_TRANSCRIPTIONS_URL =
  "https://api.deepinfra.com/v1/openai/audio/transcriptions";

export const IMAGE_MAX_PROMPT_CHARS = 2_000;
export const IMAGE_HOURLY_RATE_LIMIT = 30;
export const SPEECH_MAX_TEXT_CHARS = 4_000;
export const SPEECH_HOURLY_RATE_LIMIT = 120;
export const TRANSCRIPTION_HOURLY_RATE_LIMIT = 120;
export const MAX_AUDIO_DECODED_BYTES = 10 * 1024 * 1024;
export const MAX_SPEECH_RESPONSE_BYTES = 10 * 1024 * 1024;
export const HOUR_MS = 60 * 60_000;

const IMAGE_TIMEOUT_MS = 60_000;
const SPEECH_TIMEOUT_MS = 30_000;
const TRANSCRIPTION_TIMEOUT_MS = 60_000;

export type ImageAspectRatioV1 = "1:1" | "4:3" | "3:4" | "16:9" | "9:16";
export type ImageModelIdV1 = "flux-schnell" | "flux-dev";
export type SpeechFormatV1 = "mp3" | "wav";

export interface ImageDimensions {
  readonly height: number;
  readonly width: number;
}

export const IMAGE_ASPECT_RATIOS: Readonly<
  Record<ImageAspectRatioV1, ImageDimensions>
> = {
  "1:1": { height: 1024, width: 1024 },
  "4:3": { height: 768, width: 1024 },
  "3:4": { height: 1024, width: 768 },
  "16:9": { height: 768, width: 1344 },
  "9:16": { height: 1344, width: 768 },
};

export interface ImageModelSpec {
  readonly costMicroUsd: number;
  readonly id: ImageModelIdV1;
  readonly upstream: string;
}

export const IMAGE_MODELS: Readonly<Record<ImageModelIdV1, ImageModelSpec>> = {
  "flux-schnell": {
    costMicroUsd: 3_000,
    id: "flux-schnell",
    upstream: "black-forest-labs/FLUX-1-schnell",
  },
  "flux-dev": {
    costMicroUsd: 25_000,
    id: "flux-dev",
    upstream: "black-forest-labs/FLUX-1-dev",
  },
};

export const SPEECH_UPSTREAM_MODEL = "hexgrad/Kokoro-82M";
export const SPEECH_DEFAULT_VOICE = "bf_emma";

export const ALLOWED_KOKORO_VOICES: ReadonlySet<string> = new Set([
  // British English
  "bf_alice",
  "bf_emma",
  "bf_isabella",
  "bf_lily",
  "bm_daniel",
  "bm_fable",
  "bm_george",
  "bm_lewis",
  // American English
  "af_alloy",
  "af_aoede",
  "af_bella",
  "af_heart",
  "af_jessica",
  "af_kore",
  "af_nicole",
  "af_nova",
  "af_river",
  "af_sarah",
  "af_sky",
  "am_adam",
  "am_echo",
  "am_eric",
  "am_fenrir",
  "am_liam",
  "am_michael",
  "am_onyx",
  "am_puck",
]);

export const TRANSCRIPTION_UPSTREAM_MODEL = "openai/whisper-large-v3-turbo";

export type AllowedAudioMimeType =
  | "audio/m4a"
  | "audio/mp4"
  | "audio/mpeg"
  | "audio/ogg"
  | "audio/wav"
  | "audio/webm";

const AUDIO_MIME_EXTENSIONS: Readonly<Record<AllowedAudioMimeType, string>> = {
  "audio/m4a": "m4a",
  "audio/mp4": "mp4",
  "audio/mpeg": "mp3",
  "audio/ogg": "ogg",
  "audio/wav": "wav",
  "audio/webm": "webm",
};

export const ALLOWED_AUDIO_MIME_TYPES: ReadonlySet<string> = new Set(
  Object.keys(AUDIO_MIME_EXTENSIONS),
);

export interface MediaConfigV1 {
  readonly deepinfraApiKey?: string;
  readonly imagesUrl?: string;
  readonly speechUrl?: string;
  readonly transcriptionsUrl?: string;
}

export class MediaRefusal extends Error {
  public constructor(
    readonly status: number,
    readonly errorCode: string,
    message: string,
    readonly extra?: Readonly<Record<string, unknown>>,
    readonly keepReservedCost = false,
  ) {
    super(message);
  }
}

const AMBIGUOUS_TIMEOUT_ERROR_CODES: ReadonlySet<string> = new Set([
  "ECONNRESET",
  "ETIMEDOUT",
  "UND_ERR_ABORTED",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
]);

/**
 * Returns true when an error thrown after request dispatch represents an
 * ambiguous timeout, abort, or connection reset where the upstream supplier
 * may still have completed and billed the generation.
 */
export function isAmbiguousMediaTimeoutError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const err = error as {
    readonly cause?: unknown;
    readonly code?: unknown;
    readonly message?: unknown;
    readonly name?: unknown;
  };
  if (err.name === "AbortError" || err.name === "TimeoutError") {
    return true;
  }
  if (
    typeof err.code === "string" &&
    AMBIGUOUS_TIMEOUT_ERROR_CODES.has(err.code.toUpperCase())
  ) {
    return true;
  }
  if (
    typeof err.message === "string" &&
    /\b(?:aborted|connection reset|econnreset|etimedout|timed?\s*out|timeout)\b/iu.test(
      err.message,
    )
  ) {
    return true;
  }
  if (err.cause && err.cause !== error) {
    return isAmbiguousMediaTimeoutError(err.cause);
  }
  return false;
}

function upstreamTimeoutRefusal(kind: string): MediaRefusal {
  return new MediaRefusal(
    504,
    "upstream_timeout",
    `${kind} timed out while waiting for the supplier. Because the supplier may still have billed this request, the estimated cost has been recorded.`,
    { costRecorded: true },
    true,
  );
}

/**
 * Linear-time patterns that detect private keys, provider API tokens, JWTs,
 * Bearer tokens, credential-bearing URLs, and explicit secret assignments
 * without false-positiving on ordinary creative prompts or speech.
 */
const SECRET_PATTERNS: readonly RegExp[] = [
  /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/iu,
  /\bsk-ant-[A-Za-z0-9_-]{16,}\b/u,
  /\bsk-(?:proj|svcacct)-[A-Za-z0-9_-]{16,}\b/u,
  /\bsk-[A-Za-z0-9_-]{20,}\b/u,
  /\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9_-]{12,}\b/u,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/u,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/u,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/u,
  /\bAIza[0-9A-Za-z_-]{30,}\b/u,
  /\bGOCSPX-[A-Za-z0-9_-]{12,}\b/u,
  /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/u,
  /\bglpat-[A-Za-z0-9_-]{16,}\b/u,
  /\bnpm_[A-Za-z0-9_-]{20,}\b/u,
  /\bwhsec_[A-Za-z0-9_-]{16,}\b/u,
  /\bteyrin(?:f)?1\.[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}\b/u,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/u,
  /\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis|amqp|https?):\/\/[^/\s@:]{1,128}:[^/\s@]{4,128}@/iu,
  /\b(?:api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|private[_-]?key|auth[_-]?token|secret[_-]?key|password|passwd|pwd)\s*[:=]\s*["']?[^\s"']{8,}/iu,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}\b/iu,
];

export function containsSensitiveSecret(value: string): boolean {
  return SECRET_PATTERNS.some((pattern) => pattern.test(value));
}

export interface ParsedImageRequestV1 {
  readonly aspectRatio: ImageAspectRatioV1;
  readonly costMicroUsd: number;
  readonly height: number;
  readonly model: ImageModelIdV1;
  readonly prompt: string;
  readonly upstreamModel: string;
  readonly width: number;
}

export function parseImageGenerationRequest(
  raw: Record<string, unknown>,
): ParsedImageRequestV1 {
  if (typeof raw["prompt"] !== "string") {
    throw new MediaRefusal(
      400,
      "invalid_prompt",
      "Provide an image prompt between 1 and 2000 characters.",
    );
  }
  const prompt = raw["prompt"].trim();
  if (prompt.length === 0 || prompt.length > IMAGE_MAX_PROMPT_CHARS) {
    throw new MediaRefusal(
      400,
      "invalid_prompt",
      "Provide an image prompt between 1 and 2000 characters.",
    );
  }
  if (containsSensitiveSecret(prompt)) {
    throw new MediaRefusal(
      400,
      "secret_blocked",
      "This prompt appears to contain a private key, API token, or credential and cannot be sent.",
    );
  }

  const rawRatio = raw["aspectRatio"];
  let aspectRatio: ImageAspectRatioV1 = "1:1";
  if (rawRatio !== undefined) {
    if (
      typeof rawRatio !== "string" ||
      !Object.hasOwn(IMAGE_ASPECT_RATIOS, rawRatio)
    ) {
      throw new MediaRefusal(
        400,
        "invalid_aspect_ratio",
        "Aspect ratio must be one of 1:1, 4:3, 3:4, 16:9, or 9:16.",
      );
    }
    aspectRatio = rawRatio as ImageAspectRatioV1;
  }

  const rawModel = raw["model"];
  let model: ImageModelIdV1 = "flux-schnell";
  if (rawModel !== undefined) {
    if (
      typeof rawModel !== "string" ||
      !Object.hasOwn(IMAGE_MODELS, rawModel)
    ) {
      throw new MediaRefusal(
        400,
        "invalid_model",
        "Model must be flux-schnell or flux-dev.",
      );
    }
    model = rawModel as ImageModelIdV1;
  }

  const dims = IMAGE_ASPECT_RATIOS[aspectRatio];
  const spec = IMAGE_MODELS[model];
  return {
    aspectRatio,
    costMicroUsd: spec.costMicroUsd,
    height: dims.height,
    model,
    prompt,
    upstreamModel: spec.upstream,
    width: dims.width,
  };
}

export interface ParsedSpeechRequestV1 {
  readonly costMicroUsd: number;
  readonly format: SpeechFormatV1;
  readonly text: string;
  readonly voice: string;
}

export function computeSpeechCostMicroUsd(textLength: number): number {
  return Math.max(100, Math.ceil((textLength / 1000) * 620));
}

export function parseSpeechRequest(
  raw: Record<string, unknown>,
): ParsedSpeechRequestV1 {
  if (typeof raw["text"] !== "string") {
    throw new MediaRefusal(
      400,
      "invalid_text",
      "Provide speech text between 1 and 4000 characters.",
    );
  }
  const text = raw["text"].trim();
  if (text.length === 0 || text.length > SPEECH_MAX_TEXT_CHARS) {
    throw new MediaRefusal(
      400,
      "invalid_text",
      "Provide speech text between 1 and 4000 characters.",
    );
  }
  if (containsSensitiveSecret(text)) {
    throw new MediaRefusal(
      400,
      "secret_blocked",
      "This text appears to contain a private key, API token, or credential and cannot be spoken via cloud voice.",
    );
  }

  let voice = SPEECH_DEFAULT_VOICE;
  if (raw["voice"] !== undefined) {
    if (
      typeof raw["voice"] !== "string" ||
      !ALLOWED_KOKORO_VOICES.has(raw["voice"].trim())
    ) {
      throw new MediaRefusal(
        400,
        "invalid_voice",
        "The requested neural voice is not supported.",
      );
    }
    voice = raw["voice"].trim();
  }

  let format: SpeechFormatV1 = "mp3";
  if (raw["format"] !== undefined) {
    if (raw["format"] !== "mp3" && raw["format"] !== "wav") {
      throw new MediaRefusal(
        400,
        "invalid_format",
        "Audio format must be mp3 or wav.",
      );
    }
    format = raw["format"];
  }

  return {
    costMicroUsd: computeSpeechCostMicroUsd(text.length),
    format,
    text,
    voice,
  };
}

export interface ParsedTranscriptionRequestV1 {
  readonly audioBytes: Uint8Array;
  readonly filename: string;
  readonly language?: string;
  readonly mimeType: AllowedAudioMimeType;
  readonly reserveMicroUsd: number;
  readonly whisperLanguage?: string;
}

/**
 * Estimates audio minutes from decoded byte length for pre-call allowance
 * reservation and fallback metering when upstream omits `duration`.
 *
 * Uses conservative low-bitrate voice floors (~16 kbps compressed = 120 KB/min,
 * ~16 kHz 16-bit mono PCM WAV = 960 KB/min) so short clips reserve the minimum
 * 100 micro-USD while long recordings reserve safely against remaining credit.
 */
export function estimateAudioMinutesFromBytes(
  byteLength: number,
  mimeType: AllowedAudioMimeType,
): number {
  const bytesPerMinute = mimeType === "audio/wav" ? 960_000 : 120_000;
  return byteLength / bytesPerMinute;
}

export function computeTranscriptionCostMicroUsd(
  estimatedMinutes: number,
): number {
  const safeMinutes =
    Number.isFinite(estimatedMinutes) && estimatedMinutes > 0
      ? estimatedMinutes
      : 0;
  return Math.max(100, Math.ceil(safeMinutes * 200));
}

function normalizeAllowedAudioMimeType(
  raw: unknown,
): AllowedAudioMimeType | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed || trimmed.length > 100) return undefined;
  const match =
    /^([a-z0-9.+-]+\/[a-z0-9.+-]+)(?:\s*;\s*codecs=[a-z0-9.,_-]+)?$/u.exec(
      trimmed,
    );
  if (!match) return undefined;
  const base = match[1]!;
  return ALLOWED_AUDIO_MIME_TYPES.has(base)
    ? (base as AllowedAudioMimeType)
    : undefined;
}

export function parseTranscriptionRequest(
  raw: Record<string, unknown>,
): ParsedTranscriptionRequestV1 {
  const mimeType = normalizeAllowedAudioMimeType(raw["mimeType"]);
  if (!mimeType) {
    throw new MediaRefusal(
      400,
      "invalid_mime_type",
      "Unsupported audio format. Allowed types: audio/mp4, audio/m4a, audio/mpeg, audio/wav, audio/webm, audio/ogg.",
    );
  }

  if (typeof raw["audioBase64"] !== "string") {
    throw new MediaRefusal(
      400,
      "invalid_audio",
      "Provide valid base64-encoded audio.",
    );
  }
  const cleanBase64 = raw["audioBase64"].replace(/\s+/gu, "");
  if (
    cleanBase64.length === 0 ||
    cleanBase64.length % 4 !== 0 ||
    !/^[A-Za-z0-9+/]+={0,2}$/u.test(cleanBase64)
  ) {
    throw new MediaRefusal(
      400,
      "invalid_audio",
      "Provide valid base64-encoded audio.",
    );
  }
  const padding = cleanBase64.endsWith("==")
    ? 2
    : cleanBase64.endsWith("=")
      ? 1
      : 0;
  const decodedLength = (cleanBase64.length * 3) / 4 - padding;
  if (decodedLength <= 0) {
    throw new MediaRefusal(
      400,
      "invalid_audio",
      "Provide valid non-empty base64-encoded audio.",
    );
  }
  if (decodedLength > MAX_AUDIO_DECODED_BYTES) {
    throw new MediaRefusal(
      413,
      "audio_too_large",
      "Audio file must be 10 MB or smaller.",
    );
  }

  const decoded = Buffer.from(cleanBase64, "base64");
  if (decoded.byteLength === 0) {
    throw new MediaRefusal(
      400,
      "invalid_audio",
      "Provide valid non-empty base64-encoded audio.",
    );
  }
  if (decoded.byteLength > MAX_AUDIO_DECODED_BYTES) {
    throw new MediaRefusal(
      413,
      "audio_too_large",
      "Audio file must be 10 MB or smaller.",
    );
  }

  let language: string | undefined;
  let whisperLanguage: string | undefined;
  if (raw["language"] !== undefined && raw["language"] !== "") {
    if (typeof raw["language"] !== "string") {
      throw new MediaRefusal(
        400,
        "invalid_language",
        "Language must be a valid ISO language code.",
      );
    }
    const cleanLang = raw["language"].trim();
    if (!/^[a-zA-Z]{2,3}(?:-[a-zA-Z0-9]{2,8})?$/u.test(cleanLang)) {
      throw new MediaRefusal(
        400,
        "invalid_language",
        "Language must be a valid ISO language code (for example, en or en-GB).",
      );
    }
    language = cleanLang;
    whisperLanguage = cleanLang.split("-")[0]!.toLowerCase();
  }

  const estimatedMinutes = estimateAudioMinutesFromBytes(
    decoded.byteLength,
    mimeType,
  );
  const reserveMicroUsd = computeTranscriptionCostMicroUsd(estimatedMinutes);
  const audioBytes = new Uint8Array(decoded);
  return {
    audioBytes,
    filename: `audio.${AUDIO_MIME_EXTENSIONS[mimeType]}`,
    ...(language ? { language } : {}),
    mimeType,
    reserveMicroUsd,
    ...(whisperLanguage ? { whisperLanguage } : {}),
  };
}

function detectImageMimeType(rawBase64: string): string {
  const head = Buffer.from(rawBase64.slice(0, 24), "base64");
  if (
    head.byteLength >= 4 &&
    head[0] === 0x89 &&
    head[1] === 0x50 &&
    head[2] === 0x4e &&
    head[3] === 0x47
  ) {
    return "image/png";
  }
  if (
    head.byteLength >= 3 &&
    head[0] === 0xff &&
    head[1] === 0xd8 &&
    head[2] === 0xff
  ) {
    return "image/jpeg";
  }
  if (
    head.byteLength >= 12 &&
    head.subarray(0, 4).toString("ascii") === "RIFF" &&
    head.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return "image/webp";
  }
  return "image/png";
}

async function readBoundedBinary(
  response: Response,
  maxBytes: number,
): Promise<Uint8Array> {
  if (!response.body) {
    const buf = new Uint8Array(await response.arrayBuffer());
    if (buf.byteLength > maxBytes) {
      throw new MediaRefusal(
        502,
        "upstream_response_too_large",
        "The upstream media response was unexpectedly large.",
      );
    }
    return buf;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new MediaRefusal(
          502,
          "upstream_response_too_large",
          "The upstream media response was unexpectedly large.",
        );
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return new Uint8Array(Buffer.concat(chunks));
}

export interface GeneratedImageResultV1 {
  readonly height: number;
  readonly id: string;
  readonly imageBase64: string;
  readonly mimeType: string;
  readonly model: ImageModelIdV1;
  readonly width: number;
}

export async function executeImageGeneration(
  req: ParsedImageRequestV1,
  config: { readonly apiKey: string; readonly url?: string },
  fetcher: typeof fetch = fetch,
): Promise<GeneratedImageResultV1> {
  const endpoint = config.url ?? DEEPINFRA_IMAGES_URL;
  let response: Response;
  try {
    response = await fetcher(endpoint, {
      body: JSON.stringify({
        height: req.height,
        model: req.upstreamModel,
        n: 1,
        prompt: req.prompt,
        response_format: "b64_json",
        size: `${req.width}x${req.height}`,
        width: req.width,
      }),
      headers: {
        Authorization: `Bearer ${config.apiKey}`,
        "Content-Type": "application/json",
      },
      method: "POST",
      redirect: "manual",
      signal: AbortSignal.timeout(IMAGE_TIMEOUT_MS),
    });
  } catch (error) {
    if (isAmbiguousMediaTimeoutError(error)) {
      throw upstreamTimeoutRefusal("Image generation");
    }
    throw new MediaRefusal(
      502,
      "image_generation_failed",
      "Image generation is temporarily unavailable. Try again in a moment.",
    );
  }

  if (response.status >= 300 && response.status < 400) {
    await response.body?.cancel().catch(() => undefined);
    throw new MediaRefusal(
      502,
      "image_generation_failed",
      "Image generation is temporarily unavailable. Try again in a moment.",
    );
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    if (response.status === 408 || response.status === 504) {
      throw upstreamTimeoutRefusal("Image generation");
    }
    if (response.status === 400 || response.status === 422) {
      throw new MediaRefusal(
        400,
        "prompt_rejected",
        "This image prompt could not be processed. Try rephrasing it.",
      );
    }
    throw new MediaRefusal(
      502,
      "image_generation_failed",
      "Image generation is temporarily unavailable. Try again in a moment.",
    );
  }

  let payload: unknown;
  try {
    payload = await response.json();
  } catch (error) {
    if (isAmbiguousMediaTimeoutError(error)) {
      throw upstreamTimeoutRefusal("Image generation");
    }
    throw new MediaRefusal(
      502,
      "image_generation_failed",
      "Image generation returned an unreadable response. Try again in a moment.",
    );
  }

  const data =
    typeof payload === "object" &&
    payload !== null &&
    Array.isArray((payload as { data?: unknown }).data)
      ? (payload as { data: readonly unknown[] }).data
      : [];
  const first =
    typeof data[0] === "object" && data[0] !== null
      ? (data[0] as Record<string, unknown>)
      : undefined;
  const rawB64 =
    typeof first?.["b64_json"] === "string" ? first["b64_json"] : "";
  if (!rawB64.trim()) {
    throw new MediaRefusal(
      502,
      "image_generation_failed",
      "Image generation did not return image data. Try again in a moment.",
    );
  }

  let mimeTypeFromPrefix: string | undefined;
  let cleanB64 = rawB64.trim();
  const dataUriMatch = /^data:(image\/(?:png|jpeg|webp));base64,(.+)$/isu.exec(
    cleanB64,
  );
  if (dataUriMatch) {
    mimeTypeFromPrefix = dataUriMatch[1]!.toLowerCase();
    cleanB64 = dataUriMatch[2]!;
  }
  cleanB64 = cleanB64.replace(/\s+/gu, "");
  if (
    cleanB64.length === 0 ||
    cleanB64.length % 4 !== 0 ||
    !/^[A-Za-z0-9+/]+={0,2}$/u.test(cleanB64)
  ) {
    throw new MediaRefusal(
      502,
      "image_generation_failed",
      "Image generation returned invalid image data. Try again in a moment.",
    );
  }

  const mimeType = mimeTypeFromPrefix ?? detectImageMimeType(cleanB64);
  return {
    height: req.height,
    id: `img_${randomBytes(12).toString("hex")}`,
    imageBase64: cleanB64,
    mimeType,
    model: req.model,
    width: req.width,
  };
}

export async function executeSpeechSynthesis(
  req: ParsedSpeechRequestV1,
  config: { readonly apiKey: string; readonly url?: string },
  fetcher: typeof fetch = fetch,
): Promise<Uint8Array> {
  const endpoint = config.url ?? DEEPINFRA_SPEECH_URL;
  let response: Response;
  try {
    response = await fetcher(endpoint, {
      body: JSON.stringify({
        input: req.text,
        model: SPEECH_UPSTREAM_MODEL,
        response_format: req.format,
        voice: req.voice,
      }),
      headers: {
        Authorization: `Bearer ${config.apiKey}`,
        "Content-Type": "application/json",
      },
      method: "POST",
      redirect: "manual",
      signal: AbortSignal.timeout(SPEECH_TIMEOUT_MS),
    });
  } catch (error) {
    if (isAmbiguousMediaTimeoutError(error)) {
      throw upstreamTimeoutRefusal("Neural voice synthesis");
    }
    throw new MediaRefusal(
      502,
      "speech_synthesis_failed",
      "Neural voice synthesis is temporarily unavailable. Try again in a moment.",
    );
  }

  if (response.status >= 300 && response.status < 400) {
    await response.body?.cancel().catch(() => undefined);
    throw new MediaRefusal(
      502,
      "speech_synthesis_failed",
      "Neural voice synthesis is temporarily unavailable. Try again in a moment.",
    );
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    if (response.status === 408 || response.status === 504) {
      throw upstreamTimeoutRefusal("Neural voice synthesis");
    }
    throw new MediaRefusal(
      502,
      "speech_synthesis_failed",
      "Neural voice synthesis is temporarily unavailable. Try again in a moment.",
    );
  }

  let bytes: Uint8Array;
  try {
    bytes = await readBoundedBinary(response, MAX_SPEECH_RESPONSE_BYTES);
  } catch (error) {
    if (error instanceof MediaRefusal) throw error;
    if (isAmbiguousMediaTimeoutError(error)) {
      throw upstreamTimeoutRefusal("Neural voice synthesis");
    }
    throw new MediaRefusal(
      502,
      "speech_synthesis_failed",
      "Neural voice synthesis is temporarily unavailable. Try again in a moment.",
    );
  }
  if (bytes.byteLength === 0) {
    throw new MediaRefusal(
      502,
      "speech_synthesis_failed",
      "Neural voice synthesis returned empty audio. Try again in a moment.",
    );
  }
  return bytes;
}

export interface TranscriptionResultV1 {
  readonly costMicroUsd: number;
  readonly durationSeconds?: number;
  readonly language?: string;
  readonly text: string;
}

export async function executeAudioTranscription(
  req: ParsedTranscriptionRequestV1,
  config: { readonly apiKey: string; readonly url?: string },
  fetcher: typeof fetch = fetch,
): Promise<TranscriptionResultV1> {
  const endpoint = config.url ?? DEEPINFRA_TRANSCRIPTIONS_URL;
  const form = new FormData();
  const blobBytes = new Uint8Array(req.audioBytes);
  form.append(
    "file",
    new Blob([blobBytes], { type: req.mimeType }),
    req.filename,
  );
  form.append("model", TRANSCRIPTION_UPSTREAM_MODEL);
  form.append("response_format", "verbose_json");
  if (req.whisperLanguage) {
    form.append("language", req.whisperLanguage);
  }

  let response: Response;
  try {
    response = await fetcher(endpoint, {
      body: form,
      headers: {
        Authorization: `Bearer ${config.apiKey}`,
      },
      method: "POST",
      redirect: "manual",
      signal: AbortSignal.timeout(TRANSCRIPTION_TIMEOUT_MS),
    });
  } catch (error) {
    if (isAmbiguousMediaTimeoutError(error)) {
      throw upstreamTimeoutRefusal("Audio transcription");
    }
    throw new MediaRefusal(
      502,
      "transcription_failed",
      "Audio transcription is temporarily unavailable. Try again in a moment.",
    );
  }

  if (response.status >= 300 && response.status < 400) {
    await response.body?.cancel().catch(() => undefined);
    throw new MediaRefusal(
      502,
      "transcription_failed",
      "Audio transcription is temporarily unavailable. Try again in a moment.",
    );
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    if (response.status === 408 || response.status === 504) {
      throw upstreamTimeoutRefusal("Audio transcription");
    }
    throw new MediaRefusal(
      502,
      "transcription_failed",
      "Audio transcription is temporarily unavailable. Try again in a moment.",
    );
  }

  let payload: unknown;
  try {
    payload = await response.json();
  } catch (error) {
    if (isAmbiguousMediaTimeoutError(error)) {
      throw upstreamTimeoutRefusal("Audio transcription");
    }
    throw new MediaRefusal(
      502,
      "transcription_failed",
      "Audio transcription returned an unreadable response. Try again in a moment.",
    );
  }

  if (
    typeof payload !== "object" ||
    payload === null ||
    typeof (payload as Record<string, unknown>)["text"] !== "string"
  ) {
    throw new MediaRefusal(
      502,
      "transcription_failed",
      "Audio transcription did not return text. Try again in a moment.",
    );
  }

  const record = payload as Record<string, unknown>;
  const text = (record["text"] as string).trim();
  const rawDuration = record["duration"];
  const durationSeconds =
    typeof rawDuration === "number" &&
    Number.isFinite(rawDuration) &&
    rawDuration > 0
      ? rawDuration
      : undefined;
  const rawLanguage = record["language"];
  const language =
    typeof rawLanguage === "string" && rawLanguage.trim().length > 0
      ? rawLanguage.trim()
      : req.language;
  const estimatedMinutes =
    durationSeconds !== undefined
      ? durationSeconds / 60
      : estimateAudioMinutesFromBytes(req.audioBytes.byteLength, req.mimeType);
  const costMicroUsd = computeTranscriptionCostMicroUsd(estimatedMinutes);

  return {
    costMicroUsd,
    ...(durationSeconds !== undefined ? { durationSeconds } : {}),
    ...(language ? { language } : {}),
    text,
  };
}
