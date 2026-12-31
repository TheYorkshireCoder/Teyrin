import type {
  TrustedChatToolResultV1,
  TrustedChatToolV1,
} from "@teyrin/chat-runtime" with { "resolution-mode": "import" };
import type {
  ChatRunArtifactLocatorV1,
  DataClassification,
  JsonObject,
} from "@teyrin/contracts" with { "resolution-mode": "import" };

import type { FindPictureV1, PictureV1 } from "./picture-sources.js";

/*
 * Main-process tool that makes and edits pictures (`media.generate_image`).
 * Uses main-only provider credentials (Rule 1: keys never leave main or enter
 * prompts/results/logs) and strictly blocks `restricted` / Local-only turns
 * (F01: sensitive content never leaves the machine for a cloud image API).
 */

const CLOUD_IMAGE_CLASSIFICATIONS: readonly DataClassification[] = [
  "public",
  "internal",
  "confidential",
];

const DEFAULT_OPENAI_BASE_URL = "https://api.openai.com/v1";
/** gpt-image-1 was switched off on 23 October 2026. */
const OPENAI_MODELS = {
  best: "gpt-image-2.6-sunburst",
  standard: "gpt-image-2.6-flare",
} as const;
const DEFAULT_GEMINI_BASE_URL =
  "https://generativelanguage.googleapis.com/v1beta";
/** The Imagen models were switched off in 2025 and 2026. */
const DEFAULT_GEMINI_MODEL = "gemini-nano-banana-3";
const OPENROUTER_IMAGES_URL = "https://openrouter.ai/api/v1/images";
/** Both take the same fields. https://openrouter.ai/api/v1/images/models */
const OPENROUTER_MODELS = {
  best: "openai/gpt-image-2.6-sunburst",
  standard: "google/gemini-nano-banana-3",
} as const;
const DEFAULT_MAX_RESULT_BYTES = 8_000;
const MAX_PROMPT_LENGTH = 8_000;
const MAX_SOURCE_PICTURES = 8;
const PNG_MAGIC = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

const ASPECT_RATIOS = [
  "1:1",
  "16:9",
  "9:16",
  "4:3",
  "3:4",
  "3:2",
  "2:3",
] as const;
export type ImageAspectRatioV1 = (typeof ASPECT_RATIOS)[number];

/** Both edges are multiples of 16, as OpenAI asks. */
const OPENAI_SIZES: Readonly<Record<ImageAspectRatioV1, string>> = {
  "1:1": "1024x1024",
  "16:9": "1536x864",
  "2:3": "1024x1536",
  "3:2": "1536x1024",
  "3:4": "1056x1408",
  "4:3": "1408x1056",
  "9:16": "864x1536",
};

export interface GeneratedImageArtifactInputV1 {
  readonly bytes: Uint8Array;
  readonly fileName: string;
  readonly height?: number;
  readonly mimeType: "image/png";
  readonly prompt: string;
  /** Pictures this one was made from; it is as private as they are. */
  readonly sources?: readonly PictureV1[];
  readonly width?: number;
}

export interface GeneratedImageArtifactResultV1 {
  /** Kept in memory only, because it is private; gone when Teyrin closes. */
  readonly temporary?: boolean;
  readonly artifactId: string;
  readonly artifactLocators?: readonly ChatRunArtifactLocatorV1[];
  readonly fileName?: string;
  readonly height?: number;
  readonly width?: number;
}

export interface TeyrinPlanAccessV1 {
  readonly bearerToken: string;
  readonly serviceUrl: string;
}

export interface MediaToolContextV1 {
  /** Makes the picture with the ChatGPT plan signed in on this computer. */
  readonly createPlanPicture?: (request: {
    readonly aspectRatio?: string | undefined;
    readonly prompt: string;
    readonly signal?: AbortSignal | undefined;
    readonly sources: readonly PictureV1[];
    readonly transparent: boolean;
  }) => Promise<Uint8Array>;
  readonly fetchImplementation?: typeof fetch;
  /** Finds a picture attached to, or made in, this conversation. */
  readonly findPicture?: FindPictureV1;
  readonly geminiBaseUrl?: string;
  readonly geminiModel?: string;
  readonly getGeminiApiKey?: () =>
    Promise<string | undefined> | string | undefined;
  readonly getOpenAiApiKey?: () =>
    Promise<string | undefined> | string | undefined;
  /** The Teyrin plan's own picture service, for someone on a paid plan. */
  readonly getTeyrinPlan?: () => Promise<TeyrinPlanAccessV1 | undefined>;
  readonly getOpenRouterApiKey?: () =>
    Promise<string | undefined> | string | undefined;
  /** True when this chat is private, so nothing may be kept by the service. */
  readonly isConfidentialTurn?: () => boolean;
  /** Optional runtime guard returning true when the active turn is restricted / Local-only (F01). */
  readonly isRestrictedTurn?: () => boolean;
  readonly maxResultBytes?: number;
  readonly openAiBaseUrl?: string;
  readonly openAiModel?: string;
  readonly preferredProvider?: "gemini" | "openai";
  /** Turns another picture format into PNG, which is how pictures are kept. */
  readonly toPng?: (bytes: Uint8Array) => Uint8Array | undefined;
  readonly saveImageArtifact: (
    input: GeneratedImageArtifactInputV1,
  ) => Promise<GeneratedImageArtifactResultV1>;
}

function readPngDimensions(
  bytes: Uint8Array,
): { readonly height: number; readonly width: number } | undefined {
  if (bytes.byteLength < 24) return undefined;
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (!buf.subarray(0, 8).equals(PNG_MAGIC)) return undefined;
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  if (width <= 0 || height <= 0 || width > 16_384 || height > 16_384) {
    return undefined;
  }
  return { height, width };
}

function safeImageFileName(
  requested: string | undefined,
  prompt: string,
): string {
  const short = prompt.length > 48 ? prompt.slice(0, 48) : `${prompt} `;
  const baseSource = (
    requested?.trim() || short.replace(/[\s,;:.]+\S*$/u, "")
  ).replace(/\.png$/iu, "");
  const cleaned = [...baseSource]
    .map((character) => {
      const code = character.charCodeAt(0);
      return code <= 31 || '<>:"/\\|?*'.includes(character) ? "-" : character;
    })
    .join("")
    .replace(/\s+/gu, " ")
    .replace(/-+/gu, "-")
    .slice(0, 80)
    .replace(/^[\s.-]+|[\s.,-]+$/gu, "");
  return `${cleaned || "Picture"}.png`;
}

function redactSecrets(message: string, secrets: readonly string[]): string {
  let out = message;
  for (const secret of secrets) {
    if (secret && secret.length >= 6) {
      out = out.split(secret).join("[redacted]");
    }
  }
  return out;
}

/** The service's own reason, such as "billing limit reached", kept short. */
async function failure(service: string, response: Response): Promise<Error> {
  const reason = await response
    .text()
    .then((body) => {
      const parsed = JSON.parse(body) as {
        readonly error?: { readonly message?: unknown };
        readonly message?: unknown;
      };
      // The Teyrin plan's service puts its reason beside the error code.
      const message = parsed.error?.message ?? parsed.message;
      return typeof message === "string"
        ? message.replace(/\s+/gu, " ").slice(0, 300)
        : "";
    })
    .catch(() => "");
  return new Error(
    `${service} could not make the picture (status ${response.status})${reason ? `. It said: ${reason}` : "."}`,
  );
}

interface PictureRequestV1 {
  readonly apiKey: string;
  readonly aspectRatio: ImageAspectRatioV1 | undefined;
  readonly baseUrl: string;
  readonly fetchImpl: typeof fetch;
  readonly model: string;
  readonly prompt: string;
  readonly signal: AbortSignal | undefined;
  readonly sources: readonly PictureV1[];
  readonly transparent: boolean;
}

async function generateWithOpenAi(
  options: PictureRequestV1,
): Promise<Uint8Array> {
  const editing = options.sources.length > 0;
  const fields = {
    ...(options.transparent ? { background: "transparent" } : {}),
    model: options.model,
    output_format: "png",
    prompt: options.prompt,
    // An edit keeps the shape of the picture it starts from.
    size: options.aspectRatio
      ? OPENAI_SIZES[options.aspectRatio]
      : editing
        ? "auto"
        : OPENAI_SIZES["1:1"],
  };
  let body: FormData | string;
  if (editing) {
    body = new FormData();
    for (const [name, value] of Object.entries(fields)) body.set(name, value);
    options.sources.forEach((source, index) => {
      (body as FormData).append(
        "image[]",
        new Blob([Buffer.from(source.bytes)], { type: source.mediaType }),
        // The person's own file name is not needed, so it is not sent.
        `picture-${index + 1}.${source.mediaType.slice("image/".length)}`,
      );
    });
  } else {
    body = JSON.stringify({ ...fields, n: 1 });
  }
  const response = await options.fetchImpl(
    `${options.baseUrl.replace(/\/+$/u, "")}/images/${editing ? "edits" : "generations"}`,
    {
      body,
      headers: {
        Authorization: `Bearer ${options.apiKey}`,
        ...(editing ? {} : { "Content-Type": "application/json" }),
      },
      method: "POST",
      ...(options.signal ? { signal: options.signal } : {}),
    },
  );
  if (!response.ok) throw await failure("OpenAI", response);
  const payload = (await response.json()) as {
    readonly data?: readonly { readonly b64_json?: string }[];
  };
  const b64 = payload.data?.[0]?.b64_json;
  if (typeof b64 !== "string" || b64.length === 0) {
    throw new Error("OpenAI sent back no picture.");
  }
  return new Uint8Array(Buffer.from(b64, "base64"));
}

async function generateWithGemini(
  options: PictureRequestV1,
): Promise<Uint8Array> {
  const response = await options.fetchImpl(
    `${options.baseUrl.replace(/\/+$/u, "")}/models/${encodeURIComponent(options.model)}:generateContent`,
    {
      body: JSON.stringify({
        contents: [
          {
            parts: [
              {
                text: options.transparent
                  ? `${options.prompt}\n\nUse a transparent background.`
                  : options.prompt,
              },
              ...options.sources.map((source) => ({
                inline_data: {
                  data: Buffer.from(source.bytes).toString("base64"),
                  mime_type: source.mediaType,
                },
              })),
            ],
            role: "user",
          },
        ],
        generationConfig: {
          ...(options.aspectRatio || options.sources.length === 0
            ? { imageConfig: { aspectRatio: options.aspectRatio ?? "1:1" } }
            : {}),
          responseModalities: ["TEXT", "IMAGE"],
        },
      }),
      // The key goes only in a header, so it cannot end up in a URL log.
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": options.apiKey,
      },
      method: "POST",
      ...(options.signal ? { signal: options.signal } : {}),
    },
  );
  if (!response.ok) throw await failure("Google", response);
  const payload = (await response.json()) as {
    readonly candidates?: readonly {
      readonly content?: {
        readonly parts?: readonly {
          readonly inlineData?: { readonly data?: string };
          readonly text?: string;
          readonly thought?: boolean;
        }[];
      };
    }[];
  };
  const parts = payload.candidates?.[0]?.content?.parts ?? [];
  // Rough versions made while thinking come first; the last one is final.
  const final = parts.findLast((part) => !part.thought && part.inlineData?.data)
    ?.inlineData?.data;
  if (final) return new Uint8Array(Buffer.from(final, "base64"));
  const said = parts.find((part) => !part.thought && part.text)?.text;
  throw new Error(
    `Google sent back no picture${said ? `. It said: ${said.replace(/\s+/gu, " ").slice(0, 300)}` : "."}`,
  );
}

/** The shapes the plan's service makes, with the nearest for the others. */
const TEYRIN_RATIOS: Readonly<Record<ImageAspectRatioV1, string>> = {
  "1:1": "1:1",
  "16:9": "16:9",
  "2:3": "3:4",
  "3:2": "4:3",
  "3:4": "3:4",
  "4:3": "4:3",
  "9:16": "9:16",
};

/** Made with the plan's included AI, and kept nowhere (`/v1/images`). */
async function generateWithTeyrinPlan(
  options: Pick<
    PictureRequestV1,
    "aspectRatio" | "fetchImpl" | "prompt" | "signal"
  > & { readonly best: boolean; readonly plan: TeyrinPlanAccessV1 },
): Promise<Uint8Array> {
  const response = await options.fetchImpl(
    `${options.plan.serviceUrl.replace(/\/+$/u, "")}/v1/images`,
    {
      body: JSON.stringify({
        aspectRatio: TEYRIN_RATIOS[options.aspectRatio ?? "1:1"],
        model: options.best ? "flux-dev" : "flux-schnell",
        prompt: options.prompt.slice(0, 2_000),
      }),
      headers: {
        Authorization: `Bearer ${options.plan.bearerToken}`,
        "Content-Type": "application/json",
      },
      method: "POST",
      // The plan's proof is never passed on to another address.
      redirect: "error",
      ...(options.signal ? { signal: options.signal } : {}),
    },
  );
  if (!response.ok) throw await failure("Your Teyrin plan", response);
  const { imageBase64 } = (await response.json()) as {
    readonly imageBase64?: unknown;
  };
  if (typeof imageBase64 !== "string" || imageBase64.length === 0) {
    throw new Error("Your Teyrin plan sent back no picture.");
  }
  return new Uint8Array(Buffer.from(imageBase64, "base64"));
}

async function generateWithOpenRouter(
  options: Omit<PictureRequestV1, "baseUrl"> & { readonly private: boolean },
): Promise<Uint8Array> {
  const response = await options.fetchImpl(OPENROUTER_IMAGES_URL, {
    body: JSON.stringify({
      ...(options.aspectRatio || options.sources.length === 0
        ? { aspect_ratio: options.aspectRatio ?? "1:1" }
        : {}),
      ...(options.transparent ? { background: "transparent" } : {}),
      ...(options.sources.length > 0
        ? {
            input_references: options.sources.map((source) => ({
              image_url: {
                url: `data:${source.mediaType};base64,${Buffer.from(source.bytes).toString("base64")}`,
              },
              type: "image_url",
            })),
          }
        : {}),
      model: options.model,
      prompt: options.prompt,
      // Never trained on; for a private chat, never kept either.
      provider: {
        data_collection: "deny",
        ...(options.private ? { zdr: true } : {}),
      },
      response_format: "b64_json",
    }),
    headers: {
      Authorization: `Bearer ${options.apiKey}`,
      "Content-Type": "application/json",
    },
    method: "POST",
    ...(options.signal ? { signal: options.signal } : {}),
  });
  if (!response.ok) throw await failure("OpenRouter", response);
  const payload = (await response.json()) as {
    readonly data?: readonly { readonly b64_json?: string }[];
  };
  const b64 = payload.data?.[0]?.b64_json;
  if (typeof b64 !== "string" || b64.length === 0) {
    throw new Error("OpenRouter sent back no picture.");
  }
  return new Uint8Array(Buffer.from(b64, "base64"));
}

function readStringArg(
  args: JsonObject,
  key: string,
  maxLength: number,
): string | undefined {
  const value = args[key];
  if (value === undefined) return undefined;
  if (typeof value !== "string") {
    throw new TypeError(`${key} must be a string.`);
  }
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > maxLength) {
    throw new TypeError(`${key} must be 1..${maxLength} characters.`);
  }
  return trimmed;
}

/**
 * Builds the inline media generation toolset (`media.generate_image`) backed
 * by main-process OpenAI, Gemini or OpenRouter credentials.
 */
export function buildMediaTools(
  context: MediaToolContextV1,
): readonly TrustedChatToolV1[] {
  const fetchImpl = context.fetchImplementation ?? globalThis.fetch;
  const maxResultBytes = context.maxResultBytes ?? DEFAULT_MAX_RESULT_BYTES;

  const generateImageTool: TrustedChatToolV1 = {
    applicableClassifications: CLOUD_IMAGE_CLASSIFICATIONS,
    cancellation: "abort_signal",
    definition: {
      description:
        "Make a real picture, photo-like or in any style, from a description, or edit and combine pictures. Use it whenever a picture, photo, logo or illustration is asked for, rather than drawing one in code. It takes about half a minute and is shown in the conversation, so do not describe it at length afterwards. To edit, give imageIds: the imageId of an attached picture, or the artifactId of one you made; say in the prompt what to change and what must stay the same. Never available on restricted / Local-only turns.",
      inputSchema: {
        additionalProperties: false,
        properties: {
          aspectRatio: { enum: [...ASPECT_RATIOS], type: "string" },
          fileName: { maxLength: 120, minLength: 1, type: "string" },
          imageIds: {
            items: { maxLength: 128, minLength: 1, type: "string" },
            maxItems: MAX_SOURCE_PICTURES,
            type: "array",
          },
          prompt: {
            maxLength: MAX_PROMPT_LENGTH,
            minLength: 1,
            type: "string",
          },
          provider: {
            enum: [
              "auto",
              "chatgpt",
              "openai",
              "gemini",
              "teyrin",
              "openrouter",
            ],
            type: "string",
          },
          quality: {
            description:
              "best is slower and costs more; use it for fine detail or careful edits.",
            enum: ["standard", "best"],
            type: "string",
          },
          transparentBackground: { type: "boolean" },
        },
        required: ["prompt"],
        type: "object",
      },
      name: "media.generate_image",
    },
    deriveResultClassification: (record) => record.classification ?? "internal",
    effectClass: "read",
    isEligible: (eligibility) =>
      eligibility.classification !== "restricted" &&
      context.isRestrictedTurn?.() !== true,
    label: "Making the picture…",
    maxResultBytes,
    name: "media.generate_image",
    async execute(argumentsValue, signal): Promise<TrustedChatToolResultV1> {
      // F01 defense-in-depth: never send a restricted / Local-only prompt to a cloud image API.
      if (context.isRestrictedTurn?.() === true) {
        return {
          classification: "restricted",
          content:
            "Image generation is blocked on restricted / Local-only turns because it requires a cloud image API.",
          status: "error",
        };
      }

      const prompt = readStringArg(argumentsValue, "prompt", MAX_PROMPT_LENGTH);
      if (!prompt) {
        return {
          content: "A non-empty prompt is required to generate an image.",
          status: "error",
        };
      }
      const requestedFileName = readStringArg(argumentsValue, "fileName", 120);
      const aspectRatio = readStringArg(argumentsValue, "aspectRatio", 10) as
        ImageAspectRatioV1 | undefined;
      const best = readStringArg(argumentsValue, "quality", 10) === "best";
      const imageIds = Array.isArray(argumentsValue["imageIds"])
        ? (argumentsValue["imageIds"] as readonly string[])
        : [];
      const sources: PictureV1[] = [];
      for (const id of imageIds.slice(0, MAX_SOURCE_PICTURES)) {
        const picture = context.findPicture?.(id);
        if (!picture) {
          return {
            content: `There is no picture ${id} in this conversation. Use the id shown beside an attached picture, or the artifactId of one you made.`,
            status: "error",
          };
        }
        // F01: a restricted picture never leaves this computer.
        if (picture.classification === "restricted") {
          return {
            classification: "restricted",
            content: `${picture.name} is marked to stay on this computer, so it cannot be sent to a picture service.`,
            status: "error",
          };
        }
        sources.push(picture);
      }
      const requestedProvider = (readStringArg(
        argumentsValue,
        "provider",
        16,
      ) ?? "auto") as
        "auto" | "chatgpt" | "gemini" | "openai" | "openrouter" | "teyrin";

      const [openAiKeyRaw, geminiKeyRaw, openRouterKeyRaw, teyrinPlan] =
        await Promise.all([
          context.getOpenAiApiKey?.(),
          context.getGeminiApiKey?.(),
          context.getOpenRouterApiKey?.(),
          context.getTeyrinPlan?.(),
        ]);
      const openAiKey = openAiKeyRaw?.trim() || undefined;
      const geminiKey = geminiKeyRaw?.trim() || undefined;
      const openRouterKey = openRouterKeyRaw?.trim() || undefined;
      const activeSecrets = [
        openAiKey,
        geminiKey,
        openRouterKey,
        teyrinPlan?.bearerToken,
      ].filter((value): value is string => Boolean(value));

      let chosenProvider:
        "gemini" | "openai" | "openrouter" | "teyrin" | undefined;
      if (requestedProvider === "chatgpt") {
        chosenProvider = undefined;
      } else if (requestedProvider === "openai") {
        chosenProvider = openAiKey ? "openai" : undefined;
      } else if (requestedProvider === "gemini") {
        chosenProvider = geminiKey ? "gemini" : undefined;
      } else if (requestedProvider === "openrouter") {
        chosenProvider = openRouterKey ? "openrouter" : undefined;
      } else if (requestedProvider === "teyrin") {
        chosenProvider = teyrinPlan ? "teyrin" : undefined;
      } else if (context.preferredProvider === "gemini") {
        chosenProvider = geminiKey
          ? "gemini"
          : openAiKey
            ? "openai"
            : undefined;
      } else {
        chosenProvider = openAiKey
          ? "openai"
          : geminiKey
            ? "gemini"
            : undefined;
      }
      // Then the Teyrin plan, which is already paid for but only makes new
      // pictures, and OpenRouter, which can change one too.
      if (requestedProvider === "auto" && !chosenProvider) {
        chosenProvider =
          teyrinPlan && (sources.length === 0 || !openRouterKey)
            ? "teyrin"
            : openRouterKey
              ? "openrouter"
              : undefined;
      }

      // The plan they already pay for comes first; a key is the way back.
      const planPicture =
        requestedProvider === "auto" || requestedProvider === "chatgpt"
          ? context.createPlanPicture
          : undefined;
      if (!chosenProvider && !planPicture) {
        return {
          content:
            "Nothing that makes pictures is connected. The person can sign in to ChatGPT, use a Teyrin Plus or Pro plan, or add an OpenAI, Gemini or OpenRouter key, in Settings → Models & Keys.",
          status: "error",
        };
      }

      try {
        const request = {
          aspectRatio,
          fetchImpl,
          prompt,
          signal,
          sources,
          transparent: argumentsValue["transparentBackground"] === true,
        };
        if (chosenProvider === "teyrin" && sources.length > 0 && !planPicture) {
          throw new Error(
            "The Teyrin plan makes new pictures but cannot change one. Offer to make a new picture from a description, or say that signing in to ChatGPT, or an OpenAI, Gemini or OpenRouter key in Settings → Models & Keys, lets Teyrin change pictures.",
          );
        }
        let received: Uint8Array | undefined;
        if (planPicture) {
          try {
            received = await planPicture({
              aspectRatio,
              prompt,
              signal,
              sources,
              transparent: request.transparent,
            });
          } catch (error) {
            const noWayBack =
              !chosenProvider ||
              (chosenProvider === "teyrin" && sources.length > 0);
            if (noWayBack || signal?.aborted) throw error;
          }
        }
        received ??=
          chosenProvider === "openai"
            ? await generateWithOpenAi({
                ...request,
                apiKey: openAiKey!,
                baseUrl: context.openAiBaseUrl ?? DEFAULT_OPENAI_BASE_URL,
                model:
                  context.openAiModel ??
                  OPENAI_MODELS[best ? "best" : "standard"],
              })
            : chosenProvider === "teyrin"
              ? await generateWithTeyrinPlan({
                  ...request,
                  best,
                  plan: teyrinPlan!,
                })
              : chosenProvider === "openrouter"
                ? await generateWithOpenRouter({
                    ...request,
                    apiKey: openRouterKey!,
                    model: OPENROUTER_MODELS[best ? "best" : "standard"],
                    private:
                      context.isConfidentialTurn?.() === true ||
                      sources.some(
                        ({ classification }) =>
                          classification === "confidential",
                      ),
                  })
                : await generateWithGemini({
                    ...request,
                    apiKey: geminiKey!,
                    baseUrl: context.geminiBaseUrl ?? DEFAULT_GEMINI_BASE_URL,
                    model: context.geminiModel ?? DEFAULT_GEMINI_MODEL,
                  });
        const bytes = readPngDimensions(received)
          ? received
          : context.toPng?.(received);
        if (!bytes) throw new Error("The picture came back unreadable.");

        const dims = readPngDimensions(bytes);
        const fileName = safeImageFileName(requestedFileName, prompt);
        const saved = await context.saveImageArtifact({
          bytes,
          fileName,
          ...(dims ? { height: dims.height, width: dims.width } : {}),
          mimeType: "image/png",
          prompt,
          ...(sources.length > 0 ? { sources } : {}),
        });

        const width = saved.width ?? dims?.width;
        const height = saved.height ?? dims?.height;
        const resultPayload = {
          artifactId: saved.artifactId,
          fileName: saved.fileName ?? fileName,
          kind: "image" as const,
          ...(width !== undefined ? { width } : {}),
          ...(height !== undefined ? { height } : {}),
          shown:
            "The person can already see the picture. Reply with one short, friendly sentence and offer a change; do not describe it.",
          ...(saved.temporary
            ? {
                note: "Private, so it is kept only until Teyrin closes. Tell the person to save it if they want to keep it.",
              }
            : {}),
        };

        return {
          ...(saved.artifactLocators
            ? { artifactLocators: saved.artifactLocators }
            : {}),
          classification: sources.some(
            (source) => source.classification === "confidential",
          )
            ? "confidential"
            : "internal",
          content: JSON.stringify(resultPayload),
          status: "success",
        };
      } catch (error) {
        const rawMessage =
          error instanceof Error ? error.message : "Image generation failed.";
        return {
          content: redactSecrets(rawMessage, activeSecrets),
          status: "error",
        };
      }
    },
  };

  return [generateImageTool];
}
